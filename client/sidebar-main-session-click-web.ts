/// <reference lib="dom" />
/**
 * Main-row click redirect for workspaces whose last focused tab is a listed sub-session.
 *
 * In Paseo 0.21.5 a plain press on a sidebar workspace row calls `navigateToWorkspace`
 * without an explicit tab target, which reveals whatever tab was last focused in that
 * workspace (`useWorkspaceLayoutStore`). When a user previously opened a sub-session tab
 * and then clicks the main workspace row, Paseo shows that sub-session again.
 *
 * This module runs capture-phase listeners before Paseo's own handlers (`onPressIn` on
 * mouse primary down in docked desktop mode, `onPress` on click/touch/keyboard) and sets
 * the workspace's focused tab to the topmost non-archived parent agent in that workspace.
 * Paseo's own navigation then executes once directly to the main session with zero flash,
 * no cancelled click, and no second navigation.
 *
 * Independent of `sidebar-child-sessions-web.ts` so it continues working even if the
 * sidebar row module stands down for an older remote copy.
 */
import {
  SIDEBAR_DRAG_START_PX,
  resolveTopmostParentInWorkspace,
  type ChildSessionAgent,
} from "../shared/sidebar-child-sessions";
import { resolveExplicitWebWindow } from "./metro-registry";
import {
  LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
  SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
} from "./model-brand-icon-web";
import { getMetroModuleList } from "./session-lineage-web";

const ROW_PREFIX = "sidebar-workspace-row-";
const COLLAPSE_TOGGLE_TESTID = "paseo-finder-sidebar-child-v2-toggle";
const EVENT_HANDLED_SYM = Symbol.for("paseo.powerpack.main-session-click-handled.v1");
const ATTENTION_EVENT_HANDLED_SYM = Symbol.for(
  "paseo.powerpack.row-click-clear-attention.v1",
);
const WINDOW_GUARD_SYM = Symbol.for("paseo.powerpack.main-session-click-guard.v1");
const ATTENTION_CLEAR_COOLDOWN_MS = 750;

export interface WorkspaceTabLike {
  tabId: string;
  target?: {
    kind?: string;
    agentId?: string;
    [key: string]: unknown;
  } | null;
}

export interface WorkspacePaneLike {
  id?: string;
  tabs?: WorkspaceTabLike[];
  focusedTabId?: string | null;
}

export interface WorkspaceLayoutNodeLike {
  kind?: string;
  pane?: WorkspacePaneLike;
  group?: {
    children?: WorkspaceLayoutNodeLike[];
  };
  children?: WorkspaceLayoutNodeLike[];
  id?: string;
  tabs?: WorkspaceTabLike[];
  focusedTabId?: string | null;
}

export interface WorkspaceLayoutStateLike {
  layoutByWorkspace?: Record<
    string,
    {
      root?: WorkspaceLayoutNodeLike;
      focusedPaneId?: string | null;
    }
  >;
  focusRestorationByWorkspace?: Record<
    string,
    {
      restorePaneId?: string | null;
    }
  >;
  getWorkspaceTabs?: (workspaceKey: string) => WorkspaceTabLike[];
  focusTab?: (workspaceKey: string, tabId: string) => unknown;
  openTab?: (input: {
    workspaceKey: string;
    target: { kind: "agent"; agentId: string };
    intent?: "reveal" | "open";
  }) => unknown;
}

export interface WorkspaceLayoutStoreLike {
  getState(): WorkspaceLayoutStateLike;
}

export interface SidebarSelectionStoreLike {
  getState(): { active?: boolean };
}

export interface SessionStoreLike {
  getState(): { sessions?: Record<string, Record<string, unknown>> };
}

export interface MainSessionClickRecord {
  at: string;
  workspaceKey: string;
  workspaceId: string;
  wouldHaveShownAgentId: string;
  wouldHaveShownTitle: string;
  shownAgentId: string;
  shownTitle: string;
  action: "focus-tab" | "open-tab" | "untouched";
  reason: string;
}

export interface HostRuntimeClientLike {
  clearWorkspaceAttention?: (workspaceId: string) => Promise<unknown>;
}

export interface HostRuntimeStoreLike {
  getClient?: (serverId: string) => HostRuntimeClientLike | null | undefined;
}

export interface WorkspaceAttentionClearRecord {
  at: string;
  workspaceKey: string;
  workspaceId: string;
  statusBucket: string | null;
  clearableAgentCount: number;
  ok: boolean;
  error?: string;
}

export interface WorkspaceAttentionClearResolution {
  shouldClear: boolean;
  reason: string;
  statusBucket: string | null;
  clearableAgentIds: string[];
}

export interface SidebarMainSessionClickStatus {
  installed: boolean;
  enabled: boolean;
  attentionClearEnabled: boolean;
  layoutStoreFound: boolean;
  sessionStoreFound: boolean;
  hostRuntimeFound: boolean;
  correctedCount: number;
  clearedWorkspaceCount: number;
  lastClick: MainSessionClickRecord | null;
  lastClearedWorkspace: WorkspaceAttentionClearRecord | null;
  lastClearError: string | null;
}

export interface SidebarMainSessionClickOptions {
  win?: Window | null;
  layoutStoreOverride?: WorkspaceLayoutStoreLike | null;
  sessionStoreOverride?: SessionStoreLike | null;
  selectionStoreOverride?: SidebarSelectionStoreLike | null;
  hostRuntimeStoreOverride?: HostRuntimeStoreLike | null;
  isEnabled?: () => boolean;
  isAttentionClearEnabled?: () => boolean;
}

interface MainSessionClickPrefs {
  enabled: boolean;
  attentionClearEnabled: boolean;
  colleagues: boolean;
  includeRaceContenders: boolean;
}

interface SharedWindowClickGuard {
  correctedCount: number;
  lastClick: MainSessionClickRecord | null;
  layoutStoreFound: boolean;
  sessionStoreFound: boolean;
  hostRuntimeFound?: boolean;
  clearedWorkspaceCount?: number;
  lastClearedWorkspace?: WorkspaceAttentionClearRecord | null;
  lastClearError?: string | null;
  inFlightClearKeys?: Set<string>;
  lastClearedAtByKey?: Map<string, number>;
  activePress: {
    workspaceKey: string;
    x: number;
    y: number;
    pointerType: string;
    accepted: boolean;
    corrected: boolean;
    dragged: boolean;
    ts: number;
  } | null;
}

let activeInstalledCount = 0;
const cachedLayoutStoreByWindow = new WeakMap<Window, WorkspaceLayoutStoreLike>();
const cachedSessionStoreByWindow = new WeakMap<Window, SessionStoreLike>();
const cachedSelectionStoreByWindow = new WeakMap<Window, SidebarSelectionStoreLike>();
const cachedHostRuntimeGetterByWindow = new WeakMap<Window, () => HostRuntimeStoreLike | null>();
let lastStatusSnapshot: SidebarMainSessionClickStatus = {
  installed: false,
  enabled: true,
  attentionClearEnabled: true,
  layoutStoreFound: false,
  sessionStoreFound: false,
  hostRuntimeFound: false,
  correctedCount: 0,
  clearedWorkspaceCount: 0,
  lastClick: null,
  lastClearedWorkspace: null,
  lastClearError: null,
};

function getWindowGuard(win: Window): SharedWindowClickGuard {
  const bag = win as unknown as Record<symbol, SharedWindowClickGuard | undefined>;
  let guard = bag[WINDOW_GUARD_SYM];
  if (!guard) {
    guard = {
      correctedCount: 0,
      lastClick: null,
      layoutStoreFound: false,
      sessionStoreFound: false,
      hostRuntimeFound: false,
      clearedWorkspaceCount: 0,
      lastClearedWorkspace: null,
      lastClearError: null,
      inFlightClearKeys: new Set<string>(),
      lastClearedAtByKey: new Map<string, number>(),
      activePress: null,
    };
    bag[WINDOW_GUARD_SYM] = guard;
  } else {
    // Coexistence safety when an older copy initialized the guard before attention-clear fields existed.
    if (guard.hostRuntimeFound === undefined) guard.hostRuntimeFound = false;
    if (guard.clearedWorkspaceCount === undefined) guard.clearedWorkspaceCount = 0;
    if (guard.lastClearedWorkspace === undefined) guard.lastClearedWorkspace = null;
    if (guard.lastClearError === undefined) guard.lastClearError = null;
    if (!guard.inFlightClearKeys) guard.inFlightClearKeys = new Set<string>();
    if (!guard.lastClearedAtByKey) guard.lastClearedAtByKey = new Map<string, number>();
  }
  return guard;
}

export function readMainSessionClickPrefs(win?: Window | null): MainSessionClickPrefs {
  try {
    const w = resolveExplicitWebWindow<Window>(win);
    const st = w?.localStorage;
    if (!st) {
      return {
        enabled: true,
        attentionClearEnabled: true,
        colleagues: true,
        includeRaceContenders: true,
      };
    }
    const raw =
      st.getItem(SIDEBAR_CHILD_SESSIONS_PREFS_KEY) ??
      st.getItem(LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    if (!raw) {
      return {
        enabled: true,
        attentionClearEnabled: true,
        colleagues: true,
        includeRaceContenders: true,
      };
    }
    const parsed = JSON.parse(raw) as {
      mainRowOpensMainSession?: unknown;
      clickRowClearsWorkspaceAttention?: unknown;
      colleagues?: unknown;
      includeRaceContenders?: unknown;
    };
    return {
      enabled: parsed?.mainRowOpensMainSession !== false,
      attentionClearEnabled: parsed?.clickRowClearsWorkspaceAttention !== false,
      colleagues: parsed?.colleagues !== false,
      includeRaceContenders: parsed?.includeRaceContenders !== false,
    };
  } catch {
    return {
      enabled: true,
      attentionClearEnabled: true,
      colleagues: true,
      includeRaceContenders: true,
    };
  }
}

function findWorkspaceLayoutStore(win: Window): WorkspaceLayoutStoreLike | null {
  const cached = cachedLayoutStoreByWindow.get(win);
  if (cached) return cached;
  for (const mod of getMetroModuleList(win)) {
    const store = mod?.isInitialized ? mod.publicModule?.exports?.useWorkspaceLayoutStore : null;
    if (store && typeof store.getState === "function") {
      cachedLayoutStoreByWindow.set(win, store as WorkspaceLayoutStoreLike);
      return store as WorkspaceLayoutStoreLike;
    }
  }
  return null;
}

function findSessionStoreLocal(win: Window): SessionStoreLike | null {
  const cached = cachedSessionStoreByWindow.get(win);
  if (cached) return cached;
  for (const mod of getMetroModuleList(win)) {
    const store = mod?.isInitialized ? mod.publicModule?.exports?.useSessionStore : null;
    if (store && typeof store.getState === "function") {
      cachedSessionStoreByWindow.set(win, store as SessionStoreLike);
      return store as SessionStoreLike;
    }
  }
  return null;
}

function findSidebarSelectionStore(win: Window): SidebarSelectionStoreLike | null {
  const cached = cachedSelectionStoreByWindow.get(win);
  if (cached) return cached;
  for (const mod of getMetroModuleList(win)) {
    const store = mod?.isInitialized ? mod.publicModule?.exports?.useSidebarSelectionStore : null;
    if (store && typeof store.getState === "function") {
      cachedSelectionStoreByWindow.set(win, store as SidebarSelectionStoreLike);
      return store as SidebarSelectionStoreLike;
    }
  }
  return null;
}

function findHostRuntimeStore(win: Window): HostRuntimeStoreLike | null {
  const cachedGetter = cachedHostRuntimeGetterByWindow.get(win);
  if (cachedGetter) {
    try {
      return cachedGetter();
    } catch {
      return null;
    }
  }
  for (const mod of getMetroModuleList(win)) {
    const getter = mod?.isInitialized ? mod.publicModule?.exports?.getHostRuntimeStore : null;
    if (typeof getter === "function") {
      const safeGetter = () => {
        const res = (getter as () => unknown)();
        return res && typeof (res as HostRuntimeStoreLike).getClient === "function"
          ? (res as HostRuntimeStoreLike)
          : null;
      };
      cachedHostRuntimeGetterByWindow.set(win, safeGetter);
      try {
        return safeGetter();
      } catch {
        return null;
      }
    }
  }
  return null;
}

function findWorkspaceRecord(
  workspaces: unknown,
  workspaceId: string,
): Record<string, any> | null {
  if (!workspaces) return null;
  if (workspaces instanceof Map) {
    const direct = workspaces.get(workspaceId);
    if (direct && typeof direct === "object") return direct as Record<string, any>;
  }
  for (const ws of mapValues<Record<string, any>>(workspaces)) {
    if (String(ws?.id ?? ws?.workspaceId ?? "") === workspaceId) return ws;
  }
  return null;
}

function readWorkspaceActivityStatus(activityMap: unknown, workspaceId: string): string | null {
  if (!activityMap) return null;
  let rec: unknown = null;
  if (activityMap instanceof Map) {
    rec = activityMap.get(workspaceId) ?? null;
  } else if (typeof activityMap === "object") {
    rec = (activityMap as Record<string, unknown>)[workspaceId] ?? null;
  }
  if (!rec || typeof rec !== "object") return null;
  const st = (rec as { status?: unknown }).status;
  return typeof st === "string" && st ? st : null;
}

/**
 * Pure decision function: determines whether opening `workspaceKey` should issue
 * `workspace.clear_attention.request`.
 *
 * Why needed: Paseo's `AgentConversationPanel` only calls `clear_agent_attention` for the single
 * open tab, so sibling root agents or cross-workspace subagents promoted to workspace root by
 * `resolveWorkspaceRootAgent` stay `requiresAttention: true` forever, pinning the workspace row
 * in "Ready to review" / "Failed" even after the user clicks it. Calling Paseo's own
 * `clearWorkspaceAttention` matches the kebab "Mark as read" action while never clearing
 * `needs_input` / active permission prompts or `running` / `waiting` workspaces.
 */
export function resolveWorkspaceAttentionClearAction(input: {
  workspaceKey: string;
  session: Record<string, any> | null | undefined;
}): WorkspaceAttentionClearResolution {
  const parsed = parseRowKey(input.workspaceKey);
  if (!parsed || !input.session || typeof input.session !== "object") {
    return {
      shouldClear: false,
      reason: "missing-session-or-key",
      statusBucket: null,
      clearableAgentIds: [],
    };
  }
  const workspace = findWorkspaceRecord(input.session.workspaces, parsed.workspaceId);
  if (!workspace) {
    return {
      shouldClear: false,
      reason: "workspace-not-found",
      statusBucket: null,
      clearableAgentIds: [],
    };
  }
  if (readArchivedAt(workspace)) {
    return {
      shouldClear: false,
      reason: "workspace-archived",
      statusBucket: null,
      clearableAgentIds: [],
    };
  }

  const rawWsStatus = typeof workspace.status === "string" ? workspace.status : null;
  const activityStatus = readWorkspaceActivityStatus(
    input.session.workspaceAgentActivity,
    parsed.workspaceId,
  );
  // Mirror Paseo's `deriveEffectiveWorkspaceStatus` (module 2245).
  const effectiveStatus =
    rawWsStatus && rawWsStatus !== "done"
      ? rawWsStatus
      : activityStatus && activityStatus !== "done"
        ? activityStatus
        : rawWsStatus;

  if (effectiveStatus !== "attention" && effectiveStatus !== "failed") {
    return {
      shouldClear: false,
      reason: `status:${effectiveStatus ?? "unknown"}`,
      statusBucket: effectiveStatus,
      clearableAgentIds: [],
    };
  }

  const clearableAgentIds: string[] = [];
  for (const agent of mapValues<Record<string, any>>(input.session.agents)) {
    if (String(agent?.workspaceId ?? "") !== parsed.workspaceId) continue;
    if (readArchivedAt(agent)) continue;
    const permCount = Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0;
    const reason = typeof agent.attentionReason === "string" ? agent.attentionReason : null;
    if (permCount > 0 || reason === "permission") {
      return {
        shouldClear: false,
        reason: "has-pending-permission",
        statusBucket: effectiveStatus,
        clearableAgentIds: [],
      };
    }
    if (agent.requiresAttention === true && agent.id) {
      clearableAgentIds.push(String(agent.id));
    }
  }

  return {
    shouldClear: true,
    reason: clearableAgentIds.length > 0 ? "clearable-agents" : `stale-${effectiveStatus}`,
    statusBucket: effectiveStatus,
    clearableAgentIds,
  };
}

function parseRowKey(key: string): { serverId: string; workspaceId: string } | null {
  const idx = key.indexOf(":");
  if (idx <= 0 || idx === key.length - 1) return null;
  return { serverId: key.slice(0, idx), workspaceId: key.slice(idx + 1) };
}

function mapValues<T>(value: unknown): T[] {
  if (value instanceof Map) return Array.from(value.values()) as T[];
  if (value && typeof value === "object") return Object.values(value) as T[];
  return [];
}

function readArchivedAt(record: Record<string, any> | null | undefined): string | Date | null {
  if (!record || typeof record !== "object") return null;
  const val = record.archivedAt;
  if (val == null || val === false || val === "") return null;
  return val as string | Date;
}

function readServerAgentsAndArchived(
  store: SessionStoreLike | null,
  serverId: string,
): {
  agents: ChildSessionAgent[];
  archivedWorkspaceIds: string[];
  liveAgentIds: Set<string>;
} | null {
  if (!store) return null;
  const sessions = store.getState()?.sessions;
  if (!sessions || typeof sessions !== "object") return null;
  const session = sessions[serverId];
  if (!session || typeof session !== "object") return null;

  // Fail closed if Paseo explicitly reports the agent directory has not hydrated yet.
  if (session.hasHydratedAgents === false) return null;

  // In Paseo 0.21.5, fetchAgent responses for archived agents are stored in `session.agentDetails`
  // without updating `session.agents` (which may retain a cached unarchived record). Also check
  // `agentOverlayBases` and `agentOverlays` so any archived timestamp across all session maps wins.
  const archivedFromAuxMaps = new Map<string, string | Date>();
  for (const auxMap of [session.agentDetails, session.agentOverlayBases, session.agentOverlays]) {
    for (const rec of mapValues<Record<string, any>>(auxMap)) {
      const id = String(rec?.id ?? "");
      const arch = readArchivedAt(rec);
      if (id && arch) archivedFromAuxMaps.set(id, arch);
    }
  }

  const liveAgentIds = new Set<string>();
  const seenIds = new Set<string>();
  const agents: ChildSessionAgent[] = [];

  for (const a of mapValues<Record<string, any>>(session.agents)) {
    const id = String(a?.id ?? "");
    if (!id) continue;
    seenIds.add(id);
    const archivedAt = readArchivedAt(a) ?? archivedFromAuxMaps.get(id) ?? null;
    if (!archivedAt) liveAgentIds.add(id);
    agents.push({
      id,
      workspaceId: a.workspaceId ? String(a.workspaceId) : null,
      parentAgentId: typeof a.parentAgentId === "string" ? a.parentAgentId : null,
      labels: a.labels ?? null,
      archivedAt,
      title: typeof a.title === "string" ? a.title : null,
      status: typeof a.status === "string" ? a.status : null,
      running:
        a.turn?.phase === "open" ||
        (Number(a.backgroundWork?.runningCount ?? a.backgroundWork?.count ?? 0) || 0) > 0,
      requiresAttention: Boolean(a.requiresAttention),
      attentionReason: typeof a.attentionReason === "string" ? a.attentionReason : null,
      pendingPermissionCount: Array.isArray(a.pendingPermissions) ? a.pendingPermissions.length : 0,
      createdAt: a.createdAt ?? null,
      lastActivityAt: a.lastActivityAt ?? null,
    });
  }

  // Include agentDetails-only records as archived so parent-chain walks recognize archived ancestors
  // removed from `session.agents` without ever treating them as live targets.
  for (const rec of mapValues<Record<string, any>>(session.agentDetails)) {
    const id = String(rec?.id ?? "");
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const archivedAt = readArchivedAt(rec) ?? archivedFromAuxMaps.get(id) ?? "archived-in-details";
    agents.push({
      id,
      workspaceId: rec.workspaceId ? String(rec.workspaceId) : null,
      parentAgentId: typeof rec.parentAgentId === "string" ? rec.parentAgentId : null,
      labels: rec.labels ?? null,
      archivedAt,
      title: typeof rec.title === "string" ? rec.title : null,
      status: typeof rec.status === "string" ? rec.status : null,
      running: false,
      requiresAttention: Boolean(rec.requiresAttention),
      attentionReason: typeof rec.attentionReason === "string" ? rec.attentionReason : null,
      pendingPermissionCount: Array.isArray(rec.pendingPermissions) ? rec.pendingPermissions.length : 0,
      createdAt: rec.createdAt ?? null,
      lastActivityAt: rec.lastActivityAt ?? null,
    });
  }

  const archivedWorkspaceIds: string[] = [];
  const presentWorkspaceIds = new Set<string>();
  for (const ws of mapValues<Record<string, any>>(session.workspaces)) {
    const id = String(ws?.id ?? "");
    if (!id) continue;
    presentWorkspaceIds.add(id);
    if (ws.archivedAt && !ws.pinnedAt) archivedWorkspaceIds.push(id);
  }
  if (session.hasHydratedWorkspaces === true && presentWorkspaceIds.size > 0) {
    for (const a of agents) {
      if (a.workspaceId && !presentWorkspaceIds.has(a.workspaceId)) {
        archivedWorkspaceIds.push(a.workspaceId);
      }
    }
  }
  return { agents, archivedWorkspaceIds, liveAgentIds };
}

function collectPanes(node: WorkspaceLayoutNodeLike | null | undefined): WorkspacePaneLike[] {
  if (!node || typeof node !== "object") return [];
  if (node.kind === "pane") {
    if (node.pane) return [node.pane];
    return [node];
  }
  const children = node.group?.children ?? node.children ?? [];
  const out: WorkspacePaneLike[] = [];
  for (const child of children) {
    out.push(...collectPanes(child));
  }
  return out;
}

export interface MainSessionClickResolution {
  shouldSwitch: boolean;
  reason: string;
  focusedTabId: string | null;
  focusedAgentId: string | null;
  mainAgentId: string | null;
  existingMainTabId: string | null;
}

/**
 * Pure decision function: given the current `useWorkspaceLayoutStore` state and live server
 * agents, determines whether clicking `workspaceKey` would reveal a listed sub-session tab
 * and whether the workspace should be switched to the topmost non-archived parent agent.
 */
export function resolveMainSessionClickAction(input: {
  workspaceKey: string;
  layoutState: WorkspaceLayoutStateLike | null | undefined;
  agents: ReadonlyArray<ChildSessionAgent>;
  archivedWorkspaceIds?: Iterable<string>;
  includeColleagues?: boolean;
  includeRaceContenders?: boolean;
}): MainSessionClickResolution {
  const parsed = parseRowKey(input.workspaceKey);
  if (!parsed || !input.layoutState) {
    return {
      shouldSwitch: false,
      reason: "missing-layout-or-key",
      focusedTabId: null,
      focusedAgentId: null,
      mainAgentId: null,
      existingMainTabId: null,
    };
  }
  const wsLayout = input.layoutState.layoutByWorkspace?.[input.workspaceKey];
  if (!wsLayout?.root) {
    return {
      shouldSwitch: false,
      reason: "no-workspace-layout",
      focusedTabId: null,
      focusedAgentId: null,
      mainAgentId: null,
      existingMainTabId: null,
    };
  }
  const panes = collectPanes(wsLayout.root);
  if (panes.length === 0) {
    return {
      shouldSwitch: false,
      reason: "no-panes",
      focusedTabId: null,
      focusedAgentId: null,
      mainAgentId: null,
      existingMainTabId: null,
    };
  }
  const targetPaneId =
    wsLayout.focusedPaneId ??
    input.layoutState.focusRestorationByWorkspace?.[input.workspaceKey]?.restorePaneId ??
    null;
  const focusedPane =
    (targetPaneId ? panes.find((p) => p.id === targetPaneId) : undefined) ?? panes[0]!;
  const paneTabs = Array.isArray(focusedPane.tabs) ? focusedPane.tabs : [];
  const focusedTabId = focusedPane.focusedTabId ?? paneTabs[0]?.tabId ?? null;
  const focusedTab = focusedTabId
    ? paneTabs.find((t) => t.tabId === focusedTabId) ?? null
    : null;
  if (!focusedTab || focusedTab.target?.kind !== "agent" || !focusedTab.target.agentId) {
    return {
      shouldSwitch: false,
      reason: focusedTab ? `non-agent-tab:${String(focusedTab.target?.kind ?? "unknown")}` : "no-focused-tab",
      focusedTabId,
      focusedAgentId: null,
      mainAgentId: null,
      existingMainTabId: null,
    };
  }

  const focusedAgentId = String(focusedTab.target.agentId);
  const parentRes = resolveTopmostParentInWorkspace(
    input.agents,
    parsed.workspaceId,
    focusedAgentId,
    {
      serverId: parsed.serverId,
      archivedWorkspaceIds: input.archivedWorkspaceIds,
      includeColleagues: input.includeColleagues,
      includeRaceContenders: input.includeRaceContenders,
    },
  );
  if (!parentRes) {
    return {
      shouldSwitch: false,
      reason: "main-archived-or-unknown",
      focusedTabId,
      focusedAgentId,
      mainAgentId: null,
      existingMainTabId: null,
    };
  }
  if (!parentRes.isListedSubsession || parentRes.mainAgentId === focusedAgentId) {
    return {
      shouldSwitch: false,
      reason: "not-a-listed-subsession",
      focusedTabId,
      focusedAgentId,
      mainAgentId: parentRes.mainAgentId,
      existingMainTabId: null,
    };
  }

  const allTabs =
    typeof input.layoutState.getWorkspaceTabs === "function"
      ? input.layoutState.getWorkspaceTabs(input.workspaceKey)
      : panes.flatMap((p) => (Array.isArray(p.tabs) ? p.tabs : []));
  const existingMainTab = allTabs.find(
    (t) => t?.target?.kind === "agent" && t.target.agentId === parentRes.mainAgentId,
  );
  return {
    shouldSwitch: true,
    reason: "listed-subsession",
    focusedTabId,
    focusedAgentId,
    mainAgentId: parentRes.mainAgentId,
    existingMainTabId: existingMainTab?.tabId ?? null,
  };
}

function isDescendantOf(ancestor: Element, node: Element | null | undefined): boolean {
  if (!node) return false;
  if (typeof ancestor.contains === "function") return ancestor.contains(node);
  let cur: Element | null = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parentElement;
  }
  return false;
}

function isInteractiveNestedTarget(target: Element, row: Element): boolean {
  if (target === row) return false;
  // In Paseo 0.21.5 web builds, SidebarWorkspaceMenu (`sidebar-workspace-kebab-*`) and
  // SidebarWorkspaceArchiveButton (`sidebar-workspace-archive-button-*`) pass
  // `accessibilityRole: isWeb ? undefined : "button"`, rendering as plain <div>s without
  // role="button". Match their testIDs explicitly alongside standard interactive elements.
  const control = target.closest?.(
    `button,a,input,textarea,select,[contenteditable="true"],[role="button"],[role="checkbox"],[role="menuitem"],[aria-haspopup],[data-testid="${COLLAPSE_TOGGLE_TESTID}"],[data-testid^="sidebar-workspace-kebab-"],[data-testid^="sidebar-workspace-archive-button-"],[data-testid^="sidebar-workspace-checkbox-"],[data-testid="sidebar-workspace-trailing-scrim"]`,
  );
  if (!control) return false;
  return control !== row && isDescendantOf(row, control);
}

function isRowEditingTitle(row: Element, target: Element): boolean {
  if (row.hasAttribute("data-paseo-inline-rename-row")) return true;
  if (target.closest?.('input,textarea,[contenteditable="true"]')) return true;
  return Boolean(row.querySelector?.('input,textarea,[contenteditable="true"]'));
}

function isSelectionModeActive(
  row: Element,
  selectionStore: SidebarSelectionStoreLike | null,
): boolean {
  if (selectionStore?.getState?.()?.active) return true;
  if (row.getAttribute("role") === "checkbox" || row.hasAttribute("aria-checked")) return true;
  return false;
}

function hasAnyModifier(ev: {
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  return Boolean(ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey);
}

function isEventAlreadyHandled(ev: Event): boolean {
  return Boolean((ev as unknown as Record<symbol, boolean | undefined>)[EVENT_HANDLED_SYM]);
}

function markEventHandled(ev: Event): void {
  (ev as unknown as Record<symbol, boolean | undefined>)[EVENT_HANDLED_SYM] = true;
}

function isAttentionEventHandled(ev: Event): boolean {
  return Boolean((ev as unknown as Record<symbol, boolean | undefined>)[ATTENTION_EVENT_HANDLED_SYM]);
}

function markAttentionEventHandled(ev: Event): void {
  (ev as unknown as Record<symbol, boolean | undefined>)[ATTENTION_EVENT_HANDLED_SYM] = true;
}

export function getSidebarMainSessionClickStatus(
  winOverride?: Window | null,
): SidebarMainSessionClickStatus {
  const win = resolveExplicitWebWindow<Window>(winOverride);
  if (!win) return { ...lastStatusSnapshot };
  const guard = getWindowGuard(win);
  const prefs = readMainSessionClickPrefs(win);
  return {
    installed: activeInstalledCount > 0,
    enabled: prefs.enabled,
    attentionClearEnabled: prefs.attentionClearEnabled,
    layoutStoreFound: Boolean(findWorkspaceLayoutStore(win) || guard.layoutStoreFound),
    sessionStoreFound: Boolean(findSessionStoreLocal(win) || guard.sessionStoreFound),
    hostRuntimeFound: Boolean(findHostRuntimeStore(win) || guard.hostRuntimeFound),
    correctedCount: guard.correctedCount,
    clearedWorkspaceCount: guard.clearedWorkspaceCount ?? 0,
    lastClick: guard.lastClick,
    lastClearedWorkspace: guard.lastClearedWorkspace ?? null,
    lastClearError: guard.lastClearError ?? null,
  };
}

export function installSidebarMainSessionClick(
  docOverride?: Document | null,
  options: SidebarMainSessionClickOptions = {},
): () => void {
  const win = resolveExplicitWebWindow<Window>(
    options.win !== undefined ? options.win : docOverride?.defaultView ?? undefined,
  );
  const doc = docOverride ?? win?.document ?? null;
  if (!doc || !win) return () => {};

  const guard = getWindowGuard(win);
  activeInstalledCount += 1;

  const getLayoutStore = () => options.layoutStoreOverride ?? findWorkspaceLayoutStore(win);
  const getSessionStore = () => options.sessionStoreOverride ?? findSessionStoreLocal(win);
  const getSelectionStore = () => options.selectionStoreOverride ?? findSidebarSelectionStore(win);
  const getHostRuntimeStore = () => options.hostRuntimeStoreOverride ?? findHostRuntimeStore(win);

  const updateSnapshot = () => {
    const prefs = readMainSessionClickPrefs(win);
    const hasLayoutStore = Boolean(getLayoutStore());
    const hasSessionStore = Boolean(getSessionStore());
    const hasHostRuntime = Boolean(getHostRuntimeStore());
    guard.layoutStoreFound = hasLayoutStore;
    guard.sessionStoreFound = hasSessionStore;
    guard.hostRuntimeFound = hasHostRuntime;
    lastStatusSnapshot = {
      installed: activeInstalledCount > 0,
      enabled: options.isEnabled ? options.isEnabled() : prefs.enabled,
      attentionClearEnabled: options.isAttentionClearEnabled
        ? options.isAttentionClearEnabled()
        : prefs.attentionClearEnabled,
      layoutStoreFound: hasLayoutStore,
      sessionStoreFound: hasSessionStore,
      hostRuntimeFound: hasHostRuntime,
      correctedCount: guard.correctedCount,
      clearedWorkspaceCount: guard.clearedWorkspaceCount ?? 0,
      lastClick: guard.lastClick,
      lastClearedWorkspace: guard.lastClearedWorkspace ?? null,
      lastClearError: guard.lastClearError ?? null,
    };
  };

  const maybeClearWorkspaceAttention = (workspaceKey: string): void => {
    const prefs = readMainSessionClickPrefs(win);
    const enabled = options.isAttentionClearEnabled
      ? options.isAttentionClearEnabled()
      : prefs.attentionClearEnabled;
    if (!enabled) return;

    const parsed = parseRowKey(workspaceKey);
    const sessionStore = getSessionStore();
    if (!parsed || !sessionStore) return;
    const session = sessionStore.getState()?.sessions?.[parsed.serverId] ?? null;
    const resolution = resolveWorkspaceAttentionClearAction({ workspaceKey, session });
    if (!resolution.shouldClear) return;

    const inFlight = guard.inFlightClearKeys ?? (guard.inFlightClearKeys = new Set<string>());
    const lastClearedAt =
      guard.lastClearedAtByKey ?? (guard.lastClearedAtByKey = new Map<string, number>());
    const now = Date.now();
    if (inFlight.has(workspaceKey)) return;
    const prevAt = lastClearedAt.get(workspaceKey) ?? 0;
    if (now - prevAt < ATTENTION_CLEAR_COOLDOWN_MS) return;

    const runtimeStore = getHostRuntimeStore();
    const client = runtimeStore?.getClient?.(parsed.serverId);
    if (!client || typeof client.clearWorkspaceAttention !== "function") {
      guard.hostRuntimeFound = Boolean(runtimeStore);
      updateSnapshot();
      return;
    }

    guard.hostRuntimeFound = true;
    inFlight.add(workspaceKey);
    lastClearedAt.set(workspaceKey, now);
    const clearableAgentCount = resolution.clearableAgentIds.length;

    void Promise.resolve()
      .then(() => client.clearWorkspaceAttention!(parsed.workspaceId))
      .then(
        () => {
          guard.clearedWorkspaceCount = (guard.clearedWorkspaceCount ?? 0) + 1;
          guard.lastClearError = null;
          guard.lastClearedWorkspace = {
            at: new Date().toISOString(),
            workspaceKey,
            workspaceId: parsed.workspaceId,
            statusBucket: resolution.statusBucket,
            clearableAgentCount,
            ok: true,
          };
          updateSnapshot();
        },
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          guard.lastClearError = message;
          guard.lastClearedWorkspace = {
            at: new Date().toISOString(),
            workspaceKey,
            workspaceId: parsed.workspaceId,
            statusBucket: resolution.statusBucket,
            clearableAgentCount,
            ok: false,
            error: message,
          };
          // Clear cooldown so a retry click immediately re-attempts after transient failure.
          lastClearedAt.delete(workspaceKey);
          updateSnapshot();
        },
      )
      .finally(() => {
        inFlight.delete(workspaceKey);
      });
  };

  const applyCorrection = (workspaceKey: string): boolean => {
    const prefs = readMainSessionClickPrefs(win);
    const enabled = options.isEnabled ? options.isEnabled() : prefs.enabled;
    if (!enabled) return false;

    const layoutStore = getLayoutStore();
    const sessionStore = getSessionStore();
    const parsed = parseRowKey(workspaceKey);
    if (!layoutStore || !sessionStore || !parsed) {
      return false;
    }
    const serverData = readServerAgentsAndArchived(sessionStore, parsed.serverId);
    if (!serverData) return false;

    const layoutState = layoutStore.getState();
    const resolution = resolveMainSessionClickAction({
      workspaceKey,
      layoutState,
      agents: serverData.agents,
      archivedWorkspaceIds: serverData.archivedWorkspaceIds,
      includeColleagues: prefs.colleagues,
      includeRaceContenders: prefs.includeRaceContenders,
    });
    if (!resolution.shouldSwitch || !resolution.mainAgentId || !resolution.focusedAgentId) {
      return false;
    }
    // Fail closed if the resolved main agent is not affirmatively confirmed live in `session.agents`.
    if (!serverData.liveAgentIds.has(resolution.mainAgentId)) {
      return false;
    }

    const titleById = new Map(
      serverData.agents.map((a) => [a.id, (a.title ?? "").trim() || a.id.slice(0, 8)]),
    );
    const wouldHaveShownTitle =
      titleById.get(resolution.focusedAgentId) ?? resolution.focusedAgentId.slice(0, 8);
    const shownTitle =
      titleById.get(resolution.mainAgentId) ?? resolution.mainAgentId.slice(0, 8);

    if (resolution.existingMainTabId && typeof layoutState.focusTab === "function") {
      layoutState.focusTab(workspaceKey, resolution.existingMainTabId);
      guard.correctedCount += 1;
      guard.lastClick = {
        at: new Date().toISOString(),
        workspaceKey,
        workspaceId: parsed.workspaceId,
        wouldHaveShownAgentId: resolution.focusedAgentId,
        wouldHaveShownTitle,
        shownAgentId: resolution.mainAgentId,
        shownTitle,
        action: "focus-tab",
        reason: resolution.reason,
      };
      updateSnapshot();
      return true;
    }
    if (typeof layoutState.openTab === "function") {
      layoutState.openTab({
        workspaceKey,
        target: { kind: "agent", agentId: resolution.mainAgentId },
        intent: "reveal",
      });
      guard.correctedCount += 1;
      guard.lastClick = {
        at: new Date().toISOString(),
        workspaceKey,
        workspaceId: parsed.workspaceId,
        wouldHaveShownAgentId: resolution.focusedAgentId,
        wouldHaveShownTitle,
        shownAgentId: resolution.mainAgentId,
        shownTitle,
        action: "open-tab",
        reason: resolution.reason,
      };
      updateSnapshot();
      return true;
    }
    return false;
  };

  const findTargetRow = (ev: Event): { row: Element; workspaceKey: string } | null => {
    const target = ev.target as Element | null;
    if (!target || typeof target.closest !== "function") return null;
    const row = target.closest(`[data-testid^="${ROW_PREFIX}"]`);
    if (!row) return null;
    if (isInteractiveNestedTarget(target, row)) return null;
    if (isRowEditingTitle(row, target)) return null;
    if (isSelectionModeActive(row, getSelectionStore())) return null;
    const tid = row.getAttribute("data-testid") ?? "";
    const workspaceKey = tid.slice(ROW_PREFIX.length);
    if (!parseRowKey(workspaceKey)) return null;
    return { row, workspaceKey };
  };

  const onPointerDown = (ev: PointerEvent) => {
    if (isEventAlreadyHandled(ev)) return;
    const pointerType = ev.pointerType || "mouse";
    const x = typeof ev.clientX === "number" ? ev.clientX : 0;
    const y = typeof ev.clientY === "number" ? ev.clientY : 0;

    // Make the "should this module act?" decision once on pointer down. Refused presses
    // (modifier, non-primary button, nested control such as kebab/archive/toggle) record
    // accepted=false so a subsequent click never acts even if the DOM shifts before click.
    if ((typeof ev.button === "number" && ev.button !== 0) || hasAnyModifier(ev)) {
      guard.activePress = {
        workspaceKey: "",
        x,
        y,
        pointerType,
        accepted: false,
        corrected: false,
        dragged: false,
        ts: Date.now(),
      };
      return;
    }
    const hit = findTargetRow(ev);
    if (!hit) {
      guard.activePress = {
        workspaceKey: "",
        x,
        y,
        pointerType,
        accepted: false,
        corrected: false,
        dragged: false,
        ts: Date.now(),
      };
      return;
    }
    markEventHandled(ev);

    // On desktop mouse presses in Paseo 0.21.5, docked sidebar rows navigate on onPressIn (pointerdown).
    // Touch presses navigate on onPress (click) after long-press/drag checks, so wait for click on touch.
    if (pointerType === "touch") {
      guard.activePress = {
        workspaceKey: hit.workspaceKey,
        x,
        y,
        pointerType,
        accepted: true,
        corrected: false,
        dragged: false,
        ts: Date.now(),
      };
      return;
    }

    const corrected = applyCorrection(hit.workspaceKey);
    guard.activePress = {
      workspaceKey: hit.workspaceKey,
      x,
      y,
      pointerType,
      accepted: true,
      corrected,
      dragged: false,
      ts: Date.now(),
    };
  };

  const onPointerMove = (ev: PointerEvent) => {
    const press = guard.activePress;
    if (!press || !press.accepted || press.dragged) return;
    const dx = (typeof ev.clientX === "number" ? ev.clientX : press.x) - press.x;
    const dy = (typeof ev.clientY === "number" ? ev.clientY : press.y) - press.y;
    if (Math.hypot(dx, dy) > SIDEBAR_DRAG_START_PX) {
      // Mark dragged so deferred touch/click handlers skip; never roll back a mouse press
      // because Paseo's onPressIn has already opened the workspace on pointerdown.
      press.dragged = true;
    }
  };

  const onClick = (ev: MouseEvent) => {
    if (typeof ev.button === "number" && ev.button !== 0) return;
    if (hasAnyModifier(ev)) return;

    const alreadyRedirected = isEventAlreadyHandled(ev);
    const alreadyCleared = isAttentionEventHandled(ev);
    if (alreadyRedirected && alreadyCleared) return;

    const press = guard.activePress;
    if (!alreadyRedirected) guard.activePress = null;
    // Act on click ONLY when an earlier pointerdown on the same row was accepted;
    // never after a refused button press, a missing press, or a drag past the threshold.
    if (!press || !press.accepted || Date.now() - press.ts >= 1500) {
      return;
    }
    if (press.dragged) {
      if (!alreadyRedirected) markEventHandled(ev);
      return;
    }

    const hit = findTargetRow(ev);
    if (!hit || hit.workspaceKey !== press.workspaceKey) return;
    if (!alreadyRedirected && !press.corrected) {
      markEventHandled(ev);
      applyCorrection(hit.workspaceKey);
    }
    if (!alreadyCleared) {
      markAttentionEventHandled(ev);
      maybeClearWorkspaceAttention(hit.workspaceKey);
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    // Paseo 0.21.5+ opens workspace rows on Enter only, not Space.
    if (ev.key !== "Enter") return;
    if (hasAnyModifier(ev)) return;
    const hit = findTargetRow(ev);
    if (!hit) return;
    if (!isEventAlreadyHandled(ev)) {
      markEventHandled(ev);
      applyCorrection(hit.workspaceKey);
    }
    if (!isAttentionEventHandled(ev)) {
      markAttentionEventHandled(ev);
      maybeClearWorkspaceAttention(hit.workspaceKey);
    }
  };

  const onPointerCancel = () => {
    guard.activePress = null;
  };

  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("pointermove", onPointerMove, true);
  doc.addEventListener("pointercancel", onPointerCancel, true);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("keydown", onKeyDown, true);
  updateSnapshot();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("pointermove", onPointerMove, true);
    doc.removeEventListener("pointercancel", onPointerCancel, true);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    activeInstalledCount = Math.max(0, activeInstalledCount - 1);
    updateSnapshot();
  };
}
