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
const WINDOW_GUARD_SYM = Symbol.for("paseo.powerpack.main-session-click-guard.v1");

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

export interface SidebarMainSessionClickStatus {
  installed: boolean;
  enabled: boolean;
  layoutStoreFound: boolean;
  sessionStoreFound: boolean;
  correctedCount: number;
  lastClick: MainSessionClickRecord | null;
}

export interface SidebarMainSessionClickOptions {
  win?: Window | null;
  layoutStoreOverride?: WorkspaceLayoutStoreLike | null;
  sessionStoreOverride?: SessionStoreLike | null;
  selectionStoreOverride?: SidebarSelectionStoreLike | null;
  isEnabled?: () => boolean;
}

interface MainSessionClickPrefs {
  enabled: boolean;
  colleagues: boolean;
  includeRaceContenders: boolean;
}

interface SharedWindowClickGuard {
  correctedCount: number;
  lastClick: MainSessionClickRecord | null;
  layoutStoreFound: boolean;
  sessionStoreFound: boolean;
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
let lastStatusSnapshot: SidebarMainSessionClickStatus = {
  installed: false,
  enabled: true,
  layoutStoreFound: false,
  sessionStoreFound: false,
  correctedCount: 0,
  lastClick: null,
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
      activePress: null,
    };
    bag[WINDOW_GUARD_SYM] = guard;
  }
  return guard;
}

export function readMainSessionClickPrefs(win?: Window | null): MainSessionClickPrefs {
  try {
    const w = resolveExplicitWebWindow<Window>(win);
    const st = w?.localStorage;
    if (!st) {
      return { enabled: true, colleagues: true, includeRaceContenders: true };
    }
    const raw =
      st.getItem(SIDEBAR_CHILD_SESSIONS_PREFS_KEY) ??
      st.getItem(LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    if (!raw) {
      return { enabled: true, colleagues: true, includeRaceContenders: true };
    }
    const parsed = JSON.parse(raw) as {
      mainRowOpensMainSession?: unknown;
      colleagues?: unknown;
      includeRaceContenders?: unknown;
    };
    return {
      enabled: parsed?.mainRowOpensMainSession !== false,
      colleagues: parsed?.colleagues !== false,
      includeRaceContenders: parsed?.includeRaceContenders !== false,
    };
  } catch {
    return { enabled: true, colleagues: true, includeRaceContenders: true };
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
    layoutStoreFound: Boolean(findWorkspaceLayoutStore(win) || guard.layoutStoreFound),
    sessionStoreFound: Boolean(findSessionStoreLocal(win) || guard.sessionStoreFound),
    correctedCount: guard.correctedCount,
    lastClick: guard.lastClick,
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

  const updateSnapshot = () => {
    const prefs = readMainSessionClickPrefs(win);
    const hasLayoutStore = Boolean(getLayoutStore());
    const hasSessionStore = Boolean(getSessionStore());
    guard.layoutStoreFound = hasLayoutStore;
    guard.sessionStoreFound = hasSessionStore;
    lastStatusSnapshot = {
      installed: activeInstalledCount > 0,
      enabled: options.isEnabled ? options.isEnabled() : prefs.enabled,
      layoutStoreFound: hasLayoutStore,
      sessionStoreFound: hasSessionStore,
      correctedCount: guard.correctedCount,
      lastClick: guard.lastClick,
    };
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
    if (isEventAlreadyHandled(ev)) return;
    if (typeof ev.button === "number" && ev.button !== 0) return;
    if (hasAnyModifier(ev)) return;

    const press = guard.activePress;
    guard.activePress = null;
    // Act on click ONLY when an earlier pointerdown on the same row was accepted (touch);
    // never after a refused button press or a missing press.
    if (!press || !press.accepted || Date.now() - press.ts >= 1500) {
      return;
    }
    if (press.dragged || press.corrected) {
      markEventHandled(ev);
      return;
    }

    const hit = findTargetRow(ev);
    if (!hit || hit.workspaceKey !== press.workspaceKey) return;
    markEventHandled(ev);
    applyCorrection(hit.workspaceKey);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (isEventAlreadyHandled(ev)) return;
    // Paseo 0.21.5 opens workspace rows on Enter only, not Space.
    if (ev.key !== "Enter") return;
    if (hasAnyModifier(ev)) return;
    const hit = findTargetRow(ev);
    if (!hit) return;
    markEventHandled(ev);
    applyCorrection(hit.workspaceKey);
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
