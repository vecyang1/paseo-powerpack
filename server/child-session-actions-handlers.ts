/**
 * `finder.manage_child_sessions` handler: real archive of the sessions a session started.
 * Contract and safety rules: `shared/sidebar-child-sessions-contracts.ts`.
 *
 * Who counts as a child is `initiatingAgent` from `shared/sidebar-child-sessions.ts` (same rule
 * as the sidebar and as `<home>/.gemini/antigravity/scripts/paseo_peer_children.py`). Records come
 * from the daemon's files (`~/.paseo/agents/<bucket>/*.json`, `~/.paseo/projects/workspaces.json`),
 * the same source the CLI and `scripts/sidebar-child-sessions-plan.mts` read; tests inject them.
 */
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  TEAM_ROLE_LABEL,
  initiatingAgent,
  type ChildLinkSource,
  type ChildSessionAgent,
} from "../shared/sidebar-child-sessions";
import type {
  ArchivedChildRecord,
  ChildArchiveMode,
  ChildArchiveModeReason,
  ChildSessionInfo,
  ChildSkipReason,
  ManageChildSessionsInput,
  ManageChildSessionsOutput,
  SkippedChildRecord,
} from "../shared/sidebar-child-sessions-contracts";

export interface ChildAgentRecord extends ChildSessionAgent {
  /** `lastStatus` from the record (`running`, `idle`, `closed`, `error`, `initializing`). */
  status?: string | null;
  /**
   * Daemon-internal session (`internal: true` or label `paseo.internal`). Never listed as a child
   * or parent, but it still occupies its workspace: archiving that workspace would archive it too.
   */
  isInternal?: boolean;
}

export interface ChildWorkspaceRecord {
  id: string;
  archivedAt?: string | null;
  pinnedAt?: string | null;
  kind?: string | null;
  isPaseoOwnedWorktree?: boolean | null;
  worktreeRoot?: string | null;
  worktreePath?: string | null;
  isWorktree?: boolean | null;
  isolation?: string | null;
  createdAt?: string | null;
  /** Set by Paseo on workspaces created from another workspace. */
  parentWorkspaceId?: string | null;
}

type ArchiveApi = Pick<PluginHandlerContext["paseo"], "agents" | "workspaces">;

export interface ChildSessionActionsDeps {
  paseoHome?: string;
  paseo?: ArchiveApi | null;
  loadAgents?: () => Promise<ChildAgentRecord[]> | ChildAgentRecord[];
  loadWorkspaces?: () => Promise<ChildWorkspaceRecord[]> | ChildWorkspaceRecord[];
}

const RUNNING_STATUSES = new Set(["running", "initializing", "working"]);
/** A workspace created this close to its child counts as made for it. */
export const OWNED_WORKSPACE_WINDOW_MS = 120_000;

function clean(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function resolvePaseoHome(override?: string): string {
  return override || process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/** Daemon agent records on disk, archived ones included (bucket `archived` or `archivedAt`). */
export async function loadChildAgentRecordsFromDisk(paseoHome: string): Promise<ChildAgentRecord[]> {
  const out: ChildAgentRecord[] = [];
  const root = path.join(paseoHome, "agents");
  let buckets: string[];
  try {
    buckets = await fsp.readdir(root);
  } catch {
    return out;
  }
  for (const bucket of buckets) {
    const dir = path.join(root, bucket);
    let files: string[];
    try {
      files = (await fsp.readdir(dir)).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const f of files) {
      const rec = (await readJson(path.join(dir, f))) as Record<string, any> | null;
      if (!rec?.id) continue;
      const model =
        clean(rec.runtimeInfo?.model) || clean(rec.config?.model) || clean(rec.model) || null;
      out.push({
        id: String(rec.id),
        workspaceId: clean(rec.workspaceId) || null,
        labels: rec.labels && typeof rec.labels === "object" ? rec.labels : null,
        archivedAt: rec.archivedAt ?? (bucket === "archived" ? rec.updatedAt ?? "archived" : null),
        title: clean(rec.title) || null,
        status: clean(rec.lastStatus) || null,
        requiresAttention: Boolean(rec.requiresAttention),
        attentionReason: clean(rec.attentionReason) || null,
        createdAt: rec.createdAt ?? null,
        lastActivityAt: rec.lastActivityAt ?? null,
        updatedAt: rec.updatedAt ?? null,
        provider: clean(rec.provider) || null,
        model,
        isInternal: rec.internal === true || rec.labels?.["paseo.internal"] === "true",
      });
    }
  }
  return out;
}

export async function loadChildWorkspaceRecordsFromDisk(paseoHome: string): Promise<ChildWorkspaceRecord[]> {
  const raw = (await readJson(path.join(paseoHome, "projects", "workspaces.json"))) as
    | Array<Record<string, any>>
    | { workspaces?: Array<Record<string, any>> }
    | null;
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.workspaces) ? raw!.workspaces! : [];
  return list
    .map((w) => ({
      id: clean(w.workspaceId) || clean(w.id),
      archivedAt: w.archivedAt ?? null,
      pinnedAt: w.pinnedAt ?? null,
      kind: clean(w.kind) || null,
      isPaseoOwnedWorktree: typeof w.isPaseoOwnedWorktree === "boolean" ? w.isPaseoOwnedWorktree : null,
      worktreeRoot: clean(w.worktreeRoot) || null,
      createdAt: clean(w.createdAt) || null,
      parentWorkspaceId: clean(w.parentWorkspaceId) || null,
    }))
    .filter((w) => w.id);
}

export function isWorktreeWorkspace(ws: ChildWorkspaceRecord | undefined | null): boolean {
  if (!ws) return false;
  return Boolean(
    ws.isWorktree === true ||
      ws.isPaseoOwnedWorktree === true ||
      clean(ws.kind) === "worktree" ||
      clean(ws.isolation) === "worktree" ||
      clean(ws.worktreePath),
  );
}

function childState(a: ChildAgentRecord): ChildSessionInfo["state"] {
  if (a.archivedAt) return "archived";
  const reason = clean(a.attentionReason).toLowerCase();
  if ((a.pendingPermissionCount ?? 0) > 0 || (a.requiresAttention && reason === "permission")) {
    return "needs_input";
  }
  if (a.running || RUNNING_STATUSES.has(clean(a.status).toLowerCase())) return "running";
  if (clean(a.status).toLowerCase() === "error" || (a.requiresAttention && reason === "error")) return "error";
  return "finished";
}

interface PlannedChild {
  agent: ChildAgentRecord;
  via: ChildLinkSource;
  /** Workspace of this child's own parent (the red line compares against it too). */
  parentWorkspaceId: string | null;
}

interface Plan {
  parentIds: Set<string>;
  parentWorkspaceId: string | null;
  children: PlannedChild[];
  preSkipped: SkippedChildRecord[];
  /** The caller named the children (`archive_one` or `targetAgentIds`). */
  explicitTargets: boolean;
}

function skipOf(a: ChildAgentRecord, reason: ChildSkipReason): SkippedChildRecord {
  return { agentId: a.id, workspaceId: a.workspaceId ?? null, title: clean(a.title) || a.id.slice(0, 8), reason };
}

function notFoundSkip(id: string): SkippedChildRecord {
  return { agentId: id, workspaceId: null, title: id.slice(0, 8), reason: "not_found" };
}

/** Exact id, else a unique prefix (same rule as `paseo_peer_children.py` `_resolve`). */
function resolveTargetId(agents: readonly ChildAgentRecord[], needle: string): ChildAgentRecord | string {
  const exact = agents.find((a) => a.id === needle);
  if (exact) return exact;
  const matches = agents.filter((a) => a.id.startsWith(needle));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) return `target agent not found: ${needle}`;
  return `target "${needle}" is ambiguous: it prefixes ${matches.length} sessions; give more of the id`;
}

function resolvePlan(input: ManageChildSessionsInput, agents: ChildAgentRecord[]): Plan | string {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const live = agents.filter((a) => !a.archivedAt);
  const parentIds = new Set<string>();
  let parentWorkspaceId = clean(input.parentWorkspaceId) || null;
  const preSkipped: SkippedChildRecord[] = [];
  const batch = input.action !== "archive_one";

  const explicitParent = clean(input.parentAgentId);
  if (explicitParent) {
    parentIds.add(explicitParent);
    parentWorkspaceId = parentWorkspaceId ?? (byId.get(explicitParent)?.workspaceId || null);
  } else if (parentWorkspaceId) {
    // Roots of the workspace only: a tab child living in the same workspace names a parent
    // there, and must stay a child, not become a parent.
    for (const a of live) {
      if (a.workspaceId !== parentWorkspaceId) continue;
      const init = initiatingAgent(a);
      const initWs = init ? byId.get(init.id)?.workspaceId : null;
      if (!init || initWs !== parentWorkspaceId) parentIds.add(a.id);
    }
  } else if (batch && input.allParents === true) {
    // Global sweep: every live session that started one. Children of an archived or vanished
    // parent are orphans and stay out of a parent-scoped sweep.
    for (const a of agents) {
      const init = initiatingAgent(a);
      const parent = init ? byId.get(init.id) : undefined;
      if (parent && !parent.archivedAt) parentIds.add(parent.id);
    }
  }

  let targets: ChildAgentRecord[] | null = null;
  if (input.action === "archive_one") {
    const tid = clean(input.targetAgentId);
    const tws = clean(input.targetWorkspaceId);
    if (tid) {
      const hit = resolveTargetId(agents, tid);
      if (typeof hit === "string") return hit;
      targets = [hit];
    } else if (tws) {
      targets = agents.filter((a) => a.workspaceId === tws && !a.archivedAt);
      if (targets.length === 0) return `no live session in target workspace ${tws}`;
    } else {
      return "archive_one needs targetAgentId or targetWorkspaceId";
    }
    if (parentIds.size === 0) {
      // No parent named: the target's own initiator is the parent.
      for (const t of targets) {
        const init = initiatingAgent(t);
        if (init) parentIds.add(init.id);
      }
      const firstParent = [...parentIds][0];
      parentWorkspaceId = parentWorkspaceId ?? (firstParent ? byId.get(firstParent)?.workspaceId || null : null);
    }
  } else if (input.targetAgentIds && input.targetAgentIds.length > 0) {
    // Exact ids only: a batch must never widen to whatever a short prefix happens to match.
    targets = [];
    for (const raw of new Set(input.targetAgentIds.map(clean).filter(Boolean))) {
      const hit = byId.get(raw);
      if (hit) targets.push(hit);
      else preSkipped.push(notFoundSkip(raw));
    }
  }
  if (parentIds.size === 0) {
    if (input.action === "archive_one") {
      return "target was not started by a session (no parent label, colleague-of or race parent)";
    }
    return input.allParents === true
      ? "no live session has child sessions"
      : "parentAgentId, parentWorkspaceId or allParents: true is required";
  }

  const pool = targets ?? agents;
  const children: PlannedChild[] = [];
  for (const a of pool) {
    if (parentIds.has(a.id)) {
      if (targets) preSkipped.push(skipOf(a, "is_parent"));
      continue;
    }
    const init = initiatingAgent(a);
    if (!init || !parentIds.has(init.id)) {
      if (targets) preSkipped.push(skipOf(a, "not_a_child"));
      continue;
    }
    children.push({ agent: a, via: init.via, parentWorkspaceId: byId.get(init.id)?.workspaceId || parentWorkspaceId });
  }
  return {
    parentIds,
    parentWorkspaceId: input.allParents === true && !explicitParent && !clean(input.parentWorkspaceId) ? null : parentWorkspaceId,
    children,
    preSkipped,
    explicitTargets: targets !== null,
  };
}

function parseMs(v: string | null | undefined): number | null {
  const t = clean(v);
  if (!t) return null;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Positive proof that `ws` was created for this child, so archiving it removes nothing else the
 * user had (terminals, an existing checkout). Without proof the caller archives the agent only.
 */
export function workspaceOwnedByChild(
  ws: ChildWorkspaceRecord,
  child: ChildAgentRecord,
  via: ChildLinkSource,
  parentWorkspaceId: string | null,
): boolean {
  if (ws.parentWorkspaceId && parentWorkspaceId && ws.parentWorkspaceId === parentWorkspaceId) return true;
  if (via === "race-parent") return true;
  const wsMs = parseMs(ws.createdAt);
  const childMs = parseMs(typeof child.createdAt === "string" ? child.createdAt : null);
  if (wsMs == null || childMs == null) return false;
  return wsMs >= childMs - OWNED_WORKSPACE_WINDOW_MS && Math.abs(wsMs - childMs) <= OWNED_WORKSPACE_WINDOW_MS;
}

type ArchiveDecision = { mode: ChildArchiveMode; modeReason: ChildArchiveModeReason } | { skip: ChildSkipReason };

/** Archive decision for one child, or the reason it is left alone. Pure; exported for tests. */
export function decideChildArchive(
  child: ChildAgentRecord,
  via: ChildLinkSource,
  ctx: {
    batch: boolean;
    parentWorkspaceId: string | null;
    /** Workspace of this child's own parent, when it differs from the scope's. */
    ownParentWorkspaceId?: string | null;
    workspaces: ReadonlyMap<string, ChildWorkspaceRecord>;
    /** Every unarchived session, internal ones included (they occupy workspaces). */
    liveAgents: readonly ChildAgentRecord[];
    includeTeamMembers: boolean;
    includeColleagues: boolean;
    includeRaceContenders: boolean;
    includePinned: boolean;
    includeWorktrees: boolean;
    includeUnreadFinished?: boolean;
  },
): ArchiveDecision {
  const state = childState(child);
  if (state === "archived") return { skip: "already_archived" };
  if (state === "running") return { skip: "running" };
  if (state === "needs_input") return { skip: "needs_input" };
  if (ctx.batch && state === "error" && child.requiresAttention) return { skip: "error_unread" };
  const includeUnreadFinished = ctx.includeUnreadFinished ?? !ctx.batch;
  if (
    !includeUnreadFinished &&
    child.requiresAttention &&
    clean(child.attentionReason).toLowerCase() === "finished"
  ) {
    return { skip: "finished_unread" };
  }
  if (!ctx.includeColleagues && via === "colleague-of") return { skip: "colleague_excluded" };
  if (!ctx.includeRaceContenders && via === "race-parent") return { skip: "race_contender_excluded" };
  if (ctx.batch && !ctx.includeTeamMembers && clean(child.labels?.[TEAM_ROLE_LABEL])) {
    return { skip: "team_member_protected" };
  }
  const ws = child.workspaceId;
  // Red line: a child in its parent's workspace (or with no workspace) is archived as an agent,
  // never through the workspace, which would take the parent with it.
  if (!ws) return { mode: "agent", modeReason: "no_workspace" };
  if ((ctx.parentWorkspaceId && ws === ctx.parentWorkspaceId) || (ctx.ownParentWorkspaceId && ws === ctx.ownParentWorkspaceId)) {
    return { mode: "agent", modeReason: "same_workspace_as_parent" };
  }
  const wsRec = ctx.workspaces.get(ws);
  // No record (or `workspaces.json` unreadable): pinned / worktree state is unknown, so the
  // workspace is never archived.
  if (!wsRec) return { mode: "agent", modeReason: "workspace_unknown" };
  if (wsRec.pinnedAt && !ctx.includePinned) return { skip: "pinned_protected" };
  const worktree = isWorktreeWorkspace(wsRec);
  if (worktree && !ctx.includeWorktrees) {
    // Batch leaves worktrees alone; an explicit single archive closes the session but keeps the
    // worktree workspace (and its files) in place.
    return ctx.batch ? { skip: "worktree_protected" } : { mode: "agent", modeReason: "worktree_kept" };
  }
  // Internal sessions count: the daemon archives every agent in a workspace it archives.
  const others = ctx.liveAgents.filter((a) => a.workspaceId === ws && a.id !== child.id && !a.archivedAt);
  if (others.length > 0) return { mode: "agent", modeReason: "workspace_shared" };
  if (!workspaceOwnedByChild(wsRec, child, via, ctx.ownParentWorkspaceId ?? ctx.parentWorkspaceId)) {
    return { mode: "agent", modeReason: "workspace_not_owned" };
  }
  return { mode: "workspace", modeReason: "owned_workspace" };
}

async function archiveOne(
  paseo: ArchiveApi,
  child: ChildAgentRecord,
  mode: ChildArchiveMode,
): Promise<string | null> {
  if (mode === "workspace") {
    const res = await paseo.workspaces.ref(child.workspaceId!).archive();
    if (res?.error) throw new Error(res.error);
    return res?.archivedAt ?? null;
  }
  const res = await paseo.agents.ref(child.id).archive();
  return res?.archivedAt ?? null;
}

export async function handleManageChildSessions(
  input: ManageChildSessionsInput,
  deps: ChildSessionActionsDeps = {},
): Promise<ManageChildSessionsOutput> {
  const home = resolvePaseoHome(deps.paseoHome);
  const loadAgents = deps.loadAgents ?? (() => loadChildAgentRecordsFromDisk(home));
  const loadWorkspaces = deps.loadWorkspaces ?? (() => loadChildWorkspaceRecordsFromDisk(home));
  const dryRun = input.action === "inspect_children" || input.dryRun === true;
  const base = (over: Partial<ManageChildSessionsOutput>): ManageChildSessionsOutput => ({
    ok: true,
    action: input.action,
    dryRun,
    parentAgentIds: [],
    parentWorkspaceId: null,
    archived: [],
    skipped: [],
    errors: [],
    children: [],
    summary: "",
    ...over,
  });

  // An unreadable workspace list degrades every decision to agent-only (`workspace_unknown`).
  const safeLoadWorkspaces = async (): Promise<ChildWorkspaceRecord[]> => {
    try {
      return await loadWorkspaces();
    } catch {
      return [];
    }
  };
  const [allAgents, workspaceList] = await Promise.all([loadAgents(), safeLoadWorkspaces()]);
  // Internal sessions are never children or parents, but they still occupy their workspace.
  const agents = allAgents.filter((a) => !a.isInternal);
  const plan = resolvePlan(input, agents);
  if (typeof plan === "string") {
    return base({ ok: false, errors: [{ message: plan }], summary: plan });
  }
  const workspaces = new Map(workspaceList.map((w) => [w.id, w]));
  const liveAgents = allAgents.filter((a) => !a.archivedAt);
  const batch = input.action !== "archive_one";
  const ctx = {
    batch,
    parentWorkspaceId: plan.parentWorkspaceId,
    workspaces,
    liveAgents,
    includeTeamMembers: input.includeTeamMembers ?? !batch,
    includeColleagues: input.includeColleagues ?? true,
    includeRaceContenders: input.includeRaceContenders ?? true,
    includePinned: input.includePinned ?? false,
    includeWorktrees: input.includeWorktrees ?? false,
    includeUnreadFinished: input.includeUnreadFinished ?? !batch,
  };

  const children: ChildSessionInfo[] = plan.children.map(({ agent, via, parentWorkspaceId: ownParentWs }) => ({
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? null,
    title: clean(agent.title) || agent.id.slice(0, 8),
    via,
    state: childState(agent),
    // Against this child's own parent: with `allParents` there is no single scope workspace.
    sameWorkspaceAsParent: Boolean(
      agent.workspaceId && (agent.workspaceId === ownParentWs || agent.workspaceId === plan.parentWorkspaceId),
    ),
    isTeamMember: Boolean(clean(agent.labels?.[TEAM_ROLE_LABEL])),
    isRaceContender: via === "race-parent",
    provider: clean(agent.provider) || null,
    model: clean(agent.model) || null,
  }));

  const skipped: SkippedChildRecord[] = [...plan.preSkipped];
  const toArchive: Array<{
    agent: ChildAgentRecord;
    via: ChildLinkSource;
    mode: ChildArchiveMode;
    modeReason: ChildArchiveModeReason;
  }> = [];
  for (const { agent, via, parentWorkspaceId: ownParentWorkspaceId } of plan.children) {
    // Archived children are reported only when the caller named them; a sweep lists live ones.
    if (!plan.explicitTargets && agent.archivedAt) continue;
    const d = decideChildArchive(agent, via, { ...ctx, ownParentWorkspaceId });
    if ("skip" in d) {
      skipped.push(skipOf(agent, d.skip));
      continue;
    }
    toArchive.push({ agent, via, mode: d.mode, modeReason: d.modeReason });
  }

  const archived: ArchivedChildRecord[] = [];
  const errors: ManageChildSessionsOutput["errors"] = [];
  const record = (t: (typeof toArchive)[number], archivedAt: string | null) =>
    archived.push({
      agentId: t.agent.id,
      workspaceId: t.agent.workspaceId ?? null,
      title: clean(t.agent.title) || t.agent.id.slice(0, 8),
      mode: t.mode,
      modeReason: t.modeReason,
      via: t.via,
      provider: clean(t.agent.provider) || null,
      model: clean(t.agent.model) || null,
      archivedAt,
      verified: false,
    });

  if (dryRun) {
    for (const t of toArchive) record(t, null);
  } else if (toArchive.length > 0) {
    const paseo = deps.paseo;
    if (!paseo?.agents?.ref || !paseo?.workspaces?.ref) {
      errors.push({ message: "Paseo server SDK agents/workspaces archive is unavailable in this runtime" });
    } else {
      for (const t of toArchive) {
        try {
          const at = await archiveOne(paseo, t.agent, t.mode);
          record(t, at);
        } catch (err) {
          errors.push({
            agentId: t.agent.id,
            ...(t.agent.workspaceId ? { workspaceId: t.agent.workspaceId } : {}),
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // Receipt: the archive call's reply is the writer's word; read the records back.
      if (archived.length > 0) {
        const [after, wsAfter] = await Promise.all([loadAgents(), safeLoadWorkspaces()]);
        const agentArchived = new Set(after.filter((a) => a.archivedAt).map((a) => a.id));
        const wsArchived = new Set(wsAfter.filter((w) => w.archivedAt).map((w) => w.id));
        for (const rec of archived) {
          rec.verified =
            agentArchived.has(rec.agentId) ||
            (rec.mode === "workspace" && Boolean(rec.workspaceId && wsArchived.has(rec.workspaceId)));
        }
      }
    }
  }

  const unverified = archived.filter((a) => !dryRun && !a.verified).length;
  const verb = dryRun ? "would archive" : "archived";
  const summary =
    `${children.length} child session(s); ${verb} ${archived.length}` +
    ` (${archived.filter((a) => a.mode === "workspace").length} workspace, ${archived.filter((a) => a.mode === "agent").length} agent-only)` +
    `; skipped ${skipped.length}` +
    (errors.length ? `; ${errors.length} error(s)` : "") +
    (unverified ? `; ${unverified} not yet seen archived on read-back` : "");

  return base({
    ok: errors.length === 0,
    parentAgentIds: [...plan.parentIds],
    parentWorkspaceId: plan.parentWorkspaceId,
    archived,
    skipped,
    errors,
    children,
    summary,
  });
}
