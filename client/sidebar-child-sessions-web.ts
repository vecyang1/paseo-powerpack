/// <reference lib="dom" />
/**
 * Sidebar child sessions (T-055): a session that another session started is listed under its
 * parent in the left sidebar, the way Claude's desktop app nests sub-sessions.
 *
 * Which sessions are children is decided in `shared/sidebar-child-sessions.ts` from Paseo's own
 * session store (`parentAgentId`, the daemon-written `paseo.parent-agent-id` label). This module
 * only places them:
 *
 * - Child workspace (the child runs in its own workspace): Paseo already renders a native row
 *   for it. We keep that row (its menu, status, rename stay native) and move it under the parent
 *   row with CSS `order` on the list item, plus an indent and a connector. No list item is moved
 *   or added, so the list's own children stay exactly what React rendered.
 * - Tab child (the child runs in its parent's workspace): Paseo shows it only as a tab, never in
 *   the sidebar. We add a light row under the workspace row that opens the tab. That block sits
 *   inside the row's parent element (React-owned, like the T-037 subagents tree beside it).
 *
 * Two places where CSS order must not lie:
 * - When a list's children change, the `order` rules name stale slots, so the observer re-renders
 *   synchronously (before paint) instead of waiting for the throttle.
 * - Rows are dnd-kit sortables, which compute the drop index from the items array, not from
 *   where CSS drew them. dnd-kit starts a mouse drag once the press has moved more than
 *   DRAG_START_PX (Paseo 0.15.3 `getDragActivationConstraints`; touch: a 180 ms hold). At that
 *   distance (touch: after 120 ms) this list's rules are suspended until release. The
 *   capture-phase `pointermove` runs before dnd-kit's `mousemove` for the same input, so dnd-kit
 *   measures Paseo's own order. A click with a few px of trackpad jitter stays nested.
 *
 * Upstream test ids used (`components/sidebar-workspace-list.tsx`, Paseo 0.15.3):
 *   row        `sidebar-workspace-row-<serverId>:<workspaceId>`
 *   lists      `sidebar-workspace-list-<viewKey>` | `sidebar-status-group-rows-<key>` | `sidebar-pinned-list`
 *
 * 能读 / 能试 / 能调: Settings -> Plugins -> File Inspector & Finder -> "Sub-sessions in the
 * sidebar" (status, self-test that measures row positions, toggles). Agents read the same plan
 * from disk with `scripts/sidebar-child-sessions-plan.mts`.
 */
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  DEFAULT_SUBSESSION_MODEL_BADGE_MODE,
  DEFAULT_SUBSESSION_MODEL_ICON_MODE,
  compareSessionBrands,
  normalizeSubsessionModelBadgeMode,
  normalizeSubsessionModelIconMode,
  resolveModelBrandStatusPip,
  shouldShowModelBadge,
  shouldShowModelBrandIcon,
  type ModelBrandId,
  type SubsessionModelBadgeMode,
  type SubsessionModelIconMode,
} from "../shared/model-brand-icons";
import {
  MAX_SIDEBAR_COLLAPSE_ENTRIES,
  SIDEBAR_DRAG_START_PX,
  SIDEBAR_STYLE_MARKER_COMMENT,
  SIDEBAR_SUSPEND_WATCHDOG_MS,
  SIDEBAR_TOUCH_HOLD_MS,
  auditRowStatusLights,
  childRowMeta,
  childWorkspaceDepth,
  classifyHiddenSubsessionAlert,
  collapseAllParentsInStore,
  computeTabBlockSignature,
  createPointerSuspendState,
  createSidebarConflictState,
  evaluatePointerSuspendTransition,
  evaluateSidebarConflictStep,
  hasLegacyStyleFingerprint,
  isCurrentTabBlockSigFormat,
  normalizeSidebarChildDefaultState,
  normalizeSidebarCollapseState,
  orderSidebarRows,
  planChildSessions,
  planGroupStatusRollups,
  reconcileDismissedChildren,
  resolveParentExpanded,
  setParentCollapseChoice,
  type DismissedChildEntry,
  type GroupStatusRollup,
  type HiddenSubsessionAlertKind,
  type ChildLinkSource,
  type ChildSessionAgent,
  type ChildSessionPlan,
  type ChildSessionSkip,
  type PointerSuspendEvent,
  type PointerSuspendState,
  type SidebarChildDefaultState,
  type SidebarCollapseStateStore,
  type SidebarConflictSnapshot,
  type SidebarConflictState,
  type TabChildRow,
} from "../shared/sidebar-child-sessions";
import type { manageChildSessionsRpc } from "../shared/sidebar-child-sessions-contracts";
import {
  createVisibilityAwareInterval,
  markOwned,
  recordFlap,
  subscribeDomMutations,
  type DomMutationRecordLike,
  type VisibilityAwareIntervalHandle,
} from "./dom-observer-bus";
import {
  SIDEBAR_LIGHT_RULES,
  sidebarLightsSignature,
  type SidebarLightsReport,
} from "../shared/sidebar-lights-report";
import { isChineseLocale } from "./i18n";
import { resolveExplicitWebWindow } from "./metro-registry";
import {
  COMPACT_MODEL_TAG_TESTID,
  LEGACY_SIDEBAR_CHILD_SESSIONS_EVENT,
  LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
  MODEL_BRAND_ICON_TESTID,
  SIDEBAR_CHILD_SESSIONS_EVENT,
  SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
  SIDEBAR_MODEL_BADGE_MODE_STORAGE_KEY,
  createCompactModelTagElement,
  createModelBrandIconElement,
} from "./model-brand-icon-web";
import { getSidebarMainSessionClickStatus } from "./sidebar-main-session-click-web";
import {
  extractCurrentWorkspaceAndAgent,
  getMetroModuleList,
  navigateToLineageNode,
} from "./session-lineage-web";
import {
  CHILD_ROW_CLEAR_BTN_TESTID,
  CLEARED_RESTORE_ROW_TESTID,
  DISMISSED_CHILDREN_CHANGED_EVENT,
  SIDEBAR_TREE_CONNECTOR_X_PX,
  SIDEBAR_TREE_INDENT_PX,
  appendTreeConnectors,
  bindAccessibleRowActivation,
  buildSidebarTreePrimitivesCss,
  createChildRowClearButton,
  createClearedRestoreRow,
  dismissChildren,
  readDismissedChildrenState,
  restoreDismissedChildrenInStore,
  writeDismissedChildrenState,
} from "./sidebar-tree-primitives-web";
import { resolveActivePaseoTheme } from "./theme-web";

export interface SidebarChildSessionsPrefs {
  enabled: boolean;
  /** Also list children that run as tabs in their parent's workspace. */
  tabChildren: boolean;
  /** Also nest reviewers and colleagues a session started (`colleague-of`, T-156). */
  colleagues: boolean;
  /** Show model-company brand icon on sub-sessions (always | different | off). */
  modelIcons?: SubsessionModelIconMode;
  /** Show inline compact model capsule on sub-sessions (always | different | off). */
  modelBadges?: SubsessionModelBadgeMode;
  /** Also nest Multi-Model Race contenders under the session that launched them. */
  includeRaceContenders?: boolean;
  /** Default view for parent sessions without a stored per-session choice. */
  defaultState?: SidebarChildDefaultState;
  /** Whether clicking a main session row switches back to the main session tab. */
  mainRowOpensMainSession?: boolean;
  /** Whether clicking a Ready-to-review or Failed workspace row clears all clearable attention in that workspace. */
  clickRowClearsWorkspaceAttention?: boolean;
  /** Snapshot of the legacy settings key preserved on first migration for rollback. */
  legacyKeyBackup?: Record<string, unknown> | null;
}

export interface NestedWorkspaceStatus {
  workspaceId: string;
  parentWorkspaceId: string;
  title: string;
  parentTitle: string;
  depth: number;
  /** null = one of the two rows is not on screen (collapsed project, hidden sidebar). */
  onScreen: boolean;
  /** Which signal linked the workspace's sessions to their parent. */
  via: ChildLinkSource[];
  /**
   * moved = its native row sits under the parent's (same list); listed = its row is in another
   * list (other project, pinned), so it is listed as a light row under the parent; hidden = the
   * parent row is not on screen.
   */
  placement: "moved" | "listed" | "hidden";
  agentIds: string[];
  brand?: ModelBrandId;
  modelSummary?: string;
  differsFromParent?: boolean;
}

export interface SidebarChildSessionsStatus {
  prefs: SidebarChildSessionsPrefs;
  installed: boolean;
  storeFound: boolean;
  renderedAt: string | null;
  nested: NestedWorkspaceStatus[];
  tabRows: Array<{
    workspaceId: string;
    title: string;
    count: number;
    onScreen: boolean;
    crossModelCount?: number;
  }>;
  skipped: Array<ChildSessionSkip & { title: string }>;
  cssRules: number;
  /** Last render's cost; renders run on store updates (throttled) and on sidebar list changes. */
  renderMs: number;
  /** A press or drag is in progress in this list, so its order rules are off until release. */
  suspendedList: string | null;
  /** Paseo's `navigateToAgent` was found (tab rows open through it). */
  nativeNavigation: boolean;
  /** Count of child rows / moved workspaces with a different model brand than their parent. */
  crossModelCount?: number;
  /** Count of visible model-brand icons currently rendered in the sidebar. */
  modelIconsShown?: number;
  /** Active inline compact model badge mode. */
  modelBadgesMode?: SubsessionModelBadgeMode;
  /** Count of inline compact model tags currently rendered in the sidebar. */
  modelBadgesShown?: number;
  /** Count of soft-cleared sub-sessions currently hidden from view. */
  clearedCount?: number;
  /** Count of reusable team pool members (`paseo-team-manager.role`) currently tracked. */
  teamProtectedCount?: number;
  /** Count of Multi-Model Race contender workspaces/tabs nested under a parent. */
  raceNestedCount?: number;
  /** Parent rows whose own light is quieter than running while a nested sub-session runs. */
  groupLights?: Array<{ workspaceId: string; title: string; ownBucket: string; running: number; shown: boolean }>;
  /** Unified legacy-peer conflict state. */
  conflict: SidebarConflictSnapshot;
  /** Count of parent sessions currently collapsed. */
  collapsedParentCount?: number;
  /** Count of parent sessions currently expanded. */
  expandedParentCount?: number;
  /** Count of collapse/expand toggles currently rendered on screen. */
  togglesOnScreen?: number;
  /** Count of expanded sub-session blocks currently rendered on screen. */
  blocksOnScreen?: number;
  /** Whether the legacy localStorage switch has `enabled: false` (`null` when storage is unavailable). */
  legacySwitchOff?: boolean | null;
  /** Number of times this window load attempted to switch off an older copy (capped at 3). */
  legacyDisableAttempts?: number;
  /** True when the older copy was switched back on after 3 attempts and this copy stood down. */
  legacyDisableExhausted?: boolean;
}

export interface SidebarChildSessionsCheck {
  name: string;
  ok: boolean;
  /** Explicit tri-state verdict so unrendered views report `skipped` instead of a false-green PASS. */
  status?: "pass" | "fail" | "skipped";
  detail: string;
}

export {
  LEGACY_SIDEBAR_CHILD_SESSIONS_EVENT,
  LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
  SIDEBAR_CHILD_SESSIONS_EVENT,
  SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
};
export const ROW_PREFIX = "sidebar-workspace-row-";
export const SIDEBAR_CHILD_SESSIONS_STYLE_ID = "paseo-finder-sidebar-child-sessions-v2-style";
export const TAB_BLOCK_TESTID = "paseo-finder-sidebar-child-v2-rows";
export const TAB_ROW_TESTID = "paseo-finder-sidebar-child-v2-row";
export const MOVED_BRAND_BADGE_TESTID = "paseo-finder-moved-child-v2-brand";
export const MOVED_MODEL_TAG_TESTID = "paseo-finder-moved-model-tag";
export const COLLAPSE_TOGGLE_TESTID = "paseo-finder-sidebar-child-v2-toggle";
export const ROW_KEY_ATTR = "data-pff-row-key";
export const CHILD_CONTEXT_MENU_ID = "paseo-finder-child-row-context-menu";
export const COLLAPSE_STATE_STORAGE_KEY = "paseo:finder-plugin:sidebar-child-collapse-v1";
export const COLLAPSE_STATE_EVENT = "paseo-finder:sidebar-child-collapse-v1";
export const LEGACY_DISABLED_BY_V2_MARKER = "disabledByV2";
export const MAX_LEGACY_DISABLE_ATTEMPTS = 3;
/** Running ring drawn over a parent row whose sub-sessions (in other workspaces) are working. */
export const GROUP_STATUS_TESTID = "paseo-finder-group-status";
/** Native StatusRing (Paseo 0.17.5 `status-ring` constants): 14 px frame, 12 px ring, 900 ms turn. */
const STATUS_RING_PERIOD_MS = 900;
const STYLE_ID = SIDEBAR_CHILD_SESSIONS_STYLE_ID;
const PREFS_KEY = SIDEBAR_CHILD_SESSIONS_PREFS_KEY;
/** Read-only legacy 900c50c identifiers used solely for detecting an older remote copy. */
const LEGACY_STYLE_ID = "paseo-finder-sidebar-child-sessions-style";
const LEGACY_TAB_BLOCK_TESTID = "paseo-finder-sidebar-child-rows";
const LEGACY_TAB_ROW_TESTID = "paseo-finder-sidebar-child-row";
const LIST_SELECTOR =
  '[data-testid^="sidebar-workspace-list-"],[data-testid^="sidebar-status-group-rows-"],[data-testid="sidebar-pinned-list"]';
/** Tab children shown before "N more". */
const TAB_ROWS_VISIBLE = 5;
/** Store updates stream several times a second while agents work; render at most this often. */
const RENDER_THROTTLE_MS = 300;
/** dnd-kit's mouse activation distance in Paseo's sidebar (`movementDistance: 6`, strict `>`). */
const DRAG_START_PX = SIDEBAR_DRAG_START_PX;
/** Streaming answers and typing mutate constantly and never change the sidebar (Paseo 0.21.5 + legacy >=0.15.3). */
export const SIDEBAR_QUIET_REGIONS =
  '[data-testid="agent-chat-scroll"],[data-testid="message-input-root"],[data-testid="composer-autocomplete-popover"],[data-testid="assistant-message"],[data-testid="user-message"],[data-testid="agent-timeline"],[data-testid="agent-composer"]';
/** Horizontal step per nesting level, and the connector's x inside a list item. */
const INDENT_PX = SIDEBAR_TREE_INDENT_PX;
const CONNECTOR_X_PX = SIDEBAR_TREE_CONNECTOR_X_PX;

const DEFAULT_PREFS: SidebarChildSessionsPrefs = {
  enabled: true,
  tabChildren: true,
  colleagues: true,
  modelIcons: DEFAULT_SUBSESSION_MODEL_ICON_MODE,
  modelBadges: DEFAULT_SUBSESSION_MODEL_BADGE_MODE,
  includeRaceContenders: true,
  defaultState: "collapsed",
  mainRowOpensMainSession: true,
  clickRowClearsWorkspaceAttention: true,
  legacyKeyBackup: null,
};

// ---------------------------------------------------------------------------
// Prefs, one-time migration from legacy key & per-parent collapse store
// ---------------------------------------------------------------------------

interface LegacyDisableTracker {
  attempts: number;
  exhausted: boolean;
}

const legacyDisableByWindow = new WeakMap<Window, LegacyDisableTracker>();

function getLegacyDisableTracker(win: Window): LegacyDisableTracker {
  let tracker = legacyDisableByWindow.get(win);
  if (!tracker) {
    tracker = { attempts: 0, exhausted: false };
    legacyDisableByWindow.set(win, tracker);
  }
  return tracker;
}

function storage(win?: Window | null): Storage | null {
  try {
    const w = resolveExplicitWebWindow<Window>(win);
    return w?.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readLegacySwitchOffState(win?: Window | null): boolean | null {
  const st = storage(win);
  if (!st) return null;
  try {
    const raw = st.getItem(LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { enabled?: unknown };
    return parsed?.enabled === false;
  } catch {
    return false;
  }
}

/**
 * Reads v2 sidebar-child-sessions preferences. On first start when the v2 key does not exist
 * yet, reads the legacy key once, carries over existing choices (including `enabled: false`),
 * backs up the legacy payload inside `legacyKeyBackup`, and writes only the v2 key.
 * Never writes to the legacy key.
 */
export function readSidebarChildSessionsPrefs(win?: Window | null): SidebarChildSessionsPrefs {
  try {
    const st = storage(win);
    const raw = st?.getItem(PREFS_KEY);
    const directBadge = st?.getItem(SIDEBAR_MODEL_BADGE_MODE_STORAGE_KEY);
    if (raw) {
      const value = JSON.parse(raw) as Partial<SidebarChildSessionsPrefs>;
      const rawBadge = value.modelBadges !== undefined ? value.modelBadges : directBadge;
      return {
        enabled: value.enabled !== false,
        tabChildren: value.tabChildren !== false,
        colleagues: value.colleagues !== false,
        modelIcons: normalizeSubsessionModelIconMode(value.modelIcons),
        modelBadges: normalizeSubsessionModelBadgeMode(rawBadge),
        includeRaceContenders: value.includeRaceContenders !== false,
        defaultState: normalizeSidebarChildDefaultState(value.defaultState),
        mainRowOpensMainSession: value.mainRowOpensMainSession !== false,
        clickRowClearsWorkspaceAttention: value.clickRowClearsWorkspaceAttention !== false,
        legacyKeyBackup:
          value.legacyKeyBackup && typeof value.legacyKeyBackup === "object"
            ? (value.legacyKeyBackup as Record<string, unknown>)
            : null,
      };
    }

    // First start: migrate once from legacy key if present (preserving enabled: false & backup).
    const legacyRaw = st?.getItem(LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    if (legacyRaw) {
      let legacyObj: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(legacyRaw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          legacyObj = parsed as Record<string, unknown>;
        }
      } catch {
        legacyObj = { _raw: legacyRaw };
      }
      const disabledByV2 = legacyObj[LEGACY_DISABLED_BY_V2_MARKER] === true;
      const rawBadge =
        legacyObj.modelBadges !== undefined ? legacyObj.modelBadges : directBadge;
      const migrated: SidebarChildSessionsPrefs = {
        enabled: disabledByV2 ? true : legacyObj.enabled !== false,
        tabChildren: legacyObj.tabChildren !== false,
        colleagues: legacyObj.colleagues !== false,
        modelIcons: normalizeSubsessionModelIconMode(legacyObj.modelIcons),
        modelBadges: normalizeSubsessionModelBadgeMode(rawBadge),
        includeRaceContenders: legacyObj.includeRaceContenders !== false,
        defaultState: "collapsed",
        mainRowOpensMainSession: true,
        clickRowClearsWorkspaceAttention: true,
        legacyKeyBackup: disabledByV2 ? null : { ...legacyObj },
      };
      try {
        st?.setItem(PREFS_KEY, JSON.stringify(migrated));
      } catch {
        // Ignore storage write errors
      }
      return migrated;
    }

    const rawBadge = directBadge ?? DEFAULT_PREFS.modelBadges;
    const initial: SidebarChildSessionsPrefs = {
      ...DEFAULT_PREFS,
      modelBadges: normalizeSubsessionModelBadgeMode(rawBadge),
    };
    // Always persist the v2 key on first read so a subsequent legacy switch-off can never
    // be mistaken for a prior user enabled:false preference.
    try {
      st?.setItem(PREFS_KEY, JSON.stringify(initial));
    } catch {
      // Ignore storage write errors
    }
    return initial;
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function syncSidebarChildSessionsPrefs(
  prefs: Partial<SidebarChildSessionsPrefs>,
  win?: Window | null,
): SidebarChildSessionsPrefs {
  const w = resolveExplicitWebWindow<Window>(win);
  const prev = readSidebarChildSessionsPrefs(w);
  const nextBadges = normalizeSubsessionModelBadgeMode(prefs.modelBadges ?? prev.modelBadges);
  const next: SidebarChildSessionsPrefs = {
    ...prev,
    ...prefs,
    modelIcons: normalizeSubsessionModelIconMode(prefs.modelIcons ?? prev.modelIcons),
    modelBadges: nextBadges,
    includeRaceContenders:
      prefs.includeRaceContenders !== undefined
        ? prefs.includeRaceContenders !== false
        : prev.includeRaceContenders !== false,
    defaultState: normalizeSidebarChildDefaultState(prefs.defaultState ?? prev.defaultState),
    mainRowOpensMainSession:
      prefs.mainRowOpensMainSession !== undefined
        ? prefs.mainRowOpensMainSession !== false
        : prev.mainRowOpensMainSession !== false,
    clickRowClearsWorkspaceAttention:
      prefs.clickRowClearsWorkspaceAttention !== undefined
        ? prefs.clickRowClearsWorkspaceAttention !== false
        : prev.clickRowClearsWorkspaceAttention !== false,
    legacyKeyBackup:
      prefs.legacyKeyBackup !== undefined ? prefs.legacyKeyBackup : prev.legacyKeyBackup ?? null,
  };
  try {
    const st = storage(w);
    st?.setItem(PREFS_KEY, JSON.stringify(next));
    st?.setItem(SIDEBAR_MODEL_BADGE_MODE_STORAGE_KEY, nextBadges);
  } catch {
    // Ignore storage errors
  }
  const renderedBySync = Boolean(activeHandle);
  activeHandle?.renderNow();
  if (w && typeof w.dispatchEvent === "function") {
    try {
      w.dispatchEvent(
        new CustomEvent(SIDEBAR_CHILD_SESSIONS_EVENT, {
          detail: { source: "prefs", renderedBySync },
        }),
      );
    } catch {
      // Ignore event errors
    }
  }
  return next;
}

export function readSidebarCollapseState(win?: Window | null): SidebarCollapseStateStore {
  try {
    const st = storage(win);
    const raw = st?.getItem(COLLAPSE_STATE_STORAGE_KEY);
    if (!raw) return { version: 1, entries: {} };
    return normalizeSidebarCollapseState(JSON.parse(raw));
  } catch {
    return { version: 1, entries: {} };
  }
}

export function writeSidebarCollapseState(
  store: SidebarCollapseStateStore,
  win?: Window | null,
  opts: { emitEvent?: boolean } = {},
): SidebarCollapseStateStore {
  const normalized = normalizeSidebarCollapseState(store);
  const w = resolveExplicitWebWindow<Window>(win);
  try {
    storage(w)?.setItem(COLLAPSE_STATE_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage errors
  }
  if (opts.emitEvent !== false && w && typeof w.dispatchEvent === "function") {
    try {
      w.dispatchEvent(new CustomEvent(COLLAPSE_STATE_EVENT));
    } catch {
      // Ignore event errors
    }
  }
  return normalized;
}

export function setSidebarParentExpanded(
  parentKey: string,
  expanded: boolean,
  win?: Window | null,
): SidebarCollapseStateStore {
  const current = readSidebarCollapseState(win);
  const next = setParentCollapseChoice(
    current,
    parentKey,
    expanded ? "expanded" : "collapsed",
    Date.now(),
  );
  return writeSidebarCollapseState(next, win);
}

function parseActivityMs(value: unknown): number {
  if (value instanceof Date) return value.getTime() || 0;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Collects parent workspace keys (`<serverId>:<workspaceId>`) directly from Paseo's session store
 * using the same `planChildSessions` plan and dismissed-child filter that sidebar rendering uses.
 * Works even when the sidebar is unmounted (for example on the Settings page).
 */
function collectParentKeysFromSessionStore(
  store: SessionStoreLike | null,
  prefs: SidebarChildSessionsPrefs,
  win?: Window | null,
): string[] {
  if (!store) return [];
  const snapshots = snapshotSessionStore(store);
  if (snapshots.length === 0) return [];
  const dismissedState = readDismissedChildrenState(win);
  const dismissedIds = new Set<string>(Object.keys(dismissedState.entries));
  const activityByKey = new Map<string, number>();

  for (const snap of snapshots) {
    const plan = planChildSessions(snap.agents, {
      serverId: snap.serverId,
      archivedWorkspaceIds: snap.archivedWorkspaceIds,
      includeColleagues: prefs.colleagues,
      includeRaceContenders: prefs.includeRaceContenders !== false,
      workspaceStatus: snap.workspaceStatus,
    });
    const wsActivity = new Map<string, number>();
    for (const a of snap.agents) {
      if (!a.workspaceId || a.archivedAt) continue;
      const ms = parseActivityMs(a.lastActivityAt ?? a.createdAt);
      if (ms > (wsActivity.get(a.workspaceId) ?? 0)) wsActivity.set(a.workspaceId, ms);
    }

    if (prefs.tabChildren !== false) {
      for (const [parentWsId, rows] of plan.tabChildren.entries()) {
        if (!rows.some((r) => !dismissedIds.has(r.agentId))) continue;
        const key = `${snap.serverId}:${parentWsId}`;
        const ms = wsActivity.get(parentWsId) ?? 0;
        if (!activityByKey.has(key) || ms > (activityByKey.get(key) ?? 0)) {
          activityByKey.set(key, ms);
        }
      }
    }
    for (const cw of plan.childWorkspaces.values()) {
      const hasVisibleChild =
        cw.links.length === 0 || cw.links.some((l) => !dismissedIds.has(l.agentId));
      if (!hasVisibleChild) continue;
      const key = `${snap.serverId}:${cw.parentWorkspaceId}`;
      const ms = Math.max(
        wsActivity.get(cw.parentWorkspaceId) ?? 0,
        wsActivity.get(cw.workspaceId) ?? 0,
      );
      if (!activityByKey.has(key) || ms > (activityByKey.get(key) ?? 0)) {
        activityByKey.set(key, ms);
      }
    }
  }

  return Array.from(activityByKey.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key);
}

export function collapseAllSidebarChildSessions(
  win?: Window | null,
  storeOverride?: SessionStoreLike | null,
): { collapsedCount: number } {
  const w = resolveExplicitWebWindow<Window>(win);
  const prefs = readSidebarChildSessionsPrefs(w);
  const defaultState = normalizeSidebarChildDefaultState(prefs.defaultState);
  const current = readSidebarCollapseState(w);
  const store = storeOverride ?? activeStoreOverride ?? findSessionStore(w);
  const storeParentKeys = collectParentKeysFromSessionStore(store, prefs, w);
  const knownKeys = new Set<string>(storeParentKeys);
  for (const key of lastKnownParentKeys) knownKeys.add(key);
  for (const key of Object.keys(current.entries)) knownKeys.add(key);
  let previouslyExpanded = 0;
  for (const key of knownKeys) {
    if (resolveParentExpanded(current, key, defaultState)) {
      previouslyExpanded += 1;
    }
  }
  const next = collapseAllParentsInStore(current, knownKeys, defaultState, Date.now());
  writeSidebarCollapseState(next, w);
  activeHandle?.renderNow();
  return { collapsedCount: previouslyExpanded };
}

/**
 * Switches off an older remote copy by setting `enabled: false` in the legacy settings key
 * (preserving every other field) and dispatching the legacy refresh event. Capped at
 * `MAX_LEGACY_DISABLE_ATTEMPTS` (3) per window load; never writes when no old copy is present.
 */
function tryDisableLegacyCopy(win: Window): {
  attempted: boolean;
  attempts: number;
  exhausted: boolean;
} {
  const tracker = getLegacyDisableTracker(win);
  const st = storage(win);
  if (!st) {
    return { attempted: false, attempts: tracker.attempts, exhausted: tracker.exhausted };
  }
  // Ensure v2 prefs are written/migrated before we ever touch the legacy key, and verify
  // the v2 key reads back from storage. If storage is full or blocked, abort without
  // writing enabled:false to the legacy key.
  readSidebarChildSessionsPrefs(win);
  let v2Verified = false;
  try {
    const v2Raw = st.getItem(PREFS_KEY);
    if (v2Raw) {
      const parsedV2 = JSON.parse(v2Raw);
      v2Verified = Boolean(parsedV2 && typeof parsedV2 === "object" && !Array.isArray(parsedV2));
    }
  } catch {
    v2Verified = false;
  }
  if (!v2Verified) {
    return { attempted: false, attempts: tracker.attempts, exhausted: tracker.exhausted };
  }

  let existingObj: Record<string, unknown> = {};
  let legacyCurrentlyDisabled = false;
  try {
    const raw = st.getItem(LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingObj = parsed as Record<string, unknown>;
        legacyCurrentlyDisabled = existingObj.enabled === false;
      }
    }
  } catch {
    existingObj = {};
  }

  if (legacyCurrentlyDisabled) {
    return { attempted: false, attempts: tracker.attempts, exhausted: tracker.exhausted };
  }

  if (tracker.attempts >= MAX_LEGACY_DISABLE_ATTEMPTS) {
    tracker.exhausted = true;
    return { attempted: false, attempts: tracker.attempts, exhausted: true };
  }

  tracker.attempts += 1;
  try {
    st.setItem(
      LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
      JSON.stringify({
        ...existingObj,
        enabled: false,
        [LEGACY_DISABLED_BY_V2_MARKER]: true,
      }),
    );
  } catch {
    // Ignore storage errors
  }
  try {
    if (typeof win.dispatchEvent === "function") {
      win.dispatchEvent(new CustomEvent(LEGACY_SIDEBAR_CHILD_SESSIONS_EVENT));
    }
  } catch {
    // Ignore event errors
  }
  return { attempted: true, attempts: tracker.attempts, exhausted: tracker.exhausted };
}

// ---------------------------------------------------------------------------
// Store snapshot (Paseo's zustand `useSessionStore`, found once through Metro)
// ---------------------------------------------------------------------------

interface SessionStoreLike {
  getState(): { sessions?: Record<string, Record<string, unknown>> };
  subscribe?(listener: () => void): () => void;
}

export interface StoreSnapshot {
  serverId: string;
  agents: ChildSessionAgent[];
  archivedWorkspaceIds: string[];
  pinnedWorkspaceIds: string[];
  workspaceTitles: Map<string, string>;
  /** Paseo's own `workspace.status` per workspace (live; what it draws on that row). */
  workspaceStatus: Map<string, string>;
}

let cachedStore: SessionStoreLike | null = null;
let cachedNavigateToAgent: ((input: { serverId: string; agentId: string; workspaceId?: string }) => unknown) | null = null;

/**
 * Paseo's own `navigateToAgent` (module `navigateToAgent`): opens the workspace and reveals the
 * agent's tab, reopening it when it was closed. It needs the real server id (`srv_...`); the
 * layout key is `<serverId>:<workspaceId>`, so a placeholder id opens the workspace with no tab.
 */
function resolveNativeNavigateToAgent(win: Window): typeof cachedNavigateToAgent {
  if (!cachedNavigateToAgent) {
    for (const mod of getMetroModuleList(win)) {
      const fn = mod?.isInitialized ? mod.publicModule?.exports?.navigateToAgent : null;
      if (typeof fn === "function") {
        cachedNavigateToAgent = fn;
        break;
      }
    }
  }
  return cachedNavigateToAgent;
}

export function hasNativeNavigation(win: Window): boolean {
  return Boolean(resolveNativeNavigateToAgent(win));
}

export function openAgentTab(
  target: { serverId: string; workspaceId: string; agentId: string },
  doc: Document,
  win: Window,
): boolean {
  const navigate = resolveNativeNavigateToAgent(win);
  if (navigate) {
    try {
      navigate({ serverId: target.serverId, agentId: target.agentId, workspaceId: target.workspaceId });
      return true;
    } catch {
      // Fall back to the shared lineage navigation below
    }
  }
  return navigateToLineageNode(
    { workspaceId: target.workspaceId, agentId: target.agentId, projectId: null, projectName: null },
    doc,
    win,
  );
}

export function findSessionStore(win?: Window | null): SessionStoreLike | null {
  if (cachedStore) return cachedStore;
  for (const mod of getMetroModuleList(win)) {
    const store = mod?.isInitialized ? mod.publicModule?.exports?.useSessionStore : null;
    if (store && typeof store.getState === "function") {
      cachedStore = store as SessionStoreLike;
      return cachedStore;
    }
  }
  return null;
}

function mapValues<T>(value: unknown): T[] {
  if (value instanceof Map) return Array.from(value.values()) as T[];
  if (value && typeof value === "object") return Object.values(value) as T[];
  return [];
}

export function snapshotSessionStore(store: SessionStoreLike | null): StoreSnapshot[] {
  if (!store) return [];
  const sessions = store.getState()?.sessions ?? {};
  return Object.entries(sessions).map(([serverId, session]) => {
    const agents = mapValues<Record<string, any>>(session.agents).map(
      (a): ChildSessionAgent => {
        const runtimeModel =
          typeof a.runtimeInfo?.model === "string" ? a.runtimeInfo.model.trim() : "";
        const directModel = typeof a.model === "string" ? a.model.trim() : "";
        const cfgModel =
          typeof a.config?.model === "string" ? a.config.model.trim() : "";
        return {
          id: String(a.id ?? ""),
          workspaceId: a.workspaceId ? String(a.workspaceId) : null,
          parentAgentId: typeof a.parentAgentId === "string" ? a.parentAgentId : null,
          labels: a.labels ?? null,
          archivedAt: a.archivedAt ?? null,
          title: typeof a.title === "string" ? a.title : null,
          status: typeof a.status === "string" ? a.status : null,
          // Native isAgentRunning also counts background work (a backgrounded shell, a subagent).
          running:
            a.turn?.phase === "open" ||
            (Number(a.backgroundWork?.runningCount ?? a.backgroundWork?.count ?? 0) || 0) > 0,
          requiresAttention: Boolean(a.requiresAttention),
          attentionReason: typeof a.attentionReason === "string" ? a.attentionReason : null,
          pendingPermissionCount: Array.isArray(a.pendingPermissions) ? a.pendingPermissions.length : 0,
          createdAt: a.createdAt ?? null,
          lastActivityAt: a.lastActivityAt ?? null,
          provider: typeof a.provider === "string" ? a.provider.trim() || null : null,
          model: runtimeModel || directModel || cfgModel || null,
        };
      },
    );
    const workspaces = mapValues<Record<string, any>>(session.workspaces);
    const workspaceTitles = new Map<string, string>();
    const archivedWorkspaceIds: string[] = [];
    const pinnedWorkspaceIds: string[] = [];
    const workspaceStatus = new Map<string, string>();
    for (const ws of workspaces) {
      const id = String(ws.id ?? "");
      if (!id) continue;
      if (typeof ws.status === "string") workspaceStatus.set(id, ws.status);
      const title = String(ws.title ?? "").trim() || (ws.name && ws.name !== "main" ? String(ws.name) : "");
      if (title) workspaceTitles.set(id, title);
      if (ws.pinnedAt) pinnedWorkspaceIds.push(id);
      if (ws.archivedAt && !ws.pinnedAt) archivedWorkspaceIds.push(id);
    }
    return { serverId, agents, archivedWorkspaceIds, pinnedWorkspaceIds, workspaceTitles, workspaceStatus };
  });
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function cssString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\a ")}"`;
}

function rowSelector(key: string): string {
  return `[data-testid=${cssString(`${ROW_PREFIX}${key}`)}]`;
}

/** `srv_x:wks_y` -> `{ serverId, workspaceId }`. */
export function parseRowKey(key: string): { serverId: string; workspaceId: string } | null {
  const idx = key.indexOf(":");
  if (idx <= 0 || idx === key.length - 1) return null;
  return { serverId: key.slice(0, idx), workspaceId: key.slice(idx + 1) };
}

/** The ancestor of `row` that is a direct child of its list container. */
function listItemOf(row: Element, list: Element): Element | null {
  let item: Element | null = row;
  while (item && item.parentElement !== list) item = item.parentElement;
  return item;
}

function relativeAge(ms: number | null, now: number): string {
  if (!ms) return "";
  const minutes = Math.max(0, Math.round((now - ms) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

// ---------------------------------------------------------------------------
// Stylesheet: list order, indent and connector for moved native rows, look of tab rows
// ---------------------------------------------------------------------------

interface ThemeColors {
  name: string;
  colorScheme?: "light" | "dark";
  fg: string;
  muted: string;
  extraMuted: string;
  border: string;
  hover: string;
  selected: string;
  surface0?: string;
  surfaceSidebar?: string;
  surface1?: string;
  surface2?: string;
  running: string;
  success?: string;
  warning: string;
  danger?: string;
  shadowMd?: string;
}

function themeColors(doc: Document, win: Window): ThemeColors {
  const t = resolveActivePaseoTheme(doc as never, win as never);
  return {
    name: t.name,
    colorScheme: t.colorScheme,
    fg: t.foreground,
    muted: t.foregroundMuted,
    extraMuted: t.foregroundExtraMuted,
    border: t.border,
    hover: t.surfaceSidebarHover,
    selected: t.surfaceSidebarSelected,
    surface0: t.surface0,
    surfaceSidebar: t.surfaceSidebar,
    surface1: t.surface1,
    surface2: t.surface2,
    running: t.statusDotRunning,
    success: t.statusSuccess,
    warning: t.statusWarning,
    danger: t.statusDanger,
    shadowMd: t.shadowMd,
  };
}

function baseCss(c: ThemeColors): string {
  const tab = `[data-testid="${TAB_ROW_TESTID}"]`;
  const sidebarBg = c.surfaceSidebar ?? c.hover;
  const surface2 = c.surface2 ?? c.hover;
  return [
    SIDEBAR_STYLE_MARKER_COMMENT,
    buildSidebarTreePrimitivesCss({
      name: c.name,
      foreground: c.fg,
      foregroundMuted: c.muted,
      foregroundExtraMuted: c.extraMuted,
      border: c.border,
      surfaceSidebar: sidebarBg,
      surfaceSidebarHover: c.hover,
      surfaceSidebarSelected: c.selected,
      surface2,
      statusDotRunning: c.running,
    }),
    `[data-testid="${TAB_BLOCK_TESTID}"]{display:flex;flex-direction:column;position:relative;container-type:inline-size;}`,
    `${tab} .pff-dot{flex:0 0 14px;display:flex;align-items:center;justify-content:center;}`,
    `${tab} .pff-dot::after{content:"";width:6px;height:6px;border-radius:50%;background:${c.extraMuted};}`,
    `${tab}[data-state="running"] .pff-dot::after{width:6px;height:6px;border:2px solid ${c.running};background:transparent;}`,
    `${tab}[data-state="attention"] .pff-dot::after{background:${c.warning};}`,
    `${tab}[data-more="true"]{color:${c.muted};font-size:12px;}`,
    `[data-testid="${MOVED_BRAND_BADGE_TESTID}"]{position:absolute;top:21px;z-index:2;display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:999px;background:${sidebarBg};box-shadow:0 0 0 1.5px ${sidebarBg};pointer-events:none;}`,
    // Compact model tag on moved native rows & top-level race contenders (sibling to host-owned row, fades on hover).
    `[data-testid="${MOVED_MODEL_TAG_TESTID}"]{position:absolute;right:32px;top:50%;transform:translateY(-50%);z-index:2;pointer-events:none;transition:opacity 100ms ease;box-shadow:-6px 0 6px -2px ${sidebarBg};}`,
    `[data-testid^="${ROW_PREFIX}"]:hover ~ [data-testid="${MOVED_MODEL_TAG_TESTID}"],[data-testid^="${ROW_PREFIX}"]:focus-within ~ [data-testid="${MOVED_MODEL_TAG_TESTID}"]{opacity:0;}`,
    // Group light: same geometry and colours as Paseo's own running StatusRing.
    `[data-testid="${GROUP_STATUS_TESTID}"]{position:absolute;z-index:3;box-sizing:border-box;width:14px;height:14px;border-radius:999px;display:flex;align-items:center;justify-content:center;pointer-events:none;background:${sidebarBg};}`,
    `[data-testid^="${ROW_PREFIX}"]:hover ~ [data-testid="${GROUP_STATUS_TESTID}"]{background:${c.hover};}`,
    // Paseo's own badge under the ring (static rule: no per-render stylesheet rewrite).
    `:has(> [data-testid="${GROUP_STATUS_TESTID}"]) > [data-testid^="${ROW_PREFIX}"] [data-testid="project-status-badge"]{visibility:hidden;}`,
    `[data-testid^="${ROW_PREFIX}"][aria-selected="true"] ~ [data-testid="${GROUP_STATUS_TESTID}"]{background:${c.selected};}`,
    `[data-testid="${GROUP_STATUS_TESTID}"] .pff-ring-track,[data-testid="${GROUP_STATUS_TESTID}"] .pff-ring-arc{position:absolute;box-sizing:border-box;width:12px;height:12px;border-radius:999px;border:1.5px solid ${c.running};}`,
    `[data-testid="${GROUP_STATUS_TESTID}"] .pff-ring-track{opacity:0.3;}`,
    `[data-testid="${GROUP_STATUS_TESTID}"] .pff-ring-arc{border-color:transparent;border-top-color:${c.running};opacity:0.9;}`,
    `[data-testid="${GROUP_STATUS_TESTID}"] .pff-ring-dot{width:6px;height:6px;border-radius:999px;background:${c.running};}`,
    // Per-parent collapse/expand toggle: sits on the second line (WorkspaceMetaRow wrapper) at the
    // right edge aligned with Paseo's project header chevrons, or on the right of the title line
    // clearing hover buttons when a row has no second line. Zero row-height change, >=24x24 hit target.
    `[data-pff-toggle-host="meta"]{position:relative !important;padding-right:42px !important;box-sizing:border-box !important;overflow:visible !important;}`,
    `[data-pff-toggle-host="meta"][data-pff-toggle-wide="1"]{padding-right:78px !important;}`,
    `[data-pff-toggle-host="meta"] > :not([data-testid="${COLLAPSE_TOGGLE_TESTID}"]){min-width:0 !important;overflow:hidden !important;}`,
    `[data-pff-toggle-host="title-fallback"]{position:relative !important;}`,
    `[data-pff-toggle-host="title-fallback"] > [data-testid^="sidebar-workspace-title-"]{padding-right:76px !important;box-sizing:border-box !important;}`,
    `[data-pff-toggle-host="title-fallback"][data-pff-toggle-wide="1"] > [data-testid^="sidebar-workspace-title-"]{padding-right:112px !important;}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"]{display:inline-flex;align-items:center;justify-content:flex-end;gap:2px;min-width:36px;height:24px;margin:0;padding:0 4px;border:none;border-radius:5px;background:transparent;color:${c.muted};font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;line-height:1;cursor:pointer;box-sizing:border-box;vertical-align:middle;white-space:nowrap;z-index:2;transition:background-color 100ms ease,color 100ms ease;}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"][data-pff-toggle-slot="meta"]{position:absolute;top:0;right:-4px;padding:0 4px 6px 4px;}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"][data-pff-toggle-slot="title-fallback"]{position:absolute;top:50%;right:54px;transform:translateY(-50%);}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"]:hover{background:${c.hover};color:${c.fg};}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"]:focus-visible{outline:1.5px solid ${c.fg};outline-offset:-1px;}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"][data-alert="permission"]{color:${c.warning};}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"][data-alert="failed"]{color:${c.danger ?? c.warning};}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"] .pff-toggle-chevron{width:12px;height:12px;flex:0 0 12px;display:block;}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"] .pff-toggle-count{display:inline-block;min-width:2ch;text-align:right;}`,
    `[data-testid="${COLLAPSE_TOGGLE_TESTID}"] .pff-toggle-alert{font-size:10px;font-weight:600;margin-right:2px;}`,
  ].join("\n");
}

function connectorCss(selector: string, depth: number, hasNext: boolean, c: ThemeColors): string {
  const x = CONNECTOR_X_PX + INDENT_PX * (depth - 1);
  const rules = [
    `${selector}{position:relative;padding-left:${INDENT_PX * depth}px;}`,
    `${selector}::before{content:"";position:absolute;left:${x}px;top:-1px;height:calc(50% + 1px);width:6px;border-left:1px solid ${c.border};border-bottom:1px solid ${c.border};border-bottom-left-radius:6px;pointer-events:none;}`,
  ];
  if (hasNext) {
    rules.push(
      `${selector}::after{content:"";position:absolute;left:${x}px;top:50%;bottom:0;border-left:1px solid ${c.border};pointer-events:none;}`,
    );
  }
  return rules.join("\n");
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

interface MovedWorkspaceBadgePlan {
  key: string;
  workspaceId: string;
  depth: number;
  row: TabChildRow;
  topLevelRace?: boolean;
}

interface TabBlockPlan {
  key: string;
  workspaceId: string;
  rows: TabChildRow[];
  hasMovedChildren: boolean;
  dismissedCount: number;
  dismissedAgentIds: string[];
}

export interface ParentTogglePlan {
  key: string;
  workspaceId: string;
  count: number;
  expanded: boolean;
  alertKind: HiddenSubsessionAlertKind;
  permissionCount: number;
  failedCount: number;
}

interface RenderResult {
  css: string;
  cssRules: number;
  nested: NestedWorkspaceStatus[];
  tabBlocks: TabBlockPlan[];
  movedBadges: MovedWorkspaceBadgePlan[];
  toggles: ParentTogglePlan[];
  collapsedParentCount: number;
  expandedParentCount: number;
}

export interface PlanSidebarLayoutOptions {
  /** Agent ids currently soft-cleared (after `reconcileDismissedChildren`). */
  dismissedAgentIds?: ReadonlySet<string>;
  /** Dismissed count per parent workspace id (for rendering footer restore bars). */
  dismissedCountByParentWs?: ReadonlyMap<string, number>;
  /** Exact soft-cleared agent ids per parent workspace id (for scoped Archive on restore row). */
  dismissedIdsByParentWs?: ReadonlyMap<string, string[]>;
  /** Top-level unnested race contenders whose native row still gets a compact model tag. */
  topLevelRaceBadges?: ReadonlyArray<MovedWorkspaceBadgePlan>;
  /** Per-parent expanded/collapsed choices persisted in localStorage. */
  collapseStore?: SidebarCollapseStateStore;
  /** Currently active workspace id (keeps a selected moved child visible while parent is collapsed). */
  activeWorkspaceId?: string | null;
  /** Pinned workspace ids (keeps pinned moved children visible while parent is collapsed). */
  pinnedWorkspaceIds?: ReadonlySet<string>;
}

/**
 * Builds the stylesheet for every list that holds a parent row and one of its child workspace
 * rows. Exported for tests: it reads only `querySelectorAll` / `parentElement` / `getAttribute`.
 */
export function planSidebarLayout(
  doc: Document,
  plans: Array<{ serverId: string; plan: ChildSessionPlan; titles: Map<string, string> }>,
  colors: ThemeColors,
  prefs: SidebarChildSessionsPrefs,
  suspendedListIds: ReadonlySet<string> = new Set(),
  layoutOpts: PlanSidebarLayoutOptions = {},
): RenderResult {
  const rules: string[] = [baseCss(colors)];
  const nested: NestedWorkspaceStatus[] = [];
  const tabBlocks: TabBlockPlan[] = [];
  const movedBadges: MovedWorkspaceBadgePlan[] = [];
  const toggles: ParentTogglePlan[] = [];
  const planByServer = new Map(plans.map((p) => [p.serverId, p]));
  const dismissedAgentIds = layoutOpts.dismissedAgentIds ?? new Set<string>();
  const dismissedCountByParentWs = layoutOpts.dismissedCountByParentWs ?? new Map<string, number>();
  const dismissedIdsByParentWs = layoutOpts.dismissedIdsByParentWs ?? new Map<string, string[]>();
  const collapseStore: SidebarCollapseStateStore = layoutOpts.collapseStore ?? {
    version: 1,
    entries: {},
  };
  const defaultState = normalizeSidebarChildDefaultState(prefs.defaultState);
  const activeWorkspaceId = layoutOpts.activeWorkspaceId ?? null;
  const pinnedWorkspaceIds = layoutOpts.pinnedWorkspaceIds ?? new Set<string>();

  const isParentExpanded = (parentKey: string): boolean =>
    resolveParentExpanded(collapseStore, parentKey, defaultState);

  const isMovedWorkspaceDismissed = (key: string): boolean => {
    if (dismissedAgentIds.size === 0) return false;
    const parsed = parseRowKey(key);
    const entry = parsed ? planByServer.get(parsed.serverId) : null;
    const link = parsed && entry ? entry.plan.childWorkspaces.get(parsed.workspaceId) : null;
    if (!link || link.linkRows.length === 0) return false;
    return link.linkRows.every((r) => dismissedAgentIds.has(r.agentId));
  };

  const parentKeyOf = (key: string): string | null => {
    const parsed = parseRowKey(key);
    const entry = parsed ? planByServer.get(parsed.serverId) : null;
    const link = parsed && entry ? entry.plan.childWorkspaces.get(parsed.workspaceId) : null;
    return link ? `${parsed!.serverId}:${link.parentWorkspaceId}` : null;
  };

  /** Child row keys whose native row was moved under the parent's (same list). */
  const placed = new Set<string>();
  /** Same-list moved row keys in a drag-suspended list (CSS order paused; never fall through to listed). */
  const suspendedMovedKeys = new Set<string>();
  /** Child row keys hidden via CSS rule because they are soft-cleared or their parent is collapsed. */
  const hiddenMovedKeys = new Set<string>();
  const rows = Array.from(doc.querySelectorAll(`[data-testid^="${ROW_PREFIX}"]`));
  const onScreen = new Set<string>();
  for (const r of rows) {
    const key = (r.getAttribute("data-testid") ?? "").slice(ROW_PREFIX.length);
    if (!key) continue;
    onScreen.add(key);
  }
  const lists = new Map<Element, Array<{ key: string; item: Element; row: Element }>>();
  for (const row of rows) {
    const key = (row.getAttribute("data-testid") ?? "").slice(ROW_PREFIX.length);
    const list = row.closest(LIST_SELECTOR);
    const item = list ? listItemOf(row, list) : null;
    if (!list || !item) continue;
    const entries = lists.get(list) ?? [];
    entries.push({ key, item, row });
    lists.set(list, entries);
  }

  const isMovedChildProtectedFromCollapse = (
    key: string,
    listId: string,
    rowEl?: Element | null,
  ): boolean => {
    if (listId === "sidebar-pinned-list") return true;
    const parsed = parseRowKey(key);
    if (parsed && pinnedWorkspaceIds.has(parsed.workspaceId)) return true;
    if (rowEl?.getAttribute("aria-selected") === "true") return true;
    if (parsed && activeWorkspaceId && parsed.workspaceId === activeWorkspaceId) return true;
    return false;
  };

  const isCollapsedByOnScreenAncestor = (key: string, present: ReadonlySet<string>): boolean => {
    let cur = parentKeyOf(key);
    const visited = new Set<string>([key]);
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      if (!present.has(cur)) return false;
      if (!isParentExpanded(cur)) return true;
      cur = parentKeyOf(cur);
    }
    return false;
  };

  const isMovedWorkspaceHidden = (
    key: string,
    listId: string,
    rowEl: Element | null | undefined,
    present: ReadonlySet<string>,
  ): boolean => {
    if (isMovedWorkspaceDismissed(key)) return true;
    if (
      isCollapsedByOnScreenAncestor(key, present) &&
      !isMovedChildProtectedFromCollapse(key, listId, rowEl)
    ) {
      return true;
    }
    return false;
  };

  lists.forEach((entries, list) => {
    const listId = list.getAttribute("data-testid") ?? "";
    const listSel = `[data-testid=${cssString(listId)}]`;
    const keys = entries.map((e) => e.key);
    const present = new Set(keys);
    const rowByKey = new Map(entries.map((e) => [e.key, e.row]));
    const movedHere = keys.filter((k) => {
      const parent = parentKeyOf(k);
      return parent !== null && present.has(parent);
    });
    if (suspendedListIds.has(listId)) {
      // During drag-reorder suspend only CSS `order` & indent rules; keep soft-cleared and
      // collapsed child rows hidden so they never flash back mid-drag, and record moved keys so
      // they do not fall through to `placement: "listed"` and duplicate under their parent.
      movedHere.forEach((key) => {
        suspendedMovedKeys.add(key);
        if (isMovedWorkspaceHidden(key, listId, rowByKey.get(key), present)) {
          hiddenMovedKeys.add(key);
          rules.push(`${listSel} > :has(${rowSelector(key)}){display:none !important;}`);
        }
      });
      return;
    }
    if (movedHere.length === 0) return;
    movedHere.forEach((key) => placed.add(key));
    const ordered = orderSidebarRows(keys, parentKeyOf);
    const itemOfKey = new Map(entries.map((e) => [e.key, e.item]));
    const children = Array.from(list.children);
    const rowItems = new Set(entries.map((e) => e.item));
    // Non-row children (a "New workspace" row, etc.) keep their DOM slot; row slots take `ordered`.
    let next = 0;
    children.forEach((child, index) => {
      if (rowItems.has(child)) {
        const key = ordered[next];
        next += 1;
        if (key && itemOfKey.has(key)) {
          rules.push(`${listSel} > :has(${rowSelector(key)}){order:${index};}`);
        }
      } else {
        rules.push(`${listSel} > :nth-child(${index + 1}):not(:has([data-testid^="${ROW_PREFIX}"])){order:${index};}`);
      }
    });
    const visibleOrdered = ordered.filter(
      (k) => !isMovedWorkspaceHidden(k, listId, rowByKey.get(k), present),
    );
    movedHere.forEach((key) => {
      if (isMovedWorkspaceHidden(key, listId, rowByKey.get(key), present)) {
        hiddenMovedKeys.add(key);
        rules.push(`${listSel} > :has(${rowSelector(key)}){display:none !important;}`);
        return;
      }
      const parsed = parseRowKey(key)!;
      const entry = planByServer.get(parsed.serverId)!;
      const depth = Math.max(1, childWorkspaceDepth(entry.plan, parsed.workspaceId));
      const pos = visibleOrdered.indexOf(key);
      const parentKey = parentKeyOf(key);
      const hasNext =
        pos >= 0 && visibleOrdered.slice(pos + 1).some((k) => parentKeyOf(k) === parentKey);
      rules.push(connectorCss(`${listSel} > :has(${rowSelector(key)})`, depth, hasNext, colors));
    });
  });

  let collapsedParentCount = 0;
  let expandedParentCount = 0;

  plans.forEach(({ serverId, plan, titles }) => {
    // Rows under each parent workspace row: its tab sub-sessions, then children whose own row
    // lives in another list and so cannot be moved under it.
    const blockRows = new Map<string, TabChildRow[]>();
    const movedChildrenByParentWs = new Map<
      string,
      Array<{ key: string; rows: TabChildRow[]; hidden: boolean }>
    >();

    if (prefs.tabChildren) {
      plan.tabChildren.forEach((tabRows, wsId) => {
        const visibleTabRows = tabRows.filter((r) => !dismissedAgentIds.has(r.agentId));
        if (visibleTabRows.length > 0) {
          blockRows.set(wsId, visibleTabRows);
        }
      });
    }
    plan.childWorkspaces.forEach((link, wsId) => {
      const key = `${serverId}:${wsId}`;
      const parentKey = `${serverId}:${link.parentWorkspaceId}`;
      const isSameListMoved = placed.has(key) || suspendedMovedKeys.has(key);
      const placement: NestedWorkspaceStatus["placement"] = isSameListMoved
        ? "moved"
        : onScreen.has(parentKey)
          ? "listed"
          : "hidden";
      if (isSameListMoved) {
        const activeLinkRows = link.linkRows.filter((r) => !dismissedAgentIds.has(r.agentId));
        if (activeLinkRows.length > 0) {
          const listForParent = movedChildrenByParentWs.get(link.parentWorkspaceId) ?? [];
          listForParent.push({
            key,
            rows: activeLinkRows,
            hidden: hiddenMovedKeys.has(key),
          });
          movedChildrenByParentWs.set(link.parentWorkspaceId, listForParent);
        }
      }
      if (placement === "listed") {
        const visibleListedRows = link.linkRows.filter((r) => !dismissedAgentIds.has(r.agentId));
        if (visibleListedRows.length > 0) {
          blockRows.set(link.parentWorkspaceId, [
            ...(blockRows.get(link.parentWorkspaceId) ?? []),
            ...visibleListedRows,
          ]);
        }
      }
      const primaryRow = link.linkRows[0];
      const brandComparison = primaryRow
        ? compareSessionBrands(
            { provider: primaryRow.provider, model: primaryRow.model },
            { provider: primaryRow.parentProvider, model: primaryRow.parentModel },
          )
        : null;
      const depth = childWorkspaceDepth(plan, wsId);
      if (placed.has(key) && primaryRow && !hiddenMovedKeys.has(key)) {
        movedBadges.push({
          key,
          workspaceId: wsId,
          depth: Math.max(1, depth),
          row: primaryRow,
        });
      }
      nested.push({
        workspaceId: wsId,
        parentWorkspaceId: link.parentWorkspaceId,
        title: titles.get(wsId) ?? wsId,
        parentTitle: titles.get(link.parentWorkspaceId) ?? link.parentWorkspaceId,
        depth,
        onScreen: placement !== "hidden" && !hiddenMovedKeys.has(key),
        via: [...new Set(link.links.map((l) => l.via))],
        placement,
        agentIds: link.links.map((l) => l.agentId),
        brand: brandComparison?.child.brand,
        modelSummary: brandComparison?.child.summary,
        differsFromParent: Boolean(
          brandComparison && (brandComparison.differsBrand || brandComparison.differsCompany),
        ),
      });
    });

    // Collect every parent workspace that has active sub-sessions (tab, listed, or moved) or dismissed items.
    const allParentWs = new Set<string>([
      ...blockRows.keys(),
      ...movedChildrenByParentWs.keys(),
    ]);
    dismissedCountByParentWs.forEach((count, parentWsId) => {
      if (count > 0 && onScreen.has(`${serverId}:${parentWsId}`)) {
        allParentWs.add(parentWsId);
      }
    });

    allParentWs.forEach((wsId) => {
      const key = `${serverId}:${wsId}`;
      const rowsForBlock = blockRows.get(wsId) ?? [];
      const movedChildren = movedChildrenByParentWs.get(wsId) ?? [];
      const dismissedCount = dismissedCountByParentWs.get(wsId) ?? 0;
      const activeSubsessionCount = rowsForBlock.length + movedChildren.length;
      if (activeSubsessionCount <= 0 && dismissedCount <= 0) return;

      const expanded = isParentExpanded(key);
      // Only sessions with active (non-cleared) sub-sessions get a collapse toggle and count.
      if (activeSubsessionCount > 0) {
        if (expanded) expandedParentCount += 1;
        else collapsedParentCount += 1;

        if (onScreen.has(key)) {
          let alertKind: HiddenSubsessionAlertKind = "none";
          let permissionCount = 0;
          let failedCount = 0;
          if (!expanded) {
            const hiddenRows: TabChildRow[] = [
              ...rowsForBlock,
              ...movedChildren.filter((m) => m.hidden).flatMap((m) => m.rows),
            ];
            const alert = classifyHiddenSubsessionAlert(hiddenRows);
            alertKind = alert.alertKind;
            permissionCount = alert.permissionCount;
            failedCount = alert.failedCount;
          }
          toggles.push({
            key,
            workspaceId: wsId,
            count: activeSubsessionCount,
            expanded,
            alertKind,
            permissionCount,
            failedCount,
          });
        }
      }

      // Collapsed parent: emit 0 tabBlocks (no sub-session rows, no "N more", no "restore",
      // and parent keeps its selected look because `activeTabBlock` will not match).
      if (!expanded) return;

      if (rowsForBlock.length === 0 && dismissedCount <= 0) return;
      const hasMovedChildren = [...plan.childWorkspaces.values()].some(
        (l) =>
          l.parentWorkspaceId === wsId &&
          placed.has(`${serverId}:${l.workspaceId}`) &&
          !hiddenMovedKeys.has(`${serverId}:${l.workspaceId}`),
      );
      tabBlocks.push({
        key,
        workspaceId: wsId,
        rows: rowsForBlock,
        hasMovedChildren,
        dismissedCount,
        dismissedAgentIds: dismissedIdsByParentWs.get(wsId) ?? [],
      });
    });
  });

  if (layoutOpts.topLevelRaceBadges?.length) {
    const seenKeys = new Set(movedBadges.map((m) => m.key));
    for (const item of layoutOpts.topLevelRaceBadges) {
      if (!seenKeys.has(item.key) && onScreen.has(item.key)) {
        movedBadges.push(item);
        seenKeys.add(item.key);
      }
    }
  }

  const css = rules.join("\n");
  return {
    css,
    cssRules: rules.length - 1,
    nested,
    tabBlocks,
    movedBadges,
    toggles,
    collapsedParentCount,
    expandedParentCount,
  };
}

function toIconTheme(colors: ThemeColors) {
  return {
    colorScheme: colors.colorScheme ?? (colors.name === "light" ? ("light" as const) : ("dark" as const)),
    foreground: colors.fg,
    foregroundMuted: colors.muted,
    foregroundExtraMuted: colors.extraMuted,
    border: colors.border,
    surfaceSidebar: colors.surfaceSidebar ?? colors.hover,
    surface1: colors.surface1 ?? colors.hover,
    surface2: colors.surface2 ?? colors.hover,
    statusDotRunning: colors.running,
    statusSuccess: colors.success ?? colors.running,
    statusWarning: colors.warning,
    statusDanger: colors.danger ?? colors.warning,
  };
}

function isRowClearable(row: TabChildRow): boolean {
  if (row.state === "running") return false;
  if (row.attentionReason === "permission") return false;
  return true;
}

function closeChildContextMenu(doc: Document): void {
  doc.getElementById(CHILD_CONTEXT_MENU_ID)?.remove();
}

function openChildRowContextMenu(
  doc: Document,
  win: Window,
  ev: MouseEvent,
  colors: ThemeColors,
  items: Array<{
    label: string;
    disabled?: boolean;
    onSelect: () => void;
  }>,
): void {
  closeChildContextMenu(doc);
  if (!doc.body || items.length === 0) return;

  const menu = doc.createElement("div");
  menu.id = CHILD_CONTEXT_MENU_ID;
  menu.setAttribute("role", "menu");
  menu.setAttribute("data-testid", CHILD_CONTEXT_MENU_ID);
  markOwned(menu, "sidebar-child-sessions:context-menu", CHILD_CONTEXT_MENU_ID);
  Object.assign(menu.style, {
    position: "fixed",
    left: `${Math.min(ev.clientX, Math.max(8, (win.innerWidth || 800) - 210))}px`,
    top: `${Math.min(ev.clientY, Math.max(8, (win.innerHeight || 600) - items.length * 30 - 16))}px`,
    zIndex: "2147483001",
    minWidth: "176px",
    padding: "4px",
    borderRadius: "8px",
    border: `1px solid ${colors.border}`,
    backgroundColor: colors.surface0 ?? colors.surface1 ?? colors.hover,
    boxShadow: colors.shadowMd ?? "0 4px 16px rgba(0, 0, 0, 0.14)",
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  });

  const cleanup = () => {
    closeChildContextMenu(doc);
    doc.removeEventListener("mousedown", onOutside, true);
    win.removeEventListener("keydown", onKey, true);
  };
  const onOutside = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) cleanup();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      cleanup();
    }
  };

  items.forEach((item) => {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    btn.disabled = Boolean(item.disabled);
    btn.textContent = item.label;
    Object.assign(btn.style, {
      display: "flex",
      alignItems: "center",
      width: "100%",
      padding: "5px 8px",
      border: "none",
      borderRadius: "5px",
      background: "transparent",
      color: item.disabled ? colors.extraMuted : colors.fg,
      fontSize: "12px",
      lineHeight: "16px",
      textAlign: "left",
      cursor: item.disabled ? "default" : "pointer",
      fontFamily: "inherit",
    });
    if (!item.disabled) {
      btn.addEventListener("mouseenter", () => {
        btn.style.backgroundColor = colors.hover;
      });
      btn.addEventListener("mouseleave", () => {
        btn.style.backgroundColor = "transparent";
      });
      btn.addEventListener("click", (clickEv) => {
        clickEv.preventDefault();
        clickEv.stopPropagation();
        cleanup();
        item.onSelect();
      });
    }
    menu.appendChild(btn);
  });

  doc.body.appendChild(menu);
  doc.addEventListener("mousedown", onOutside, true);
  win.addEventListener("keydown", onKey, true);
}

interface RenderTabBlockActions {
  zh: boolean;
  onClearOne: (child: TabChildRow, parentWorkspaceId: string) => void;
  onClearFinished: (rows: TabChildRow[], parentWorkspaceId: string) => void;
  onRestoreParent: (parentWorkspaceId: string) => void;
  onArchiveOne?: (child: TabChildRow, parentWorkspaceId: string) => void;
  onArchiveFinished?: (parentWorkspaceId: string, targetAgentIds?: string[]) => void;
  onOpenRace?: (raceId: string | null) => void;
}

function renderTabBlock(
  doc: Document,
  win: Window,
  block: TabBlockPlan,
  expanded: Set<string>,
  activeAgentId: string | null,
  colors: ThemeColors,
  modelIconsMode: SubsessionModelIconMode,
  modelBadgesMode: SubsessionModelBadgeMode,
  actions: RenderTabBlockActions,
  rerender: () => void,
): { shown: boolean; iconsRendered: number; badgesRendered: number; crossModelCount: number } {
  const row = doc.querySelector(rowSelector(block.key));
  const host = row?.parentElement;
  const existing = doc.querySelector<HTMLElement>(
    `[data-testid="${TAB_BLOCK_TESTID}"][${ROW_KEY_ATTR}=${cssString(block.key)}]`,
  );
  if (!row || !host) {
    existing?.remove();
    return { shown: false, iconsRendered: 0, badgesRendered: 0, crossModelCount: 0 };
  }
  const isOpen = expanded.has(block.key);
  const visible = isOpen ? block.rows : block.rows.slice(0, TAB_ROWS_VISIBLE);
  const hidden = block.rows.length - visible.length;
  const now = Date.now();
  const iconTheme = toIconTheme(colors);
  let crossModelCount = 0;
  let iconsRendered = 0;
  let badgesRendered = 0;
  block.rows.forEach((r) => {
    const cmp = compareSessionBrands(
      { provider: r.provider, model: r.model },
      { provider: r.parentProvider, model: r.parentModel },
    );
    if (cmp.differsBrand || cmp.differsCompany) crossModelCount += 1;
  });
  visible.forEach((r) => {
    const cmp = compareSessionBrands(
      { provider: r.provider, model: r.model },
      { provider: r.parentProvider, model: r.parentModel },
    );
    if (shouldShowModelBrandIcon(modelIconsMode, cmp)) iconsRendered += 1;
    if (shouldShowModelBadge(modelBadgesMode, cmp)) badgesRendered += 1;
  });

  const sig = computeTabBlockSignature({
    visibleRows: visible.map((r) => ({
      agentId: r.agentId,
      title: r.title,
      state: r.state,
      attentionReason: r.attentionReason,
      depth: r.depth,
      provider: r.provider,
      model: r.model,
      parentProvider: r.parentProvider,
      parentModel: r.parentModel,
      isRaceContender: r.isRaceContender,
      isTeamMember: r.isTeamMember,
      ageLabel: relativeAge(r.lastActivityMs, now),
    })),
    hiddenCount: hidden,
    isOpen,
    dismissedCount: block.dismissedCount,
    dismissedAgentIds: block.dismissedAgentIds,
    activeAgentId,
    hasMovedChildren: block.hasMovedChildren,
    themeName: colors.name,
    modelIconsMode,
    modelBadgesMode,
    zh: actions.zh,
    canArchive: Boolean(actions.onArchiveOne),
  });
  // Keep our block after the row (and after any other plugin block already placed there).
  let el = existing;
  if (!el || el.parentElement !== host) {
    existing?.remove();
    el = doc.createElement("div");
    el.className = "pff-tree-block";
    el.setAttribute("data-testid", TAB_BLOCK_TESTID);
    el.setAttribute(ROW_KEY_ATTR, block.key);
    el.setAttribute("role", "group");
    markOwned(el, "sidebar-child-sessions:tab-block", block.key);
    host.appendChild(el);
  }
  if (el.getAttribute("data-paseo-finder-owner") !== "sidebar-child-sessions:tab-block") {
    markOwned(el, "sidebar-child-sessions:tab-block", block.key);
  }
  if (!el.className.includes("pff-tree-block")) {
    el.className = "pff-tree-block";
  }
  if (el.getAttribute("data-sig") === sig) {
    return { shown: true, iconsRendered, badgesRendered, crossModelCount };
  }
  el.setAttribute("data-sig", sig);
  el.textContent = "";

  const hasMoreRow = hidden > 0 || (isOpen && block.rows.length > TAB_ROWS_VISIBLE);
  const hasRestoreRow = block.dismissedCount > 0;
  const total = visible.length + (hasMoreRow ? 1 : 0) + (hasRestoreRow ? 1 : 0);

  const addRow = (index: number, depth: number, build: (rowEl: HTMLDivElement) => void) => {
    const rowEl = doc.createElement("div");
    rowEl.className = "pff-row";
    rowEl.setAttribute("role", "button");
    rowEl.setAttribute("tabindex", "0");
    rowEl.setAttribute("data-testid", TAB_ROW_TESTID);
    rowEl.style.marginLeft = `${INDENT_PX * depth}px`;
    const isLast = index === total - 1;
    appendTreeConnectors(doc, rowEl, {
      hasNext: !isLast || block.hasMovedChildren,
      connectorLeftPx: CONNECTOR_X_PX - INDENT_PX,
    });
    build(rowEl);
    el!.appendChild(rowEl);
  };

  visible.forEach((child, index) => {
    addRow(index, child.depth, (rowEl) => {
      rowEl.setAttribute("data-agent-id", child.agentId);
      rowEl.setAttribute("data-state", child.state);
      const isActive = child.agentId === activeAgentId;
      rowEl.setAttribute("aria-current", isActive ? "true" : "false");
      const elsewhere = child.workspaceId !== block.workspaceId;
      if (elsewhere) rowEl.setAttribute("data-linked", "true");
      if (child.isRaceContender) rowEl.setAttribute("data-race-contender", "true");
      if (child.isTeamMember) rowEl.setAttribute("data-team-member", "true");

      const comparison = compareSessionBrands(
        { provider: child.provider, model: child.model },
        { provider: child.parentProvider, model: child.parentModel },
      );
      if (comparison.child.brand !== "unknown") {
        rowEl.setAttribute("data-brand", comparison.child.brand);
        rowEl.setAttribute(
          "data-brand-diff",
          comparison.differsBrand || comparison.differsCompany ? "true" : "false",
        );
      }

      const modelLine =
        comparison.child.brand !== "unknown"
          ? comparison.parent && (comparison.differsBrand || comparison.differsCompany)
            ? `${comparison.child.summary} (${actions.zh ? "父" : "parent"}: ${comparison.parent.summary})`
            : comparison.child.summary
          : "";
      const metaParts = [
        modelLine,
        elsewhere
          ? actions.zh
            ? "由此会话发起 · 位于其他列表"
            : "Started by this session · own row in another list"
          : actions.zh
            ? "由父会话发起"
            : "Started by parent session",
        `#${child.agentId.slice(0, 8)}`,
      ].filter(Boolean);
      rowEl.title = `${child.title}\n${metaParts.join(" · ")}`;

      const brandEl = createModelBrandIconElement({
        doc,
        comparison,
        mode: modelIconsMode,
        theme: iconTheme,
        sizePx: 13,
        statusPip: resolveModelBrandStatusPip({
          state: child.state,
          attentionReason: child.attentionReason,
          standbyRing: true,
        }),
        pipCutoutBg: isActive ? colors.selected : iconTheme.surfaceSidebar,
      });

      const leading =
        brandEl ??
        (() => {
          const dot = doc.createElement("span");
          dot.className = "pff-dot";
          return dot;
        })();

      const title = doc.createElement("span");
      title.className = "pff-title";
      title.textContent = child.title;

      const modelTag = createCompactModelTagElement(doc, {
        comparison,
        mode: modelBadgesMode,
        tokens: iconTheme,
        selected: isActive,
        win,
      });

      const tail = doc.createElement("span");
      tail.className = "pff-tail";
      const age = doc.createElement("span");
      age.className = "pff-age";
      age.textContent = relativeAge(child.lastActivityMs, now);
      tail.appendChild(age);

      const clearable = isRowClearable(child);
      if (clearable) {
        rowEl.setAttribute("data-clearable", "true");
        const clearBtn = createChildRowClearButton(doc, {
          zh: actions.zh,
          canClear: true,
          onClear: () => actions.onClearOne(child, block.workspaceId),
          onArchive: actions.onArchiveOne
            ? () => actions.onArchiveOne!(child, block.workspaceId)
            : undefined,
        });
        if (clearBtn) tail.appendChild(clearBtn);
      }

      rowEl.appendChild(leading);
      rowEl.appendChild(title);
      if (modelTag) rowEl.appendChild(modelTag);
      rowEl.appendChild(tail);

      bindAccessibleRowActivation(rowEl, (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const serverId = parseRowKey(block.key)?.serverId ?? "";
        openAgentTab(
          { serverId, workspaceId: child.workspaceId, agentId: child.agentId },
          doc,
          win,
        );
        win.setTimeout(rerender, 400);
      });

      rowEl.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const menuItems: Array<{ label: string; disabled?: boolean; onSelect: () => void }> = [
          {
            label: actions.zh ? "从视图清除" : "Clear from view",
            disabled: !clearable,
            onSelect: () => actions.onClearOne(child, block.workspaceId),
          },
        ];
        if (actions.onArchiveOne) {
          menuItems.push({
            label: actions.zh ? "在 Paseo 中归档" : "Archive in Paseo",
            disabled: !clearable,
            onSelect: () => actions.onArchiveOne!(child, block.workspaceId),
          });
        }
        if (child.isRaceContender && actions.onOpenRace) {
          menuItems.push({
            label: actions.zh ? "打开多模型赛马面板" : "Open Multi-Model Race",
            onSelect: () => actions.onOpenRace!(child.raceId ?? null),
          });
        }
        const finishedSiblings = block.rows.filter(isRowClearable);
        if (finishedSiblings.length > 0) {
          menuItems.push({
            label: actions.zh ? "清除已完成子会话" : "Clear finished",
            onSelect: () => actions.onClearFinished(finishedSiblings, block.workspaceId),
          });
          if (actions.onArchiveFinished) {
            menuItems.push({
              label: actions.zh ? "归档已完成子会话" : "Archive finished",
              onSelect: () => actions.onArchiveFinished!(block.workspaceId),
            });
          }
        }
        openChildRowContextMenu(doc, win, ev, colors, menuItems);
      });
    });
  });

  if (hasMoreRow) {
    addRow(visible.length, 1, (rowEl) => {
      rowEl.setAttribute("data-more", "true");
      const dot = doc.createElement("span");
      dot.className = "pff-dot";
      const label = doc.createElement("span");
      label.className = "pff-title";
      label.textContent = isOpen
        ? actions.zh
          ? "收起"
          : "Show fewer"
        : actions.zh
          ? `其余 ${hidden} 项`
          : `${hidden} more`;
      rowEl.append(dot, label);
      bindAccessibleRowActivation(rowEl, (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (isOpen) expanded.delete(block.key);
        else expanded.add(block.key);
        rerender();
      });
    });
  }

  if (hasRestoreRow) {
    const restoreRow = createClearedRestoreRow(doc, {
      count: block.dismissedCount,
      zh: actions.zh,
      indentPx: INDENT_PX,
      connectorLeftPx: CONNECTOR_X_PX - INDENT_PX,
      hasNext: block.hasMovedChildren,
      onRestore: () => actions.onRestoreParent(block.workspaceId),
      onArchive:
        actions.onArchiveFinished && block.dismissedAgentIds.length > 0
          ? () => actions.onArchiveFinished!(block.workspaceId, block.dismissedAgentIds)
          : undefined,
    });
    if (restoreRow) el.appendChild(restoreRow);
  }

  return { shown: true, iconsRendered, badgesRendered, crossModelCount };
}

/**
 * Render subtle corner brand badges and right-aligned compact model tags on moved native child
 * workspace rows (plus unnested top-level race contenders).
 * Mounted on `host = row.parentElement` (outside host-owned `row` tree) so host reconciliation,
 * `row.style.*`, and dnd-kit drag gestures stay untouched.
 */
function renderMovedWorkspaceOverlays(
  doc: Document,
  win: Window,
  movedBadges: MovedWorkspaceBadgePlan[],
  colors: ThemeColors,
  modelIconsMode: SubsessionModelIconMode,
  modelBadgesMode: SubsessionModelBadgeMode,
): { iconsRendered: number; badgesRendered: number } {
  const keepIcons = new Set<string>();
  const keepTags = new Set<string>();
  let iconsRendered = 0;
  let badgesRendered = 0;
  const iconTheme = toIconTheme(colors);

  movedBadges.forEach((item) => {
    const comparison = compareSessionBrands(
      { provider: item.row.provider, model: item.row.model },
      item.topLevelRace
        ? null
        : { provider: item.row.parentProvider, model: item.row.parentModel },
    );

    const row = doc.querySelector(rowSelector(item.key));
    const host = row?.parentElement;
    if (!row || !host) return;

    // 1. Corner brand icon badge (for nested moved rows with a distinct brand)
    const shouldBadgeIcon =
      !item.topLevelRace &&
      modelIconsMode !== "off" &&
      shouldShowModelBrandIcon("different", comparison);
    if (shouldBadgeIcon) {
      const sig = JSON.stringify([
        item.key,
        item.depth,
        comparison.child.brand,
        comparison.child.summary,
        colors.name,
        modelIconsMode,
      ]);
      let badge = doc.querySelector<HTMLElement>(
        `[data-testid="${MOVED_BRAND_BADGE_TESTID}"][${ROW_KEY_ATTR}=${cssString(item.key)}]`,
      );
      if (!badge || badge.parentElement !== host) {
        badge?.remove();
        badge = doc.createElement("span");
        badge.setAttribute("data-testid", MOVED_BRAND_BADGE_TESTID);
        badge.setAttribute(ROW_KEY_ATTR, item.key);
        badge.setAttribute("aria-hidden", "true");
        markOwned(badge, "sidebar-child-sessions:moved-brand", item.key);
        host.appendChild(badge);
      }
      keepIcons.add(item.key);
      iconsRendered += 1;
      if (badge.getAttribute("data-sig") !== sig) {
        badge.setAttribute("data-sig", sig);
        badge.setAttribute("data-brand", comparison.child.brand);
        badge.title = comparison.child.summary;
        badge.style.left = `${INDENT_PX * item.depth + 19}px`;
        badge.textContent = "";
        const icon = createModelBrandIconElement({
          doc,
          comparison,
          mode: "always",
          theme: iconTheme,
          sizePx: 10,
          alwaysEmphasize: true,
        });
        if (icon) badge.appendChild(icon);
      }
    }

    // 2. Right-aligned compact model tag (fades out on native row hover so hover actions stay accessible)
    const effectiveBadgeMode: SubsessionModelBadgeMode = item.topLevelRace
      ? modelBadgesMode === "off"
        ? "off"
        : "always"
      : modelBadgesMode;
    if (shouldShowModelBadge(effectiveBadgeMode, comparison)) {
      const isSelected = row.getAttribute("aria-selected") === "true";
      const tagSig = JSON.stringify([
        item.key,
        comparison.child.brand,
        comparison.child.compactModel,
        comparison.differsModel ? 1 : 0,
        isSelected ? 1 : 0,
        colors.name,
        effectiveBadgeMode,
      ]);
      let tagWrap = doc.querySelector<HTMLElement>(
        `[data-testid="${MOVED_MODEL_TAG_TESTID}"][${ROW_KEY_ATTR}=${cssString(item.key)}]`,
      );
      if (!tagWrap || tagWrap.parentElement !== host) {
        tagWrap?.remove();
        tagWrap = doc.createElement("span");
        tagWrap.setAttribute("data-testid", MOVED_MODEL_TAG_TESTID);
        tagWrap.setAttribute(ROW_KEY_ATTR, item.key);
        tagWrap.setAttribute("aria-hidden", "true");
        markOwned(tagWrap, "sidebar-child-sessions:moved-model-tag", item.key);
        host.appendChild(tagWrap);
      }
      keepTags.add(item.key);
      badgesRendered += 1;
      if (tagWrap.getAttribute("data-sig") !== tagSig) {
        tagWrap.setAttribute("data-sig", tagSig);
        tagWrap.textContent = "";
        const tag = createCompactModelTagElement(doc, {
          comparison,
          mode: effectiveBadgeMode,
          tokens: iconTheme,
          selected: isSelected,
          compact: true,
          win,
        });
        if (tag) tagWrap.appendChild(tag);
      }
    }
  });

  doc.querySelectorAll(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`).forEach((n) => {
    if (!keepIcons.has(n.getAttribute(ROW_KEY_ATTR) ?? "")) n.remove();
  });
  doc.querySelectorAll(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`).forEach((n) => {
    if (!keepTags.has(n.getAttribute(ROW_KEY_ATTR) ?? "")) n.remove();
  });
  return { iconsRendered, badgesRendered };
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

function hasMetaLineContent(metaWrap: Element): boolean {
  const kids = Array.from(metaWrap.children ?? []).filter(
    (c) => c.getAttribute("data-testid") !== COLLAPSE_TOGGLE_TESTID,
  );
  if (kids.length === 0) return false;
  const rect =
    typeof metaWrap.getBoundingClientRect === "function" ? metaWrap.getBoundingClientRect() : null;
  if (rect && rect.height === 0 && rect.width > 0) return false;
  return true;
}

/**
 * Finds the React-safe host for the collapse toggle inside a Paseo 0.21.5 workspace row:
 * - Preferred ("meta"): `workspaceContentColumn.children[1]` (the `WorkspaceMetaRow` second-line
 *   wrapper) when the row has a visible second line, placing the toggle at the right edge aligned
 *   with Paseo's project header chevrons while leaving all title start coordinates untouched.
 * - Fallback ("title-fallback"): `workspaceTitleRow` (`workspaceContentColumn.children[0]`) when
 *   the row has no second line, placed at a fixed offset clearing the right-edge hover buttons.
 */
function findToggleHost(row: Element): { host: Element; slot: "meta" | "title-fallback" } {
  const titleEl = row.querySelector?.('[data-testid^="sidebar-workspace-title-"]');
  let titleRow: Element | null = titleEl?.parentElement ?? null;
  let contentCol: Element | null = titleRow?.parentElement ?? null;
  if (!contentCol || contentCol === row || !isDescendantOf(row, contentCol)) {
    const content = row.firstElementChild;
    const rowMain = content?.firstElementChild;
    contentCol = rowMain && (rowMain.children?.length ?? 0) >= 2 ? (rowMain.children[1] ?? null) : null;
    titleRow = contentCol?.children?.[0] ?? null;
  }
  const metaWrap =
    contentCol && (contentCol.children?.length ?? 0) >= 2 ? (contentCol.children[1] ?? null) : null;
  if (metaWrap && isDescendantOf(row, metaWrap) && hasMetaLineContent(metaWrap)) {
    return { host: metaWrap, slot: "meta" };
  }
  if (titleRow && titleRow !== row && isDescendantOf(row, titleRow)) {
    return { host: titleRow, slot: "title-fallback" };
  }
  return { host: row, slot: "title-fallback" };
}

function clearToggleHostAttrs(el: Element | null | undefined): void {
  if (!el) return;
  el.removeAttribute?.("data-pff-toggle-host");
  el.removeAttribute?.("data-pff-toggle-wide");
}

function buildToggleChevronSvg(doc: Document, expanded: boolean): Element {
  const ns = "http://www.w3.org/2000/svg";
  const svg =
    typeof doc.createElementNS === "function"
      ? doc.createElementNS(ns, "svg")
      : doc.createElement("span");
  svg.setAttribute("class", "pff-toggle-chevron");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (typeof doc.createElementNS === "function") {
    const path = doc.createElementNS(ns, "path");
    path.setAttribute("d", expanded ? "M4 6l4 4 4-4" : "M6 4l4 4-4 4");
    svg.appendChild(path);
  } else {
    svg.textContent = expanded ? "v" : ">";
  }
  return svg;
}

function buildToggleAccessibleLabel(item: ParentTogglePlan, zh: boolean): string {
  const n = item.count;
  if (item.expanded) {
    return zh
      ? `折叠 ${n} 个子会话`
      : `Hide ${n} sub-session${n === 1 ? "" : "s"}`;
  }
  if (item.alertKind === "permission") {
    return zh
      ? `展开 ${n} 个子会话（${item.permissionCount} 个等待确认）`
      : `Show ${n} sub-session${n === 1 ? "" : "s"} (${item.permissionCount} waiting for permission)`;
  }
  if (item.alertKind === "failed") {
    return zh
      ? `展开 ${n} 个子会话（${item.failedCount} 个失败）`
      : `Show ${n} sub-session${n === 1 ? "" : "s"} (${item.failedCount} failed)`;
  }
  return zh
    ? `展开 ${n} 个子会话`
    : `Show ${n} sub-session${n === 1 ? "" : "s"}`;
}

function renderParentCollapseToggles(
  doc: Document,
  toggles: ParentTogglePlan[],
  zh: boolean,
  onToggle: (parentKey: string, nextExpanded: boolean) => void,
): number {
  const keep = new Set<string>();
  let shown = 0;

  const activeHosts = new Set<Element>();

  toggles.forEach((item) => {
    const row = doc.querySelector(rowSelector(item.key));
    if (!row) return;
    const { host, slot } = findToggleHost(row);
    let btn = doc.querySelector<HTMLButtonElement>(
      `[data-testid="${COLLAPSE_TOGGLE_TESTID}"][${ROW_KEY_ATTR}=${cssString(item.key)}]`,
    );
    if (!btn || btn.parentElement !== host) {
      const prevHost = btn?.parentElement ?? null;
      btn?.remove();
      if (prevHost && prevHost !== host) clearToggleHostAttrs(prevHost);
      btn = doc.createElement("button");
      btn.type = "button";
      btn.setAttribute("data-testid", COLLAPSE_TOGGLE_TESTID);
      btn.setAttribute(ROW_KEY_ATTR, item.key);
      markOwned(btn, "sidebar-child-sessions:toggle", item.key);

      const stopOnly = (ev: Event) => {
        ev.stopPropagation();
      };
      const triggerFromButton = (ev: Event) => {
        const targetBtn = ev.currentTarget as Element | null;
        const key = targetBtn?.getAttribute(ROW_KEY_ATTR) ?? "";
        const currentlyExpanded = targetBtn?.getAttribute("aria-expanded") === "true";
        if (key) onToggle(key, !currentlyExpanded);
      };
      btn.addEventListener("pointerdown", stopOnly);
      btn.addEventListener("mousedown", stopOnly);
      btn.addEventListener("touchstart", stopOnly);
      btn.addEventListener("pointerup", stopOnly);
      btn.addEventListener("mouseup", stopOnly);
      btn.addEventListener("focus", (ev) => {
        (ev.currentTarget as Element | null)?.removeAttribute?.("data-pff-space-blurred");
      });
      btn.addEventListener("blur", (ev) => {
        (ev.currentTarget as Element | null)?.setAttribute("data-pff-space-blurred", "1");
      });
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const targetBtn = ev.currentTarget as Element | null;
        const lastKeyAt = Number(targetBtn?.getAttribute("data-pff-last-key-toggle") ?? "0");
        // Ignore a trailing browser-synthesized keyboard click right after Enter/Space key handling.
        if (ev.detail === 0 && lastKeyAt > 0 && Date.now() - lastKeyAt < 120) return;
        triggerFromButton(ev);
      });
      btn.addEventListener("keydown", (ev) => {
        if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
        if (ev.key === "Enter") {
          ev.preventDefault();
          ev.stopPropagation();
          (ev.currentTarget as Element | null)?.setAttribute("data-pff-last-key-toggle", String(Date.now()));
          triggerFromButton(ev);
        } else if (ev.key === " " || ev.key === "Spacebar") {
          // When Paseo does not intercept Space keydown in capture, still suppress scroll / native click
          // here and let keyup perform the single toggle so both real Paseo and standalone DOM behave identically.
          ev.preventDefault();
          ev.stopPropagation();
        }
      });
      btn.addEventListener("keyup", (ev) => {
        if (ev.repeat || ev.metaKey || ev.ctrlKey || ev.altKey) return;
        if (ev.key !== " " && ev.key !== "Spacebar") return;
        const targetBtn = ev.currentTarget as Element | null;
        if (!targetBtn || doc.activeElement !== targetBtn) return;
        if (targetBtn.getAttribute("data-pff-space-blurred") === "1") return;
        ev.preventDefault();
        ev.stopPropagation();
        targetBtn.setAttribute("data-pff-last-key-toggle", String(Date.now()));
        triggerFromButton(ev);
      });
      host.appendChild(btn);
    }
    if (btn.getAttribute("data-paseo-finder-owner") !== "sidebar-child-sessions:toggle") {
      markOwned(btn, "sidebar-child-sessions:toggle", item.key);
    }
    if (btn.getAttribute("data-pff-toggle-slot") !== slot) {
      btn.setAttribute("data-pff-toggle-slot", slot);
    }
    if (host.getAttribute?.("data-pff-toggle-host") !== slot) {
      host.setAttribute?.("data-pff-toggle-host", slot);
    }
    const isWide = !item.expanded && item.alertKind !== "none";
    if (isWide) {
      if (host.getAttribute?.("data-pff-toggle-wide") !== "1") {
        host.setAttribute?.("data-pff-toggle-wide", "1");
      }
    } else if (host.getAttribute?.("data-pff-toggle-wide") != null) {
      host.removeAttribute?.("data-pff-toggle-wide");
    }
    activeHosts.add(host);

    const label = buildToggleAccessibleLabel(item, zh);
    const sig = JSON.stringify([
      item.count,
      item.expanded ? 1 : 0,
      item.alertKind,
      item.permissionCount,
      item.failedCount,
      zh ? 1 : 0,
    ]);
    if (btn.getAttribute("data-sig") !== sig) {
      btn.setAttribute("data-sig", sig);
      btn.setAttribute("aria-expanded", item.expanded ? "true" : "false");
      btn.setAttribute("aria-label", label);
      btn.setAttribute("data-alert", item.alertKind);
      btn.title = label;
      btn.textContent = "";
      if (!item.expanded && item.alertKind !== "none") {
        const alertSpan = doc.createElement("span");
        alertSpan.className = "pff-toggle-alert";
        alertSpan.textContent =
          item.alertKind === "permission"
            ? zh
              ? "待确认"
              : "perm"
            : zh
              ? "失败"
              : "failed";
        btn.appendChild(alertSpan);
      }
      const countSpan = doc.createElement("span");
      countSpan.className = "pff-toggle-count";
      countSpan.textContent = item.count > 99 ? "99+" : String(item.count);
      btn.appendChild(countSpan);
      btn.appendChild(buildToggleChevronSvg(doc, item.expanded));
    }
    keep.add(item.key);
    shown += 1;
  });

  doc.querySelectorAll(`[data-testid="${COLLAPSE_TOGGLE_TESTID}"]`).forEach((n) => {
    if (!keep.has(n.getAttribute(ROW_KEY_ATTR) ?? "")) {
      const parent = n.parentElement;
      n.remove();
      if (parent && !activeHosts.has(parent)) clearToggleHostAttrs(parent);
    }
  });
  doc.querySelectorAll("[data-pff-toggle-host]").forEach((h) => {
    if (!activeHosts.has(h)) clearToggleHostAttrs(h);
  });
  return shown;
}

interface GroupLightPlan {
  key: string;
  rollup: GroupStatusRollup;
  titles: string[];
}

/**
 * Draw the running ring over each parent row in `items`, centred where Paseo draws its own status
 * badge (14 px frame, right/bottom -5 px of the project icon box). Mounted on `row.parentElement`,
 * outside React's row tree, like the moved-row brand badges; a `:has()` rule in `baseCss` hides
 * the native badge underneath. Returns the row keys it drew on.
 */
function renderGroupStatusLights(doc: Document, items: GroupLightPlan[]): Set<string> {
  const shown = new Set<string>();
  const reduceMotion = doc.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  for (const item of items) {
    const row = doc.querySelector<HTMLElement>(rowSelector(item.key));
    const host = row?.parentElement;
    const box = row?.querySelector('[data-testid^="sidebar-row-project-icon-"]')?.firstElementChild;
    const boxRect = box?.getBoundingClientRect();
    if (!row || !host || !boxRect || (!boxRect.width && !boxRect.height)) continue;
    const nativeRect = row.querySelector('[data-testid="project-status-badge"]')?.getBoundingClientRect();
    const cx = nativeRect?.width ? nativeRect.left + nativeRect.width / 2 : boxRect.right - 2;
    const cy = nativeRect?.height ? nativeRect.top + nativeRect.height / 2 : boxRect.bottom - 2;
    let el = doc.querySelector<HTMLElement>(
      `[data-testid="${GROUP_STATUS_TESTID}"][${ROW_KEY_ATTR}=${cssString(item.key)}]`,
    );
    if (!el || el.parentElement !== host) {
      el?.remove();
      el = doc.createElement("span");
      el.setAttribute("data-testid", GROUP_STATUS_TESTID);
      el.setAttribute(ROW_KEY_ATTR, item.key);
      el.setAttribute("data-state", "running");
      el.setAttribute("role", "status");
      markOwned(el, "sidebar-child-sessions:group-status", item.key);
      const track = doc.createElement("span");
      track.className = "pff-ring-track";
      const arc = doc.createElement("span");
      arc.className = "pff-ring-arc";
      const dot = doc.createElement("span");
      dot.className = "pff-ring-dot";
      el.append(track, arc, dot);
      host.appendChild(el);
      if (!reduceMotion && typeof arc.animate === "function") {
        const spin = arc.animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], {
          duration: STATUS_RING_PERIOD_MS,
          easing: "linear",
          iterations: Number.POSITIVE_INFINITY,
        });
        spin.startTime = 0; // Paseo starts its rings at 0 too, so all rings turn in step.
      }
    }
    const n = item.rollup.runningAgentIds.length;
    const ariaLabel = `${n} sub-session${n === 1 ? "" : "s"} working: ${item.titles.join(", ")}`;
    if (el.getAttribute("aria-label") !== ariaLabel) {
      el.setAttribute("aria-label", ariaLabel);
    }
    const hostRect = host.getBoundingClientRect();
    const left = `${Math.round(cx - hostRect.left - host.clientLeft - 7)}px`;
    const top = `${Math.round(cy - hostRect.top - host.clientTop - 7)}px`;
    if (el.style.left !== left) el.style.left = left;
    if (el.style.top !== top) el.style.top = top;
    shown.add(item.key);
  }
  doc.querySelectorAll(`[data-testid="${GROUP_STATUS_TESTID}"]`).forEach((n) => {
    if (!shown.has(n.getAttribute(ROW_KEY_ATTR) ?? "")) n.remove();
  });
  return shown;
}

/**
 * What this window's sidebar shows for sub-sessions, read off the DOM it just drew (rows, rings,
 * Paseo's own badge on each parent row) plus the store records the rows were drawn from.
 */
export function buildSidebarLightsReport(
  doc: Document,
  parentKeys: Iterable<string>,
  titles: (workspaceId: string) => string,
  agentById: Map<string, ChildSessionAgent>,
  workspaceStatus: ReadonlyMap<string, string> = new Map(),
): Omit<SidebarLightsReport, "instanceId" | "loadedAt" | "userAgent"> {
  const rows = Array.from(
    doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"] [data-testid="${TAB_ROW_TESTID}"][data-agent-id]`),
  ).map((row) => ({
    agentId: row.getAttribute("data-agent-id") ?? "",
    title: (row.querySelector(".pff-title")?.textContent ?? "").slice(0, 80),
    state: row.getAttribute("data-state") ?? "",
    pip: row.querySelector("[data-brand-pip]")?.getAttribute("data-brand-pip") ?? "none",
  }));
  const parents = Array.from(new Set(parentKeys))
    .map((key) => {
      const row = doc.querySelector(rowSelector(key));
      if (!row) return null;
      const workspaceId = parseRowKey(key)?.workspaceId ?? key;
      return {
        workspaceId,
        title: titles(workspaceId).slice(0, 80),
        nativeBadge: row.querySelector('[data-testid="project-status-badge"]')?.getAttribute("aria-label") ?? null,
        ring: Boolean(
          row.parentElement?.querySelector(`:scope > [data-testid="${GROUP_STATUS_TESTID}"]`),
        ),
      };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null);
  const agents = rows.map((r) => {
    const a = agentById.get(r.agentId);
    return {
      agentId: r.agentId,
      status: a?.status ?? null,
      turn: a ? (a.running ? "open" : "idle") : null,
      attention: a?.requiresAttention ? a.attentionReason ?? "unspecified" : null,
      workspaceStatus: a?.workspaceId ? workspaceStatus.get(a.workspaceId) ?? null : null,
    };
  });
  return { rules: SIDEBAR_LIGHT_RULES, rows, parents, agents };
}

export interface SidebarChildSessionsOptions {
  /** Called with what the sidebar shows whenever that changes (and once on the first render). */
  onLights?: (report: SidebarLightsReport) => void;
  /** Real Paseo archive RPC (`finder.manage_child_sessions`) for Option+Click / Archive actions. */
  manageChildSessions?: (
    input: RpcInput<typeof manageChildSessionsRpc>,
  ) => Promise<RpcOutput<typeof manageChildSessionsRpc>>;
  getLocale?: () => string | undefined;
  showToast?: (message: string, opts?: { variant?: "info" | "success" | "error" }) => void;
  openRacePanel?: (raceId?: string | null) => void;
  /** Explicit window override (`null` disables on mobile Hermes). */
  win?: Window | null;
  /** Optional injected store for deterministic DOM tests. */
  storeOverride?: SessionStoreLike | null;
  /** Getter for "Stand down when an older copy conflicts" preference (default true). */
  getStandDownOnConflict?: () => boolean;
  /** Getter for window-leader legacy peer detection (default false). */
  getLegacyPeerDetected?: () => boolean;
}

/**
 * Positive-only detection of an older copy's sidebar DOM writes:
 * 1. Legacy `<style id="paseo-finder-sidebar-child-sessions-style">` exists without this
 *    version's marker comment (or our v2 style was overwritten without the marker).
 * 2. A legacy `[data-testid="paseo-finder-sidebar-child-rows"]` block exists in the DOM,
 *    or a v2 block contains legacy `<button>` rows / non-p2 `data-sig`.
 * Missing styles, blocks, or badges are NEVER legacy fingerprints.
 */
export function detectSidebarLegacyFingerprint(doc: Document): string | null {
  const legacyStyle = doc.getElementById(LEGACY_STYLE_ID);
  if (legacyStyle && hasLegacyStyleFingerprint(legacyStyle.textContent ?? "")) {
    return "legacy-style";
  }
  const v2Style = doc.getElementById(STYLE_ID);
  if (v2Style && hasLegacyStyleFingerprint(v2Style.textContent ?? "")) {
    return "legacy-style";
  }
  const legacyBlocks = doc.querySelectorAll(`[data-testid="${LEGACY_TAB_BLOCK_TESTID}"]`);
  for (let i = 0; i < legacyBlocks.length; i += 1) {
    const block = legacyBlocks[i];
    if (!block) continue;
    if (block.querySelector(`button[data-testid="${LEGACY_TAB_ROW_TESTID}"]`)) {
      return "legacy-block-button";
    }
    const sig = block.getAttribute("data-sig");
    if (sig !== null && !isCurrentTabBlockSigFormat(sig)) {
      return "legacy-block-sig";
    }
    return "legacy-block";
  }
  const v2Blocks = doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`);
  for (let i = 0; i < v2Blocks.length; i += 1) {
    const block = v2Blocks[i];
    if (!block) continue;
    if (
      block.querySelector(`button[data-testid="${TAB_ROW_TESTID}"]`) ||
      block.querySelector(`button[data-testid="${LEGACY_TAB_ROW_TESTID}"]`)
    ) {
      return "legacy-block-button";
    }
    const sig = block.getAttribute("data-sig");
    if (sig !== null && !isCurrentTabBlockSigFormat(sig)) {
      return "legacy-block-sig";
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

interface Handle {
  (): void;
  renderNow(): void;
  resumeNow(): void;
}

let activeHandle: Handle | null = null;
let activeStoreOverride: SessionStoreLike | null = null;
let lastStatus: SidebarChildSessionsStatus | null = null;
let lastKnownParentKeys: string[] = [];

export { MAX_SIDEBAR_COLLAPSE_ENTRIES };

export function installSidebarChildSessions(
  docOverride?: Document | null,
  options: SidebarChildSessionsOptions = {},
): Handle {
  const resolvedWin = resolveExplicitWebWindow<Window>(
    options.win !== undefined ? options.win : docOverride?.defaultView ?? undefined,
  );
  const doc = docOverride ?? resolvedWin?.document ?? null;
  const win = resolvedWin;
  const noop = Object.assign(() => {}, { renderNow: () => {}, resumeNow: () => {} });
  if (!doc || !doc.body || !win) return noop;

  let timer = 0;
  let touchTimer = 0;
  let suspendWatchdogTimer = 0;
  let resumeCheckInterval: VisibilityAwareIntervalHandle | null = null;
  let disposed = false;
  let unsubscribe: (() => void) | null = null;
  const expanded = new Set<string>();
  let pointerState: PointerSuspendState = createPointerSuspendState();
  let conflictState: SidebarConflictState = createSidebarConflictState();
  let hasWrittenSinceActive = false;
  const instanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const loadedAt = new Date().toISOString();
  let lastLightsSig = "";

  const isZh = () => isChineseLocale(options.getLocale?.() ?? win.navigator?.language);
  const isStandDownEnabled = () => options.getStandDownOnConflict?.() ?? true;
  const isLegacyPeerDetected = () => options.getLegacyPeerDetected?.() ?? false;

  const stopResumeCheckInterval = () => {
    if (resumeCheckInterval) {
      resumeCheckInterval.stop();
      resumeCheckInterval = null;
    }
  };

  const isSidebarOwnedNode = (el: Element): boolean =>
    (el.getAttribute("data-paseo-finder-owner") ?? "").startsWith("sidebar-child-sessions:");

  const removeStandDownOverlays = () => {
    const v2Style = doc.getElementById(STYLE_ID);
    if (v2Style && isSidebarOwnedNode(v2Style) && !hasLegacyStyleFingerprint(v2Style.textContent ?? "")) {
      v2Style.remove();
    }
    doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`).forEach((n) => {
      if (
        isSidebarOwnedNode(n) &&
        isCurrentTabBlockSigFormat(n.getAttribute("data-sig")) &&
        !n.querySelector(`button[data-testid="${TAB_ROW_TESTID}"]`)
      ) {
        n.remove();
      }
    });
    doc.querySelectorAll(`[data-testid="${COLLAPSE_TOGGLE_TESTID}"]`).forEach((n) => {
      if (isSidebarOwnedNode(n)) {
        const parent = n.parentElement;
        n.remove();
        clearToggleHostAttrs(parent);
      }
    });
    doc.querySelectorAll(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`).forEach((n) => {
      if (isSidebarOwnedNode(n)) n.remove();
    });
    doc.querySelectorAll(`[data-testid="${GROUP_STATUS_TESTID}"]`).forEach((n) => {
      if (isSidebarOwnedNode(n)) n.remove();
    });
    doc.querySelectorAll(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`).forEach((n) => {
      if (isSidebarOwnedNode(n)) n.remove();
    });
  };

  const checkPassiveResume = () => {
    if (disposed || conflictState.mode !== "stood-down") {
      stopResumeCheckInterval();
      return;
    }
    const fp = detectSidebarLegacyFingerprint(doc);
    if (fp !== null || isLegacyPeerDetected()) {
      tryDisableLegacyCopy(win);
    }
    const res = evaluateSidebarConflictStep({
      state: conflictState,
      nowMs: Date.now(),
      hasWrittenSinceActive: false,
      fingerprintReason: fp,
      legacyPeerDetected: isLegacyPeerDetected(),
      standDownEnabled: isStandDownEnabled(),
    });
    conflictState = res.state;
    if (res.resumed) {
      stopResumeCheckInterval();
      hasWrittenSinceActive = false;
      recordFlap(
        {
          module: "sidebar-child-sessions",
          surface: "sidebar",
          kind: "resume",
          writer: "self",
          trigger: isStandDownEnabled() ? "quiet-resume" : "stand-down-disabled",
          detail: isStandDownEnabled()
            ? "no legacy fingerprint for 5s"
            : "stand-down preference disabled",
        },
        win,
      );
      render();
    }
  };

  const startResumeCheckInterval = () => {
    if (disposed || resumeCheckInterval) return;
    resumeCheckInterval = createVisibilityAwareInterval(
      "sidebar-child-sessions:conflict-resume",
      checkPassiveResume,
      1_000,
      { doc, win },
    );
  };

  const resumeNow = () => {
    if (disposed || conflictState.mode !== "stood-down") return;
    const res = evaluateSidebarConflictStep({
      state: conflictState,
      nowMs: Date.now(),
      hasWrittenSinceActive: false,
      fingerprintReason: null,
      legacyPeerDetected: isLegacyPeerDetected(),
      standDownEnabled: isStandDownEnabled(),
      forceResume: true,
    });
    conflictState = res.state;
    stopResumeCheckInterval();
    hasWrittenSinceActive = false;
    recordFlap(
      {
        module: "sidebar-child-sessions",
        surface: "sidebar",
        kind: "resume",
        writer: "self",
        trigger: "manual",
        detail: "manual resumeNow",
      },
      win,
    );
    render();
  };

  const styleEl = (): HTMLStyleElement => {
    let el = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
    if (!el) {
      el = doc.createElement("style");
      el.id = STYLE_ID;
      markOwned(el, "sidebar-child-sessions:style", STYLE_ID);
      doc.head.appendChild(el);
    } else if (el.getAttribute("data-paseo-finder-owner") !== "sidebar-child-sessions:style") {
      markOwned(el, "sidebar-child-sessions:style", STYLE_ID);
    }
    return el;
  };

  const clear = () => {
    closeChildContextMenu(doc);
    if (conflictState.mode === "stood-down") {
      const style = doc.getElementById(STYLE_ID);
      if (style && !hasLegacyStyleFingerprint(style.textContent ?? "")) {
        style.remove();
      }
      doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`).forEach((n) => {
        if (
          isCurrentTabBlockSigFormat(n.getAttribute("data-sig")) &&
          !n.querySelector(`button[data-testid="${TAB_ROW_TESTID}"]`)
        ) {
          n.remove();
        }
      });
      doc.querySelectorAll(`[data-testid="${COLLAPSE_TOGGLE_TESTID}"]`).forEach((n) => {
        if (isSidebarOwnedNode(n)) {
          const parent = n.parentElement;
          n.remove();
          clearToggleHostAttrs(parent);
        }
      });
      doc.querySelectorAll(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`).forEach((n) => {
        if (isSidebarOwnedNode(n)) n.remove();
      });
      doc.querySelectorAll(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`).forEach((n) => {
        if (isSidebarOwnedNode(n)) n.remove();
      });
      doc.querySelectorAll(`[data-testid="${GROUP_STATUS_TESTID}"]`).forEach((n) => {
        if (isSidebarOwnedNode(n)) n.remove();
      });
    } else {
      doc.getElementById(STYLE_ID)?.remove();
      doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`).forEach((n) => n.remove());
      doc.querySelectorAll(`[data-testid="${COLLAPSE_TOGGLE_TESTID}"]`).forEach((n) => {
        const parent = n.parentElement;
        n.remove();
        clearToggleHostAttrs(parent);
      });
      doc.querySelectorAll("[data-pff-toggle-host]").forEach((h) => clearToggleHostAttrs(h));
      doc.querySelectorAll(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`).forEach((n) => n.remove());
      doc.querySelectorAll(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`).forEach((n) => n.remove());
      doc.querySelectorAll(`[data-testid="${GROUP_STATUS_TESTID}"]`).forEach((n) => n.remove());
    }
    hasWrittenSinceActive = false;
  };

  const runArchiveOne = (child: TabChildRow, parentWorkspaceId: string) => {
    const rpc = options.manageChildSessions;
    if (!rpc) return;
    const zh = isZh();
    void rpc({
      action: "archive_one",
      targetAgentId: child.agentId,
      targetWorkspaceId: child.workspaceId,
      parentAgentId: child.parentAgentId,
      parentWorkspaceId,
      includeTeamMembers: true,
    })
      .then((res) => {
        if (res.ok && res.archived.length > 0) {
          restoreDismissedChildrenInStore(win, { ids: [child.agentId] });
          options.showToast?.(
            zh ? `已归档 ${child.title}` : `Archived ${child.title}`,
            { variant: "success" },
          );
        } else {
          options.showToast?.(
            res.summary || (zh ? "未归档该子会话" : "Child session was not archived"),
            { variant: res.ok ? "info" : "error" },
          );
        }
        render();
      })
      .catch((err) => {
        options.showToast?.(err instanceof Error ? err.message : String(err), { variant: "error" });
      });
  };

  const runArchiveFinished = (parentWorkspaceId: string, targetAgentIds?: string[]) => {
    const rpc = options.manageChildSessions;
    if (!rpc) return;
    const zh = isZh();
    const scopedPayload = {
      action: "archive_finished" as const,
      parentWorkspaceId,
      ...(targetAgentIds && targetAgentIds.length > 0 ? { targetAgentIds } : {}),
    };
    void rpc({ ...scopedPayload, dryRun: true })
      .then((planRes) => {
        if (!planRes.ok) {
          options.showToast?.(
            planRes.summary || (zh ? "预演归档失败" : "Archive dry-run failed"),
            { variant: "error" },
          );
          return null;
        }
        if (planRes.archived.length === 0) {
          const skipReasons = Array.from(new Set(planRes.skipped.map((s) => s.reason))).join(", ");
          options.showToast?.(
            skipReasons
              ? zh
                ? `未归档任何子会话（已跳过：${skipReasons}）`
                : `No child sessions eligible to archive (skipped: ${skipReasons})`
              : planRes.summary || (zh ? "没有可归档的已完成子会话" : "No finished child sessions to archive"),
            { variant: "info" },
          );
          return null;
        }
        const previewNames = planRes.archived
          .slice(0, 4)
          .map((a) => `${a.title} [${a.mode}]`)
          .join("\n• ");
        const moreLine =
          planRes.archived.length > 4
            ? zh
              ? `\n…及其他 ${planRes.archived.length - 4} 项`
              : `\n…and ${planRes.archived.length - 4} more`
            : "";
        const skipLine =
          planRes.skipped.length > 0
            ? zh
              ? `\n\n将跳过 ${planRes.skipped.length} 项（运行中 / 未读 / 受保护）。`
              : `\n\n${planRes.skipped.length} item(s) will be skipped (running / unread / protected).`
            : "";
        const confirmMsg = zh
          ? `确认在 Paseo 中归档以下 ${planRes.archived.length} 项子会话？\n• ${previewNames}${moreLine}${skipLine}`
          : `Archive ${planRes.archived.length} child session(s) in Paseo?\n• ${previewNames}${moreLine}${skipLine}`;
        // Fail closed when host confirmation UI is unavailable (N3): never archive unconfirmed.
        if (typeof win.confirm !== "function") {
          options.showToast?.(
            zh
              ? "当前窗口不支持确认弹窗，已取消真实归档"
              : "Confirmation dialog unavailable; archive cancelled",
            { variant: "error" },
          );
          return null;
        }
        if (!win.confirm(confirmMsg)) {
          return null;
        }
        // Pin exact IDs returned by the confirmed dry-run plan to prevent TOCTOU drift (N4).
        const confirmedIds = planRes.archived.map((item) => item.agentId);
        return rpc({
          action: "archive_finished",
          parentWorkspaceId,
          targetAgentIds: confirmedIds,
          dryRun: false,
        });
      })
      .then((res) => {
        if (!res) return;
        if (res.ok && res.archived.length > 0) {
          restoreDismissedChildrenInStore(win, {
            ids: res.archived.map((a) => a.agentId),
          });
        }
        options.showToast?.(
          res.summary ||
            (zh
              ? `已归档 ${res.archived.length} 项子会话`
              : `Archived ${res.archived.length} child session(s)`),
          { variant: res.ok ? "success" : "error" },
        );
        render();
      })
      .catch((err) => {
        options.showToast?.(err instanceof Error ? err.message : String(err), { variant: "error" });
      });
  };

  const render = () => {
    if (timer) win.clearTimeout(timer);
    timer = 0;
    if (disposed) return;
    const started = Date.now();
    const prefs = readSidebarChildSessionsPrefs(win);
    const modelIconsMode = normalizeSubsessionModelIconMode(prefs.modelIcons);
    const modelBadgesMode = normalizeSubsessionModelBadgeMode(prefs.modelBadges);
    const includeRaceContenders = prefs.includeRaceContenders !== false;
    const store = options.storeOverride ?? findSessionStore(win);
    if (store && !unsubscribe && typeof store.subscribe === "function") {
      unsubscribe = store.subscribe(schedule);
    }
    if (!prefs.enabled) {
      stopResumeCheckInterval();
      clear();
      conflictState = createSidebarConflictState();
      const legacyTracker = getLegacyDisableTracker(win);
      publish(
        {
          prefs,
          installed: true,
          storeFound: Boolean(store),
          renderedAt: new Date().toISOString(),
          nested: [],
          tabRows: [],
          skipped: [],
          cssRules: 0,
          renderMs: Date.now() - started,
          suspendedList: null,
          nativeNavigation: hasNativeNavigation(win),
          crossModelCount: 0,
          modelIconsShown: 0,
          modelBadgesMode,
          modelBadgesShown: 0,
          clearedCount: 0,
          teamProtectedCount: 0,
          raceNestedCount: 0,
          conflict: { mode: "active", since: null, reason: null, sightings: 0, lastSightingAt: null },
          collapsedParentCount: 0,
          expandedParentCount: 0,
          togglesOnScreen: 0,
          blocksOnScreen: 0,
          legacySwitchOff: readLegacySwitchOffState(win),
          legacyDisableAttempts: legacyTracker.attempts,
          legacyDisableExhausted: legacyTracker.exhausted,
        },
        win,
      );
      return;
    }
    const snapshots = snapshotSessionStore(store);
    const titleOf = new Map<string, string>();
    const plans = snapshots.map((s) => {
      for (const a of s.agents) if (a.title) titleOf.set(a.id, a.title);
      return {
        serverId: s.serverId,
        plan: planChildSessions(s.agents, {
          serverId: s.serverId,
          archivedWorkspaceIds: s.archivedWorkspaceIds,
          includeColleagues: prefs.colleagues,
          includeRaceContenders,
          workspaceStatus: s.workspaceStatus,
        }),
        titles: s.workspaceTitles,
      };
    });

    const currentRoute = extractCurrentWorkspaceAndAgent(doc, win);
    const activeAgentId = currentRoute.agentId;
    const activeWorkspaceId = currentRoute.workspaceId;

    // Reconcile soft-cleared Paseo child sessions against live store items (auto re-attach & GC).
    const liveChildItems: Array<{
      id: string;
      parentWorkspaceId: string;
      state: string;
      attentionReason: string | null;
      lastActivityMs: number | null;
      isActiveWorkspace: boolean;
    }> = [];
    const allLiveAgentIds = new Set<string>();
    const knownParentWorkspaceIds = new Set<string>();
    let teamProtectedCount = 0;
    let raceNestedCount = 0;

    snapshots.forEach((snap, idx) => {
      const plan = plans[idx]!.plan;
      const archivedWsSet = new Set(snap.archivedWorkspaceIds);
      snap.agents.forEach((a) => {
        if (!a.id || a.archivedAt) return;
        if (a.workspaceId && archivedWsSet.has(a.workspaceId)) return;
        allLiveAgentIds.add(a.id);
        if (a.workspaceId) knownParentWorkspaceIds.add(a.workspaceId);
      });
      plan.tabChildren.forEach((rowsForWs, parentWsId) => {
        rowsForWs.forEach((r) => {
          if (r.isTeamMember) teamProtectedCount += 1;
          if (r.isRaceContender) raceNestedCount += 1;
          liveChildItems.push({
            id: r.agentId,
            parentWorkspaceId: parentWsId,
            state: r.state,
            attentionReason: r.attentionReason ?? null,
            lastActivityMs: r.lastActivityMs,
            isActiveWorkspace: r.agentId === activeAgentId,
          });
        });
      });
      plan.childWorkspaces.forEach((link) => {
        link.linkRows.forEach((r) => {
          if (r.isTeamMember) teamProtectedCount += 1;
          if (r.isRaceContender) raceNestedCount += 1;
          liveChildItems.push({
            id: r.agentId,
            parentWorkspaceId: link.parentWorkspaceId,
            state: r.state,
            attentionReason: r.attentionReason ?? null,
            lastActivityMs: r.lastActivityMs,
            isActiveWorkspace:
              r.agentId === activeAgentId || link.workspaceId === activeWorkspaceId,
          });
        });
      });
    });

    const dismissedState = readDismissedChildrenState(win);
    const paseoOnlyEntries: Record<string, DismissedChildEntry> = {};
    Object.values(dismissedState.entries).forEach((entry) => {
      if (entry.kind === "paseo-child") paseoOnlyEntries[entry.id] = entry;
    });
    const reconciled = reconcileDismissedChildren(
      { version: 1, entries: paseoOnlyEntries },
      liveChildItems,
      {
        knownParentWorkspaceIds:
          knownParentWorkspaceIds.size > 0 ? knownParentWorkspaceIds : undefined,
        allLiveIds: snapshots.length > 0 ? allLiveAgentIds : undefined,
      },
    );
    if (reconciled.changed) {
      const mergedEntries: Record<string, DismissedChildEntry> = {};
      Object.values(dismissedState.entries).forEach((entry) => {
        if (entry.kind !== "paseo-child") {
          mergedEntries[entry.id] = entry;
        }
      });
      Object.values(reconciled.nextState.entries).forEach((entry) => {
        mergedEntries[entry.id] = entry;
      });
      writeDismissedChildrenState(
        win,
        { version: 1, entries: mergedEntries },
        { emitEvent: false },
      );
    }

    const dismissedAgentIds = new Set<string>(reconciled.dismissed.map((d) => d.item.id));
    const dismissedCountByParentWs = new Map<string, number>();
    const dismissedIdsByParentWs = new Map<string, string[]>();
    reconciled.dismissed.forEach((d) => {
      const parentWs = d.item.parentWorkspaceId || d.entry.parentWorkspaceId;
      if (!parentWs) return;
      dismissedCountByParentWs.set(parentWs, (dismissedCountByParentWs.get(parentWs) ?? 0) + 1);
      const list = dismissedIdsByParentWs.get(parentWs) ?? [];
      list.push(d.item.id);
      dismissedIdsByParentWs.set(parentWs, list);
    });

    // Collect top-level unnested race contenders (e.g. launched from `/new`) so their native rows
    // also get compact model badges.
    const topLevelRaceBadges: MovedWorkspaceBadgePlan[] = [];
    snapshots.forEach((snap, idx) => {
      const plan = plans[idx]!.plan;
      const archivedWsSet = new Set(snap.archivedWorkspaceIds);
      const seenWs = new Set<string>();
      snap.agents.forEach((a) => {
        if (!a.id || a.archivedAt || !a.workspaceId || archivedWsSet.has(a.workspaceId)) return;
        if (plan.childWorkspaces.has(a.workspaceId) || seenWs.has(a.workspaceId)) return;
        const meta = childRowMeta(a);
        if (!meta.isRaceContender) return;
        seenWs.add(a.workspaceId);
        topLevelRaceBadges.push({
          key: `${snap.serverId}:${a.workspaceId}`,
          workspaceId: a.workspaceId,
          depth: 0,
          topLevelRace: true,
          row: {
            agentId: a.id,
            parentAgentId: "",
            via: "race-parent",
            workspaceId: a.workspaceId,
            depth: 0,
            title: a.title || a.id.slice(0, 8),
            state: a.running ? "running" : a.requiresAttention ? "attention" : "idle",
            attentionReason:
              a.attentionReason === "finished" ||
              a.attentionReason === "error" ||
              a.attentionReason === "permission"
                ? a.attentionReason
                : null,
            lastActivityMs: null,
            provider: a.provider ?? null,
            model: a.model ?? null,
            ...meta,
          },
        });
      });
    });

    const pinnedWorkspaceIds = new Set<string>(
      snapshots.flatMap((s) => s.pinnedWorkspaceIds),
    );
    const collapseStore = readSidebarCollapseState(win);
    const colors = themeColors(doc, win);
    const layout = planSidebarLayout(
      doc,
      plans,
      colors,
      prefs,
      pointerState.suspendedList ? new Set([pointerState.suspendedList]) : new Set(),
      {
        dismissedAgentIds,
        dismissedCountByParentWs,
        dismissedIdsByParentWs,
        topLevelRaceBadges,
        collapseStore,
        activeWorkspaceId,
        pinnedWorkspaceIds,
      },
    );
    lastKnownParentKeys = layout.toggles.map((t) => t.key);

    const nowMs = Date.now();
    const standDownEnabled = isStandDownEnabled();
    const legacyPeerDetected = isLegacyPeerDetected();
    const legacyFingerprint = detectSidebarLegacyFingerprint(doc);
    let legacyTracker = getLegacyDisableTracker(win);
    if (legacyPeerDetected || legacyFingerprint !== null) {
      tryDisableLegacyCopy(win);
      legacyTracker = getLegacyDisableTracker(win);
    }

    // Unified module conflict evaluation (T-196 Wave 3, D1–D3):
    // Positive legacy fingerprints only; all sidebar surfaces stop and resume together; zero write probes.
    const conflictStep = evaluateSidebarConflictStep({
      state: conflictState,
      nowMs,
      hasWrittenSinceActive,
      fingerprintReason: legacyFingerprint,
      legacyPeerDetected,
      standDownEnabled,
    });
    conflictState = conflictStep.state;

    if (conflictStep.enteredStandDown) {
      hasWrittenSinceActive = false;
      recordFlap(
        {
          module: "sidebar-child-sessions",
          surface: "sidebar",
          kind: "stand-down",
          writer: "legacy",
          trigger: "conflict-governor",
          detail: conflictStep.snapshot.reason ?? "legacy fingerprint",
        },
        win,
      );
      removeStandDownOverlays();
      startResumeCheckInterval();
    } else if (conflictStep.resumed) {
      stopResumeCheckInterval();
      hasWrittenSinceActive = false;
      recordFlap(
        {
          module: "sidebar-child-sessions",
          surface: "sidebar",
          kind: "resume",
          writer: "self",
          trigger: standDownEnabled ? "quiet-resume" : "stand-down-disabled",
          detail: standDownEnabled
            ? "no legacy fingerprint for 5s"
            : "stand-down preference disabled",
        },
        win,
      );
    }

    if (conflictStep.recordLegacyOverwriteFlap) {
      recordFlap(
        {
          module: "sidebar-child-sessions",
          surface: "sidebar",
          kind: "foreign-overwrite",
          writer: "legacy",
          trigger: standDownEnabled ? "below-threshold-overwrite" : "stand-down-disabled",
          detail: legacyFingerprint ?? "legacy fingerprint",
        },
        win,
      );
    }

    if (!conflictStep.shouldWrite) {
      // Stood down: read-only, write nothing to any sidebar surface.
      publish(
        {
          prefs,
          installed: true,
          storeFound: Boolean(store),
          renderedAt: new Date().toISOString(),
          nested: layout.nested,
          tabRows: layout.tabBlocks.map((block) => {
            const ws = plans.find((p) => block.key.startsWith(`${p.serverId}:`));
            return {
              workspaceId: block.workspaceId,
              title: ws?.titles.get(block.workspaceId) ?? block.workspaceId,
              count: block.rows.length,
              onScreen: false,
              crossModelCount: 0,
            };
          }),
          skipped: plans.flatMap((p) =>
            p.plan.skipped.map((s) => ({ ...s, title: titleOf.get(s.agentId) ?? s.agentId.slice(0, 8) })),
          ),
          cssRules: 0,
          renderMs: Date.now() - started,
          suspendedList: pointerState.suspendedList,
          nativeNavigation: hasNativeNavigation(win),
          crossModelCount: 0,
          modelIconsShown: 0,
          modelBadgesMode,
          modelBadgesShown: 0,
          clearedCount: reconciled.dismissed.length,
          teamProtectedCount,
          raceNestedCount,
          groupLights: [],
          conflict: conflictStep.snapshot,
          collapsedParentCount: layout.collapsedParentCount,
          expandedParentCount: layout.expandedParentCount,
          togglesOnScreen: 0,
          blocksOnScreen: 0,
          legacySwitchOff: readLegacySwitchOffState(win),
          legacyDisableAttempts: legacyTracker.attempts,
          legacyDisableExhausted: legacyTracker.exhausted,
        },
        win,
      );
      return;
    }

    // A tab sub-session is the selected session: let only its row look selected, as Claude does.
    const activeTabBlock = activeAgentId
      ? layout.tabBlocks.find((b) => b.rows.some((r) => r.agentId === activeAgentId))
      : undefined;
    const css = activeTabBlock
      ? `${layout.css}\n${rowSelector(activeTabBlock.key)}[aria-selected="true"]{background-color:transparent !important;}`
      : layout.css;
    const style = styleEl();
    if (style.textContent !== css) style.textContent = css;

    const blockActions: RenderTabBlockActions = {
      zh: isZh(),
      onClearOne: (child, parentWorkspaceId) => {
        const nowClearMs = Date.now();
        dismissChildren(win, [
          {
            id: child.agentId,
            parentWorkspaceId,
            kind: "paseo-child",
            title: child.title,
            clearedAtMs: nowClearMs,
            lastActivityAtClearMs: child.lastActivityMs ?? nowClearMs,
          },
        ]);
        render();
      },
      onClearFinished: (rowsToClear, parentWorkspaceId) => {
        const nowClearMs = Date.now();
        dismissChildren(
          win,
          rowsToClear.map((child) => ({
            id: child.agentId,
            parentWorkspaceId,
            kind: "paseo-child" as const,
            title: child.title,
            clearedAtMs: nowClearMs,
            lastActivityAtClearMs: child.lastActivityMs ?? nowClearMs,
          })),
        );
        render();
      },
      onRestoreParent: (parentWorkspaceId) => {
        restoreDismissedChildrenInStore(win, {
          parentWorkspaceId,
          kind: "paseo-child",
        });
        render();
      },
      onArchiveOne: options.manageChildSessions ? runArchiveOne : undefined,
      onArchiveFinished: options.manageChildSessions ? runArchiveFinished : undefined,
      onOpenRace: options.openRacePanel,
    };

    const keep = new Set<string>();
    const tabRows: SidebarChildSessionsStatus["tabRows"] = [];
    let modelIconsShown = 0;
    let modelBadgesShown = 0;
    let tabCrossModelCount = 0;
    layout.tabBlocks.forEach((block) => {
      const res = renderTabBlock(
        doc,
        win,
        block,
        expanded,
        activeAgentId,
        colors,
        modelIconsMode,
        modelBadgesMode,
        blockActions,
        render,
      );
      if (res.shown) {
        keep.add(block.key);
        modelIconsShown += res.iconsRendered;
        modelBadgesShown += res.badgesRendered;
      }
      tabCrossModelCount += res.crossModelCount;
      const ws = plans.find((p) => block.key.startsWith(`${p.serverId}:`));
      tabRows.push({
        workspaceId: block.workspaceId,
        title: ws?.titles.get(block.workspaceId) ?? block.workspaceId,
        count: block.rows.length,
        onScreen: res.shown,
        crossModelCount: res.crossModelCount,
      });
    });
    doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`).forEach((n) => {
      if (!keep.has(n.getAttribute(ROW_KEY_ATTR) ?? "")) n.remove();
    });
    const togglesOnScreen = renderParentCollapseToggles(
      doc,
      layout.toggles,
      isZh(),
      (parentKey, nextExpanded) => {
        setSidebarParentExpanded(parentKey, nextExpanded, win);
        render();
      },
    );
    const movedOverlayStats = renderMovedWorkspaceOverlays(
      doc,
      win,
      layout.movedBadges,
      colors,
      modelIconsMode,
      modelBadgesMode,
    );
    modelIconsShown += movedOverlayStats.iconsRendered;
    modelBadgesShown += movedOverlayStats.badgesRendered;

    const groupPlans: GroupLightPlan[] = snapshots.flatMap((snap, i) =>
      planGroupStatusRollups(plans[i]!.plan, snap.agents, snap.workspaceStatus).map((rollup) => ({
        key: `${snap.serverId}:${rollup.workspaceId}`,
        rollup,
        titles: rollup.runningAgentIds.map((id) => titleOf.get(id) ?? id.slice(0, 8)),
      })),
    );
    const groupShown = renderGroupStatusLights(doc, groupPlans);
    hasWrittenSinceActive = true;
    if (options.onLights) {
      const agentById = new Map(snapshots.flatMap((snap) => snap.agents.map((a) => [a.id, a] as const)));
      const titleOfWs = (ws: string) =>
        plans.map((p) => p.titles.get(ws)).find(Boolean) ?? ws;
      const lights = buildSidebarLightsReport(
        doc,
        [...layout.tabBlocks.map((b) => b.key), ...groupPlans.map((g) => g.key)],
        titleOfWs,
        agentById,
        new Map(snapshots.flatMap((snap) => [...snap.workspaceStatus])),
      );
      const sig = sidebarLightsSignature(lights);
      if (sig !== lastLightsSig) {
        lastLightsSig = sig;
        try {
          options.onLights({
            ...lights,
            instanceId,
            loadedAt,
            userAgent: (win.navigator?.userAgent ?? "").slice(0, 200),
          });
        } catch {
          // Reporting is observability only; never break the sidebar for it.
        }
      }
    }
    const movedCrossModelCount = layout.nested.filter(
      (n) => n.placement !== "listed" && n.differsFromParent,
    ).length;

    publish(
      {
        prefs,
        installed: true,
        storeFound: Boolean(store),
        renderedAt: new Date().toISOString(),
        nested: layout.nested,
        tabRows,
        skipped: plans.flatMap((p) => p.plan.skipped.map((s) => ({ ...s, title: titleOf.get(s.agentId) ?? s.agentId.slice(0, 8) }))),
        cssRules: layout.cssRules,
        renderMs: Date.now() - started,
        suspendedList: pointerState.suspendedList,
        nativeNavigation: hasNativeNavigation(win),
        crossModelCount: tabCrossModelCount + movedCrossModelCount,
        modelIconsShown,
        modelBadgesMode,
        modelBadgesShown,
        clearedCount: reconciled.dismissed.length,
        teamProtectedCount,
        raceNestedCount,
        groupLights: groupPlans.map((g) => ({
          workspaceId: g.rollup.workspaceId,
          title: plans.find((p) => g.key.startsWith(`${p.serverId}:`))?.titles.get(g.rollup.workspaceId) ?? g.rollup.workspaceId,
          ownBucket: g.rollup.ownBucket,
          running: g.rollup.runningAgentIds.length,
          shown: groupShown.has(g.key),
        })),
        conflict: conflictStep.snapshot,
        collapsedParentCount: layout.collapsedParentCount,
        expandedParentCount: layout.expandedParentCount,
        togglesOnScreen,
        blocksOnScreen: keep.size,
        legacySwitchOff: readLegacySwitchOffState(win),
        legacyDisableAttempts: legacyTracker.attempts,
        legacyDisableExhausted: legacyTracker.exhausted,
      },
      win,
    );
  };

  const schedule = () => {
    if (!timer && !disposed) timer = win.setTimeout(render, RENDER_THROTTLE_MS) as unknown as number;
  };

  const isOwnBlock = (n: Node) => {
    const tid = (n as Element).getAttribute?.("data-testid");
    return (
      tid === TAB_BLOCK_TESTID ||
      tid === COLLAPSE_TOGGLE_TESTID ||
      tid === MOVED_BRAND_BADGE_TESTID ||
      tid === MOVED_MODEL_TAG_TESTID ||
      tid === GROUP_STATUS_TESTID ||
      tid === CHILD_CONTEXT_MENU_ID
    );
  };
  const isOwnedSidebarNode = (n: Node): boolean => {
    if ((n as Element).nodeType !== 1) return false;
    const el = n as Element;
    const tid = el.getAttribute?.("data-testid");
    if (tid === CHILD_CONTEXT_MENU_ID) return false;
    if (
      tid === TAB_BLOCK_TESTID ||
      tid === COLLAPSE_TOGGLE_TESTID ||
      tid === MOVED_BRAND_BADGE_TESTID ||
      tid === MOVED_MODEL_TAG_TESTID ||
      tid === GROUP_STATUS_TESTID
    ) {
      return true;
    }
    const owner = el.getAttribute?.("data-paseo-finder-owner") ?? "";
    return owner.startsWith("sidebar-child-sessions:") && owner !== "sidebar-child-sessions:context-menu";
  };
  const containsOwnedSidebarNode = (n: Node): boolean => {
    if (isOwnedSidebarNode(n)) return true;
    const el = n as Element;
    if (el.nodeType !== 1 || typeof el.querySelector !== "function") return false;
    return Boolean(
      el.querySelector(
        `[data-testid="${TAB_BLOCK_TESTID}"],[data-testid="${COLLAPSE_TOGGLE_TESTID}"],[data-testid="${MOVED_BRAND_BADGE_TESTID}"],[data-testid="${MOVED_MODEL_TAG_TESTID}"],[data-testid="${GROUP_STATUS_TESTID}"],[data-paseo-finder-owner^="sidebar-child-sessions:"]`,
      ),
    );
  };
  const removesOwnedSidebarNode = (m: DomMutationRecordLike): boolean =>
    (!m.type || m.type === "childList") &&
    Array.from(m.removedNodes ?? []).some((n) => containsOwnedSidebarNode(n as Node));
  const QUIET_REGIONS = SIDEBAR_QUIET_REGIONS;
  const touchesList = (m: DomMutationRecordLike) =>
    (!m.type || m.type === "childList") &&
    ((m.target as Element | null)?.matches?.(LIST_SELECTOR) ||
      Array.from(m.addedNodes ?? []).some(
        (n) =>
          (n as Node).nodeType === 1 &&
          ((n as Element).matches(LIST_SELECTOR) || Boolean((n as Element).querySelector(LIST_SELECTOR))),
      ));
  const domSub = subscribeDomMutations(
    "sidebar-child-sessions",
    (ctx) => {
      if (conflictState.mode === "stood-down") {
        // Strictly read-only while stood down; check passive resume on delivered mutations.
        checkPassiveResume();
        return;
      }
      if (ctx.fromVisibilityCatchup || ctx.truncated) {
        schedule();
        return;
      }
      const relevant = ctx.records.filter(
        (m) => !(m.target as Element | null)?.closest?.(QUIET_REGIONS),
      );
      // A sidebar list gained/lost/reordered items, or an owned overlay/block was removed:
      // re-render in this frame (before paint) instead of waiting for the 300 ms throttle (I5/RB-H4).
      if (relevant.some(touchesList) || relevant.some(removesOwnedSidebarNode)) {
        render();
        return;
      }
      // Our own tab rows mutate the sidebar too; skip those so a render cannot trigger itself,
      // unless a legacy copy overwrote the inside of our block with legacy-shaped rows/sigs.
      const hasLegacyInsideOwned = detectSidebarLegacyFingerprint(doc) !== null;
      const foreign = relevant.some((m) => {
        if (
          (m.target as Element | null)?.closest?.(
            `[data-testid="${TAB_BLOCK_TESTID}"],[data-testid="${COLLAPSE_TOGGLE_TESTID}"],[data-testid="${MOVED_BRAND_BADGE_TESTID}"],[data-testid="${MOVED_MODEL_TAG_TESTID}"],[data-testid="${GROUP_STATUS_TESTID}"],[data-testid="${CHILD_CONTEXT_MENU_ID}"]`,
          )
        ) {
          return hasLegacyInsideOwned;
        }
        const touched = [
          ...Array.from(m.addedNodes ?? []),
          ...Array.from(m.removedNodes ?? []),
        ] as Node[];
        return touched.length === 0 || !touched.every(isOwnBlock);
      });
      if (foreign) schedule();
    },
    {
      doc,
      win,
      childListOnly: true,
      ignoreSelectors: QUIET_REGIONS,
      deliverOwnedMutations: true,
    },
  );
  const onSidebarChildSessionsEvent = (ev: Event) => {
    const detail = (
      ev as CustomEvent<{ source?: string; renderedBySync?: boolean } | null>
    )?.detail;
    if (detail?.source === "status") return;
    if (detail?.source === "prefs" && detail.renderedBySync) return;
    schedule();
  };
  win.addEventListener("popstate", schedule);
  win.addEventListener(DISMISSED_CHILDREN_CHANGED_EVENT, render);
  win.addEventListener(SIDEBAR_CHILD_SESSIONS_EVENT, onSidebarChildSessionsEvent);
  win.addEventListener(COLLAPSE_STATE_EVENT, render);

  const applyPointerResult = (res: ReturnType<typeof evaluatePointerSuspendTransition>) => {
    pointerState = res.state;
    if (res.clearTouchTimer && touchTimer) {
      win.clearTimeout(touchTimer);
      touchTimer = 0;
    }
    if (res.startTouchTimerForListId) {
      const targetListId = res.startTouchTimerForListId;
      touchTimer = win.setTimeout(() => {
        touchTimer = 0;
        applyPointerResult(
          evaluatePointerSuspendTransition(
            pointerState,
            { type: "touch-hold", listId: targetListId },
            DRAG_START_PX,
          ),
        );
      }, SIDEBAR_TOUCH_HOLD_MS) as unknown as number;
    }
    if (res.clearWatchdog && suspendWatchdogTimer) {
      win.clearTimeout(suspendWatchdogTimer);
      suspendWatchdogTimer = 0;
    }
    if (res.startWatchdog) {
      if (suspendWatchdogTimer) win.clearTimeout(suspendWatchdogTimer);
      suspendWatchdogTimer = win.setTimeout(() => {
        suspendWatchdogTimer = 0;
        applyPointerResult(
          evaluatePointerSuspendTransition(pointerState, { type: "watchdog" }, DRAG_START_PX),
        );
      }, SIDEBAR_SUSPEND_WATCHDOG_MS) as unknown as number;
    }
    if (res.watchdogTripped) {
      recordFlap(
        {
          module: "sidebar-child-sessions",
          surface: "pointer-suspend",
          kind: "watchdog",
          writer: "self",
          trigger: "timeout",
          detail: "15s suspend watchdog released",
        },
        win,
      );
    }
    if (res.suspendChanged) {
      render();
    }
  };
  const applyPointerEvent = (ev: PointerSuspendEvent) =>
    applyPointerResult(evaluatePointerSuspendTransition(pointerState, ev, DRAG_START_PX));
  const onPointerDown = (ev: PointerEvent) => {
    if ((ev.target as Element | null)?.closest?.(`[data-testid="${COLLAPSE_TOGGLE_TESTID}"]`)) {
      return;
    }
    const list = (ev.target as Element | null)?.closest?.(LIST_SELECTOR);
    const listId = list?.getAttribute("data-testid") ?? null;
    applyPointerResult(
      evaluatePointerSuspendTransition(
        pointerState,
        {
          type: "pointerdown",
          listId,
          x: ev.clientX,
          y: ev.clientY,
          button: typeof ev.button === "number" ? ev.button : 0,
          pointerType: ev.pointerType ?? "mouse",
        },
        DRAG_START_PX,
      ),
    );
  };
  const onPointerMove = (ev: PointerEvent) => {
    if (!pointerState.press) return;
    applyPointerEvent({
      type: "pointermove",
      x: ev.clientX,
      y: ev.clientY,
      buttons: typeof ev.buttons === "number" ? ev.buttons : 1,
      pointerType: ev.pointerType ?? "mouse",
    });
  };
  const onPointerUp = () => applyPointerEvent({ type: "pointerup" });
  const onPointerCancel = () => applyPointerEvent({ type: "pointercancel" });
  const onWindowBlur = () => applyPointerEvent({ type: "blur" });
  const onContextMenu = () => applyPointerEvent({ type: "contextmenu" });
  const onVisibilityChange = () => {
    if (doc.visibilityState === "hidden" || doc.hidden) {
      applyPointerEvent({ type: "visibility-hidden" });
    }
  };
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("pointermove", onPointerMove, true);
  doc.addEventListener("pointerup", onPointerUp, true);
  doc.addEventListener("pointercancel", onPointerCancel, true);
  doc.addEventListener("contextmenu", onContextMenu, true);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("blur", onWindowBlur);
  schedule();

  const handle = Object.assign(
    () => {
      disposed = true;
      domSub.unsubscribe();
      win.removeEventListener("popstate", schedule);
      win.removeEventListener(DISMISSED_CHILDREN_CHANGED_EVENT, render);
      win.removeEventListener(SIDEBAR_CHILD_SESSIONS_EVENT, onSidebarChildSessionsEvent);
      win.removeEventListener(COLLAPSE_STATE_EVENT, render);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("pointermove", onPointerMove, true);
      doc.removeEventListener("pointerup", onPointerUp, true);
      doc.removeEventListener("pointercancel", onPointerCancel, true);
      doc.removeEventListener("contextmenu", onContextMenu, true);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win.removeEventListener("blur", onWindowBlur);
      unsubscribe?.();
      if (timer) win.clearTimeout(timer);
      if (touchTimer) win.clearTimeout(touchTimer);
      if (suspendWatchdogTimer) win.clearTimeout(suspendWatchdogTimer);
      stopResumeCheckInterval();
      clear();
      if (activeHandle === handle) {
        activeHandle = null;
        activeStoreOverride = null;
      }
    },
    { renderNow: render, resumeNow },
  ) as Handle;
  activeHandle = handle;
  activeStoreOverride = options.storeOverride ?? null;
  // DevTools / e2e entry point: read the status, run the self-test, or resume from stand-down.
  (win as unknown as Record<string, unknown>).__paseoFinderSidebarChildSessions = {
    status: getSidebarChildSessionsStatus,
    selfTest: () => runSidebarChildSessionsSelfTest(doc),
    resumeNow,
    setPrefs: (prefs: Partial<SidebarChildSessionsPrefs>) => syncSidebarChildSessionsPrefs(prefs, win),
    collapseAll: () => collapseAllSidebarChildSessions(win, options.storeOverride),
    restoreAll: () => {
      const res = restoreDismissedChildrenInStore(win, { all: true });
      render();
      return res;
    },
  };
  return handle;
}

function publish(status: SidebarChildSessionsStatus, win?: Window | null): void {
  const prev = lastStatus;
  lastStatus = status;
  const changed =
    !prev ||
    prev.nested.length !== status.nested.length ||
    prev.tabRows.length !== status.tabRows.length ||
    prev.skipped.length !== status.skipped.length ||
    prev.prefs.enabled !== status.prefs.enabled ||
    prev.prefs.tabChildren !== status.prefs.tabChildren ||
    prev.prefs.colleagues !== status.prefs.colleagues ||
    prev.prefs.modelIcons !== status.prefs.modelIcons ||
    prev.prefs.modelBadges !== status.prefs.modelBadges ||
    prev.prefs.includeRaceContenders !== status.prefs.includeRaceContenders ||
    prev.prefs.defaultState !== status.prefs.defaultState ||
    prev.prefs.mainRowOpensMainSession !== status.prefs.mainRowOpensMainSession ||
    prev.prefs.clickRowClearsWorkspaceAttention !==
      status.prefs.clickRowClearsWorkspaceAttention ||
    prev.modelIconsShown !== status.modelIconsShown ||
    prev.modelBadgesShown !== status.modelBadgesShown ||
    prev.clearedCount !== status.clearedCount ||
    prev.teamProtectedCount !== status.teamProtectedCount ||
    prev.raceNestedCount !== status.raceNestedCount ||
    JSON.stringify(prev.groupLights ?? []) !== JSON.stringify(status.groupLights ?? []) ||
    prev.crossModelCount !== status.crossModelCount ||
    prev.conflict?.mode !== status.conflict?.mode ||
    prev.conflict?.reason !== status.conflict?.reason ||
    prev.conflict?.sightings !== status.conflict?.sightings ||
    prev.conflict?.lastSightingAt !== status.conflict?.lastSightingAt ||
    prev.collapsedParentCount !== status.collapsedParentCount ||
    prev.expandedParentCount !== status.expandedParentCount ||
    prev.togglesOnScreen !== status.togglesOnScreen ||
    prev.blocksOnScreen !== status.blocksOnScreen ||
    prev.legacySwitchOff !== status.legacySwitchOff ||
    prev.legacyDisableAttempts !== status.legacyDisableAttempts ||
    prev.legacyDisableExhausted !== status.legacyDisableExhausted;
  const targetWin = resolveExplicitWebWindow<Window>(win);
  if (changed && targetWin && typeof targetWin.dispatchEvent === "function") {
    try {
      targetWin.dispatchEvent(
        new CustomEvent(SIDEBAR_CHILD_SESSIONS_EVENT, { detail: { source: "status" } }),
      );
    } catch {
      // Ignore event errors
    }
  }
}

const SKIP_TEXT: Record<ChildSessionSkip["reason"], [string, string]> = {
  "not-a-subagent": ["intake task or referenced session, not started by a session", "Intake 任务或被引用的会话，不是由会话发起"],
  "colleague-off": ["reviewer or colleague, and that is turned off above", "评审或协作同伴，上面已关闭此项"],
  "parent-unknown": ["parent session not loaded (archived, or on another host)", "父会话未加载（已归档或在另一台主机上）"],
  "parent-archived": ["parent session is archived", "父会话已归档"],
  "parent-server-differs": ["parent is on another host", "父会话在另一台主机上"],
  "mixed-roots": ["its workspace also has a session you started", "所在工作区还有你自己发起的会话"],
  "parents-in-several-workspaces": ["its workspace has parents in several workspaces", "所在工作区的父会话分属多个工作区"],
  cycle: ["parent chain loops", "父子链成环"],
};

export function describeSkipReason(reason: ChildSessionSkip["reason"], zh = false): string {
  return SKIP_TEXT[reason]?.[zh ? 1 : 0] ?? reason;
}

export function getSidebarChildSessionsTelemetryCounts(
  docOverride?: Document | null,
): { blocksOnScreen: number; togglesOnScreen: number } {
  const doc = docOverride ?? (typeof document !== "undefined" ? document : null);
  if (doc && typeof doc.querySelectorAll === "function") {
    return {
      blocksOnScreen: doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`).length,
      togglesOnScreen: doc.querySelectorAll(`[data-testid="${COLLAPSE_TOGGLE_TESTID}"]`).length,
    };
  }
  return {
    blocksOnScreen: lastStatus?.blocksOnScreen ?? 0,
    togglesOnScreen: lastStatus?.togglesOnScreen ?? 0,
  };
}

export function getSidebarChildSessionsStatus(): SidebarChildSessionsStatus {
  return (
    lastStatus ?? {
      prefs: readSidebarChildSessionsPrefs(),
      installed: Boolean(activeHandle),
      storeFound: false,
      renderedAt: null,
      nested: [],
      tabRows: [],
      skipped: [],
      cssRules: 0,
      renderMs: 0,
      suspendedList: null,
      nativeNavigation: false,
      modelBadgesMode: DEFAULT_SUBSESSION_MODEL_BADGE_MODE,
      modelBadgesShown: 0,
      clearedCount: 0,
      teamProtectedCount: 0,
      raceNestedCount: 0,
      conflict: { mode: "active", since: null, reason: null, sightings: 0, lastSightingAt: null },
      collapsedParentCount: 0,
      expandedParentCount: 0,
      togglesOnScreen: 0,
      blocksOnScreen: 0,
      legacySwitchOff: readLegacySwitchOffState(),
      legacyDisableAttempts: 0,
      legacyDisableExhausted: false,
    }
  );
}

/**
 * Self-test against the real sidebar: renders now, then measures where each nested row landed.
 * A nested row passes when it sits below its parent row and only that parent's other children
 * sit between them.
 */
export function runSidebarChildSessionsSelfTest(docOverride?: Document | null): SidebarChildSessionsCheck[] {
  const doc = docOverride ?? (typeof document !== "undefined" ? document : null);
  activeHandle?.renderNow();
  const status = getSidebarChildSessionsStatus();
  const checks: SidebarChildSessionsCheck[] = [
    { name: "store", ok: status.storeFound, detail: status.storeFound ? "Paseo session store found" : "session store not found (Paseo update?)" },
  ];
  checks.push({
    name: "navigation",
    ok: status.nativeNavigation,
    detail: status.nativeNavigation ? "Paseo navigateToAgent found" : "navigateToAgent not found; tab rows fall back to lineage navigation",
  });
  const collapsedCount = status.collapsedParentCount ?? 0;
  const expandedCount = status.expandedParentCount ?? 0;
  const defaultState = normalizeSidebarChildDefaultState(status.prefs.defaultState);
  checks.push({
    name: "collapse-state",
    ok: true,
    status: "pass",
    detail: `${collapsedCount} collapsed · ${expandedCount} expanded · default=${defaultState} · ${status.togglesOnScreen ?? 0} toggle(s) on screen`,
  });
  const stoodDown = status.conflict?.mode === "stood-down";
  checks.push({
    name: "row-owner",
    ok: !stoodDown,
    status: stoodDown ? "fail" : "pass",
    detail: stoodDown
      ? `older copy drawing rows (this copy stood down: ${status.conflict?.reason ?? "conflict"})`
      : "this copy draws the sidebar rows",
  });
  const legacySwitchOff = status.legacySwitchOff ?? readLegacySwitchOffState(doc?.defaultView);
  const legacyExhausted = Boolean(status.legacyDisableExhausted);
  checks.push({
    name: "legacy-switch",
    ok: !legacyExhausted,
    status: legacyExhausted ? "fail" : "pass",
    detail: legacyExhausted
      ? `old switch turned back on after ${status.legacyDisableAttempts ?? MAX_LEGACY_DISABLE_ATTEMPTS} attempts; this copy stood down`
      : legacySwitchOff === true
        ? "old switch is off (enabled=false)"
        : legacySwitchOff === false
          ? "old switch is not set to off (no older copy needed disabling)"
          : "localStorage unavailable",
  });
  const mainClickStatus = getSidebarMainSessionClickStatus(doc?.defaultView);
  const lastMainClick = mainClickStatus.lastClick;
  const mainClickOk = mainClickStatus.enabled
    ? mainClickStatus.layoutStoreFound || !status.storeFound
    : true;
  checks.push({
    name: "main-row-click",
    ok: mainClickOk,
    status: mainClickOk ? "pass" : "fail",
    detail: !mainClickOk
      ? "on · Paseo layout store not found"
      : lastMainClick
        ? `${mainClickStatus.enabled ? "on" : "off"} · ${mainClickStatus.correctedCount} corrected · clear-attn=${mainClickStatus.attentionClearEnabled ? "on" : "off"} (${mainClickStatus.clearedWorkspaceCount} cleared) · last: would have shown "${lastMainClick.wouldHaveShownTitle}" -> showed "${lastMainClick.shownTitle}" (${lastMainClick.action})`
        : `${mainClickStatus.enabled ? "on" : "off"} · ${mainClickStatus.correctedCount} corrected · clear-attn=${mainClickStatus.attentionClearEnabled ? "on" : "off"} (${mainClickStatus.clearedWorkspaceCount} cleared) · no main-row click redirected yet`,
  });
  if (!doc) return checks;
  const tops = new Map<string, number>();
  doc.querySelectorAll(`[data-testid^="${ROW_PREFIX}"]`).forEach((row) => {
    const key = (row.getAttribute("data-testid") ?? "").slice(ROW_PREFIX.length);
    tops.set(parseRowKey(key)?.workspaceId ?? key, row.getBoundingClientRect().top);
  });
  status.nested.forEach((n) => {
    if (!n.onScreen) {
      checks.push({ name: n.title, ok: true, detail: `not on screen (parent "${n.parentTitle}" collapsed or hidden)` });
      return;
    }
    if (n.placement === "listed") {
      const parentKeyEnd = `:${n.parentWorkspaceId}`;
      const block = Array.from(doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`)).find((b) =>
        (b.getAttribute(ROW_KEY_ATTR) ?? "").endsWith(parentKeyEnd),
      );
      const listed = n.agentIds.filter((id) => block?.querySelector(`[data-testid="${TAB_ROW_TESTID}"][data-agent-id="${id}"]`));
      const hasRestore = Boolean(block?.querySelector(`[data-testid="${CLEARED_RESTORE_ROW_TESTID}"]`));
      const ok = listed.length === n.agentIds.length || Boolean(block?.querySelector('[data-more="true"]')) || hasRestore;
      checks.push({
        name: n.title,
        ok,
        detail: ok
          ? `listed under "${n.parentTitle}" (its own row is in another list)`
          : `expected a row under "${n.parentTitle}" for ${n.agentIds.map((id) => id.slice(0, 8)).join(", ")}`,
      });
      return;
    }
    const top = tops.get(n.workspaceId)!;
    const parentTop = tops.get(n.parentWorkspaceId)!;
    const siblings = new Set(status.nested.filter((x) => x.parentWorkspaceId === n.parentWorkspaceId).map((x) => x.workspaceId));
    const between = [...tops.entries()].filter(([ws, t]) => t > parentTop && t < top && !siblings.has(ws));
    const ok = top > parentTop && between.every(([ws]) => status.nested.some((x) => x.workspaceId === ws));
    checks.push({
      name: n.title,
      ok,
      detail: ok ? `under "${n.parentTitle}"` : `expected under "${n.parentTitle}" (row at ${Math.round(top)}, parent at ${Math.round(parentTop)})`,
    });
  });
  for (const t of status.tabRows) {
    const shown =
      doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"] [data-testid="${TAB_ROW_TESTID}"]`).length > 0 ||
      doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"] [data-testid="${CLEARED_RESTORE_ROW_TESTID}"]`).length > 0;
    checks.push({ name: `${t.title} (tabs)`, ok: !t.onScreen || shown, detail: t.onScreen ? `${t.count} tab sub-session(s) listed` : "workspace row not on screen" });
  }
  const mode = normalizeSubsessionModelIconMode(status.prefs.modelIcons);
  const renderedIcons = doc.querySelectorAll(
    `[data-testid="${TAB_BLOCK_TESTID}"] [data-testid="${MODEL_BRAND_ICON_TESTID}"], [data-testid="${MOVED_BRAND_BADGE_TESTID}"] [data-testid="${MODEL_BRAND_ICON_TESTID}"]`,
  ).length;
  const visibleTabRows = doc.querySelectorAll(
    `[data-testid="${TAB_BLOCK_TESTID}"] [data-testid="${TAB_ROW_TESTID}"][data-agent-id]`,
  ).length;
  const sidebarWorkspaceRows = doc.querySelectorAll(`[data-testid^="${ROW_PREFIX}"]`).length;
  if (sidebarWorkspaceRows === 0 || (visibleTabRows === 0 && renderedIcons === 0 && mode !== "off")) {
    checks.push({
      name: "model-icons",
      ok: false,
      status: "skipped",
      detail:
        sidebarWorkspaceRows === 0
          ? "sidebar not rendered on current view (switch to a workspace view and re-run)"
          : `no visible child rows to check icons (mode=${mode})`,
    });
  } else {
    const expectIcon = mode === "always" ? visibleTabRows > 0 : mode === "different" ? (status.crossModelCount ?? 0) > 0 && visibleTabRows > 0 : false;
    const iconOk = mode === "off" ? renderedIcons === 0 : !expectIcon || renderedIcons > 0;
    checks.push({
      name: "model-icons",
      ok: iconOk,
      status: iconOk ? "pass" : "fail",
      detail:
        mode === "off"
          ? `mode=off · ${renderedIcons} icon(s) rendered`
          : `mode=${mode} · ${renderedIcons} brand icon(s) rendered · ${status.crossModelCount ?? 0} cross-model`,
    });
  }

  // Model badges: verify compact model tags are unclipped (`scrollWidth <= clientWidth + 1`)
  // and titles stay readable (`titleRect.width >= 48`). When the sidebar is not rendered on the
  // current view (e.g. Settings screen), report `skipped` instead of a false-green PASS.
  const badgeMode = normalizeSubsessionModelBadgeMode(status.prefs.modelBadges);
  const badgeEls = Array.from(
    doc.querySelectorAll<HTMLElement>(
      `[data-testid="${TAB_BLOCK_TESTID}"] [data-testid="${COMPACT_MODEL_TAG_TESTID}"], [data-testid="${MOVED_MODEL_TAG_TESTID}"] [data-testid="${COMPACT_MODEL_TAG_TESTID}"]`,
    ),
  );
  const renderedBadges = badgeEls.length;
  const clippedBadges: string[] = [];
  badgeEls.forEach((badgeEl) => {
    const cw = typeof badgeEl.clientWidth === "number" ? badgeEl.clientWidth : 0;
    const sw = typeof badgeEl.scrollWidth === "number" ? badgeEl.scrollWidth : 0;
    if (cw > 0 && sw > cw + 1) {
      clippedBadges.push(`${(badgeEl.textContent ?? "").trim()}(${sw}/${cw}px)`);
    }
  });
  const crushedTitles: string[] = [];
  doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"] [data-testid="${TAB_ROW_TESTID}"][data-agent-id]`).forEach((row) => {
    const titleEl = row.querySelector<HTMLElement>(".pff-title");
    const rect = titleEl?.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.width < 48) {
      crushedTitles.push(`${row.getAttribute("data-agent-id")?.slice(0, 8)}:${Math.round(rect.width)}px`);
    }
  });
  if (sidebarWorkspaceRows === 0 || (visibleTabRows === 0 && renderedBadges === 0 && badgeMode !== "off")) {
    checks.push({
      name: "model-badges",
      ok: false,
      status: "skipped",
      detail:
        sidebarWorkspaceRows === 0
          ? "sidebar not rendered on current view (inconclusive — switch to a workspace view and re-run)"
          : `no visible child rows with badges on current view (mode=${badgeMode})`,
    });
  } else {
    const badgeOk =
      clippedBadges.length === 0 &&
      crushedTitles.length === 0 &&
      (badgeMode === "off" ? renderedBadges === 0 : true);
    checks.push({
      name: "model-badges",
      ok: badgeOk,
      status: badgeOk ? "pass" : "fail",
      detail:
        clippedBadges.length > 0
          ? `clipped model tag(s): ${clippedBadges.slice(0, 4).join(", ")}`
          : crushedTitles.length > 0
            ? `crushed title width < 48px: ${crushedTitles.slice(0, 3).join(", ")}`
            : `mode=${badgeMode} · ${renderedBadges} unclipped compact model tag(s) rendered`,
    });
  }

  // Dismissed re-attach guard: running or currently selected children must never remain soft-hidden.
  const dismissedState = readDismissedChildrenState(doc.defaultView);
  const store = findSessionStore(doc.defaultView);
  const leakedDismissed: string[] = [];
  const activeRoute = extractCurrentWorkspaceAndAgent(doc, doc.defaultView);
  if (store) {
    const snaps = snapshotSessionStore(store);
    const allAgents = snaps.flatMap((s) => s.agents);
    allAgents.forEach((a) => {
      const entry = dismissedState.entries[a.id];
      if (!entry || entry.kind !== "paseo-child") return;
      if (a.running || a.id === activeRoute.agentId || (a.workspaceId && a.workspaceId === activeRoute.workspaceId)) {
        leakedDismissed.push(a.id.slice(0, 8));
      }
    });
  }
  checks.push({
    name: "dismissed-reattach-guard",
    ok: leakedDismissed.length === 0,
    detail:
      leakedDismissed.length > 0
        ? `active/running child(ren) still dismissed: ${leakedDismissed.join(", ")}`
        : `${status.clearedCount ?? 0} soft-cleared child(ren) guarded against hiding active/running sessions`,
  });

  // Race linkage check
  const raceEnabled = status.prefs.includeRaceContenders !== false;
  const raceNested = status.raceNestedCount ?? 0;
  if (sidebarWorkspaceRows === 0 || (raceEnabled && raceNested === 0)) {
    checks.push({
      name: "race-linkage",
      ok: false,
      status: "skipped",
      detail:
        sidebarWorkspaceRows === 0
          ? "sidebar not rendered on current view"
          : `includeRaceContenders=on · 0 race contenders on current view`,
    });
  } else {
    const raceOk = raceEnabled || raceNested === 0;
    checks.push({
      name: "race-linkage",
      ok: raceOk,
      status: raceOk ? "pass" : "fail",
      detail: `includeRaceContenders=${raceEnabled ? "on" : "off"} · ${raceNested} race contender(s) nested`,
    });
  }

  // Status lights: each rendered row against the live store (running must look running).
  if (store) {
    const rows = Array.from(
      doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"] [data-testid="${TAB_ROW_TESTID}"][data-agent-id]`),
    ).map((row) => ({
      agentId: row.getAttribute("data-agent-id") ?? "",
      state: row.getAttribute("data-state") ?? "",
      pip: row.querySelector("[data-brand-pip]")?.getAttribute("data-brand-pip") ?? "none",
    }));
    const snaps = snapshotSessionStore(store);
    const audit = auditRowStatusLights(
      rows,
      snaps.flatMap((s) => s.agents),
      new Map(snaps.flatMap((s) => [...s.workspaceStatus])),
    );
    if (sidebarWorkspaceRows === 0 || audit.graded === 0) {
      checks.push({
        name: "status-lights",
        ok: false,
        status: "skipped",
        detail:
          sidebarWorkspaceRows === 0
            ? "sidebar not rendered on current view"
            : "0 rendered child rows to grade",
      });
    } else {
      const lightsOk = audit.wrong.length === 0;
      checks.push({
        name: "status-lights",
        ok: lightsOk,
        status: lightsOk ? "pass" : "fail",
        detail: audit.wrong.length
          ? `${audit.wrong.length} of ${audit.graded} row(s) show the wrong light: ${audit.wrong.slice(0, 3).join("; ")}`
          : `${audit.graded} row light(s) match the live session state`,
      });
    }
  }
  // Group lights: a parent row whose nested sub-sessions run shows the running ring and nothing
  // else does; Paseo's own badge under the ring is hidden.
  const planned = new Map((status.groupLights ?? []).map((g) => [g.workspaceId, g]));
  const problems: string[] = [];
  for (const g of planned.values()) {
    const onScreen = Boolean(doc.querySelector(`[data-testid^="${ROW_PREFIX}"][data-testid$=${cssString(`:${g.workspaceId}`)}]`));
    if (onScreen && !g.shown) problems.push(`"${g.title}": ${g.running} running below, ring not drawn`);
  }
  let drawnCount = 0;
  doc.querySelectorAll<HTMLElement>(`[data-testid="${GROUP_STATUS_TESTID}"]`).forEach((el) => {
    drawnCount += 1;
    const ws = parseRowKey(el.getAttribute(ROW_KEY_ATTR) ?? "")?.workspaceId ?? "";
    if (!planned.has(ws)) problems.push(`stray ring on ${ws}`);
    if (el.getAttribute("data-state") !== "running") problems.push(`${ws}: ring state ${el.getAttribute("data-state")}`);
    const native = el.parentElement?.querySelector<HTMLElement>(`:scope > [data-testid^="${ROW_PREFIX}"] [data-testid="project-status-badge"]`);
    const view = doc.defaultView;
    if (native && view && view.getComputedStyle(native).visibility !== "hidden") problems.push(`${ws}: native badge still visible under the ring`);
  });
  if (problems.length === 0 && (sidebarWorkspaceRows === 0 || (planned.size === 0 && drawnCount === 0))) {
    checks.push({
      name: "group-lights",
      ok: false,
      status: "skipped",
      detail:
        sidebarWorkspaceRows === 0
          ? "sidebar not rendered on current view"
          : "0 running sub-session groups on current view",
    });
  } else {
    const groupOk = problems.length === 0;
    checks.push({
      name: "group-lights",
      ok: groupOk,
      status: groupOk ? "pass" : "fail",
      detail: problems.length
        ? problems.slice(0, 3).join("; ")
        : `${drawnCount} parent row(s) show running for sub-sessions working below (${planned.size} planned)`,
    });
  }
  // Keep unused-import lint clean for CHILD_ROW_CLEAR_BTN_TESTID export usage
  void CHILD_ROW_CLEAR_BTN_TESTID;
  return checks;
}
