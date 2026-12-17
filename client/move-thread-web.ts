/// <reference lib="dom" />
/**
 * Move Thread to Project Folder — Paseo Desktop/Web Host-Native Chameleon UI.
 *
 * Moves any Paseo workspace/thread across real Paseo project folders via the
 * authenticated daemon loopback bridge (`finder.move_workspace_project`), exposing:
 *   - Configurable keyboard shortcut (default `⌥M` / `Alt+M`, matching `⌥R` / `⌥D`)
 *   - Native right-click / `⋮` sidebar context menu item (`Move to project…` / `移动到项目…`)
 *   - `640px` CommandCenter-parity native project picker modal (`mountPluginModalPopover`)
 *   - Live `dry_run` compatibility preview (`Keep folder` vs `Move folder` + child cascade)
 *   - Post-move themed toast with 1-click Undo + clean sidebar reveal (zero inline row styles)
 *   - `window.__paseoFinderMoveThread` DevTools & E2E bridge
 *
 * Strictly obeys Paseo Powerpack invariants:
 *   - Hermes-safe (`resolveExplicitWebWindow`, zero `for (const/let)` loop closures)
 *   - 7-theme Host-Native Chameleon (`syncPaseoThemeCssVariables`, zero dark-island hexes)
 *   - Popover & MutationObserver isolation (`mountPluginModalPopover`, `PLUGIN_INJECTED_ATTR`)
 *   - Single-language `en` / `zh-CN` copy, zero emojis, zero direct `workspaces.json` writes
 */

import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  type ProjectJumpCandidate,
  type PreparedProjectJumpSearchEntry,
  prepareProjectJumpSearchEntry,
  scorePreparedProjectJumpQuery,
} from "../shared/contracts";
import {
  DEFAULT_MOVE_THREAD_CONFIG,
  type MoveThreadConfig,
  type MoveThreadDryRunResult,
  type MoveThreadMode,
  type MoveThreadRpcOutput,
  type MoveThreadShortcutPreset,
  type manageMoveThreadRpc,
  normalizeMoveThreadConfig,
  normalizeMoveThreadWorkspaceId,
  resolveMoveThreadShortcutSpec,
} from "../shared/move-thread-contracts";
import {
  PLUGIN_INJECTED_ATTR,
  markPluginInjected,
  mountPluginModalPopover,
  unmountPluginModalPopover,
} from "./dom-overlay-guard";
import { type MetroWindow, requireMetroExport, resolveExplicitWebWindow } from "./metro-registry";
import {
  type KeyLike,
  type ParsedShortcutChord,
  captureKeyboardEventAsShortcut,
  formatAriaKeyShortcut,
  formatProjectPickerShortcutDisplay,
  isMacPlatform,
  matchesParsedShortcutChord,
  parseProjectPickerShortcutChord,
} from "./project-picker-shortcut-web";
import {
  createSidebarProjectVisualResolver,
  syncPaseoThemeCssVariables,
} from "./theme-web";
import {
  type MinimalDocument,
  type MinimalElement,
  type MinimalKeyboardEvent,
  type MinimalMouseEvent,
  type MinimalStorage,
  type MinimalWindow,
  applyMenuShortcutBadgeStyle,
  clearSidebarJumpFlashes,
  dismissNativeMenu,
  findSidebarRowTitleElement,
  findSidebarWorkspaceRow,
  focusWorkspaceInApp,
  locateProjectInSidebar,
  parseSidebarWorkspaceRowTestId,
  registerSidebarWorkspaceMenuDecorator,
  resolveCurrentActiveWorkspaceId,
  resolveInitialQuickJumpCandidates,
  resolveNativeMenuRowPalette,
} from "./web";

export type ManageMoveThreadFn = (
  input: RpcInput<typeof manageMoveThreadRpc>,
) => Promise<RpcOutput<typeof manageMoveThreadRpc>>;

type MoveThreadRpcResult = RpcOutput<typeof manageMoveThreadRpc>;
type MoveThreadDryRunData = NonNullable<MoveThreadRpcResult["dryRun"]>;

export type MoveThreadPrefs = MoveThreadConfig;

export interface MoveThreadClientReceipt {
  at: string;
  action: "open" | "dry_run" | "move" | "undo" | "error";
  workspaceId: string;
  targetProjectId?: string;
  mode?: MoveThreadMode;
  ok: boolean;
  outcome: string;
}

export interface MoveThreadClientStatus {
  installed: boolean;
  prefs: MoveThreadPrefs;
  activeSpec: string;
  activeChord: ParsedShortcutChord | null;
  displayShortcut: string;
  modalOpen: boolean;
  lastTargetWorkspaceId: string | null;
  receipts: MoveThreadClientReceipt[];
}

export interface MoveThreadEnhancerOptions {
  call: ManageMoveThreadFn;
  listProjects: (query?: string) => Promise<ProjectJumpCandidate[]>;
  getLocale?: () => string;
  getFallbackWorkspaceId?: () => string | undefined;
  win?: MinimalWindow | Window | null;
}

export interface OpenMoveThreadModalOptions {
  workspaceId?: string;
  initialQuery?: string;
  initialCandidates?: ProjectJumpCandidate[];
  source?: "ui" | "shortcut" | "context-menu" | "command-center" | "slash-command" | "settings";
  call: ManageMoveThreadFn;
  listProjects: (query?: string) => Promise<ProjectJumpCandidate[]>;
  getLocale?: () => string;
  getFallbackWorkspaceId?: () => string | undefined;
  onDisposed?: () => void;
}

export const MOVE_THREAD_PREFS_STORAGE_KEY = "paseo:finder-plugin:move-thread-prefs";
export const MOVE_THREAD_RECEIPTS_STORAGE_KEY = "paseo:finder-plugin:move-thread-receipts";
export const MOVE_THREAD_EVENT = "paseo-finder:move-thread";
export const MOVE_THREAD_MODAL_TESTID = "paseo-finder-move-thread-modal";
export const MOVE_THREAD_CARD_TESTID = "paseo-finder-move-thread-card";
export const MOVE_THREAD_INPUT_TESTID = "paseo-finder-move-thread-input";
export const MOVE_THREAD_LIST_TESTID = "paseo-finder-move-thread-list";
export const MOVE_THREAD_TOAST_TESTID = "paseo-finder-move-thread-toast";
export const MOVE_THREAD_MENU_ITEM_PREFIX = "sidebar-workspace-menu-move-project-";
export const MOVE_THREAD_MENU_SHORTCUT_HINT_TESTID =
  "sidebar-workspace-menu-move-project-shortcut-hint";

const GLOBAL_BRIDGE_KEY = "__paseoFinderMoveThread";
const MAX_RECEIPTS = 15;
const DRY_RUN_DEBOUNCE_MS = 90;
const TOAST_TTL_MS = 8_500;
const FOREIGN_SHORTCUT_OWNERS =
  'input, .cm-editor, .cm-content, .cm-line, .monaco-editor, .xterm, [data-testid="paseo-finder-inline-rename-input"]';

const FOLDER_INPUT_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1"/><path d="M2 13h10"/><path d="m9 16 3-3-3-3"/></svg>';

let activeModalEl: MinimalElement | null = null;
let activeModalCloseFn: (() => void) | null = null;
let activeToastEl: MinimalElement | null = null;
let activeToastTimer: ReturnType<typeof setTimeout> | null = null;
let installedEnhancerOptions: MoveThreadEnhancerOptions | null = null;
let installedFlag = false;
let lastTargetWorkspaceId: string | null = null;
let lastHoveredWorkspaceId: string | null = null;
let lastClickedWorkspaceId: string | null = null;
let lastClickedWorkspaceAtMs = 0;

export {
  captureKeyboardEventAsShortcut,
  formatAriaKeyShortcut,
  formatProjectPickerShortcutDisplay,
  isMacPlatform,
  matchesParsedShortcutChord,
  parseProjectPickerShortcutChord,
};

// ---------------------------------------------------------------------------
// Preferences & receipts
// ---------------------------------------------------------------------------

function resolveStorage(win?: MinimalWindow | Window | null): MinimalStorage | null {
  try {
    const target = resolveExplicitWebWindow<MinimalWindow>(win as MinimalWindow | null | undefined);
    return target?.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readMoveThreadPrefs(
  storageOrWin?: MinimalStorage | MinimalWindow | Window | null,
): MoveThreadPrefs {
  const store: MinimalStorage | null =
    storageOrWin && typeof (storageOrWin as MinimalStorage).getItem === "function"
      ? (storageOrWin as MinimalStorage)
      : resolveStorage(storageOrWin as MinimalWindow | Window | null | undefined);
  if (!store) return { ...DEFAULT_MOVE_THREAD_CONFIG };
  try {
    const raw = store.getItem(MOVE_THREAD_PREFS_STORAGE_KEY);
    return normalizeMoveThreadConfig(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_MOVE_THREAD_CONFIG };
  }
}

export function syncMoveThreadPrefs(
  prefs: Partial<MoveThreadPrefs>,
  win?: MinimalWindow | Window | null,
): MoveThreadPrefs {
  const store = resolveStorage(win);
  const merged = normalizeMoveThreadConfig({
    ...readMoveThreadPrefs(store),
    ...prefs,
  });
  try {
    store?.setItem(MOVE_THREAD_PREFS_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // Ignore storage quota errors
  }
  const targetWin = resolveExplicitWebWindow<MinimalWindow>(win as MinimalWindow | null | undefined);
  try {
    const dispatch = (targetWin as unknown as { dispatchEvent?: (ev: Event) => boolean })?.dispatchEvent;
    if (typeof dispatch === "function" && typeof CustomEvent === "function") {
      dispatch.call(
        targetWin,
        new CustomEvent(MOVE_THREAD_EVENT, { detail: { type: "prefs", prefs: merged } }),
      );
    }
  } catch {
    // Ignore CustomEvent issues in minimal environments
  }
  return merged;
}

export function readMoveThreadReceipts(
  win?: MinimalWindow | Window | null,
): MoveThreadClientReceipt[] {
  const store = resolveStorage(win);
  if (!store) return [];
  try {
    const raw = store.getItem(MOVE_THREAD_RECEIPTS_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed)
      ? (parsed as MoveThreadClientReceipt[]).slice(0, MAX_RECEIPTS)
      : [];
  } catch {
    return [];
  }
}

export function recordMoveThreadReceipt(
  receipt: Omit<MoveThreadClientReceipt, "at">,
  win?: MinimalWindow | Window | null,
): MoveThreadClientReceipt {
  const entry: MoveThreadClientReceipt = {
    at: new Date().toISOString(),
    ...receipt,
  };
  const store = resolveStorage(win);
  try {
    const next = [entry, ...readMoveThreadReceipts(win)].slice(0, MAX_RECEIPTS);
    store?.setItem(MOVE_THREAD_RECEIPTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  const targetWin = resolveExplicitWebWindow<MinimalWindow>(win as MinimalWindow | null | undefined);
  try {
    const dispatch = (targetWin as unknown as { dispatchEvent?: (ev: Event) => boolean })?.dispatchEvent;
    if (typeof dispatch === "function" && typeof CustomEvent === "function") {
      dispatch.call(
        targetWin,
        new CustomEvent(MOVE_THREAD_EVENT, { detail: { type: "receipt", receipt: entry } }),
      );
    }
  } catch {
    // Ignore
  }
  return entry;
}

// ---------------------------------------------------------------------------
// Shortcut resolution & matching
// ---------------------------------------------------------------------------

export function resolveMoveThreadShortcutChord(
  prefs: Pick<MoveThreadPrefs, "shortcutPreset" | "customShortcut">,
): ParsedShortcutChord | null {
  const spec = resolveMoveThreadShortcutSpec(prefs);
  if (!spec) return null;
  return parseProjectPickerShortcutChord(spec);
}

export function formatMoveThreadShortcutBadge(
  prefs: Pick<MoveThreadPrefs, "shortcutPreset" | "customShortcut">,
  win?: MinimalWindow | Window | null,
): string {
  const chord = resolveMoveThreadShortcutChord(prefs);
  if (!chord) return "";
  const nav = (win as { navigator?: { platform?: string; userAgent?: string } } | null)?.navigator;
  return formatProjectPickerShortcutDisplay(chord, isMacPlatform(nav));
}

function isForeignShortcutOwnerForMove(target: MinimalElement | null | undefined): boolean {
  if (!target) return false;
  if (typeof target.tagName === "string" && target.tagName.toUpperCase() === "INPUT") {
    return true;
  }
  if (typeof target.closest !== "function") return false;
  try {
    return Boolean(target.closest(FOREIGN_SHORTCUT_OWNERS));
  } catch {
    return false;
  }
}

export function isMoveThreadKeyboardEvent(
  ke: MinimalKeyboardEvent | KeyLike | null | undefined,
  prefs: Pick<MoveThreadPrefs, "enabled" | "shortcutPreset" | "customShortcut">,
  doc?: MinimalDocument | null,
  win?: MinimalWindow | Window | null,
): boolean {
  if (!ke || !prefs.enabled) return false;
  if (ke.isComposing || ke.keyCode === 229) return false;
  if (doc?.documentElement?.getAttribute?.("data-paseo-recording-shortcut") === "true") {
    return false;
  }
  if (
    doc?.querySelector?.(
      '[data-testid="command-center-panel"], [data-testid="command-center-input"], [role="dialog"][aria-modal="true"]',
    )
  ) {
    return false;
  }
  const target = (ke as MinimalKeyboardEvent).target ?? doc?.activeElement ?? null;
  if (isForeignShortcutOwnerForMove(target)) return false;

  const chord = resolveMoveThreadShortcutChord(prefs);
  if (!chord) return false;
  const nav = (win as { navigator?: { platform?: string; userAgent?: string } } | null)?.navigator;
  return matchesParsedShortcutChord(ke, chord, isMacPlatform(nav));
}

// ---------------------------------------------------------------------------
// Locale & copy (strict single-language en / zh-CN, zero emojis)
// ---------------------------------------------------------------------------

function isZhHostLocale(
  win?: MinimalWindow | Window | null,
  getLocale?: () => string,
): boolean {
  try {
    const loc =
      getLocale?.() ||
      (win as { document?: { documentElement?: { getAttribute?: (k: string) => string | null } } } | null)
        ?.document?.documentElement?.getAttribute?.("lang") ||
      (win as { navigator?: { language?: string } } | null)?.navigator?.language ||
      "";
    return loc.toLowerCase().startsWith("zh");
  } catch {
    return false;
  }
}

function getMoveThreadCopy(isZh: boolean) {
  if (isZh) {
    return {
      menuLabel: "移动到项目…",
      modalChip: "移动会话",
      searchPlaceholder: "搜索目标项目文件夹…",
      emptyList: "未找到匹配的项目文件夹",
      currentBadge: "当前",
      threadsSuffix: "个会话",
      singleThread: "1 个会话",
      emptyThreads: "空项目",
      modeKeepFolder: "仅改项目",
      modeMoveFolder: "同时切目录",
      cascadeChildren: (n: number) => `同时移动 ${n} 个子会话`,
      probing: "正在检查兼容性…",
      moving: "正在移动…",
      readyKeep: "将仅更新侧边栏所属项目，保留原工作目录",
      readyMove: "将同时切换工作目录并同步会话路径",
      bridgeInactiveShort:
        "守护进程移动桥接未就绪：请先执行 antigravity-ops doctor --fix 并重启 Paseo 守护进程",
      footerHint: "↑/↓ 选择项目 · Enter 确认移动 · Tab 切换模式 · Esc 关闭",
      undoBtn: "撤销",
      undoing: "正在撤销…",
      movedToast: (title: string, target: string) => `已将「${title}」移动到 ${target}`,
      undoneToast: (title: string, target: string) => `已撤销移动：「${title}」恢复至 ${target}`,
      noTargetWorkspace: "未找到可移动的会话",
      sameProjectBlocked: "该会话已位于此项目文件夹",
      moveFailedPrefix: "移动失败：",
      undoFailedPrefix: "撤销失败：",
      sourcePrefix: "会话：",
    };
  }
  return {
    menuLabel: "Move to project…",
    modalChip: "Move thread",
    searchPlaceholder: "Search target project folder…",
    emptyList: "No matching project folders",
    currentBadge: "Current",
    threadsSuffix: "threads",
    singleThread: "1 thread",
    emptyThreads: "Empty",
    modeKeepFolder: "Keep folder",
    modeMoveFolder: "Move folder",
    cascadeChildren: (n: number) =>
      n === 1 ? "Include 1 child thread" : `Include ${n} child threads`,
    probing: "Checking compatibility…",
    moving: "Moving…",
    readyKeep: "Moves sidebar project grouping while keeping the current working folder",
    readyMove: "Switches working directory to target project and updates idle sessions",
    bridgeInactiveShort:
      "Daemon move bridge not active yet: run antigravity-ops doctor --fix && antigravity-ops paseo-restart-when-idle",
    footerHint: "↑/↓ Select · Enter Move · Tab Toggle mode · Esc Close",
    undoBtn: "Undo",
    undoing: "Undoing…",
    movedToast: (title: string, target: string) => `Moved "${title}" to ${target}`,
    undoneToast: (title: string, target: string) => `Restored "${title}" to ${target}`,
    noTargetWorkspace: "No workspace found to move",
    sameProjectBlocked: "This thread is already in this project folder",
    moveFailedPrefix: "Move failed: ",
    undoFailedPrefix: "Undo failed: ",
    sourcePrefix: "Thread: ",
  };
}

// ---------------------------------------------------------------------------
// Target resolution priority:
//   1. Open sidebar workspace context menu (`sidebar-workspace-menu-*`)
//   2. Hovered or recently clicked sidebar workspace row
//   3. Active workspace (`resolveCurrentActiveWorkspaceId`)
// ---------------------------------------------------------------------------

export function resolveOpenMenuWorkspaceId(doc: MinimalDocument | null | undefined): string | null {
  if (!doc?.querySelector) return null;
  const menuItem = doc.querySelector(
    '[data-testid^="sidebar-workspace-menu-move-project-"], [data-testid^="sidebar-workspace-menu-labels-"], [data-testid^="sidebar-workspace-menu-rename-"], [data-testid^="sidebar-workspace-menu-pin-"], [data-testid^="sidebar-workspace-menu-archive-"]',
  );
  const tid = menuItem?.getAttribute?.("data-testid") ?? "";
  if (!tid) return null;
  const stripped = normalizeMoveThreadWorkspaceId(tid);
  return stripped || null;
}

export function resolveMoveThreadTargetWorkspaceId(params: {
  explicitWorkspaceId?: string | null;
  doc?: MinimalDocument | null;
  win?: MinimalWindow | null;
  hoveredWorkspaceId?: string | null;
  clickedWorkspaceId?: string | null;
  clickedAtMs?: number;
  fallbackWorkspaceId?: string | null;
  nowMs?: number;
}): string | null {
  const explicit = normalizeMoveThreadWorkspaceId(params.explicitWorkspaceId);
  if (explicit) return explicit;

  // Priority 1: open sidebar context menu row (right-clicking Row 1 while Row 0 is active targets Row 1)
  const fromMenu = resolveOpenMenuWorkspaceId(params.doc);
  if (fromMenu) return fromMenu;

  // Priority 2: hovered or recently clicked sidebar row
  const hovered = normalizeMoveThreadWorkspaceId(params.hoveredWorkspaceId);
  if (hovered) return hovered;

  const now = params.nowMs ?? Date.now();
  const clicked = normalizeMoveThreadWorkspaceId(params.clickedWorkspaceId);
  if (clicked && params.clickedAtMs && now - params.clickedAtMs < 4_000) {
    return clicked;
  }

  // Priority 3: currently active workspace
  if (params.doc) {
    const active = resolveCurrentActiveWorkspaceId(
      params.doc,
      params.win ?? null,
      params.fallbackWorkspaceId ?? undefined,
    );
    const cleanActive = normalizeMoveThreadWorkspaceId(active);
    if (cleanActive) return cleanActive;
  }

  const fb = normalizeMoveThreadWorkspaceId(params.fallbackWorkspaceId);
  return fb || null;
}

interface ResolvedWorkspaceContext {
  workspaceId: string;
  title: string;
  currentProjectId: string | null;
  currentProjectName: string | null;
}

function resolveWorkspaceContextFast(
  workspaceId: string,
  candidates: readonly ProjectJumpCandidate[],
  doc: MinimalDocument | null,
  win: MinimalWindow | null,
): ResolvedWorkspaceContext {
  const cleanId = normalizeMoveThreadWorkspaceId(workspaceId);
  let title = "";
  let currentProjectId: string | null = null;
  let currentProjectName: string | null = null;

  // 1. Live Paseo Zustand store (`useSessionStore`) via safe Metro registry helper
  try {
    const hit = requireMetroExport("useSessionStore", win as unknown as MetroWindow | null);
    const useSessionStore = hit?.exports?.useSessionStore as
      | { getState?: () => { sessions?: Record<string, Record<string, unknown>> } }
      | undefined;
    const sessions = useSessionStore?.getState?.()?.sessions ?? {};
    const sessionList = Object.values(sessions);
    sessionList.forEach((sess) => {
      if (currentProjectId && title) return;
      if (!sess || typeof sess !== "object") return;
      const wsMap = sess.workspaces as
        | Map<string, Record<string, unknown>>
        | Record<string, Record<string, unknown>>
        | undefined;
      let wsRec: Record<string, unknown> | undefined;
      if (wsMap instanceof Map) {
        wsRec = wsMap.get(cleanId) ?? wsMap.get(workspaceId);
      } else if (wsMap && typeof wsMap === "object") {
        wsRec = wsMap[cleanId] ?? wsMap[workspaceId];
      }
      if (!wsRec) return;
      if (!title) {
        const rawTitle =
          (typeof wsRec.title === "string" && wsRec.title.trim()) ||
          (typeof wsRec.displayName === "string" && wsRec.displayName.trim()) ||
          (typeof wsRec.name === "string" && wsRec.name.trim()) ||
          "";
        if (rawTitle) title = rawTitle;
      }
      if (!currentProjectId && typeof wsRec.projectId === "string" && wsRec.projectId.trim()) {
        currentProjectId = wsRec.projectId.trim();
      }
      if (currentProjectId && !currentProjectName && sess.projects) {
        const projMap = sess.projects as
          | Map<string, Record<string, unknown>>
          | Record<string, Record<string, unknown>>;
        const projRec =
          projMap instanceof Map ? projMap.get(currentProjectId) : projMap[currentProjectId];
        if (projRec) {
          const pName =
            (typeof projRec.customName === "string" && projRec.customName.trim()) ||
            (typeof projRec.displayName === "string" && projRec.displayName.trim()) ||
            "";
          if (pName) currentProjectName = pName;
        }
      }
    });
  } catch {
    // Ignore Metro lookup failure
  }

  // 2. Match against candidate list (`workspaceIds`)
  if (!currentProjectId || !currentProjectName) {
    candidates.forEach((cand) => {
      if (currentProjectId && cand.projectId === currentProjectId && !currentProjectName) {
        currentProjectName = cand.projectName;
      }
      if (!currentProjectId && Array.isArray(cand.workspaceIds)) {
        const matched = cand.workspaceIds.some(
          (id) => normalizeMoveThreadWorkspaceId(id) === cleanId,
        );
        if (matched) {
          currentProjectId = cand.projectId;
          if (!currentProjectName) currentProjectName = cand.projectName;
        }
      }
    });
  }

  // 3. Fallback title from sidebar DOM row
  if (!title && doc) {
    const row = findSidebarWorkspaceRow(doc, cleanId);
    if (row) {
      const tid = row.getAttribute?.("data-testid") ?? "";
      const parsed = parseSidebarWorkspaceRowTestId(tid);
      const titleEl = findSidebarRowTitleElement(row, parsed?.workspaceKey ?? cleanId);
      const rowText = (titleEl?.textContent ?? "").trim();
      if (rowText) title = rowText;
    }
  }

  return {
    workspaceId: cleanId,
    title: title || cleanId,
    currentProjectId,
    currentProjectName,
  };
}

// ---------------------------------------------------------------------------
// Context Menu Injection (`sidebar-workspace-menu-move-project-${workspaceKey}`)
// ---------------------------------------------------------------------------

export function injectMoveThreadContextMenuItem(params: {
  doc: MinimalDocument;
  parentMenu: MinimalElement;
  sampleMenuRow: MinimalElement;
  workspaceKey: string;
  win?: MinimalWindow | null;
  getLocale?: () => string;
  onTrigger?: (workspaceId: string) => void;
}): number {
  const { doc, parentMenu, sampleMenuRow, workspaceKey, win, getLocale, onTrigger } = params;
  const prefs = readMoveThreadPrefs(win?.localStorage);
  const testId = `${MOVE_THREAD_MENU_ITEM_PREFIX}${workspaceKey}`;

  // Resolve the enclosing menu surface so multi-group menus (Management group + Archive group)
  // NEVER inject a second duplicate item into sibling sections.
  let menuSurface: MinimalElement = parentMenu;
  let cur: MinimalElement | null | undefined = parentMenu;
  for (let depth = 0; cur && depth < 6; depth += 1) {
    if (
      cur.getAttribute?.("data-menu-surface") === "true" ||
      cur.getAttribute?.("role") === "menu"
    ) {
      menuSurface = cur;
      break;
    }
    cur = cur.parentElement ?? null;
  }

  const existing =
    menuSurface.querySelector?.(`[data-testid="${testId}"]`) ??
    doc.querySelector?.(`[data-testid="${testId}"]`) ??
    null;

  if (!prefs.enabled) {
    if (existing) {
      existing.remove?.();
      return 1;
    }
    return 0;
  }

  const isZh = isZhHostLocale(win, getLocale);
  const copy = getMoveThreadCopy(isZh);
  const badgeText = formatMoveThreadShortcutBadge(prefs, win);
  const palette = resolveNativeMenuRowPalette(sampleMenuRow, doc, win);

  if (existing) {
    let updated = 0;
    existing.setAttribute?.("data-paseo-hover-bg", palette.hoverBgColor);
    if (existing.style && existing.style.color !== palette.textColor) {
      existing.style.color = palette.textColor;
      updated = 1;
    }
    const existingIcon = existing.querySelector?.('[data-paseo-move-thread-icon="true"]');
    if (existingIcon?.style && existingIcon.style.color !== palette.iconColor) {
      existingIcon.style.color = palette.iconColor;
      existingIcon.style.opacity = "1";
      updated = 1;
    }
    const existingLabel = existing.querySelector?.('[data-paseo-move-thread-label="true"]');
    if (existingLabel?.style && existingLabel.style.color !== palette.textColor) {
      existingLabel.style.color = palette.textColor;
      updated = 1;
    }
    const existingHint = existing.querySelector?.(
      `[data-testid="${MOVE_THREAD_MENU_SHORTCUT_HINT_TESTID}"]`,
    );
    if (existingHint) {
      if (existingHint.textContent !== badgeText) {
        existingHint.textContent = badgeText;
        updated = 1;
      }
      if (
        existingHint.style &&
        (existingHint.style.color !== palette.shortcutTextColor ||
          existingHint.style.backgroundColor !== palette.shortcutBgColor)
      ) {
        applyMenuShortcutBadgeStyle(existingHint, "0px", {
          doc,
          win,
          sampleMenuRow,
          palette,
        });
        updated = 1;
      }
    }
    return updated;
  }

  // Prefer the management group (Labels/Rename). If the enclosing menu surface has a
  // Labels/Rename row in a DIFFERENT group than `parentMenu`, skip this pass and let the
  // management group inject it once.
  const localLabelsRow =
    parentMenu.querySelector?.('[data-testid^="sidebar-workspace-menu-labels-"]') ??
    parentMenu.querySelector?.('[data-testid^="sidebar-workspace-menu-rename-"]') ??
    null;
  const surfaceLabelsRow =
    localLabelsRow ??
    menuSurface.querySelector?.('[data-testid^="sidebar-workspace-menu-labels-"]') ??
    menuSurface.querySelector?.('[data-testid^="sidebar-workspace-menu-rename-"]') ??
    null;
  if (!localLabelsRow && surfaceLabelsRow) {
    return 0;
  }

  const parsed = parseSidebarWorkspaceRowTestId(`sidebar-workspace-row-${workspaceKey}`);
  const cleanWorkspaceId = parsed?.workspaceId ?? normalizeMoveThreadWorkspaceId(workspaceKey);

  const menuItem = doc.createElement("div");
  menuItem.setAttribute?.("data-testid", testId);
  menuItem.setAttribute?.("role", "menuitem");
  menuItem.setAttribute?.("tabindex", "-1");
  menuItem.setAttribute?.("data-paseo-shortcut-annotated", "true");
  menuItem.setAttribute?.("data-paseo-hover-bg", palette.hoverBgColor);
  markPluginInjected(menuItem);

  if (sampleMenuRow.className) {
    menuItem.className = sampleMenuRow.className;
  }
  if (menuItem.style) {
    menuItem.style.display = "flex";
    menuItem.style.alignItems = "center";
    menuItem.style.gap = palette.rowGap ?? "8px";
    menuItem.style.padding = palette.rowPadding ?? "6px 8px";
    if (palette.rowMinHeight) {
      menuItem.style.minHeight = palette.rowMinHeight;
    }
    menuItem.style.fontSize = palette.fontSize ?? "13px";
    menuItem.style.lineHeight = palette.lineHeight ?? "18px";
    if (palette.fontFamily) {
      menuItem.style.fontFamily = palette.fontFamily;
    }
    if (palette.fontWeight) {
      menuItem.style.fontWeight = palette.fontWeight;
    }
    menuItem.style.color = palette.textColor;
    menuItem.style.cursor = "pointer";
    menuItem.style.userSelect = "none";
    menuItem.style.borderRadius = palette.rowBorderRadius ?? "4px";
    menuItem.style.transition = "background-color 100ms ease";
  }

  menuItem.addEventListener?.("mouseenter", () => {
    if (menuItem.style) {
      menuItem.style.backgroundColor =
        menuItem.getAttribute?.("data-paseo-hover-bg") || palette.hoverBgColor;
    }
  });
  menuItem.addEventListener?.("mouseleave", () => {
    if (menuItem.style) {
      menuItem.style.backgroundColor = "transparent";
    }
  });

  const iconWrap = doc.createElement("span");
  iconWrap.setAttribute?.("data-paseo-move-thread-icon", "true");
  iconWrap.innerHTML = FOLDER_INPUT_SVG;
  if (iconWrap.style) {
    iconWrap.style.display = "inline-flex";
    iconWrap.style.alignItems = "center";
    iconWrap.style.justifyContent = "center";
    iconWrap.style.flexShrink = "0";
    iconWrap.style.color = palette.iconColor;
    iconWrap.style.opacity = "1";
  }
  menuItem.appendChild?.(iconWrap);

  const textSpan = doc.createElement("span");
  textSpan.setAttribute?.("data-paseo-move-thread-label", "true");
  textSpan.textContent = copy.menuLabel;
  if (textSpan.style) {
    textSpan.style.color = palette.textColor;
    if (palette.fontFamily) textSpan.style.fontFamily = palette.fontFamily;
    if (palette.fontSize) textSpan.style.fontSize = palette.fontSize;
    if (palette.fontWeight) textSpan.style.fontWeight = palette.fontWeight;
    if (palette.lineHeight) textSpan.style.lineHeight = palette.lineHeight;
  }
  menuItem.appendChild?.(textSpan);

  if (badgeText) {
    const hintBadge = doc.createElement("span");
    hintBadge.textContent = badgeText;
    hintBadge.setAttribute?.("data-testid", MOVE_THREAD_MENU_SHORTCUT_HINT_TESTID);
    hintBadge.setAttribute?.("data-paseo-finder-shortcut-hint", "true");
    applyMenuShortcutBadgeStyle(hintBadge, "0px", {
      doc,
      win,
      sampleMenuRow,
      palette,
    });
    menuItem.appendChild?.(hintBadge);
  }

  menuItem.addEventListener?.("click", (ev) => {
    const me = ev as MinimalMouseEvent;
    me.preventDefault?.();
    me.stopPropagation?.();
    dismissNativeMenu(win ?? null, doc);
    if (onTrigger) {
      onTrigger(cleanWorkspaceId);
    } else if (installedEnhancerOptions) {
      void openMoveThreadModal(
        {
          workspaceId: cleanWorkspaceId,
          source: "context-menu",
          call: installedEnhancerOptions.call,
          listProjects: installedEnhancerOptions.listProjects,
          getLocale: installedEnhancerOptions.getLocale,
          getFallbackWorkspaceId: installedEnhancerOptions.getFallbackWorkspaceId,
        },
        doc,
        win ?? null,
      );
    }
  });

  // Placement: directly above Archive (and its leading separator, if any),
  // otherwise immediately after Labels/Rename so it stays in the management group.
  const archiveRow = parentMenu.querySelector?.('[data-testid^="sidebar-workspace-menu-archive-"]');
  let anchorBefore: MinimalElement | null = null;
  if (archiveRow) {
    const prevSib = (archiveRow as unknown as { previousElementSibling?: MinimalElement | null })
      .previousElementSibling;
    const prevRole = prevSib?.getAttribute?.("role") ?? "";
    anchorBefore = prevRole === "separator" ? prevSib ?? archiveRow : archiveRow;
  }

  if (anchorBefore && parentMenu.insertBefore) {
    parentMenu.insertBefore(menuItem, anchorBefore);
  } else {
    const labelsRow =
      parentMenu.querySelector?.('[data-testid^="sidebar-workspace-menu-labels-"]') ??
      parentMenu.querySelector?.('[data-testid^="sidebar-workspace-menu-rename-"]');
    const nextAfterLabels = (labelsRow as unknown as { nextElementSibling?: MinimalElement | null })
      ?.nextElementSibling;
    if (nextAfterLabels && parentMenu.insertBefore) {
      parentMenu.insertBefore(menuItem, nextAfterLabels);
    } else {
      parentMenu.appendChild?.(menuItem);
    }
  }

  return 1;
}

// ---------------------------------------------------------------------------
// Post-move Undo Toast (themed, zero hardcoded dark-island hexes)
// ---------------------------------------------------------------------------

export function dismissMoveThreadToast(): void {
  if (activeToastTimer) {
    clearTimeout(activeToastTimer);
    activeToastTimer = null;
  }
  if (activeToastEl) {
    activeToastEl.remove?.();
    activeToastEl = null;
  }
}

function showMoveThreadResultToast(params: {
  doc: MinimalDocument;
  win: MinimalWindow | null;
  text: string;
  isError?: boolean;
  undoLabel?: string;
  undoingLabel?: string;
  onUndo?: () => Promise<void>;
}): void {
  const { doc, win, text, isError = false, undoLabel, undoingLabel, onUndo } = params;
  if (!doc.body) return;
  dismissMoveThreadToast();

  const tokens = syncPaseoThemeCssVariables(doc, win);
  const toastEl = doc.createElement("div");
  toastEl.setAttribute?.("data-testid", MOVE_THREAD_TOAST_TESTID);
  markPluginInjected(toastEl);

  if (toastEl.style) {
    toastEl.style.position = "fixed";
    toastEl.style.left = "16px";
    toastEl.style.bottom = "16px";
    toastEl.style.zIndex = "2147483646";
    toastEl.style.maxWidth = "480px";
    toastEl.style.padding = "8px 12px";
    toastEl.style.borderRadius = "8px";
    toastEl.style.backgroundColor = tokens.surface0;
    toastEl.style.border = `1px solid ${isError ? tokens.destructive : tokens.border}`;
    toastEl.style.color = isError ? tokens.destructive : tokens.foreground;
    toastEl.style.fontSize = "12.5px";
    toastEl.style.fontWeight = "500";
    toastEl.style.boxShadow = tokens.shadowLg;
    toastEl.style.display = "flex";
    toastEl.style.alignItems = "center";
    toastEl.style.gap = "10px";
    toastEl.style.fontFamily =
      'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  }

  const msgSpan = doc.createElement("span");
  msgSpan.textContent = text;
  if (msgSpan.style) {
    msgSpan.style.flex = "1";
    msgSpan.style.minWidth = "0";
  }
  toastEl.appendChild?.(msgSpan);

  if (onUndo && undoLabel) {
    const undoBtn = doc.createElement("button");
    undoBtn.setAttribute?.("type", "button");
    undoBtn.setAttribute?.("data-testid", "paseo-finder-move-thread-undo-btn");
    undoBtn.textContent = undoLabel;
    if (undoBtn.style) {
      undoBtn.style.padding = "3px 9px";
      undoBtn.style.borderRadius = "6px";
      undoBtn.style.border = `1px solid ${tokens.border}`;
      undoBtn.style.backgroundColor = tokens.surface2;
      undoBtn.style.color = tokens.foreground;
      undoBtn.style.fontSize = "12px";
      undoBtn.style.fontWeight = "500";
      undoBtn.style.cursor = "pointer";
      undoBtn.style.flexShrink = "0";
    }
    let undoing = false;
    undoBtn.addEventListener?.("click", (ev) => {
      const me = ev as MinimalMouseEvent;
      me.preventDefault?.();
      me.stopPropagation?.();
      if (undoing) return;
      undoing = true;
      undoBtn.textContent = undoingLabel ?? undoLabel;
      void onUndo().finally(() => {
        undoing = false;
      });
    });
    toastEl.appendChild?.(undoBtn);
  }

  doc.body.appendChild?.(toastEl);
  activeToastEl = toastEl;
  activeToastTimer = setTimeout(() => {
    dismissMoveThreadToast();
  }, TOAST_TTL_MS);
  (activeToastTimer as { unref?: () => void })?.unref?.();
}

// ---------------------------------------------------------------------------
// Native 640px Project Picker Modal (`CommandCenter` / `⌘J` parity)
// ---------------------------------------------------------------------------

interface MoveThreadRowRefs {
  row: MinimalElement;
  threadsBadge: MinimalElement;
  isCurrent: boolean;
}

export function closeMoveThreadModal(): void {
  if (activeModalCloseFn) {
    const fn = activeModalCloseFn;
    activeModalCloseFn = null;
    fn();
    return;
  }
  if (activeModalEl) {
    unmountPluginModalPopover(activeModalEl);
    activeModalEl = null;
  }
}

export async function openMoveThreadModal(
  options: OpenMoveThreadModalOptions,
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
): Promise<MinimalElement | null> {
  const win = resolveExplicitWebWindow<MinimalWindow>(winOverride);
  const doc = docOverride ?? win?.document ?? null;
  if (!doc || !doc.body) return null;

  closeMoveThreadModal();
  const stale = doc.querySelector(`[data-testid="${MOVE_THREAD_MODAL_TESTID}"]`);
  if (stale) unmountPluginModalPopover(stale);

  const isZh = isZhHostLocale(win, options.getLocale);
  const copy = getMoveThreadCopy(isZh);
  const prefs = readMoveThreadPrefs(win?.localStorage);

  const targetWsId = resolveMoveThreadTargetWorkspaceId({
    explicitWorkspaceId: options.workspaceId,
    doc,
    win,
    hoveredWorkspaceId: lastHoveredWorkspaceId,
    clickedWorkspaceId: lastClickedWorkspaceId,
    clickedAtMs: lastClickedWorkspaceAtMs,
    fallbackWorkspaceId: options.getFallbackWorkspaceId?.(),
  });

  if (!targetWsId) {
    showMoveThreadResultToast({
      doc,
      win,
      text: copy.noTargetWorkspace,
      isError: true,
    });
    return null;
  }

  lastTargetWorkspaceId = targetWsId;

  const seededCandidates =
    options.initialCandidates && options.initialCandidates.length > 0
      ? options.initialCandidates
      : resolveInitialQuickJumpCandidates(doc, win, 50);

  let allCandidates: ProjectJumpCandidate[] =
    seededCandidates.length > 0
      ? [...seededCandidates]
      : await options.listProjects("").catch(() => []);
  if (!doc.body) return null;

  const tokens = syncPaseoThemeCssVariables(doc, win);
  const isLight = tokens.colorScheme === "light";
  const resolveProjectVisualFast = createSidebarProjectVisualResolver(doc, win);

  let wsContext = resolveWorkspaceContextFast(targetWsId, allCandidates, doc, win);
  let preparedByProjectId = new Map<string, PreparedProjectJumpSearchEntry>();
  const rebuildSearchIndex = (items: readonly ProjectJumpCandidate[]) => {
    const next = new Map<string, PreparedProjectJumpSearchEntry>();
    items.forEach((c) => {
      next.set(c.projectId, prepareProjectJumpSearchEntry(c));
    });
    preparedByProjectId = next;
  };
  rebuildSearchIndex(allCandidates);

  let selectedMode: MoveThreadMode = prefs.defaultMode;
  let includeChildWorkspaces = prefs.includeChildWorkspacesByDefault;
  let activeDryRun: MoveThreadDryRunData | null = null;
  let activeDryRunError: string | null = null;
  let bridgeActive = true;
  let isProbing = false;
  let isSubmitting = false;
  let probeSeq = 0;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  const focusTimers: Array<ReturnType<typeof setTimeout>> = [];
  let removeModalWinKeyListener: (() => void) | null = null;
  let closed = false;

  const backdrop = doc.createElement("div");
  backdrop.setAttribute?.("data-testid", MOVE_THREAD_MODAL_TESTID);
  backdrop.setAttribute?.("data-paseo-theme", tokens.name);
  backdrop.setAttribute?.("data-workspace-id", wsContext.workspaceId);
  backdrop.setAttribute?.("role", "dialog");
  backdrop.setAttribute?.("aria-modal", "true");
  if (backdrop.style) {
    backdrop.style.position = "fixed";
    backdrop.style.inset = "0";
    backdrop.style.left = "0";
    backdrop.style.top = "0";
    backdrop.style.width = "100vw";
    backdrop.style.height = "100vh";
    backdrop.style.margin = "0";
    backdrop.style.border = "none";
    backdrop.style.zIndex = "2147483647";
    backdrop.style.backgroundColor = tokens.backdrop;
    backdrop.style.display = "flex";
    backdrop.style.flexDirection = "column";
    backdrop.style.alignItems = "center";
    backdrop.style.padding = "48px 0 0 0";
    backdrop.style.boxSizing = "border-box";
    backdrop.style.fontFamily =
      'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  }

  const card = doc.createElement("div");
  card.setAttribute?.("data-testid", MOVE_THREAD_CARD_TESTID);
  if (card.style) {
    card.style.width = "min(640px, calc(100vw - 32px))";
    card.style.maxHeight = "min(580px, calc(100vh - 96px))";
    card.style.backgroundColor = tokens.surface0;
    card.style.border = `1px solid ${tokens.border}`;
    card.style.borderRadius = "8px";
    card.style.boxShadow = tokens.shadowLg;
    card.style.display = "flex";
    card.style.flexDirection = "column";
    card.style.overflow = "hidden";
  }

  const closeModal = () => {
    if (closed) return;
    closed = true;
    if (probeTimer) {
      clearTimeout(probeTimer);
      probeTimer = null;
    }
    while (focusTimers.length > 0) {
      const t = focusTimers.pop();
      if (t !== undefined) clearTimeout(t);
    }
    if (removeModalWinKeyListener) {
      removeModalWinKeyListener();
      removeModalWinKeyListener = null;
    }
    unmountPluginModalPopover(backdrop);
    if (activeModalEl === backdrop) activeModalEl = null;
    if (activeModalCloseFn === closeModal) activeModalCloseFn = null;
    options.onDisposed?.();
  };
  activeModalEl = backdrop;
  activeModalCloseFn = closeModal;

  backdrop.addEventListener?.("click", (ev) => {
    const me = ev as MinimalMouseEvent;
    if (me.target === backdrop) {
      me.preventDefault?.();
      me.stopPropagation?.();
      closeModal();
    }
  });

  // 1. Header Row (1:1 CommandCenter / ⌘J parity)
  const headerBox = doc.createElement("div");
  if (headerBox.style) {
    headerBox.style.padding = "12px 16px";
    headerBox.style.borderBottom = `1px solid ${tokens.border}`;
    headerBox.style.display = "flex";
    headerBox.style.flexDirection = "row";
    headerBox.style.alignItems = "center";
    headerBox.style.gap = "8px";
    headerBox.style.backgroundColor = tokens.surface0;
  }

  const titleChip = doc.createElement("div");
  titleChip.textContent = copy.modalChip;
  if (titleChip.style) {
    titleChip.style.display = "inline-flex";
    titleChip.style.alignItems = "center";
    titleChip.style.fontSize = "12px";
    titleChip.style.fontWeight = "500";
    titleChip.style.color = tokens.foreground;
    titleChip.style.backgroundColor = tokens.surface2;
    titleChip.style.border = `1px solid ${tokens.borderAccent}`;
    titleChip.style.borderRadius = "6px";
    titleChip.style.padding = "3px 8px";
    titleChip.style.flexShrink = "0";
  }

  const searchInput = doc.createElement("input");
  searchInput.type = "text";
  searchInput.value = options.initialQuery ?? "";
  searchInput.placeholder = copy.searchPlaceholder;
  searchInput.setAttribute?.("data-testid", MOVE_THREAD_INPUT_TESTID);
  if (searchInput.style) {
    searchInput.style.flex = "1";
    searchInput.style.minWidth = "0";
    searchInput.style.boxSizing = "border-box";
    searchInput.style.backgroundColor = "transparent";
    searchInput.style.border = "none";
    searchInput.style.padding = "4px 2px";
    searchInput.style.color = tokens.foreground;
    searchInput.style.fontSize = "14px";
    searchInput.style.outline = "none";
  }

  const countPill = doc.createElement("div");
  countPill.textContent = `${allCandidates.length}`;
  if (countPill.style) {
    countPill.style.fontSize = "12px";
    countPill.style.color = tokens.foregroundMuted;
    countPill.style.backgroundColor = tokens.surface1;
    countPill.style.border = `1px solid ${tokens.border}`;
    countPill.style.borderRadius = "999px";
    countPill.style.padding = "1px 8px";
    countPill.style.flexShrink = "0";
  }

  headerBox.appendChild?.(titleChip);
  headerBox.appendChild?.(searchInput);
  headerBox.appendChild?.(countPill);
  card.appendChild?.(headerBox);

  // 2. Compact Context & Mode Strip (native surface1 hairline strip)
  const subBar = doc.createElement("div");
  subBar.setAttribute?.("data-testid", "paseo-finder-move-thread-context-bar");
  if (subBar.style) {
    subBar.style.padding = "8px 16px";
    subBar.style.borderBottom = `1px solid ${tokens.border}`;
    subBar.style.backgroundColor = tokens.surface1;
    subBar.style.display = "flex";
    subBar.style.flexDirection = "row";
    subBar.style.alignItems = "center";
    subBar.style.justifyContent = "space-between";
    subBar.style.gap = "12px";
  }

  const sourceInfo = doc.createElement("div");
  sourceInfo.setAttribute?.("data-testid", "paseo-finder-move-thread-source");
  if (sourceInfo.style) {
    sourceInfo.style.display = "flex";
    sourceInfo.style.alignItems = "center";
    sourceInfo.style.gap = "6px";
    sourceInfo.style.minWidth = "0";
    sourceInfo.style.flex = "1";
    sourceInfo.style.fontSize = "12px";
    sourceInfo.style.color = tokens.foregroundMuted;
  }

  const sourceTitleEl = doc.createElement("span");
  sourceTitleEl.textContent = `${copy.sourcePrefix}${wsContext.title}`;
  if (sourceTitleEl.style) {
    sourceTitleEl.style.color = tokens.foreground;
    sourceTitleEl.style.fontWeight = "500";
    sourceTitleEl.style.whiteSpace = "nowrap";
    sourceTitleEl.style.overflow = "hidden";
    sourceTitleEl.style.textOverflow = "ellipsis";
  }
  sourceInfo.appendChild?.(sourceTitleEl);

  const sourceProjPill = doc.createElement("span");
  if (sourceProjPill.style) {
    sourceProjPill.style.fontSize = "11px";
    sourceProjPill.style.padding = "1px 6px";
    sourceProjPill.style.borderRadius = "999px";
    sourceProjPill.style.backgroundColor = tokens.surface2;
    sourceProjPill.style.border = `1px solid ${tokens.border}`;
    sourceProjPill.style.color = tokens.foregroundMuted;
    sourceProjPill.style.flexShrink = "0";
    sourceProjPill.style.display = wsContext.currentProjectName ? "inline-flex" : "none";
  }
  sourceProjPill.textContent = wsContext.currentProjectName ?? "";
  sourceInfo.appendChild?.(sourceProjPill);

  // Compact segmented mode toggle (`Keep folder` vs `Move folder`)
  const modeSegment = doc.createElement("div");
  modeSegment.setAttribute?.("role", "radiogroup");
  modeSegment.setAttribute?.("data-testid", "paseo-finder-move-thread-mode-toggle");
  if (modeSegment.style) {
    modeSegment.style.display = "inline-flex";
    modeSegment.style.alignItems = "center";
    modeSegment.style.padding = "2px";
    modeSegment.style.borderRadius = "6px";
    modeSegment.style.backgroundColor = tokens.surface2;
    modeSegment.style.border = `1px solid ${tokens.border}`;
    modeSegment.style.flexShrink = "0";
    modeSegment.style.gap = "2px";
  }

  const makeModeBtn = (mode: MoveThreadMode, label: string) => {
    const btn = doc.createElement("button");
    btn.setAttribute?.("type", "button");
    btn.setAttribute?.("role", "radio");
    btn.setAttribute?.("data-testid", `paseo-finder-move-thread-mode-${mode}`);
    btn.textContent = label;
    if (btn.style) {
      btn.style.fontSize = "11.5px";
      btn.style.fontWeight = "500";
      btn.style.padding = "3px 8px";
      btn.style.borderRadius = "5px";
      btn.style.border = "none";
      btn.style.cursor = "pointer";
      btn.style.transition = "background-color 100ms ease, color 100ms ease";
    }
    return btn;
  };

  const keepFolderBtn = makeModeBtn("project_only", copy.modeKeepFolder);
  const moveFolderBtn = makeModeBtn("move_cwd", copy.modeMoveFolder);
  modeSegment.appendChild?.(keepFolderBtn);
  modeSegment.appendChild?.(moveFolderBtn);

  const syncModeToggleVisual = () => {
    const apply = (btn: MinimalElement, active: boolean) => {
      btn.setAttribute?.("aria-checked", active ? "true" : "false");
      if (!btn.style) return;
      btn.style.backgroundColor = active ? tokens.surface0 : "transparent";
      btn.style.color = active ? tokens.foreground : tokens.foregroundMuted;
      btn.style.boxShadow = active ? tokens.shadowSm : "none";
    };
    apply(keepFolderBtn, selectedMode === "project_only");
    apply(moveFolderBtn, selectedMode === "move_cwd");
  };
  syncModeToggleVisual();

  subBar.appendChild?.(sourceInfo);
  subBar.appendChild?.(modeSegment);
  card.appendChild?.(subBar);

  // 3. Results List Container
  const listContainer = doc.createElement("div");
  listContainer.setAttribute?.("data-testid", MOVE_THREAD_LIST_TESTID);
  if (listContainer.style) {
    listContainer.style.display = "flex";
    listContainer.style.flexDirection = "column";
    listContainer.style.padding = "4px 0";
    listContainer.style.overflowY = "auto";
    listContainer.style.maxHeight = "360px";
    listContainer.style.backgroundColor = tokens.surface0;
  }
  card.appendChild?.(listContainer);

  // 4. Live Dry-Run Compatibility Strip (hidden unless warnings/blockers/children/offline)
  const compatStrip = doc.createElement("div");
  compatStrip.setAttribute?.("data-testid", "paseo-finder-move-thread-compat-strip");
  if (compatStrip.style) {
    compatStrip.style.display = "none";
    compatStrip.style.padding = "7px 16px";
    compatStrip.style.borderTop = `1px solid ${tokens.border}`;
    compatStrip.style.backgroundColor = tokens.surface1;
    compatStrip.style.fontSize = "12px";
    compatStrip.style.flexDirection = "column";
    compatStrip.style.gap = "5px";
  }

  const compatMessageEl = doc.createElement("div");
  compatMessageEl.setAttribute?.("data-testid", "paseo-finder-move-thread-compat-msg");
  compatStrip.appendChild?.(compatMessageEl);

  const childRowEl = doc.createElement("label");
  childRowEl.setAttribute?.("data-testid", "paseo-finder-move-thread-children-row");
  if (childRowEl.style) {
    childRowEl.style.display = "none";
    childRowEl.style.alignItems = "center";
    childRowEl.style.gap = "6px";
    childRowEl.style.color = tokens.foreground;
    childRowEl.style.fontSize = "12px";
    childRowEl.style.cursor = "pointer";
  }
  const childCheckbox = doc.createElement("input");
  childCheckbox.type = "checkbox";
  childCheckbox.setAttribute?.("data-testid", "paseo-finder-move-thread-children-checkbox");
  (childCheckbox as unknown as { checked?: boolean }).checked = includeChildWorkspaces;
  const childLabelText = doc.createElement("span");
  childRowEl.appendChild?.(childCheckbox);
  childRowEl.appendChild?.(childLabelText);
  compatStrip.appendChild?.(childRowEl);
  card.appendChild?.(compatStrip);

  // 5. Footer Keyboard Hints
  const footerBox = doc.createElement("div");
  footerBox.setAttribute?.("data-testid", "paseo-finder-move-thread-footer");
  footerBox.textContent = copy.footerHint;
  if (footerBox.style) {
    footerBox.style.padding = "8px 16px";
    footerBox.style.borderTop = `1px solid ${tokens.border}`;
    footerBox.style.backgroundColor = tokens.surface1;
    footerBox.style.color = tokens.foregroundMuted;
    footerBox.style.fontSize = "11px";
  }
  card.appendChild?.(footerBox);

  let filtered: ProjectJumpCandidate[] = [...allCandidates];
  let selectedIndex = 0;
  let renderedRowRefs: MoveThreadRowRefs[] = [];
  let suppressMouseEnterUntilMs = 0;

  const isCurrentCandidate = (item: ProjectJumpCandidate | undefined): boolean =>
    Boolean(item && wsContext.currentProjectId && item.projectId === wsContext.currentProjectId);

  const findFirstSelectableIndex = (items: readonly ProjectJumpCandidate[]): number => {
    const idx = items.findIndex((c) => !isCurrentCandidate(c));
    return idx >= 0 ? idx : 0;
  };

  const renderCompatStrip = () => {
    const childCount = activeDryRun?.childWorkspaces?.length ?? 0;
    const blockers = activeDryRun?.blockers ?? [];
    const warnings = activeDryRun?.warnings ?? [];
    const showBridgeErr = !bridgeActive;
    const hasCustomError = Boolean(activeDryRunError);

    if (childRowEl.style) {
      childRowEl.style.display = childCount > 0 ? "flex" : "none";
    }
    if (childCount > 0) {
      childLabelText.textContent = copy.cascadeChildren(childCount);
    }

    let message = "";
    let toneColor = tokens.foregroundMuted;

    if (isSubmitting) {
      message = copy.moving;
      toneColor = tokens.foreground;
    } else if (showBridgeErr) {
      message = copy.bridgeInactiveShort;
      toneColor = tokens.statusWarning;
    } else if (blockers.length > 0) {
      message = blockers.map((b) => b.message).join(" · ");
      toneColor = tokens.statusDanger;
    } else if (hasCustomError) {
      message = activeDryRunError ?? "";
      toneColor = tokens.statusDanger;
    } else if (warnings.length > 0) {
      message = warnings.map((w) => w.message).join(" · ");
      toneColor = tokens.statusWarning;
    } else if (isProbing) {
      message = copy.probing;
      toneColor = tokens.foregroundMuted;
    }

    const shouldShow = Boolean(message) || childCount > 0;
    if (compatStrip.style) {
      compatStrip.style.display = shouldShow ? "flex" : "none";
    }
    compatMessageEl.textContent = message;
    if (compatMessageEl.style) {
      compatMessageEl.style.display = message ? "block" : "none";
      compatMessageEl.style.color = toneColor;
    }
  };

  const scheduleDryRunProbe = () => {
    if (probeTimer) {
      clearTimeout(probeTimer);
      probeTimer = null;
    }
    const target = filtered[selectedIndex];
    if (!target || isCurrentCandidate(target)) {
      activeDryRun = null;
      activeDryRunError = null;
      isProbing = false;
      renderCompatStrip();
      return;
    }
    const mySeq = ++probeSeq;
    isProbing = true;
    activeDryRunError = null;
    renderCompatStrip();

    probeTimer = setTimeout(() => {
      void options
        .call({
          action: "dry_run",
          workspaceId: wsContext.workspaceId,
          targetProjectId: target.projectId,
          mode: selectedMode,
          includeChildWorkspaces,
          source: options.source ?? "ui",
        })
        .then((res) => {
          if (closed || mySeq !== probeSeq) return;
          isProbing = false;
          bridgeActive = res.bridgeActive;
          if (res.ok && res.dryRun) {
            activeDryRun = res.dryRun;
            activeDryRunError = null;
            const nextTitle =
              wsContext.title === wsContext.workspaceId && res.dryRun.workspace.title
                ? res.dryRun.workspace.title
                : wsContext.title;
            const nextProjId =
              wsContext.currentProjectId || res.dryRun.workspace.projectId || null;
            const nextProjName =
              wsContext.currentProjectName || res.dryRun.workspace.projectName || null;
            const projChanged = nextProjId !== wsContext.currentProjectId;
            if (
              nextTitle !== wsContext.title ||
              projChanged ||
              nextProjName !== wsContext.currentProjectName
            ) {
              wsContext = {
                ...wsContext,
                title: nextTitle,
                currentProjectId: nextProjId,
                currentProjectName: nextProjName,
              };
              sourceTitleEl.textContent = `${copy.sourcePrefix}${wsContext.title}`;
              if (wsContext.currentProjectName) {
                sourceProjPill.textContent = wsContext.currentProjectName;
                if (sourceProjPill.style) sourceProjPill.style.display = "inline-flex";
              }
              if (projChanged) {
                if (isCurrentCandidate(filtered[selectedIndex])) {
                  selectedIndex = findFirstSelectableIndex(filtered);
                }
                renderList();
              }
            }
          } else {
            activeDryRun = null;
            activeDryRunError = res.bridgeActive ? res.error || res.message : null;
          }
          renderCompatStrip();
        })
        .catch((err) => {
          if (closed || mySeq !== probeSeq) return;
          isProbing = false;
          activeDryRun = null;
          activeDryRunError = err instanceof Error ? err.message : String(err);
          renderCompatStrip();
        });
    }, DRY_RUN_DEBOUNCE_MS);
    (probeTimer as { unref?: () => void })?.unref?.();
  };

  const applySingleRowVisual = (refs: MoveThreadRowRefs | undefined, isSelected: boolean) => {
    if (!refs) return;
    refs.row.setAttribute?.("data-selected", isSelected ? "true" : "false");
    if (refs.row.style) {
      refs.row.style.backgroundColor = isSelected
        ? isLight
          ? tokens.surface2
          : tokens.surface1
        : "transparent";
    }
    if (refs.threadsBadge.style) {
      refs.threadsBadge.style.backgroundColor = isSelected ? tokens.surface0 : tokens.surface2;
    }
  };

  const nowPerf = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  const setSelectedIndexFast = (
    nextIdx: number,
    opts?: { scrollIntoView?: boolean; fromKeyboard?: boolean },
  ) => {
    if (filtered.length === 0) return;
    const clamped = ((nextIdx % filtered.length) + filtered.length) % filtered.length;
    if (opts?.fromKeyboard) {
      suppressMouseEnterUntilMs = nowPerf() + 140;
    }
    if (clamped !== selectedIndex) {
      const prevIdx = selectedIndex;
      selectedIndex = clamped;
      applySingleRowVisual(renderedRowRefs[prevIdx], false);
      applySingleRowVisual(renderedRowRefs[selectedIndex], true);
      scheduleDryRunProbe();
    }
    if (opts?.scrollIntoView) {
      const targetRow = renderedRowRefs[selectedIndex]?.row;
      try {
        targetRow?.scrollIntoView?.({ block: "nearest" });
      } catch {
        // Ignore mock DOM scroll errors
      }
    }
  };

  const stepSelection = (delta: 1 | -1) => {
    if (filtered.length === 0) return;
    let candidateIdx = selectedIndex;
    for (let step = 0; step < filtered.length; step += 1) {
      candidateIdx = ((candidateIdx + delta) % filtered.length + filtered.length) % filtered.length;
      if (!isCurrentCandidate(filtered[candidateIdx])) {
        setSelectedIndexFast(candidateIdx, { scrollIntoView: true, fromKeyboard: true });
        return;
      }
    }
    setSelectedIndexFast(candidateIdx, { scrollIntoView: true, fromKeyboard: true });
  };

  const executeMoveTo = async (candidate: ProjectJumpCandidate | undefined) => {
    if (!candidate || isSubmitting) return;
    if (isCurrentCandidate(candidate)) {
      activeDryRunError = copy.sameProjectBlocked;
      renderCompatStrip();
      return;
    }
    if (
      activeDryRun &&
      !activeDryRun.canMove &&
      activeDryRun.targetProject.projectId === candidate.projectId &&
      activeDryRun.requestedMode === selectedMode
    ) {
      renderCompatStrip();
      return;
    }

    isSubmitting = true;
    renderCompatStrip();

    try {
      const res = await options.call({
        action: "move",
        workspaceId: wsContext.workspaceId,
        targetProjectId: candidate.projectId,
        mode: selectedMode,
        includeChildWorkspaces,
        source: options.source ?? "ui",
      });

      bridgeActive = res.bridgeActive;
      recordMoveThreadReceipt(
        {
          action: "move",
          workspaceId: wsContext.workspaceId,
          targetProjectId: candidate.projectId,
          mode: selectedMode,
          ok: res.ok,
          outcome: res.message,
        },
        win,
      );

      if (!res.ok) {
        isSubmitting = false;
        activeDryRunError = res.bridgeActive ? res.error || res.message : null;
        renderCompatStrip();
        return;
      }

      const movedTitle = res.moveResult?.workspaceTitle || wsContext.title;
      const targetName = candidate.projectName;
      const entryId = res.moveResult?.entryId;
      closeModal();

      // Smooth sidebar reveal under target project (DESIGN.md Rule #6: zero inline row.style mutations)
      clearSidebarJumpFlashes(doc);
      locateProjectInSidebar(
        {
          projectId: candidate.projectId,
          projectKey: candidate.projectKey,
          projectName: candidate.projectName,
          expandIfCollapsed: true,
          highlightFlash: true,
        },
        doc,
        win,
      );
      focusWorkspaceInApp(wsContext.workspaceId, candidate.projectId, doc, win, {
        projectKey: candidate.projectKey,
        projectName: candidate.projectName,
      });

      showMoveThreadResultToast({
        doc,
        win,
        text: copy.movedToast(movedTitle, targetName),
        undoLabel: res.moveResult?.canUndo ? copy.undoBtn : undefined,
        undoingLabel: copy.undoing,
        onUndo: res.moveResult?.canUndo
          ? async () => {
              const undoRes = await options.call({
                action: "undo",
                entryId,
                source: "ui",
              });
              recordMoveThreadReceipt(
                {
                  action: "undo",
                  workspaceId: wsContext.workspaceId,
                  targetProjectId: undoRes.undoResult?.restoredProjectId ?? undefined,
                  ok: undoRes.ok,
                  outcome: undoRes.message,
                },
                win,
              );
              if (undoRes.ok) {
                clearSidebarJumpFlashes(doc);
                const restoredProjId = undoRes.undoResult?.restoredProjectId ?? wsContext.currentProjectId;
                if (restoredProjId) {
                  locateProjectInSidebar(
                    {
                      projectId: restoredProjId,
                      projectName: wsContext.currentProjectName,
                      expandIfCollapsed: true,
                      highlightFlash: true,
                    },
                    doc,
                    win,
                  );
                }
                showMoveThreadResultToast({
                  doc,
                  win,
                  text: copy.undoneToast(
                    movedTitle,
                    wsContext.currentProjectName || restoredProjId || "",
                  ),
                });
              } else {
                showMoveThreadResultToast({
                  doc,
                  win,
                  text: `${copy.undoFailedPrefix}${undoRes.error || undoRes.message}`,
                  isError: true,
                });
              }
            }
          : undefined,
      });
    } catch (err) {
      isSubmitting = false;
      activeDryRunError = `${copy.moveFailedPrefix}${err instanceof Error ? err.message : String(err)}`;
      renderCompatStrip();
    }
  };

  const computeFiltered = (rawQuery: string): ProjectJumpCandidate[] => {
    const q = rawQuery.trim();
    if (!q) return [...allCandidates];
    const scored: ProjectJumpCandidate[] = [];
    allCandidates.forEach((item) => {
      const prepared =
        preparedByProjectId.get(item.projectId) ?? prepareProjectJumpSearchEntry(item);
      const score = scorePreparedProjectJumpQuery(prepared, q);
      if (score > 0) {
        scored.push({
          ...item,
          score: score + Math.min(25, item.activeWorkspaceCount * 2),
        });
      }
    });
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.projectName.localeCompare(b.projectName);
    });
    return scored;
  };

  const renderList = () => {
    renderedRowRefs = [];
    countPill.textContent = `${filtered.length} / ${allCandidates.length}`;

    if (filtered.length === 0) {
      const emptyEl = doc.createElement("div");
      emptyEl.setAttribute?.("data-testid", "paseo-finder-move-thread-empty");
      emptyEl.textContent = copy.emptyList;
      if (emptyEl.style) {
        emptyEl.style.padding = "24px 16px";
        emptyEl.style.textAlign = "center";
        emptyEl.style.color = tokens.foregroundMuted;
        emptyEl.style.fontSize = "13px";
      }
      if (typeof listContainer.replaceChildren === "function") {
        listContainer.replaceChildren(emptyEl);
      } else {
        if (listContainer.innerHTML !== undefined) listContainer.innerHTML = "";
        listContainer.appendChild?.(emptyEl);
      }
      return;
    }

    if (selectedIndex >= filtered.length) {
      selectedIndex = findFirstSelectableIndex(filtered);
    }

    const newRows: MinimalElement[] = [];
    // Use `.forEach` (never `for (let/const)` closures) for strict Hermes safety.
    filtered.forEach((item, idx) => {
      const isCurrent = isCurrentCandidate(item);
      const isSelected = idx === selectedIndex;

      const row = doc.createElement("div");
      row.setAttribute?.("data-testid", `paseo-finder-move-thread-item-${item.projectId}`);
      row.setAttribute?.("data-selected", isSelected ? "true" : "false");
      row.setAttribute?.("data-current-project", isCurrent ? "true" : "false");
      if (isCurrent) {
        row.setAttribute?.("aria-disabled", "true");
      }
      if (row.style) {
        row.style.display = "flex";
        row.style.flexDirection = "row";
        row.style.alignItems = "center";
        row.style.justifyContent = "space-between";
        row.style.gap = "12px";
        row.style.padding = "8px 16px";
        row.style.cursor = isCurrent ? "not-allowed" : "pointer";
        row.style.opacity = isCurrent ? "0.52" : "1";
        row.style.backgroundColor = isSelected
          ? isLight
            ? tokens.surface2
            : tokens.surface1
          : "transparent";
      }

      const visual = resolveProjectVisualFast({
        projectId: item.projectId,
        projectKey: item.projectKey,
        projectName: item.projectName,
      });

      const iconBadge = doc.createElement("div");
      iconBadge.setAttribute?.("data-testid", `paseo-finder-move-thread-icon-${item.projectId}`);
      if (iconBadge.style) {
        iconBadge.style.width = "18px";
        iconBadge.style.height = "18px";
        iconBadge.style.borderRadius = "4.5px";
        iconBadge.style.backgroundColor = visual.backgroundColor;
        iconBadge.style.color = "#ffffff";
        iconBadge.style.fontSize = "11px";
        iconBadge.style.fontWeight = "600";
        iconBadge.style.display = "inline-flex";
        iconBadge.style.alignItems = "center";
        iconBadge.style.justifyContent = "center";
        iconBadge.style.flexShrink = "0";
        iconBadge.style.overflow = "hidden";
      }
      if (visual.iconDataUri) {
        const img = doc.createElement("img");
        img.setAttribute?.("src", visual.iconDataUri);
        if (img.style) {
          img.style.width = "18px";
          img.style.height = "18px";
          img.style.objectFit = "cover";
        }
        iconBadge.appendChild?.(img);
      } else {
        iconBadge.textContent = visual.initial;
      }

      const mainWrap = doc.createElement("div");
      if (mainWrap.style) {
        mainWrap.style.display = "flex";
        mainWrap.style.flexDirection = "row";
        mainWrap.style.alignItems = "center";
        mainWrap.style.gap = "12px";
        mainWrap.style.minWidth = "0";
        mainWrap.style.flex = "1";
      }

      const leftCol = doc.createElement("div");
      if (leftCol.style) {
        leftCol.style.display = "flex";
        leftCol.style.flexDirection = "column";
        leftCol.style.gap = "2px";
        leftCol.style.minWidth = "0";
        leftCol.style.flex = "1";
      }

      const topLine = doc.createElement("div");
      if (topLine.style) {
        topLine.style.display = "flex";
        topLine.style.flexDirection = "row";
        topLine.style.alignItems = "center";
        topLine.style.gap = "7px";
      }

      const nameEl = doc.createElement("span");
      nameEl.textContent = item.projectName;
      if (nameEl.style) {
        nameEl.style.color = tokens.foreground;
        nameEl.style.fontSize = "14px";
        nameEl.style.fontWeight = "500";
        nameEl.style.whiteSpace = "nowrap";
        nameEl.style.overflow = "hidden";
        nameEl.style.textOverflow = "ellipsis";
      }

      const threadsBadge = doc.createElement("span");
      threadsBadge.textContent =
        item.activeWorkspaceCount === 0
          ? copy.emptyThreads
          : item.activeWorkspaceCount === 1
            ? copy.singleThread
            : `${item.activeWorkspaceCount} ${copy.threadsSuffix}`;
      if (threadsBadge.style) {
        threadsBadge.style.fontSize = "11px";
        threadsBadge.style.color =
          item.activeWorkspaceCount > 0
            ? tokens.foregroundMuted
            : tokens.foregroundExtraMuted;
        threadsBadge.style.backgroundColor = isSelected ? tokens.surface0 : tokens.surface2;
        threadsBadge.style.border = `1px solid ${tokens.border}`;
        threadsBadge.style.padding = "0px 6px";
        threadsBadge.style.borderRadius = "999px";
        threadsBadge.style.flexShrink = "0";
      }

      topLine.appendChild?.(nameEl);
      topLine.appendChild?.(threadsBadge);

      const bottomLine = doc.createElement("div");
      bottomLine.textContent = item.shortPath;
      if (bottomLine.style) {
        bottomLine.style.color = tokens.foregroundMuted;
        bottomLine.style.fontSize = "12px";
        bottomLine.style.whiteSpace = "nowrap";
        bottomLine.style.overflow = "hidden";
        bottomLine.style.textOverflow = "ellipsis";
      }

      leftCol.appendChild?.(topLine);
      leftCol.appendChild?.(bottomLine);
      mainWrap.appendChild?.(iconBadge);
      mainWrap.appendChild?.(leftCol);
      row.appendChild?.(mainWrap);

      if (isCurrent) {
        const curBadge = doc.createElement("span");
        curBadge.setAttribute?.("data-testid", "paseo-finder-move-thread-current-badge");
        curBadge.textContent = copy.currentBadge;
        if (curBadge.style) {
          curBadge.style.fontSize = "11px";
          curBadge.style.fontWeight = "500";
          curBadge.style.padding = "2px 7px";
          curBadge.style.borderRadius = "6px";
          curBadge.style.backgroundColor = tokens.surface2;
          curBadge.style.border = `1px solid ${tokens.border}`;
          curBadge.style.color = tokens.foregroundMuted;
          curBadge.style.flexShrink = "0";
        }
        row.appendChild?.(curBadge);
      }

      const rowIndex = renderedRowRefs.length;
      renderedRowRefs.push({ row, threadsBadge, isCurrent });

      row.addEventListener?.("mouseenter", () => {
        if (nowPerf() < suppressMouseEnterUntilMs) return;
        if (!isCurrent && selectedIndex !== rowIndex) {
          setSelectedIndexFast(rowIndex, { scrollIntoView: false, fromKeyboard: false });
        }
      });

      row.addEventListener?.("click", (ev) => {
        const me = ev as MinimalMouseEvent;
        me.preventDefault?.();
        me.stopPropagation?.();
        if (isCurrent) return;
        setSelectedIndexFast(rowIndex, { scrollIntoView: false, fromKeyboard: false });
        void executeMoveTo(item);
      });

      newRows.push(row);
    });

    if (typeof listContainer.replaceChildren === "function") {
      listContainer.replaceChildren(...newRows);
    } else {
      if (listContainer.innerHTML !== undefined) listContainer.innerHTML = "";
      newRows.forEach((r) => {
        listContainer.appendChild?.(r);
      });
    }
  };

  keepFolderBtn.addEventListener?.("click", (ev) => {
    const me = ev as MinimalMouseEvent;
    me.preventDefault?.();
    me.stopPropagation?.();
    if (selectedMode === "project_only") return;
    selectedMode = "project_only";
    activeDryRun = null;
    activeDryRunError = null;
    syncModeToggleVisual();
    scheduleDryRunProbe();
  });

  moveFolderBtn.addEventListener?.("click", (ev) => {
    const me = ev as MinimalMouseEvent;
    me.preventDefault?.();
    me.stopPropagation?.();
    if (selectedMode === "move_cwd") return;
    selectedMode = "move_cwd";
    activeDryRun = null;
    activeDryRunError = null;
    syncModeToggleVisual();
    scheduleDryRunProbe();
  });

  childCheckbox.addEventListener?.("change", () => {
    includeChildWorkspaces = Boolean((childCheckbox as unknown as { checked?: boolean }).checked);
    scheduleDryRunProbe();
  });

  if (options.initialQuery) {
    filtered = computeFiltered(options.initialQuery);
  }
  selectedIndex = findFirstSelectableIndex(filtered);
  renderList();

  searchInput.addEventListener?.("input", () => {
    filtered = computeFiltered(searchInput.value ?? "");
    selectedIndex = findFirstSelectableIndex(filtered);
    renderList();
    scheduleDryRunProbe();
  });

  const handleModalNavigationKey = (ke: MinimalKeyboardEvent): boolean => {
    if (ke.key === "Escape") {
      ke.preventDefault?.();
      ke.stopPropagation?.();
      ke.stopImmediatePropagation?.();
      closeModal();
      return true;
    }
    if (ke.key === "ArrowDown") {
      ke.preventDefault?.();
      ke.stopPropagation?.();
      ke.stopImmediatePropagation?.();
      stepSelection(1);
      return true;
    }
    if (ke.key === "ArrowUp") {
      ke.preventDefault?.();
      ke.stopPropagation?.();
      ke.stopImmediatePropagation?.();
      stepSelection(-1);
      return true;
    }
    if (ke.key === "Tab") {
      ke.preventDefault?.();
      ke.stopPropagation?.();
      ke.stopImmediatePropagation?.();
      selectedMode = selectedMode === "project_only" ? "move_cwd" : "project_only";
      activeDryRun = null;
      activeDryRunError = null;
      syncModeToggleVisual();
      scheduleDryRunProbe();
      return true;
    }
    if (ke.key === "Enter" && !ke.isComposing && ke.keyCode !== 229) {
      ke.preventDefault?.();
      ke.stopPropagation?.();
      ke.stopImmediatePropagation?.();
      void executeMoveTo(filtered[selectedIndex]);
      return true;
    }
    return false;
  };

  searchInput.addEventListener?.("keydown", (ev) => {
    handleModalNavigationKey(ev as MinimalKeyboardEvent);
  });

  const isFocusInsideCard = (): boolean => {
    const active = doc.activeElement ?? null;
    if (!active) return false;
    if (active === searchInput || active === card) return true;
    let cur: MinimalElement | null | undefined = active;
    for (let depth = 0; cur && depth < 12; depth += 1) {
      if (cur === card) return true;
      cur = cur.parentElement ?? null;
    }
    return false;
  };

  const reclaimSearchFocus = () => {
    if (closed || isFocusInsideCard()) return;
    searchInput.focus?.();
  };

  if (win?.addEventListener) {
    const onModalWinKeydown = (ev: unknown) => {
      if (closed) return;
      const ke = ev as MinimalKeyboardEvent;
      if (handleModalNavigationKey(ke)) return;
      // Guard against host MenuOverlay teardown asynchronously restoring focus to the
      // background chat composer <textarea> right after clicking "Move to project...".
      if (
        !isFocusInsideCard() &&
        !ke.metaKey &&
        !ke.ctrlKey &&
        !ke.altKey &&
        typeof ke.key === "string" &&
        ke.key.length === 1
      ) {
        searchInput.focus?.();
      }
    };
    win.addEventListener("keydown", onModalWinKeydown, true);
    removeModalWinKeyListener = () => {
      win.removeEventListener("keydown", onModalWinKeydown, true);
    };
  }

  backdrop.appendChild?.(card);
  mountPluginModalPopover(backdrop, doc.body);

  searchInput.focus?.();
  win?.requestAnimationFrame?.(() => {
    reclaimSearchFocus();
  });
  const focusTimer60 = setTimeout(reclaimSearchFocus, 60);
  (focusTimer60 as { unref?: () => void })?.unref?.();
  focusTimers.push(focusTimer60);
  const focusTimer160 = setTimeout(reclaimSearchFocus, 160);
  (focusTimer160 as { unref?: () => void })?.unref?.();
  focusTimers.push(focusTimer160);
  scheduleDryRunProbe();

  // Refresh candidates in background if seeded from cache so freshly added projects appear
  if (seededCandidates.length > 0 && !options.initialCandidates) {
    void options
      .listProjects("")
      .then((fresh) => {
        if (closed || !Array.isArray(fresh) || fresh.length === 0) return;
        allCandidates = fresh;
        wsContext = resolveWorkspaceContextFast(wsContext.workspaceId, allCandidates, doc, win);
        sourceTitleEl.textContent = `${copy.sourcePrefix}${wsContext.title}`;
        if (wsContext.currentProjectName) {
          sourceProjPill.textContent = wsContext.currentProjectName;
          if (sourceProjPill.style) sourceProjPill.style.display = "inline-flex";
        }
        rebuildSearchIndex(allCandidates);
        filtered = computeFiltered(searchInput.value ?? "");
        selectedIndex = findFirstSelectableIndex(filtered);
        renderList();
        scheduleDryRunProbe();
      })
      .catch(() => {
        // Keep seeded list
      });
  }

  recordMoveThreadReceipt(
    {
      action: "open",
      workspaceId: wsContext.workspaceId,
      mode: selectedMode,
      ok: true,
      outcome: `Opened picker for ${wsContext.title}`,
    },
    win,
  );

  return backdrop;
}

// ---------------------------------------------------------------------------
// Global Enhancer & DevTools Bridge (`window.__paseoFinderMoveThread`)
// ---------------------------------------------------------------------------

export function getMoveThreadClientStatus(
  win?: MinimalWindow | Window | null,
): MoveThreadClientStatus {
  const targetWin = resolveExplicitWebWindow<MinimalWindow>(win as MinimalWindow | null | undefined);
  const prefs = readMoveThreadPrefs(targetWin?.localStorage);
  const activeSpec = resolveMoveThreadShortcutSpec(prefs);
  const activeChord = resolveMoveThreadShortcutChord(prefs);
  return {
    installed: installedFlag,
    prefs,
    activeSpec,
    activeChord,
    displayShortcut: formatMoveThreadShortcutBadge(prefs, targetWin),
    modalOpen: Boolean(activeModalEl),
    lastTargetWorkspaceId,
    receipts: readMoveThreadReceipts(targetWin),
  };
}

function extractSidebarRowWorkspaceIdFromTarget(target: MinimalElement | null): string | null {
  let cur: MinimalElement | null = target;
  for (let depth = 0; cur && depth < 16; depth += 1) {
    const tid = cur.getAttribute?.("data-testid") ?? "";
    if (tid.startsWith("sidebar-workspace-row-")) {
      const parsed = parseSidebarWorkspaceRowTestId(tid);
      return parsed?.workspaceId ?? normalizeMoveThreadWorkspaceId(tid);
    }
    cur = cur.parentElement ?? null;
  }
  return null;
}

export function installMoveThreadEnhancer(opts: MoveThreadEnhancerOptions): () => void {
  const win = resolveExplicitWebWindow<MinimalWindow>(opts.win as MinimalWindow | null | undefined);
  if (!win || !win.document) return () => {};
  const doc = win.document;

  installedEnhancerOptions = opts;
  installedFlag = true;

  const onPointerMove = (ev: unknown) => {
    const me = ev as MinimalMouseEvent;
    lastHoveredWorkspaceId = extractSidebarRowWorkspaceIdFromTarget(me.target ?? null);
  };

  const onPointerDown = (ev: unknown) => {
    const me = ev as MinimalMouseEvent;
    const hit = extractSidebarRowWorkspaceIdFromTarget(me.target ?? null);
    if (hit) {
      lastClickedWorkspaceId = hit;
      lastClickedWorkspaceAtMs = Date.now();
    }
  };

  const onKeyDown = (ev: unknown) => {
    const ke = ev as MinimalKeyboardEvent;
    const prefs = readMoveThreadPrefs(win.localStorage);
    if (!isMoveThreadKeyboardEvent(ke, prefs, doc, win)) return;

    ke.preventDefault?.();
    ke.stopPropagation?.();
    ke.stopImmediatePropagation?.();

    if (activeModalEl) {
      closeMoveThreadModal();
      return;
    }

    const targetWsId = resolveMoveThreadTargetWorkspaceId({
      doc,
      win,
      hoveredWorkspaceId: lastHoveredWorkspaceId,
      clickedWorkspaceId: lastClickedWorkspaceId,
      clickedAtMs: lastClickedWorkspaceAtMs,
      fallbackWorkspaceId: opts.getFallbackWorkspaceId?.(),
    });
    dismissNativeMenu(win, doc);
    void openMoveThreadModal(
      {
        workspaceId: targetWsId ?? undefined,
        source: "shortcut",
        call: opts.call,
        listProjects: opts.listProjects,
        getLocale: opts.getLocale,
        getFallbackWorkspaceId: opts.getFallbackWorkspaceId,
      },
      doc,
      win,
    );
  };

  doc.addEventListener("pointermove", onPointerMove, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  win.addEventListener("keydown", onKeyDown, true);

  const unregisterMenuDecorator = registerSidebarWorkspaceMenuDecorator((ctx) =>
    injectMoveThreadContextMenuItem({
      doc: ctx.doc,
      parentMenu: ctx.parentMenu,
      sampleMenuRow: ctx.sampleMenuRow,
      workspaceKey: ctx.workspaceKey,
      win: ctx.win ?? win,
      getLocale: opts.getLocale,
      onTrigger: (wsId) => {
        void openMoveThreadModal(
          {
            workspaceId: wsId,
            source: "context-menu",
            call: opts.call,
            listProjects: opts.listProjects,
            getLocale: opts.getLocale,
            getFallbackWorkspaceId: opts.getFallbackWorkspaceId,
          },
          ctx.doc,
          ctx.win ?? win,
        );
      },
    }),
  );

  const bridge = {
    status: () => getMoveThreadClientStatus(win),
    open: (workspaceId?: string, initialQuery?: string) =>
      openMoveThreadModal(
        {
          workspaceId,
          initialQuery,
          source: "ui",
          call: opts.call,
          listProjects: opts.listProjects,
          getLocale: opts.getLocale,
          getFallbackWorkspaceId: opts.getFallbackWorkspaceId,
        },
        doc,
        win,
      ),
    close: () => closeMoveThreadModal(),
    dryRun: (
      workspaceId: string,
      targetProjectId: string,
      mode?: MoveThreadMode,
      includeChildWorkspaces?: boolean,
    ): Promise<MoveThreadRpcResult> =>
      opts.call({
        action: "dry_run",
        workspaceId,
        targetProjectId,
        mode,
        includeChildWorkspaces,
        source: "ui",
      }),
    move: (
      workspaceId: string,
      targetProjectId: string,
      mode?: MoveThreadMode,
      includeChildWorkspaces?: boolean,
    ): Promise<MoveThreadRpcResult> =>
      opts.call({
        action: "move",
        workspaceId,
        targetProjectId,
        mode,
        includeChildWorkspaces,
        source: "ui",
      }),
    undo: (entryId?: string): Promise<MoveThreadRpcResult> =>
      opts.call({
        action: "undo",
        entryId,
        source: "ui",
      }),
  };

  (win as unknown as Record<string, unknown>)[GLOBAL_BRIDGE_KEY] = bridge;

  return () => {
    unregisterMenuDecorator();
    doc.removeEventListener("pointermove", onPointerMove, true);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    win.removeEventListener("keydown", onKeyDown, true);
    closeMoveThreadModal();
    dismissMoveThreadToast();
    if (installedEnhancerOptions === opts) {
      installedEnhancerOptions = null;
      installedFlag = false;
    }
    const winAny = win as unknown as Record<string, unknown>;
    if (winAny[GLOBAL_BRIDGE_KEY] === bridge) {
      delete winAny[GLOBAL_BRIDGE_KEY];
    }
  };
}
