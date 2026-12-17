import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  buildSwarmLiveCardData,
  extractAntigravityConversationIdFromAgentDoc,
  extractSwarmSidecarQuery,
  isBareSwarmBoardCommand,
  isSwarmSidecarUrl,
  parseWorkflowTaskLog,
  resolveScopedSwarmSelection,
  selectSwarmLiveCardAnchor,
  shouldAutoOpenSwarmPanel,
  type LocalSwarmSummary,
} from "../shared/swarm-workflow-contracts";
import {
  checkOverlayNativeSlashPassthrough,
  disposeSwarmBoardBridge,
  handleInspectSwarmWorkflow,
  listLocalSwarms,
  listLocalWorkflows,
  locateOfficialSwarmBoard,
  readSwarmSnapshotDirect,
} from "../server/swarm-workflow-handlers";

after(async () => {
  await disposeSwarmBoardBridge();
});

test("sidecar://swarm URL and bare /swarm board classifiers distinguish UI actions from real swarm tasks", () => {
  assert.equal(isSwarmSidecarUrl("sidecar://swarm/swarm_board/?auto_open=false"), true);
  assert.equal(isSwarmSidecarUrl("sidecar://swarm/swarm_board/?tab=graph&conversationId=583b3339-28ec-463c-8171-cbe4eb2f0316"), true);
  assert.equal(isSwarmSidecarUrl("sidecar://dashboard"), false);
  assert.equal(isSwarmSidecarUrl("conversation://583b3339-28ec-463c-8171-cbe4eb2f0316"), false);

  const q = extractSwarmSidecarQuery(
    "sidecar://swarm/swarm_board/?tab=graph&conversationId=583b3339-28ec-463c-8171-cbe4eb2f0316",
  );
  assert.equal(q.tab, "graph");
  assert.equal(q.conversationId, "583b3339-28ec-463c-8171-cbe4eb2f0316");

  // Bare /swarm board is intercepted as local UI command; real /swarm tasks must NEVER be intercepted.
  assert.equal(isBareSwarmBoardCommand("/swarm board"), true);
  assert.equal(isBareSwarmBoardCommand("  /swarm board --channel ui  "), true);
  assert.equal(isBareSwarmBoardCommand("/swarm build a 3d mini golf game"), false);
  assert.equal(isBareSwarmBoardCommand("/swarm board game generator"), false);
  assert.equal(isBareSwarmBoardCommand("/swarm"), false);
});

test("parseWorkflowTaskLog extracts phases, workflow child agents with conversation IDs, logs, and output", () => {
  const sampleLog = [
    "- Starting Rollout Workflow",
    "- [phase] Stage 1: Parallel Build",
    "- Stage 1 log line",
    '- [agent:self] Backend Author: done (7435cd0a-6c2a-456e-9ea9-aad69efd3657): {"files": 13}',
    '- [agent:self] Frontend Author: done (6bd78952-2d93-428c-bdae-9d6876a66840): {"files": 4}',
    "- [phase] Stage 2: Security Review",
    '- [agent:research] Security Reviewer: done (8e05581d-0b6c-41ad-a383-387ce64f5ac8): OK',
    "Output:",
    "WORKFLOW_DONE",
  ].join("\n");

  const parsed = parseWorkflowTaskLog(sampleLog);
  assert.equal(parsed.inferredStatus, "completed");
  assert.equal(parsed.output, "WORKFLOW_DONE");
  assert.equal(parsed.agents.length, 3);
  assert.equal(parsed.agents[0]?.role, "Backend Author");
  assert.equal(parsed.agents[0]?.childConversationId, "7435cd0a-6c2a-456e-9ea9-aad69efd3657");
  assert.equal(parsed.agents[2]?.typeName, "research");
  assert.ok(parsed.phases.some((p) => p.name === "Stage 1: Parallel Build" && p.agents.length === 2));
  assert.ok(parsed.phases.some((p) => p.name === "Stage 2: Security Review" && p.agents.length === 1));
});

test("listLocalSwarms, readSwarmSnapshotDirect, and listLocalWorkflows parse synthetic brain artifacts accurately", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-swarm-wf-test-"));
  try {
    const swarmCid = "11111111-2222-3333-4444-555555555555";
    const workerCid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const swarmDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", swarmCid, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        title: "NEONPUTT 84 Mini Golf",
        members: {
          coordinator: {
            conversation_id: swarmCid,
            role: "coordinator",
            model: "gemini-4-neon-xhigh",
            wake_mode: "mentions",
            last_read_seq: 2,
            killed: false,
          },
          engine: {
            conversation_id: workerCid,
            role: "worker",
            model: "gemini-4-neon-xhigh",
            wake_mode: "working",
            last_read_seq: 2,
            killed: false,
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({ seq: 1, agent: "coordinator", text: "@engine build physics", time: "2026-11-20 00:10:00", kind: "brief" }),
        JSON.stringify({ seq: 2, agent: "engine", text: "@coordinator [done] physics ready", time: "2026-11-20 00:12:00" }),
      ].join("\n") + "\n",
    );

    const swarms = await listLocalSwarms(tmpHome, 10);
    assert.equal(swarms.length, 1);
    assert.equal(swarms[0]?.title, "NEONPUTT 84 Mini Golf");
    assert.equal(swarms[0]?.memberCount, 2);
    assert.equal(swarms[0]?.activeCount, 1);
    assert.equal(swarms[0]?.postCount, 2);

    const snap = await readSwarmSnapshotDirect(workerCid, tmpHome);
    assert.ok(snap, "resolving by worker conversationId finds parent swarm");
    assert.equal(snap.swarmId, swarmCid);
    assert.equal(snap.messages.length, 2);

    // Verify Paseo 0.16+ persistence.metadata.pluginProviderPersistence + sessionId mapping resolution
    const agentsBucket = path.join(tmpHome, ".paseo", "agents", "test-ws");
    fs.mkdirSync(agentsBucket, { recursive: true });
    fs.writeFileSync(
      path.join(agentsBucket, "agent-swarm-016.json"),
      JSON.stringify({
        id: "agent-swarm-016",
        workspaceId: "wks_swarm_016",
        title: "Mini Golf Session",
        updatedAt: "2026-11-20T12:00:00.000Z",
        runtimeInfo: {
          provider: "antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: swarmCid } })}`,
        },
        persistence: {
          provider: "antigravity",
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: swarmCid } })}`,
          metadata: {
            pluginProviderPersistence: {
              version: 1,
              data: { conversationId: swarmCid },
            },
          },
        },
      }),
    );

    const mappedSwarms = await listLocalSwarms(tmpHome, 10);
    assert.equal(mappedSwarms[0]?.paseoAgentId, "agent-swarm-016");
    assert.equal(mappedSwarms[0]?.paseoWorkspaceId, "wks_swarm_016");

    const wfCid = "99999999-8888-7777-6666-555555555555";
    const wfLogsDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", wfCid, ".system_generated", "logs");
    const wfTasksDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", wfCid, ".system_generated", "tasks");
    fs.mkdirSync(wfLogsDir, { recursive: true });
    fs.mkdirSync(wfTasksDir, { recursive: true });
    const logPath = path.join(wfTasksDir, "task-5.log");
    fs.writeFileSync(
      logPath,
      [
        "- [phase] Audit Phase",
        "- [agent:self] Auditor: done (12121212-3434-5656-7878-909090909090): 0 bugs",
        "Output:",
        "AUDIT_CLEAN",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(wfLogsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "run_workflow", args: { Description: '"Security Audit Pipeline"', ScriptPath: '"/tmp/audit.py"' } }],
        }),
        JSON.stringify({
          step_index: 5,
          type: "GENERIC",
          status: "RUNNING",
          content: `Tool is running as a background task with task id: ${wfCid}/task-5\nTask logs are available at: file://${logPath}`,
        }),
        JSON.stringify({
          step_index: 6,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `Task id "${wfCid}/task-5" finished with result:\nWorkflow completed.`,
        }),
      ].join("\n") + "\n",
    );

    const workflows = await listLocalWorkflows(tmpHome, null, 10);
    assert.equal(workflows.length, 1);
    assert.equal(workflows[0]?.description, "Security Audit Pipeline");
    assert.equal(workflows[0]?.status, "completed");
    assert.equal(workflows[0]?.phases.length, 1);
    assert.equal(workflows[0]?.agents[0]?.childConversationId, "12121212-3434-5656-7878-909090909090");
    assert.equal(workflows[0]?.output, "AUDIT_CLEAN");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("live official swarm_board bridge starts cleanly, serves Paseo preload.js and real /api/swarm", async () => {
  const located = await locateOfficialSwarmBoard();
  if (!located) {
    // Skip only on machines without Antigravity installed
    return;
  }
  const res = await handleInspectSwarmWorkflow({ action: "probe", limit: 10 });
  assert.equal(res.bridge.running, true, `bridge should be running: ${res.bridge.lastError}`);
  assert.ok(res.bridge.proxyUrl, "proxyUrl should be populated");
  assert.ok(res.probe, "probe payload should be present");
  assert.equal(res.probe.ok, true, `all probe checks should pass: ${JSON.stringify(res.probe.checks)}`);
  assert.equal(res.probe.preloadOk, true);
  assert.equal(res.probe.apiSwarmOk, true);
  assert.equal(res.probe.nativeSlashPassthroughOk, true);
  assert.ok(
    res.probe.checks.some((c) => c.name === "scope_isolation_guard" && c.ok),
    "scope_isolation_guard probe check must pass",
  );
  assert.equal(res.bridge.features.graph, true);
  assert.equal(res.bridge.features.hive, true);

  // Verify live HTTP response of /preload.js contains Paseo postMessage bridge and theme-change handler
  const preloadBody = await new Promise<string>((resolve, reject) => {
    http
      .get(`${res.bridge.proxyUrl}/preload.js`, (resp) => {
        let data = "";
        resp.setEncoding("utf8");
        resp.on("data", (c) => (data += c));
        resp.on("end", () => resolve(data));
      })
      .on("error", reject);
  });
  assert.ok(preloadBody.includes("paseo-swarm-open-conversation"));
  assert.ok(preloadBody.includes("theme-change"));
  assert.ok(preloadBody.includes('button.o2-progh[data-o2="doneOpen"]'));
  assert.ok(preloadBody.includes("maybeAutoExpandDoneTasks"));
});

test("extractAntigravityConversationIdFromAgentDoc and buildSwarmLiveCardData handle live & replayed formats", () => {
  const cid = "15b1b546-5f5e-4e78-9249-7f1e18e65515";
  assert.equal(
    extractAntigravityConversationIdFromAgentDoc({
      persistence: {
        metadata: { pluginProviderPersistence: { version: 1, data: { conversationId: cid } } },
      },
    }),
    cid,
  );
  assert.equal(
    extractAntigravityConversationIdFromAgentDoc({
      runtimeInfo: {
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: cid } })}`,
      },
    }),
    cid,
  );
  assert.equal(
    extractAntigravityConversationIdFromAgentDoc({
      persistence: { data: { conversationId: cid } },
    }),
    cid,
  );
  // Paseo 0.17.4+ ACP Antigravity provider stores `data.sessionId` instead of `data.conversationId`.
  const acpCid = "95419fba-7653-4994-9ab3-4787f74761e2";
  assert.equal(
    extractAntigravityConversationIdFromAgentDoc({
      persistence: {
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: acpCid } })}`,
        metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: acpCid } } },
      },
    }),
    acpCid,
  );
  assert.equal(
    extractAntigravityConversationIdFromAgentDoc({
      runtimeInfo: {
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: acpCid } })}`,
      },
    }),
    acpCid,
  );

  const liveAdd = buildSwarmLiveCardData(
    {
      type: "tool_call",
      callId: "call_1",
      name: "swarm",
      status: "running",
      detail: {
        type: "unknown",
        input: { action: "add", name: "core-cache", brief: "Own tikhub_cache.py" },
        output: null,
      },
    },
    "streaming",
  );
  assert.ok(liveAdd);
  assert.equal(liveAdd.action, "add");
  assert.equal(liveAdd.memberName, "core-cache");
  assert.equal(liveAdd.isLiveStreaming, true);

  const replayTitle = buildSwarmLiveCardData(
    {
      type: "tool_call",
      callId: "call_2",
      name: "swarm",
      status: "completed",
      detail: {
        type: "plain_text",
        label: "Swarm (title) · TikHub Quota Observability",
        text: "TikHub Quota Observability",
      },
    },
    "complete",
  );
  assert.ok(replayTitle);
  assert.equal(replayTitle.action, "title");
  assert.equal(replayTitle.title, "TikHub Quota Observability");
  assert.equal(replayTitle.isLiveStreaming, false);

  assert.equal(
    buildSwarmLiveCardData({
      type: "tool_call",
      callId: "call_3",
      name: "run_command",
      status: "completed",
      detail: { type: "shell", command: "ls" },
    }),
    null,
  );
});

test("inspect_swarm_snapshot isolates workspace scope and skips heavy workflow scanning", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-swarm-scope-"));
  try {
    const swarmCid = "22222222-3333-4444-5555-666666666666";
    const swarmDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", swarmCid, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Scoped Swarm",
        members: {
          coordinator: { conversation_id: swarmCid, role: "coordinator", killed: false, wake_mode: "mentions" },
        },
      }),
    );
    fs.writeFileSync(
      path.join(swarmDir, "board.jsonl"),
      JSON.stringify({ seq: 1, agent: "coordinator", text: "init", time: "2026-11-20 10:00:00" }) + "\n",
    );
    const bucket = path.join(tmpHome, ".paseo", "agents", "ws1");
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(
      path.join(bucket, "ag-1.json"),
      JSON.stringify({
        id: "ag-1",
        workspaceId: "wks_owned",
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: swarmCid } })}`,
        },
      }),
    );

    const owned = await handleInspectSwarmWorkflow(
      { action: "inspect_swarm_snapshot", workspaceId: "wks_owned", limit: 10 },
      undefined,
      { homeDir: tmpHome },
    );
    assert.equal(owned.ok, true);
    assert.equal(owned.resolvedConversationId, swarmCid);
    assert.equal(owned.activeSwarmSnapshot?.swarmId, swarmCid);
    assert.equal(owned.workflows.length, 0);

    const unrelated = await handleInspectSwarmWorkflow(
      { action: "inspect_swarm_snapshot", workspaceId: "wks_unrelated", limit: 10 },
      undefined,
      { homeDir: tmpHome },
    );
    assert.equal(unrelated.ok, true);
    assert.equal(unrelated.resolvedConversationId, null);
    assert.equal(unrelated.activeSwarmSnapshot, null);
    assert.equal(unrelated.scopeStatus, "awaiting_swarm");

    // Regression: `status` and `ensure_board_server` with an explicit workspace scope MUST ALSO
    // never silently substitute an unrelated thread's swarm (`swarms[0]`).
    const unrelatedStatus = await handleInspectSwarmWorkflow(
      { action: "status", workspaceId: "wks_unrelated", limit: 10 },
      undefined,
      { homeDir: tmpHome },
    );
    assert.equal(unrelatedStatus.ok, true);
    assert.equal(unrelatedStatus.resolvedConversationId, null);
    assert.equal(unrelatedStatus.activeSwarmSnapshot, null);
    assert.equal(unrelatedStatus.scopeStatus, "awaiting_swarm");

    // Regression: when a workspace has an OLD agent with a swarm and a NEW agent without one,
    // requesting the new `agentId` strictly resolves to the new agent (never steals the old swarm).
    const newCid = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    fs.writeFileSync(
      path.join(bucket, "ag-new.json"),
      JSON.stringify({
        id: "ag-new",
        workspaceId: "wks_owned",
        updatedAt: "2026-11-24T12:00:00.000Z",
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: newCid } })}`,
          metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: newCid } } },
        },
      }),
    );
    const newAgentStatus = await handleInspectSwarmWorkflow(
      { action: "status", workspaceId: "wks_owned", agentId: "ag-new", limit: 10 },
      undefined,
      { homeDir: tmpHome },
    );
    assert.equal(newAgentStatus.resolvedConversationId, newCid);
    assert.equal(newAgentStatus.activeSwarmSnapshot, null);
    assert.equal(newAgentStatus.scopeStatus, "awaiting_swarm");

    // Self-healing: even while the 10s `swarmDirIndexCache` is hot, creating `members.json` for
    // `newCid` is immediately discovered on the very next scoped call without waiting for TTL.
    const newSwarmDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", newCid, ".system_generated", "swarm");
    fs.mkdirSync(newSwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(newSwarmDir, "members.json"),
      JSON.stringify({
        title: "Fresh Self-Healed Swarm",
        members: {
          coordinator: { conversation_id: newCid, role: "coordinator", killed: false, wake_mode: "working" },
        },
      }),
    );
    const healed = await handleInspectSwarmWorkflow(
      { action: "status", workspaceId: "wks_owned", agentId: "ag-new", limit: 10 },
      undefined,
      { homeDir: tmpHome },
    );
    assert.equal(healed.resolvedConversationId, newCid);
    assert.equal(healed.activeSwarmSnapshot?.swarmId, newCid);
    assert.equal(healed.activeSwarmSnapshot?.title, "Fresh Self-Healed Swarm");
    assert.equal(healed.scopeStatus, "owned");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("resolveScopedSwarmSelection and shouldAutoOpenSwarmPanel prevent cross-thread bleed and focus theft", () => {
  const morningSwarm: LocalSwarmSummary = {
    swarmId: "0ac40c8e-0dee-47f4-85f4-f8674a30b54e",
    title: "Paseo Powerpack perf & hygiene",
    appDataRoot: "/tmp/ag",
    appDataLabel: "antigravity-app",
    memberCount: 9,
    activeCount: 0,
    waitingCount: 3,
    killedCount: 6,
    postCount: 28,
    hasOverview: true,
    hasPlan: true,
    updatedAtMs: Date.now() - 3600_000,
    paseoAgentId: null,
    paseoWorkspaceId: null,
    paseoTitle: null,
    members: [],
  };
  const currentCid = "95419fba-7653-4994-9ab3-4787f74761e2";

  // 1. Newly started session before members.json exists: MUST wait on its own cid, NEVER fall back to morningSwarm!
  const awaiting = resolveScopedSwarmSelection({
    workspaceId: "srv_local:wks_43e7229eb0422538",
    resolvedConversationId: currentCid,
    manualConversationId: null,
    swarms: [morningSwarm],
  });
  assert.equal(awaiting.mode, "awaiting-current");
  assert.equal(awaiting.effectiveConversationId, currentCid);
  assert.equal(awaiting.activeSwarm, null);
  assert.equal(awaiting.isForeignSwarm, false);

  // 2. Empty workspace without a conversation yet: MUST show empty-workspace, NEVER morningSwarm!
  const emptyWs = resolveScopedSwarmSelection({
    workspaceId: "wks_brand_new",
    resolvedConversationId: null,
    manualConversationId: null,
    swarms: [morningSwarm],
  });
  assert.equal(emptyWs.mode, "empty-workspace");
  assert.equal(emptyWs.effectiveConversationId, "");
  assert.equal(emptyWs.activeSwarm, null);
  assert.equal(emptyWs.isForeignSwarm, false);

  // 3. Explicit manual pick of morningSwarm marks it clearly as foreign so UI shows "Other session" banner.
  const manualForeign = resolveScopedSwarmSelection({
    workspaceId: "wks_43e7229eb0422538",
    resolvedConversationId: currentCid,
    manualConversationId: morningSwarm.swarmId,
    swarms: [morningSwarm],
  });
  assert.equal(manualForeign.mode, "active-swarm");
  assert.equal(manualForeign.effectiveConversationId, morningSwarm.swarmId);
  assert.equal(manualForeign.isForeignSwarm, true);
  assert.equal(manualForeign.isManualSelection, true);

  // 4. Once current session's own swarm lands on disk, it binds directly and is NOT foreign.
  const ownSwarm: LocalSwarmSummary = {
    ...morningSwarm,
    swarmId: currentCid,
    title: "Notion Vision-Stage-Goals Relational Schema",
    paseoWorkspaceId: "wks_43e7229eb0422538",
  };
  const owned = resolveScopedSwarmSelection({
    workspaceId: "srv_local:wks_43e7229eb0422538",
    resolvedConversationId: currentCid,
    manualConversationId: null,
    swarms: [morningSwarm, ownSwarm],
  });
  assert.equal(owned.mode, "active-swarm");
  assert.equal(owned.effectiveConversationId, currentCid);
  assert.equal(owned.activeSwarm?.title, "Notion Vision-Stage-Goals Relational Schema");
  assert.equal(owned.isForeignSwarm, false);

  // 5. Auto-open guard checks
  assert.equal(
    shouldAutoOpenSwarmPanel({
      enableNativeSwarmBridge: true,
      autoOpenSwarmTabOnStart: false,
      swarmId: currentCid,
      workspaceId: "wks_43e7229eb0422538",
      activeWorkspaceId: "wks_43e7229eb0422538",
      action: "add",
      isLiveStreaming: true,
      memberCount: 2,
    }).allow,
    false,
  );
  assert.equal(
    shouldAutoOpenSwarmPanel({
      enableNativeSwarmBridge: true,
      autoOpenSwarmTabOnStart: true,
      swarmId: currentCid,
      workspaceId: "wks_43e7229eb0422538",
      activeWorkspaceId: "wks_43e7229eb0422538",
      action: "status",
      isLiveStreaming: true,
      memberCount: 3,
    }).allow,
    false,
  );
  assert.equal(
    shouldAutoOpenSwarmPanel({
      enableNativeSwarmBridge: true,
      autoOpenSwarmTabOnStart: true,
      swarmId: currentCid,
      workspaceId: "wks_43e7229eb0422538",
      activeWorkspaceId: "wks_43e7229eb0422538",
      action: "add",
      isLiveStreaming: false,
      memberCount: 3,
    }).allow,
    false,
  );
  assert.equal(
    shouldAutoOpenSwarmPanel({
      enableNativeSwarmBridge: true,
      autoOpenSwarmTabOnStart: true,
      swarmId: currentCid,
      workspaceId: "wks_43e7229eb0422538",
      activeWorkspaceId: "wks_other",
      action: "add",
      isLiveStreaming: true,
      memberCount: 3,
    }).allow,
    false,
  );
  assert.equal(
    shouldAutoOpenSwarmPanel({
      enableNativeSwarmBridge: true,
      autoOpenSwarmTabOnStart: true,
      swarmId: currentCid,
      workspaceId: "wks_43e7229eb0422538",
      activeWorkspaceId: "srv_local:wks_43e7229eb0422538",
      action: "add",
      isLiveStreaming: true,
      memberCount: 2,
    }).allow,
    true,
  );
});

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function auditSwarmScopeContracts(sources: {
  clientFiles: Array<{ relPath: string; content: string }>;
  contractsSrc: string;
  handlersSrc: string;
  panelSrc: string;
  webSrc: string;
  liveCardSrc: string;
  mainWebSrc: string;
}): string[] {
  const issues: string[] = [];
  if (sources.clientFiles.length === 0) {
    issues.push("INCONCLUSIVE: zero client files matched for zero-arg extractCurrentRouteAgentId scan");
  }
  for (const { relPath, content } of sources.clientFiles) {
    const clean = stripJsComments(content);
    if (/\bextractCurrentRouteAgentId\s*\(\s*\)/.test(clean)) {
      issues.push(
        `${relPath}: 0-arg extractCurrentRouteAgentId() silently returns null; pass window.location.pathname explicitly or use extractCurrentWorkspaceAndAgent(document, window) from client/session-lineage-web.ts`,
      );
    }
  }
  const panelClean = stripJsComments(sources.panelSrc);
  if (/\bswarms\s*\[\s*0\s*\]/.test(panelClean)) {
    issues.push(
      "client/swarm-panel.tsx: direct swarms[0] fallback hijacks empty/new sessions to another thread's swarm; use resolveScopedSwarmSelection from shared/swarm-workflow-contracts.ts",
    );
  }
  if (!panelClean.includes("resolveScopedSwarmSelection")) {
    issues.push(
      "client/swarm-panel.tsx: missing resolveScopedSwarmSelection SSOT import/usage from shared/swarm-workflow-contracts.ts",
    );
  }
  if (/\bconsumePendingSwarmOpenRequest\s*\(\s*\)/.test(panelClean)) {
    issues.push(
      "client/swarm-panel.tsx: unscoped consumePendingSwarmOpenRequest() steals other workspaces' open requests; pass workspaceId",
    );
  }
  const webClean = stripJsComments(sources.webSrc);
  if (/DEFAULT_SWARM_WORKFLOW_PREFS[\s\S]{0,400}autoOpenSwarmTabOnStart\s*:\s*true/.test(webClean)) {
    issues.push(
      "client/swarm-workflow-web.ts: DEFAULT_SWARM_WORKFLOW_PREFS.autoOpenSwarmTabOnStart must default to false (opt-in) to prevent surprise tab popups on session entry",
    );
  }
  if (!webClean.includes("shouldAutoOpenSwarmPanel")) {
    issues.push(
      "client/swarm-workflow-web.ts: missing shouldAutoOpenSwarmPanel policy gate from shared/swarm-workflow-contracts.ts",
    );
  }
  const contractsClean = stripJsComments(sources.contractsSrc);
  if (!contractsClean.includes("pluginData?.sessionId")) {
    issues.push(
      "shared/swarm-workflow-contracts.ts: extractAntigravityConversationIdFromAgentDoc must parse Paseo 0.17.4+ ACP data.sessionId alongside legacy data.conversationId",
    );
  }
  const handlersClean = stripJsComments(sources.handlersSrc);
  if (!/targetCid\s*=\s*hasExplicitScope\s*\?/.test(handlersClean)) {
    issues.push(
      "server/swarm-workflow-handlers.ts: scoped RPC actions (ensure_board_server/status/inspect_swarm_snapshot) must guard targetCid with hasExplicitScope so swarms[0] is never substituted",
    );
  }
  if (
    !handlersClean.includes("vec-acp-slash-v1") ||
    !/const ok\s*=\s*hasAcpProvider\s*&&\s*noFakeSwarmDirective\s*&&\s*hasAcpSlashWrapper\s*&&\s*hasDeferredExemptSwarm/.test(
      handlersClean,
    )
  ) {
    issues.push(
      "server/swarm-workflow-handlers.ts: checkOverlayNativeSlashPassthrough on Paseo 0.17.4+ ACP must verify vec-acp-slash-v1 AND VEC_DEFERRED_EXEMPT_TOOLS instead of passing on bare runAcpProvider",
    );
  }
  const liveCardClean = stripJsComments(sources.liveCardSrc);
  if (!liveCardClean.includes("selectSwarmLiveCardAnchor") || /const\s*\[\s*isAnchor\s*\]\s*=\s*useState/.test(liveCardClean)) {
    issues.push(
      "client/swarm-live-card.tsx: SwarmLiveCard must elect anchors reactively via selectSwarmLiveCardAnchor (never freeze useState([isAnchor]) on the first models/status probe)",
    );
  }
  const mainWebClean = stripJsComments(sources.mainWebSrc);
  if (!/INLINE_ELIGIBLE_BUILTIN_COMMANDS\s*=\s*new Set\(\[[\s\S]*?"run-workflow"/.test(mainWebClean)) {
    issues.push(
      "client/web.ts: INLINE_ELIGIBLE_BUILTIN_COMMANDS must include \"run-workflow\" alongside \"swarm\" so inline /run-workflow stays eligible",
    );
  }
  return issues;
}

test("Contract guard self-test: flags every Swarm scope-bleed, frozen-anchor & ACP-probe regression (RED) and passes real repo (GREEN)", () => {
  const root = path.join(import.meta.dirname, "..");
  const contractsSrc = fs.readFileSync(path.join(root, "shared/swarm-workflow-contracts.ts"), "utf8");
  const handlersSrc = fs.readFileSync(path.join(root, "server/swarm-workflow-handlers.ts"), "utf8");
  const panelSrc = fs.readFileSync(path.join(root, "client/swarm-panel.tsx"), "utf8");
  const webSrc = fs.readFileSync(path.join(root, "client/swarm-workflow-web.ts"), "utf8");
  const liveCardSrc = fs.readFileSync(path.join(root, "client/swarm-live-card.tsx"), "utf8");
  const mainWebSrc = fs.readFileSync(path.join(root, "client/web.ts"), "utf8");
  const clientFiles = [
    "index.client.tsx",
    ...fs
      .readdirSync(path.join(root, "client"))
      .filter((f) => /\.tsx?$/.test(f) && fs.statSync(path.join(root, "client", f)).isFile())
      .map((f) => `client/${f}`),
  ].map((relPath) => ({ relPath, content: fs.readFileSync(path.join(root, relPath), "utf8") }));

  assert.ok(clientFiles.length >= 20, `expected >=20 client files, found ${clientFiles.length}`);

  // RED proofs on real past mistake classes
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles: [{ relPath: "client/bad.tsx", content: "const x = extractCurrentRouteAgentId() ?? '';" }],
      contractsSrc,
      handlersSrc,
      panelSrc,
      webSrc,
      liveCardSrc,
      mainWebSrc,
    }).some((m) => m.includes("extractCurrentRouteAgentId()")),
    "must flag 0-arg extractCurrentRouteAgentId()",
  );
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles,
      contractsSrc,
      handlersSrc,
      panelSrc: `${panelSrc}\nconst leaked = swarms[0]?.swarmId;`,
      webSrc,
      liveCardSrc,
      mainWebSrc,
    }).some((m) => m.includes("swarms[0]")),
    "must flag swarms[0] fallback in swarm-panel.tsx",
  );
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles,
      contractsSrc,
      handlersSrc,
      panelSrc: panelSrc.replace("consumePendingSwarmOpenRequest(workspaceId)", "consumePendingSwarmOpenRequest()"),
      webSrc,
      liveCardSrc,
      mainWebSrc,
    }).some((m) => m.includes("consumePendingSwarmOpenRequest()")),
    "must flag unscoped consumePendingSwarmOpenRequest()",
  );
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles,
      contractsSrc,
      handlersSrc,
      panelSrc,
      webSrc: webSrc.replace("autoOpenSwarmTabOnStart: false,", "autoOpenSwarmTabOnStart: true,"),
      liveCardSrc,
      mainWebSrc,
    }).some((m) => m.includes("autoOpenSwarmTabOnStart")),
    "must flag autoOpenSwarmTabOnStart: true default",
  );
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles,
      contractsSrc: contractsSrc.replace("pluginData?.sessionId", "pluginData?.conversationId"),
      handlersSrc,
      panelSrc,
      webSrc,
      liveCardSrc,
      mainWebSrc,
    }).some((m) => m.includes("data.sessionId")),
    "must flag missing ACP data.sessionId extraction",
  );
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles,
      contractsSrc,
      handlersSrc: handlersSrc.replace(/const targetCid\s*=\s*hasExplicitScope\s*\?/, "const targetCid = false ?"),
      panelSrc,
      webSrc,
      liveCardSrc,
      mainWebSrc,
    }).some((m) => m.includes("hasExplicitScope")),
    "must flag missing server hasExplicitScope guard",
  );
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles,
      contractsSrc,
      handlersSrc: handlersSrc.replace("&& hasAcpSlashWrapper && hasDeferredExemptSwarm", ""),
      panelSrc,
      webSrc,
      liveCardSrc,
      mainWebSrc,
    }).some((m) => m.includes("vec-acp-slash-v1")),
    "must flag bare runAcpProvider passthrough rubber-stamp",
  );
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles,
      contractsSrc,
      handlersSrc,
      panelSrc,
      webSrc,
      liveCardSrc: "const [isAnchor] = useState(() => true);",
      mainWebSrc,
    }).some((m) => m.includes("selectSwarmLiveCardAnchor")),
    "must flag frozen SwarmLiveCard anchor",
  );
  assert.ok(
    auditSwarmScopeContracts({
      clientFiles,
      contractsSrc,
      handlersSrc,
      panelSrc,
      webSrc,
      liveCardSrc,
      mainWebSrc: mainWebSrc.replace('"run-workflow",', ""),
    }).some((m) => m.includes("run-workflow")),
    "must flag missing run-workflow in INLINE_ELIGIBLE_BUILTIN_COMMANDS",
  );

  // GREEN proof on real repository files
  const liveIssues = auditSwarmScopeContracts({
    clientFiles,
    contractsSrc,
    handlersSrc,
    panelSrc,
    webSrc,
    liveCardSrc,
    mainWebSrc,
  });
  console.log(`graded ${clientFiles.length} client files + 6 swarm contract modules`);
  assert.deepEqual(liveIssues, []);
});

test("selectSwarmLiveCardAnchor prefers latest mutating swarm call over early models/status probes", () => {
  assert.equal(selectSwarmLiveCardAnchor([]), null);

  // Only read-only calls -> pick latest read-only call
  assert.equal(
    selectSwarmLiveCardAnchor([
      { callId: "call_models", action: "models", order: 1 },
      { callId: "call_status", action: "status", order: 2 },
    ]),
    "call_status",
  );

  // Later mutating `title`/`add` beats early `models` and later `status`
  assert.equal(
    selectSwarmLiveCardAnchor([
      { callId: "call_models", action: "models", order: 1 },
      { callId: "call_title", action: "title", order: 2 },
      { callId: "call_add_1", action: "add", order: 3 },
      { callId: "call_add_2", action: "add", order: 4 },
      { callId: "call_status_later", action: "status", order: 5 },
    ]),
    "call_add_2",
  );

  // After latest mutating call unmounts, next latest mutating call takes over
  assert.equal(
    selectSwarmLiveCardAnchor([
      { callId: "call_models", action: "models", order: 1 },
      { callId: "call_title", action: "title", order: 2 },
      { callId: "call_add_1", action: "add", order: 3 },
    ]),
    "call_add_1",
  );
});

test("checkOverlayNativeSlashPassthrough flags bare 0.17.4 ACP provider (RED) and passes vec-acp-slash-v1 + deferredExempt (GREEN)", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-acp-slash-probe-test-"));
  try {
    const providerDir = path.join(
      tmpHome,
      ".paseo",
      "vec-builtin-plugins",
      "0.17.4",
      "antigravity-provider",
      "server",
    );
    fs.mkdirSync(providerDir, { recursive: true });
    const providerFile = path.join(providerDir, "provider.ts");

    // RED: bare upstream Paseo 0.17.4 ACP provider drops inline /swarm & /swarm board guard
    fs.writeFileSync(
      providerFile,
      `export const provider = runAcpProvider({ id: "antigravity" });\n`,
    );
    const red = await checkOverlayNativeSlashPassthrough(tmpHome);
    assert.equal(red.ok, false, "unpatched ACP provider.ts MUST fail native_slash_passthrough");
    assert.match(red.detail, /acpSlashWrapper=false/);

    // GREEN: patched with vec-acp-slash-v1 + VEC_DEFERRED_EXEMPT_TOOLS
    fs.writeFileSync(
      providerFile,
      [
        `const VEC_DEFERRED_EXEMPT_TOOLS = new Set(["swarm", "run_workflow"]);`,
        `// vec-acp-slash-v1`,
        `function vecSlashIsSwarmBoardUiCommand(s: string) { return s === "/swarm board"; }`,
        `function vecAcpTransformSlashPrompt(s: string) { return s + "<PASEO_SWARM_BOARD>"; }`,
        `export const provider = runAcpProvider({ id: "antigravity" });`,
      ].join("\n"),
    );
    const green = await checkOverlayNativeSlashPassthrough(tmpHome);
    assert.equal(green.ok, true, `expected green, got: ${green.detail}`);
    assert.match(green.detail, /vec-acp-slash-v1/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
