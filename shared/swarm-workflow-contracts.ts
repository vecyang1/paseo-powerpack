import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const SWARM_LIVE_CARD_KIND = "antigravity-swarm-card";
export const SWARM_LIVE_CARD_VERSION = 1;

export const SwarmMemberSummarySchema = z.object({
  name: z.string(),
  role: z.string(),
  conversationId: z.string(),
  model: z.string(),
  status: z.enum(["working", "waiting", "stopped", "killed"]),
  wakeMode: z.string(),
  lastReadSeq: z.number(),
  killed: z.boolean(),
  paseoAgentId: z.string().nullable(),
  paseoWorkspaceId: z.string().nullable(),
  activity: z.string().optional(),
});

export type SwarmMemberSummary = z.infer<typeof SwarmMemberSummarySchema>;

export const SwarmBoardMessageSchema = z.object({
  seq: z.number(),
  agent: z.string(),
  text: z.string(),
  time: z.string(),
  kind: z.string().optional(),
  channel: z.string().optional(),
});

export type SwarmBoardMessage = z.infer<typeof SwarmBoardMessageSchema>;

export const LocalSwarmSummarySchema = z.object({
  swarmId: z.string(),
  title: z.string(),
  appDataRoot: z.string(),
  appDataLabel: z.enum(["agy-cli", "antigravity-app", "other"]),
  memberCount: z.number(),
  activeCount: z.number(),
  waitingCount: z.number(),
  killedCount: z.number(),
  postCount: z.number(),
  hasOverview: z.boolean(),
  hasPlan: z.boolean(),
  updatedAtMs: z.number(),
  paseoAgentId: z.string().nullable(),
  paseoWorkspaceId: z.string().nullable(),
  paseoTitle: z.string().nullable(),
  members: z.array(SwarmMemberSummarySchema),
});

export type LocalSwarmSummary = z.infer<typeof LocalSwarmSummarySchema>;

export const WorkflowAgentEntrySchema = z.object({
  typeName: z.string(),
  role: z.string(),
  status: z.string(),
  childConversationId: z.string().nullable(),
  summary: z.string(),
  phaseName: z.string(),
  paseoAgentId: z.string().nullable(),
  paseoWorkspaceId: z.string().nullable(),
});

export type WorkflowAgentEntry = z.infer<typeof WorkflowAgentEntrySchema>;

export const WorkflowPhaseEntrySchema = z.object({
  name: z.string(),
  logs: z.array(z.string()),
  agents: z.array(WorkflowAgentEntrySchema),
});

export type WorkflowPhaseEntry = z.infer<typeof WorkflowPhaseEntrySchema>;

export const LocalWorkflowRunSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  stepIndex: z.number(),
  taskId: z.string().nullable(),
  description: z.string(),
  scriptPath: z.string().nullable(),
  logPath: z.string().nullable(),
  status: z.enum(["running", "completed", "failed", "unknown"]),
  phases: z.array(WorkflowPhaseEntrySchema),
  agents: z.array(WorkflowAgentEntrySchema),
  output: z.string(),
  logLineCount: z.number(),
  updatedAtMs: z.number(),
  appDataLabel: z.enum(["agy-cli", "antigravity-app", "other"]),
  paseoAgentId: z.string().nullable(),
  paseoWorkspaceId: z.string().nullable(),
  paseoTitle: z.string().nullable(),
});

export type LocalWorkflowRun = z.infer<typeof LocalWorkflowRunSchema>;

export const SwarmBoardBridgeStatusSchema = z.object({
  running: z.boolean(),
  proxyUrl: z.string().nullable(),
  upstreamPort: z.number().nullable(),
  upstreamDir: z.string().nullable(),
  upstreamChecksum: z.string().nullable(),
  sidecarSdkMode: z.enum(["official", "fallback-shim", "unavailable"]),
  nativeSwarmSkillPath: z.string().nullable(),
  runWorkflowSkillPath: z.string().nullable(),
  agyVersion: z.string().nullable(),
  features: z.object({
    overview: z.boolean(),
    graph: z.boolean(),
    raw: z.boolean(),
    hive: z.boolean(),
    gifExport: z.boolean(),
  }),
  restarts: z.number(),
  lastError: z.string().nullable(),
});

export type SwarmBoardBridgeStatus = z.infer<typeof SwarmBoardBridgeStatusSchema>;

export const inspectSwarmWorkflowRpc = defineRpc({
  name: "finder.inspect_swarm_workflow",
  input: z.object({
    action: z
      .enum([
        "status",
        "ensure_board_server",
        "list_swarms",
        "list_workflows",
        "inspect_swarm_snapshot",
        "probe",
        "restart_board",
      ])
      .default("status"),
    workspaceId: z.string().optional(),
    agentId: z.string().optional(),
    conversationId: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: z.string(),
    resolvedConversationId: z.string().nullable(),
    resolvedWorkspaceId: z.string().nullable().optional(),
    scopeStatus: z.enum(["owned", "awaiting_swarm", "unscoped", "manual_other"]).optional(),
    autoHealedCacheMisses: z.number().optional(),
    bridge: SwarmBoardBridgeStatusSchema,
    swarms: z.array(LocalSwarmSummarySchema),
    workflows: z.array(LocalWorkflowRunSchema),
    activeSwarmSnapshot: z
      .object({
        swarmId: z.string(),
        title: z.string(),
        memberCount: z.number(),
        activeCount: z.number().optional(),
        waitingCount: z.number().optional(),
        killedCount: z.number().optional(),
        postCount: z.number(),
        updatedAtMs: z.number().optional(),
        paseoAgentId: z.string().nullable().optional(),
        paseoWorkspaceId: z.string().nullable().optional(),
        members: z.array(SwarmMemberSummarySchema),
        messages: z.array(SwarmBoardMessageSchema),
      })
      .nullable(),
    probe: z
      .object({
        ok: z.boolean(),
        httpStatus: z.number().nullable(),
        preloadOk: z.boolean(),
        apiSwarmOk: z.boolean(),
        nativeSlashPassthroughOk: z.boolean(),
        checks: z.array(
          z.object({
            name: z.string(),
            ok: z.boolean(),
            detail: z.string(),
          }),
        ),
      })
      .nullable(),
    message: z.string(),
    durationMs: z.number(),
  }),
});

export type InspectSwarmWorkflowInput = z.infer<typeof inspectSwarmWorkflowRpc.input>;
export type InspectSwarmWorkflowOutput = z.infer<typeof inspectSwarmWorkflowRpc.output>;

export function isSwarmSidecarUrl(rawUrl: string | null | undefined): boolean {
  const s = String(rawUrl ?? "").trim();
  return /^sidecar:\/\/swarm(?:\/swarm_board)?(?:[/?#]|$)/i.test(s);
}

export function extractSwarmSidecarQuery(rawUrl: string | null | undefined): {
  tab?: string;
  conversationId?: string;
} {
  const s = String(rawUrl ?? "").trim();
  if (!isSwarmSidecarUrl(s)) return {};
  const qIdx = s.indexOf("?");
  if (qIdx < 0) return {};
  const params = new URLSearchParams(s.slice(qIdx + 1).split("#")[0] ?? "");
  const tab = params.get("tab")?.trim() || undefined;
  const conversationId = params.get("conversationId")?.trim() || undefined;
  return { tab, conversationId };
}

export function isBareSwarmBoardCommand(rawText: string | null | undefined): boolean {
  const s = String(rawText ?? "").trim();
  return /^\/swarm[ \t]+board(?:[ \t]+--channel[ \t]+[A-Za-z0-9_.-]+)?[ \t]*$/i.test(s);
}

export const SwarmLiveCardDataSchema = z.object({
  callId: z.string(),
  action: z.string(),
  memberName: z.string().nullable(),
  title: z.string().nullable(),
  model: z.string().nullable(),
  briefPreview: z.string().nullable(),
  toolStatus: z.string().nullable(),
  isLiveStreaming: z.boolean(),
});

export type SwarmLiveCardData = z.infer<typeof SwarmLiveCardDataSchema>;

const ANTIGRAVITY_CONV_ID_RE = /^[0-9a-f-]{8,}$/i;

function readNonEmptyStr(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

function asObjRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function parsePluginSessionHandleConversationId(sessionId: unknown): string | null {
  const raw = readNonEmptyStr(sessionId);
  if (!raw) return null;
  if (raw.startsWith("plugin:")) {
    try {
      const parsed = JSON.parse(raw.slice("plugin:".length)) as {
        data?: { conversationId?: unknown; sessionId?: unknown };
      };
      const cid =
        readNonEmptyStr(parsed?.data?.conversationId) ??
        readNonEmptyStr(parsed?.data?.sessionId);
      if (cid && ANTIGRAVITY_CONV_ID_RE.test(cid)) return cid;
    } catch {
      return null;
    }
    return null;
  }
  return ANTIGRAVITY_CONV_ID_RE.test(raw) ? raw : null;
}

/**
 * Extracts the Antigravity conversation UUID from any Paseo agent JSON shape:
 *   1. `persistence.metadata.pluginProviderPersistence.data.{conversationId,sessionId}` (Paseo 0.16+ & 0.17.4+ ACP)
 *   2. `persistence.data.{conversationId,sessionId}` (legacy / test fixtures)
 *   3. `persistence.sessionId` / `runtimeInfo.sessionId` (`plugin:{"version":1,"data":{"conversationId"|"sessionId":"..."}}`)
 */
export function extractAntigravityConversationIdFromAgentDoc(doc: unknown): string | null {
  const rec = asObjRecord(doc);
  if (!rec) return null;
  const persistence = asObjRecord(rec.persistence);
  const meta = asObjRecord(persistence?.metadata);
  const pluginPersist = asObjRecord(meta?.pluginProviderPersistence);
  const pluginData = asObjRecord(pluginPersist?.data);
  const directPersistData = asObjRecord(persistence?.data);
  const runtimeInfo = asObjRecord(rec.runtimeInfo);

  const candidates = [
    readNonEmptyStr(pluginData?.conversationId),
    readNonEmptyStr(pluginData?.sessionId),
    readNonEmptyStr(directPersistData?.conversationId),
    readNonEmptyStr(directPersistData?.sessionId),
    parsePluginSessionHandleConversationId(persistence?.sessionId),
    parsePluginSessionHandleConversationId(runtimeInfo?.sessionId),
  ];
  for (const cand of candidates) {
    if (cand && ANTIGRAVITY_CONV_ID_RE.test(cand)) return cand;
  }
  return null;
}

export function normalizeSwarmWorkspaceKey(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const colon = s.indexOf(":");
  return colon > 0 ? s.slice(colon + 1).trim() : s;
}

export function swarmMatchesConversation(
  swarm: Pick<LocalSwarmSummary, "swarmId" | "members">,
  conversationId: string | null | undefined,
): boolean {
  const cid = readNonEmptyStr(conversationId);
  if (!cid) return false;
  return (
    swarm.swarmId === cid ||
    swarm.members.some((m) => readNonEmptyStr(m.conversationId) === cid)
  );
}

export function swarmBelongsToScope(
  swarm: Pick<LocalSwarmSummary, "swarmId" | "paseoWorkspaceId" | "members">,
  scope: { workspaceId?: string | null; resolvedConversationId?: string | null },
): boolean {
  if (scope.resolvedConversationId && swarmMatchesConversation(swarm, scope.resolvedConversationId)) {
    return true;
  }
  const targetWs = normalizeSwarmWorkspaceKey(scope.workspaceId);
  if (!targetWs) return false;
  if (normalizeSwarmWorkspaceKey(swarm.paseoWorkspaceId) === targetWs) {
    return true;
  }
  return swarm.members.some((m) => normalizeSwarmWorkspaceKey(m.paseoWorkspaceId) === targetWs);
}

export interface ScopedSwarmSelection {
  mode: "active-swarm" | "awaiting-current" | "empty-workspace";
  effectiveConversationId: string;
  activeSwarm: LocalSwarmSummary | null;
  isForeignSwarm: boolean;
  isManualSelection: boolean;
}

/**
 * Single source of truth for selecting which Swarm conversation a workspace's Swarm panel displays.
 *
 * Strict isolation invariant:
 *   - NEVER silently substitutes `swarms[0]` from an unrelated thread when a workspace scope is active.
 *   - Manual user selection (`manualConversationId`) is honored explicitly and flagged `isForeignSwarm`
 *     when it belongs to a different thread/workspace so the UI can show a clear "Other session" banner.
 *   - When the current session has a `resolvedConversationId` whose `members.json` does not exist yet,
 *     binds to `resolvedConversationId` (`mode: "awaiting-current"`) so official `swarm_board` shows its
 *     native "No swarm in this conversation · Watching for a swarm" state and auto-upgrades live.
 *   - When the current workspace has no Antigravity conversation yet (`resolvedConversationId === null`),
 *     returns `mode: "empty-workspace"` with `effectiveConversationId: ""`.
 */
export function resolveScopedSwarmSelection(input: {
  workspaceId?: string | null;
  resolvedConversationId?: string | null;
  manualConversationId?: string | null;
  swarms: readonly LocalSwarmSummary[];
}): ScopedSwarmSelection {
  const manual = readNonEmptyStr(input.manualConversationId);
  const resolved = readNonEmptyStr(input.resolvedConversationId);
  const scope = { workspaceId: input.workspaceId, resolvedConversationId: resolved };

  if (manual) {
    const matchedManual =
      input.swarms.find((s) => swarmMatchesConversation(s, manual)) ?? null;
    const isOwnedByScope = matchedManual
      ? swarmBelongsToScope(matchedManual, scope)
      : Boolean(resolved && manual === resolved);
    if (matchedManual) {
      return {
        mode: "active-swarm",
        effectiveConversationId: matchedManual.swarmId,
        activeSwarm: matchedManual,
        isForeignSwarm: !isOwnedByScope,
        isManualSelection: true,
      };
    }
    return {
      mode: "awaiting-current",
      effectiveConversationId: manual,
      activeSwarm: null,
      isForeignSwarm: manual !== resolved,
      isManualSelection: true,
    };
  }

  if (resolved) {
    const matchedOwned =
      input.swarms.find((s) => swarmMatchesConversation(s, resolved)) ?? null;
    if (matchedOwned) {
      return {
        mode: "active-swarm",
        effectiveConversationId: matchedOwned.swarmId,
        activeSwarm: matchedOwned,
        isForeignSwarm: false,
        isManualSelection: false,
      };
    }
    return {
      mode: "awaiting-current",
      effectiveConversationId: resolved,
      activeSwarm: null,
      isForeignSwarm: false,
      isManualSelection: false,
    };
  }

  const targetWs = normalizeSwarmWorkspaceKey(input.workspaceId);
  if (targetWs) {
    const wsOwned =
      input.swarms.find((s) => swarmBelongsToScope(s, { workspaceId: targetWs })) ?? null;
    if (wsOwned) {
      return {
        mode: "active-swarm",
        effectiveConversationId: wsOwned.swarmId,
        activeSwarm: wsOwned,
        isForeignSwarm: false,
        isManualSelection: false,
      };
    }
  }

  return {
    mode: "empty-workspace",
    effectiveConversationId: "",
    activeSwarm: null,
    isForeignSwarm: false,
    isManualSelection: false,
  };
}

const AUTO_OPEN_SWARM_MUTATING_ACTIONS = new Set(["add", "title"]);
const SWARM_LIVE_CARD_MUTATING_ACTIONS = new Set(["add", "title", "kill", "model"]);

export interface SwarmAnchorCandidate {
  callId: string;
  action: string;
  order: number;
}

/**
 * Pure anchor-election policy for `SwarmLiveCard`.
 * Always prefers the latest mutating swarm call (`add`/`title`/`kill`/`model`) so an early
 * read-only `models` or `status` probe mounted minutes before `members.json` existed never
 * pins the live card at the top of a long timeline.
 */
export function selectSwarmLiveCardAnchor(
  entries: ReadonlyArray<SwarmAnchorCandidate>,
): string | null {
  if (entries.length === 0) return null;
  let bestMutating: SwarmAnchorCandidate | null = null;
  let bestAny: SwarmAnchorCandidate | null = null;
  for (const entry of entries) {
    if (!bestAny || entry.order >= bestAny.order) {
      bestAny = entry;
    }
    if (SWARM_LIVE_CARD_MUTATING_ACTIONS.has(entry.action)) {
      if (!bestMutating || entry.order >= bestMutating.order) {
        bestMutating = entry;
      }
    }
  }
  return (bestMutating ?? bestAny)?.callId ?? null;
}

/**
 * Pure policy gate deciding whether `SwarmLiveCard` is allowed to auto-open the workspace Swarm tab.
 * Prevents disruptive tab-stealing when clicking into an existing session, running read-only
 * `swarm(action="status"|"models")`, or spawning a coordinator-only shell without workers.
 */
export function shouldAutoOpenSwarmPanel(input: {
  enableNativeSwarmBridge: boolean;
  autoOpenSwarmTabOnStart: boolean;
  swarmId?: string | null;
  workspaceId?: string | null;
  activeWorkspaceId?: string | null;
  action?: string | null;
  isLiveStreaming?: boolean;
  memberCount?: number;
  alreadyAutoOpened?: boolean;
  hasVisibleSwarmPanel?: boolean;
}): { allow: boolean; reason: string } {
  if (!input.enableNativeSwarmBridge) return { allow: false, reason: "bridge-disabled" };
  if (!input.autoOpenSwarmTabOnStart) return { allow: false, reason: "opt-in-disabled" };
  const sid = readNonEmptyStr(input.swarmId);
  if (!sid) return { allow: false, reason: "missing-swarm-id" };
  if (input.alreadyAutoOpened) return { allow: false, reason: "already-opened" };
  if (input.hasVisibleSwarmPanel) return { allow: false, reason: "panel-already-visible" };
  if (!input.isLiveStreaming) return { allow: false, reason: "not-live-streaming" };
  const act = (input.action ?? "").trim().toLowerCase();
  if (!AUTO_OPEN_SWARM_MUTATING_ACTIONS.has(act)) {
    return { allow: false, reason: `non-mutating-action:${act || "unknown"}` };
  }
  if ((input.memberCount ?? 0) < 2) {
    return { allow: false, reason: "no-workers-yet" };
  }
  const targetWs = normalizeSwarmWorkspaceKey(input.workspaceId);
  if (!targetWs) return { allow: false, reason: "missing-workspace-scope" };
  const activeWs = normalizeSwarmWorkspaceKey(input.activeWorkspaceId);
  if (activeWs && activeWs !== targetWs) {
    return { allow: false, reason: "inactive-workspace" };
  }
  return { allow: true, reason: "ok" };
}

/**
 * Builds timeline card data for an Antigravity native `swarm` tool call
 * (both live streaming `detail.type === "unknown"` and replayed `detail.type === "plain_text"`),
 * or returns `null` for non-swarm tool calls.
 */
export function buildSwarmLiveCardData(
  item: unknown,
  phase?: "streaming" | "complete",
): SwarmLiveCardData | null {
  const rec = asObjRecord(item);
  if (!rec || rec.type !== "tool_call") return null;
  const name = readNonEmptyStr(rec.name);
  if (name !== "swarm") return null;
  const callId = readNonEmptyStr(rec.callId) ?? readNonEmptyStr(rec.id);
  if (!callId) return null;

  const detail = asObjRecord(rec.detail);
  const detailType = readNonEmptyStr(detail?.type);
  const input = asObjRecord(detail?.input);

  let action = readNonEmptyStr(input?.action) ?? "";
  let memberName = readNonEmptyStr(input?.name);
  let title = readNonEmptyStr(input?.title);
  let model = readNonEmptyStr(input?.model);
  let briefPreview = readNonEmptyStr(input?.brief)?.slice(0, 160) ?? null;

  if (detailType === "plain_text") {
    const label = readNonEmptyStr(detail?.label) ?? "";
    const text = readNonEmptyStr(detail?.text) ?? "";
    // Format from session.ts: `Swarm (<act>) · @<name> · <model>` or `Swarm (<act>) · <title>`
    const actMatch = /^Swarm\s*\(([^)]+)\)(.*)$/i.exec(label);
    if (actMatch) {
      action = action || (actMatch[1]?.trim().toLowerCase() ?? "status");
      const tail = (actMatch[2] ?? "").trim();
      const parts = tail
        .split("·")
        .map((p) => p.trim())
        .filter(Boolean);
      for (const part of parts) {
        if (part.startsWith("@") && !memberName) {
          memberName = part.slice(1).trim() || null;
        } else if (action === "title" && !title) {
          title = part;
        } else if (!model && /^[a-z0-9._-]+$/i.test(part)) {
          model = part;
        }
      }
    }
    if (action === "title" && !title && text && text !== "title") {
      title = text.slice(0, 120);
    } else if (!briefPreview && text && text !== action && text !== memberName) {
      briefPreview = text.slice(0, 160);
    }
  }

  return {
    callId,
    action: (action || "status").toLowerCase(),
    memberName,
    title,
    model,
    briefPreview,
    toolStatus: readNonEmptyStr(rec.status),
    isLiveStreaming: phase === "streaming" || readNonEmptyStr(rec.status) === "running",
  };
}

export interface ParsedWorkflowTaskLog {
  phases: Array<{
    name: string;
    logs: string[];
    agents: Array<{
      typeName: string;
      role: string;
      status: string;
      childConversationId: string | null;
      summary: string;
      phaseName: string;
    }>;
  }>;
  agents: Array<{
    typeName: string;
    role: string;
    status: string;
    childConversationId: string | null;
    summary: string;
    phaseName: string;
  }>;
  output: string;
  logLineCount: number;
  inferredStatus: "running" | "completed" | "failed" | "unknown";
}

const WF_PHASE_RE = /^-\s+\[phase\]\s+(.+)$/i;
const WF_AGENT_RE =
  /^-\s+\[agent:([^\]]+)\]\s+(.+?):\s+(done|running|active|failed|error|canceled|cancelled|completed)\s*(?:\(([0-9a-f-]{8,})\))?(?::\s*(.*))?$/i;

/**
 * Parses Antigravity's structured `run_workflow` task log (`.system_generated/tasks/task-<step>.log`).
 */
export function parseWorkflowTaskLog(rawLog: string): ParsedWorkflowTaskLog {
  const text = String(rawLog ?? "");
  if (!text.trim()) {
    return {
      phases: [],
      agents: [],
      output: "",
      logLineCount: 0,
      inferredStatus: "unknown",
    };
  }
  const lines = text.split(/\r?\n/);
  const phases: ParsedWorkflowTaskLog["phases"] = [];
  const agents: ParsedWorkflowTaskLog["agents"] = [];
  let currentPhase: ParsedWorkflowTaskLog["phases"][number] | null = null;
  const ensurePhase = (name: string) => {
    const existing = phases.find((p) => p.name === name);
    if (existing) {
      currentPhase = existing;
      return existing;
    }
    const created = { name, logs: [], agents: [] };
    phases.push(created);
    currentPhase = created;
    return created;
  };

  let inOutput = false;
  const outputLines: string[] = [];
  let logLineCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!inOutput && /^Output:\s*$/.test(line)) {
      inOutput = true;
      continue;
    }
    if (inOutput) {
      outputLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    logLineCount += 1;
    const phaseMatch = WF_PHASE_RE.exec(trimmed);
    if (phaseMatch?.[1]) {
      ensurePhase(phaseMatch[1].trim());
      continue;
    }
    const agentMatch = WF_AGENT_RE.exec(trimmed);
    if (agentMatch) {
      const targetPhase = currentPhase ?? ensurePhase("Workflow");
      const entry = {
        typeName: (agentMatch[1] ?? "self").trim(),
        role: (agentMatch[2] ?? "Agent").trim(),
        status: (agentMatch[3] ?? "done").trim().toLowerCase(),
        childConversationId: agentMatch[4] ? agentMatch[4].trim() : null,
        summary: (agentMatch[5] ?? "").trim().slice(0, 400),
        phaseName: targetPhase.name,
      };
      targetPhase.agents.push(entry);
      agents.push(entry);
      continue;
    }
    const targetPhase = currentPhase ?? ensurePhase("Setup");
    targetPhase.logs.push(trimmed.replace(/^-\s+/, "").slice(0, 500));
  }

  const output = outputLines.join("\n").trim();
  const hasFailedAgent = agents.some((a) => a.status === "failed" || a.status === "error");
  const hasRunningAgent = agents.some((a) => a.status === "running" || a.status === "active");
  let inferredStatus: ParsedWorkflowTaskLog["inferredStatus"] = "unknown";
  if (hasFailedAgent || /\b(?:Traceback|Exception|Workflow failed|Error:)\b/i.test(output)) {
    inferredStatus = "failed";
  } else if (output.length > 0 || (agents.length > 0 && !hasRunningAgent)) {
    inferredStatus = "completed";
  } else if (logLineCount > 0) {
    inferredStatus = "running";
  }

  return {
    phases,
    agents,
    output: output.slice(0, 4000),
    logLineCount,
    inferredStatus,
  };
}
