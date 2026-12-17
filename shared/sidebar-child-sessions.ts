/**
 * Sidebar child sessions: which sessions were started by another session, and where the left
 * sidebar should list them (T-055). Pure data, no DOM: the web module feeds it Paseo's live
 * session store, and `scripts/sidebar-child-sessions-plan.mts` feeds it `~/.paseo/agents/*.json`
 * so an agent can read the same answer without the app.
 *
 * Contract (native Paseo 0.15.3, see Meta harness
 * `vault/research/2026-11-10-sidebar-child-session-nesting-linkage.md`):
 * - A session nests under the session that started it (`initiatingAgent`). Two signals:
 *   - the label `paseo.parent-agent-id`, which the daemon writes for MCP `create_agent` and for
 *     `paseo run` inside an agent shell. The client store exposes it as `parentAgentId`.
 *   - `colleague-of=<full id>` with `relation-kind=colleague`, which only `antigravity-ops peers
 *     spawn --relation colleague` / `peers review` write: reviewers a session started, kept out of
 *     the native Subagents track on purpose (D-033), but still started by that session (T-156).
 *   - `race-parent-agent-id=<full id>` with `relation-kind=race-contender`, which Multi-Model Race
 *     launches write (never the native label, so contenders do not count as native subagents and
 *     do not wake the launcher when they finish).
 *   An empty parent label with no colleague-of means detached. Intake-routed and referenced
 *   sessions never nest: the inbox router or a link started them, not a session.
 * - Finishing does not end the link. An idle, closed or failed child stays nested; archiving it
 *   (native "Archive finished subagents", a row's Archive, `antigravity-ops peers children
 *   --clear-finished`) is how the parent or Vec clears it, and then it simply leaves.
 * - `paseo.parent-server-id`, when present, must name this server.
 * - The daemon clears the label when the parent is archived, so a child of an archived parent
 *   is listed at top level again. We also refuse to nest under an archived or unknown parent.
 * - Native `isWorkspaceRootAgent`: a child in its parent's workspace is a tab of that workspace,
 *   so it has no sidebar row of its own. A child in another workspace is that workspace's root.
 *
 * Two outputs, matching those two cases:
 * - `childWorkspaces`: a workspace whose every live root agent was started by agents of one
 *   other workspace. Its native sidebar row moves under the parent workspace row.
 * - `tabChildren`: child agents that live in their parent's workspace. They get a light row
 *   under the workspace row, because the sidebar does not show them at all today.
 */

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
export const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";
/** Deeper chains still nest; the indent stops growing here so titles stay readable. */
export const MAX_NEST_DEPTH = 3;

export interface ChildSessionAgent {
  id: string;
  workspaceId: string | null;
  /** Store field; when absent the label is read instead. */
  parentAgentId?: string | null;
  labels?: Record<string, string | null | undefined> | null;
  archivedAt?: string | number | Date | null;
  title?: string | null;
  status?: string | null;
  /** `turn.phase === "open"` in the store. */
  running?: boolean;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | string | null;
  pendingPermissionCount?: number;
  createdAt?: string | number | Date | null;
  lastActivityAt?: string | number | Date | null;
  /** Record write time; the later of this and `lastActivityAt` feeds `lastActivityMs`. */
  updatedAt?: string | number | Date | null;
  /** Provider harness slug (e.g. `claude`, `antigravity`, `codex`). */
  provider?: string | null;
  /** Active or configured model ID (e.g. `claude-opus-5-5`, `gemini-4-neon`). */
  model?: string | null;
}

/** Which signal linked a child to the session that started it. */
export type ChildLinkSource = "parent-label" | "colleague-of" | "race-parent";

/** Labels a Multi-Model Race contender carries (written by `server/multi-model-race-handlers.ts`). */
export const RACE_PARENT_AGENT_ID_LABEL = "race-parent-agent-id";
export const RACE_PARENT_WORKSPACE_ID_LABEL = "race-parent-workspace-id";
/** `paseo-team-manager` reusable pool member role label; batch archive leaves these alone. */
export const TEAM_ROLE_LABEL = "paseo-team-manager.role";

export type ChildSessionSkipReason =
  | "not-a-subagent"
  | "colleague-off"
  | "parent-unknown"
  | "parent-archived"
  | "parent-server-differs"
  | "mixed-roots"
  | "parents-in-several-workspaces"
  | "cycle";

export interface TabChildRow {
  agentId: string;
  parentAgentId: string;
  via: ChildLinkSource;
  workspaceId: string;
  /** 1 = direct child of a root agent of the workspace. */
  depth: number;
  title: string;
  state: "running" | "attention" | "idle";
  attentionReason?: "finished" | "error" | "permission" | null;
  lastActivityMs: number | null;
  provider?: string | null;
  model?: string | null;
  parentProvider?: string | null;
  parentModel?: string | null;
  /** Member of a `paseo-team-manager` reusable pool (`paseo-team-manager.role` label set). */
  isTeamMember?: boolean;
  teamRole?: string | null;
  /** Multi-Model Race contender metadata (labels `race-id` / `race-slot`). */
  raceId?: string | null;
  raceSlot?: string | null;
  isRaceContender?: boolean;
}

/** Read-only row metadata from an agent's labels, so the web layer never re-parses labels. */
export function childRowMeta(
  agent: Pick<ChildSessionAgent, "labels">,
): Pick<TabChildRow, "isTeamMember" | "teamRole" | "raceId" | "raceSlot" | "isRaceContender"> {
  const labels = agent.labels ?? {};
  const teamRole = clean(labels[TEAM_ROLE_LABEL]) || null;
  const isRaceContender = clean(labels["relation-kind"]) === "race-contender";
  return {
    isTeamMember: Boolean(teamRole),
    teamRole,
    raceId: clean(labels["race-id"]) || null,
    raceSlot: clean(labels["race-slot"]) || null,
    isRaceContender,
  };
}

/** Latest activity time of an agent record (ms), or null when it carries none. */
export function agentLastActivityMs(
  agent: Pick<ChildSessionAgent, "lastActivityAt" | "updatedAt" | "createdAt">,
): number | null {
  const times = [toMs(agent.lastActivityAt), toMs(agent.updatedAt)].filter(
    (n): n is number => n !== null,
  );
  return times.length ? Math.max(...times) : toMs(agent.createdAt);
}

export interface ChildWorkspaceLink {
  workspaceId: string;
  parentWorkspaceId: string;
  /** Agents in the child workspace, the parent agent each one names, and the signal read. */
  links: Array<{ agentId: string; parentAgentId: string; via: ChildLinkSource }>;
  /**
   * The same agents as light rows, for when the child's native row cannot be moved under the
   * parent's: Paseo draws one list per project plus a pinned list, and CSS `order` stays inside
   * one list (T-156: 7 of 12 live links crossed lists).
   */
  linkRows: TabChildRow[];
}

export interface ChildSessionSkip {
  agentId: string;
  workspaceId: string | null;
  reason: ChildSessionSkipReason;
}

export interface ChildSessionPlan {
  childWorkspaces: Map<string, ChildWorkspaceLink>;
  tabChildren: Map<string, TabChildRow[]>;
  skipped: ChildSessionSkip[];
}

function toMs(value: ChildSessionAgent["createdAt"]): number | null {
  if (value === null || value === undefined || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Sessions that may carry a parent label but are not sub-sessions (taxonomy D-033, Meta harness
 * `vault/research/2026-11-10-subagents-vs-colleague-peers-taxonomy.md`): intake-routed queue
 * tasks and colleague peers. Same rules as the lineage server's `isIntakeOrRoutedAgent` /
 * `isColleagueLabeledAgent`; one copy here so the sidebar and the lineage bar cannot disagree.
 */
export function nonSubagentRelation(
  agent: Pick<ChildSessionAgent, "labels" | "title">,
): "intake-routed" | "colleague" | "referenced" | null {
  const labels = agent.labels ?? {};
  const rel = clean(labels["relation-kind"]);
  if (rel === "intake-routed" || clean(agent.title).startsWith("Intake · ") || clean(labels.brief).startsWith("intake-")) {
    return "intake-routed";
  }
  if (rel === "colleague" || clean(labels["colleague-of"])) return "colleague";
  if (rel === "referenced") return "referenced";
  return null;
}

/** The parent this agent names, or "" when it names none (empty label = detached). */
export function readParentAgentId(agent: ChildSessionAgent): string {
  const fromStore = clean(agent.parentAgentId);
  if (fromStore) return fromStore;
  return clean(agent.labels?.[PARENT_AGENT_ID_LABEL]);
}

/**
 * The session that started this one, for the sidebar (T-156), or null when no session did.
 * Native parent label first; for a colleague a session spawned, `colleague-of`. `spawned-by` and
 * `parent-workspace` are never read: they survive native detach and would re-nest a session the
 * user detached on purpose.
 */
export function initiatingAgent(
  agent: ChildSessionAgent,
): { id: string; via: ChildLinkSource } | null {
  const relation = nonSubagentRelation(agent);
  if (relation === "intake-routed" || relation === "referenced") return null;
  if (relation === "colleague") {
    const by = clean(agent.labels?.["colleague-of"]);
    if (by) return { id: by, via: "colleague-of" };
  }
  // A race contender names its launcher without the native label, so it neither counts as a
  // native subagent nor wakes the launcher's LLM when it finishes.
  if (clean(agent.labels?.["relation-kind"]) === "race-contender") {
    const raceParent = clean(agent.labels?.[RACE_PARENT_AGENT_ID_LABEL]);
    if (raceParent) return { id: raceParent, via: "race-parent" };
  }
  const parent = readParentAgentId(agent);
  return parent ? { id: parent, via: "parent-label" } : null;
}

/** Native Paseo sidebar buckets, most urgent first (`@getpaseo/protocol` agent-state-bucket). */
export type AgentStateBucket = "needs_input" | "failed" | "running" | "attention" | "done";
const BUCKET_PRIORITY: Record<AgentStateBucket, number> = {
  needs_input: 0,
  failed: 1,
  running: 2,
  attention: 3,
  done: 4,
};

/**
 * Native `deriveAgentStateBucket` on store fields: permission > error > running > unread
 * finished > done. Paseo leaves `requiresAttention` + `attentionReason: "finished"` set from the
 * previous turn until the session is opened, including while a turn the agent started itself
 * runs, so checking that flag before `running` painted a working session with the green pip.
 */
export function agentStateBucket(agent: ChildSessionAgent): AgentStateBucket {
  const reason = clean(agent.attentionReason).toLowerCase();
  if ((agent.pendingPermissionCount ?? 0) > 0 || reason === "permission") return "needs_input";
  if (agent.requiresAttention && reason === "error") return "failed";
  if (agent.running || clean(agent.status).toLowerCase() === "running") return "running";
  if (agent.requiresAttention) return "attention";
  return "done";
}

/** Workspace id -> Paseo's own `workspace.status` (what it draws on that workspace's row). */
export type WorkspaceStatusMap = ReadonlyMap<string, string>;

function toBucket(raw: unknown): AgentStateBucket | null {
  const v = clean(raw).toLowerCase();
  return v in BUCKET_PRIORITY ? (v as AgentStateBucket) : null;
}

/**
 * The light for one session. When it is the only live session in its workspace, Paseo's own
 * workspace status is the light Paseo draws for it, and that status is kept live while the
 * window's agent record can lag (2026-11-28: record `running` + stale `finished`), so it wins.
 * Otherwise the workspace status mixes several sessions and the agent record decides.
 */
function sessionBucket(
  agent: ChildSessionAgent,
  workspaceStatus: WorkspaceStatusMap | undefined,
  soleAgentWorkspaces: ReadonlySet<string>,
): AgentStateBucket {
  const ws = agent.workspaceId;
  const native = ws && soleAgentWorkspaces.has(ws) ? toBucket(workspaceStatus?.get(ws)) : null;
  return native ?? agentStateBucket(agent);
}

function stateOfBucket(bucket: AgentStateBucket): TabChildRow["state"] {
  return bucket === "running" ? "running" : bucket === "done" ? "idle" : "attention";
}

function reasonOfBucket(bucket: AgentStateBucket, agent: ChildSessionAgent): TabChildRow["attentionReason"] {
  if (bucket === "needs_input") return "permission";
  if (bucket === "failed") return "error";
  if (bucket !== "attention") return null;
  const r = clean(agent.attentionReason).toLowerCase();
  return r === "error" || r === "permission" ? r : "finished";
}

/** Workspaces holding exactly one live (unarchived) session. */
function soleAgentWorkspacesOf(agents: Iterable<ChildSessionAgent>): Set<string> {
  const count = new Map<string, number>();
  for (const a of agents) {
    if (!a.id || a.archivedAt || !a.workspaceId) continue;
    count.set(a.workspaceId, (count.get(a.workspaceId) ?? 0) + 1);
  }
  return new Set([...count].filter(([, n]) => n === 1).map(([ws]) => ws));
}

export interface GroupStatusRollup {
  /** Workspace whose row heads the group (the parent's). */
  workspaceId: string;
  /** What the parent's own workspace row shows natively (from its own agents only). */
  ownBucket: AgentStateBucket;
  /** Running agents in workspaces nested under it at any depth, in creation order. */
  runningAgentIds: string[];
}

/**
 * Native Paseo colours a workspace row from the agents in that workspace only, so a parent whose
 * sub-sessions live in other workspaces showed "Ready to review" (green) over a group that was
 * still working (2026-11-28). For each parent row whose own light is quieter than running
 * (unread finished, or done) and that has a running session nested under it, return the
 * running agents so the row can show the running ring. A parent that is running, needs input
 * or failed keeps its native light.
 */
export function planGroupStatusRollups(
  plan: ChildSessionPlan,
  agents: Iterable<ChildSessionAgent>,
  workspaceStatus?: WorkspaceStatusMap,
): GroupStatusRollup[] {
  const live = Array.from(agents).filter((a) => a.id && !a.archivedAt);
  const fromRecords = new Map<string, AgentStateBucket>();
  const byWs = new Map<string, ChildSessionAgent[]>();
  for (const a of live) {
    if (!a.workspaceId) continue;
    const bucket = agentStateBucket(a);
    const prev = fromRecords.get(a.workspaceId);
    if (!prev || BUCKET_PRIORITY[bucket] < BUCKET_PRIORITY[prev]) fromRecords.set(a.workspaceId, bucket);
    byWs.set(a.workspaceId, [...(byWs.get(a.workspaceId) ?? []), a]);
  }
  // A row's light is Paseo's workspace status when it has one; the records are the fallback.
  const ownBucket = (ws: string): AgentStateBucket =>
    toBucket(workspaceStatus?.get(ws)) ?? fromRecords.get(ws) ?? "done";
  const running = new Map<string, ChildSessionAgent[]>();
  for (const [ws, members] of byWs) {
    if (ownBucket(ws) !== "running") continue;
    const busy = members.filter((a) => agentStateBucket(a) === "running");
    running.set(ws, busy.length ? busy : members);
  }
  const below = new Map<string, ChildSessionAgent[]>();
  for (const [childWs, link] of plan.childWorkspaces) {
    const kids = running.get(childWs);
    if (!kids?.length) continue;
    const seen = new Set<string>([childWs]);
    let ancestor: string | undefined = link.parentWorkspaceId;
    while (ancestor && !seen.has(ancestor)) {
      seen.add(ancestor);
      below.set(ancestor, [...(below.get(ancestor) ?? []), ...kids]);
      ancestor = plan.childWorkspaces.get(ancestor)?.parentWorkspaceId;
    }
  }
  const out: GroupStatusRollup[] = [];
  for (const [workspaceId, kids] of below) {
    const own = ownBucket(workspaceId);
    if (BUCKET_PRIORITY[own] <= BUCKET_PRIORITY.running) continue;
    const ids = Array.from(new Map([...kids].sort(byCreated).map((k) => [k.id, k])).keys());
    out.push({ workspaceId, ownBucket: own, runningAgentIds: ids });
  }
  return out.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
}


/** What one rendered child row shows: its `data-state` and the brand icon pip (`none` when absent). */
export interface RenderedRowLight {
  agentId: string;
  state: string;
  pip: string;
}

export interface RowLightAudit {
  graded: number;
  /** Rows whose light disagrees with the session's live state, e.g. `k3: running but shows attention/finished`. */
  wrong: string[];
}

/**
 * Status-light invariant on what is drawn: a session that is running (by Paseo's workspace status
 * when it is alone in its workspace, else by its record) must show running, a stopped one must
 * not, and one waiting on a permission or reporting an error must show attention. A light that says "done" while the session is
 * still working sends Vec away from a thread that needs watching (2026-11-28).
 */
export function auditRowStatusLights(
  rows: Iterable<RenderedRowLight>,
  agents: Iterable<ChildSessionAgent>,
  workspaceStatus?: WorkspaceStatusMap,
): RowLightAudit {
  const all = Array.from(agents);
  const byId = new Map<string, ChildSessionAgent>();
  for (const a of all) byId.set(a.id, a);
  const soleWs = soleAgentWorkspacesOf(all);
  let graded = 0;
  const wrong: string[] = [];
  for (const row of rows) {
    const a = byId.get(row.agentId);
    if (!a) continue;
    graded += 1;
    const bucket = sessionBucket(a, workspaceStatus, soleWs);
    const blocked = bucket === "needs_input" || bucket === "failed";
    const live = bucket === "running";
    const shown = `${row.state}/${row.pip}`;
    if (live && (row.state !== "running" || (row.pip !== "running" && row.pip !== "none"))) {
      wrong.push(`${a.id.slice(0, 8)}: running but shows ${shown}`);
    } else if (!live && (row.state === "running" || row.pip === "running")) {
      wrong.push(`${a.id.slice(0, 8)}: stopped but shows ${shown}`);
    } else if (blocked && row.state !== "attention") {
      wrong.push(`${a.id.slice(0, 8)}: ${bucket} but shows ${shown}`);
    }
  }
  return { graded, wrong };
}

function byCreated(a: ChildSessionAgent, b: ChildSessionAgent): number {
  return (toMs(a.createdAt) ?? 0) - (toMs(b.createdAt) ?? 0) || a.id.localeCompare(b.id);
}

export function planChildSessions(
  agents: Iterable<ChildSessionAgent>,
  options: {
    serverId?: string | null;
    archivedWorkspaceIds?: Iterable<string>;
    /** Nest reviewers and colleagues a session started (default true, T-156). */
    includeColleagues?: boolean;
    /** Nest Multi-Model Race contenders under the session that launched the race (default true). */
    includeRaceContenders?: boolean;
    /** Paseo's live `workspace.status` per workspace; see `sessionBucket`. */
    workspaceStatus?: WorkspaceStatusMap;
  } = {},
): ChildSessionPlan {
  const archivedWs = new Set(options.archivedWorkspaceIds ?? []);
  const includeColleagues = options.includeColleagues ?? true;
  const includeRaceContenders = options.includeRaceContenders ?? true;
  const all = new Map<string, ChildSessionAgent>();
  const live = new Map<string, ChildSessionAgent>();
  for (const agent of agents) {
    if (!agent?.id) continue;
    all.set(agent.id, agent);
    if (agent.archivedAt) continue;
    if (agent.workspaceId && archivedWs.has(agent.workspaceId)) continue;
    live.set(agent.id, agent);
  }
  const soleWs = soleAgentWorkspacesOf(live.values());
  const light = (agent: ChildSessionAgent) => {
    const bucket = sessionBucket(agent, options.workspaceStatus, soleWs);
    return { state: stateOfBucket(bucket), attentionReason: reasonOfBucket(bucket, agent) };
  };

  const skipped: ChildSessionSkip[] = [];
  const skip = (agent: ChildSessionAgent, reason: ChildSessionSkipReason) =>
    skipped.push({ agentId: agent.id, workspaceId: agent.workspaceId, reason });
  // agentId -> its live parent, only when the link is valid
  const parentOf = new Map<string, ChildSessionAgent>();
  const viaOf = new Map<string, ChildLinkSource>();
  for (const agent of live.values()) {
    const initiator = initiatingAgent(agent);
    if (!initiator) {
      // A parent label on an intake or referenced session is the daemon's leftover, not a link.
      if (readParentAgentId(agent) && nonSubagentRelation(agent)) skip(agent, "not-a-subagent");
      continue;
    }
    const parentId = initiator.id;
    if (parentId === agent.id) continue;
    if (!includeColleagues && nonSubagentRelation(agent) === "colleague") {
      skip(agent, "colleague-off");
      continue;
    }
    if (!includeRaceContenders && initiator.via === "race-parent") {
      // Reuses an existing reason: the web layer keeps an exhaustive label map of these.
      skip(agent, "not-a-subagent");
      continue;
    }
    const parentServer = clean(agent.labels?.[PARENT_SERVER_ID_LABEL]);
    if (parentServer && options.serverId && parentServer !== options.serverId) {
      skip(agent, "parent-server-differs");
      continue;
    }
    const parent = live.get(parentId);
    if (!parent) {
      skip(agent, all.has(parentId) ? "parent-archived" : "parent-unknown");
      continue;
    }
    parentOf.set(agent.id, parent);
    viaOf.set(agent.id, initiator.via);
  }

  const tabChildren = new Map<string, TabChildRow[]>();
  const childWorkspaces = new Map<string, ChildWorkspaceLink>();

  // Tab children: parent in the same workspace. Depth follows the same-workspace chain.
  const sameWsKids = new Map<string, ChildSessionAgent[]>();
  for (const [childId, parent] of parentOf) {
    const child = live.get(childId)!;
    if (!child.workspaceId || child.workspaceId !== parent.workspaceId) continue;
    const list = sameWsKids.get(parent.id) ?? [];
    list.push(child);
    sameWsKids.set(parent.id, list);
  }
  const isSameWsChild = (agent: ChildSessionAgent) => {
    const parent = parentOf.get(agent.id);
    return Boolean(parent && parent.workspaceId === agent.workspaceId);
  };
  for (const root of [...live.values()].filter((a) => !isSameWsChild(a)).sort(byCreated)) {
    if (!root.workspaceId || !sameWsKids.has(root.id)) continue;
    const rows = tabChildren.get(root.workspaceId) ?? [];
    const seen = new Set<string>([root.id]);
    const walk = (parentId: string, depth: number) => {
      for (const kid of [...(sameWsKids.get(parentId) ?? [])].sort(byCreated)) {
        if (seen.has(kid.id)) {
          skip(kid, "cycle");
          continue;
        }
        seen.add(kid.id);
        const parentAgent = live.get(parentId);
        rows.push({
          agentId: kid.id,
          parentAgentId: parentId,
          via: viaOf.get(kid.id) ?? "parent-label",
          workspaceId: root.workspaceId!,
          depth: Math.min(depth, MAX_NEST_DEPTH),
          title: clean(kid.title) || kid.id.slice(0, 8),
          ...light(kid),
          lastActivityMs: agentLastActivityMs(kid),
          provider: clean(kid.provider) || null,
          model: clean(kid.model) || null,
          parentProvider: clean(parentAgent?.provider) || null,
          parentModel: clean(parentAgent?.model) || null,
          ...childRowMeta(kid),
        });
        walk(kid.id, depth + 1);
      }
    };
    walk(root.id, 1);
    tabChildren.set(root.workspaceId, rows);
  }

  // Child workspaces: every live root agent of the workspace names a parent in one other workspace.
  const rootsByWs = new Map<string, ChildSessionAgent[]>();
  for (const agent of live.values()) {
    if (!agent.workspaceId || isSameWsChild(agent)) continue;
    const list = rootsByWs.get(agent.workspaceId) ?? [];
    list.push(agent);
    rootsByWs.set(agent.workspaceId, list);
  }
  for (const [wsId, roots] of rootsByWs) {
    const linked = roots.filter((r) => parentOf.has(r.id));
    if (linked.length === 0) continue;
    if (linked.length !== roots.length) {
      for (const r of linked) skip(r, "mixed-roots");
      continue;
    }
    const parentWs = new Set(linked.map((r) => parentOf.get(r.id)!.workspaceId ?? ""));
    if (parentWs.size !== 1) {
      for (const r of linked) skip(r, "parents-in-several-workspaces");
      continue;
    }
    const [parentWorkspaceId] = [...parentWs];
    if (!parentWorkspaceId || parentWorkspaceId === wsId) continue;
    const ordered = linked.sort(byCreated);
    childWorkspaces.set(wsId, {
      workspaceId: wsId,
      parentWorkspaceId,
      links: ordered.map((r) => ({
        agentId: r.id,
        parentAgentId: parentOf.get(r.id)!.id,
        via: viaOf.get(r.id) ?? "parent-label",
      })),
      linkRows: ordered.map((r) => {
        const parentAgent = parentOf.get(r.id)!;
        return {
          agentId: r.id,
          parentAgentId: parentAgent.id,
          via: viaOf.get(r.id) ?? "parent-label",
          workspaceId: wsId,
          depth: 1,
          title: clean(r.title) || r.id.slice(0, 8),
          ...light(r),
          lastActivityMs: agentLastActivityMs(r),
          provider: clean(r.provider) || null,
          model: clean(r.model) || null,
          parentProvider: clean(parentAgent.provider) || null,
          parentModel: clean(parentAgent.model) || null,
          ...childRowMeta(r),
        };
      }),
    });
  }
  // A workspace chain that loops back on itself would hide rows forever; drop every member.
  const inLoop = [...childWorkspaces.keys()].filter((wsId) => {
    let cursor = childWorkspaces.get(wsId)?.parentWorkspaceId;
    for (let steps = 0; cursor && steps <= childWorkspaces.size; steps += 1) {
      if (cursor === wsId) return true;
      cursor = childWorkspaces.get(cursor)?.parentWorkspaceId;
    }
    return false;
  });
  for (const wsId of inLoop) {
    for (const l of childWorkspaces.get(wsId)!.links) {
      skipped.push({ agentId: l.agentId, workspaceId: wsId, reason: "cycle" });
    }
    childWorkspaces.delete(wsId);
  }

  return { childWorkspaces, tabChildren, skipped };
}

/** Nesting depth of a child workspace (1 = directly under a top-level row). */
export function childWorkspaceDepth(plan: ChildSessionPlan, workspaceId: string): number {
  let depth = 0;
  let cursor: string | undefined = workspaceId;
  const seen = new Set<string>();
  while (cursor && plan.childWorkspaces.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    depth += 1;
    cursor = plan.childWorkspaces.get(cursor)?.parentWorkspaceId;
  }
  return Math.min(depth, MAX_NEST_DEPTH);
}

/**
 * Display order for one sidebar list: each child workspace directly after its parent (and after
 * the parent's earlier children), everything else in native order. Keys not in `nativeOrder`
 * (parent not on screen in this list) stay where they are.
 */
export function orderSidebarRows(nativeOrder: string[], parentOfRow: (key: string) => string | null): string[] {
  const present = new Set(nativeOrder);
  const kids = new Map<string, string[]>();
  const nested = new Set<string>();
  for (const key of nativeOrder) {
    const parent = parentOfRow(key);
    if (!parent || parent === key || !present.has(parent)) continue;
    nested.add(key);
    const list = kids.get(parent) ?? [];
    list.push(key);
    kids.set(parent, list);
  }
  const out: string[] = [];
  const emitted = new Set<string>();
  const emit = (key: string) => {
    if (emitted.has(key)) return;
    emitted.add(key);
    out.push(key);
    for (const kid of kids.get(key) ?? []) emit(kid);
  };
  for (const key of nativeOrder) if (!nested.has(key)) emit(key);
  // A nested key whose ancestor chain never reached a top-level row (a loop): keep it visible.
  for (const key of nativeOrder) emit(key);
  return out;
}

// ---------------------------------------------------------------------------
// Soft clear ("dismiss") + auto re-attach: one SSOT for `sidebar-child-sessions-web.ts` and
// `subagents-tree-web.ts`. A cleared child only leaves the sidebar view; the session itself is
// untouched (real archive is `finder.manage_child_sessions`). It comes back on its own when it
// starts working again, needs attention, or shows new activity (e.g. a reused team member).
// ---------------------------------------------------------------------------

export const SIDEBAR_CLEARED_CHILDREN_STORAGE_KEY = "paseo:finder-plugin:sidebar-cleared-children-v1";
export const MAX_DISMISSED_CHILD_ENTRIES = 500;
/** New activity must exceed the activity seen at clear time by more than this to re-attach. */
export const DISMISSED_ACTIVITY_SLACK_MS = 1000;

export type DismissedChildKind = "paseo-child" | "internal-subagent" | "swarm-tree";

export interface DismissedChildEntry {
  id: string;
  parentWorkspaceId: string;
  kind: DismissedChildKind;
  title?: string;
  clearedAtMs: number;
  lastActivityAtClearMs: number | null;
}

export interface DismissedChildrenState {
  version: 1;
  entries: Record<string, DismissedChildEntry>;
}

export interface DismissedChildLiveSignal {
  state?: string | null;
  attentionReason?: string | null;
  lastActivityMs?: number | null;
  isActiveWorkspace?: boolean;
}

const DISMISSED_KINDS: ReadonlySet<string> = new Set(["paseo-child", "internal-subagent", "swarm-tree"]);

function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function capDismissedEntries(entries: Iterable<DismissedChildEntry>): Record<string, DismissedChildEntry> {
  const sorted = [...entries].sort((a, b) => b.clearedAtMs - a.clearedAtMs || a.id.localeCompare(b.id));
  const out: Record<string, DismissedChildEntry> = {};
  for (const e of sorted.slice(0, MAX_DISMISSED_CHILD_ENTRIES)) out[e.id] = e;
  return out;
}

/** Tolerant parse of the stored state (object or raw JSON string); bad entries are dropped. */
export function normalizeDismissedChildrenState(raw: unknown): DismissedChildrenState {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      value = null;
    }
  }
  const rawEntries =
    value && typeof value === "object" && (value as { entries?: unknown }).entries &&
    typeof (value as { entries?: unknown }).entries === "object"
      ? ((value as { entries: Record<string, unknown> }).entries)
      : {};
  const list: DismissedChildEntry[] = [];
  for (const [key, item] of Object.entries(rawEntries)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const id = clean(e.id) || clean(key);
    const clearedAtMs = finiteOrNull(e.clearedAtMs);
    if (!id || clearedAtMs === null) continue;
    const kind = clean(e.kind);
    const title = clean(e.title);
    list.push({
      id,
      parentWorkspaceId: clean(e.parentWorkspaceId),
      kind: DISMISSED_KINDS.has(kind) ? (kind as DismissedChildKind) : "paseo-child",
      ...(title ? { title } : {}),
      clearedAtMs,
      lastActivityAtClearMs: finiteOrNull(e.lastActivityAtClearMs),
    });
  }
  return { version: 1, entries: capDismissedEntries(list) };
}

/** True when a cleared child should come back into view on its own. */
export function shouldAutoReattachDismissedChild(
  entry: DismissedChildEntry,
  live: DismissedChildLiveSignal,
): boolean {
  if (live.isActiveWorkspace === true) return true;
  const state = clean(live.state).toLowerCase();
  if (state === "running" || state === "working") return true;
  const reason = clean(live.attentionReason).toLowerCase();
  if (reason === "permission") return true;
  const advanced =
    live.lastActivityMs != null &&
    entry.lastActivityAtClearMs != null &&
    live.lastActivityMs > entry.lastActivityAtClearMs + DISMISSED_ACTIVITY_SLACK_MS;
  // An error the user cleared stays cleared: only a new error (activity after the clear) wakes the
  // row. With no activity stamp recorded at clear time there is no way to tell, so it re-attaches.
  if (reason === "error") return entry.lastActivityAtClearMs == null || advanced;
  return advanced;
}

export interface DismissableLiveItem extends DismissedChildLiveSignal {
  id: string;
  parentWorkspaceId: string;
}

/**
 * Split live rows into visible and cleared, re-attach cleared rows that woke up, and prune
 * entries whose session is gone. `allLiveIds` (every live id the caller knows, across parents)
 * is what licenses pruning; without it nothing is pruned for being absent from `liveItems`.
 */
export function reconcileDismissedChildren<T extends DismissableLiveItem>(
  state: DismissedChildrenState,
  liveItems: readonly T[],
  opts: { knownParentWorkspaceIds?: ReadonlySet<string>; allLiveIds?: ReadonlySet<string> } = {},
): {
  visible: T[];
  dismissed: Array<{ entry: DismissedChildEntry; item: T }>;
  autoReattachedIds: string[];
  prunedIds: string[];
  nextState: DismissedChildrenState;
  changed: boolean;
} {
  const entries: Record<string, DismissedChildEntry> = { ...state.entries };
  const visible: T[] = [];
  const dismissed: Array<{ entry: DismissedChildEntry; item: T }> = [];
  const autoReattachedIds: string[] = [];
  const liveIds = new Set<string>();
  for (const item of liveItems) {
    liveIds.add(item.id);
    const entry = entries[item.id];
    if (!entry) {
      visible.push(item);
    } else if (shouldAutoReattachDismissedChild(entry, item)) {
      delete entries[item.id];
      autoReattachedIds.push(item.id);
      visible.push(item);
    } else {
      dismissed.push({ entry, item });
    }
  }
  const prunedIds: string[] = [];
  for (const entry of Object.values(entries)) {
    if (liveIds.has(entry.id)) continue;
    const gone = opts.allLiveIds !== undefined && !opts.allLiveIds.has(entry.id);
    const parentGone =
      opts.knownParentWorkspaceIds !== undefined &&
      Boolean(entry.parentWorkspaceId) &&
      !opts.knownParentWorkspaceIds.has(entry.parentWorkspaceId);
    if (gone || parentGone) {
      delete entries[entry.id];
      prunedIds.push(entry.id);
    }
  }
  const changed = autoReattachedIds.length > 0 || prunedIds.length > 0;
  return {
    visible,
    dismissed,
    autoReattachedIds,
    prunedIds,
    nextState: changed ? { version: 1, entries } : state,
    changed,
  };
}

/** Add or refresh cleared entries (newest wins per id), keeping the newest 500. */
export function upsertDismissedChildEntries(
  state: DismissedChildrenState,
  additions: readonly DismissedChildEntry[],
): DismissedChildrenState {
  const merged = new Map<string, DismissedChildEntry>(Object.entries(state.entries));
  for (const add of additions) {
    if (!add?.id) continue;
    merged.set(add.id, { ...add });
  }
  return { version: 1, entries: capDismissedEntries(merged.values()) };
}

/**
 * Bring cleared rows back. Filters combine with AND; `all: true` restores everything. A call with
 * no filter and no `all` restores nothing, so a missing argument cannot wipe the list.
 */
export function restoreDismissedChildren(
  state: DismissedChildrenState,
  filter: {
    ids?: readonly string[];
    parentWorkspaceId?: string;
    kind?: DismissedChildEntry["kind"];
    all?: boolean;
  },
): { nextState: DismissedChildrenState; restoredCount: number } {
  const hasFilter = Boolean(filter.ids?.length || filter.parentWorkspaceId || filter.kind);
  if (!filter.all && !hasFilter) return { nextState: state, restoredCount: 0 };
  const ids = filter.ids ? new Set(filter.ids) : null;
  const entries: Record<string, DismissedChildEntry> = {};
  let restoredCount = 0;
  for (const entry of Object.values(state.entries)) {
    const match =
      filter.all === true ||
      ((!ids || ids.has(entry.id)) &&
        (!filter.parentWorkspaceId || entry.parentWorkspaceId === filter.parentWorkspaceId) &&
        (!filter.kind || entry.kind === filter.kind));
    if (match) restoredCount += 1;
    else entries[entry.id] = entry;
  }
  return { nextState: restoredCount ? { version: 1, entries } : state, restoredCount };
}

// ---------------------------------------------------------------------------
// Sidebar stability pure seams (T-196):
// 1. Pointer-suspend state machine (`evaluatePointerSuspendTransition`)
// 2. Scoped tab-block signature (`computeTabBlockSignature`)
// 3. Legacy-peer conflict governor (`evaluateConflictGovernorStep`)
// ---------------------------------------------------------------------------

/** dnd-kit mouse activation distance in Paseo's sidebar (`movementDistance: 6`). */
export const SIDEBAR_DRAG_START_PX = 6;
/** Touch hold duration before suspending CSS `order` so dnd-kit measures native slots. */
export const SIDEBAR_TOUCH_HOLD_MS = 120;
/** Safety watchdog timeout that clears any stuck suspend (e.g. swallowed pointerup). */
export const SIDEBAR_SUSPEND_WATCHDOG_MS = 15_000;

export interface PointerSuspendPress {
  x: number;
  y: number;
  listId: string;
  pointerType: string;
}

export interface PointerSuspendState {
  press: PointerSuspendPress | null;
  suspendedList: string | null;
}

export type PointerSuspendEvent =
  | {
      type: "pointerdown";
      listId: string | null;
      x: number;
      y: number;
      button: number;
      pointerType: string;
    }
  | {
      type: "pointermove";
      x: number;
      y: number;
      buttons: number;
      pointerType: string;
    }
  | { type: "touch-hold"; listId: string }
  | { type: "pointerup" }
  | { type: "pointercancel" }
  | { type: "blur" }
  | { type: "contextmenu" }
  | { type: "visibility-hidden" }
  | { type: "watchdog" };

export interface PointerSuspendTransitionResult {
  state: PointerSuspendState;
  startTouchTimerForListId: string | null;
  clearTouchTimer: boolean;
  startWatchdog: boolean;
  clearWatchdog: boolean;
  suspendChanged: boolean;
  watchdogTripped: boolean;
}

export function createPointerSuspendState(): PointerSuspendState {
  return { press: null, suspendedList: null };
}

/**
 * Pure state machine governing CSS `order` drag-suspend in the left sidebar.
 * - Ignores non-primary mouse buttons (e.g. right-click `button === 2`).
 * - Ends press/suspend if a mouse move arrives with primary button released (`(buttons & 1) === 0`).
 * - Keeps `DRAG_START_PX = 6` and 120 ms touch-hold activation intact for dnd-kit.
 * - Clears any active suspend on `pointerup`, `pointercancel`, `blur`, `contextmenu`,
 *   `visibility-hidden`, and the 15 s safety watchdog (`watchdogTripped: true`).
 */
export function evaluatePointerSuspendTransition(
  state: PointerSuspendState,
  ev: PointerSuspendEvent,
  dragStartPx: number = SIDEBAR_DRAG_START_PX,
): PointerSuspendTransitionResult {
  const noop = (nextState: PointerSuspendState = state): PointerSuspendTransitionResult => ({
    state: nextState,
    startTouchTimerForListId: null,
    clearTouchTimer: false,
    startWatchdog: false,
    clearWatchdog: false,
    suspendChanged: false,
    watchdogTripped: false,
  });

  switch (ev.type) {
    case "pointerdown": {
      if (!ev.listId) return noop();
      if (ev.pointerType !== "touch" && ev.button !== 0) return noop();
      const nextPress: PointerSuspendPress = {
        x: ev.x,
        y: ev.y,
        listId: ev.listId,
        pointerType: ev.pointerType,
      };
      return {
        state: { press: nextPress, suspendedList: state.suspendedList },
        startTouchTimerForListId: ev.pointerType === "touch" ? ev.listId : null,
        clearTouchTimer: state.press !== null,
        startWatchdog: false,
        clearWatchdog: false,
        suspendChanged: false,
        watchdogTripped: false,
      };
    }

    case "pointermove": {
      if (!state.press) return noop();
      if (ev.pointerType !== "touch" && (ev.buttons & 1) === 0) {
        const hadSuspend = state.suspendedList !== null;
        return {
          state: { press: null, suspendedList: null },
          startTouchTimerForListId: null,
          clearTouchTimer: true,
          startWatchdog: false,
          clearWatchdog: hadSuspend,
          suspendChanged: hadSuspend,
          watchdogTripped: false,
        };
      }
      if (state.suspendedList) {
        // RB-M2: re-arm the 15 s watchdog while a real drag stays active with primary button held.
        return {
          state,
          startTouchTimerForListId: null,
          clearTouchTimer: false,
          startWatchdog: true,
          clearWatchdog: false,
          suspendChanged: false,
          watchdogTripped: false,
        };
      }
      if (Math.hypot(ev.x - state.press.x, ev.y - state.press.y) >= dragStartPx) {
        return {
          state: { press: state.press, suspendedList: state.press.listId },
          startTouchTimerForListId: null,
          clearTouchTimer: true,
          startWatchdog: true,
          clearWatchdog: false,
          suspendChanged: true,
          watchdogTripped: false,
        };
      }
      return noop();
    }

    case "touch-hold": {
      if (!state.press || state.press.listId !== ev.listId) return noop();
      if (state.suspendedList === ev.listId) return noop();
      return {
        state: { press: state.press, suspendedList: ev.listId },
        startTouchTimerForListId: null,
        clearTouchTimer: false,
        startWatchdog: true,
        clearWatchdog: false,
        suspendChanged: true,
        watchdogTripped: false,
      };
    }

    case "pointerup":
    case "pointercancel":
    case "blur":
    case "contextmenu":
    case "visibility-hidden": {
      const hadPress = state.press !== null;
      const hadSuspend = state.suspendedList !== null;
      if (!hadPress && !hadSuspend) return noop();
      return {
        state: { press: null, suspendedList: null },
        startTouchTimerForListId: null,
        clearTouchTimer: hadPress,
        startWatchdog: false,
        clearWatchdog: hadSuspend,
        suspendChanged: hadSuspend,
        watchdogTripped: false,
      };
    }

    case "watchdog": {
      const hadPress = state.press !== null;
      const hadSuspend = state.suspendedList !== null;
      if (!hadPress && !hadSuspend) return noop();
      return {
        state: { press: null, suspendedList: null },
        startTouchTimerForListId: null,
        clearTouchTimer: hadPress,
        startWatchdog: false,
        clearWatchdog: hadSuspend,
        suspendChanged: hadSuspend,
        watchdogTripped: hadSuspend,
      };
    }
  }
}

export interface TabBlockSignatureRowInput {
  agentId: string;
  title: string;
  state: TabChildRow["state"];
  attentionReason?: TabChildRow["attentionReason"];
  depth: number;
  provider?: string | null;
  model?: string | null;
  parentProvider?: string | null;
  parentModel?: string | null;
  isRaceContender?: boolean;
  isTeamMember?: boolean;
  ageLabel: string;
}

export interface TabBlockSignatureInput {
  visibleRows: readonly TabBlockSignatureRowInput[];
  hiddenCount: number;
  isOpen: boolean;
  dismissedCount: number;
  dismissedAgentIds: readonly string[];
  activeAgentId: string | null;
  hasMovedChildren: boolean;
  themeName: string;
  modelIconsMode: string;
  modelBadgesMode: string;
  zh: boolean;
  canArchive: boolean;
}

export const SIDEBAR_TAB_BLOCK_SIG_VERSION = "p2";

/**
 * Stable signature for a parent workspace's tab-child block.
 * Scopes `activeAgentId` to rows inside this block so switching to an unrelated session
 * produces an identical signature and 0 DOM rebuilds on untouched parent blocks.
 * Prefixed with `SIDEBAR_TAB_BLOCK_SIG_VERSION` so legacy `900c50c1` signatures are
 * unambiguously distinguishable as positive legacy fingerprints (T-196 Wave 3).
 */
export function computeTabBlockSignature(input: TabBlockSignatureInput): string {
  const scopedActiveAgentId =
    input.activeAgentId && input.visibleRows.some((r) => r.agentId === input.activeAgentId)
      ? input.activeAgentId
      : null;
  return JSON.stringify([
    SIDEBAR_TAB_BLOCK_SIG_VERSION,
    input.visibleRows.map((r) => [
      r.agentId,
      r.title,
      r.state,
      r.attentionReason ?? "",
      r.depth,
      r.provider ?? "",
      r.model ?? "",
      r.parentProvider ?? "",
      r.parentModel ?? "",
      r.isRaceContender ? 1 : 0,
      r.isTeamMember ? 1 : 0,
      r.ageLabel,
    ]),
    input.hiddenCount,
    input.isOpen,
    input.dismissedCount,
    input.dismissedAgentIds.join(","),
    scopedActiveAgentId,
    input.hasMovedChildren,
    input.themeName,
    input.modelIconsMode,
    input.modelBadgesMode,
    input.zh ? 1 : 0,
    input.canArchive ? 1 : 0,
  ]);
}

/** True iff `sig` matches this version's `"p2"` tab-block signature format. */
export function isCurrentTabBlockSigFormat(sig: string | null): boolean {
  if (!sig) return false;
  try {
    const parsed = JSON.parse(sig) as unknown;
    return Array.isArray(parsed) && parsed[0] === SIDEBAR_TAB_BLOCK_SIG_VERSION;
  } catch {
    return false;
  }
}

export const SIDEBAR_STYLE_MARKER_COMMENT = "/* paseo-powerpack:sidebar-child-sessions:p2 */";
export const SIDEBAR_CONFLICT_STAND_DOWN_THRESHOLD = 2;
export const SIDEBAR_CONFLICT_MAX_TIMESTAMPS = SIDEBAR_CONFLICT_STAND_DOWN_THRESHOLD;
export const SIDEBAR_CONFLICT_WINDOW_MS = 10 * 60_000;
export const SIDEBAR_CONFLICT_RESUME_QUIET_MS = 5_000;

export type SidebarConflictMode = "active" | "stood-down";

export interface SidebarConflictSnapshot {
  mode: SidebarConflictMode;
  since: number | null;
  reason: string | null;
  /** Number of positive legacy-fingerprint sightings in the current conflict window. */
  sightings: number;
  /** Timestamp (ms) of the most recent positive legacy-fingerprint sighting, or `null`. */
  lastSightingAt: number | null;
}

export interface SidebarConflictState {
  mode: SidebarConflictMode;
  since: number | null;
  reason: string | null;
  /**
   * Recent timestamps (ms) of positive legacy fingerprints seen within `SIDEBAR_CONFLICT_WINDOW_MS`,
   * capped at `max(threshold, SIDEBAR_CONFLICT_MAX_TIMESTAMPS)` so stand-down opt-out bursts stay O(1).
   */
  fingerprintTimestamps: number[];
  /** Total positive legacy-fingerprint sightings in the current conflict window (maintained independently of the array cap). */
  sightings: number;
  /** Timestamp (ms) of the most recent positive legacy-fingerprint sighting, or `null`. */
  lastSightingAt: number | null;
  /** First timestamp (ms) while stood down where 0 legacy fingerprints were present. */
  quietSinceMs: number | null;
}

export interface SidebarConflictStepInput {
  state: SidebarConflictState;
  nowMs: number;
  /** True only after this instance has written to the sidebar at least once since active/resumed. */
  hasWrittenSinceActive: boolean;
  /** Positive legacy fingerprint reason (`"legacy-style"` | `"legacy-block-button"` | `"legacy-block-sig"`), or `null`. */
  fingerprintReason: string | null;
  /** From `getLegacyPeerDetected()` (default `false`). */
  legacyPeerDetected: boolean;
  /** From `getStandDownOnConflict()` (default `true`). */
  standDownEnabled: boolean;
  /** Manual resume trigger (`resumeNow()`). */
  forceResume?: boolean;
  threshold?: number;
  windowMs?: number;
  resumeQuietMs?: number;
}

export interface SidebarConflictStepResult {
  state: SidebarConflictState;
  /** Whether the module may write sidebar surfaces on this pass. */
  shouldWrite: boolean;
  /** True only on the transition `active -> stood-down`: remove overlays once and emit `stand-down` event. */
  enteredStandDown: boolean;
  /** True only on the transition `stood-down -> active`: emit `resume` event and render every surface once. */
  resumed: boolean;
  /** True whenever we overwrite back after seeing a positive legacy fingerprint (below threshold or when stand-down is disabled). */
  recordLegacyOverwriteFlap: boolean;
  snapshot: SidebarConflictSnapshot;
}

/** Positive fingerprint #1: shared `<style>` exists and does not begin with this version's marker comment (ignoring leading whitespace). */
export function hasLegacyStyleFingerprint(styleText: string | null): boolean {
  if (styleText === null) return false;
  return !styleText.trimStart().startsWith(SIDEBAR_STYLE_MARKER_COMMENT);
}

export function createSidebarConflictState(): SidebarConflictState {
  return {
    mode: "active",
    since: null,
    reason: null,
    fingerprintTimestamps: [],
    sightings: 0,
    lastSightingAt: null,
    quietSinceMs: null,
  };
}

function toConflictSnapshot(state: SidebarConflictState): SidebarConflictSnapshot {
  return {
    mode: state.mode,
    since: state.since,
    reason: state.reason,
    sightings: state.sightings,
    lastSightingAt: state.lastSightingAt,
  };
}

/**
 * Unified, read-only-resume sidebar conflict state machine (T-196 Wave 3, D1–D3, RB2-L1).
 * - Decides stand-down ONLY from positive legacy fingerprints (never from missing blocks/styles).
 * - Stands down the entire sidebar module together (>= 2 sightings in 10 min, or 1 when `legacyPeerDetected`).
 * - Every below-threshold (or stand-down-disabled) overwrite records `foreign-overwrite|legacy` so visible flashes are never silent.
 * - While stood down: read-only, zero write probes.
 * - Resumes when 0 legacy fingerprints have been present for 5 s, on `forceResume` (`resumeNow()`),
 *   or when `standDownEnabled` is turned off.
 */
export function evaluateSidebarConflictStep(
  input: SidebarConflictStepInput,
): SidebarConflictStepResult {
  const threshold = input.threshold ?? SIDEBAR_CONFLICT_STAND_DOWN_THRESHOLD;
  const maxTimestamps = Math.max(threshold, SIDEBAR_CONFLICT_MAX_TIMESTAMPS);
  const windowMs = input.windowMs ?? SIDEBAR_CONFLICT_WINDOW_MS;
  const resumeQuietMs = input.resumeQuietMs ?? SIDEBAR_CONFLICT_RESUME_QUIET_MS;
  const prev = input.state;

  if (prev.mode === "stood-down") {
    if (input.forceResume || !input.standDownEnabled) {
      const next = createSidebarConflictState();
      return {
        state: next,
        shouldWrite: true,
        enteredStandDown: false,
        resumed: true,
        recordLegacyOverwriteFlap: false,
        snapshot: toConflictSnapshot(next),
      };
    }
    if (input.fingerprintReason !== null) {
      const next: SidebarConflictState =
        prev.quietSinceMs !== null ||
        prev.reason !== input.fingerprintReason ||
        prev.lastSightingAt !== input.nowMs
          ? {
              ...prev,
              reason: input.fingerprintReason,
              lastSightingAt: input.nowMs,
              quietSinceMs: null,
            }
          : prev;
      return {
        state: next,
        shouldWrite: false,
        enteredStandDown: false,
        resumed: false,
        recordLegacyOverwriteFlap: false,
        snapshot: toConflictSnapshot(next),
      };
    }
    if (prev.quietSinceMs === null) {
      const next: SidebarConflictState = { ...prev, quietSinceMs: input.nowMs };
      return {
        state: next,
        shouldWrite: false,
        enteredStandDown: false,
        resumed: false,
        recordLegacyOverwriteFlap: false,
        snapshot: toConflictSnapshot(next),
      };
    }
    if (input.nowMs - prev.quietSinceMs >= resumeQuietMs) {
      const next = createSidebarConflictState();
      return {
        state: next,
        shouldWrite: true,
        enteredStandDown: false,
        resumed: true,
        recordLegacyOverwriteFlap: false,
        snapshot: toConflictSnapshot(next),
      };
    }
    return {
      state: prev,
      shouldWrite: false,
      enteredStandDown: false,
      resumed: false,
      recordLegacyOverwriteFlap: false,
      snapshot: toConflictSnapshot(prev),
    };
  }

  // mode === "active"
  const cutoff = input.nowMs - windowMs;
  const recent = prev.fingerprintTimestamps.filter((ts) => ts >= cutoff);
  const baseSightings =
    recent.length === 0
      ? 0
      : prev.sightings <= prev.fingerprintTimestamps.length
        ? recent.length
        : prev.sightings;

  if (!input.hasWrittenSinceActive || input.fingerprintReason === null) {
    const next =
      recent.length !== prev.fingerprintTimestamps.length || baseSightings !== prev.sightings
        ? { ...prev, fingerprintTimestamps: recent, sightings: baseSightings }
        : prev;
    return {
      state: next,
      shouldWrite: true,
      enteredStandDown: false,
      resumed: false,
      recordLegacyOverwriteFlap: false,
      snapshot: toConflictSnapshot(next),
    };
  }

  const nextTimestamps = [...recent, input.nowMs].slice(-maxTimestamps);
  const nextSightings = baseSightings + 1;

  if (!input.standDownEnabled) {
    const next: SidebarConflictState = {
      ...prev,
      fingerprintTimestamps: nextTimestamps,
      sightings: nextSightings,
      lastSightingAt: input.nowMs,
    };
    return {
      state: next,
      shouldWrite: true,
      enteredStandDown: false,
      resumed: false,
      recordLegacyOverwriteFlap: true,
      snapshot: toConflictSnapshot(next),
    };
  }

  const effectiveThreshold = input.legacyPeerDetected ? 1 : threshold;
  if (nextTimestamps.length >= effectiveThreshold) {
    const next: SidebarConflictState = {
      mode: "stood-down",
      since: input.nowMs,
      reason: input.fingerprintReason,
      fingerprintTimestamps: nextTimestamps,
      sightings: nextSightings,
      lastSightingAt: input.nowMs,
      quietSinceMs: null,
    };
    return {
      state: next,
      shouldWrite: false,
      enteredStandDown: true,
      resumed: false,
      recordLegacyOverwriteFlap: false,
      snapshot: toConflictSnapshot(next),
    };
  }

  const next: SidebarConflictState = {
    ...prev,
    fingerprintTimestamps: nextTimestamps,
    sightings: nextSightings,
    lastSightingAt: input.nowMs,
  };
  return {
    state: next,
    shouldWrite: true,
    enteredStandDown: false,
    resumed: false,
    recordLegacyOverwriteFlap: true,
    snapshot: toConflictSnapshot(next),
  };
}


// ---------------------------------------------------------------------------
// Per-session collapse state, hidden alert classification & topmost parent lookup
// ---------------------------------------------------------------------------

export const MAX_SIDEBAR_COLLAPSE_ENTRIES = 200;

export type SidebarChildDefaultState = "collapsed" | "expanded";
export type HiddenSubsessionAlertKind = "none" | "permission" | "failed";

export interface SidebarCollapseEntry {
  state: SidebarChildDefaultState;
  updatedAt: number;
}

export interface SidebarCollapseStateStore {
  version: 1;
  entries: Record<string, SidebarCollapseEntry>;
}

export function normalizeSidebarChildDefaultState(raw: unknown): SidebarChildDefaultState {
  return raw === "expanded" ? "expanded" : "collapsed";
}

function pruneCollapseEntries(
  entries: Record<string, SidebarCollapseEntry>,
  limit = MAX_SIDEBAR_COLLAPSE_ENTRIES,
): Record<string, SidebarCollapseEntry> {
  const list = Object.entries(entries);
  if (list.length <= limit) return entries;
  list.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  const out: Record<string, SidebarCollapseEntry> = {};
  for (let i = 0; i < limit; i += 1) {
    const [k, v] = list[i]!;
    out[k] = v;
  }
  return out;
}

export function normalizeSidebarCollapseState(raw: unknown): SidebarCollapseStateStore {
  const out: Record<string, SidebarCollapseEntry> = {};
  if (raw && typeof raw === "object") {
    const bag = (raw as { entries?: unknown }).entries;
    if (bag && typeof bag === "object" && !Array.isArray(bag)) {
      for (const [k, v] of Object.entries(bag as Record<string, unknown>)) {
        if (!k || k.length > 160 || !v || typeof v !== "object") continue;
        const rec = v as { state?: unknown; updatedAt?: unknown };
        if (rec.state !== "expanded" && rec.state !== "collapsed") continue;
        const ts = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
        out[k] = { state: rec.state, updatedAt: ts };
      }
    }
  }
  return { version: 1, entries: pruneCollapseEntries(out) };
}

export function setParentCollapseChoice(
  store: SidebarCollapseStateStore,
  parentKey: string,
  state: SidebarChildDefaultState,
  nowMs = Date.now(),
): SidebarCollapseStateStore {
  const key = String(parentKey ?? "").trim();
  if (!key) return store;
  const nextEntries: Record<string, SidebarCollapseEntry> = {
    ...store.entries,
    [key]: { state, updatedAt: nowMs },
  };
  return { version: 1, entries: pruneCollapseEntries(nextEntries) };
}

export function resolveParentExpanded(
  store: SidebarCollapseStateStore,
  parentKey: string,
  defaultState: SidebarChildDefaultState,
): boolean {
  const entry = store.entries[parentKey];
  if (entry?.state === "expanded") return true;
  if (entry?.state === "collapsed") return false;
  return defaultState === "expanded";
}

export function collapseAllParentsInStore(
  store: SidebarCollapseStateStore,
  knownParentKeys: Iterable<string>,
  defaultState: SidebarChildDefaultState,
  nowMs = Date.now(),
): SidebarCollapseStateStore {
  if (defaultState === "collapsed") {
    const kept: Record<string, SidebarCollapseEntry> = {};
    for (const [k, v] of Object.entries(store.entries)) {
      if (v.state === "collapsed") kept[k] = v;
    }
    return { version: 1, entries: pruneCollapseEntries(kept) };
  }
  const nextEntries: Record<string, SidebarCollapseEntry> = { ...store.entries };
  for (const [k, v] of Object.entries(nextEntries)) {
    if (v.state === "expanded") {
      nextEntries[k] = { state: "collapsed", updatedAt: nowMs };
    }
  }
  for (const key of knownParentKeys) {
    if (key) {
      nextEntries[key] = { state: "collapsed", updatedAt: nowMs };
    }
  }
  return { version: 1, entries: pruneCollapseEntries(nextEntries) };
}

export function classifyHiddenSubsessionAlert(
  items: ReadonlyArray<{
    attentionReason?: string | null;
    pendingPermissionCount?: number;
    state?: string;
  }>,
): {
  alertKind: HiddenSubsessionAlertKind;
  permissionCount: number;
  failedCount: number;
} {
  let permissionCount = 0;
  let failedCount = 0;
  for (const item of items) {
    const isPerm =
      item.attentionReason === "permission" || (item.pendingPermissionCount ?? 0) > 0;
    const isFailed = item.attentionReason === "error";
    if (isPerm) permissionCount += 1;
    else if (isFailed) failedCount += 1;
  }
  const alertKind: HiddenSubsessionAlertKind =
    permissionCount > 0 ? "permission" : failedCount > 0 ? "failed" : "none";
  return { alertKind, permissionCount, failedCount };
}

/**
 * Resolves whether `agentId` is a listed sub-session of `workspaceId` and returns the topmost
 * non-archived parent agent in that same workspace. Returns `null` when the main session is
 * archived or unknown (caller must leave Paseo's behaviour untouched).
 */
export function resolveTopmostParentInWorkspace(
  agents: ReadonlyArray<ChildSessionAgent>,
  workspaceId: string,
  agentId: string,
  opts: {
    serverId?: string;
    archivedWorkspaceIds?: Iterable<string>;
    includeColleagues?: boolean;
    includeRaceContenders?: boolean;
  } = {},
): { mainAgentId: string; isListedSubsession: boolean } | null {
  if (!workspaceId || !agentId) return null;
  const archivedWs = new Set(opts.archivedWorkspaceIds ?? []);
  if (archivedWs.has(workspaceId)) return null;

  const plan = planChildSessions(agents, {
    serverId: opts.serverId,
    archivedWorkspaceIds: archivedWs,
    includeColleagues: opts.includeColleagues,
    includeRaceContenders: opts.includeRaceContenders,
  });
  const tabRows = plan.tabChildren.get(workspaceId) ?? [];
  const listedRow = tabRows.find((r) => r.agentId === agentId);
  if (!listedRow) {
    return { mainAgentId: agentId, isListedSubsession: false };
  }

  const byId = new Map<string, ChildSessionAgent>();
  for (const a of agents) {
    if (a.id) byId.set(a.id, a);
  }
  const tabRowByAgentId = new Map<string, TabChildRow>();
  for (const r of tabRows) {
    tabRowByAgentId.set(r.agentId, r);
  }

  // Walk the entire parent chain inside this workspace and keep the topmost non-archived parent.
  let topmostLiveId: string | null = null;
  let curId: string | null = listedRow.parentAgentId;
  const visited = new Set<string>([agentId]);
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const curAgent = byId.get(curId);
    if (!curAgent) break;
    if (curAgent.workspaceId && curAgent.workspaceId !== workspaceId) {
      break;
    }
    if (!curAgent.archivedAt) {
      topmostLiveId = curId;
    }
    const parentRow = tabRowByAgentId.get(curId);
    const nextFromRow =
      parentRow?.parentAgentId && !visited.has(parentRow.parentAgentId)
        ? parentRow.parentAgentId
        : null;
    const initiator = initiatingAgent(curAgent);
    const nextFromAgent =
      initiator?.id && !visited.has(initiator.id) ? initiator.id : null;
    const nextId = nextFromRow ?? nextFromAgent;
    if (!nextId) break;
    const nextAgent = byId.get(nextId);
    if (!nextAgent || nextAgent.workspaceId !== workspaceId) break;
    curId = nextId;
  }

  if (!topmostLiveId || topmostLiveId === agentId) return null;
  return { mainAgentId: topmostLiveId, isListedSubsession: true };
}
