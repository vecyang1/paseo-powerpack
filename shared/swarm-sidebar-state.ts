/**
 * Single Source of Truth (SSOT) for Antigravity Swarm runtime classification and
 * low-noise Paseo left-sidebar Swarm/Subagent presentation.
 *
 * Parity contract: member state rules (`isSwarmSystemRoleWorker`, `didSwarmTurnEnd`,
 * `classifySwarmMemberRuntimeStatus`) match Google's on-disk official
 * `swarm_board/main.mjs` (`isRoleWorker`, `turnEnded`, `statusOf`, `stepFailure`),
 * consumed by BOTH `server/subagents-native.ts` and `server/swarm-workflow-handlers.ts`
 * as well as `client/subagents-tree-web.ts` and Settings observability.
 */
function basenamePure(targetPath: string): string {
  const cleaned = targetPath.replace(/[/\\]+$/, "");
  if (!cleaned) return targetPath;
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] ?? cleaned;
}

export const SWARM_STUCK_THRESHOLD_MS = 10 * 60 * 1000;
export const SWARM_STEP_ERROR_SETTLE_MS = 60 * 1000;
export const SWARM_ABANDONED_WORKING_MS = 2 * 60 * 60 * 1000;

export type SwarmMemberRuntimeState = "working" | "waiting" | "stopped" | "killed";
export type SwarmLifecyclePhase = "working" | "standby" | "failed" | "completed";
export type SwarmSidebarDensity = "focused" | "compact" | "expanded";
export type SidebarDotKind = "working" | "standby" | "failed" | "done" | "retired";

export interface SwarmSidebarPrefs {
  density: SwarmSidebarDensity;
  hideInactiveFinished: boolean;
  hideSystemRoleWorkers: boolean;
}

/**
 * Stored-prefs schema. v2 flipped `hideInactiveFinished` to false: finished sub-sessions stay
 * mounted (one quiet line) until the parent workspace is archived or the user clears them.
 * The web layer migrates a v1 blob that still carries the old default.
 */
export const SWARM_SIDEBAR_SCHEMA_VERSION = 2;

export const DEFAULT_SWARM_SIDEBAR_PREFS: SwarmSidebarPrefs = {
  density: "focused",
  hideInactiveFinished: false,
  hideSystemRoleWorkers: true,
};

export interface SwarmMetaSummary {
  swarmId: string;
  title: string;
  phase: SwarmLifecyclePhase;
  inProgress: boolean;
  primaryTotal: number;
  workingCount: number;
  waitingCount: number;
  killedCount: number;
  failedCount: number;
  roleWorkerCount: number;
  boardPostCount: number;
}

const ROLE_WORKER_NAME_RE = /^(?:narrator|monitor)(?:-\d+)?$/i;

export function normalizeSwarmRole(name: string, role?: string | null): string {
  const r = String(role ?? "").trim().toLowerCase();
  if (r && r !== "worker") return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/i.exec(String(name ?? "").trim());
  return match?.[1] ? match[1].toLowerCase() : r || "worker";
}

/**
 * Recognizes internal Swarm system observer workers (`monitor`, `monitor-N`, `narrator`,
 * `narrator-N`, or custom non-worker/non-coordinator roles), matching official `swarm_board/main.mjs`.
 */
export function isSwarmSystemRoleWorker(name: string, role?: string | null): boolean {
  const normalizedRole = normalizeSwarmRole(name, role);
  if (normalizedRole && normalizedRole !== "worker" && normalizedRole !== "coordinator") {
    return true;
  }
  return ROLE_WORKER_NAME_RE.test(String(name ?? "").trim());
}

function unquoteSimpleArg(val: unknown): string {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * Exact parity with official `swarm_board/main.mjs` `turnEnded(lines)`:
 * A member's turn has ended (idle/waiting) ONLY when the newest step is either:
 *   - a final `PLANNER_RESPONSE` with zero tool calls and no trailing tool results, OR
 *   - a `PLANNER_RESPONSE` tool batch containing `swarm_wait` where all call results have
 *     arrived and `swarm_wait`'s own `GENERIC` result has `status === "DONE"`.
 * Anything newer (`USER_INPUT`, `SYSTEM_MESSAGE` wakeup, in-flight tool batch) means mid-turn (`false`).
 */
export function didSwarmTurnEnd(rows: ReadonlyArray<Record<string, unknown>>): boolean {
  const results: Array<Record<string, unknown>> = [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const step = rows[i];
    if (!step || typeof step !== "object") return false;
    const type = String(step.type ?? "");
    if (type === "GENERIC") {
      results.unshift(step);
      continue;
    }
    if (type !== "PLANNER_RESPONSE") return false;
    const calls = Array.isArray(step.tool_calls)
      ? (step.tool_calls as Array<Record<string, unknown>>)
      : [];
    if (calls.length === 0) return results.length === 0;
    const waitIdx = calls.findIndex((c) => String(c?.name ?? "").toLowerCase() === "swarm_wait");
    if (waitIdx < 0) return false;
    return (
      results.length >= calls.length &&
      String(results[waitIdx]?.status ?? "").toUpperCase() === "DONE"
    );
  }
  return false;
}

const SKIP_ACTIVITY_TOOLS = new Set(["swarm_wait", "update_steps"]);

/**
 * Extracts a concise human-readable current tool activity from the active turn's tail
 * (e.g. `edit_file handlers.ts`, `run_command`). Stops at `USER_INPUT` or `swarm_wait`
 * so stale activity from an earlier turn never leaks into a newly woken turn.
 */
export function extractSwarmLiveActivity(
  rows: ReadonlyArray<Record<string, unknown>>,
): string | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const step = rows[i];
    if (!step || typeof step !== "object") continue;
    const type = String(step.type ?? "");
    if (type === "USER_INPUT") break;
    if (type !== "PLANNER_RESPONSE") continue;
    const calls = Array.isArray(step.tool_calls)
      ? (step.tool_calls as Array<Record<string, unknown>>)
      : [];
    if (calls.some((c) => String(c?.name ?? "").toLowerCase() === "swarm_wait")) {
      break;
    }
    for (let j = calls.length - 1; j >= 0; j -= 1) {
      const tc = calls[j];
      const tcName = typeof tc?.name === "string" ? tc.name.trim() : "";
      if (!tcName || SKIP_ACTIVITY_TOOLS.has(tcName.toLowerCase())) continue;
      const tcArgs =
        tc?.args && typeof tc.args === "object" && !Array.isArray(tc.args)
          ? (tc.args as Record<string, unknown>)
          : {};
      const target =
        unquoteSimpleArg(tcArgs.Path) ||
        unquoteSimpleArg(tcArgs.AbsolutePath) ||
        unquoteSimpleArg(tcArgs.TargetFile) ||
        unquoteSimpleArg(tcArgs.toolSummary) ||
        unquoteSimpleArg(tcArgs.CommandLine) ||
        "";
      const shortTarget = target
        ? target.includes("/") || target.includes("\\")
          ? basenamePure(target)
          : target.slice(0, 36)
        : "";
      return shortTarget ? `${tcName} ${shortTarget}` : tcName;
    }
  }
  return undefined;
}

export function detectSwarmStepFailure(
  rows: ReadonlyArray<Record<string, unknown>>,
  transcriptMtimeMs?: number | null,
  nowMs = Date.now(),
): { failed: boolean; errorText: string } {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const last = rows[i];
    if (!last || typeof last !== "object") continue;
    const type = String(last.type ?? "");
    const status = String(last.status ?? "").toUpperCase();
    const modelError = type === "ERROR_MESSAGE";
    const settledToolError =
      status === "ERROR" &&
      typeof transcriptMtimeMs === "number" &&
      transcriptMtimeMs > 0 &&
      nowMs - transcriptMtimeMs >= SWARM_STEP_ERROR_SETTLE_MS;
    if (modelError || settledToolError) {
      const rawErr = String(last.error ?? last.content ?? (modelError ? "model error" : "step failed"))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
      return { failed: true, errorText: rawErr || "step failed" };
    }
    return { failed: false, errorText: "" };
  }
  return { failed: false, errorText: "" };
}

export interface SwarmMemberClassificationResult {
  memberState: SwarmMemberRuntimeState;
  subagentStatus: "running" | "completed" | "failed";
  isStuck: boolean;
  activity?: string;
  errorText?: string;
}

export interface SwarmBoardDoneState {
  hasDone: boolean;
  doneSeq: number;
  mentionedAfterDone: ReadonlySet<string>;
}

/**
 * Parses `.system_generated/swarm/board.jsonl` to detect whether the coordinator posted
 * a `[done]` summary and whether any member was `@mentioned` again afterwards.
 */
export function parseSwarmBoardDoneState(boardText: string): SwarmBoardDoneState {
  if (!boardText || !boardText.trim()) {
    return { hasDone: false, doneSeq: 0, mentionedAfterDone: new Set() };
  }
  const posts: Array<{ agent: string; text: string; seq: number }> = [];
  for (const rawLine of boardText.split("\n")) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (!obj || typeof obj !== "object") continue;
      posts.push({
        agent: String(obj.agent ?? "").trim().toLowerCase(),
        text: String(obj.text ?? "").trim(),
        seq: Number(obj.seq ?? 0) || 0,
      });
    } catch {
      // ignore partial tail lines
    }
  }
  let doneSeq = 0;
  for (const p of posts) {
    if (p.agent === "coordinator" && /^\[done\](?:\s|$|:)/i.test(p.text)) {
      if (p.seq >= doneSeq) doneSeq = p.seq;
    }
  }
  if (doneSeq <= 0) {
    return { hasDone: false, doneSeq: 0, mentionedAfterDone: new Set() };
  }
  const mentionedAfterDone = new Set<string>();
  for (const p of posts) {
    if (p.seq <= doneSeq) continue;
    for (const m of p.text.matchAll(/@([a-z0-9][a-z0-9_-]{0,31})/gi)) {
      if (m[1]) mentionedAfterDone.add(m[1].toLowerCase());
    }
  }
  return { hasDone: true, doneSeq, mentionedAfterDone };
}

/**
 * Authoritative runtime classifier for a single Swarm member (`working` / `waiting` /
 * `stopped` / `killed`) plus compatible `FlatSubagentNode.status` (`running` / `completed` / `failed`).
 */
export function classifySwarmMemberRuntimeStatus(input: {
  rawMember: Record<string, unknown>;
  transcriptRows?: ReadonlyArray<Record<string, unknown>> | null;
  transcriptMtimeMs?: number | null;
  membersFileMtimeMs?: number | null;
  rootSettled?: boolean;
  dbTailAborted?: boolean;
  dbTailError?: boolean;
  dbTailCompletedReply?: boolean;
  coordinatorDoneWithoutRematch?: boolean;
  nowMs?: number;
}): SwarmMemberClassificationResult {
  const nowMs = input.nowMs ?? Date.now();
  const raw = input.rawMember ?? {};
  const phase = String(raw.phase ?? "").toUpperCase();
  const desiredState = String(raw.desired_state ?? "").toUpperCase();
  const wake = String(raw.wake_mode ?? "").toLowerCase();

  if (raw.killed === true || desiredState === "KILLED" || phase === "KILLED") {
    return { memberState: "killed", subagentStatus: "completed", isStuck: false };
  }
  if (phase === "STOPPED") {
    return { memberState: "stopped", subagentStatus: "completed", isStuck: false };
  }
  if (input.rootSettled) {
    return { memberState: "stopped", subagentStatus: "completed", isStuck: false };
  }

  const rows = input.transcriptRows;
  if (rows && rows.length > 0) {
    const failure = detectSwarmStepFailure(rows, input.transcriptMtimeMs, nowMs);
    if (failure.failed) {
      return {
        memberState: "stopped",
        subagentStatus: "failed",
        isStuck: false,
        errorText: failure.errorText,
      };
    }

    const idle = didSwarmTurnEnd(rows);
    if (idle) {
      return { memberState: "waiting", subagentStatus: "completed", isStuck: false };
    }

    const ageMs =
      typeof input.transcriptMtimeMs === "number" && input.transcriptMtimeMs > 0
        ? Math.max(0, nowMs - input.transcriptMtimeMs)
        : 0;
    if (input.dbTailAborted) {
      return { memberState: "stopped", subagentStatus: "completed", isStuck: false };
    }
    if (input.dbTailError && ageMs >= SWARM_STEP_ERROR_SETTLE_MS) {
      return {
        memberState: "stopped",
        subagentStatus: "failed",
        isStuck: false,
        errorText: "step failed in conversation database",
      };
    }
    if (input.dbTailCompletedReply) {
      return { memberState: "waiting", subagentStatus: "completed", isStuck: false };
    }
    if (input.coordinatorDoneWithoutRematch && ageMs >= SWARM_STEP_ERROR_SETTLE_MS) {
      return { memberState: "stopped", subagentStatus: "completed", isStuck: false };
    }
    if (ageMs > SWARM_ABANDONED_WORKING_MS) {
      return { memberState: "waiting", subagentStatus: "completed", isStuck: false };
    }

    const activity = extractSwarmLiveActivity(rows);
    return {
      memberState: "working",
      subagentStatus: "running",
      isStuck: ageMs > SWARM_STUCK_THRESHOLD_MS,
      ...(activity ? { activity } : {}),
    };
  }

  // No transcript lines yet (newly spawned member): fall back to roster wake_mode
  if (input.dbTailAborted || input.coordinatorDoneWithoutRematch) {
    return { memberState: "stopped", subagentStatus: "completed", isStuck: false };
  }
  if (wake === "mentions" || wake === "anything") {
    return { memberState: "waiting", subagentStatus: "completed", isStuck: false };
  }
  const membersAgeMs =
    typeof input.membersFileMtimeMs === "number" && input.membersFileMtimeMs > 0
      ? Math.max(0, nowMs - input.membersFileMtimeMs)
      : 0;
  if (wake === "working" && membersAgeMs <= SWARM_ABANDONED_WORKING_MS) {
    return { memberState: "working", subagentStatus: "running", isStuck: false };
  }
  return { memberState: "waiting", subagentStatus: "completed", isStuck: false };
}

export interface SwarmLifecycleMemberInput {
  name: string;
  role?: string | null;
  memberState: SwarmMemberRuntimeState;
  subagentStatus: "running" | "completed" | "failed";
  isSystemRoleWorker?: boolean;
}

/**
 * Computes Swarm-level lifecycle state cleanly separating primary domain workers
 * from system observer role workers (`monitor`, `narrator`).
 */
export function summarizeSwarmLifecycle(input: {
  swarmId: string;
  title: string;
  members: ReadonlyArray<SwarmLifecycleMemberInput>;
  boardPostCount?: number;
  rootSettled?: boolean;
}): SwarmMetaSummary {
  const nonCoordinator = input.members.filter(
    (m) => m.name.trim().toLowerCase() !== "coordinator" && normalizeSwarmRole(m.name, m.role) !== "coordinator",
  );
  const roleWorkers = nonCoordinator.filter((m) =>
    typeof m.isSystemRoleWorker === "boolean"
      ? m.isSystemRoleWorker
      : isSwarmSystemRoleWorker(m.name, m.role),
  );
  const primaryCandidates = nonCoordinator.filter(
    (m) =>
      !(typeof m.isSystemRoleWorker === "boolean"
        ? m.isSystemRoleWorker
        : isSwarmSystemRoleWorker(m.name, m.role)),
  );
  const primary = primaryCandidates.length > 0 ? primaryCandidates : nonCoordinator;

  let workingCount = 0;
  let waitingCount = 0;
  let killedCount = 0;
  let failedCount = 0;
  for (const m of primary) {
    if (m.subagentStatus === "failed") {
      failedCount += 1;
    } else if (m.memberState === "working") {
      workingCount += 1;
    } else if (m.memberState === "waiting") {
      waitingCount += 1;
    } else {
      killedCount += 1;
    }
  }

  let activeRoleWorkerCount = 0;
  for (const rw of roleWorkers) {
    if (rw.memberState === "working" && rw.subagentStatus !== "failed") {
      activeRoleWorkerCount += 1;
    }
  }

  let phase: SwarmLifecyclePhase = "completed";
  if (workingCount > 0) {
    phase = "working";
  } else if (failedCount > 0) {
    phase = "failed";
  } else if (!input.rootSettled && waitingCount > 0) {
    phase = "standby";
  } else if (!input.rootSettled && activeRoleWorkerCount > 0 && primary.some((m) => m.memberState !== "killed")) {
    phase = "standby";
  } else {
    phase = "completed";
  }

  return {
    swarmId: input.swarmId,
    title: input.title,
    phase,
    inProgress: phase === "working" || phase === "standby",
    primaryTotal: primary.length,
    workingCount,
    waitingCount,
    killedCount,
    failedCount,
    roleWorkerCount: roleWorkers.length,
    boardPostCount: input.boardPostCount ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Pure Left-Sidebar Presentation Planner (Host-Native, Low-Noise)
// ---------------------------------------------------------------------------

export interface SidebarSubagentNodeLike {
  conversationId: string;
  parentConversationId: string;
  depth: number;
  subAgentType: string;
  role: string;
  provider?: string;
  model?: string;
  status: "running" | "completed" | "failed";
  stepCount: number;
  updatedAt: string;
  swarmMemberState?: SwarmMemberRuntimeState;
  isSystemRoleWorker?: boolean;
  liveActivity?: string;
}

export interface SidebarSubagentTreeLike {
  agentId: string;
  workspaceId: string;
  rootConversationId: string;
  archived?: boolean;
  agentStatus?: string;
  subagentSummary: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    maxDepth: number;
    totalSubagentSteps: number;
  };
  swarmMeta?: SwarmMetaSummary;
  flatSubagents: ReadonlyArray<SidebarSubagentNodeLike>;
}

export interface SidebarTreeRowModel {
  node: SidebarSubagentNodeLike;
  displayName: string;
  shortName: string;
  parentDisplayName: string | null;
  dotKind: SidebarDotKind;
  rightLabel: string;
  muted: boolean;
  isActive: boolean;
  indentPx: number;
}

export interface SidebarTreePresentation {
  visible: boolean;
  hiddenReason: string | null;
  kind: "swarm" | "subagents";
  collapsed: boolean;
  inProgress: boolean;
  headerDotKind: "working" | "standby" | "failed" | "done";
  headerLabel: string;
  headerTooltip: string;
  showBoardButton: boolean;
  showDepthPrefix: boolean;
  visibleRows: SidebarTreeRowModel[];
  foldedCount: number;
  foldedSummaryLabel: string;
  hiddenMonitorCount: number;
  /**
   * Subagents only: few enough direct rows (<= 2 when idle, <= 3 when active) that the web layer
   * can mount them straight under the session row without a folding header. Only true when the
   * plan is expanded.
   */
  omitHeaderWhenDirect?: boolean;
  /** Nodes (or the whole tree) left out because the user soft-cleared them. */
  clearedCount?: number;
}

/** Max direct rows shown without a header for an idle / an active subagent tree. */
export const SUBAGENT_DIRECT_ROWS_IDLE = 2;
export const SUBAGENT_DIRECT_ROWS_ACTIVE = 3;

function normalizeSubagentCid(cid: string): string {
  return cid.replace(/^vec-subagent:/i, "").trim();
}

/**
 * The tree without soft-cleared nodes, with the summary recounted. A cleared node's descendants
 * go with it. Returns the cleared count, and `wholeTree` when the tree itself (agent id or root
 * conversation) was cleared.
 */
export function applyDismissedToSidebarTree(
  tree: SidebarSubagentTreeLike,
  dismissedIds: ReadonlySet<string> | null | undefined,
): { tree: SidebarSubagentTreeLike; clearedCount: number; wholeTree: boolean } {
  if (!dismissedIds || dismissedIds.size === 0) return { tree, clearedCount: 0, wholeTree: false };
  if (dismissedIds.has(tree.agentId) || dismissedIds.has(tree.rootConversationId)) {
    return { tree, clearedCount: tree.flatSubagents.length, wholeTree: true };
  }
  const removed = new Set<string>();
  for (const node of tree.flatSubagents) {
    const cid = normalizeSubagentCid(node.conversationId);
    const parent = normalizeSubagentCid(node.parentConversationId);
    if (dismissedIds.has(node.conversationId) || dismissedIds.has(cid) || removed.has(parent)) {
      removed.add(cid);
    }
  }
  if (removed.size === 0) return { tree, clearedCount: 0, wholeTree: false };
  const kept = tree.flatSubagents.filter((n) => !removed.has(normalizeSubagentCid(n.conversationId)));
  const summary = {
    total: kept.length,
    running: kept.filter((n) => n.status === "running").length,
    completed: kept.filter((n) => n.status === "completed").length,
    failed: kept.filter((n) => n.status === "failed").length,
    maxDepth: kept.reduce((m, n) => Math.max(m, n.depth), 0),
    totalSubagentSteps: kept.reduce((m, n) => m + n.stepCount, 0),
  };
  return {
    tree: { ...tree, flatSubagents: kept, subagentSummary: summary },
    clearedCount: removed.size,
    wholeTree: false,
  };
}

function isSwarmWorkerNode(node: SidebarSubagentNodeLike): boolean {
  return (
    Boolean(node.swarmMemberState) ||
    (node.subAgentType ?? "").trim().toLowerCase() === "swarm worker"
  );
}

function deriveSwarmMetaFallback(tree: SidebarSubagentTreeLike): SwarmMetaSummary | null {
  if (tree.swarmMeta) return tree.swarmMeta;
  const swarmNodes = tree.flatSubagents.filter(isSwarmWorkerNode);
  if (swarmNodes.length === 0) return null;
  const rootSettled =
    Boolean(tree.archived) || String(tree.agentStatus ?? "").toLowerCase() === "closed";
  return summarizeSwarmLifecycle({
    swarmId: tree.rootConversationId,
    title: "Swarm",
    rootSettled,
    members: swarmNodes.map((n) => ({
      name: n.role || n.subAgentType,
      role: "worker",
      memberState:
        n.swarmMemberState ??
        (n.status === "running" ? "working" : "killed"),
      subagentStatus: n.status,
      isSystemRoleWorker:
        typeof n.isSystemRoleWorker === "boolean"
          ? n.isSystemRoleWorker
          : isSwarmSystemRoleWorker(n.role || n.subAgentType),
    })),
  });
}

function rowPriorityForSwarm(node: SidebarSubagentNodeLike): number {
  if (node.status === "failed") return 1;
  if (node.swarmMemberState === "working" || node.status === "running") return 0;
  const isSys =
    typeof node.isSystemRoleWorker === "boolean"
      ? node.isSystemRoleWorker
      : isSwarmSystemRoleWorker(node.role || node.subAgentType);
  if (node.swarmMemberState === "waiting") return isSys ? 3 : 2;
  return isSys ? 5 : 4;
}

function formatCompactActivity(raw?: string): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const firstToken = s.split(/\s+/)[0] ?? s;
  const map: Record<string, string> = {
    run_command: "shell",
    read_file: "reading",
    write_file: "writing",
    edit_file: "editing",
    search_web: "search",
    grep_search: "search",
    find_by_name: "search",
    post_message: "board",
    read_board: "board",
  };
  return map[firstToken.toLowerCase()] ?? (firstToken.length <= 14 ? firstToken : `${firstToken.slice(0, 12)}…`);
}

function truncateName(raw: string, maxLen: number): string {
  const s = raw.trim();
  if (maxLen > 0 && s.length > maxLen) {
    return `${s.slice(0, Math.max(4, maxLen - 1)).trimEnd()}…`;
  }
  return s;
}

export function planSidebarTreePresentation(input: {
  tree: SidebarSubagentTreeLike;
  isActiveWorkspace: boolean;
  activeSubagentCid?: string | null;
  allArchived: boolean;
  manualCollapsed?: boolean;
  showFoldedWorkers?: boolean;
  prefs?: Partial<SwarmSidebarPrefs>;
  /** Soft-cleared node ids (conversation ids, or the tree's agent / root conversation id). */
  dismissedIds?: ReadonlySet<string>;
  /** Extra cleared count the caller tracks outside `dismissedIds` (added to `clearedCount`). */
  dismissedCount?: number;
  zh?: boolean;
  formatNodeName: (
    node: SidebarSubagentNodeLike,
    parent: SidebarSubagentNodeLike | null,
    maxLen: number,
  ) => string;
  formatClock?: (iso: string) => string;
}): SidebarTreePresentation {
  const zh = Boolean(input.zh);
  const prefs: SwarmSidebarPrefs = {
    ...DEFAULT_SWARM_SIDEBAR_PREFS,
    ...(input.prefs ?? {}),
  };
  const { isActiveWorkspace, activeSubagentCid, allArchived } = input;
  const dismissal = applyDismissedToSidebarTree(input.tree, input.dismissedIds);
  const tree = dismissal.tree;
  const clearedCount = dismissal.clearedCount + Math.max(0, input.dismissedCount ?? 0);
  const swarmMeta = deriveSwarmMetaFallback(tree);
  const isSwarm = Boolean(swarmMeta);
  const kind: "swarm" | "subagents" = isSwarm ? "swarm" : "subagents";
  const inProgress = isSwarm
    ? Boolean(swarmMeta?.inProgress)
    : tree.subagentSummary.running > 0;
  const hasFailed = isSwarm
    ? (swarmMeta?.failedCount ?? 0) > 0
    : tree.subagentSummary.failed > 0;

  if (dismissal.wholeTree || tree.flatSubagents.length === 0 || tree.subagentSummary.total <= 0) {
    return {
      visible: false,
      hiddenReason: dismissal.wholeTree || clearedCount > 0 ? "cleared" : "empty",
      clearedCount,
      kind,
      collapsed: true,
      inProgress: false,
      headerDotKind: "done",
      headerLabel: "",
      headerTooltip: "",
      showBoardButton: false,
      showDepthPrefix: false,
      visibleRows: [],
      foldedCount: 0,
      foldedSummaryLabel: "",
      hiddenMonitorCount: 0,
    };
  }

  // Noise reduction: hide completed/archived/closed trees on inactive background threads so
  // historical sessions in the Done section stay spotless (including settled historical failures).
  const isClosedOrArchived =
    Boolean(tree.archived) || String(tree.agentStatus ?? "").toLowerCase() === "closed";
  if (
    prefs.hideInactiveFinished &&
    !isActiveWorkspace &&
    !inProgress &&
    (!hasFailed || isClosedOrArchived)
  ) {
    return {
      visible: false,
      hiddenReason: "inactive-finished",
      clearedCount,
      kind,
      collapsed: true,
      inProgress: false,
      headerDotKind: "done",
      headerLabel: "",
      headerTooltip: "",
      showBoardButton: false,
      showDepthPrefix: false,
      visibleRows: [],
      foldedCount: 0,
      foldedSummaryLabel: "",
      hiddenMonitorCount: 0,
    };
  }

  // Keep-mounted mode (default since schema v2): a finished tree on a background thread stays
  // mounted; `agentStatus === "closed"` only means the ACP process went idle; only a truly
  // archived parent (`tree.archived`) hides it.
  const isBackgroundSettled = !isActiveWorkspace && !inProgress;
  const directRowCount = tree.flatSubagents.length;
  if (!prefs.hideInactiveFinished && isBackgroundSettled && tree.archived === true) {
    return {
      visible: false,
      hiddenReason: "parent-archived",
      clearedCount,
      kind,
      collapsed: true,
      inProgress: false,
      headerDotKind: "done",
      headerLabel: "",
      headerTooltip: "",
      showBoardButton: false,
      showDepthPrefix: false,
      visibleRows: [],
      foldedCount: 0,
      foldedSummaryLabel: "",
      hiddenMonitorCount: 0,
    };
  }

  const workingCount = isSwarm
    ? (swarmMeta?.workingCount ?? 0)
    : tree.subagentSummary.running;
  const hasActiveSubagent = Boolean(activeSubagentCid);
  const isBackgroundThread = !isActiveWorkspace && !hasActiveSubagent;
  const isSingleDirectBackgroundRow = isBackgroundThread && !isSwarm && directRowCount === 1;

  let collapsed: boolean;
  if (typeof input.manualCollapsed === "boolean") {
    collapsed = input.manualCollapsed;
  } else if (prefs.density === "expanded") {
    // R6: `expanded` density matches 1.9.8 behaviour exactly (fixed-height rule applies only
    // to `focused` and `compact`).
    if (!prefs.hideInactiveFinished && isBackgroundSettled) {
      collapsed = isSwarm ? true : directRowCount > SUBAGENT_DIRECT_ROWS_IDLE;
    } else if (hasActiveSubagent) {
      collapsed = false;
    } else {
      collapsed = !(inProgress || hasFailed);
    }
  } else if (isBackgroundThread) {
    // V9 fixed-height rule for background sessions in `focused` and `compact` densities:
    // state changes (running / done / failed) alone MUST NEVER alter the block height.
    // - "focused": 1 non-swarm subagent renders as that single row itself; 2+ or Swarm render
    //   as 1 collapsed summary line until the user clicks to expand.
    // - "compact": always 1 collapsed summary line.
    if (prefs.density === "compact") {
      collapsed = true;
    } else {
      collapsed = !isSingleDirectBackgroundRow;
    }
  } else if (hasActiveSubagent) {
    collapsed = false;
  } else if (prefs.density === "compact") {
    collapsed = true;
  } else {
    // Active workspace in "focused" density keeps its existing behaviour:
    // auto-expands while workers are actively working or failed.
    collapsed = workingCount === 0 && !hasFailed;
  }

  const showDepthPrefix = !isSwarm && tree.subagentSummary.maxDepth >= 2;
  const headerDotKind: "working" | "standby" | "failed" | "done" = isSwarm
    ? swarmMeta!.phase === "working"
      ? "working"
      : swarmMeta!.phase === "failed"
        ? "failed"
        : swarmMeta!.phase === "standby"
          ? "standby"
          : "done"
    : tree.subagentSummary.running > 0
      ? "working"
      : tree.subagentSummary.failed > 0
        ? "failed"
        : "done";

  // Build concise, laconic host-native header label
  let headerLabel = "";
  if (isSwarm && swarmMeta) {
    const primaryTotal = Math.max(1, swarmMeta.primaryTotal);
    const activeWorkerNames = tree.flatSubagents
      .filter((s) => {
        const sys =
          typeof s.isSystemRoleWorker === "boolean"
            ? s.isSystemRoleWorker
            : isSwarmSystemRoleWorker(s.role || s.subAgentType);
        return (!sys || !prefs.hideSystemRoleWorkers) && (s.swarmMemberState === "working" || s.status === "running");
      })
      .map((s) => input.formatNodeName(s, null, 18));

    if (swarmMeta.phase === "working") {
      if (swarmMeta.workingCount === 1 && collapsed && activeWorkerNames[0]) {
        const who = truncateName(activeWorkerNames[0], 16);
        headerLabel = zh
          ? `蜂群 · 1/${primaryTotal} · ${who}`
          : `Swarm · 1/${primaryTotal} · ${who}`;
      } else {
        headerLabel = zh
          ? `蜂群 · ${swarmMeta.workingCount}/${primaryTotal} 运行中`
          : `Swarm · ${swarmMeta.workingCount}/${primaryTotal} working`;
      }
    } else if (swarmMeta.phase === "failed") {
      headerLabel = zh
        ? `蜂群 · ${swarmMeta.failedCount} 失败`
        : `Swarm · ${swarmMeta.failedCount} failed`;
    } else if (swarmMeta.phase === "standby") {
      headerLabel = zh
        ? `蜂群 · ${swarmMeta.waitingCount} 待命`
        : `Swarm · ${swarmMeta.waitingCount} standby`;
    } else {
      headerLabel = zh
        ? `蜂群 · ${primaryTotal} ${allArchived ? "已归档" : "已完成"}`
        : `Swarm · ${primaryTotal} ${allArchived ? "archived" : "done"}`;
    }
  } else {
    const total = tree.subagentSummary.total;
    if (tree.subagentSummary.running > 0) {
      headerLabel = zh
        ? `子会话 · ${tree.subagentSummary.running}/${total} 运行中`
        : `Subagents · ${tree.subagentSummary.running}/${total} running`;
    } else if (tree.subagentSummary.failed > 0) {
      headerLabel = zh
        ? `子会话 · ${tree.subagentSummary.failed} 失败`
        : `Subagents · ${tree.subagentSummary.failed} failed`;
    } else {
      headerLabel = zh
        ? `子会话 (${total} · ${allArchived ? "已归档" : "已完成"})`
        : `Subagents (${total} · ${allArchived ? "Archived" : "Done"})`;
    }
  }

  // Rich tooltip for instant hover observability even when collapsed to 1 line
  const memberTooltipParts = tree.flatSubagents.map((s) => {
    const label = input.formatNodeName(s, null, 28);
    const st =
      s.status === "failed"
        ? zh
          ? "失败"
          : "failed"
        : s.swarmMemberState === "working" || s.status === "running"
          ? s.liveActivity
            ? `${zh ? "运行中" : "working"} (${s.liveActivity})`
            : zh
              ? "运行中"
              : "working"
          : s.swarmMemberState === "waiting"
            ? zh
              ? "待命"
              : "standby"
            : s.swarmMemberState === "killed" || s.swarmMemberState === "stopped"
              ? zh
                ? "已结束"
                : "retired"
              : zh
                ? "已完成"
                : "done";
    return `${label}: ${st}`;
  });
  const headerTooltip = isSwarm && swarmMeta
    ? `${swarmMeta.title} (${memberTooltipParts.join(" · ")})`
    : memberTooltipParts.join(" · ");

  // Prepare rows when expanded (and compute folded standby/monitor counts)
  const orderedNodes = isSwarm
    ? [...tree.flatSubagents].sort((a, b) => rowPriorityForSwarm(a) - rowPriorityForSwarm(b))
    : [...tree.flatSubagents];

  const byId = new Map<string, SidebarSubagentNodeLike>();
  for (const s of tree.flatSubagents) {
    byId.set(s.conversationId.replace(/^vec-subagent:/i, "").trim(), s);
  }

  const allRowModels: Array<{
    model: SidebarTreeRowModel;
    isWorkingOrFailed: boolean;
    isSystemRole: boolean;
    isStandby: boolean;
  }> = orderedNodes.map((sub) => {
    const parentSub =
      sub.depth >= 2
        ? byId.get(sub.parentConversationId.replace(/^vec-subagent:/i, "").trim()) ?? null
        : null;
    const shortName = input.formatNodeName(sub, parentSub, 24);
    const displayName = showDepthPrefix ? `L${sub.depth} ${shortName}` : shortName;
    const isActive = Boolean(isActiveWorkspace && activeSubagentCid === sub.conversationId);
    const isSystemRole =
      typeof sub.isSystemRoleWorker === "boolean"
        ? sub.isSystemRoleWorker
        : isSwarm && isSwarmSystemRoleWorker(sub.role || sub.subAgentType);

    let dotKind: SidebarDotKind = "done";
    let rightLabel = "";
    let muted = false;

    if (sub.status === "failed") {
      dotKind = "failed";
      rightLabel = zh ? "失败" : "Failed";
    } else if (sub.swarmMemberState === "working" || sub.status === "running") {
      dotKind = "working";
      const act = formatCompactActivity(sub.liveActivity);
      rightLabel = act || (zh ? "运行中" : "Working");
    } else if (sub.swarmMemberState === "waiting") {
      dotKind = "standby";
      rightLabel = zh ? "待命" : "Standby";
      muted = true;
    } else if (sub.swarmMemberState === "killed" || sub.swarmMemberState === "stopped") {
      dotKind = "retired";
      const clk = sub.updatedAt && input.formatClock ? input.formatClock(sub.updatedAt) : "";
      rightLabel = clk || (zh ? "已结束" : "Done");
      muted = true;
    } else {
      dotKind = "done";
      const clk = sub.updatedAt && input.formatClock ? input.formatClock(sub.updatedAt) : "";
      rightLabel = clk || (zh ? "已完成" : "Done");
    }

    return {
      model: {
        node: sub,
        displayName,
        shortName,
        parentDisplayName: parentSub ? input.formatNodeName(parentSub, null, 28) : null,
        dotKind,
        rightLabel,
        muted,
        isActive,
        indentPx: showDepthPrefix ? Math.max(0, (sub.depth - 1) * 10) : 0,
      },
      isWorkingOrFailed: dotKind === "working" || dotKind === "failed",
      isSystemRole,
      isStandby: dotKind === "standby",
    };
  });

  let visibleRows: SidebarTreeRowModel[] = [];
  let foldedStandby = 0;
  let foldedRetired = 0;
  let hiddenMonitorCount = 0;

  if (!isSwarm) {
    visibleRows = allRowModels.map((x) => x.model);
  } else if (input.showFoldedWorkers) {
    visibleRows = allRowModels.map((x) => x.model);
  } else {
    const hasAnyActiveOrFailed = allRowModels.some(
      (x) => (!x.isSystemRole || !prefs.hideSystemRoleWorkers) && x.isWorkingOrFailed,
    );
    for (const entry of allRowModels) {
      if (entry.isSystemRole && prefs.hideSystemRoleWorkers && !entry.model.isActive && entry.model.dotKind !== "failed") {
        hiddenMonitorCount += 1;
        continue;
      }
      if (entry.model.isActive || entry.isWorkingOrFailed) {
        visibleRows.push(entry.model);
        continue;
      }
      if (prefs.density === "focused" && hasAnyActiveOrFailed) {
        if (entry.isStandby) foldedStandby += 1;
        else foldedRetired += 1;
        continue;
      }
      visibleRows.push(entry.model);
    }
  }

  const foldedCount = foldedStandby + foldedRetired + hiddenMonitorCount;
  let foldedSummaryLabel = "";
  if (foldedCount > 0) {
    const parts: string[] = [];
    if (foldedStandby > 0) {
      parts.push(zh ? `${foldedStandby} 待命` : `${foldedStandby} standby`);
    }
    if (foldedRetired > 0) {
      parts.push(zh ? `${foldedRetired} 已结束` : `${foldedRetired} done`);
    }
    if (hiddenMonitorCount > 0) {
      parts.push(zh ? `${hiddenMonitorCount} 监控` : `${hiddenMonitorCount} monitor`);
    }
    foldedSummaryLabel = `+${parts.join(" · ")}`;
  }

  // For background threads in `focused` / `compact`, only a single non-swarm subagent omits the
  // header (so 2+ subagents always keep a toggleable summary line and never jump height across
  // running/done/failed). `expanded` and active workspaces keep exact 1.9.8 direct-row rules.
  const omitHeaderWhenDirect =
    prefs.density === "expanded" || !isBackgroundThread
      ? !isSwarm &&
        !collapsed &&
        directRowCount <=
          (isBackgroundSettled ? SUBAGENT_DIRECT_ROWS_IDLE : SUBAGENT_DIRECT_ROWS_ACTIVE)
      : !isSwarm && !collapsed && directRowCount === 1;

  return {
    visible: true,
    hiddenReason: null,
    clearedCount,
    omitHeaderWhenDirect,
    kind,
    collapsed,
    inProgress,
    headerDotKind,
    headerLabel,
    headerTooltip,
    showBoardButton: isSwarm,
    showDepthPrefix,
    visibleRows,
    foldedCount,
    foldedSummaryLabel,
    hiddenMonitorCount,
  };
}
