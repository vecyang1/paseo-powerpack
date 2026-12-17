import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { invalidateAgentIndexCache } from "../server/agent-index-cache";
import type { FlatSubagentNode } from "../shared/contracts";
import {
  executeManageSubagentsNative,
  fillInheritedSubagentModels,
  resetSubagentNativeCacheForTesting,
} from "../server/subagents-native";
import {
  DEFAULT_SWARM_SIDEBAR_PREFS,
  SWARM_SIDEBAR_SCHEMA_VERSION,
  SWARM_ABANDONED_WORKING_MS,
  SWARM_STEP_ERROR_SETTLE_MS,
  SWARM_STUCK_THRESHOLD_MS,
  classifySwarmMemberRuntimeStatus,
  didSwarmTurnEnd,
  isSwarmSystemRoleWorker,
  parseSwarmBoardDoneState,
  planSidebarTreePresentation,
  summarizeSwarmLifecycle,
  type SidebarSubagentTreeLike,
} from "../shared/swarm-sidebar-state";

test("isSwarmSystemRoleWorker recognizes monitor/narrator variants and custom roles", () => {
  assert.equal(isSwarmSystemRoleWorker("monitor", "worker"), true);
  assert.equal(isSwarmSystemRoleWorker("monitor-1", "worker"), true);
  assert.equal(isSwarmSystemRoleWorker("narrator", "worker"), true);
  assert.equal(isSwarmSystemRoleWorker("narrator-2", "narrator"), true);
  assert.equal(isSwarmSystemRoleWorker("watcher", "observer"), true);
  assert.equal(isSwarmSystemRoleWorker("backend-author", "worker"), false);
  assert.equal(isSwarmSystemRoleWorker("verifier", "worker"), false);
  assert.equal(isSwarmSystemRoleWorker("coordinator", "coordinator"), false);
});

test("didSwarmTurnEnd matches official swarm_board turnEnded semantics", () => {
  // 1. Parked on swarm_wait with DONE result -> turn ended (waiting)
  assert.equal(
    didSwarmTurnEnd([
      {
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "post_message" }, { name: "swarm_wait" }],
      },
      { type: "GENERIC", status: "DONE" },
      { type: "GENERIC", status: "DONE" },
    ]),
    true,
  );

  // 2. Woken by a SYSTEM_MESSAGE after swarm_wait -> mid-turn (working)
  assert.equal(
    didSwarmTurnEnd([
      { type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait" }] },
      { type: "GENERIC", status: "DONE" },
      { type: "SYSTEM_MESSAGE", content: "[Message] @verifier check diff" },
    ]),
    false,
  );

  // 3. Running normal tool calls (no swarm_wait) -> mid-turn (working)
  assert.equal(
    didSwarmTurnEnd([
      { type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] },
      { type: "GENERIC", status: "DONE" },
    ]),
    false,
  );

  // 4. Final reply with zero tool calls -> turn ended (waiting)
  assert.equal(
    didSwarmTurnEnd([{ type: "PLANNER_RESPONSE", tool_calls: [], content: "Done." }]),
    true,
  );
});

test("classifySwarmMemberRuntimeStatus preserves >90s working turns and distinguishes waiting vs killed vs failed", () => {
  const nowMs = 10_000_000;

  // 1. Working for 4 minutes (240s > legacy 90s false-Done cutoff) stays working with activity
  const longWork = classifySwarmMemberRuntimeStatus({
    rawMember: { phase: "RUNNING", wake_mode: "working", killed: false },
    transcriptRows: [
      {
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "edit_file", args: { Path: '"/repo/src/handlers.ts"' } }],
      },
    ],
    transcriptMtimeMs: nowMs - 240_000,
    nowMs,
  });
  assert.equal(longWork.memberState, "working");
  assert.equal(longWork.subagentStatus, "running");
  assert.equal(longWork.activity, "edit_file handlers.ts");
  assert.equal(longWork.isStuck, false);

  // 2. Working >10 min flags isStuck=true while remaining working (until 2h abandoned ceiling)
  const stuckWork = classifySwarmMemberRuntimeStatus({
    rawMember: { phase: "RUNNING", wake_mode: "working", killed: false },
    transcriptRows: [{ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }],
    transcriptMtimeMs: nowMs - SWARM_STUCK_THRESHOLD_MS - 30_000,
    nowMs,
  });
  assert.equal(stuckWork.memberState, "working");
  assert.equal(stuckWork.isStuck, true);

  // 3. Abandoned >2h stale working demotes to waiting so zombie threads don't spin forever
  const abandoned = classifySwarmMemberRuntimeStatus({
    rawMember: { phase: "RUNNING", wake_mode: "working", killed: false },
    transcriptRows: [{ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }],
    transcriptMtimeMs: nowMs - SWARM_ABANDONED_WORKING_MS - 60_000,
    nowMs,
  });
  assert.equal(abandoned.memberState, "waiting");
  assert.equal(abandoned.subagentStatus, "completed");

  // 4. Parked on swarm_wait -> waiting (NOT killed)
  const waiting = classifySwarmMemberRuntimeStatus({
    rawMember: { phase: "RUNNING", wake_mode: "mentions", killed: false },
    transcriptRows: [
      { type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait" }] },
      { type: "GENERIC", status: "DONE" },
    ],
    transcriptMtimeMs: nowMs - 30_000,
    nowMs,
  });
  assert.equal(waiting.memberState, "waiting");
  assert.equal(waiting.subagentStatus, "completed");

  // 5. Killed member -> killed
  const killed = classifySwarmMemberRuntimeStatus({
    rawMember: { phase: "KILLED", desired_state: "KILLED", wake_mode: "working", killed: true },
    transcriptRows: [{ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }],
    transcriptMtimeMs: nowMs - 1_000,
    nowMs,
  });
  assert.equal(killed.memberState, "killed");
  assert.equal(killed.subagentStatus, "completed");

  // 6. Settled ERROR tool step -> failed
  const failed = classifySwarmMemberRuntimeStatus({
    rawMember: { phase: "RUNNING", wake_mode: "working", killed: false },
    transcriptRows: [{ type: "GENERIC", status: "ERROR", error: "Quota exhausted" }],
    transcriptMtimeMs: nowMs - SWARM_STEP_ERROR_SETTLE_MS - 5_000,
    nowMs,
  });
  assert.equal(failed.subagentStatus, "failed");
  assert.match(failed.errorText ?? "", /Quota exhausted/);

  // 7. Aborted DB tail step (STATUS_ABORTED=6) -> stopped, never working
  const abortedDb = classifySwarmMemberRuntimeStatus({
    rawMember: { phase: "RUNNING", wake_mode: "working", killed: false },
    transcriptRows: [{ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }],
    transcriptMtimeMs: nowMs - 300_000,
    dbTailAborted: true,
    nowMs,
  });
  assert.equal(abortedDb.memberState, "stopped");
  assert.equal(abortedDb.subagentStatus, "completed");

  // 8. Coordinator posted [done] without re-mentioning this worker (silent >= 60s) -> stopped
  const postDone = classifySwarmMemberRuntimeStatus({
    rawMember: { phase: "RUNNING", wake_mode: "working", killed: false },
    transcriptRows: [{ type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }],
    transcriptMtimeMs: nowMs - SWARM_STEP_ERROR_SETTLE_MS - 1_000,
    coordinatorDoneWithoutRematch: true,
    nowMs,
  });
  assert.equal(postDone.memberState, "stopped");
  assert.equal(postDone.subagentStatus, "completed");

  // 9. parseSwarmBoardDoneState detects coordinator [done] and tracks later re-mentions
  const doneBoard = parseSwarmBoardDoneState(
    [
      JSON.stringify({ seq: 106, agent: "coordinator", text: "@albato-scout-5 audit payouts" }),
      JSON.stringify({ seq: 112, agent: "coordinator", text: "[done] Shipped charts and payouts" }),
      JSON.stringify({ seq: 113, agent: "coordinator", text: "@recheck-worker verify one more thing" }),
    ].join("\n"),
  );
  assert.equal(doneBoard.hasDone, true);
  assert.equal(doneBoard.doneSeq, 112);
  assert.equal(doneBoard.mentionedAfterDone.has("albato-scout-5"), false);
  assert.equal(doneBoard.mentionedAfterDone.has("recheck-worker"), true);
});

test("summarizeSwarmLifecycle keeps standby Swarms inProgress and ignores unkilled monitor on finished Swarms", () => {
  const standby = summarizeSwarmLifecycle({
    swarmId: "s-standby",
    title: "Standby Swarm",
    members: [
      { name: "coordinator", role: "coordinator", memberState: "waiting", subagentStatus: "completed" },
      { name: "backend-author", role: "worker", memberState: "waiting", subagentStatus: "completed" },
      { name: "ui-author", role: "worker", memberState: "waiting", subagentStatus: "completed" },
      { name: "monitor", role: "worker", memberState: "waiting", subagentStatus: "completed" },
    ],
  });
  assert.equal(standby.phase, "standby");
  assert.equal(standby.inProgress, true);
  assert.equal(standby.primaryTotal, 2);
  assert.equal(standby.waitingCount, 2);
  assert.equal(standby.roleWorkerCount, 1);

  // Finished Swarm where coordinator killed all domain workers but left `monitor` alive
  const doneWithMonitor = summarizeSwarmLifecycle({
    swarmId: "s-done",
    title: "Finished Swarm",
    members: [
      { name: "backend-author", role: "worker", memberState: "killed", subagentStatus: "completed" },
      { name: "ui-author", role: "worker", memberState: "killed", subagentStatus: "completed" },
      { name: "monitor", role: "worker", memberState: "waiting", subagentStatus: "completed" },
    ],
  });
  assert.equal(doneWithMonitor.phase, "completed");
  assert.equal(doneWithMonitor.inProgress, false);
  assert.equal(doneWithMonitor.killedCount, 2);

  // Routine monitor heartbeat while all primary workers are standby must NEVER produce `0/N working`
  const monitorHeartbeatOnly = summarizeSwarmLifecycle({
    swarmId: "s-mon-hb",
    title: "Monitor Heartbeat",
    members: [
      { name: "backend-author", role: "worker", memberState: "waiting", subagentStatus: "completed" },
      { name: "ui-author", role: "worker", memberState: "waiting", subagentStatus: "completed" },
      { name: "monitor", role: "worker", memberState: "working", subagentStatus: "running" },
    ],
  });
  assert.equal(monitorHeartbeatOnly.phase, "standby");
  assert.equal(monitorHeartbeatOnly.inProgress, true);
  assert.equal(monitorHeartbeatOnly.workingCount, 0);
  const monPlan = planSidebarTreePresentation({
    tree: {
      agentId: "ag-mon-hb",
      workspaceId: "wks_mon_hb",
      rootConversationId: "s-mon-hb",
      subagentSummary: { total: 3, running: 1, completed: 2, failed: 0, maxDepth: 1, totalSubagentSteps: 40 },
      swarmMeta: monitorHeartbeatOnly,
      flatSubagents: [
        { conversationId: "c1", parentConversationId: "s-mon-hb", depth: 1, subAgentType: "Swarm Worker", role: "backend-author", status: "completed", swarmMemberState: "waiting", isSystemRoleWorker: false, stepCount: 15, updatedAt: "" },
        { conversationId: "c2", parentConversationId: "s-mon-hb", depth: 1, subAgentType: "Swarm Worker", role: "ui-author", status: "completed", swarmMemberState: "waiting", isSystemRoleWorker: false, stepCount: 15, updatedAt: "" },
        { conversationId: "c3", parentConversationId: "s-mon-hb", depth: 1, subAgentType: "Swarm Worker", role: "monitor", status: "running", swarmMemberState: "working", isSystemRoleWorker: true, stepCount: 10, updatedAt: "" },
      ],
    },
    isActiveWorkspace: true,
    allArchived: false,
    formatNodeName: (n) => n.role || n.subAgentType,
  });
  assert.equal(monPlan.headerLabel, "Swarm · 2 standby");
  assert.equal(monPlan.headerDotKind, "standby");
  assert.equal(monPlan.collapsed, true);
  assert.equal(monPlan.hiddenMonitorCount, 1);
});

test("planSidebarTreePresentation delivers low-noise defaults for background/active Swarms, standby, and multi-level /boost", () => {
  const activeSwarmTree: SidebarSubagentTreeLike = {
    agentId: "ag-swarm-1",
    workspaceId: "wks_swarm_1",
    rootConversationId: "conv-swarm-1",
    subagentSummary: { total: 5, running: 1, completed: 4, failed: 0, maxDepth: 1, totalSubagentSteps: 120 },
    swarmMeta: {
      swarmId: "conv-swarm-1",
      title: "Competitor Research v3",
      phase: "working",
      inProgress: true,
      primaryTotal: 4,
      workingCount: 1,
      waitingCount: 3,
      killedCount: 0,
      failedCount: 0,
      roleWorkerCount: 1,
      boardPostCount: 11,
    },
    flatSubagents: [
      { conversationId: "c-be", parentConversationId: "conv-swarm-1", depth: 1, subAgentType: "Swarm Worker", role: "backend-author", status: "completed", swarmMemberState: "waiting", isSystemRoleWorker: false, stepCount: 30, updatedAt: "2026-11-24T22:51:00Z" },
      { conversationId: "c-mon", parentConversationId: "conv-swarm-1", depth: 1, subAgentType: "Swarm Worker", role: "monitor", status: "completed", swarmMemberState: "waiting", isSystemRoleWorker: true, stepCount: 10, updatedAt: "2026-11-24T22:52:00Z" },
      { conversationId: "c-sc", parentConversationId: "conv-swarm-1", depth: 1, subAgentType: "Swarm Worker", role: "scout-architect", status: "completed", swarmMemberState: "waiting", isSystemRoleWorker: false, stepCount: 40, updatedAt: "2026-11-24T22:30:00Z" },
      { conversationId: "c-ui", parentConversationId: "conv-swarm-1", depth: 1, subAgentType: "Swarm Worker", role: "ui-author", status: "completed", swarmMemberState: "waiting", isSystemRoleWorker: false, stepCount: 25, updatedAt: "2026-11-24T22:50:00Z" },
      { conversationId: "c-ver", parentConversationId: "conv-swarm-1", depth: 1, subAgentType: "Swarm Worker", role: "verifier", status: "running", swarmMemberState: "working", isSystemRoleWorker: false, liveActivity: "edit_file handlers.ts", stepCount: 15, updatedAt: "2026-11-24T22:55:00Z" },
    ],
  };

  // 1. Inactive background Swarm in default `focused` density collapses to 1 informative line
  const bgPlan = planSidebarTreePresentation({
    tree: activeSwarmTree,
    isActiveWorkspace: false,
    allArchived: false,
    formatNodeName: (n) => n.role || n.subAgentType,
  });
  assert.equal(bgPlan.visible, true);
  assert.equal(bgPlan.kind, "swarm");
  assert.equal(bgPlan.collapsed, true);
  assert.equal(bgPlan.showBoardButton, true);
  assert.equal(bgPlan.showDepthPrefix, false);
  assert.equal(bgPlan.headerDotKind, "working");
  assert.equal(bgPlan.headerLabel, "Swarm · 1/4 · verifier");

  // 2. Active selected Swarm in default `focused` density expands ONLY working worker + folds 3 standby & 1 monitor
  const activePlan = planSidebarTreePresentation({
    tree: activeSwarmTree,
    isActiveWorkspace: true,
    allArchived: false,
    formatNodeName: (n) => n.role || n.subAgentType,
  });
  assert.equal(activePlan.visible, true);
  assert.equal(activePlan.collapsed, false);
  assert.equal(activePlan.headerLabel, "Swarm · 1/4 working");
  assert.equal(activePlan.visibleRows.length, 1);
  assert.equal(activePlan.visibleRows[0]?.displayName, "verifier"); // zero `L1 ` noise!
  assert.equal(activePlan.visibleRows[0]?.dotKind, "working");
  assert.equal(activePlan.visibleRows[0]?.rightLabel, "editing");
  assert.equal(activePlan.foldedCount, 4);
  assert.equal(activePlan.hiddenMonitorCount, 1);
  assert.equal(activePlan.foldedSummaryLabel, "+3 standby · 1 monitor");

  // 3. Expanding folded workers shows waiting workers as honest `standby` (hollow ring, NOT done)
  const unfoldedPlan = planSidebarTreePresentation({
    tree: activeSwarmTree,
    isActiveWorkspace: true,
    allArchived: false,
    showFoldedWorkers: true,
    formatNodeName: (n) => n.role || n.subAgentType,
  });
  assert.equal(unfoldedPlan.visibleRows.length, 5);
  assert.equal(unfoldedPlan.visibleRows[0]?.displayName, "verifier");
  const beRow = unfoldedPlan.visibleRows.find((r) => r.displayName === "backend-author");
  assert.equal(beRow?.dotKind, "standby");
  assert.equal(beRow?.rightLabel, "Standby");

  // 4. Opt-in legacy mode (`hideInactiveFinished: true`): inactive finished Swarm is hidden
  const finishedSwarmTree: SidebarSubagentTreeLike = {
    ...activeSwarmTree,
    subagentSummary: { total: 4, running: 0, completed: 4, failed: 0, maxDepth: 1, totalSubagentSteps: 200 },
    swarmMeta: {
      ...activeSwarmTree.swarmMeta!,
      phase: "completed",
      inProgress: false,
      workingCount: 0,
      waitingCount: 0,
      killedCount: 4,
    },
    flatSubagents: activeSwarmTree.flatSubagents.slice(0, 4).map((s) => ({
      ...s,
      status: "completed" as const,
      swarmMemberState: "killed" as const,
    })),
  };
  const legacyHide = { hideInactiveFinished: true };
  const bgDone = planSidebarTreePresentation({
    tree: finishedSwarmTree,
    isActiveWorkspace: false,
    allArchived: false,
    prefs: legacyHide,
    formatNodeName: (n) => n.role || n.subAgentType,
  });
  assert.equal(bgDone.visible, false);
  assert.equal(bgDone.hiddenReason, "inactive-finished");

  // Inactive CLOSED session with an old historical failed subagent is also hidden
  const closedOldFailed = planSidebarTreePresentation({
    tree: {
      agentId: "ag-old-fail",
      workspaceId: "wks_old_fail",
      rootConversationId: "conv-old-fail",
      agentStatus: "closed",
      subagentSummary: { total: 1, running: 0, completed: 0, failed: 1, maxDepth: 1, totalSubagentSteps: 5 },
      flatSubagents: [
        { conversationId: "c-f1", parentConversationId: "conv-old-fail", depth: 1, subAgentType: "research", role: "Extractor", status: "failed", stepCount: 5, updatedAt: "" },
      ],
    },
    isActiveWorkspace: false,
    allArchived: false,
    prefs: legacyHide,
    formatNodeName: (n) => n.role || n.subAgentType,
  });
  assert.equal(closedOldFailed.visible, false);
  assert.equal(closedOldFailed.hiddenReason, "inactive-finished");

  // Active opened finished Swarm keeps 1 quiet collapsed line with Board access
  const activeDone = planSidebarTreePresentation({
    tree: finishedSwarmTree,
    isActiveWorkspace: true,
    allArchived: false,
    formatNodeName: (n) => n.role || n.subAgentType,
  });
  assert.equal(activeDone.visible, true);
  assert.equal(activeDone.collapsed, true);
  assert.equal(activeDone.headerLabel, "Swarm · 4 done");
  assert.equal(activeDone.showBoardButton, true);

  // 5. Non-swarm multi-level `/boost` tree preserves `L1`/`L2` depth prefixes & collapsed active Done summary
  const boostTree: SidebarSubagentTreeLike = {
    agentId: "ag-boost",
    workspaceId: "wks_boost",
    rootConversationId: "conv-boost",
    subagentSummary: { total: 2, running: 0, completed: 2, failed: 0, maxDepth: 2, totalSubagentSteps: 40 },
    flatSubagents: [
      { conversationId: "c-l1", parentConversationId: "conv-boost", depth: 1, subAgentType: "DeepCoder", role: "Lead", status: "completed", stepCount: 20, updatedAt: "" },
      { conversationId: "c-l2", parentConversationId: "c-l1", depth: 2, subAgentType: "DeepCoderWorkerL0", role: "Worker", status: "completed", stepCount: 20, updatedAt: "" },
    ],
  };
  const boostPlan = planSidebarTreePresentation({
    tree: boostTree,
    isActiveWorkspace: true,
    allArchived: false,
    formatNodeName: (n) => n.subAgentType,
  });
  assert.equal(boostPlan.visible, true);
  assert.equal(boostPlan.kind, "subagents");
  assert.equal(boostPlan.collapsed, true);
  assert.equal(boostPlan.showDepthPrefix, true);
  assert.equal(boostPlan.headerLabel, "Subagents (2 · Done)");
  assert.equal(boostPlan.visibleRows[0]?.displayName, "L1 DeepCoder");
  assert.equal(boostPlan.visibleRows[1]?.displayName, "L2 DeepCoderWorkerL0");
});

test("executeManageSubagentsNative populates accurate swarmMeta and >90s working / standby states from disk", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-swarm-sidebar-native-"));
  try {
    const nowMs = Date.now();
    const rootCid = "aaaaaaaa-1111-2222-3333-444444444444";
    const workCid = "bbbbbbbb-1111-2222-3333-444444444444";
    const waitCid = "cccccccc-1111-2222-3333-444444444444";
    const monCid = "dddddddd-1111-2222-3333-444444444444";

    const brain = path.join(tmpHome, ".gemini", "antigravity-cli", "brain");
    const rootSwarmDir = path.join(brain, rootCid, ".system_generated", "swarm");
    const rootLogDir = path.join(brain, rootCid, ".system_generated", "logs");
    const workLogDir = path.join(brain, workCid, ".system_generated", "logs");
    const waitLogDir = path.join(brain, waitCid, ".system_generated", "logs");
    const monLogDir = path.join(brain, monCid, ".system_generated", "logs");
    const agentBucket = path.join(tmpHome, ".paseo", "agents", "proj");
    await Promise.all([
      fs.mkdir(rootSwarmDir, { recursive: true }),
      fs.mkdir(rootLogDir, { recursive: true }),
      fs.mkdir(workLogDir, { recursive: true }),
      fs.mkdir(waitLogDir, { recursive: true }),
      fs.mkdir(monLogDir, { recursive: true }),
      fs.mkdir(agentBucket, { recursive: true }),
    ]);

    await fs.writeFile(
      path.join(agentBucket, "ag-live-swarm.json"),
      JSON.stringify({
        id: "ag-live-swarm",
        workspaceId: "wks_live_swarm",
        provider: "antigravity",
        title: "Live Swarm Test",
        lastStatus: "running",
        updatedAt: new Date(nowMs).toISOString(),
        persistence: {
          metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: rootCid } } },
        },
      }),
    );

    await fs.writeFile(
      path.join(rootLogDir, "transcript.jsonl"),
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "/swarm build" })}\n`,
    );

    await fs.writeFile(
      path.join(rootSwarmDir, "members.json"),
      JSON.stringify({
        title: "Live Swarm Verification",
        members: {
          coordinator: { conversation_id: rootCid, role: "coordinator", phase: "RUNNING", wake_mode: "mentions", killed: false },
          "design-scout": { conversation_id: workCid, role: "worker", phase: "RUNNING", wake_mode: "working", killed: false },
          "legacy-auditor": { conversation_id: waitCid, role: "worker", phase: "RUNNING", wake_mode: "mentions", killed: false },
          monitor: { conversation_id: monCid, role: "worker", phase: "RUNNING", wake_mode: "mentions", killed: false },
        },
      }),
    );
    await fs.writeFile(
      path.join(rootSwarmDir, "board.jsonl"),
      `${JSON.stringify({ seq: 1, agent: "coordinator", text: "@design-scout start" })}\n`,
    );

    // Worker transcript last modified 4 minutes ago (> legacy 90s cutoff!) mid-turn
    const workTp = path.join(workLogDir, "transcript.jsonl");
    await fs.writeFile(
      workTp,
      `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "write_file", args: { Path: '"/repo/report.md"' } }] })}\n`,
    );
    const fourMinAgo = new Date(nowMs - 240_000);
    await fs.utimes(workTp, fourMinAgo, fourMinAgo);

    // Waiting worker parked cleanly on swarm_wait
    await fs.writeFile(
      path.join(waitLogDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait", args: {} }] }),
        JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "parked" }),
      ].join("\n") + "\n",
    );
    await fs.writeFile(
      path.join(monLogDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait", args: {} }] }),
        JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "parked" }),
      ].join("\n") + "\n",
    );

    invalidateAgentIndexCache({ homeDir: tmpHome });
    resetSubagentNativeCacheForTesting();

    const out = await executeManageSubagentsNative(
      { action: "tree", includeTimeline: false, limit: 10 },
      nowMs,
      { homeDir: tmpHome, nowMs: () => nowMs },
    );

    assert.equal(out.ok, true);
    assert.equal(out.trees.length, 1);
    const tr = out.trees[0]!;
    assert.ok(tr.swarmMeta, "swarmMeta must be populated for Swarm sessions");
    assert.equal(tr.swarmMeta.phase, "working");
    assert.equal(tr.swarmMeta.inProgress, true);
    assert.equal(tr.swarmMeta.primaryTotal, 2);
    assert.equal(tr.swarmMeta.workingCount, 1);
    assert.equal(tr.swarmMeta.waitingCount, 1);
    assert.equal(tr.swarmMeta.roleWorkerCount, 1);
    assert.equal(tr.swarmMeta.boardPostCount, 1);

    const scout = tr.flatSubagents.find((s) => s.role === "design-scout");
    const auditor = tr.flatSubagents.find((s) => s.role === "legacy-auditor");
    const monitor = tr.flatSubagents.find((s) => s.role === "monitor");
    assert.equal(scout?.status, "running");
    assert.equal(scout?.swarmMemberState, "working");
    assert.equal(scout?.liveActivity, "write_file report.md");
    assert.equal(auditor?.swarmMemberState, "waiting");
    assert.equal(auditor?.status, "completed");
    assert.equal(monitor?.isSystemRoleWorker, true);
  } finally {
    invalidateAgentIndexCache({ homeDir: tmpHome });
    resetSubagentNativeCacheForTesting();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("keep-mounted default (schema v2): finished trees stay as quiet rows until the parent is archived", () => {
  assert.equal(SWARM_SIDEBAR_SCHEMA_VERSION, 2);
  assert.equal(DEFAULT_SWARM_SIDEBAR_PREFS.hideInactiveFinished, false);
  const node = (id: string, depth = 1, status: "running" | "completed" | "failed" = "completed") => ({
    conversationId: id,
    parentConversationId: depth === 1 ? "root" : "c1",
    depth,
    subAgentType: "research",
    role: id,
    status,
    stepCount: 3,
    updatedAt: "",
  });
  const subTree = (n: number, extra: Partial<SidebarSubagentTreeLike> = {}): SidebarSubagentTreeLike => ({
    agentId: "ag",
    workspaceId: "wks",
    rootConversationId: "root",
    agentStatus: "closed",
    subagentSummary: { total: n, running: 0, completed: n, failed: 0, maxDepth: 1, totalSubagentSteps: 3 * n },
    flatSubagents: Array.from({ length: n }, (_, i) => node(`c${i + 1}`)),
    ...extra,
  });
  const plan = (tree: SidebarSubagentTreeLike, more: Record<string, unknown> = {}) =>
    planSidebarTreePresentation({
      tree,
      isActiveWorkspace: false,
      allArchived: false,
      formatNodeName: (n) => n.role,
      ...more,
    });

  // closed = ACP process idle, not archived: stays mounted.
  // V9: background threads keep fixed 1-line height in every state:
  // 1 subagent renders that row directly; 2+ subagents render 1 summary line until clicked.
  const one = plan(subTree(1));
  assert.equal(one.visible, true);
  assert.equal(one.collapsed, false);
  assert.equal(one.omitHeaderWhenDirect, true);
  assert.equal(one.visibleRows.length, 1);

  const two = plan(subTree(2));
  assert.equal(two.visible, true);
  assert.equal(two.collapsed, true);
  assert.equal(two.omitHeaderWhenDirect, false);
  assert.equal(two.visibleRows.length, 2);

  const three = plan(subTree(3));
  assert.equal(three.visible, true);
  assert.equal(three.collapsed, true);
  assert.equal(three.omitHeaderWhenDirect, false);

  // Only a really archived parent hides it.
  const archived = plan(subTree(2, { archived: true }));
  assert.equal(archived.visible, false);
  assert.equal(archived.hiddenReason, "parent-archived");

  // A manual toggle still wins over the quiet default (and keeps the toggleable header for 2+ rows).
  const twoExpanded = plan(subTree(2), { manualCollapsed: false });
  assert.equal(twoExpanded.collapsed, false);
  assert.equal(twoExpanded.omitHeaderWhenDirect, false);
  assert.equal(plan(subTree(3), { manualCollapsed: false }).collapsed, false);

  // Active trees: up to 3 direct rows without a header.
  const activeThree = planSidebarTreePresentation({
    tree: subTree(3, { subagentSummary: { total: 3, running: 1, completed: 2, failed: 0, maxDepth: 1, totalSubagentSteps: 9 }, flatSubagents: [node("c1", 1, "running"), node("c2"), node("c3")] }),
    isActiveWorkspace: true,
    allArchived: false,
    formatNodeName: (n) => n.role,
  });
  assert.equal(activeThree.collapsed, false);
  assert.equal(activeThree.omitHeaderWhenDirect, true);

  // Finished Swarm on a background thread: one collapsed line with Board access.
  const swarmDone: SidebarSubagentTreeLike = {
    ...subTree(2),
    swarmMeta: {
      swarmId: "root", title: "Swarm", phase: "completed", inProgress: false, primaryTotal: 2,
      workingCount: 0, waitingCount: 0, killedCount: 2, failedCount: 0, roleWorkerCount: 0, boardPostCount: 3,
    },
    flatSubagents: [
      { ...node("w1"), subAgentType: "Swarm Worker", swarmMemberState: "killed" as const },
      { ...node("w2"), subAgentType: "Swarm Worker", swarmMemberState: "killed" as const },
    ],
  };
  const swarm = plan(swarmDone);
  assert.equal(swarm.visible, true);
  assert.equal(swarm.kind, "swarm");
  assert.equal(swarm.collapsed, true);
  assert.equal(swarm.showBoardButton, true);
  assert.equal(swarm.omitHeaderWhenDirect, false);
});

test("soft-cleared nodes leave the plan with their descendants; a cleared tree hides as 'cleared'", () => {
  const tree: SidebarSubagentTreeLike = {
    agentId: "ag-x",
    workspaceId: "wks",
    rootConversationId: "root-x",
    subagentSummary: { total: 3, running: 0, completed: 3, failed: 0, maxDepth: 2, totalSubagentSteps: 9 },
    flatSubagents: [
      { conversationId: "c1", parentConversationId: "root-x", depth: 1, subAgentType: "a", role: "a", status: "completed", stepCount: 3, updatedAt: "" },
      { conversationId: "c1a", parentConversationId: "c1", depth: 2, subAgentType: "b", role: "b", status: "completed", stepCount: 3, updatedAt: "" },
      { conversationId: "c2", parentConversationId: "root-x", depth: 1, subAgentType: "c", role: "c", status: "completed", stepCount: 3, updatedAt: "" },
    ],
  };
  const base = { tree, isActiveWorkspace: true, allArchived: false, formatNodeName: (n: { role: string }) => n.role };
  const partial = planSidebarTreePresentation({ ...base, dismissedIds: new Set(["c1"]) });
  assert.equal(partial.clearedCount, 2);
  assert.deepEqual(partial.visibleRows.map((r) => r.node.conversationId), ["c2"]);
  assert.equal(partial.headerLabel, "Subagents (1 · Done)");

  const whole = planSidebarTreePresentation({ ...base, dismissedIds: new Set(["ag-x"]) });
  assert.equal(whole.visible, false);
  assert.equal(whole.hiddenReason, "cleared");
  assert.equal(whole.clearedCount, 3);

  const none = planSidebarTreePresentation({ ...base });
  assert.equal(none.clearedCount, 0);
  assert.equal(none.visibleRows.length, 3);
});

test("fillInheritedSubagentModels: inherit/empty models take the nearest ancestor's, aliases stay, default is never inherited", () => {
  const n = (id: string, parent: string, extra: { provider?: string; model?: string } = {}): FlatSubagentNode => ({
    conversationId: id, parentConversationId: parent, depth: parent === "root" ? 1 : 2, subAgentType: "t", role: id,
    promptPreview: "", status: "completed" as const, badge: "", stepCount: 0, toolCallCount: 0, lastToolName: "",
    lastMessagePreview: "", lastErrorText: "", updatedAt: "", mtimeAgeSeconds: 0, transcriptPath: "",
    nestedSubagentCount: 0, nestedRunningCount: 0, ...extra,
  });
  const input = [
    n("a", "root"),
    n("a1", "a", { model: "flash" }),
    n("a1x", "a1"),
    n("swarm", "root", { model: "gemini-4-hydrogen" }),
    n("cross", "root", { provider: "claude", model: "claude-opus-5-5" }),
  ];
  const out = fillInheritedSubagentModels(input, { provider: "antigravity", model: "gemini-4-neon" });
  const got = Object.fromEntries(out.map((x) => [x.conversationId, `${x.provider ?? ""}/${x.model ?? ""}`]));
  assert.deepEqual(got, {
    a: "antigravity/gemini-4-neon",
    a1: "antigravity/flash",
    a1x: "antigravity/flash",
    swarm: "antigravity/gemini-4-hydrogen",
    cross: "claude/claude-opus-5-5",
  });
  assert.equal(input[0]!.model, undefined, "input not mutated");
  const noRoot = fillInheritedSubagentModels([n("z", "root")], { provider: "antigravity", model: "default" });
  assert.equal(noRoot[0]!.model, undefined);
  assert.equal(noRoot[0]!.provider, "antigravity");
});

// T-196 Wave 5: Legacy 900c50c coexistence, E1-E6/E8-E13 regression & shared-identifier gate
import "./subagents-tree-legacy-isolation.test.ts";
import "./round2-legacy-isolation.test.ts";
import "./round3-review-fixes.test.ts";
import "./round4-g1-g2.test.ts";
import "./round5-sidebar-visible-prefetch.test.ts";
import "./shortcut-ownership-e16.test.ts";
import "./legacy-shared-identifiers.test.ts";
