import { Platform } from "react-native";
import {
  type InlineRenameCaretPosition,
  type InlineRenameShortcutPreset,
  type InlineRenameSource,
  type LabelNumberShortcutMode,
  type LabelShortcutCombo,
  type OpenerTarget,
  type PreparedProjectJumpSearchEntry,
  type ProjectJumpCandidate,
  type QuickJumpAction,
  type SidebarDropBehavior,
  SUPPORTED_IMAGE_EXTENSIONS,
  WORKSPACE_LABEL_COLORS,
  type WorkspaceLabelColor,
  prepareProjectJumpSearchEntry,
  scorePreparedProjectJumpQuery,
  scoreProjectJumpQuery,
} from "../shared/contracts";
import {
  type ParsedShortcutChord,
  formatProjectPickerShortcutDisplay,
  matchesParsedShortcutChord,
  parseProjectPickerShortcutChord,
} from "./project-picker-shortcut-web";
import { PASEO_IDENTITY_BG_HEX, PASEO_THEMES } from "../shared/paseo-theme";
import { splitPinPrefix } from "../shared/pin-prefix";
import {
  LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
  LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
  SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
  WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
} from "../shared/legacy-coexistence-dom";
import { sanitizeLeakedAntigravitySystemMessages } from "../shared/timeline-message-sanitizer";
import { isSanitizeLeakedSystemMessagesEnabled } from "./timeline-history-shield-web";
import { getCatalogForLocale, isChineseLocale } from "./i18n";
import { createKeyedSerialQueue } from "./keyed-serial";
import {
  MAX_NUMBERED_LABEL_CHIPS,
  labelHintTextFor,
  resolveLabelDigitAction,
} from "./label-quick-pick";
import {
  createSidebarProjectVisualResolver,
  resolveSidebarProjectVisual,
  syncPaseoThemeCssVariables,
} from "./theme-web";
import {
  recordFlap,
  subscribeDomMutations,
  type DomMutationSubscription,
} from "./dom-observer-bus";
import {
  classifyHostLocality,
  getLegacyPeerState,
  getWindowLeaderStatus,
  type WindowHostLocality,
} from "./window-leader";
import { hasLegacyStyleFingerprint } from "../shared/sidebar-child-sessions";
import {
  TITLE_HOLD_FLAP_MODULE,
  TITLE_HOLD_FLAP_SURFACE,
  TITLE_HOLD_POST_DROP_RESYNC_MS,
  applySessionShortcutEventGuards,
  classifySessionHostOwnership,
  decideSessionShortcutAction,
  extractOwnServerIdFromStack,
  extractServerIdFromRoutePath,
  extractServerIdFromWorkspaceRef,
  isEventFromSidebarWorkspaceMenu,
  normalizeExplicitHostServerId,
  normalizeServerId,
  recordTitleHoldRevertAndCheckDrop,
  resolvePreKeypressTitleForDoneToggle,
  type SessionHostOwnership,
  type SessionShortcutDecision,
  type ShortcutActionKind,
} from "../shared/shortcut-ownership";
import {
  markPluginInjected,
  mountPluginModalPopover,
  unmountPluginModalPopover,
} from "./dom-overlay-guard";
import { triggerSidebarGroupingFromShortcut } from "./sidebar-grouping-shortcut-web";
import {
  findCadenceScheduleForWorkspace,
  findVisibleHeaderTitleElement,
  triggerRunScheduleNow,
  CADENCE_TIMER_SVG,
} from "./schedule-runs-web";
import {
  type MetroWindow,
  getMetroModuleMap,
  requireMetroExport,
  resolveExplicitWebWindow,
} from "./metro-registry";
import {
  type ThreadHistoryDirection,
  type ThreadHistoryDocument,
  type ThreadHistoryNavigateCallbacks,
  type ThreadHistoryNavigationResult,
  type ThreadHistoryStatusSnapshot,
  type ThreadHistoryWindow,
  type ThreadVisitEntry,
  type ThreadVisitHistoryState,
  clearThreadVisitHistory,
  getThreadHistoryStatus,
  navigateThreadHistory,
  resetThreadHistoryStateForTests,
  syncThreadVisitFromHost,
} from "./thread-history-web";

export {
  clearThreadVisitHistory,
  getThreadHistoryStatus,
  navigateThreadHistory,
  resetThreadHistoryStateForTests,
  syncThreadVisitFromHost,
  type ThreadHistoryDirection,
  type ThreadHistoryNavigationResult,
  type ThreadHistoryStatusSnapshot,
  type ThreadVisitEntry,
  type ThreadVisitHistoryState,
};

export const LABEL_COLOR_HEX: Record<WorkspaceLabelColor, string> = PASEO_IDENTITY_BG_HEX;

export interface MinimalStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface MinimalElement {
  tagName?: string;
  textContent?: string | null;
  innerHTML?: string;
  className?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  readOnly?: boolean;
  disabled?: boolean;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  scrollLeft?: number;
  parentElement?: MinimalElement | null;
  nextSibling?: MinimalElement | null;
  previousElementSibling?: MinimalElement | null;
  children?: ArrayLike<MinimalElement>;
  style?: Record<string, string>;
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
  removeAttribute?(name: string): void;
  closest?(selector: string): MinimalElement | null;
  querySelector?(selector: string): MinimalElement | null;
  querySelectorAll?(selector: string): ArrayLike<MinimalElement>;
  appendChild?(child: MinimalElement): void;
  insertBefore?(newNode: MinimalElement, referenceNode: MinimalElement | null): void;
  cloneNode?(deep?: boolean): MinimalElement;
  remove?(): void;
  replaceChildren?(...nodes: unknown[]): void;
  click?(): void;
  focus?(): void;
  select?(): void;
  dispatchEvent?(event: unknown): boolean;
  setSelectionRange?(
    start: number,
    end: number,
    direction?: "forward" | "backward" | "none",
  ): void;
  scrollIntoView?(
    arg?:
      | boolean
      | {
          behavior?: "auto" | "instant" | "smooth" | string;
          block?: "start" | "center" | "end" | "nearest" | string;
          inline?: "start" | "center" | "end" | "nearest" | string;
        },
  ): void;
  getBoundingClientRect?(): {
    left: number;
    top: number;
    width: number;
    height: number;
  };
  addEventListener?(type: string, listener: (ev: unknown) => void, useCapture?: boolean): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void, useCapture?: boolean): void;
  contains?(other: MinimalElement | null): boolean;
}

export interface MinimalDataTransfer {
  types?: ArrayLike<string>;
  files?: ArrayLike<{ path?: string; name?: string }>;
  dropEffect?: string;
  effectAllowed?: string;
  getData?(format: string): string;
}

export interface MinimalDragEvent {
  clientX?: number;
  clientY?: number;
  altKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  target: MinimalElement | null;
  relatedTarget?: MinimalElement | null;
  dataTransfer?: MinimalDataTransfer | null;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface MinimalMouseEvent {
  clientX: number;
  clientY: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  button?: number;
  defaultPrevented?: boolean;
  target: MinimalElement | null;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
}

export interface MinimalKeyboardEvent {
  key: string;
  code?: string;
  keyCode?: number;
  which?: number;
  isComposing?: boolean;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  target?: MinimalElement | null;
  preventDefault(): void;
  stopPropagation?(): void;
  stopImmediatePropagation?(): void;
}

export interface MinimalDocument {
  head?: MinimalElement | null;
  body?: MinimalElement | null;
  documentElement?: MinimalElement | null;
  activeElement?: MinimalElement | null;
  createElement(tag: string): MinimalElement;
  getElementById?(id: string): MinimalElement | null;
  querySelector(selector: string): MinimalElement | null;
  querySelectorAll(selector: string): ArrayLike<MinimalElement>;
  elementFromPoint?(x: number, y: number): MinimalElement | null;
  addEventListener(type: string, listener: (ev: unknown) => void, useCapture?: boolean): void;
  removeEventListener(type: string, listener: (ev: unknown) => void, useCapture?: boolean): void;
  dispatchEvent?(event: unknown): boolean;
}

export interface MinimalWindow {
  localStorage?: MinimalStorage;
  document?: MinimalDocument;
  navigator?: { language?: string; platform?: string; userAgent?: string };
  location?: { pathname?: string; search?: string };
  history?: {
    pushState?(data: unknown, unused: string, url?: string | null): void;
  };
  paseoDesktop?: {
    webUtils?: {
      getPathForFile?(file: unknown): string;
    };
  };
  __paseoHostRuntimeStore?: unknown;
  innerWidth?: number;
  innerHeight?: number;
  getComputedStyle?(el: MinimalElement): {
    color?: string;
    backgroundColor?: string;
    stroke?: string;
    padding?: string;
    gap?: string;
    minHeight?: string;
    borderRadius?: string;
    fontSize?: string;
    fontWeight?: string;
    fontFamily?: string;
    lineHeight?: string;
    letterSpacing?: string;
  } | null;
  getSelection?(): {
    removeAllRanges?(): void;
  } | null;
  MutationObserver?: new (callback: (mutations?: Array<{ target?: MinimalElement | null }>) => void) => {
    observe(target: unknown, options: Record<string, boolean>): void;
    disconnect(): void;
    takeRecords?(): unknown[];
  };
  KeyboardEvent?: new (type: string, init?: Record<string, unknown>) => unknown;
  PopStateEvent?: new (type: string, init?: Record<string, unknown>) => unknown;
  requestAnimationFrame?(cb: () => void): number;
  cancelAnimationFrame?(id: number): void;
  addEventListener(type: string, listener: (ev: unknown) => void, useCapture?: boolean): void;
  removeEventListener(type: string, listener: (ev: unknown) => void, useCapture?: boolean): void;
  dispatchEvent?(event: unknown): boolean;
}

export function getWebWindow(): MinimalWindow | null {
  if (Platform.OS !== "web") return null;
  const g = globalThis as unknown as { window?: MinimalWindow };
  return g.window ?? null;
}

const LUCIDE_SVGS: Record<
  "FolderOpen" | "Folder" | "FolderPlus" | "ExternalLink" | "Copy",
  string
> = {
  FolderOpen:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
  Folder:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
  FolderPlus:
    '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
  ExternalLink:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
  Copy:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
};

const SIDEBAR_DROP_STORAGE_KEY = "paseo:finder-plugin:sidebar-drop-config";
const INLINE_RENAME_STORAGE_KEY = "paseo:finder-plugin:inline-rename-config";
const QUICK_JUMP_STORAGE_KEY = "paseo:finder-plugin:quick-jump-config";

export interface QuickJumpPreferences {
  enableWorkspaceQuickJump: boolean;
  enableCommandCenterProjectItems: boolean;
  dedupeCommandCenterAgentRows: boolean;
  autoRevealActiveWorkspaceInSidebar: boolean;
  quickJumpDefaultAction: QuickJumpAction;
}

export function syncQuickJumpPreferences(
  prefs: Partial<QuickJumpPreferences>,
  storageOverride?: MinimalStorage | null,
): void {
  const storage =
    storageOverride ?? (Platform.OS === "web" ? getWebWindow()?.localStorage : null);
  if (!storage) return;
  try {
    const existing = readQuickJumpPreferences(storage);
    const merged: QuickJumpPreferences = {
      enableWorkspaceQuickJump:
        prefs.enableWorkspaceQuickJump ?? existing.enableWorkspaceQuickJump,
      enableCommandCenterProjectItems:
        prefs.enableCommandCenterProjectItems ?? existing.enableCommandCenterProjectItems,
      dedupeCommandCenterAgentRows:
        prefs.dedupeCommandCenterAgentRows ?? existing.dedupeCommandCenterAgentRows,
      autoRevealActiveWorkspaceInSidebar:
        prefs.autoRevealActiveWorkspaceInSidebar ??
        existing.autoRevealActiveWorkspaceInSidebar,
      quickJumpDefaultAction:
        prefs.quickJumpDefaultAction ?? existing.quickJumpDefaultAction,
    };
    storage.setItem(QUICK_JUMP_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // Ignore storage write errors
  }
}

export function readQuickJumpPreferences(
  storage?: MinimalStorage | null,
): QuickJumpPreferences {
  const defaults: QuickJumpPreferences = {
    enableWorkspaceQuickJump: true,
    enableCommandCenterProjectItems: true,
    dedupeCommandCenterAgentRows: true,
    autoRevealActiveWorkspaceInSidebar: true,
    quickJumpDefaultAction: "new-workspace",
  };
  if (!storage) return defaults;
  try {
    const raw = storage.getItem(QUICK_JUMP_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<keyof QuickJumpPreferences, unknown>>;
    const action = parsed.quickJumpDefaultAction;
    return {
      enableWorkspaceQuickJump: parsed.enableWorkspaceQuickJump !== false,
      enableCommandCenterProjectItems: parsed.enableCommandCenterProjectItems !== false,
      dedupeCommandCenterAgentRows: parsed.dedupeCommandCenterAgentRows !== false,
      autoRevealActiveWorkspaceInSidebar:
        parsed.autoRevealActiveWorkspaceInSidebar !== false,
      quickJumpDefaultAction:
        action === "open-latest" || action === "locate-sidebar" || action === "create-new"
          ? action
          : "new-workspace",
    };
  } catch {
    return defaults;
  }
}

export interface InlineRenamePreferences {
  enableInlineDoubleClickRename: boolean;
  autoJumpToFirstPlaceInput: boolean;
  inlineRenameCaretPosition: InlineRenameCaretPosition;
  enableQuickRenameAndLabelShortcuts: boolean;
  inlineRenameShortcutPreset: InlineRenameShortcutPreset;
  inlineRenameCustomShortcut: string;
  inlineRenameKeepF2: boolean;
  enableLabelNumberShortcuts: boolean;
  labelNumberShortcutMode: LabelNumberShortcutMode;
  enableThreadNavigationShortcuts: boolean;
  enablePinWorkspaceShortcut: boolean;
  labelShortcutCombo: LabelShortcutCombo;
  enableMarkDoneShortcut: boolean;
  markDonePrefix: string;
  enableDesktopContextMenuHelper: boolean;
  enableCmdClickOpenSystemDefault: boolean;
  cmdClickDefaultTarget: OpenerTarget;
  enableSidebarCmdClickFinder: boolean;
  enableSidebarDeleteKeyArchive: boolean;
}

const VALID_RENAME_SHORTCUT_PRESETS = new Set<string>([
  "alt_r",
  "cmd_ctrl_r",
  "cmd_alt_r",
  "cmd_shift_e",
  "f2_only",
  "custom",
]);

const RENAME_PRESET_TO_SPEC: Record<
  Exclude<InlineRenameShortcutPreset, "custom" | "f2_only">,
  string
> = {
  alt_r: "Alt+R",
  cmd_ctrl_r: "Cmd+Ctrl+R",
  cmd_alt_r: "Mod+Alt+R",
  cmd_shift_e: "Mod+Shift+E",
};

export function syncInlineRenamePreferences(
  prefs: Partial<InlineRenamePreferences>,
  storageOverride?: MinimalStorage | null,
): void {
  const storage =
    storageOverride ?? (Platform.OS === "web" ? getWebWindow()?.localStorage : null);
  if (!storage) return;
  try {
    const existing = readInlineRenamePreferences(storage);
    let nextCaret: InlineRenameCaretPosition = existing.inlineRenameCaretPosition;
    let nextAutoJump: boolean = existing.autoJumpToFirstPlaceInput;

    if (prefs.inlineRenameCaretPosition !== undefined) {
      nextCaret = prefs.inlineRenameCaretPosition;
      nextAutoJump =
        prefs.autoJumpToFirstPlaceInput !== undefined
          ? prefs.autoJumpToFirstPlaceInput
          : nextCaret === "start";
    } else if (prefs.autoJumpToFirstPlaceInput !== undefined) {
      nextAutoJump = prefs.autoJumpToFirstPlaceInput;
      nextCaret = nextAutoJump
        ? "start"
        : existing.inlineRenameCaretPosition === "end"
          ? "end"
          : "select-all";
    }

    const merged: InlineRenamePreferences = {
      enableInlineDoubleClickRename:
        prefs.enableInlineDoubleClickRename ?? existing.enableInlineDoubleClickRename,
      autoJumpToFirstPlaceInput: nextAutoJump,
      inlineRenameCaretPosition: nextCaret,
      enableQuickRenameAndLabelShortcuts:
        prefs.enableQuickRenameAndLabelShortcuts ??
        existing.enableQuickRenameAndLabelShortcuts,
      inlineRenameShortcutPreset:
        prefs.inlineRenameShortcutPreset &&
        VALID_RENAME_SHORTCUT_PRESETS.has(prefs.inlineRenameShortcutPreset)
          ? prefs.inlineRenameShortcutPreset
          : existing.inlineRenameShortcutPreset,
      inlineRenameCustomShortcut:
        typeof prefs.inlineRenameCustomShortcut === "string"
          ? prefs.inlineRenameCustomShortcut.trim()
          : existing.inlineRenameCustomShortcut,
      inlineRenameKeepF2:
        prefs.inlineRenameKeepF2 ?? existing.inlineRenameKeepF2 ?? true,
      enableLabelNumberShortcuts:
        prefs.enableLabelNumberShortcuts ??
        existing.enableLabelNumberShortcuts ??
        true,
      labelNumberShortcutMode:
        prefs.labelNumberShortcutMode ??
        existing.labelNumberShortcutMode ??
        "empty-input",
      enableThreadNavigationShortcuts:
        prefs.enableThreadNavigationShortcuts ??
        existing.enableThreadNavigationShortcuts ??
        true,
      enablePinWorkspaceShortcut:
        prefs.enablePinWorkspaceShortcut ??
        existing.enablePinWorkspaceShortcut ??
        true,
      labelShortcutCombo:
        prefs.labelShortcutCombo ?? existing.labelShortcutCombo ?? "both",
      enableMarkDoneShortcut:
        prefs.enableMarkDoneShortcut ?? existing.enableMarkDoneShortcut,
      markDonePrefix: prefs.markDonePrefix ?? existing.markDonePrefix ?? "d ",
      enableDesktopContextMenuHelper:
        prefs.enableDesktopContextMenuHelper ?? existing.enableDesktopContextMenuHelper,
      enableCmdClickOpenSystemDefault:
        prefs.enableCmdClickOpenSystemDefault ?? existing.enableCmdClickOpenSystemDefault,
      cmdClickDefaultTarget:
        prefs.cmdClickDefaultTarget ?? existing.cmdClickDefaultTarget ?? "system-default",
      enableSidebarCmdClickFinder:
        prefs.enableSidebarCmdClickFinder ?? existing.enableSidebarCmdClickFinder,
      enableSidebarDeleteKeyArchive:
        prefs.enableSidebarDeleteKeyArchive ?? existing.enableSidebarDeleteKeyArchive ?? true,
    };
    storage.setItem(INLINE_RENAME_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // Ignore storage write errors
  }
}

export function readInlineRenamePreferences(
  storage?: MinimalStorage | null,
): InlineRenamePreferences {
  const defaults: InlineRenamePreferences = {
    enableInlineDoubleClickRename: true,
    autoJumpToFirstPlaceInput: true,
    inlineRenameCaretPosition: "start",
    enableQuickRenameAndLabelShortcuts: true,
    inlineRenameShortcutPreset: "alt_r",
    inlineRenameCustomShortcut: "Alt+R",
    inlineRenameKeepF2: true,
    enableLabelNumberShortcuts: true,
    labelNumberShortcutMode: "empty-input",
    enableThreadNavigationShortcuts: true,
    enablePinWorkspaceShortcut: true,
    labelShortcutCombo: "both",
    enableMarkDoneShortcut: true,
    markDonePrefix: "d ",
    enableDesktopContextMenuHelper: true,
    enableCmdClickOpenSystemDefault: true,
    cmdClickDefaultTarget: "system-default",
    enableSidebarCmdClickFinder: true,
    enableSidebarDeleteKeyArchive: true,
  };
  if (!storage) return defaults;
  try {
    const raw = storage.getItem(INLINE_RENAME_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<keyof InlineRenamePreferences, unknown>>;
    const rawCaret = parsed.inlineRenameCaretPosition;
    const hasExplicitAutoJump = typeof parsed.autoJumpToFirstPlaceInput === "boolean";
    const autoJump = hasExplicitAutoJump
      ? Boolean(parsed.autoJumpToFirstPlaceInput)
      : rawCaret === "select-all" || rawCaret === "end"
        ? false
        : true;
    const caretPosition: InlineRenameCaretPosition =
      rawCaret === "select-all" || rawCaret === "end" || rawCaret === "start"
        ? autoJump && rawCaret !== "start" && hasExplicitAutoJump
          ? "start"
          : rawCaret
        : autoJump
          ? "start"
          : "select-all";

    const target = parsed.cmdClickDefaultTarget;
    const validTarget: OpenerTarget =
      target === "finder-reveal" ||
      target === "finder-folder" ||
      target === "system-preview" ||
      target === "system-default" ||
      target === "quicklook" ||
      target === "antigravity" ||
      target === "cursor" ||
      target === "vscode" ||
      target === "terminal"
        ? target
        : "system-default";

    const rawCombo = parsed.labelShortcutCombo;
    const labelShortcutCombo: LabelShortcutCombo =
      rawCombo === "cmd_l" || rawCombo === "cmd_shift_l" || rawCombo === "both"
        ? rawCombo
        : "both";

    const labelNumberShortcutMode: LabelNumberShortcutMode =
      parsed.labelNumberShortcutMode === "modifier-only" ? "modifier-only" : "empty-input";

    const rawRenamePreset = parsed.inlineRenameShortcutPreset;
    const inlineRenameShortcutPreset: InlineRenameShortcutPreset =
      typeof rawRenamePreset === "string" && VALID_RENAME_SHORTCUT_PRESETS.has(rawRenamePreset)
        ? (rawRenamePreset as InlineRenameShortcutPreset)
        : "alt_r";

    const inlineRenameCustomShortcut =
      typeof parsed.inlineRenameCustomShortcut === "string" &&
      parsed.inlineRenameCustomShortcut.trim().length > 0
        ? parsed.inlineRenameCustomShortcut.trim()
        : "Alt+R";

    return {
      enableInlineDoubleClickRename: parsed.enableInlineDoubleClickRename !== false,
      autoJumpToFirstPlaceInput: caretPosition === "start",
      inlineRenameCaretPosition: caretPosition,
      enableQuickRenameAndLabelShortcuts:
        parsed.enableQuickRenameAndLabelShortcuts !== false,
      inlineRenameShortcutPreset,
      inlineRenameCustomShortcut,
      inlineRenameKeepF2: parsed.inlineRenameKeepF2 !== false,
      enableLabelNumberShortcuts: parsed.enableLabelNumberShortcuts !== false,
      labelNumberShortcutMode,
      enableThreadNavigationShortcuts:
        parsed.enableThreadNavigationShortcuts !== false,
      enablePinWorkspaceShortcut:
        parsed.enablePinWorkspaceShortcut !== false,
      labelShortcutCombo,
      enableMarkDoneShortcut: parsed.enableMarkDoneShortcut !== false,
      markDonePrefix:
        typeof parsed.markDonePrefix === "string" && parsed.markDonePrefix.length > 0
          ? parsed.markDonePrefix
          : "d ",
      enableDesktopContextMenuHelper: parsed.enableDesktopContextMenuHelper !== false,
      enableCmdClickOpenSystemDefault: parsed.enableCmdClickOpenSystemDefault !== false,
      cmdClickDefaultTarget: validTarget,
      enableSidebarCmdClickFinder: parsed.enableSidebarCmdClickFinder !== false,
      enableSidebarDeleteKeyArchive: parsed.enableSidebarDeleteKeyArchive !== false,
    };
  } catch {
    return defaults;
  }
}

export function applyInlineInputCaret(
  inputEl: MinimalElement,
  caretPosition: InlineRenameCaretPosition = "start",
): { selectionStart: number; selectionEnd: number; scrollLeft: number } {
  const len = (inputEl.value ?? "").length;
  inputEl.focus?.();
  if (caretPosition === "start") {
    inputEl.setSelectionRange?.(0, 0, "none");
    inputEl.selectionStart = 0;
    inputEl.selectionEnd = 0;
    inputEl.scrollLeft = 0;
    return { selectionStart: 0, selectionEnd: 0, scrollLeft: 0 };
  }
  if (caretPosition === "end") {
    inputEl.setSelectionRange?.(len, len, "none");
    inputEl.selectionStart = len;
    inputEl.selectionEnd = len;
    return { selectionStart: len, selectionEnd: len, scrollLeft: len };
  }
  inputEl.select?.();
  inputEl.setSelectionRange?.(0, len, "forward");
  inputEl.selectionStart = 0;
  inputEl.selectionEnd = len;
  return { selectionStart: 0, selectionEnd: len, scrollLeft: 0 };
}

export function syncSidebarDropPreferences(
  enabled: boolean,
  defaultBehavior: SidebarDropBehavior = "open-or-create",
): void {
  if (Platform.OS !== "web") return;
  const storage = getWebWindow()?.localStorage;
  if (!storage) return;
  try {
    storage.setItem(
      SIDEBAR_DROP_STORAGE_KEY,
      JSON.stringify({ enabled, defaultBehavior }),
    );
  } catch {
    // Ignore storage write errors
  }
}

export function readSidebarDropPreferences(storage?: MinimalStorage | null): {
  enabled: boolean;
  defaultBehavior: SidebarDropBehavior;
} {
  if (!storage) {
    return { enabled: true, defaultBehavior: "open-or-create" };
  }
  try {
    const raw = storage.getItem(SIDEBAR_DROP_STORAGE_KEY);
    if (!raw) return { enabled: true, defaultBehavior: "open-or-create" };
    const parsed = JSON.parse(raw) as {
      enabled?: unknown;
      defaultBehavior?: unknown;
    };
    return {
      enabled: parsed.enabled !== false,
      defaultBehavior:
        parsed.defaultBehavior === "always-create" ? "always-create" : "open-or-create",
    };
  } catch {
    return { enabled: true, defaultBehavior: "open-or-create" };
  }
}

export function syncImagePanelAssociations(
  pluginId: string,
  panelId: string,
  enabled: boolean,
): void {
  if (Platform.OS !== "web" || !enabled) return;
  const win = getWebWindow();
  const storage = win?.localStorage;
  if (!storage) return;

  const targetId = `plugin:${pluginId}/${panelId}`;
  const candidateKeys = ["@paseo:app-settings", "@paseo:settings", "paseo:app-settings"];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.includes("settings") && !candidateKeys.includes(k)) {
        candidateKeys.push(k);
      }
    }
    for (const key of candidateKeys) {
      const raw = storage.getItem(key);
      if (!raw) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const assoc =
        parsed.filePanelAssociations && typeof parsed.filePanelAssociations === "object"
          ? { ...(parsed.filePanelAssociations as Record<string, string>) }
          : {};
      let changed = false;
      for (const ext of SUPPORTED_IMAGE_EXTENSIONS) {
        const selectorKey = `ext:${ext}`;
        if (!assoc[selectorKey]) {
          assoc[selectorKey] = targetId;
          changed = true;
        }
      }
      if (changed) {
        parsed.filePanelAssociations = assoc;
        storage.setItem(key, JSON.stringify(parsed));
      }
    }
  } catch {
    // Non-fatal if storage is locked
  }
}

export const FILE_PATH_TOKEN_REGEX =
  /(?:\/(?:Users|home|var|tmp|opt|etc)\/[^\s"'`<>()]+|[A-Za-z]:\\[^\s"'`<>()]+|~\/[^\s"'`<>()]+|(?:\.?\.)?\/[^\s"'`<>()]+|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+(?:\.[A-Za-z0-9]{1,8}|\/)?|[A-Za-z0-9_-]{2,}\.(?:png|jpg|jpeg|gif|webp|svg|bmp|ico|avif|heic|tif|tiff|pdf|docx|doc|xlsx|xls|pptx|ppt|rtf|odt|ods|odp|epub|pages|numbers|key|csv|tsv|md|json|ts|tsx|py|html|css|mp3|wav|m4a|aac|ogg|opus|flac|wma|aiff|aif|caf|m4b|m4r|amr|weba|mpga|mid|midi|mp4|m4v|mov|webm|mkv|avi|ogv|mpg|mpeg|m2ts|flv|wmv|3gp|3g2|jsx|mjs|cjs|sh|zsh|yaml|yml|toml|sql))/i;

export function cleanExtractedFilePath(raw: string): string {
  let val = raw.trim();
  val = val.replace(/^[`"'\s(\[]+/, "").replace(/[`"'\s)\]]+$/, "");
  val = val.replace(/[,:;!?\u3002\uff0c\u3001\uff1b\uff1a]+$/, "");
  return val.trim();
}

export function decodeTabCloseTestId(testId: string): string | null {
  const prefix = "workspace-file-close-";
  if (!testId.startsWith(prefix)) return null;
  const encoded = testId.slice(prefix.length);
  if (!encoded) return null;
  if (!/[%/.\\]/.test(encoded) && /^[A-Za-z0-9_-]{4,}={0,2}$/.test(encoded)) {
    try {
      const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
      const padLen = (4 - (b64.length % 4)) % 4;
      const padded = `${b64}${"=".repeat(padLen)}`;
      let decoded = "";
      if (typeof atob === "function") {
        const bin = atob(padded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) {
          bytes[i] = bin.charCodeAt(i);
        }
        decoded =
          typeof TextDecoder === "function"
            ? new TextDecoder("utf-8", { fatal: false }).decode(bytes)
            : bin;
      } else if (typeof Buffer !== "undefined") {
        decoded = Buffer.from(padded, "base64").toString("utf8");
      }
      if (
        decoded &&
        !/[\x00-\x1f\ufffd]/.test(decoded) &&
        (/[/.\\]/.test(decoded) || /^[A-Za-z0-9._ -]+$/.test(decoded))
      ) {
        return decoded;
      }
    } catch {
      // Fall through to decodeURIComponent
    }
  }
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

export function isInsideWorkspaceTab(el: MinimalElement | null): boolean {
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 10; depth += 1) {
    const testId = curr.getAttribute?.("data-testid") ?? "";
    if (
      (testId.startsWith("workspace-tab-") && !testId.startsWith("workspace-tab-context-")) ||
      testId.startsWith("workspace-file-close-")
    ) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  return false;
}

export function isInsideFileExplorer(el: MinimalElement | null): boolean {
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 10; depth += 1) {
    const testId = curr.getAttribute?.("data-testid") ?? "";
    if (testId.startsWith("file-explorer-") || testId.startsWith("workspace-tab-context-")) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  return false;
}

export function isEditableInput(el: MinimalElement | null): boolean {
  if (!el) return false;
  try {
    if (
      el.closest?.(
        'input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"], .cm-editor, .cm-content, .cm-line, [role="textbox"]',
      )
    ) {
      return true;
    }
  } catch {
    // Ignore and fallback to manual traversal
  }
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 10; depth += 1) {
    const tag = (curr.tagName ?? "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA") return true;
    const ce = curr.getAttribute?.("contenteditable");
    if (ce === "true" || ce === "plaintext-only" || ce === "") return true;
    if (curr.getAttribute?.("role") === "textbox") return true;
    const className =
      typeof curr.className === "string"
        ? curr.className
        : (curr.getAttribute?.("class") ?? "");
    if (
      className.includes("cm-editor") ||
      className.includes("cm-content") ||
      className.includes("cm-line")
    ) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  return false;
}

export function isInsideWorkspaceHeaderTitle(el: MinimalElement | null): boolean {
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 8; depth += 1) {
    const testId = curr.getAttribute?.("data-testid") ?? "";
    if (testId === "workspace-header-title") {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  return false;
}

export function parseSidebarWorkspaceRowTestId(testId: string): {
  workspaceKey: string;
  serverId: string | null;
  workspaceId: string;
} | null {
  const prefix = "sidebar-workspace-row-";
  if (!testId.startsWith(prefix)) return null;
  const workspaceKey = testId.slice(prefix.length).trim();
  if (!workspaceKey) return null;
  const colonIdx = workspaceKey.lastIndexOf(":");
  if (colonIdx > 0) {
    const rawServerId = workspaceKey.slice(0, colonIdx);
    const workspaceId = workspaceKey.slice(colonIdx + 1);
    if (!workspaceId) return null;
    // S2: Treat placeholder `"local"` as unknown (`null`) so callers resolve via route/store.
    return {
      workspaceKey,
      serverId: normalizeExplicitHostServerId(rawServerId),
      workspaceId,
    };
  }
  // S2: Rows without a host prefix report unknown host (`null`), never placeholder `"local"`.
  return { workspaceKey, serverId: null, workspaceId: workspaceKey };
}

export function normalizeWorkspaceIdClean(raw?: string | null): string {
  return (raw ?? "")
    .trim()
    .replace(/^sidebar-workspace-row-/, "")
    .replace(/^(?:local|srv_[^:]+):/, "")
    .trim();
}

export function resolveMainPaneRouteWorkspaceId(
  win?: MinimalWindow | null,
): string | undefined {
  const pathname = win?.location?.pathname ?? "";
  const routeMatch = pathname.match(/\/workspace\/([^/?#]+)/);
  if (routeMatch?.[1]) {
    try {
      return decodeURIComponent(routeMatch[1]);
    } catch {
      return routeMatch[1];
    }
  }
  return undefined;
}

export function findVisibleWorkspaceHeaderTitle(
  doc: MinimalDocument | null | undefined,
  win?: MinimalWindow | null,
): MinimalElement | null {
  if (!doc) return null;
  return findVisibleHeaderTitleElement(
    doc as unknown as Parameters<typeof findVisibleHeaderTitleElement>[0],
    (win ?? null) as unknown as Window | null,
  ) as unknown as MinimalElement | null;
}

const MODULE_OWN_SERVER_ID: string | null = (() => {
  try {
    return extractOwnServerIdFromStack(new Error().stack);
  } catch {
    return null;
  }
})();

export function getOwnHostServerId(): string | null {
  return MODULE_OWN_SERVER_ID;
}

export interface WorkspaceRuntimeStoreInfo {
  serverId: string | null;
  title: string | null;
  pinned: boolean | null;
  localServerId: string | null;
}

export function resolveWorkspaceRuntimeStoreInfo(
  workspaceId: string | null | undefined,
  win?: MinimalWindow | null,
  preferredServerId?: string | null,
): WorkspaceRuntimeStoreInfo {
  const empty: WorkspaceRuntimeStoreInfo = {
    serverId: null,
    title: null,
    pinned: null,
    localServerId: null,
  };
  const cleanId = normalizeWorkspaceIdClean(workspaceId);
  const targetWin = (win ?? getWebWindow()) as unknown as MetroWindow | null;
  if (!targetWin) return empty;

  let sessionStore: { getState?: () => { sessions?: Record<string, unknown> } } | null = null;
  try {
    const metroMap = getMetroModuleMap(targetWin);
    if (metroMap && typeof metroMap.values === "function") {
      for (const m of metroMap.values()) {
        const candidate = m?.isInitialized ? m.publicModule?.exports?.useSessionStore : null;
        if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
          sessionStore = candidate as { getState: () => { sessions?: Record<string, unknown> } };
          break;
        }
      }
    }
    if (!sessionStore) {
      const hit = requireMetroExport("useSessionStore", targetWin);
      const candidate = hit?.exports?.useSessionStore;
      if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
        sessionStore = candidate as { getState: () => { sessions?: Record<string, unknown> } };
      }
    }
  } catch {
    // Ignore Metro inspection errors
  }

  if (!sessionStore?.getState) return empty;

  try {
    const sessions = sessionStore.getState()?.sessions ?? {};
    let localServerId: string | null = null;
    for (const [sid, rawSess] of Object.entries(sessions)) {
      if (!rawSess || typeof rawSess !== "object") continue;
      const meta = rawSess as { isLocal?: unknown; local?: unknown; hostType?: unknown };
      if (meta.isLocal === true || meta.local === true || meta.hostType === "local") {
        localServerId = normalizeServerId(sid);
        break;
      }
    }
    if (!cleanId) {
      return { serverId: null, title: null, pinned: null, localServerId };
    }

    const entries = Object.entries(sessions);
    const preferredNorm = normalizeServerId(preferredServerId);
    if (preferredNorm) {
      entries.sort((a, b) => (a[0] === preferredNorm ? -1 : b[0] === preferredNorm ? 1 : 0));
    }

    for (const [sid, rawSess] of entries) {
      if (!rawSess || typeof rawSess !== "object") continue;
      const sess = rawSess as {
        workspaces?: Map<string, Record<string, unknown>> | Record<string, Record<string, unknown>>;
        agents?: Map<string, Record<string, unknown>> | Record<string, Record<string, unknown>>;
      };
      let wsRecord: Record<string, unknown> | undefined;
      if (sess.workspaces instanceof Map) {
        wsRecord = sess.workspaces.get(cleanId);
      } else if (sess.workspaces && typeof sess.workspaces === "object") {
        wsRecord = (sess.workspaces as Record<string, Record<string, unknown>>)[cleanId];
      }

      let resolvedTitle: string | null = null;
      let resolvedPinned: boolean | null = null;
      let matched = false;
      if (wsRecord) {
        matched = true;
        resolvedPinned = Boolean(wsRecord.pinnedAt);
        const wsTitle = typeof wsRecord.title === "string" ? wsRecord.title.trim() : "";
        if (wsTitle) resolvedTitle = wsTitle;
      }

      if (!resolvedTitle) {
        const agentsIter: Iterable<Record<string, unknown>> =
          sess.agents instanceof Map
            ? sess.agents.values()
            : sess.agents && typeof sess.agents === "object"
              ? Object.values(sess.agents)
              : [];
        let fallbackAgentTitle = "";
        for (const ag of agentsIter) {
          if (!ag || normalizeWorkspaceIdClean(String(ag.workspaceId ?? "")) !== cleanId) continue;
          matched = true;
          const agTitle = typeof ag.title === "string" ? ag.title.trim() : "";
          if (!agTitle) continue;
          if (!ag.parentAgentId) {
            resolvedTitle = agTitle;
            break;
          }
          if (!fallbackAgentTitle) {
            fallbackAgentTitle = agTitle;
          }
        }
        if (!resolvedTitle && fallbackAgentTitle) {
          resolvedTitle = fallbackAgentTitle;
        }
      }

      if (
        !resolvedTitle &&
        wsRecord &&
        typeof wsRecord.name === "string" &&
        wsRecord.name.trim() &&
        wsRecord.name !== "main"
      ) {
        resolvedTitle = wsRecord.name.trim();
      }

      if (matched) {
        return {
          serverId: normalizeServerId(sid),
          title: resolvedTitle,
          pinned: resolvedPinned,
          localServerId,
        };
      }
    }
    return { serverId: null, title: null, pinned: null, localServerId };
  } catch {
    // Ignore store state errors
  }
  return empty;
}

export function resolveWorkspaceTitleFromRuntimeStore(
  workspaceId: string | null | undefined,
  win?: MinimalWindow | null,
): string | null {
  return resolveWorkspaceRuntimeStoreInfo(workspaceId, win).title;
}

type SessionStoreWithSubscribe = {
  getState?: () => { sessions?: Record<string, unknown> };
  subscribe?: (listener: () => void) => (() => void) | void;
};

function findRuntimeSessionStore(targetWin: MetroWindow | null): SessionStoreWithSubscribe | null {
  if (!targetWin) return null;
  try {
    const metroMap = getMetroModuleMap(targetWin);
    if (metroMap && typeof metroMap.values === "function") {
      for (const m of metroMap.values()) {
        const candidate = m?.isInitialized ? m.publicModule?.exports?.useSessionStore : null;
        if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
          return candidate as SessionStoreWithSubscribe;
        }
      }
    }
    const hit = requireMetroExport("useSessionStore", targetWin);
    const candidate = hit?.exports?.useSessionStore;
    if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
      return candidate as SessionStoreWithSubscribe;
    }
  } catch {
    // Ignore Metro inspection errors
  }
  return null;
}

/**
 * Resolves this client bundle's host locality synchronously from its stack `serverId`
 * and Paseo's hydrated `useSessionStore` (`localServerId`).
 * Returns `"unknown"` when either identifier is not yet available (e.g. cold startup).
 */
export function resolveOwnHostLocality(
  win?: MinimalWindow | Window | null,
  ownServerIdOverride?: string | null,
): WindowHostLocality {
  const ownServerId = normalizeServerId(
    ownServerIdOverride !== undefined ? ownServerIdOverride : getOwnHostServerId(),
  );
  if (!ownServerId) return "unknown";
  if (ownServerId.toLowerCase() === "local") return "local";
  const targetWin = resolveExplicitWebWindow<MinimalWindow>(win as MinimalWindow | null | undefined);
  if (!targetWin) return "unknown";
  const localServerId = resolveWorkspaceRuntimeStoreInfo(undefined, targetWin).localServerId;
  return classifyHostLocality(ownServerId, localServerId);
}

const HOST_LOCALITY_RETRY_DELAYS_MS = [250, 750, 1500, 3000] as const;

export interface WatchOwnHostLocalityOptions {
  win?: MinimalWindow | Window | null;
  signal?: AbortSignal;
  ownServerId?: string | null;
  retryDelaysMs?: readonly number[];
  onResolved: (locality: "local" | "remote") => void;
}

/**
 * Lightweight, self-cleaning watcher for cold-start host locality hydration.
 * Observes `useSessionStore` updates and Paseo Desktop's read-only `getDesktopDaemonStatus()`
 * IPC (with bounded short backoff retries), then immediately cleans up and invokes `onResolved`
 * once `"local"` or `"remote"` is known. Protected by `signal` and Hermes-safe (zero loop closures).
 */
export function watchOwnHostLocalityHydration(options: WatchOwnHostLocalityOptions): () => void {
  const { signal, onResolved } = options;
  if (signal?.aborted) return () => {};

  const ownServerId = normalizeServerId(
    options.ownServerId !== undefined ? options.ownServerId : getOwnHostServerId(),
  );
  if (!ownServerId) return () => {};

  const targetWin = resolveExplicitWebWindow<MinimalWindow>(
    options.win as MinimalWindow | null | undefined,
  );
  const immediate = resolveOwnHostLocality(targetWin, ownServerId);
  if (immediate === "local" || immediate === "remote") {
    try {
      onResolved(immediate);
    } catch {
      // Never throw from locality observer
    }
    return () => {};
  }
  if (!targetWin) return () => {};

  let settled = false;
  let desktopProbeInFlight = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubStore: (() => void) | null = null;
  let retryIndex = 0;
  const retryDelays = options.retryDelaysMs ?? HOST_LOCALITY_RETRY_DELAYS_MS;

  const cleanup = (): void => {
    settled = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (unsubStore) {
      const fn = unsubStore;
      unsubStore = null;
      try {
        fn();
      } catch {
        // Ignore unsubscribe error
      }
    }
    if (signal) {
      try {
        signal.removeEventListener("abort", cleanup);
      } catch {
        // Ignore abort listener removal error
      }
    }
  };

  const finish = (locality: "local" | "remote"): void => {
    if (settled || signal?.aborted) return;
    cleanup();
    try {
      onResolved(locality);
    } catch {
      // Never throw from locality callback
    }
  };

  const checkSyncStore = (): boolean => {
    if (settled || signal?.aborted) return true;
    const locality = resolveOwnHostLocality(targetWin, ownServerId);
    if (locality === "local" || locality === "remote") {
      finish(locality);
      return true;
    }
    return false;
  };

  const ensureStoreSubscription = (): void => {
    if (settled || unsubStore || signal?.aborted) return;
    const store = findRuntimeSessionStore(targetWin as unknown as MetroWindow);
    if (!store || typeof store.subscribe !== "function") return;
    try {
      const unsub = store.subscribe(() => {
        checkSyncStore();
      });
      if (typeof unsub === "function") {
        unsubStore = unsub;
      }
    } catch {
      // Ignore subscribe error
    }
  };

  const probeDesktopDaemon = (): void => {
    if (settled || desktopProbeInFlight || signal?.aborted) return;
    try {
      const hit = requireMetroExport("getDesktopDaemonStatus", targetWin as unknown as MetroWindow);
      const getStatus = hit?.exports?.getDesktopDaemonStatus;
      const shouldUse = hit?.exports?.shouldUseDesktopDaemon;
      if (typeof getStatus !== "function") return;
      if (typeof shouldUse === "function" && !shouldUse()) return;
      desktopProbeInFlight = true;
      void Promise.resolve((getStatus as () => Promise<{ serverId?: unknown }>)())
        .then((res) => {
          desktopProbeInFlight = false;
          if (settled || signal?.aborted) return;
          const desktopServerId = normalizeServerId(
            typeof res?.serverId === "string" ? res.serverId : null,
          );
          if (!desktopServerId) return;
          const locality = classifyHostLocality(ownServerId, desktopServerId);
          if (locality === "local" || locality === "remote") {
            finish(locality);
          }
        })
        .catch(() => {
          desktopProbeInFlight = false;
        });
    } catch {
      desktopProbeInFlight = false;
    }
  };

  const scheduleNextRetry = (): void => {
    if (settled || signal?.aborted) return;
    if (retryIndex >= retryDelays.length) return;
    const delayMs = retryDelays[retryIndex] ?? 0;
    retryIndex += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (settled || signal?.aborted) return;
      if (checkSyncStore()) return;
      ensureStoreSubscription();
      probeDesktopDaemon();
      scheduleNextRetry();
    }, delayMs);
  };

  if (signal) {
    try {
      signal.addEventListener("abort", cleanup, { once: true });
    } catch {
      // Ignore abort listener errors
    }
  }

  ensureStoreSubscription();
  if (checkSyncStore()) return cleanup;
  probeDesktopDaemon();
  scheduleNextRetry();

  return cleanup;
}

const VALID_WORKSPACE_LABEL_COLOR_SET = new Set<string>(WORKSPACE_LABEL_COLORS);

export interface InstantThreadMetadataSnapshot {
  workspaceId: string;
  workspaceTitle: string;
  assignedLabels: string[];
  catalog: Array<{ name: string; color: WorkspaceLabelColor }>;
}

/**
 * Synchronously reads workspace title, assigned labels, and the host label catalog from
 * Paseo's in-memory Metro stores (`useSessionStore` + `useWorkspaceLabels`) so `⌘L` opens
 * the Quick Labels Bar in 0ms instead of waiting ~650-900ms for a daemon RPC round-trip.
 */
export function readInstantThreadMetadataFromRuntimeStore(
  workspaceId: string | null | undefined,
  win?: MinimalWindow | null,
): InstantThreadMetadataSnapshot | null {
  const cleanId = normalizeWorkspaceIdClean(workspaceId);
  if (!cleanId) return null;
  const targetWin = (win ?? getWebWindow()) as unknown as MetroWindow | null;
  if (!targetWin) return null;

  const resolveStore = <T,>(exportName: string): T | null => {
    try {
      const metroMap = getMetroModuleMap(targetWin);
      if (metroMap && typeof metroMap.values === "function") {
        for (const m of metroMap.values()) {
          const candidate = m?.isInitialized ? m.publicModule?.exports?.[exportName] : null;
          if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
            return candidate as T;
          }
        }
      }
      const hit = requireMetroExport(exportName, targetWin);
      const candidate = hit?.exports?.[exportName];
      if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
        return candidate as T;
      }
    } catch {
      // Ignore Metro inspection errors
    }
    return null;
  };

  const sessionStore = resolveStore<{
    getState?: () => {
      sessions?: Record<
        string,
        {
          workspaces?: Map<string, Record<string, unknown>> | Record<string, Record<string, unknown>>;
        }
      >;
    };
  }>("useSessionStore");
  const labelsStore = resolveStore<{
    getState?: () => {
      hosts?: Record<string, { labels?: Array<{ name?: unknown; color?: unknown }> }>;
    };
  }>("useWorkspaceLabels");

  if (!sessionStore?.getState || !labelsStore?.getState) return null;

  try {
    const sessions = sessionStore.getState()?.sessions ?? {};
    let matchedServerId: string | null = null;
    let matchedWorkspace: Record<string, unknown> | null = null;
    for (const [serverId, rawSess] of Object.entries(sessions)) {
      if (!rawSess || typeof rawSess !== "object") continue;
      const wsMap = rawSess.workspaces;
      let wsRecord: Record<string, unknown> | undefined;
      if (wsMap instanceof Map) {
        wsRecord = wsMap.get(cleanId);
        if (!wsRecord) {
          for (const [k, v] of wsMap.entries()) {
            if (normalizeWorkspaceIdClean(k) === cleanId) {
              wsRecord = v;
              break;
            }
          }
        }
      } else if (wsMap && typeof wsMap === "object") {
        wsRecord = wsMap[cleanId];
        if (!wsRecord) {
          for (const [k, v] of Object.entries(wsMap)) {
            if (normalizeWorkspaceIdClean(k) === cleanId) {
              wsRecord = v;
              break;
            }
          }
        }
      }
      if (wsRecord) {
        matchedServerId = serverId;
        matchedWorkspace = wsRecord;
        break;
      }
    }

    if (!matchedWorkspace || !matchedServerId) return null;

    const hosts = labelsStore.getState()?.hosts ?? {};
    const hostEntry = hosts[matchedServerId];
    if (!hostEntry || !Array.isArray(hostEntry.labels)) return null;

    const catalog: Array<{ name: string; color: WorkspaceLabelColor }> = [];
    for (const item of hostEntry.labels) {
      const name = typeof item?.name === "string" ? item.name.trim() : "";
      if (!name) continue;
      const rawColor = typeof item?.color === "string" ? item.color.trim().toLowerCase() : "";
      const color: WorkspaceLabelColor = VALID_WORKSPACE_LABEL_COLOR_SET.has(rawColor)
        ? (rawColor as WorkspaceLabelColor)
        : "violet";
      catalog.push({ name, color });
    }

    const assignedLabels = Array.isArray(matchedWorkspace.labels)
      ? matchedWorkspace.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      : [];

    const workspaceTitle =
      resolveWorkspaceTitleFromRuntimeStore(cleanId, win) ??
      (typeof matchedWorkspace.title === "string" && matchedWorkspace.title.trim()
        ? matchedWorkspace.title.trim()
        : typeof matchedWorkspace.name === "string" && matchedWorkspace.name.trim() && matchedWorkspace.name !== "main"
          ? matchedWorkspace.name.trim()
          : cleanId);

    return {
      workspaceId: cleanId,
      workspaceTitle,
      assignedLabels,
      catalog,
    };
  } catch {
    return null;
  }
}

export function resolveCurrentActiveWorkspaceId(
  doc: MinimalDocument,
  win?: MinimalWindow | null,
  fallbackWorkspaceId?: string,
): string | undefined {
  const menuLabelEl = doc.querySelector?.(
    '[data-testid^="sidebar-workspace-menu-labels-"], [data-testid^="sidebar-workspace-menu-rename-"]',
  );
  if (menuLabelEl) {
    const tid = menuLabelEl.getAttribute?.("data-testid") ?? "";
    const m = tid.match(/^sidebar-workspace-menu-(?:labels|rename)-(.+)$/);
    if (m?.[1]) {
      const parsedFromMenu = parseSidebarWorkspaceRowTestId(`sidebar-workspace-row-${m[1]}`);
      return parsedFromMenu?.workspaceId ?? m[1];
    }
  }

  const routeWsId = resolveMainPaneRouteWorkspaceId(win);
  if (routeWsId) {
    return routeWsId;
  }
  const selectedRow = doc.querySelector(
    '[data-testid^="sidebar-workspace-row-"][aria-selected="true"]',
  );
  const selectedTid = selectedRow?.getAttribute?.("data-testid") ?? "";
  const parsed = parseSidebarWorkspaceRowTestId(selectedTid);
  if (parsed?.workspaceId) {
    return parsed.workspaceId;
  }
  return fallbackWorkspaceId;
}

export function isInsideInteractiveRowAction(el: MinimalElement | null): boolean {
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 8; depth += 1) {
    const testId = curr.getAttribute?.("data-testid") ?? "";
    if (
      testId.startsWith("sidebar-workspace-kebab-") ||
      testId.startsWith("sidebar-workspace-archive-") ||
      testId.startsWith("sidebar-workspace-menu-") ||
      testId.startsWith("workspace-tab-close-") ||
      testId.startsWith("workspace-file-close-") ||
      testId.startsWith("workspace-header-menu") ||
      testId === "paseo-finder-inline-rename-input"
    ) {
      return true;
    }
    const role = curr.getAttribute?.("role") ?? "";
    if (role === "menuitem" || role === "link") {
      return true;
    }
    if (
      curr.getAttribute?.("aria-haspopup") === "menu" &&
      !testId.startsWith("sidebar-workspace-row-") &&
      !testId.startsWith("workspace-tab-")
    ) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  return false;
}

export interface InlineRenameTarget {
  targetKey: string;
  surface: "sidebar-row" | "header-title" | "agent-tab";
  source: InlineRenameSource;
  workspaceId?: string;
  agentId?: string;
  serverId?: string;
  titleEl: MinimalElement;
  rowEl?: MinimalElement;
  initialTitle: string;
}

const SIDEBAR_ROW_RELATIVE_TIME_REGEX =
  /^(?:just now|\d+\s*(?:s|m|h|d|w|mo|y)|yesterday|today)$/i;

function isSingleNodeSkippedInRow(el: MinimalElement): boolean {
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "SVG" || tag === "PATH" || tag === "IMG" || tag === "INPUT") {
    return true;
  }
  const tid = el.getAttribute?.("data-testid") ?? "";
  if (
    tid.startsWith("workspace-tab-modified-") ||
    tid.startsWith("workspace-tab-close-") ||
    tid.startsWith("workspace-status-indicator-") ||
    tid.startsWith("sidebar-row-project-icon-") ||
    tid.startsWith("project-status-indicator-") ||
    tid === "project-icon-only" ||
    tid.includes("status-indicator") ||
    tid.includes("project-icon") ||
    tid.includes("status-badge") ||
    tid.includes("status-ring") ||
    tid.startsWith("sidebar-workspace-kebab-") ||
    tid.startsWith("sidebar-workspace-archive-") ||
    tid === "sidebar-workspace-trailing-scrim" ||
    tid.startsWith(SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX) ||
    tid.startsWith(LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX) ||
    tid.startsWith("sidebar-workspace-cadence-title-") ||
    tid.startsWith(WORKSPACE_HEADER_CADENCE_BADGE_PREFIX) ||
    tid.startsWith(LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX) ||
    tid.startsWith("workspace-header-cadence-title-") ||
    tid === "workspace-header-labels" ||
    tid.startsWith("workspace-header-label-chip-") ||
    tid.startsWith("sidebar-workspace-shortcut-badge") ||
    tid.startsWith("sidebar-workspace-timestamp")
  ) {
    return true;
  }
  if (el.getAttribute?.("pointer-events") === "none") {
    return true;
  }
  const role = el.getAttribute?.("role") ?? "";
  if (role === "menuitem" || role === "button" || role === "img") {
    return true;
  }
  if (el.getAttribute?.("aria-hidden") === "true") {
    return true;
  }
  const className = el.getAttribute?.("class") ?? "";
  if (
    className.includes("projectLeadingVisualSlot") ||
    className.includes("projectIconBox") ||
    className.includes("workspaceStatusDot") ||
    className.includes("statusDot") ||
    className.includes("statusRing")
  ) {
    return true;
  }
  return false;
}

export function isSkippedRowElement(el: MinimalElement): boolean {
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 10; depth += 1) {
    const tid = curr.getAttribute?.("data-testid") ?? "";
    if (
      tid.startsWith("sidebar-workspace-row-") ||
      tid.startsWith("workspace-tab-agent_")
    ) {
      // Stop at the row/tab container boundary so React Native Web's role="button" on the row itself is never skipped.
      break;
    }
    if (isSingleNodeSkippedInRow(curr)) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  return false;
}

export function repairClobberedProjectIconsInDoc(doc: MinimalDocument | null | undefined): number {
  if (!doc?.querySelectorAll) return 0;
  let repaired = 0;
  try {
    const icons = doc.querySelectorAll('[data-testid^="sidebar-row-project-icon-"]');
    let healthyTemplate: MinimalElement | null = null;
    for (let i = 0; i < icons.length; i += 1) {
      const candidate = icons[i];
      if (candidate?.children && candidate.children.length > 0) {
        healthyTemplate = candidate;
        break;
      }
    }
    for (let i = 0; i < icons.length; i += 1) {
      const iconEl = icons[i];
      if (!iconEl) continue;
      if (iconEl.children && iconEl.children.length > 0) continue;
      const rawTxt = (iconEl.textContent ?? "").trim();
      if (!rawTxt) continue;

      // Determine the 1-character project initial from the row's WorkspaceMetaRow or fallback
      let initial = "";
      const row = iconEl.closest?.('[data-testid^="sidebar-workspace-row-"]') ?? iconEl.parentElement?.parentElement ?? null;
      if (row) {
        const leaves = collectRowCandidateTextLeaves(row);
        // WorkspaceMetaRow typically holds the project display name as the last or second leaf
        for (let j = leaves.length - 1; j >= 1; j -= 1) {
          const leafTxt = (leaves[j]?.textContent ?? "").trim();
          if (leafTxt && !SIDEBAR_ROW_RELATIVE_TIME_REGEX.test(leafTxt)) {
            initial = leafTxt.charAt(0).toUpperCase();
            break;
          }
        }
      }
      if (!initial) {
        const stripped = rawTxt.replace(/^(?:d\s+)+/i, "").trim();
        initial = (stripped.charAt(0) || "A").toUpperCase();
      }

      const domIcon = iconEl as unknown as {
        firstElementChild?: Element | null;
        appendChild?: (node: Node) => void;
      };
      const domTemplate = healthyTemplate as unknown as {
        firstElementChild?: { cloneNode?: (deep: boolean) => Element } | null;
      } | null;

      if (
        domTemplate?.firstElementChild &&
        typeof domTemplate.firstElementChild.cloneNode === "function" &&
        typeof domIcon.appendChild === "function"
      ) {
        const clonedBox = domTemplate.firstElementChild.cloneNode(true);
        iconEl.textContent = "";
        domIcon.appendChild(clonedBox as unknown as Node);
        const leaf = findFirstTextLeafElement(iconEl);
        if (leaf) {
          leaf.textContent = initial;
        }
        repaired += 1;
      } else if (rawTxt !== initial) {
        iconEl.textContent = initial;
        repaired += 1;
      }
    }
  } catch {
    // Ignore DOM repair errors
  }
  return repaired;
}

function findFirstTextLeafElement(root: MinimalElement): MinimalElement | null {
  if (isSkippedRowElement(root)) return null;
  const children = root.children;
  if (!children || children.length === 0) {
    return (root.textContent ?? "").trim().length > 0 ? root : null;
  }
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child || isSkippedRowElement(child)) continue;
    const subChildren = child.children;
    if ((!subChildren || subChildren.length === 0) && (child.textContent ?? "").trim().length > 0) {
      return child;
    }
    const nested = findFirstTextLeafElement(child);
    if (nested) return nested;
  }
  return null;
}

function collectRowCandidateTextLeaves(
  root: MinimalElement,
  leaves: MinimalElement[] = [],
): MinimalElement[] {
  if (isSkippedRowElement(root)) return leaves;
  const children = root.children;
  if (!children || children.length === 0) {
    const txt = (root.textContent ?? "").trim();
    if (txt.length > 0 && txt !== "·" && txt !== "\xb7") {
      leaves.push(root);
    }
    return leaves;
  }
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child) {
      collectRowCandidateTextLeaves(child, leaves);
    }
  }
  return leaves;
}

export function findSidebarRowTitleElement(
  rowEl: MinimalElement,
  workspaceKey: string,
): MinimalElement | null {
  const rowTid = rowEl.getAttribute?.("data-testid") ?? "";
  const parsed = parseSidebarWorkspaceRowTestId(rowTid);
  const fullKey = parsed?.workspaceKey ?? workspaceKey;
  const cleanWsId = (parsed?.workspaceId ?? workspaceKey).replace(/^(?:local|srv_[^:]+):/, "").trim();

  // 1. Precise explicit data-testid lookup matching ONLY sidebar-workspace-title-* keys
  // NEVER use a bare `[data-testid$=":${cleanWsId}"]` suffix selector because Paseo renders
  // `data-testid="sidebar-row-project-icon-local:${cleanWsId}"` on the 1-letter Project Monogram box!
  const explicit =
    (fullKey ? rowEl.querySelector?.(`[data-testid="sidebar-workspace-title-${fullKey}"]`) : null) ??
    (workspaceKey && workspaceKey !== fullKey
      ? rowEl.querySelector?.(`[data-testid="sidebar-workspace-title-${workspaceKey}"]`)
      : null) ??
    (cleanWsId
      ? rowEl.querySelector?.(`[data-testid="sidebar-workspace-title-local:${cleanWsId}"]`)
      : null) ??
    (cleanWsId
      ? rowEl.querySelector?.(`[data-testid="sidebar-workspace-title-${cleanWsId}"]`)
      : null) ??
    (cleanWsId
      ? rowEl.querySelector?.(
          `[data-testid^="sidebar-workspace-title-"][data-testid$=":${cleanWsId}"]`,
        )
      : null) ??
    rowEl.querySelector?.('[data-testid^="sidebar-workspace-title-"]');

  if (explicit && !isSkippedRowElement(explicit)) {
    return explicit;
  }

  // 2. Structural leaf search: collect candidate text leaves, filtering out project icons, status dots, and timestamps
  const leaves = collectRowCandidateTextLeaves(rowEl);
  if (leaves.length === 0) {
    return null;
  }

  const titleCandidates = leaves.filter((leaf) => {
    const txt = (leaf.textContent ?? "").trim();
    if (!txt) return false;
    if (SIDEBAR_ROW_RELATIVE_TIME_REGEX.test(txt)) return false;
    return true;
  });

  // In Paseo's layout, workspaceTitleRow precedes WorkspaceMetaRow (branch, time) in document order,
  // and the leading project monogram/status indicator is fully excluded by isSkippedRowElement.
  // Therefore, candidate 0 is unequivocally the title element, preserving short 1-2 char titles ("Go", "DB", "CI").
  return titleCandidates[0] ?? leaves[0] ?? null;
}

export interface ExplicitTitleSyncRecord {
  workspaceKey: string;
  serverId?: string | null;
  title: string;
  atMs: number;
  revertTimestampsMs?: number[];
  storeBefore?: string | null;
  ours?: string[];
  confirmedByStore?: boolean;
}

let activeExplicitTitleSync: ExplicitTitleSyncRecord | null = null;
let workspaceTitleActionCounter = 0;
const workspaceTitleActionSeq = new Map<string, number>();
const activePostFailureResyncTimers = new Set<{
  id: ReturnType<typeof setTimeout>;
  clear: () => void;
}>();

/**
 * S7: Clears all pending R6 3.5 s post-failure store resync timers (called on plugin dispose).
 */
export function clearPendingPostFailureResyncTimers(): void {
  for (const entry of activePostFailureResyncTimers) {
    try {
      entry.clear();
    } catch {
      // Ignore clearTimeout errors on torn-down mock windows
    }
  }
  activePostFailureResyncTimers.clear();
}

function makeWorkspaceTitleActionKey(workspaceId: string, serverId?: string | null): string {
  const cleanWs = normalizeWorkspaceIdClean(workspaceId).toLowerCase();
  const cleanSrv = normalizeServerId(serverId)?.toLowerCase() ?? "";
  return cleanSrv ? `${cleanSrv}:${cleanWs}` : cleanWs;
}

/**
 * Marks the start of a new title write operation on a workspace and returns its monotonic sequence ID.
 * Used by `restoreWorkspaceTitleAfterFailedSave` (R1) so an earlier failed request never clobbers
 * a newer title write on the same session.
 */
export function beginWorkspaceTitleAction(
  workspaceId: string,
  serverId?: string | null,
): number {
  const next = ++workspaceTitleActionCounter;
  const cleanWs = normalizeWorkspaceIdClean(workspaceId).toLowerCase();
  if (cleanWs) {
    workspaceTitleActionSeq.set(cleanWs, next);
    const scopedKey = makeWorkspaceTitleActionKey(workspaceId, serverId);
    if (scopedKey !== cleanWs) {
      workspaceTitleActionSeq.set(scopedKey, next);
    }
  }
  return next;
}

/**
 * R1 SSOT: After a failed title save, show what `useSessionStore` says now for this session ONLY
 * (never directly writing a remembered old title onto DOM elements that may now belong to another
 * session or an updated title). Cancels silently if a newer title action has taken over.
 */
export function restoreWorkspaceTitleAfterFailedSave(
  doc: MinimalDocument | null | undefined,
  win: MinimalWindow | null | undefined,
  workspaceId: string | undefined | null,
  failedTitle: string | null | undefined,
  fallbackTitle: string | null | undefined,
  options?: { actionSeq?: number; serverId?: string | null },
): boolean {
  const rawWs = (workspaceId ?? "").trim();
  const cleanWs = normalizeWorkspaceIdClean(rawWs).toLowerCase();
  if (!doc || !cleanWs) return false;

  const scopedKey = makeWorkspaceTitleActionKey(rawWs, options?.serverId);
  if (typeof options?.actionSeq === "number") {
    const latest =
      scopedKey !== cleanWs
        ? workspaceTitleActionSeq.get(scopedKey)
        : workspaceTitleActionSeq.get(cleanWs);
    if (latest !== undefined && latest !== options.actionSeq) {
      return false;
    }
  }

  const hold = getActiveExplicitTitleSync(win);
  if (hold && hold.workspaceKey === cleanWs && failedTitle && hold.title !== failedTitle) {
    return false;
  }

  clearExplicitTitleSyncForWorkspace(rawWs, failedTitle);
  const storeInfo = resolveWorkspaceRuntimeStoreInfo(rawWs, win, options?.serverId);
  const effectiveTitle = (storeInfo.title ?? "").trim() || (fallbackTitle ?? "").trim();
  if (effectiveTitle) {
    synchronizeWorkspaceTitleDom(doc, win, rawWs, effectiveTitle, {
      recordHold: false,
      serverId: options?.serverId ?? storeInfo.serverId,
    });
  }
  return true;
}

function observeExplicitTitleStoreConfirmation(win?: MinimalWindow | null): void {
  if (!activeExplicitTitleSync || activeExplicitTitleSync.confirmedByStore) return;
  const storeTitle = resolveWorkspaceRuntimeStoreInfo(
    activeExplicitTitleSync.workspaceKey,
    win,
    activeExplicitTitleSync.serverId,
  ).title;
  if (storeTitle && storeTitle.trim() === activeExplicitTitleSync.title.trim()) {
    activeExplicitTitleSync.confirmedByStore = true;
  }
}

export function clearExplicitTitleSyncForWorkspace(
  workspaceId?: string | null,
  expectedTitle?: string | null,
): void {
  if (!activeExplicitTitleSync) return;
  if (workspaceId) {
    const clean = workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim().toLowerCase();
    if (clean && activeExplicitTitleSync.workspaceKey !== clean) return;
  }
  if (expectedTitle && activeExplicitTitleSync.title !== expectedTitle) return;
  activeExplicitTitleSync = null;
}

export function recordExplicitTitleSync(
  workspaceId: string,
  title: string,
  win?: MinimalWindow | null,
  preferredServerId?: string | null,
): void {
  const clean = workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim().toLowerCase();
  if (!clean || !title) return;

  const now = Date.now();
  const resolvedServerId =
    normalizeServerId(preferredServerId) ?? extractServerIdFromWorkspaceRef(workspaceId);
  const storeTitle = resolveWorkspaceRuntimeStoreInfo(workspaceId, win, resolvedServerId).title;
  const cleanStore = storeTitle ? storeTitle.trim() : null;
  const prev =
    activeExplicitTitleSync &&
    activeExplicitTitleSync.workspaceKey === clean &&
    (!resolvedServerId ||
      !activeExplicitTitleSync.serverId ||
      activeExplicitTitleSync.serverId === resolvedServerId) &&
    now - activeExplicitTitleSync.atMs <= 3500
      ? activeExplicitTitleSync
      : null;

  let storeBefore: string | null = cleanStore;
  let ours: string[] = [title];
  if (prev) {
    const prevWasConfirmed = Boolean(
      prev.confirmedByStore || (cleanStore && cleanStore === prev.title.trim()),
    );
    const prevOurs = (prev.ours ?? [prev.title]).map((v) => v.trim());
    const prevStoreStillLagging = Boolean(
      !prevWasConfirmed &&
        cleanStore &&
        ((prev.storeBefore && cleanStore === prev.storeBefore.trim()) ||
          prevOurs.includes(cleanStore)),
    );
    if (prevStoreStillLagging) {
      storeBefore = prev.storeBefore ?? cleanStore;
      ours = prev.ours?.includes(title) ? [...prev.ours] : [...(prev.ours ?? [prev.title]), title];
    } else if (!cleanStore && !prevWasConfirmed) {
      storeBefore = prev.storeBefore ?? null;
      ours = prev.ours?.includes(title) ? [...prev.ours] : [...(prev.ours ?? [prev.title]), title];
    }
  }

  activeExplicitTitleSync = {
    workspaceKey: clean,
    serverId: resolvedServerId,
    title,
    atMs: now,
    revertTimestampsMs: [],
    storeBefore,
    ours,
    confirmedByStore: false,
  };
}

export function getActiveExplicitTitleSync(win?: MinimalWindow | null): ExplicitTitleSyncRecord | null {
  if (!activeExplicitTitleSync) return null;
  if (Date.now() - activeExplicitTitleSync.atMs > 3500) {
    activeExplicitTitleSync = null;
    return null;
  }
  if (win) {
    observeExplicitTitleStoreConfirmation(win);
  }
  return activeExplicitTitleSync;
}

export function resetExplicitTitleSyncForTesting(): void {
  activeExplicitTitleSync = null;
  activeExplicitPinSync = null;
  workspaceTitleActionCounter = 0;
  workspaceTitleActionSeq.clear();
  clearPendingPostFailureResyncTimers();
}

export interface SynchronizeWorkspaceTitleResult {
  headerUpdated: boolean;
  sidebarUpdated: boolean;
  headerTitleEl: MinimalElement | null;
  sidebarTitleEl: MinimalElement | null;
}

export function synchronizeWorkspaceTitleDom(
  doc: MinimalDocument | null | undefined,
  win: MinimalWindow | null | undefined,
  workspaceId: string | undefined | null,
  newTitle: string,
  options?: { recordHold?: boolean; serverId?: string | null },
): SynchronizeWorkspaceTitleResult {
  const result: SynchronizeWorkspaceTitleResult = {
    headerUpdated: false,
    sidebarUpdated: false,
    headerTitleEl: null,
    sidebarTitleEl: null,
  };
  if (!doc) return result;

  const targetWs = (workspaceId ?? "").trim();
  const cleanWsId = normalizeWorkspaceIdClean(targetWs);
  const explicitServerId =
    normalizeServerId(options?.serverId) ?? extractServerIdFromWorkspaceRef(targetWs);
  const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
  const routeWsRaw = resolveMainPaneRouteWorkspaceId(win);
  const activeWsRaw = routeWsRaw ?? resolveCurrentActiveWorkspaceId(doc, win) ?? "";
  const cleanActiveWs = normalizeWorkspaceIdClean(activeWsRaw);

  // Record this explicit synchronization to prevent MutationObserver / React hydration from reverting it
  const recordKey = cleanWsId || cleanActiveWs;
  if (options?.recordHold !== false && recordKey && newTitle) {
    recordExplicitTitleSync(recordKey, newTitle, win, explicitServerId);
  }

  // 1. Update top VISIBLE workspace header title ONLY if this workspace (and host, when known on both)
  // is currently open in the main pane.
  const hostMatchesRoute =
    !explicitServerId || !routeInfo.serverId || explicitServerId === routeInfo.serverId;
  if ((!cleanWsId || !cleanActiveWs || cleanWsId === cleanActiveWs) && hostMatchesRoute) {
    const headerTitleEl = findVisibleWorkspaceHeaderTitle(doc, win);
    if (headerTitleEl) {
      if (headerTitleEl.textContent !== newTitle) {
        headerTitleEl.textContent = newTitle;
        result.headerUpdated = true;
      }
      result.headerTitleEl = headerTitleEl;
    }
  }

  // 2. Update left sidebar workspace row title
  repairClobberedProjectIconsInDoc(doc);
  const row = findSidebarWorkspaceRow(doc, targetWs || cleanWsId, explicitServerId);
  if (row) {
    const rowTid = row.getAttribute?.("data-testid") ?? "";
    const parsed = parseSidebarWorkspaceRowTestId(rowTid);
    const sbTitleEl = findSidebarRowTitleElement(row, parsed?.workspaceKey ?? targetWs ?? cleanWsId);
    if (
      sbTitleEl &&
      !isSkippedRowElement(sbTitleEl) &&
      (!sbTitleEl.children || sbTitleEl.children.length === 0)
    ) {
      if (sbTitleEl.textContent !== newTitle) {
        sbTitleEl.textContent = newTitle;
        result.sidebarUpdated = true;
      }
      result.sidebarTitleEl = sbTitleEl;
    }
  }

  return result;
}

export function resolveInlineRenameTarget(
  el: MinimalElement | null,
  doc: MinimalDocument,
  win?: MinimalWindow | null,
  fallbackWorkspaceId?: string,
): InlineRenameTarget | null {
  if (!el || isEditableInput(el) || isInsideInteractiveRowAction(el)) {
    return null;
  }

  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 12; depth += 1) {
    const testId = curr.getAttribute?.("data-testid") ?? "";

    // 1. Left Sidebar Workspace Row (`sidebar-workspace-row-${serverId}:${workspaceId}`)
    if (testId.startsWith("sidebar-workspace-row-")) {
      const parsed = parseSidebarWorkspaceRowTestId(testId);
      if (!parsed) return null;
      const titleEl = findSidebarRowTitleElement(curr, parsed.workspaceKey);
      if (!titleEl || !titleEl.parentElement) return null;
      return {
        targetKey: `sidebar-row:${parsed.workspaceKey}`,
        surface: "sidebar-row",
        source: "inline-sidebar",
        workspaceId: parsed.workspaceId,
        serverId: parsed.serverId ?? undefined,
        titleEl,
        rowEl: curr,
        initialTitle: (titleEl.textContent ?? "").trim(),
      };
    }

    // 2. Top Workspace Header Title (`workspace-header-title`)
    if (testId === "workspace-header-title") {
      if (!curr.parentElement) return null;
      const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
      const workspaceId =
        resolveMainPaneRouteWorkspaceId(win) ??
        resolveCurrentActiveWorkspaceId(doc, win, fallbackWorkspaceId);
      if (!workspaceId) return null;
      const cleanWs = normalizeWorkspaceIdClean(workspaceId);
      const routeServerId =
        routeInfo.serverId &&
        (!routeInfo.workspaceId || normalizeWorkspaceIdClean(routeInfo.workspaceId) === cleanWs)
          ? routeInfo.serverId
          : undefined;
      const storeTitle = resolveWorkspaceRuntimeStoreInfo(workspaceId, win, routeServerId).title;
      const domTitle = (curr.textContent ?? "").trim();
      return {
        targetKey: `header-title:${routeServerId ? `${routeServerId}:` : ""}${workspaceId}`,
        surface: "header-title",
        source: "inline-header",
        workspaceId,
        serverId: routeServerId,
        titleEl: curr,
        initialTitle: storeTitle || domTitle,
      };
    }

    // 3. Workspace Agent Tab (`workspace-tab-agent_${agentId}`)
    if (
      testId.startsWith("workspace-tab-agent_") &&
      !testId.startsWith("workspace-tab-context-") &&
      !testId.startsWith("workspace-tab-menu-") &&
      !testId.startsWith("workspace-tab-tooltip-") &&
      !testId.startsWith("workspace-tab-modified-") &&
      !testId.startsWith("workspace-tab-close-")
    ) {
      const agentId = testId.slice("workspace-tab-agent_".length).trim();
      if (!agentId) return null;
      const titleEl = findFirstTextLeafElement(curr);
      if (!titleEl || !titleEl.parentElement) return null;
      return {
        targetKey: `agent-tab:${agentId}`,
        surface: "agent-tab",
        source: "inline-tab",
        workspaceId: resolveCurrentActiveWorkspaceId(doc, win, fallbackWorkspaceId),
        agentId,
        titleEl,
        rowEl: curr,
        initialTitle: (titleEl.textContent ?? "").trim(),
      };
    }

    curr = curr.parentElement ?? null;
  }

  return null;
}

export function resolveLiveInlineRenameTargetByKey(
  targetKey: string,
  doc: MinimalDocument,
  win?: MinimalWindow | null,
  fallbackWorkspaceId?: string,
): InlineRenameTarget | null {
  if (targetKey.startsWith("sidebar-row:")) {
    const workspaceKey = targetKey.slice("sidebar-row:".length);
    const rowEl = doc.querySelector(`[data-testid="sidebar-workspace-row-${workspaceKey}"]`);
    return resolveInlineRenameTarget(rowEl, doc, win, fallbackWorkspaceId);
  }
  if (targetKey.startsWith("header-title:")) {
    const headerEl = findVisibleWorkspaceHeaderTitle(doc, win);
    return resolveInlineRenameTarget(headerEl, doc, win, fallbackWorkspaceId);
  }
  if (targetKey.startsWith("agent-tab:")) {
    const agentId = targetKey.slice("agent-tab:".length);
    const tabEl = doc.querySelector(`[data-testid="workspace-tab-agent_${agentId}"]`);
    return resolveInlineRenameTarget(tabEl, doc, win, fallbackWorkspaceId);
  }
  return null;
}

export function findF2InlineRenameTarget(
  doc: MinimalDocument,
  win?: MinimalWindow | null,
  fallbackWorkspaceId?: string,
  preferredServerId?: string | null,
): InlineRenameTarget | null {
  // 1. If a context menu is open for a workspace, that workspace takes precedence over selectedRow!
  const menuLabelEl = doc.querySelector?.(
    '[data-testid^="sidebar-workspace-menu-labels-"], [data-testid^="sidebar-workspace-menu-rename-"]',
  );
  if (menuLabelEl) {
    const tid = menuLabelEl.getAttribute?.("data-testid") ?? "";
    const m = tid.match(/^sidebar-workspace-menu-(?:labels|rename)-(.+)$/);
    if (m?.[1]) {
      const parsedFromMenu = parseSidebarWorkspaceRowTestId(`sidebar-workspace-row-${m[1]}`);
      const menuWsId = parsedFromMenu?.workspaceId ?? m[1];
      const menuServerId = parsedFromMenu?.serverId ?? null;
      if (menuWsId) {
        const row = findSidebarWorkspaceRow(doc, menuWsId, menuServerId);
        if (row) {
          const resolved = resolveInlineRenameTarget(row, doc, win, fallbackWorkspaceId);
          if (resolved) {
            return { ...resolved, source: "f2-inline" };
          }
        }
      }
    }
  }

  // 2. Match the active workspace row FIRST before any generic `[aria-selected="true"]` row,
  // preferring an exact host match (preferredServerId -> route serverId) when two hosts share a workspaceId (R3).
  const activeWsId = resolveCurrentActiveWorkspaceId(doc, win, fallbackWorkspaceId);
  const cleanActiveWsId = normalizeWorkspaceIdClean(activeWsId);
  const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
  const desiredServerId =
    normalizeServerId(preferredServerId) ??
    extractServerIdFromWorkspaceRef(fallbackWorkspaceId) ??
    (routeInfo.serverId &&
    (!cleanActiveWsId ||
      !routeInfo.workspaceId ||
      normalizeWorkspaceIdClean(routeInfo.workspaceId) === cleanActiveWsId)
      ? routeInfo.serverId
      : null);
  if (cleanActiveWsId) {
    const rows = doc.querySelectorAll('[data-testid^="sidebar-workspace-row-"]');
    let fallbackMatchedRow: MinimalElement | null = null;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;
      const tid = row.getAttribute?.("data-testid") ?? "";
      const parsed = parseSidebarWorkspaceRowTestId(tid);
      if (normalizeWorkspaceIdClean(parsed?.workspaceId) === cleanActiveWsId) {
        const rect = row.getBoundingClientRect?.();
        if (!rect || (rect.width > 20 && rect.height > 10)) {
          if (desiredServerId && normalizeServerId(parsed?.serverId) === desiredServerId) {
            const resolved = resolveInlineRenameTarget(row, doc, win, fallbackWorkspaceId);
            if (resolved) {
              return { ...resolved, source: "f2-inline" };
            }
          }
          if (!fallbackMatchedRow) fallbackMatchedRow = row;
        }
      }
    }
    if (fallbackMatchedRow) {
      const resolved = resolveInlineRenameTarget(fallbackMatchedRow, doc, win, fallbackWorkspaceId);
      if (resolved) {
        return { ...resolved, source: "f2-inline" };
      }
    }
  }

  // 3. Fallback to `aria-selected="true"` row ONLY when no conflicting activeWsId is present
  const selectedRow = doc.querySelector(
    '[data-testid^="sidebar-workspace-row-"][aria-selected="true"]',
  );
  if (selectedRow) {
    const selectedTid = selectedRow.getAttribute?.("data-testid") ?? "";
    const selectedParsed = parseSidebarWorkspaceRowTestId(selectedTid);
    const cleanSelectedWsId = normalizeWorkspaceIdClean(selectedParsed?.workspaceId);
    if (!cleanActiveWsId || !cleanSelectedWsId || cleanSelectedWsId === cleanActiveWsId) {
      const rect = selectedRow.getBoundingClientRect?.();
      if (!rect || (rect.width > 20 && rect.height > 10)) {
        const resolved = resolveInlineRenameTarget(selectedRow, doc, win, fallbackWorkspaceId);
        if (resolved) {
          return { ...resolved, source: "f2-inline" };
        }
      }
    }
  }

  // 4. Visible active header title (skipping kept-alive hidden NativeScreen headers!)
  const routeWsId = resolveMainPaneRouteWorkspaceId(win);
  const cleanRouteWsId = normalizeWorkspaceIdClean(routeWsId);
  if (!cleanActiveWsId || !cleanRouteWsId || cleanActiveWsId === cleanRouteWsId) {
    const headerTitle = findVisibleWorkspaceHeaderTitle(doc, win);
    if (headerTitle) {
      const rect = headerTitle.getBoundingClientRect?.();
      if (!rect || (rect.width > 20 && rect.height > 10)) {
        const resolved = resolveInlineRenameTarget(headerTitle, doc, win, fallbackWorkspaceId);
        if (resolved) {
          return { ...resolved, source: "f2-inline" };
        }
      }
    }
  }

  return null;
}

export interface ActiveInlineRenameSession {
  inputEl: MinimalElement;
  target: InlineRenameTarget;
  commit(): Promise<void>;
  cancel(): void;
  markOutsidePointerDown(): void;
}

function ensureInlineRenameStyleTag(doc: MinimalDocument, win?: MinimalWindow | null): void {
  syncPaseoThemeCssVariables(doc, win);
  const cssContent = `
[data-paseo-inline-rename-hidden="true"] {
  display: none !important;
}
input[data-testid="paseo-finder-inline-rename-input"] {
  box-sizing: border-box;
  margin: 0 0 0 -3px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--paseo-finder-running, #268ae0);
  background-color: var(--paseo-finder-surface-0, #ffffff);
  color: var(--paseo-finder-fg, inherit);
  outline: none;
  min-width: 56px;
  width: 100%;
  flex: 1 1 auto;
}
input[data-testid="paseo-finder-inline-rename-input"]::selection {
  background-color: rgba(38, 138, 224, 0.24);
}
[data-paseo-inline-rename-row="true"] [data-testid="sidebar-workspace-trailing-scrim"],
[data-paseo-inline-rename-row="true"] [data-testid^="sidebar-workspace-kebab-"],
[data-paseo-inline-rename-row="true"] [data-testid^="sidebar-workspace-archive-"] {
  opacity: 0 !important;
  pointer-events: none !important;
}
input[data-testid="paseo-finder-quick-jump-input"]::placeholder {
  color: var(--paseo-finder-fg-muted, #71717a);
}
@keyframes paseoFinderSidebarArrivalPulse {
  0% {
    box-shadow: inset 2px 0 0 0 var(--paseo-finder-running, #268ae0);
  }
  100% {
    box-shadow: inset 2px 0 0 0 transparent;
  }
}
[data-paseo-workspace-jump-flash="true"],
[data-paseo-project-jump-flash="true"] {
  animation: paseoFinderSidebarArrivalPulse 1.1s ease-out forwards;
  outline: none !important;
}
[data-testid^="sidebar-workspace-row-"]:focus,
[data-testid^="sidebar-workspace-row-"]:focus-visible,
[data-testid^="sidebar-project-row-"]:focus,
[data-testid^="sidebar-project-row-"]:focus-visible {
  outline: none !important;
}
`;
  const existing = doc.querySelector('style[data-paseo-finder-inline-rename-style="true"]');
  if (existing) {
    if (!(existing.textContent ?? "").includes("paseoFinderSidebarArrivalPulse")) {
      existing.textContent = cssContent;
    }
    return;
  }
  const host = doc.head ?? doc.documentElement ?? doc.body;
  if (!host?.appendChild) return;
  const styleEl = doc.createElement("style");
  styleEl.setAttribute?.("data-paseo-finder-inline-rename-style", "true");
  styleEl.textContent = cssContent;
  host.appendChild(styleEl);
}

export function mountInlineTitleInput(
  doc: MinimalDocument,
  win: MinimalWindow | null,
  target: InlineRenameTarget,
  onCommit: (
    nextTitle: string | null,
    meta: { workspaceId?: string; agentId?: string; source: InlineRenameSource; serverId?: string | null },
  ) => Promise<void>,
  onDisposed?: () => void,
  options?: { caretPosition?: InlineRenameCaretPosition },
): ActiveInlineRenameSession | null {
  const parent = target.titleEl.parentElement;
  if (!parent || (!parent.insertBefore && !parent.appendChild)) {
    return null;
  }

  ensureInlineRenameStyleTag(doc, win);

  const effectiveCaretPosition: InlineRenameCaretPosition =
    options?.caretPosition ??
    readInlineRenamePreferences(win?.localStorage).inlineRenameCaretPosition;

  const computed = win?.getComputedStyle?.(target.titleEl) ?? null;
  const inputEl = doc.createElement("input");
  inputEl.type = "text";
  inputEl.value = target.initialTitle;
  inputEl.placeholder = target.initialTitle || "Workspace title";
  inputEl.setAttribute?.("data-testid", "paseo-finder-inline-rename-input");
  inputEl.setAttribute?.("data-rename-surface", target.surface);
  inputEl.setAttribute?.("data-caret-mode", effectiveCaretPosition);
  if (target.workspaceId) {
    inputEl.setAttribute?.("data-workspace-id", target.workspaceId);
  }
  if (target.agentId) {
    inputEl.setAttribute?.("data-agent-id", target.agentId);
  }
  inputEl.setAttribute?.("aria-label", "Rename inline");

  if (inputEl.style) {
    inputEl.style.color = computed?.color || "inherit";
    inputEl.style.fontSize = computed?.fontSize || (target.surface === "header-title" ? "15px" : "14px");
    inputEl.style.fontWeight = computed?.fontWeight || "500";
    inputEl.style.fontFamily =
      computed?.fontFamily ||
      '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
    inputEl.style.lineHeight = computed?.lineHeight || "20px";
    if (computed?.letterSpacing) {
      inputEl.style.letterSpacing = computed.letterSpacing;
    }
    inputEl.style.height = computed?.lineHeight && computed.lineHeight.endsWith("px")
      ? computed.lineHeight
      : target.surface === "header-title"
        ? "24px"
        : "20px";
  }

  target.titleEl.setAttribute?.("data-paseo-inline-rename-hidden", "true");
  if (target.rowEl) {
    target.rowEl.setAttribute?.("data-paseo-inline-rename-row", "true");
  }

  if (parent.insertBefore) {
    parent.insertBefore(inputEl, target.titleEl.nextSibling ?? null);
  } else {
    parent.appendChild?.(inputEl);
  }

  const mountedAt = Date.now();
  let settled = false;
  let outsidePointerDown = false;
  let userAdjustedSelection = false;
  let lastKnownSelStart =
    effectiveCaretPosition === "end" ? target.initialTitle.length : 0;
  let lastKnownSelEnd =
    effectiveCaretPosition === "select-all"
      ? target.initialTitle.length
      : effectiveCaretPosition === "end"
        ? target.initialTitle.length
        : 0;

  const cleanupDom = () => {
    if (target.titleEl.removeAttribute) {
      target.titleEl.removeAttribute("data-paseo-inline-rename-hidden");
    } else {
      target.titleEl.setAttribute?.("data-paseo-inline-rename-hidden", "false");
    }
    if (target.rowEl) {
      if (target.rowEl.removeAttribute) {
        target.rowEl.removeAttribute("data-paseo-inline-rename-row");
      } else {
        target.rowEl.setAttribute?.("data-paseo-inline-rename-row", "false");
      }
    }
    inputEl.remove?.();
    onDisposed?.();
  };

  const cancel = () => {
    if (settled) return;
    settled = true;
    cleanupDom();
  };

  const commitFromTrigger = async (trigger: "enter" | "blur") => {
    if (settled) return;
    const rawVal = (inputEl.value ?? "").trim();

    // Unchanged value or accidental empty blur -> cancel cleanly with 0 network RPCs
    if (rawVal === target.initialTitle || (trigger === "blur" && rawVal.length === 0)) {
      settled = true;
      cleanupDom();
      return;
    }

    // On explicit Enter with empty string (or 'clear'/'reset') for a workspace, reset custom title (null).
    // For an agent tab, empty Enter cancels since agents always keep a display name.
    const normalizedNext: string | null =
      rawVal.length === 0 ||
      rawVal.toLowerCase() === "clear" ||
      rawVal.toLowerCase() === "reset"
        ? null
        : rawVal;

    if (normalizedNext === null && target.agentId && target.surface === "agent-tab") {
      settled = true;
      cleanupDom();
      return;
    }

    settled = true;
    inputEl.readOnly = true;
    if (inputEl.style) {
      inputEl.style.opacity = "0.85";
    }
    const prevTitle = target.initialTitle;
    const activeWsForRevert =
      target.workspaceId ?? resolveCurrentActiveWorkspaceId(doc, win) ?? "";
    const targetServerId = target.serverId ?? null;
    const actionSeq = activeWsForRevert
      ? beginWorkspaceTitleAction(activeWsForRevert, targetServerId)
      : undefined;
    if (normalizedNext) {
      target.titleEl.textContent = normalizedNext;
      // Synchronize counterpart surface (header <-> sidebar) immediately with zero delay
      if (activeWsForRevert) {
        synchronizeWorkspaceTitleDom(doc, win, activeWsForRevert, normalizedNext, {
          serverId: targetServerId,
        });
      }
    }

    const handleCommitFailure = (err: unknown) => {
      if (activeWsForRevert) {
        restoreWorkspaceTitleAfterFailedSave(
          doc,
          win,
          activeWsForRevert,
          normalizedNext,
          prevTitle,
          { actionSeq, serverId: targetServerId },
        );
      }
      const errMsg =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "Failed to save title";
      showFinderNoticeToast(doc, win, errMsg, true);
    };

    const commitPromise = Promise.resolve()
      .then(() =>
        onCommit(normalizedNext, {
          workspaceId: target.workspaceId,
          agentId: target.surface === "agent-tab" ? target.agentId : undefined,
          source: target.source,
          serverId: targetServerId,
        }),
      )
      .catch((err) => {
        handleCommitFailure(err);
      });

    try {
      await Promise.race([
        commitPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 400)),
      ]);
    } finally {
      if (win?.requestAnimationFrame) {
        win.requestAnimationFrame(() => cleanupDom());
      } else {
        cleanupDom();
      }
    }
  };

  const stopBubble = (ev: unknown) => {
    const e = ev as { stopPropagation?: () => void };
    e.stopPropagation?.();
  };

  for (const evtName of [
    "click",
    "dblclick",
    "mousedown",
    "mouseup",
    "pointerdown",
    "pointerup",
  ]) {
    inputEl.addEventListener?.(evtName, (ev) => {
      stopBubble(ev);
      if (evtName === "mousedown" || evtName === "pointerdown" || evtName === "mouseup") {
        userAdjustedSelection = true;
        if (typeof inputEl.selectionStart === "number") {
          lastKnownSelStart = inputEl.selectionStart;
        }
        if (typeof inputEl.selectionEnd === "number") {
          lastKnownSelEnd = inputEl.selectionEnd;
        }
      }
    });
  }

  inputEl.addEventListener?.("keydown", (ev) => {
    const ke = ev as MinimalKeyboardEvent;
    ke.stopPropagation?.();
    if (ke.isComposing || ke.keyCode === 229) {
      userAdjustedSelection = true;
      return;
    }
    if (ke.key === "Enter") {
      ke.preventDefault();
      void commitFromTrigger("enter");
    } else if (ke.key === "Escape") {
      ke.preventDefault();
      cancel();
    } else {
      userAdjustedSelection = true;
    }
  });

  inputEl.addEventListener?.("blur", () => {
    if (settled) return;
    // Shield against Paseo's WorkspaceScreen composer auto-focus stealing focus (~30-1200ms
    // after Click 1 of a double-click navigates to an unselected sidebar workspace row),
    // while strictly preserving the first-place (0, 0) caret or any user manual selection!
    if (!outsidePointerDown && Date.now() - mountedAt < 1200) {
      if (userAdjustedSelection) {
        const s = typeof inputEl.selectionStart === "number" ? inputEl.selectionStart : lastKnownSelStart;
        const e = typeof inputEl.selectionEnd === "number" ? inputEl.selectionEnd : lastKnownSelEnd;
        inputEl.focus?.();
        inputEl.setSelectionRange?.(s, e);
      } else {
        applyInlineInputCaret(inputEl, effectiveCaretPosition);
      }
      return;
    }
    void commitFromTrigger("blur");
  });

  win?.getSelection?.()?.removeAllRanges?.();
  applyInlineInputCaret(inputEl, effectiveCaretPosition);
  win?.requestAnimationFrame?.(() => {
    if (!settled && !userAdjustedSelection) {
      applyInlineInputCaret(inputEl, effectiveCaretPosition);
    }
  });

  return {
    inputEl,
    target,
    commit: () => commitFromTrigger("enter"),
    cancel,
    markOutsidePointerDown: () => {
      outsidePointerDown = true;
    },
  };
}

export function extractFilePathFromElement(
  el: MinimalElement | null,
  doc: MinimalDocument,
): string | null {
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 8; depth += 1) {
    const testId = curr.getAttribute?.("data-testid") ?? "";
    const fromClose = decodeTabCloseTestId(testId);
    if (fromClose) return fromClose;

    if (testId.startsWith("workspace-tab-file_")) {
      const fromTabId = testId.slice("workspace-tab-file_".length);
      if (fromTabId) return fromTabId;
    }

    const childClose = curr.querySelector?.('[data-testid^="workspace-file-close-"]');
    if (childClose) {
      const childId = childClose.getAttribute?.("data-testid") ?? "";
      const decoded = decodeTabCloseTestId(childId);
      if (decoded) return decoded;
    }

    const dataPath =
      curr.getAttribute?.("data-path") ?? curr.getAttribute?.("data-file-path") ?? "";
    if (dataPath) {
      return cleanExtractedFilePath(dataPath);
    }

    const href = curr.getAttribute?.("href") ?? "";
    if (href && !href.startsWith("http://") && !href.startsWith("https://")) {
      return cleanExtractedFilePath(href);
    }

    const text = (curr.textContent ?? "").trim();
    if (text && text.length < 260) {
      const match = text.match(FILE_PATH_TOKEN_REGEX);
      if (match) {
        const cleaned = cleanExtractedFilePath(match[0]);
        const tooltips = doc.querySelectorAll('[data-testid*="tooltip"]');
        for (let i = 0; i < tooltips.length; i += 1) {
          const tipText = (tooltips[i]?.textContent ?? "").trim();
          if (tipText && tipText.includes(cleaned) && tipText.includes("/")) {
            const tipMatch = tipText.match(FILE_PATH_TOKEN_REGEX);
            if (tipMatch) return cleanExtractedFilePath(tipMatch[0]);
          }
        }
        return cleaned;
      }
    }
    curr = curr.parentElement ?? null;
  }
  return null;
}

export function extractFilePathFromCopyMenuItem(
  copyItem: MinimalElement,
  doc: MinimalDocument,
  fallbackPath?: string | null,
): string | null {
  const testId = copyItem.getAttribute?.("data-testid") ?? "";
  const prefix = "workspace-tab-context-";
  const suffix = "-copy-file-path";
  if (testId.startsWith(prefix) && testId.endsWith(suffix)) {
    const tabId = testId.slice(prefix.length, testId.length - suffix.length);
    if (tabId.startsWith("file_")) {
      const directPath = tabId.slice("file_".length);
      if (directPath) return directPath;
    }
    const tabEl = doc.querySelector(`[data-testid="workspace-tab-${tabId}"]`);
    if (tabEl) {
      const closeBtn = tabEl.querySelector?.('[data-testid^="workspace-file-close-"]');
      if (closeBtn) {
        const closeId = closeBtn.getAttribute?.("data-testid") ?? "";
        const decoded = decodeTabCloseTestId(closeId);
        if (decoded) return decoded;
      }
    }
  }
  return fallbackPath ?? findActiveFileTabPath(doc);
}

export function findActiveFileTabPath(doc: MinimalDocument): string | null {
  const closeBtns = doc.querySelectorAll('[data-testid^="workspace-file-close-"]');
  for (let i = 0; i < closeBtns.length; i += 1) {
    const btn = closeBtns[i];
    const tabContainer = btn?.closest?.('[aria-selected="true"]');
    if (tabContainer) {
      const id = btn?.getAttribute?.("data-testid") ?? "";
      const decoded = decodeTabCloseTestId(id);
      if (decoded) return decoded;
    }
  }
  if (closeBtns.length > 0) {
    const id = closeBtns[0]?.getAttribute?.("data-testid") ?? "";
    return decodeTabCloseTestId(id);
  }
  return null;
}

export interface ThreadMetadataSnapshot {
  workspaceId: string;
  workspaceTitle: string;
  assignedLabels: string[];
  catalog: Array<{ name: string; color: WorkspaceLabelColor }>;
}

export interface FolderDropResultSummary {
  ok: boolean;
  primaryWorkspaceId: string;
  primaryProjectId: string | null;
  primaryWorkspaceName: string;
  createdCount: number;
  reusedCount: number;
  message: string;
}

export interface RenameThreadOptions {
  workspaceId?: string;
  agentId?: string;
  source?: InlineRenameSource;
  serverId?: string | null;
}

export interface QuickJumpExecutionSummary {
  ok: boolean;
  jumpMode: QuickJumpAction;
  targetWorkspaceId: string | null;
  targetProjectId: string | null;
  targetProjectKey: string | null;
  targetProjectName: string | null;
  targetDirectory?: string | null;
  message: string;
}

export interface DesktopRevealHelperCallbacks {
  isEnabled(): boolean;
  getLocale?(): string;
  getFallbackWorkspaceId?(): string | undefined;
  /** Optional host serverId override for this client copy (falls back to Paseo sourceURL stack). */
  getOwnServerId?(): string | null | undefined;
  /** Optional peer-copy presence override (falls back to window-leader & legacy style fingerprints). */
  isOtherCopyPresent?(): boolean;
  onOpenTarget(
    path: string,
    target: OpenerTarget,
    explicitWorkspaceId?: string,
    projectNameHint?: string,
  ): Promise<void>;
  onCopyPath(path: string): Promise<void>;
  onFetchThreadMetadata?(workspaceId?: string): Promise<ThreadMetadataSnapshot | null>;
  onRenameThread?(newTitle: string | null, options?: RenameThreadOptions): Promise<void>;
  onToggleLabel?(
    labelName: string,
    color?: WorkspaceLabelColor,
    workspaceId?: string,
  ): Promise<ThreadMetadataSnapshot | null>;
  onDeleteLabel?(
    labelName: string,
    workspaceId?: string,
  ): Promise<ThreadMetadataSnapshot | null>;
  onDropFolders?(
    paths: string[],
    options: { forceNew: boolean },
  ): Promise<FolderDropResultSummary | null>;
  onListJumpProjects?(query?: string): Promise<ProjectJumpCandidate[]>;
  onResolveWorkspaceProject?(
    workspaceId: string,
  ):
    | {
        projectId?: string | null;
        projectKey?: string | null;
        projectName?: string | null;
      }
    | null
    | Promise<{
        projectId?: string | null;
        projectKey?: string | null;
        projectName?: string | null;
      } | null>;
  onExecuteQuickJump?(input: {
    projectId?: string;
    query?: string;
    jumpMode?: QuickJumpAction;
    source?: "quick-switcher";
  }): Promise<QuickJumpExecutionSummary | null>;
  onHealAgentHistory?(workspaceId?: string): Promise<{ ok: boolean; message: string } | null>;
  onArchiveWorkspace?(
    workspaceId?: string,
    serverId?: string | null,
  ): Promise<{ ok: boolean; archivedAt?: string | null; canceled?: boolean; error?: string } | void>;
  onToggleWorkspacePin?(
    workspaceId?: string,
    pinned?: boolean,
    serverId?: string | null,
  ): Promise<{ ok: boolean; workspaceId?: string; pinned?: boolean; message?: string } | null | void>;
}

const PASEO_INTERNAL_FILE_DRAG_MIME = "application/x-paseo-workspace-file";

export function findLeftSidebarContainer(
  doc: MinimalDocument,
  target?: MinimalElement | null,
): MinimalElement | null {
  let curr: MinimalElement | null = target ?? null;
  for (let depth = 0; curr && depth < 12; depth += 1) {
    const testId = curr.getAttribute?.("data-testid") ?? "";
    if (testId === "open-project-submit") {
      return curr;
    }
    curr = curr.parentElement ?? null;
  }
  const footer = doc.querySelector('[data-testid="sidebar-footer"]');
  if (footer?.parentElement) {
    return footer.parentElement;
  }
  return doc.querySelector('[data-testid="sidebar-project-list"]');
}

export function isInsideComposerOrTerminal(el: MinimalElement | null): boolean {
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 14; depth += 1) {
    const testId = (curr.getAttribute?.("data-testid") ?? "").toLowerCase();
    const cls = (curr.className ?? "").toLowerCase();
    if (
      testId.includes("composer") ||
      testId.includes("terminal") ||
      cls.includes("xterm")
    ) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  return false;
}

export function isInsideSidebarDropZone(
  el: MinimalElement | null,
  doc: MinimalDocument,
): boolean {
  if (!el) return false;
  if (
    isInsideWorkspaceTab(el) ||
    isInsideFileExplorer(el) ||
    isInsideComposerOrTerminal(el)
  ) {
    return false;
  }

  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 16; depth += 1) {
    const testId = curr.getAttribute?.("data-testid") ?? "";
    if (
      testId.startsWith("sidebar-") ||
      testId === "left-sidebar-resize-handle" ||
      testId === "open-project-submit" ||
      testId.startsWith("open-project-")
    ) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }

  const sidebarRoot = findLeftSidebarContainer(doc);
  if (sidebarRoot?.contains?.(el)) {
    return true;
  }
  return false;
}

export function isExternalFileDragEvent(ev: MinimalDragEvent): boolean {
  const rawTypes = ev.dataTransfer?.types;
  if (!rawTypes) return false;
  let hasFiles = false;
  let hasFileUri = false;
  for (let i = 0; i < rawTypes.length; i += 1) {
    const t = rawTypes[i];
    if (t === PASEO_INTERNAL_FILE_DRAG_MIME) {
      return false;
    }
    if (t === "Files") {
      hasFiles = true;
    }
    if (t === "text/uri-list") {
      hasFileUri = true;
    }
  }
  return hasFiles || hasFileUri;
}

function parseFileUriLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(trimmed).pathname);
    } catch {
      return trimmed.slice("file://".length);
    }
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("~/")) {
    return trimmed;
  }
  return null;
}

export function extractDroppedFilePaths(
  ev: MinimalDragEvent,
  win?: MinimalWindow | null,
): string[] {
  const results: string[] = [];
  const pushUnique = (p?: string | null) => {
    const cleaned = (p ?? "").trim();
    if (cleaned && !results.includes(cleaned)) {
      results.push(cleaned);
    }
  };

  const files = ev.dataTransfer?.files;
  if (files) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!file) continue;
      let resolved = "";
      try {
        resolved = win?.paseoDesktop?.webUtils?.getPathForFile?.(file) ?? "";
      } catch {
        resolved = "";
      }
      if (!resolved && typeof file.path === "string") {
        resolved = file.path;
      }
      pushUnique(resolved);
    }
  }

  if (results.length === 0 && ev.dataTransfer?.getData) {
    for (const mime of ["text/uri-list", "text/plain"]) {
      let raw = "";
      try {
        raw = ev.dataTransfer.getData(mime) ?? "";
      } catch {
        raw = "";
      }
      if (!raw) continue;
      for (const line of raw.split(/\r?\n/)) {
        pushUnique(parseFileUriLine(line));
      }
      if (results.length > 0) break;
    }
  }

  return results;
}

function inferActiveServerId(doc: MinimalDocument, win?: MinimalWindow | null): string {
  const pathname = win?.location?.pathname ?? "";
  const routeMatch = pathname.match(/^\/h\/([^/]+)(?:\/|$)/);
  if (routeMatch?.[1]) {
    try {
      return decodeURIComponent(routeMatch[1]);
    } catch {
      return routeMatch[1];
    }
  }
  const sampleRow =
    doc.querySelector('[data-testid^="sidebar-workspace-row-"]') ??
    doc.querySelector('[data-testid^="sidebar-project-row-"]');
  const testId = sampleRow?.getAttribute?.("data-testid") ?? "";
  const rawKey = testId
    .replace(/^sidebar-workspace-row-/, "")
    .replace(/^sidebar-project-row-/, "");
  const colonIdx = rawKey.indexOf(":");
  if (colonIdx > 0) {
    return rawKey.slice(0, colonIdx);
  }
  try {
    const hit = requireMetroExport("useSessionStore", (win ?? null) as unknown as MetroWindow | null);
    const useSessionStore = hit?.exports?.useSessionStore as
      | { getState?: () => { sessions?: Record<string, unknown> } }
      | undefined;
    const keys = Object.keys(useSessionStore?.getState?.()?.sessions ?? {});
    const realSrv = keys.find((k) => k && k !== "local");
    if (realSrv) return realSrv;
    if (keys[0]) return keys[0];
  } catch {
    // Ignore Metro lookup failure
  }
  return "local";
}

export interface QuickJumpClientCacheEntry {
  scopeServerId: string;
  candidates: ProjectJumpCandidate[];
  signature: string;
  updatedAtMs: number;
  source: "rpc" | "session-store";
}

export interface QuickJumpClientTelemetry {
  scopeServerId: string;
  cachedCount: number;
  cacheAgeMs: number | null;
  cacheSource: "rpc" | "session-store" | "none";
  lastOpenLatencyMs: number | null;
  lastFilterLatencyMs: number | null;
  lastSelectionDomMutations: number;
  totalOpens: number;
  instantCacheOpens: number;
}

const quickJumpCandidatesByScope = new Map<string, QuickJumpClientCacheEntry>();
let quickJumpTelemetry = {
  lastOpenLatencyMs: null as number | null,
  lastFilterLatencyMs: null as number | null,
  lastSelectionDomMutations: 0,
  totalOpens: 0,
  instantCacheOpens: 0,
};

export function computeQuickJumpCandidatesSignature(
  candidates: readonly ProjectJumpCandidate[],
): string {
  return candidates
    .map(
      (c) =>
        `${c.projectId}|${c.projectName}|${c.activeWorkspaceCount}|${c.primaryWorkspaceId ?? ""}|${c.primaryWorkspaceTitle ?? ""}|${c.hasRunningAgent ? 1 : 0}`,
    )
    .join("\n");
}

export function setCachedQuickJumpCandidates(
  scopeServerId: string,
  candidates: ProjectJumpCandidate[],
  source: "rpc" | "session-store" = "rpc",
): void {
  const scope = (scopeServerId || "local").trim() || "local";
  quickJumpCandidatesByScope.set(scope, {
    scopeServerId: scope,
    candidates: [...candidates],
    signature: computeQuickJumpCandidatesSignature(candidates),
    updatedAtMs: Date.now(),
    source,
  });
}

export function getCachedQuickJumpCandidates(
  scopeServerId: string,
): QuickJumpClientCacheEntry | null {
  const scope = (scopeServerId || "local").trim() || "local";
  return quickJumpCandidatesByScope.get(scope) ?? null;
}

export function clearCachedQuickJumpCandidates(scopeServerId?: string): void {
  if (scopeServerId) {
    quickJumpCandidatesByScope.delete(scopeServerId.trim() || "local");
  } else {
    quickJumpCandidatesByScope.clear();
  }
}

export function getQuickJumpClientStatus(
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
): QuickJumpClientTelemetry {
  const win = winOverride ?? getWebWindow();
  const doc = docOverride ?? win?.document ?? null;
  const scope = doc ? inferActiveServerId(doc, win) : "local";
  const entry = quickJumpCandidatesByScope.get(scope) ?? null;
  return {
    scopeServerId: scope,
    cachedCount: entry ? entry.candidates.length : 0,
    cacheAgeMs: entry ? Math.max(0, Date.now() - entry.updatedAtMs) : null,
    cacheSource: entry ? entry.source : "none",
    lastOpenLatencyMs: quickJumpTelemetry.lastOpenLatencyMs,
    lastFilterLatencyMs: quickJumpTelemetry.lastFilterLatencyMs,
    lastSelectionDomMutations: quickJumpTelemetry.lastSelectionDomMutations,
    totalOpens: quickJumpTelemetry.totalOpens,
    instantCacheOpens: quickJumpTelemetry.instantCacheOpens,
  };
}

function parseClientTimestampMs(raw: unknown): number {
  if (!raw) return 0;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? (raw < 1e12 ? raw * 1000 : raw) : 0;
  }
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function shortenClientDisplayPath(fullPath: string): string {
  const normalized = (fullPath || "").replace(/\\/g, "/");
  const m = normalized.match(/^\/Users\/[^/]+(\/.*)?$/);
  if (m) {
    return m[1] ? `~${m[1]}` : "~";
  }
  return fullPath;
}

/**
 * Synchronously derives scope-safe `ProjectJumpCandidate[]` in <1ms from Paseo's in-memory
 * `useSessionStore` (`sessions[serverId].{projects,workspaces,agents}`) so `Cmd+J` renders
 * immediately on cold first press before the background RPC finishes.
 */
export function deriveQuickJumpCandidatesFromSessionStore(
  win?: MinimalWindow | null,
  explicitServerId?: string | null,
  limit = 50,
): ProjectJumpCandidate[] {
  try {
    const targetWin = (win ?? getWebWindow()) as unknown as MetroWindow | null;
    if (!targetWin) return [];
    const hit = requireMetroExport("useSessionStore", targetWin);
    const useSessionStore = hit?.exports?.useSessionStore as
      | { getState?: () => { sessions?: Record<string, Record<string, any>> } }
      | undefined;
    const sessions = useSessionStore?.getState?.()?.sessions;
    if (!sessions || typeof sessions !== "object") return [];

    const scopeKey =
      explicitServerId && sessions[explicitServerId]
        ? explicitServerId
        : Object.keys(sessions).find((k) => k && k !== "local") ?? Object.keys(sessions)[0];
    if (!scopeKey) return [];
    const slice = sessions[scopeKey];
    if (!slice) return [];

    const projectsMap: Map<string, any> | undefined =
      slice.projects instanceof Map ? slice.projects : undefined;
    const workspacesMap: Map<string, any> | undefined =
      slice.workspaces instanceof Map ? slice.workspaces : undefined;
    const agentsMap: Map<string, any> | undefined =
      slice.agents instanceof Map ? slice.agents : undefined;

    if (!workspacesMap && !projectsMap) return [];

    type GroupEntry = {
      projectId: string;
      projectKey: string | null;
      projectName: string;
      projectRootPath: string;
      projectKind: "directory" | "git" | "non_git";
      workspaces: any[];
    };

    const projectMap = new Map<string, GroupEntry>();
    const projectByPath = new Map<string, string>();

    if (projectsMap) {
      for (const p of projectsMap.values()) {
        const pid = String(p?.projectId ?? p?.id ?? "").trim();
        if (!pid) continue;
        const rootPath = String(p?.projectRootPath ?? p?.rootPath ?? "").trim();
        const baseName = rootPath.split(/[/\\]+/).filter(Boolean).pop() ?? "";
        const name =
          String(p?.projectCustomName ?? "").trim() ||
          String(p?.projectDisplayName ?? p?.name ?? "").trim() ||
          baseName ||
          pid;
        const kind =
          p?.projectKind === "git" || p?.projectKind === "non_git" ? p.projectKind : "directory";
        projectMap.set(pid, {
          projectId: pid,
          projectKey: typeof p?.projectKey === "string" ? p.projectKey : null,
          projectName: name,
          projectRootPath: rootPath || name,
          projectKind: kind,
          workspaces: [],
        });
        if (rootPath) projectByPath.set(rootPath, pid);
      }
    }

    if (workspacesMap) {
      for (const ws of workspacesMap.values()) {
        if (!ws || ws.archivingAt || ws.archivedAt || ws.internal || ws.background) continue;
        const wsId = String(ws.id ?? ws.workspaceId ?? "").trim();
        if (!wsId) continue;
        const wsRoot = String(ws.projectRootPath ?? ws.workspaceDirectory ?? ws.directory ?? "").trim();
        const baseName = wsRoot.split(/[/\\]+/).filter(Boolean).pop() ?? "";
        const rawPid = String(ws.projectId ?? "").trim();
        const resolvedPid =
          (rawPid && projectMap.has(rawPid) ? rawPid : null) ??
          (wsRoot ? projectByPath.get(wsRoot) : null) ??
          (rawPid || `prj_dir_${baseName || wsId}`);

        let group = projectMap.get(resolvedPid);
        if (!group) {
          const fallbackName =
            String(ws.projectCustomName ?? "").trim() ||
            String(ws.projectDisplayName ?? "").trim() ||
            baseName ||
            resolvedPid;
          const kind =
            ws.projectKind === "git" || ws.projectKind === "non_git" ? ws.projectKind : "directory";
          group = {
            projectId: resolvedPid,
            projectKey: null,
            projectName: fallbackName,
            projectRootPath: wsRoot || fallbackName,
            projectKind: kind,
            workspaces: [],
          };
          projectMap.set(resolvedPid, group);
          if (wsRoot) projectByPath.set(wsRoot, resolvedPid);
        }
        group.workspaces.push({ ...ws, id: wsId });
      }
    }

    const agentsByWs = new Map<string, Array<{ id: string; title: string }>>();
    if (agentsMap) {
      for (const ag of agentsMap.values()) {
        if (!ag || ag.archivedAt || ag.labels?.["paseo.internal"] === "true") continue;
        const aid = String(ag.id ?? "").trim();
        const wsId = String(ag.workspaceId ?? "").trim();
        if (!aid || !wsId) continue;
        const list = agentsByWs.get(wsId);
        const item = { id: aid, title: String(ag.title ?? "").trim() || aid.slice(0, 8) };
        if (list) list.push(item);
        else agentsByWs.set(wsId, [item]);
      }
    }

    const pickWsMs = (w: any): number =>
      Math.max(
        parseClientTimestampMs(w.lastUserMessageAt),
        parseClientTimestampMs(w.activityAt),
        parseClientTimestampMs(w.updatedAt),
        parseClientTimestampMs(w.statusEnteredAt),
        parseClientTimestampMs(w.createdAt),
      );

    const out: ProjectJumpCandidate[] = [];
    for (const group of projectMap.values()) {
      const sortedWs = [...group.workspaces].sort((a, b) => {
        const aPin = Boolean(a.pinnedAt);
        const bPin = Boolean(b.pinnedAt);
        if (aPin !== bPin) return aPin ? -1 : 1;
        const aRoot = a.workspaceKind !== "worktree";
        const bRoot = b.workspaceKind !== "worktree";
        const aTime = pickWsMs(a);
        const bTime = pickWsMs(b);
        if (Math.abs(aTime - bTime) > 60_000 && aTime !== bTime) return bTime - aTime;
        if (aRoot !== bRoot) return aRoot ? -1 : 1;
        return bTime - aTime;
      });
      const primaryWs = sortedWs[0] ?? null;
      const latestMs = sortedWs.reduce((mx, w) => Math.max(mx, pickWsMs(w)), 0);
      const lastActivityIso = latestMs > 0 ? new Date(latestMs).toISOString() : null;
      const hasRunningAgent = sortedWs.some(
        (w) => w.status === "running" || w.status === "needs_input" || w.status === "attention",
      );
      const shortPath = shortenClientDisplayPath(group.projectRootPath);
      const primaryTitle =
        String(primaryWs?.title ?? "").trim() || String(primaryWs?.name ?? "").trim() || null;

      const tokenSet = new Set<string>();
      for (const w of sortedWs) {
        const wt = String(w.title ?? w.name ?? "").trim();
        if (wt && tokenSet.size < 160) tokenSet.add(wt);
        for (const ag of agentsByWs.get(w.id) ?? []) {
          if (tokenSet.size < 160) tokenSet.add(ag.id);
          if (ag.title && tokenSet.size < 160) tokenSet.add(ag.title);
        }
      }

      out.push({
        projectId: group.projectId,
        projectKey: group.projectKey,
        projectName: group.projectName,
        projectRootPath: group.projectRootPath,
        shortPath,
        projectKind: group.projectKind,
        activeWorkspaceCount: sortedWs.length,
        primaryWorkspaceId: primaryWs?.id ?? null,
        primaryWorkspaceTitle: primaryTitle,
        workspaceIds: sortedWs.map((w) => String(w.id)),
        searchTokens: Array.from(tokenSet),
        matchedWorkspaceId: null,
        matchedAgentId: null,
        matchedAgentShortId: null,
        matchedAgentTitle: null,
        hasRunningAgent,
        lastActivityIso,
        lastActivityRelative: latestMs > 0 ? "recent" : "idle",
        score: 100,
      });
    }

    out.sort((a, b) => {
      const aMs = a.lastActivityIso ? Date.parse(a.lastActivityIso) : 0;
      const bMs = b.lastActivityIso ? Date.parse(b.lastActivityIso) : 0;
      if (bMs !== aMs) return bMs - aMs;
      if (b.activeWorkspaceCount !== a.activeWorkspaceCount) {
        return b.activeWorkspaceCount - a.activeWorkspaceCount;
      }
      return a.projectName.localeCompare(b.projectName);
    });

    return out.slice(0, limit);
  } catch {
    return [];
  }
}

export function resolveInitialQuickJumpCandidates(
  doc?: MinimalDocument | null,
  win?: MinimalWindow | null,
  limit = 50,
): ProjectJumpCandidate[] {
  const targetWin = win ?? getWebWindow();
  const targetDoc = doc ?? targetWin?.document ?? null;
  if (!targetDoc) return [];
  const scope = inferActiveServerId(targetDoc, targetWin);
  const cached = getCachedQuickJumpCandidates(scope);
  if (cached && cached.candidates.length > 0) {
    return cached.candidates.slice(0, limit);
  }
  const derived = deriveQuickJumpCandidatesFromSessionStore(targetWin, scope, limit);
  if (derived.length > 0) {
    setCachedQuickJumpCandidates(scope, derived, "session-store");
  }
  return derived;
}

const activeSidebarFlashTimers = new Set<ReturnType<typeof setTimeout>>();

export function clearSidebarJumpFlashes(doc?: MinimalDocument | null): number {
  for (const timer of activeSidebarFlashTimers) {
    clearTimeout(timer);
  }
  activeSidebarFlashTimers.clear();
  if (!doc) return 0;

  let clearedCount = 0;
  const cleanupRows = (rows: MinimalElement[] | ArrayLike<MinimalElement>) => {
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;
      const hadWsFlash = row.getAttribute?.("data-paseo-workspace-jump-flash") === "true";
      const hadProjFlash = row.getAttribute?.("data-paseo-project-jump-flash") === "true";
      const hadInlineStyle = Boolean(
        row.style &&
          (row.style.backgroundColor || row.style.outline || row.style.boxShadow),
      );
      if (hadWsFlash) {
        row.removeAttribute?.("data-paseo-workspace-jump-flash");
      }
      if (hadProjFlash) {
        row.removeAttribute?.("data-paseo-project-jump-flash");
      }
      if (row.style) {
        if (row.style.backgroundColor) row.style.backgroundColor = "";
        if (row.style.outline) row.style.outline = "";
        if (row.style.boxShadow) row.style.boxShadow = "";
      }
      if (hadWsFlash || hadProjFlash || hadInlineStyle) {
        clearedCount += 1;
      }
    }
  };

  cleanupRows(doc.querySelectorAll('[data-testid^="sidebar-workspace-row-"]'));
  cleanupRows(doc.querySelectorAll('[data-testid^="sidebar-project-row-"]'));
  return clearedCount;
}

export interface LocateProjectSidebarOptions {
  projectId?: string | null;
  projectKey?: string | null;
  projectName?: string | null;
  expandIfCollapsed?: boolean;
  highlightFlash?: boolean;
}

// Our own presses on a collapsed project row or a "Show more" button. React applies the toggle
// on a later frame, so a second press before then (the resolved-project `.then` reveal, a staged
// retry) would collapse it again. One press per element per settle window (T-028).
const EXPAND_PRESS_SETTLE_MS = 900;
const recentExpandPresses = new WeakMap<object, number>();

function pressSidebarExpander(el: MinimalElement): boolean {
  const now = Date.now();
  const last = recentExpandPresses.get(el);
  if (last !== undefined && now - last < EXPAND_PRESS_SETTLE_MS) return false;
  recentExpandPresses.set(el, now);
  el.click?.();
  return true;
}

// > 0 while a reveal is pressing sidebar rows. A reveal started from inside that press (any
// listener reacting to the synthetic click) must not nest another one (T-028 freeze).
let sidebarRevealDepth = 0;

export function locateProjectInSidebar(
  options: LocateProjectSidebarOptions,
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
): boolean {
  const win = winOverride ?? getWebWindow();
  const doc = docOverride ?? win?.document ?? null;
  if (!doc) return false;

  const cleanProjectId = (options.projectId ?? "").trim();
  const cleanProjectKey = (options.projectKey ?? "").trim();
  const cleanProjectName = (options.projectName ?? "").trim().toLowerCase();
  if (!cleanProjectId && !cleanProjectKey && !cleanProjectName) {
    return false;
  }

  const projRows = doc.querySelectorAll('[data-testid^="sidebar-project-row-"]');
  let matchedRow: MinimalElement | null = null;
  let matchedViewKey = "";

  for (let i = 0; i < projRows.length; i += 1) {
    const prow = projRows[i];
    if (!prow) continue;
    const ptid = prow.getAttribute?.("data-testid") ?? "";
    const viewKey = ptid.replace(/^sidebar-project-row-/, "");
    if (
      (cleanProjectKey &&
        (ptid.endsWith(`:${cleanProjectKey}`) || viewKey === cleanProjectKey)) ||
      (cleanProjectId &&
        (ptid.endsWith(`:${cleanProjectId}`) || viewKey === cleanProjectId))
    ) {
      matchedRow = prow;
      matchedViewKey = viewKey;
      break;
    }
    if (cleanProjectName) {
      const text = (prow.textContent ?? "").trim().toLowerCase();
      if (text === cleanProjectName) {
        matchedRow = prow;
        matchedViewKey = viewKey;
        break;
      }
    }
  }

  if (!matchedRow) {
    return false;
  }

  if (options.expandIfCollapsed !== false) {
    const lists = doc.querySelectorAll('[data-testid^="sidebar-workspace-list-"]');
    let isExpanded = false;
    for (let i = 0; i < lists.length; i += 1) {
      const ltid = lists[i]?.getAttribute?.("data-testid") ?? "";
      const listViewKey = ltid.replace(/^sidebar-workspace-list-/, "");
      if (
        (matchedViewKey && listViewKey === matchedViewKey) ||
        (cleanProjectKey && ltid.endsWith(`:${cleanProjectKey}`)) ||
        (cleanProjectId && ltid.endsWith(`:${cleanProjectId}`))
      ) {
        isExpanded = true;
        break;
      }
    }
    if (!isExpanded) {
      pressSidebarExpander(matchedRow);
    }
  }

  try {
    matchedRow.scrollIntoView?.({ block: "center", behavior: "smooth" });
  } catch {
    try {
      matchedRow.scrollIntoView?.(true);
    } catch {
      // Ignore if scrollIntoView is unsupported in mock DOM
    }
  }

  if (options.highlightFlash !== false) {
    ensureInlineRenameStyleTag(doc, win);
    clearSidebarJumpFlashes(doc);
    matchedRow.setAttribute?.("data-paseo-project-jump-flash", "true");
    const timer = setTimeout(() => {
      activeSidebarFlashTimers.delete(timer);
      matchedRow?.removeAttribute?.("data-paseo-project-jump-flash");
    }, 1100);
    activeSidebarFlashTimers.add(timer);
  }

  return true;
}

export function extractActiveWorkspaceHeaderProjectName(
  doc: MinimalDocument,
  win?: MinimalWindow | null,
): string | null {
  const headerTitle = findVisibleWorkspaceHeaderTitle(doc, win);
  if (!headerTitle) return null;
  const isPluginInjectedHeaderSibling = (el: MinimalElement | null | undefined): boolean => {
    const tid = el?.getAttribute?.("data-testid") ?? "";
    return (
      tid === "workspace-header-title" ||
      tid === "workspace-header-labels" ||
      tid === "paseo-finder-inline-rename-input" ||
      tid.startsWith(WORKSPACE_HEADER_CADENCE_BADGE_PREFIX) ||
      tid.startsWith(LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX)
    );
  };
  const parent = headerTitle.parentElement;
  const children = parent?.children;
  if (children && children.length >= 2) {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (!child || child === headerTitle || isPluginInjectedHeaderSibling(child)) continue;
      const txt = (child.textContent ?? "").trim();
      if (txt) {
        return txt;
      }
    }
  }
  let sibling = headerTitle.nextSibling ?? null;
  while (sibling && isPluginInjectedHeaderSibling(sibling)) {
    sibling = sibling.nextSibling ?? null;
  }
  const siblingText = (sibling?.textContent ?? "").trim();
  if (siblingText) {
    return siblingText;
  }
  const titleText = (headerTitle.textContent ?? "").trim();
  return titleText || null;
}

export function extractCommandCenterSelectionHint(
  target: MinimalElement | null,
  doc: MinimalDocument,
): {
  workspaceId?: string;
  candidateProjectNames: string[];
} | null {
  let rowEl: MinimalElement | null = null;
  let curr: MinimalElement | null = target;
  for (let depth = 0; curr && depth < 12; depth += 1) {
    const tid = curr.getAttribute?.("data-testid") ?? "";
    if (
      tid.startsWith("command-center-workspace-") &&
      tid !== "command-center-workspace-subtitle"
    ) {
      rowEl = curr;
      break;
    }
    if (
      tid.startsWith("command-center-agent-") &&
      tid !== "command-center-agent-subtitle"
    ) {
      rowEl = curr;
      break;
    }
    curr = curr.parentElement ?? null;
  }

  // Only a click that lands inside a ⌘K row is a pick. Never borrow the panel's first row for
  // a click elsewhere: the reveal's own synthetic sidebar clicks arrive while the panel is still
  // mounted, and borrowing turned each of them into another reveal (T-028 freeze).
  if (!rowEl) return null;

  const rowTid = rowEl.getAttribute?.("data-testid") ?? "";
  let workspaceId: string | undefined;
  if (rowTid.startsWith("command-center-workspace-")) {
    const rawKey = rowTid.slice("command-center-workspace-".length);
    const colonIdx = rawKey.lastIndexOf(":");
    workspaceId = colonIdx > 0 ? rawKey.slice(colonIdx + 1) : rawKey;
  }

  const subtitleEl =
    rowEl.querySelector?.('[data-testid="command-center-workspace-subtitle"]') ??
    rowEl.querySelector?.('[data-testid="command-center-agent-subtitle"]') ??
    null;
  const rawSubtitle = (subtitleEl?.textContent ?? "").trim();
  const candidateProjectNames: string[] = [];
  if (rawSubtitle) {
    const parts = rawSubtitle
      .split(/\s*\u00b7\s*/)
      .map((s) => s.replace(/\u00a0/g, " ").trim())
      .filter(Boolean);
    for (const part of parts) {
      if (
        part &&
        part !== "main" &&
        part !== "master" &&
        !/^(?:just now|\d+\s*(?:s|m|h|d|w|mo|y)|yesterday)/i.test(part) &&
        !candidateProjectNames.includes(part)
      ) {
        candidateProjectNames.push(part);
      }
    }
  }

  return {
    workspaceId,
    candidateProjectNames,
  };
}

export interface RevealWorkspaceSidebarOptions {
  workspaceId?: string | null;
  projectId?: string | null;
  projectKey?: string | null;
  projectName?: string | null;
  candidateProjectNames?: string[];
  highlightFlash?: boolean;
}

export function findSidebarWorkspaceRow(
  doc: MinimalDocument,
  workspaceId?: string | null,
  preferredServerId?: string | null,
): MinimalElement | null {
  const target = (workspaceId ?? "").trim();
  if (target) {
    const cleanTarget = normalizeWorkspaceIdClean(target);
    const desiredServer =
      normalizeServerId(preferredServerId) ?? extractServerIdFromWorkspaceRef(target);
    const rows = doc.querySelectorAll?.('[data-testid^="sidebar-workspace-row-"]') ?? [];
    if (desiredServer && cleanTarget) {
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        if (!row) continue;
        const tid = row.getAttribute?.("data-testid") ?? "";
        const parsed = parseSidebarWorkspaceRowTestId(tid);
        if (
          parsed &&
          normalizeServerId(parsed.serverId) === desiredServer &&
          normalizeWorkspaceIdClean(parsed.workspaceId).toLowerCase() === cleanTarget.toLowerCase()
        ) {
          return row;
        }
      }
      const exactScoped =
        doc.querySelector?.(`[data-testid="sidebar-workspace-row-${desiredServer}:${cleanTarget}"]`) ??
        null;
      if (exactScoped) {
        return exactScoped;
      }
    }
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;
      const tid = row.getAttribute?.("data-testid") ?? "";
      if (matchesWorkspaceRowTestId(tid, target)) {
        return row;
      }
    }
    const directCandidates = [
      doc.querySelector?.(`[data-testid="sidebar-workspace-row-${target}"]`) ?? null,
      cleanTarget
        ? (doc.querySelector?.(`[data-testid="sidebar-workspace-row-local:${cleanTarget}"]`) ?? null)
        : null,
    ];
    for (const candidate of directCandidates) {
      if (!candidate) continue;
      const tid = candidate.getAttribute?.("data-testid") ?? "";
      if (matchesWorkspaceRowTestId(tid, target)) {
        return candidate;
      }
    }
    // CRITICAL INVARIANT: When an explicit workspaceId is requested and its row is not mounted
    // (e.g. collapsed project folder or hidden behind "Show more"), MUST return null — NEVER
    // fall back to `[aria-selected="true"]` of a different workspace!
    return null;
  }

  // Fallback ONLY when no explicit workspaceId was requested
  const activeWs = resolveCurrentActiveWorkspaceId(doc);
  if (activeWs) {
    const rows = doc.querySelectorAll?.('[data-testid^="sidebar-workspace-row-"]') ?? [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;
      const tid = row.getAttribute?.("data-testid") ?? "";
      if (matchesWorkspaceRowTestId(tid, activeWs)) {
        return row;
      }
    }
  }

  return (
    doc.querySelector?.(
      '[data-testid^="sidebar-workspace-row-"][aria-selected="true"]',
    ) ?? null
  );
}

function flashAndScrollWorkspaceRow(
  row: MinimalElement,
  doc: MinimalDocument,
  win: MinimalWindow | null,
  highlightFlash = true,
  scroll = true,
): void {
  if (scroll) {
    try {
      row.scrollIntoView?.({ block: "center", behavior: "smooth" });
    } catch {
      try {
        row.scrollIntoView?.(true);
      } catch {
        // Ignore if scrollIntoView is unsupported in mock DOM
      }
    }
  }

  if (!highlightFlash) return;

  ensureInlineRenameStyleTag(doc, win);
  clearSidebarJumpFlashes(doc);
  row.setAttribute?.("data-paseo-workspace-jump-flash", "true");

  const groupEl = row.closest?.('[role="group"]') ?? row.parentElement?.parentElement ?? null;
  const parentProjRow =
    groupEl?.querySelector?.('[data-testid^="sidebar-project-row-"]') ?? null;
  if (parentProjRow) {
    parentProjRow.setAttribute?.("data-paseo-project-jump-flash", "true");
  }

  const timer = setTimeout(() => {
    activeSidebarFlashTimers.delete(timer);
    row.removeAttribute?.("data-paseo-workspace-jump-flash");
    parentProjRow?.removeAttribute?.("data-paseo-project-jump-flash");
  }, 1100);
  activeSidebarFlashTimers.add(timer);
}

export function revealWorkspaceInSidebar(
  options: RevealWorkspaceSidebarOptions,
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
): boolean {
  const win = winOverride ?? getWebWindow();
  const doc = docOverride ?? win?.document ?? null;
  if (!doc) return false;
  if (sidebarRevealDepth > 0) return false;

  const cleanWorkspaceId = (
    options.workspaceId ??
    resolveCurrentActiveWorkspaceId(doc, win) ??
    ""
  ).trim();
  const highlightFlash = options.highlightFlash !== false;

  const tryExpandParentProjectAndShowMore = (): boolean => {
    const candidateNames: string[] = [];
    const pushName = (n?: string | null) => {
      const trimmed = (n ?? "").trim();
      if (trimmed && !candidateNames.includes(trimmed)) {
        candidateNames.push(trimmed);
      }
    };
    pushName(options.projectName);
    for (const extra of options.candidateProjectNames ?? []) {
      pushName(extra);
    }
    pushName(extractActiveWorkspaceHeaderProjectName(doc));

    let projectLocated = false;
    if (options.projectId || options.projectKey || options.projectName) {
      projectLocated = locateProjectInSidebar(
        {
          projectId: options.projectId,
          projectKey: options.projectKey,
          projectName: options.projectName,
          expandIfCollapsed: true,
          highlightFlash,
        },
        doc,
        win,
      );
    }
    if (!projectLocated) {
      for (const candidateName of candidateNames) {
        if (
          locateProjectInSidebar(
            {
              projectName: candidateName,
              expandIfCollapsed: true,
              highlightFlash,
            },
            doc,
            win,
          )
        ) {
          projectLocated = true;
          break;
        }
      }
    }

    // If the workspace row is still hidden because the project has >5 workspaces behind "Show more", click it
    if (cleanWorkspaceId && !findSidebarWorkspaceRow(doc, cleanWorkspaceId)) {
      const showMoreBtns = doc.querySelectorAll(
        '[data-testid^="sidebar-project-show-more-"]',
      );
      for (let i = 0; i < showMoreBtns.length; i += 1) {
        const btn = showMoreBtns[i];
        if (!btn) continue;
        if (btn.getAttribute?.("aria-expanded") === "true") continue;
        const btid = btn.getAttribute?.("data-testid") ?? "";
        const viewKey = btid.replace(/^sidebar-project-show-more-/, "");
        const cleanKey = (options.projectKey ?? "").trim();
        const cleanId = (options.projectId ?? "").trim();
        const groupEl = btn.closest?.('[role="group"]');
        const projRowForKey = viewKey
          ? doc.querySelector(`[data-testid="sidebar-project-row-${viewKey}"]`)
          : null;
        const projRowText = (projRowForKey?.textContent ?? "").trim().toLowerCase();
        const groupLabel =
          (groupEl?.getAttribute?.("aria-label") ?? "").trim().toLowerCase() ||
          projRowText;
        const matchesProject =
          (cleanKey && (btid.endsWith(`:${cleanKey}`) || viewKey === cleanKey)) ||
          (cleanId && (btid.endsWith(`:${cleanId}`) || viewKey === cleanId)) ||
          (groupLabel &&
            candidateNames.some((n) => n.toLowerCase() === groupLabel));
        if (matchesProject || (!options.projectId && !options.projectKey && candidateNames.length === 0)) {
          pressSidebarExpander(btn);
        }
      }
    }

    return projectLocated;
  };

  const expandWhileHoldingRevealGuard = (): boolean => {
    sidebarRevealDepth += 1;
    try {
      return tryExpandParentProjectAndShowMore();
    } finally {
      sidebarRevealDepth -= 1;
    }
  };

  // Fast path: if the workspace row is already rendered in the left sidebar, scroll and flash immediately
  const existingRow = findSidebarWorkspaceRow(doc, cleanWorkspaceId);
  if (existingRow) {
    flashAndScrollWorkspaceRow(existingRow, doc, win, highlightFlash);
    return true;
  }

  // Otherwise, uncollapse the parent project (and "Show more" if truncated)
  const projectExpanded = expandWhileHoldingRevealGuard();

  // Check synchronously in case `.click()` mounted the workspace list immediately
  const rowAfterSyncExpand = findSidebarWorkspaceRow(doc, cleanWorkspaceId);
  if (rowAfterSyncExpand) {
    flashAndScrollWorkspaceRow(rowAfterSyncExpand, doc, win, highlightFlash);
    return true;
  }

  // Schedule staged retries for asynchronous React sidebar expansion / route header hydration
  let revealed = false;
  for (const delayMs of [45, 120, 240, 420, 700]) {
    setTimeout(() => {
      if (revealed) return;
      const targetWsId =
        cleanWorkspaceId || (resolveCurrentActiveWorkspaceId(doc, win) ?? "").trim();
      const row = findSidebarWorkspaceRow(doc, targetWsId);
      if (row) {
        revealed = true;
        flashAndScrollWorkspaceRow(row, doc, win, highlightFlash);
        return;
      }
      expandWhileHoldingRevealGuard();
      const rowAfterRetry = findSidebarWorkspaceRow(doc, targetWsId);
      if (rowAfterRetry) {
        revealed = true;
        flashAndScrollWorkspaceRow(rowAfterRetry, doc, win, highlightFlash);
      }
    }, delayMs);
  }

  return projectExpanded;
}

export function computeDoneToggledTitle(
  currentTitle: string,
  prefix = "d ",
): {
  newTitle: string;
  action: "marked" | "unmarked";
} {
  const trimmed = (currentTitle ?? "").trim();
  const pinSplit = splitPinPrefix(trimmed);
  const pinHead = pinSplit.hasPin ? pinSplit.pinPrefix : "";
  const body = pinSplit.hasPin ? pinSplit.rest.trim() : trimmed;

  if (/^d\s+/i.test(body)) {
    const rest = body.replace(/^d\s+/i, "");
    return {
      newTitle: pinHead ? `${pinHead}${rest}`.trim() : rest,
      action: "unmarked",
    };
  }
  if (/^d[-_:]\s*/i.test(body)) {
    const rest = body.replace(/^d[-_:]\s*/i, "");
    return {
      newTitle: pinHead ? `${pinHead}${rest}`.trim() : rest,
      action: "unmarked",
    };
  }
  if (body.toLowerCase() === "d") {
    return {
      newTitle: pinHead ? pinHead.trim() : "",
      action: "unmarked",
    };
  }
  return {
    newTitle: `${pinHead}${prefix}${body}`.trim(),
    action: "marked",
  };
}

export function isMarkDoneKeyboardEvent(ke: MinimalKeyboardEvent): boolean {
  if (ke.metaKey || ke.ctrlKey) return false;
  if (!ke.altKey) return false;
  const key = (ke.key ?? "").toLowerCase();
  const code = ke.code ?? "";
  // On macOS Chromium, Option+D produces '∂' (and Option+Shift+D produces 'Î')
  return code === "KeyD" || key === "d" || ke.key === "∂" || ke.key === "Î";
}

export function resolveInlineRenameShortcutSpec(
  prefs: Pick<
    InlineRenamePreferences,
    "inlineRenameShortcutPreset" | "inlineRenameCustomShortcut"
  >,
): string {
  const preset = prefs.inlineRenameShortcutPreset ?? "alt_r";
  if (preset === "f2_only") return "";
  if (preset === "custom") {
    const raw = (prefs.inlineRenameCustomShortcut ?? "").trim();
    if (!raw || raw.toLowerCase() === "none" || raw.toLowerCase() === "off") {
      return "";
    }
    return raw;
  }
  return RENAME_PRESET_TO_SPEC[preset] ?? RENAME_PRESET_TO_SPEC.alt_r;
}

export function resolveInlineRenameShortcutChord(
  prefs: Pick<
    InlineRenamePreferences,
    "inlineRenameShortcutPreset" | "inlineRenameCustomShortcut"
  >,
): ParsedShortcutChord | null {
  const spec = resolveInlineRenameShortcutSpec(prefs);
  if (!spec) return null;
  return parseProjectPickerShortcutChord(spec);
}

export function formatInlineRenameShortcutBadge(
  prefs: Pick<
    InlineRenamePreferences,
    "inlineRenameShortcutPreset" | "inlineRenameCustomShortcut" | "inlineRenameKeepF2"
  >,
  win?: MinimalWindow | null,
): string {
  const mac = isMacPlatform(win);
  const chord = resolveInlineRenameShortcutChord(prefs);
  if (chord) {
    return formatProjectPickerShortcutDisplay(chord, mac);
  }
  return prefs.inlineRenameKeepF2 !== false ? "F2" : "";
}

function isForeignShortcutOwnerForRename(target: MinimalElement | null | undefined): boolean {
  if (!target) return false;
  if (typeof target.tagName === "string" && target.tagName.toUpperCase() === "INPUT") {
    return true;
  }
  if (typeof target.closest !== "function") return false;
  return Boolean(
    target.closest(
      'input, .cm-editor, .cm-content, .cm-line, .monaco-editor, .xterm, [data-testid="paseo-finder-inline-rename-input"]',
    ),
  );
}

export function isInlineRenameKeyboardEvent(
  ke: MinimalKeyboardEvent,
  prefs: Pick<
    InlineRenamePreferences,
    | "enableQuickRenameAndLabelShortcuts"
    | "inlineRenameShortcutPreset"
    | "inlineRenameCustomShortcut"
    | "inlineRenameKeepF2"
  >,
  win?: MinimalWindow | null,
): boolean {
  if (!prefs.enableQuickRenameAndLabelShortcuts) return false;
  if (ke.isComposing || ke.keyCode === 229) return false;
  if (isForeignShortcutOwnerForRename(ke.target ?? null)) return false;

  const isF2 =
    (ke.key === "F2" || ke.code === "F2" || ke.keyCode === 113) &&
    !ke.metaKey &&
    !ke.ctrlKey &&
    !ke.altKey &&
    !ke.shiftKey;
  if (isF2 && prefs.inlineRenameKeepF2 !== false && !isEditableInput(ke.target ?? null)) {
    return true;
  }

  const chord = resolveInlineRenameShortcutChord(prefs);
  if (!chord) return false;
  return matchesParsedShortcutChord(ke, chord, isMacPlatform(win));
}

export function isPreviousThreadKeyboardEvent(ke?: MinimalKeyboardEvent | null): boolean {
  if (!ke) return false;
  if (ke.isComposing || ke.keyCode === 229) return false;
  const hasMod = Boolean(ke.metaKey || ke.ctrlKey);
  if (!hasMod || ke.altKey || ke.shiftKey) return false;
  const key = ke.key ?? "";
  const code = ke.code ?? "";
  const keyCode = ke.keyCode ?? 0;
  const which = ke.which ?? 0;
  return (
    key === ";" ||
    key === "；" || // CJK fullwidth semicolon
    code === "Semicolon" ||
    keyCode === 186 ||
    keyCode === 59 ||
    which === 186 ||
    which === 59
  );
}

export function isNextThreadKeyboardEvent(ke?: MinimalKeyboardEvent | null): boolean {
  if (!ke) return false;
  if (ke.isComposing || ke.keyCode === 229) return false;
  const hasMod = Boolean(ke.metaKey || ke.ctrlKey);
  if (!hasMod || ke.altKey) return false;
  const key = ke.key ?? "";
  const code = ke.code ?? "";
  const keyCode = ke.keyCode ?? 0;
  const which = ke.which ?? 0;

  // Single quote variants across international layouts & macOS Smart Punctuation:
  // - "'" (U+0027 straight apostrophe)
  // - "’" (U+2019 right single quotation mark / typographic curly apostrophe - macOS default)
  // - "‘" (U+2018 left single quotation mark)
  // - "ʻ" (U+02BB modifier letter turned comma)
  // - "ʼ" (U+02BC modifier letter apostrophe)
  // - "′" (U+2032 prime)
  // - "´" (U+00B4 acute accent)
  // - "Dead" with Quote code / keyCode / which 222 (international layout dead key)
  const isQuoteKey =
    key === "'" ||
    key === "’" ||
    key === "‘" ||
    key === "ʻ" ||
    key === "ʼ" ||
    key === "′" ||
    key === "´" ||
    (key === "Dead" && (code === "Quote" || keyCode === 222 || which === 222)) ||
    code === "Quote" ||
    keyCode === 222 ||
    which === 222;

  // Double quote variants (with or without shift)
  const isDoubleQuoteKey =
    key === '"' ||
    key === "”" ||
    key === "“";

  if (isQuoteKey && !ke.shiftKey) return true;
  if (isDoubleQuoteKey) return true;
  return false;
}

export function isPinWorkspaceKeyboardEvent(ke?: MinimalKeyboardEvent | null): boolean {
  if (!ke) return false;
  if (ke.isComposing || ke.keyCode === 229) return false;
  const hasMod = Boolean(ke.metaKey || ke.ctrlKey);
  if (!hasMod || !ke.altKey || ke.shiftKey) return false;
  const key = (ke.key ?? "").toLowerCase();
  const code = ke.code;
  const keyCode = ke.keyCode;
  // On macOS Chromium, Option+P produces 'π' / 'Π'
  return code === "KeyP" || key === "p" || key === "π" || ke.key === "π" || ke.key === "Π" || keyCode === 80;
}

let lastNavigatedWorkspaceKey: string | null = null;

export function resetThreadNavigationStateForTests(): void {
  lastNavigatedWorkspaceKey = null;
}

export function matchesWorkspaceRowTestId(tid: string, wsId?: string | null): boolean {
  if (!tid || !wsId) return false;
  const cleanTarget = wsId
    .replace(/^sidebar-workspace-row-/, "")
    .replace(/^[^:]+:/, "")
    .trim()
    .toLowerCase();
  const rawTarget = wsId.replace(/^sidebar-workspace-row-/, "").trim().toLowerCase();
  const rowWsKey = tid.replace(/^sidebar-workspace-row-/, "").trim().toLowerCase();
  const cleanRowWs = rowWsKey.replace(/^[^:]+:/, "").trim();

  if (rowWsKey === rawTarget) return true;
  if (cleanTarget && (rowWsKey === cleanTarget || cleanRowWs === cleanTarget)) return true;
  if (cleanTarget && (rowWsKey.endsWith(`:${cleanTarget}`) || tid.endsWith(`:${cleanTarget}`))) {
    return true;
  }
  return false;
}

export function simulateReactNativePress(
  element: MinimalElement | null | undefined,
  win?: MinimalWindow | null,
): void {
  if (!element) return;
  const w = win ?? (typeof window !== "undefined" ? window : null);
  try {
    if (typeof element.click === "function") {
      element.click();
    }
  } catch {
    // Ignore click error
  }
  if (!w || !element.dispatchEvent) return;
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    try {
      const PointerCtor = (w as unknown as { PointerEvent?: typeof PointerEvent }).PointerEvent;
      const MouseCtor =
        (w as unknown as { MouseEvent?: typeof MouseEvent }).MouseEvent ??
        (globalThis as unknown as { MouseEvent?: typeof MouseEvent }).MouseEvent;
      const Ctor = type.startsWith("pointer") && PointerCtor ? PointerCtor : MouseCtor;
      if (Ctor) {
        element.dispatchEvent(
          new Ctor(type, {
            bubbles: true,
            cancelable: true,
            view: w as unknown as Window,
          }),
        );
      }
    } catch {
      // Ignore event dispatch errors
    }
  }
}

export function healWorkspaceBubblesAfterShift(
  workspaceId: string,
  doc?: MinimalDocument | null,
  win?: MinimalWindow | null,
): void {
  const cleanWs = (workspaceId ?? "").replace(/^[^:]+:/, "").trim();
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  const w = win ?? (typeof window !== "undefined" ? window : null);
  if (!d) return;

  const tryActivateTab = (): boolean => {
    try {
      const rawTabs = d.querySelectorAll?.(
        '[data-testid^="workspace-tab-agent_"], [data-testid^="workspace-tab-"]',
      );
      const allTabs: MinimalElement[] = rawTabs
        ? (Array.from(rawTabs as unknown as ArrayLike<MinimalElement>) as MinimalElement[])
        : [];
      const tabs = allTabs.filter((t) => {
        const tid = t.getAttribute?.("data-testid") ?? "";
        return (
          tid !== "workspace-tab-new" &&
          tid !== "workspace-tab-close-current" &&
          tid !== "workspace-tab-prev" &&
          tid !== "workspace-tab-next" &&
          !tid.includes("jump-index")
        );
      });

      const currentPath = w?.location?.pathname ?? "";
      const isRouteAtTarget =
        !currentPath ||
        currentPath.includes(`/workspace/${cleanWs}`) ||
        currentPath.includes(`/workspace/${encodeURIComponent(cleanWs)}`);

      if (tabs.length > 0) {
        const activeTab = tabs.find(
          (t) =>
            t.getAttribute?.("aria-selected") === "true" ||
            t.getAttribute?.("data-state") === "active",
        );
        // If route has settled on target workspace and an active tab is selected with bubbles/input rendered
        if (isRouteAtTarget && activeTab) {
          const hasBubbles = Boolean(
            d.querySelector?.(
              '[data-testid*="message-bubble"], [data-testid*="turn-bubble"], [data-testid*="message-item"], [data-testid="message-input-root"], [data-composer-input]',
            ),
          );
          if (hasBubbles) return true;
        }

        const tabToPress = activeTab ?? tabs[0];
        if (tabToPress) {
          simulateReactNativePress(tabToPress, w as unknown as MinimalWindow);
          if (isRouteAtTarget) return true;
        }
      }

      // If tabs not yet mounted in DOM or workspace has no open tab, activate via Metro modules
      if (w) {
        type SessionStoreType = {
          getState?: () => { sessions?: Record<string, unknown> };
        };
        type NavToAgentType = (arg: {
          serverId: string;
          agentId: string;
          workspaceId?: string;
        }) => unknown;
        type LayoutStoreType = {
          getState?: () => {
            openTab?: (opts: unknown) => unknown;
            revealTab?: (workspaceKey: string, tabId: unknown) => unknown;
          };
        };

        let sessionStore: SessionStoreType | null = null;
        let navToAgent: NavToAgentType | null = null;
        let layoutStore: LayoutStoreType | null = null;

        // 1. Production Metro registry lookup
        const metroMap = getMetroModuleMap(w as unknown as MetroWindow);
        const mapRecords = metroMap ? Array.from(metroMap.values()) : [];

        // 2. Unit test mock fallback (support win.__r.getModules or win.__metroModules)
        const anyW = w as unknown as {
          __r?: {
            getModules?: () => Record<
              string,
              {
                isInitialized?: boolean;
                publicModule?: { exports?: Record<string, unknown> };
              }
            >;
          };
          __metroModules?: Record<
            string,
            {
              isInitialized?: boolean;
              publicModule?: { exports?: Record<string, unknown> };
            }
          >;
        };
        const mockMods = anyW.__r?.getModules?.() ?? anyW.__metroModules;
        const mockRecords = mockMods ? Object.values(mockMods) : [];

        const allRecords = mapRecords.length > 0 ? mapRecords : mockRecords;

        for (const m of allRecords) {
          if (!m?.isInitialized) continue;
          const exp = m.publicModule?.exports;
          if (
            !sessionStore &&
            typeof (exp?.useSessionStore as { getState?: unknown })?.getState === "function"
          ) {
            sessionStore = exp!.useSessionStore as unknown as SessionStoreType;
          }
          if (!navToAgent && typeof exp?.navigateToAgent === "function") {
            navToAgent = exp!.navigateToAgent as unknown as NavToAgentType;
          }
          if (
            !layoutStore &&
            typeof (exp?.useWorkspaceLayoutStore as { getState?: unknown })?.getState ===
              "function"
          ) {
            layoutStore = exp!.useWorkspaceLayoutStore as unknown as LayoutStoreType;
          }
        }

        // 3. Fallback to requireMetroExport if not yet initialized
        if (!navToAgent) {
          const hit = requireMetroExport("navigateToAgent", w as unknown as MetroWindow);
          if (typeof hit?.exports?.navigateToAgent === "function") {
            navToAgent = hit.exports.navigateToAgent as NavToAgentType;
          }
        }
        if (!sessionStore) {
          const hit = requireMetroExport("useSessionStore", w as unknown as MetroWindow);
          const store = hit?.exports?.useSessionStore;
          if (typeof (store as { getState?: unknown })?.getState === "function") {
            sessionStore = store as SessionStoreType;
          }
        }
        if (!layoutStore) {
          const hit = requireMetroExport("useWorkspaceLayoutStore", w as unknown as MetroWindow);
          const store = hit?.exports?.useWorkspaceLayoutStore;
          if (typeof (store as { getState?: unknown })?.getState === "function") {
            layoutStore = store as LayoutStoreType;
          }
        }

        if (sessionStore && typeof sessionStore.getState === "function") {
          const sessions = sessionStore.getState()?.sessions ?? {};
          const matchingAgents: Array<{ serverId: string; agentId: string; lastActivityAt: number }> = [];

          for (const [serverId, session] of Object.entries(sessions)) {
            const rawAgents = (session as Record<string, unknown> | undefined)?.agents;
            const agents = rawAgents
              ? rawAgents instanceof Map
                ? Array.from(rawAgents.values())
                : Object.values(rawAgents)
              : [];
            for (const a of agents as Array<Record<string, unknown>>) {
              if (!a) continue;
              const aWid = String(a.workspaceId ?? "").replace(/^[^:]+:/, "").trim();
              if (cleanWs && (aWid === cleanWs || aWid.endsWith(`:${cleanWs}`))) {
                const agentId = String(a.id ?? "").trim();
                if (agentId) {
                  const activity = Number(
                    a.lastActivityAt instanceof Date
                      ? a.lastActivityAt.getTime()
                      : typeof a.lastActivityAt === "number"
                        ? a.lastActivityAt
                        : typeof a.lastActivityAt === "string"
                          ? Date.parse(a.lastActivityAt) || 0
                          : 0,
                  );
                  matchingAgents.push({ serverId, agentId, lastActivityAt: activity });
                }
              }
            }
          }

          if (matchingAgents.length > 0) {
            matchingAgents.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
            const best = matchingAgents[0];
            if (typeof navToAgent === "function") {
              try {
                navToAgent({ serverId: best.serverId, agentId: best.agentId, workspaceId: cleanWs });
                return true;
              } catch {
                // ignore
              }
            }
            if (layoutStore && typeof layoutStore.getState === "function") {
              try {
                layoutStore.getState()?.openTab?.({
                  workspaceKey: `${best.serverId}:${cleanWs}`,
                  target: { kind: "agent", agentId: best.agentId },
                  intent: "reveal",
                });
                return true;
              } catch {
                // ignore
              }
            }
          }
        }
      }
    } catch {
      // Ignore in mock/non-DOM environments
    }
    return false;
  };

  tryActivateTab();
  const delays = [40, 100, 200, 400];
  for (const delay of delays) {
    setTimeout(() => {
      tryActivateTab();
    }, delay);
  }
}

export function isBlockedFromThreadNavigation(
  target?: MinimalElement | null,
  activeEl?: MinimalElement | null,
  doc?: MinimalDocument | null,
): boolean {
  if (doc?.querySelector?.('[data-testid="paseo-finder-inline-rename-input"]')) return true;
  if (
    doc?.querySelector?.(
      '[data-testid="command-center-panel"], [data-testid="command-center-input"]',
    )
  ) {
    return true;
  }
  // True modal dialog open (settings dialog, confirmation modal, rename modal)
  if (
    doc?.querySelector?.(
      '[role="dialog"][aria-modal="true"], [data-testid*="rename-modal"]:not([aria-hidden="true"])',
    )
  ) {
    return true;
  }

  for (const el of [target, activeEl]) {
    if (!el) continue;
    // Inside modal dialog container
    if (el.closest?.('[role="dialog"][aria-modal="true"], dialog, [data-testid*="modal"]')) {
      return true;
    }
    // Message composer textarea is explicitly allowed for quick thread switching
    if (
      el.closest?.('[data-testid="message-input-root"], [data-composer-input]') &&
      !el.closest?.("input")
    ) {
      continue;
    }
    // Inside active code editor (CodeMirror, Monaco) or rich text editable container
    if (
      el.closest?.(
        '.cm-editor, .cm-content, .cm-line, .monaco-editor, [contenteditable="true"], [contenteditable="plaintext-only"]',
      )
    ) {
      return true;
    }
    // Inside single-line text input (search field, settings input, rename field)
    const inputEl = el.closest?.("input");
    if (inputEl) {
      const type = (inputEl.getAttribute?.("type") ?? "text").toLowerCase();
      if (
        type !== "button" &&
        type !== "submit" &&
        type !== "checkbox" &&
        type !== "radio" &&
        type !== "reset"
      ) {
        return true;
      }
    }
  }
  return false;
}

export function navigateSidebarThreadRelative(options?: {
  delta?: -1 | 1;
  doc?: MinimalDocument | null;
  win?: MinimalWindow | null;
  callbacks?: Partial<DesktopRevealHelperCallbacks>;
}): {
  ok: boolean;
  source: "native-shortcut" | "dom-click" | "not-handled";
  targetTitle?: string;
  targetWorkspaceId?: string;
} {
  const delta = options?.delta ?? 1;
  const win = options?.win ?? getWebWindow();
  const doc = options?.doc ?? win?.document;
  const callbacks = options?.callbacks;
  if (!doc) {
    return { ok: false, source: "not-handled" };
  }
  const isMac = isMacPlatform(win ?? null);

  // 1. Dispatch native KeyboardEvent for Cmd+[ (delta -1) or Cmd+] (delta +1)
  const targetKey = delta < 0 ? "[" : "]";
  const targetCode = delta < 0 ? "BracketLeft" : "BracketRight";
  const targetKeyCode = delta < 0 ? 219 : 221;

  let nativeHandled = false;
  try {
    if (win?.dispatchEvent) {
      const Ctor =
        win.KeyboardEvent ??
        (globalThis as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent;
      if (Ctor) {
        const synthEvent = new Ctor("keydown", {
          key: targetKey,
          code: targetCode,
          keyCode: targetKeyCode,
          which: targetKeyCode,
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = win.dispatchEvent(synthEvent);
        if (
          dispatched === false ||
          (synthEvent as unknown as { defaultPrevented?: boolean }).defaultPrevented
        ) {
          nativeHandled = true;
        }
      }
    }
  } catch {
    // Ignore and fallback to DOM
  }

  // 2. DOM-level fallback when the native shortcut did not handle the event:
  if (!nativeHandled) {
    const rawRows = doc.querySelectorAll?.('[data-testid^="sidebar-workspace-row-"]');
    const rows = rawRows ? Array.from(rawRows) : [];
    if (rows.length > 0) {
      const resolvedActiveId = resolveCurrentActiveWorkspaceId(
        doc,
        win,
        callbacks?.getFallbackWorkspaceId?.(),
      );
      const activeWsId =
        resolvedActiveId ??
        (lastNavigatedWorkspaceKey &&
        rows.some((r) =>
          matchesWorkspaceRowTestId(
            r.getAttribute?.("data-testid") ?? "",
            lastNavigatedWorkspaceKey,
          ),
        )
          ? lastNavigatedWorkspaceKey
          : undefined);

      let activeIdx = -1;
      // Priority 1: Match activeWsId (exact or suffix match)
      if (activeWsId) {
        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i];
          if (!r) continue;
          const tid = r.getAttribute?.("data-testid") ?? "";
          if (matchesWorkspaceRowTestId(tid, activeWsId)) {
            activeIdx = i;
            break;
          }
        }
      }
      // Priority 2: Fall back to aria-selected or data-selected row
      if (activeIdx < 0) {
        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i];
          if (!r) continue;
          const isSelected =
            r.getAttribute?.("aria-selected") === "true" ||
            r.getAttribute?.("data-selected") === "true";
          if (isSelected) {
            activeIdx = i;
            break;
          }
        }
      }

      const nextIdx =
        activeIdx >= 0
          ? (activeIdx + delta + rows.length) % rows.length
          : delta > 0
            ? 0
            : rows.length - 1;

      const targetRow = rows[nextIdx];
      if (targetRow) {
        const targetTid = targetRow.getAttribute?.("data-testid") ?? "";
        const parsedWs = parseSidebarWorkspaceRowTestId(targetTid);
        const targetWsKey =
          parsedWs?.workspaceKey ?? targetTid.replace(/^sidebar-workspace-row-/, "");
        const cleanTargetWsId = parsedWs?.workspaceId ?? targetWsKey.replace(/^[^:]+:/, "");
        const titleEl = findSidebarRowTitleElement(targetRow, parsedWs?.workspaceKey ?? "");
        const targetTitle =
          titleEl?.textContent?.trim() || parsedWs?.workspaceKey || undefined;

        lastNavigatedWorkspaceKey = targetWsKey;

        // Always press the target row Pressable to activate React Native Web state
        const anchor = targetRow.querySelector?.("a") ?? targetRow;
        simulateReactNativePress(anchor, win);

        // Also ensure route is updated if anchor click alone didn't update it
        if (cleanTargetWsId && win?.location && win?.history?.pushState) {
          const currentPath = win.location.pathname ?? "";
          if (
            !currentPath.endsWith(`/workspace/${cleanTargetWsId}`) &&
            !currentPath.endsWith(`/workspace/${encodeURIComponent(cleanTargetWsId)}`)
          ) {
            const serverId = parsedWs?.serverId ?? "local";
            const targetRoute = `/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(cleanTargetWsId)}`;
            try {
              win.history.pushState({}, "", targetRoute);
              if (win.PopStateEvent) {
                win.dispatchEvent?.(new win.PopStateEvent("popstate"));
              }
            } catch {
              // Ignore
            }
          }
        }

        flashAndScrollWorkspaceRow(targetRow, doc, win ?? null, true);
        healWorkspaceBubblesAfterShift(cleanTargetWsId, doc, win ?? null);

        return {
          ok: true,
          source: "dom-click",
          targetTitle,
          targetWorkspaceId: targetWsKey,
        };
      }
    }
  }

  return {
    ok: nativeHandled,
    source: nativeHandled ? "native-shortcut" : "not-handled",
  };
}

export function shouldTriggerPinWorkspaceShortcut(options: {
  event?: MinimalKeyboardEvent | null;
  eventTarget?: unknown;
  doc: MinimalDocument;
  win?: MinimalWindow | null;
  hoveredElement?: MinimalElement | null;
  isMouseInsideSidebar?: boolean;
  lastSidebarDirectClickWsId?: string | null;
  lastSidebarDirectClickAtMs?: number;
  enablePinWorkspaceShortcut?: boolean;
  prefs?: { enablePinWorkspaceShortcut?: boolean };
}): boolean {
  const enabled =
    options.prefs?.enablePinWorkspaceShortcut ??
    options.enablePinWorkspaceShortcut;
  if (enabled === false) return false;
  if (options.event && !isPinWorkspaceKeyboardEvent(options.event)) return false;

  // 1. Hard-blocking interactive overlays
  // Active inline rename input
  if (options.doc.querySelector?.('[data-testid="paseo-finder-inline-rename-input"]')) {
    return false;
  }
  // Active search / Command Center palette (⌘K / ⌘F)
  if (
    options.doc.querySelector?.(
      '[data-testid="command-center-panel"], [data-testid="command-center-input"]',
    )
  ) {
    return false;
  }
  // True modal dialogs (excluding passive popovers / tooltips)
  if (
    options.doc.querySelector?.(
      '[role="dialog"][aria-modal="true"], [data-testid*="rename-modal"]:not([aria-hidden="true"])',
    )
  ) {
    return false;
  }

  // 2. Cursor is on the sidebar or user recently clicked/interacted with the sidebar
  if (options.isMouseInsideSidebar) return true;
  if (options.hoveredElement && isInsideSidebarOrWorkspaceRow(options.hoveredElement, options.doc)) {
    return true;
  }
  if (hasOpenWorkspaceContextMenu(options.doc)) {
    return true;
  }
  if (options.lastSidebarDirectClickWsId) {
    const elapsed = Date.now() - (options.lastSidebarDirectClickAtMs ?? 0);
    if (elapsed < 30000) {
      return true;
    }
  }

  // 3. Inspect target and activeElement
  const target = (options.event?.target ?? options.eventTarget ?? null) as MinimalElement | null;
  const activeEl = (options.doc.activeElement ?? null) as MinimalElement | null;

  for (const el of [target, activeEl]) {
    if (!el) continue;
    // Inside sidebar or workspace row
    if (isInsideSidebarOrWorkspaceRow(el, options.doc)) {
      return true;
    }
    // Message composer textarea / input root: ALWAYS allowed (never blocks ⌘⌥P)
    if (
      el.closest?.('[data-testid="message-input-root"], [data-composer-input]') &&
      !el.closest?.("input")
    ) {
      continue;
    }
    const tag = (el.tagName ?? "").toUpperCase();
    if (tag === "TEXTAREA") {
      continue;
    }
    // Single-line text input (search input, settings input) outside sidebar: block
    const inputEl = el.closest?.("input");
    if (inputEl) {
      const type = (inputEl.getAttribute?.("type") ?? "text").toLowerCase();
      if (
        type !== "button" &&
        type !== "submit" &&
        type !== "checkbox" &&
        type !== "radio" &&
        type !== "reset"
      ) {
        return false;
      }
    }
    // Inside active code editor (CodeMirror, Monaco)
    if (
      el.closest?.(
        '.cm-editor, .cm-content, .cm-line, .monaco-editor, [contenteditable="true"], [contenteditable="plaintext-only"]',
      )
    ) {
      return false;
    }
  }

  return true;
}

interface ExplicitPinSyncRecord {
  workspaceKey: string;
  pinned: boolean;
  atMs: number;
}

let activeExplicitPinSync: ExplicitPinSyncRecord | null = null;

function recordExplicitPinSync(workspaceId: string, pinned: boolean): void {
  const clean = normalizeWorkspaceIdClean(workspaceId).toLowerCase();
  if (!clean) return;
  activeExplicitPinSync = {
    workspaceKey: clean,
    pinned,
    atMs: Date.now(),
  };
}

function clearExplicitPinSyncIfMatch(workspaceId: string, expectedPinned?: boolean): void {
  if (!activeExplicitPinSync) return;
  const clean = normalizeWorkspaceIdClean(workspaceId).toLowerCase();
  if (!clean || activeExplicitPinSync.workspaceKey !== clean) return;
  if (expectedPinned !== undefined && activeExplicitPinSync.pinned !== expectedPinned) return;
  activeExplicitPinSync = null;
}

function reconcileExplicitPinSyncWithStore(win?: MinimalWindow | null): void {
  if (!activeExplicitPinSync) return;
  if (Date.now() - activeExplicitPinSync.atMs > 3500) {
    activeExplicitPinSync = null;
    return;
  }
  const info = resolveWorkspaceRuntimeStoreInfo(activeExplicitPinSync.workspaceKey, win);
  if (info.pinned !== null && info.pinned === activeExplicitPinSync.pinned) {
    activeExplicitPinSync = null;
  }
}

function getActiveExplicitPinSync(
  workspaceId: string,
  storePinned?: boolean | null,
): ExplicitPinSyncRecord | null {
  if (!activeExplicitPinSync) return null;
  if (Date.now() - activeExplicitPinSync.atMs > 3500) {
    activeExplicitPinSync = null;
    return null;
  }
  const clean = normalizeWorkspaceIdClean(workspaceId).toLowerCase();
  if (!clean || activeExplicitPinSync.workspaceKey !== clean) return null;
  // Once useSessionStore confirms our pending pin value, clear the pending hold so
  // subsequent external toggles are read from the store immediately (E16 rev 2 Rule 3).
  if (storePinned !== null && storePinned !== undefined && storePinned === activeExplicitPinSync.pinned) {
    activeExplicitPinSync = null;
    return null;
  }
  return activeExplicitPinSync;
}

export function getPaseoRuntimeClient(
  win?: MinimalWindow | null,
  preferredServerId?: string | null,
): {
  setWorkspacePinned?: (
    workspaceId: string,
    pinned: boolean,
  ) => Promise<{ pinnedAt?: string | number | null }>;
} | null {
  try {
    const w = (win ?? getWebWindow()) as Record<string, unknown> | null;
    const store = w?.__paseoHostRuntimeStore as {
      controllers?: Map<
        string,
        {
          activeClient?: {
            setWorkspacePinned?: (
              id: string,
              pinned: boolean,
            ) => Promise<{ pinnedAt?: string | number | null }>;
          };
          getClient?: () => {
            setWorkspacePinned?: (
              id: string,
              pinned: boolean,
            ) => Promise<{ pinnedAt?: string | number | null }>;
          };
        }
      >;
    } | null;
    if (store?.controllers instanceof Map) {
      const readClient = (ctrl: {
        activeClient?: {
          setWorkspacePinned?: (
            id: string,
            pinned: boolean,
          ) => Promise<{ pinnedAt?: string | number | null }>;
        };
        getClient?: () => {
          setWorkspacePinned?: (
            id: string,
            pinned: boolean,
          ) => Promise<{ pinnedAt?: string | number | null }>;
        };
      } | undefined) => {
        const candidate =
          ctrl?.activeClient ??
          (typeof ctrl?.getClient === "function" ? ctrl.getClient() : undefined);
        return typeof candidate?.setWorkspacePinned === "function" ? candidate : null;
      };
      const pref = normalizeServerId(preferredServerId);
      if (pref) {
        if (store.controllers.has(pref)) {
          return readClient(store.controllers.get(pref));
        }
        // When an explicit owner host was requested and is absent/disconnected,
        // never silently fall back to another host's runtime controller.
        return null;
      }
      for (const ctrl of store.controllers.values()) {
        const candidate = readClient(ctrl);
        if (candidate) return candidate;
      }
    }
  } catch {
    // Ignore runtime store access errors
  }
  return null;
}

export function isWorkspacePinnedInDoc(
  workspaceId: string,
  doc?: MinimalDocument | null,
): boolean {
  if (!doc || !workspaceId) return false;
  try {
    const pinnedSection = doc.querySelector?.(
      '[data-testid="sidebar-pinned-section"], [data-testid="sidebar-pinned-list"]',
    );
    if (!pinnedSection) return false;
    const cleanId = workspaceId.replace(/^(srv_[^:]+:|local:)/, "");
    if (typeof pinnedSection.querySelectorAll === "function") {
      const rows = pinnedSection.querySelectorAll('[data-testid^="sidebar-workspace-row-"]');
      for (const r of Array.from(rows)) {
        const tid = r?.getAttribute?.("data-testid") ?? "";
        if (matchesWorkspaceRowTestId(tid, cleanId)) {
          return true;
        }
      }
    }
  } catch {
    // Ignore selector errors
  }
  return false;
}

export function toggleActiveWorkspacePin(options?: {
  doc?: MinimalDocument | null;
  win?: MinimalWindow | null;
  callbacks?: Partial<DesktopRevealHelperCallbacks>;
  targetWorkspaceId?: string | null;
  hoveredWorkspaceId?: string | null;
  hoveredRowEl?: MinimalElement | null;
  otherCopyRanFirst?: boolean;
  targetServerId?: string | null;
}): {
  ok: boolean;
  source: "native-shortcut" | "context-menu" | "hovered-row" | "runtime-client" | "rpc" | "not-handled";
  message: string;
  pending?: Promise<{ ok: boolean; message: string }>;
} {
  const win = options?.win ?? getWebWindow();
  const doc = options?.doc ?? win?.document;
  const callbacks = options?.callbacks;
  const otherCopyRanFirst = Boolean(options?.otherCopyRanFirst);
  if (!doc) {
    return {
      ok: false,
      source: "not-handled",
      message: "No document available to toggle workspace pin",
    };
  }
  const isMac = isMacPlatform(win ?? null);

  // 1. Direct context menu item click if open (host-native UI button: never click twice if another copy already clicked it)
  const pinMenuItem = doc.querySelector?.(
    '[data-testid^="sidebar-workspace-menu-pin-"]',
  );
  if (pinMenuItem) {
    if (otherCopyRanFirst) {
      return {
        ok: true,
        source: "context-menu",
        message: "Toggled pin via context menu",
      };
    }
    try {
      if (typeof pinMenuItem.click === "function") {
        pinMenuItem.click();
        return {
          ok: true,
          source: "context-menu",
          message: "Toggled pin via context menu",
        };
      }
    } catch {
      // Ignore
    }
  }

  // 2. If a specific hovered row element has a pin button or menu action (or DOM mock)
  if (options?.hoveredRowEl) {
    const rowPinItem = options.hoveredRowEl.querySelector?.(
      '[data-testid^="sidebar-workspace-menu-pin-"]',
    );
    if (rowPinItem) {
      if (otherCopyRanFirst) {
        return {
          ok: true,
          source: "hovered-row",
          message: `Toggled pin for workspace ${options.targetWorkspaceId ?? "sidebar"}`,
        };
      }
      try {
        if (typeof rowPinItem.click === "function") {
          rowPinItem.click();
          return {
            ok: true,
            source: "hovered-row",
            message: `Toggled pin for workspace ${options.targetWorkspaceId ?? "sidebar"}`,
          };
        }
      } catch {
        // Ignore
      }
    }
  }

  const resolvedActiveId = resolveCurrentActiveWorkspaceId(
    doc,
    win,
    callbacks?.getFallbackWorkspaceId?.(),
  );
  const targetWsId =
    options?.targetWorkspaceId ??
    options?.hoveredWorkspaceId ??
    resolvedActiveId;

  const storePinInfo = targetWsId
    ? resolveWorkspaceRuntimeStoreInfo(targetWsId, win, options?.targetServerId)
    : null;
  const pendingPin = targetWsId
    ? getActiveExplicitPinSync(targetWsId, storePinInfo?.pinned)
    : null;
  const isCurrentlyPinned =
    pendingPin !== null
      ? pendingPin.pinned
      : storePinInfo?.pinned !== null && storePinInfo?.pinned !== undefined
        ? storePinInfo.pinned
        : targetWsId
          ? isWorkspacePinnedInDoc(targetWsId, doc)
          : false;
  const nextPinned = !isCurrentlyPinned;
  const successMessage = nextPinned ? "Pinned workspace to top" : "Unpinned workspace";

  const ownerServerId = options?.targetServerId ?? storePinInfo?.serverId ?? null;

  // 3. Delegate to owner-routed callback (index.client.tsx -> getPaseoClient(owner).workspaces.ref(id).setPinned).
  // Always send the desired boolean value to the owning host (E16 rev 2 Rules 1-3); keep pending state
  // until the store confirms it or the request fails (clear pending on failure, show error, never success).
  if (callbacks?.onToggleWorkspacePin && targetWsId) {
    try {
      recordExplicitPinSync(targetWsId, nextPinned);
      const callPromise = callbacks.onToggleWorkspacePin(targetWsId, nextPinned, ownerServerId);
      const pending = Promise.resolve(callPromise)
        .then((res) => {
          if (res && res.ok === false) {
            clearExplicitPinSyncIfMatch(targetWsId, nextPinned);
            return {
              ok: false,
              message:
                (typeof res.message === "string" && res.message.trim()) ||
                "Failed to update workspace pin",
            };
          }
          reconcileExplicitPinSyncWithStore(win);
          return { ok: true, message: successMessage };
        })
        .catch((err) => {
          clearExplicitPinSyncIfMatch(targetWsId, nextPinned);
          return {
            ok: false,
            message:
              err instanceof Error && err.message.trim()
                ? err.message.trim()
                : "Failed to update workspace pin",
          };
        });
      return {
        ok: true,
        source: "rpc",
        message: successMessage,
        pending,
      };
    } catch (err) {
      clearExplicitPinSyncIfMatch(targetWsId, nextPinned);
      return {
        ok: false,
        source: "rpc",
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "Failed to update workspace pin",
      };
    }
  }

  // 4. Paseo Host Runtime Store client (direct in-process client when no callback is provided)
  const runtimeClient = getPaseoRuntimeClient(win, ownerServerId);
  if (runtimeClient && targetWsId) {
    try {
      const cleanWsId = targetWsId.replace(/^(srv_[^:]+:|local:)/, "");
      recordExplicitPinSync(targetWsId, nextPinned);
      const callPromise = runtimeClient.setWorkspacePinned?.(cleanWsId, nextPinned);
      const pending = Promise.resolve(callPromise)
        .then(() => {
          reconcileExplicitPinSyncWithStore(win);
          return { ok: true, message: successMessage };
        })
        .catch((err) => {
          clearExplicitPinSyncIfMatch(targetWsId, nextPinned);
          return {
            ok: false,
            message:
              err instanceof Error && err.message.trim()
                ? err.message.trim()
                : "Failed to update workspace pin",
          };
        });
      return {
        ok: true,
        source: "runtime-client",
        message: successMessage,
        pending,
      };
    } catch (err) {
      clearExplicitPinSyncIfMatch(targetWsId, nextPinned);
      return {
        ok: false,
        source: "runtime-client",
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "Failed to update workspace pin",
      };
    }
  }
  if (ownerServerId && targetWsId && !runtimeClient) {
    return {
      ok: false,
      source: "not-handled",
      message: `Host is disconnected: ${ownerServerId}`,
    };
  }

  // 5. Fallback synthetic dispatch for mock / test harnesses
  let nativeHandled = false;
  try {
    if (win?.dispatchEvent) {
      const Ctor =
        win.KeyboardEvent ??
        (globalThis as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent;
      if (Ctor) {
        const synthEvent = new Ctor("keydown", {
          key: "P",
          code: "KeyP",
          keyCode: 80,
          which: 80,
          metaKey: isMac,
          ctrlKey: !isMac,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        });
        const dispatched = win.dispatchEvent(synthEvent);
        if (
          dispatched === false ||
          (synthEvent as unknown as { defaultPrevented?: boolean }).defaultPrevented
        ) {
          nativeHandled = true;
        }
      }
    }
  } catch {
    // Ignore and fallback to DOM
  }

  return {
    ok: nativeHandled || Boolean(targetWsId),
    source: nativeHandled ? "native-shortcut" : "not-handled",
    message: nativeHandled
      ? `Toggled workspace pin (${isMac ? "⌘⌥P" : "Ctrl+Alt+P"})`
      : targetWsId
        ? `Toggled pin for workspace ${targetWsId}`
        : "Toggled workspace pin",
  };
}

export function isSidebarDeleteKeyboardEvent(ke?: MinimalKeyboardEvent | null): boolean {
  if (!ke) return false;
  if (ke.metaKey || ke.ctrlKey || ke.altKey || ke.shiftKey) return false;
  if (ke.isComposing || ke.keyCode === 229) return false;
  const key = ke.key;
  const code = ke.code;
  const keyCode = ke.keyCode;
  return (
    key === "Backspace" ||
    key === "Delete" ||
    code === "Backspace" ||
    code === "Delete" ||
    keyCode === 8 ||
    keyCode === 46
  );
}

export function shouldTriggerSidebarDeleteArchive(options: {
  event?: MinimalKeyboardEvent | null;
  eventTarget?: unknown;
  doc: MinimalDocument;
  win?: MinimalWindow | null;
  activeInlineSession?: unknown | null;
  activeQuickJumpModalEl?: unknown | null;
  lastSidebarDirectClickWsId?: string | null;
  lastSidebarDirectClickAtMs?: number;
  fallbackWorkspaceId?: string;
  enableSidebarDeleteKeyArchive?: boolean;
  prefs?: { enableSidebarDeleteKeyArchive?: boolean };
}): boolean {
  const enabled =
    options.prefs?.enableSidebarDeleteKeyArchive ??
    options.enableSidebarDeleteKeyArchive;
  if (enabled === false) return false;
  if (options.event && !isSidebarDeleteKeyboardEvent(options.event)) return false;

  const target = (options.event?.target ?? options.eventTarget ?? options.doc.activeElement ?? null) as MinimalElement | null;
  if (isEditableInput(target)) return false;
  if (isInsideFileExplorer(target)) return false;

  if (options.activeInlineSession) return false;
  if (options.activeQuickJumpModalEl) return false;
  if (options.doc.querySelector?.('[data-testid="paseo-finder-inline-rename-input"]')) return false;
  if (options.doc.querySelector?.('[data-testid*="command-center"]')) return false;
  if (options.doc.querySelector?.('[role="dialog"]')) return false;

  // 1. Context menu open for a sidebar workspace (as shown in user screenshot)
  if (hasOpenWorkspaceContextMenu(options.doc)) return true;

  // 2. Focused on or inside sidebar / workspace row
  if (isInsideSidebarOrWorkspaceRow(target)) return true;
  if (isInsideSidebarOrWorkspaceRow(options.doc.activeElement ?? null)) return true;

  // 3. User recently directly clicked a sidebar workspace row (within 30 seconds)
  // and has not clicked or focused into the chat or message area outside the sidebar
  if (options.lastSidebarDirectClickWsId) {
    const elapsed = Date.now() - (options.lastSidebarDirectClickAtMs ?? 0);
    if (elapsed < 30000) {
      const activeEl = options.doc.activeElement;
      if (!activeEl || activeEl === options.doc.body || isInsideSidebarOrWorkspaceRow(activeEl)) {
        return true;
      }
    }
  }

  // 4. Selected sidebar row ONLY when activeElement is explicitly inside the sidebar
  const selectedRow = options.doc.querySelector?.(
    '[data-testid^="sidebar-workspace-row-"][aria-selected="true"]',
  );
  if (selectedRow) {
    const activeEl = options.doc.activeElement;
    if (activeEl && isInsideSidebarOrWorkspaceRow(activeEl)) {
      return true;
    }
  }

  return false;
}

export interface SidebarArchiveTarget {
  workspaceId: string;
  serverId?: string | null;
  source?: "context-menu" | "clicked-workspace" | "selected-row" | "active-route";
  menuArchiveBtn?: MinimalElement | null;
  menuItem?: MinimalElement | null;
}

export function resolveSidebarArchiveTarget(
  doc?: MinimalDocument | null,
  winOrOptions?:
    | MinimalWindow
    | null
    | {
        clickedWorkspaceId?: string;
        clickedServerId?: string | null;
        fallbackWorkspaceId?: string;
        win?: MinimalWindow | null;
      },
  fallbackWorkspaceId?: string,
  lastClickedWsId?: string | null,
  lastClickedServerId?: string | null,
): SidebarArchiveTarget | null {
  const effectiveDoc =
    doc ??
    (globalThis as unknown as { document?: MinimalDocument }).document ??
    null;
  if (!effectiveDoc) return null;

  const isOptions =
    winOrOptions &&
    typeof winOrOptions === "object" &&
    ("clickedWorkspaceId" in winOrOptions || "fallbackWorkspaceId" in winOrOptions);
  const win = isOptions
    ? (winOrOptions as { win?: MinimalWindow | null }).win ?? null
    : (winOrOptions as MinimalWindow | null);
  const effectiveFallbackWsId = isOptions
    ? (winOrOptions as { fallbackWorkspaceId?: string }).fallbackWorkspaceId ?? fallbackWorkspaceId
    : fallbackWorkspaceId;
  const effectiveClickedWsId = isOptions
    ? (winOrOptions as { clickedWorkspaceId?: string }).clickedWorkspaceId ?? lastClickedWsId
    : lastClickedWsId;
  const effectiveClickedServerId = isOptions
    ? (winOrOptions as { clickedServerId?: string | null }).clickedServerId ?? lastClickedServerId
    : lastClickedServerId;

  // 1. Prioritize open context menu workspace (e.g. right-clicked item in sidebar)
  const menuArchiveEl = effectiveDoc.querySelector?.(
    '[data-testid^="sidebar-workspace-menu-archive-"]',
  );
  if (menuArchiveEl) {
    const tid = menuArchiveEl.getAttribute?.("data-testid") ?? "";
    const m = tid.match(/^sidebar-workspace-menu-archive-(.+)$/);
    if (m?.[1]) {
      const parsed = parseSidebarWorkspaceRowTestId(`sidebar-workspace-row-${m[1]}`);
      const wsId = parsed?.workspaceId ?? m[1];
      return {
        workspaceId: wsId,
        serverId: parsed?.serverId ?? extractServerIdFromWorkspaceRef(m[1]),
        source: "context-menu",
        menuArchiveBtn: menuArchiveEl,
        menuItem: menuArchiveEl,
      };
    }
  }

  const anyMenuEl = effectiveDoc.querySelector?.(
    '[data-testid^="sidebar-workspace-menu-labels-"], [data-testid^="sidebar-workspace-menu-rename-"], [data-testid^="sidebar-workspace-context-menu-"]',
  );
  if (anyMenuEl) {
    const tid = anyMenuEl.getAttribute?.("data-testid") ?? "";
    const m = tid.match(/^sidebar-workspace-(?:menu-(?:labels|rename)|context-menu)-(.+)$/);
    if (m?.[1]) {
      const parsed = parseSidebarWorkspaceRowTestId(`sidebar-workspace-row-${m[1]}`);
      const wsId = parsed?.workspaceId ?? m[1];
      return {
        workspaceId: wsId,
        serverId: parsed?.serverId ?? extractServerIdFromWorkspaceRef(m[1]),
        source: "context-menu",
        menuItem: anyMenuEl,
      };
    }
  }

  // 2. Focused row or active element
  const activeEl = effectiveDoc.activeElement;
  if (activeEl) {
    let curr: MinimalElement | null = activeEl;
    for (let depth = 0; curr && depth < 8; depth += 1) {
      const tid = curr.getAttribute?.("data-testid") ?? "";
      if (tid.startsWith("sidebar-workspace-row-")) {
        const parsed = parseSidebarWorkspaceRowTestId(tid);
        if (parsed?.workspaceId) {
          return {
            workspaceId: parsed.workspaceId,
            serverId: parsed.serverId ?? null,
            source: "selected-row",
          };
        }
      }
      curr = curr.parentElement ?? null;
    }
  }

  // 3. Last directly clicked sidebar workspace ID
  if (effectiveClickedWsId) {
    return {
      workspaceId: effectiveClickedWsId,
      serverId:
        normalizeServerId(effectiveClickedServerId) ??
        extractServerIdFromWorkspaceRef(effectiveClickedWsId),
      source: "clicked-workspace",
    };
  }

  // 4. Selected sidebar row: [data-testid^="sidebar-workspace-row-"][aria-selected="true"]
  const selectedRow = effectiveDoc.querySelector?.(
    '[data-testid^="sidebar-workspace-row-"][aria-selected="true"], [data-testid^="sidebar-workspace-row-"][data-selected="true"]',
  );
  if (selectedRow) {
    const tid = selectedRow.getAttribute?.("data-testid") ?? "";
    const parsed = parseSidebarWorkspaceRowTestId(tid);
    if (parsed?.workspaceId) {
      return {
        workspaceId: parsed.workspaceId,
        serverId: parsed.serverId ?? null,
        source: "selected-row",
      };
    }
  }

  // 5. Active route workspace ID
  const activeWsId = resolveCurrentActiveWorkspaceId(effectiveDoc, win, effectiveFallbackWsId);
  if (activeWsId) {
    const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
    const routeServerId =
      routeInfo.serverId &&
      (!routeInfo.workspaceId ||
        normalizeWorkspaceIdClean(routeInfo.workspaceId) === normalizeWorkspaceIdClean(activeWsId))
        ? routeInfo.serverId
        : null;
    return {
      workspaceId: activeWsId,
      serverId: routeServerId ?? extractServerIdFromWorkspaceRef(activeWsId),
      source: "active-route",
    };
  }

  return null;
}

export function resolveLocale(win?: MinimalWindow | null, fallback = "en"): string {
  if (win?.navigator?.language) return win.navigator.language;
  const g = globalThis as unknown as { navigator?: { language?: string } };
  return g.navigator?.language ?? fallback;
}

export interface ArchiveCurrentSidebarSessionResult {
  ok: boolean;
  workspaceId?: string;
  canceled?: boolean;
  message?: string;
  error?: string;
}

export async function archiveCurrentSidebarSession(options: {
  doc: MinimalDocument;
  win?: MinimalWindow | null;
  callbacks?: Partial<DesktopRevealHelperCallbacks> | null;
  target?: SidebarArchiveTarget | null;
  lastClickedWsId?: string | null;
  lastClickedServerId?: string | null;
  clickedWorkspaceId?: string | null;
  onArchiveWorkspace?: (workspaceId?: string, serverId?: string | null) => Promise<unknown>;
  onArchiveComplete?: (workspaceId: string) => void;
}): Promise<ArchiveCurrentSidebarSessionResult> {
  const { doc, win, callbacks } = options;
  const effectiveLastClicked = options.clickedWorkspaceId ?? options.lastClickedWsId;
  const target =
    options.target ??
    resolveSidebarArchiveTarget(
      doc,
      win,
      callbacks?.getFallbackWorkspaceId?.(),
      effectiveLastClicked,
      options.lastClickedServerId,
    );

  if (!target?.workspaceId) {
    return { ok: false, error: "No active or targeted workspace found to archive" };
  }

  const mac = isMacPlatform(win);
  const targetWsId = target.workspaceId;
  const targetServerId = target.serverId ?? options.lastClickedServerId ?? null;

  const notifyArchiveSuccess = (msg: string): ArchiveCurrentSidebarSessionResult => {
    try {
      const locale = resolveLocale(win);
      const catalog = getCatalogForLocale(locale);
      const toastText =
        catalog.actions.sessionArchivedToast ||
        (locale.startsWith("zh") ? "会话已归档" : "Session archived");
      showFinderNoticeToast(doc, win ?? null, toastText, false);
    } catch {
      // Ignore toast notification errors
    }
    try {
      options.onArchiveComplete?.(targetWsId);
    } catch {
      // Ignore completion callback errors
    }
    return { ok: true, workspaceId: targetWsId, message: msg };
  };

  // 1. If context menu's native Archive button is mounted, click it directly.
  // S5: Do NOT show our own "Session archived" toast here — Paseo handles the action and reports the result.
  if (target.menuArchiveBtn && typeof target.menuArchiveBtn.click === "function") {
    try {
      target.menuArchiveBtn.click();
      dismissNativeMenu(win ?? null, doc);
      try {
        options.onArchiveComplete?.(targetWsId);
      } catch {
        // Ignore completion callback errors
      }
      return {
        ok: true,
        workspaceId: targetWsId,
        message: "Triggered native menu archive action",
      };
    } catch {
      // Fall through to callback and synthetic shortcut
    }
  }

  // 2. Invoke onArchiveWorkspace callback (owner-routed save; R2: inspect error & canceled strictly)
  const archiveCallback = options.onArchiveWorkspace ?? callbacks?.onArchiveWorkspace;
  if (archiveCallback) {
    try {
      const res = await archiveCallback(targetWsId, targetServerId);
      const resRecord = res && typeof res === "object" ? (res as Record<string, unknown>) : null;
      if (resRecord?.canceled === true) {
        dismissNativeMenu(win ?? null, doc);
        return {
          ok: true,
          canceled: true,
          workspaceId: targetWsId,
          message: "Archive canceled",
        };
      }
      const resError =
        typeof resRecord?.error === "string" && resRecord.error.trim()
          ? resRecord.error.trim()
          : "";
      const failedResult = Boolean(resError) || resRecord?.ok === false;
      if (failedResult) {
        const errMsg =
          resError ||
          (typeof resRecord?.message === "string" && resRecord.message.trim()) ||
          "Failed to archive session";
        dismissNativeMenu(win ?? null, doc);
        try {
          showFinderNoticeToast(doc, win ?? null, errMsg, true);
        } catch {
          // Ignore toast errors
        }
        return { ok: false, workspaceId: targetWsId, error: errMsg };
      }
      dismissNativeMenu(win ?? null, doc);
      return notifyArchiveSuccess(`Archived session ${targetWsId}`);
    } catch (err) {
      const errMsg =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "Failed to archive session";
      dismissNativeMenu(win ?? null, doc);
      try {
        showFinderNoticeToast(doc, win ?? null, errMsg, true);
      } catch {
        // Ignore toast errors
      }
      return { ok: false, workspaceId: targetWsId, error: errMsg };
    }
  }

  // 3. Dispatch Paseo native shortcut: Cmd+Shift+Backspace (Mac) or Ctrl+Shift+Backspace (Non-Mac)
  if (win && typeof win.KeyboardEvent === "function") {
    try {
      const syntheticEvt = new win.KeyboardEvent("keydown", {
        key: "Backspace",
        code: "Backspace",
        keyCode: 8,
        which: 8,
        metaKey: mac,
        ctrlKey: !mac,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      const dispatchTarget = doc.activeElement ?? doc.body ?? win;
      (dispatchTarget as unknown as { dispatchEvent?: (e: unknown) => boolean }).dispatchEvent?.(
        syntheticEvt,
      );
    } catch {
      // Ignore synthetic dispatch errors
    }
  }

  dismissNativeMenu(win ?? null, doc);
  return notifyArchiveSuccess(`Archived session ${targetWsId}`);
}

let activeNoticeToastTimer: ReturnType<typeof setTimeout> | null = null;
let activeNoticeToastEl: MinimalElement | null = null;

export function showFinderNoticeToast(
  doc: MinimalDocument,
  win: MinimalWindow | null,
  text: string,
  isError = false,
): void {
  if (!doc.body) return;
  if (activeNoticeToastTimer) {
    clearTimeout(activeNoticeToastTimer);
    activeNoticeToastTimer = null;
  }
  if (activeNoticeToastEl) {
    activeNoticeToastEl.remove?.();
    activeNoticeToastEl = null;
  }
  const tokens = syncPaseoThemeCssVariables(doc, win);
  const toastEl = doc.createElement("div");
  toastEl.setAttribute?.("data-testid", "paseo-finder-notice-toast");
  toastEl.textContent = text;
  if (toastEl.style) {
    toastEl.style.position = "fixed";
    toastEl.style.left = "16px";
    toastEl.style.bottom = "16px";
    toastEl.style.zIndex = "10000";
    toastEl.style.maxWidth = "420px";
    toastEl.style.padding = "8px 14px";
    toastEl.style.borderRadius = "8px";
    toastEl.style.backgroundColor = tokens.surface0;
    toastEl.style.border = `1px solid ${isError ? tokens.destructive : tokens.border}`;
    toastEl.style.color = isError ? tokens.destructive : tokens.foreground;
    toastEl.style.fontSize = "12.5px";
    toastEl.style.fontWeight = "500";
    toastEl.style.boxShadow = tokens.shadowLg;
    toastEl.style.pointerEvents = "none";
    toastEl.style.fontFamily =
      "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, sans-serif";
  }
  markPluginInjected(toastEl);
  doc.body.appendChild?.(toastEl);
  activeNoticeToastEl = toastEl;
  activeNoticeToastTimer = setTimeout(() => {
    toastEl.remove?.();
    if (activeNoticeToastEl === toastEl) {
      activeNoticeToastEl = null;
    }
  }, 3200);
}

let activeDesktopRevealCallbacks: DesktopRevealHelperCallbacks | null = null;

export interface ToggleSessionDoneResult {
  ok: boolean;
  workspaceId: string;
  previousTitle: string;
  newTitle: string;
  action: "marked" | "unmarked";
  message: string;
}

export async function toggleCurrentSessionDone(
  options?: {
    workspaceId?: string;
    doc?: MinimalDocument | null;
    win?: MinimalWindow | null;
    callbacks?: Partial<DesktopRevealHelperCallbacks>;
    prefix?: string;
    otherCopyRanFirst?: boolean;
    targetServerId?: string | null;
  },
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
): Promise<ToggleSessionDoneResult | null> {
  const win = winOverride ?? options?.win ?? getWebWindow();
  const doc = docOverride ?? options?.doc ?? win?.document ?? null;
  if (!doc) return null;

  const callbacks = options?.callbacks ?? activeDesktopRevealCallbacks;
  const fallbackId = callbacks?.getFallbackWorkspaceId?.();
  const targetWsId = (
    options?.workspaceId ??
    resolveCurrentActiveWorkspaceId(doc, win, fallbackId) ??
    ""
  ).trim();

  const f2Target = findF2InlineRenameTarget(
    doc,
    win,
    targetWsId || undefined,
    options?.targetServerId,
  );
  const effectiveWsId = targetWsId || f2Target?.workspaceId || "";
  if (!effectiveWsId && !f2Target) {
    return null;
  }

  const cleanEffectiveWsId = normalizeWorkspaceIdClean(effectiveWsId);
  const otherCopyRanFirst = Boolean(options?.otherCopyRanFirst);
  const resolvedServerId =
    normalizeServerId(options?.targetServerId) ??
    extractServerIdFromWorkspaceRef(effectiveWsId) ??
    normalizeServerId(f2Target?.serverId) ??
    null;

  // Strict workspace + host identity guard: NEVER read or mutate an f2Target belonging to another workspace or host!
  const matchingF2Target =
    f2Target &&
    (!cleanEffectiveWsId ||
      !f2Target.workspaceId ||
      normalizeWorkspaceIdClean(f2Target.workspaceId) === cleanEffectiveWsId) &&
    (!resolvedServerId ||
      !f2Target.serverId ||
      normalizeServerId(f2Target.serverId) === resolvedServerId)
      ? f2Target
      : null;

  const sidebarRow = effectiveWsId
    ? findSidebarWorkspaceRow(doc, effectiveWsId, resolvedServerId)
    : null;
  const sidebarRowTid = sidebarRow?.getAttribute?.("data-testid") ?? "";
  const sidebarParsed = parseSidebarWorkspaceRowTestId(sidebarRowTid);
  const effectiveServerId = resolvedServerId ?? normalizeServerId(sidebarParsed?.serverId);
  const rowWorkspaceKey = sidebarParsed?.workspaceKey ?? effectiveWsId;
  const sidebarTitleEl = sidebarRow
    ? findSidebarRowTitleElement(sidebarRow, rowWorkspaceKey)
    : null;

  // Only read or mutate the visible header title when the main pane is actually showing effectiveWsId
  // (and the same host when known on both route and target).
  const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
  const routeWsId = resolveMainPaneRouteWorkspaceId(win);
  const cleanRouteWsId = normalizeWorkspaceIdClean(routeWsId);
  const hostMatchesRoute =
    !effectiveServerId || !routeInfo.serverId || effectiveServerId === routeInfo.serverId;
  const isMainPaneForEffectiveWs =
    (!cleanEffectiveWsId || !cleanRouteWsId || cleanRouteWsId === cleanEffectiveWsId) &&
    hostMatchesRoute;
  const headerTitleEl = isMainPaneForEffectiveWs
    ? findVisibleWorkspaceHeaderTitle(doc, win)
    : null;

  const isMonogramLike = (val: string): boolean => /^(?:d\s+)*[A-Za-z0-9]$/.test(val.trim());

  // E16 rev 2 Rule 3 (review §3 points 1–5): store-lag pre-keypress title resolution.
  const pendingSync = getActiveExplicitTitleSync(win);
  const matchingHold =
    pendingSync &&
    cleanEffectiveWsId &&
    pendingSync.workspaceKey === cleanEffectiveWsId.toLowerCase() &&
    (!effectiveServerId || !pendingSync.serverId || pendingSync.serverId === effectiveServerId)
      ? pendingSync
      : null;

  const storeTitle = cleanEffectiveWsId
    ? resolveWorkspaceRuntimeStoreInfo(cleanEffectiveWsId, win, effectiveServerId).title
    : null;

  const sidebarTxt = (sidebarTitleEl?.textContent ?? "").trim();
  const matchingF2SidebarTxt =
    matchingF2Target?.surface === "sidebar-row" ? matchingF2Target.initialTitle.trim() : "";
  const headerTxt = (headerTitleEl?.textContent ?? "").trim();
  const agentTabTxt =
    !otherCopyRanFirst &&
    matchingF2Target?.surface === "agent-tab" &&
    matchingF2Target.initialTitle.trim()
      ? matchingF2Target.initialTitle.trim()
      : "";
  const sidebarCombinedTxt =
    (sidebarTxt && !isMonogramLike(sidebarTxt) ? sidebarTxt : "") ||
    (matchingF2SidebarTxt && !isMonogramLike(matchingF2SidebarTxt) ? matchingF2SidebarTxt : "");

  const preKeypress = resolvePreKeypressTitleForDoneToggle({
    hold: matchingHold
      ? {
          title: matchingHold.title,
          storeBefore: matchingHold.storeBefore ?? null,
          ours: matchingHold.ours ?? [matchingHold.title],
          confirmedByStore: Boolean(matchingHold.confirmedByStore),
        }
      : null,
    storeTitle,
    agentTabTitle: agentTabTxt,
    sidebarTitle: sidebarCombinedTxt,
    headerTitle: headerTxt,
    fallbackMonogramTitle: sidebarTxt || matchingF2SidebarTxt || headerTxt || effectiveWsId,
    otherCopyRanFirst,
    isMonogramLike,
  });

  if (preKeypress.invalidatedHold && matchingHold) {
    clearExplicitTitleSyncForWorkspace(cleanEffectiveWsId);
  }

  let currentTitle = preKeypress.title ?? "";

  // Authoritative own-host metadata fallback when synchronous pre-keypress sources are absent
  if (!currentTitle && callbacks?.onFetchThreadMetadata && effectiveWsId) {
    try {
      const snap = await callbacks.onFetchThreadMetadata(effectiveWsId);
      const snapWsClean = normalizeWorkspaceIdClean(snap?.workspaceId);
      const snapTitle = (snap?.workspaceTitle ?? "").trim();
      if (
        snapTitle &&
        (!cleanEffectiveWsId || !snapWsClean || snapWsClean === cleanEffectiveWsId) &&
        !isMonogramLike(snapTitle)
      ) {
        currentTitle = snapTitle;
      }
    } catch {
      // Ignore metadata lookup error
    }
  }

  // Never fall back to mutated page DOM when another copy already ran first on this key press.
  if (!currentTitle) {
    if (otherCopyRanFirst) {
      return null;
    }
    currentTitle =
      storeTitle ||
      sidebarTxt ||
      matchingF2SidebarTxt ||
      headerTxt ||
      effectiveWsId;
  }

  const prefix = options?.prefix ?? "d ";
  const { newTitle, action } = computeDoneToggledTitle(currentTitle, prefix);
  const actionSeq = beginWorkspaceTitleAction(effectiveWsId, effectiveServerId);

  // Immediate optimistic DOM updates — synchronized across BOTH header (if active) and sidebar simultaneously
  synchronizeWorkspaceTitleDom(doc, win, effectiveWsId, newTitle, { serverId: effectiveServerId });
  if (
    matchingF2Target?.titleEl &&
    (matchingF2Target.surface !== "header-title" || isMainPaneForEffectiveWs) &&
    !isSkippedRowElement(matchingF2Target.titleEl) &&
    (!matchingF2Target.titleEl.children || matchingF2Target.titleEl.children.length === 0) &&
    matchingF2Target.titleEl.textContent !== newTitle
  ) {
    matchingF2Target.titleEl.textContent = newTitle;
  }
  if (
    sidebarTitleEl &&
    !isSkippedRowElement(sidebarTitleEl) &&
    (!sidebarTitleEl.children || sidebarTitleEl.children.length === 0) &&
    sidebarTitleEl.textContent !== newTitle
  ) {
    sidebarTitleEl.textContent = newTitle;
  }
  if (isMainPaneForEffectiveWs && headerTitleEl && headerTitleEl.textContent !== newTitle) {
    headerTitleEl.textContent = newTitle;
  }

  // R5: Flash the sidebar row in place immediately at key press (indicates which row is being acted on,
  // matching round 4 single-copy behavior even on slow connections; never scrolls or expands).
  const rowToFlash = effectiveWsId
    ? findSidebarWorkspaceRow(doc, effectiveWsId, effectiveServerId)
    : null;
  if (rowToFlash) {
    flashAndScrollWorkspaceRow(rowToFlash, doc, win, true, false);
  }

  // Server persistence (Rule 1 + R1 + R6: on failure show store's current title via shared helper,
  // never writing remembered old title directly onto elements; cancel rollback if a newer write ran).
  if (callbacks?.onRenameThread) {
    try {
      await callbacks.onRenameThread(newTitle, {
        workspaceId: effectiveWsId,
        agentId: matchingF2Target?.surface === "agent-tab" ? matchingF2Target.agentId : undefined,
        source: "mark-done-shortcut",
        serverId: effectiveServerId,
      });
    } catch (err) {
      restoreWorkspaceTitleAfterFailedSave(doc, win, effectiveWsId, newTitle, currentTitle, {
        actionSeq,
        serverId: effectiveServerId,
      });
      // R6 + S7: When an older copy ran first, its 3.5 s hold may keep rewriting the unsaved title;
      // re-sync once from the store after 3.5 s if no newer title action has taken over, and register
      // the timer so plugin dispose() cancels it cleanly.
      if (otherCopyRanFirst) {
        const winTimer = win as unknown as {
          setTimeout?: typeof setTimeout;
          clearTimeout?: typeof clearTimeout;
        } | null;
        const scheduleFn =
          typeof winTimer?.setTimeout === "function"
            ? (fn: () => void, ms: number) => winTimer.setTimeout!(fn, ms)
            : setTimeout;
        const clearFn =
          typeof winTimer?.clearTimeout === "function"
            ? (id: ReturnType<typeof setTimeout>) => winTimer.clearTimeout!(id)
            : clearTimeout;
        const entry: { id: ReturnType<typeof setTimeout>; clear: () => void } = {
          id: 0 as unknown as ReturnType<typeof setTimeout>,
          clear: () => clearFn(entry.id),
        };
        entry.id = scheduleFn(() => {
          activePostFailureResyncTimers.delete(entry);
          restoreWorkspaceTitleAfterFailedSave(doc, win, effectiveWsId, newTitle, currentTitle, {
            actionSeq,
            serverId: effectiveServerId,
          });
        }, TITLE_HOLD_POST_DROP_RESYNC_MS) as ReturnType<typeof setTimeout>;
        activePostFailureResyncTimers.add(entry);
      }
      const errMsg =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "Failed to save title";
      showFinderNoticeToast(doc, win, errMsg, true);
      return {
        ok: false,
        workspaceId: effectiveWsId,
        previousTitle: currentTitle,
        newTitle: currentTitle,
        action,
        message: errMsg,
      };
    }
  }

  const locale = callbacks?.getLocale?.() ?? (win?.navigator?.language ?? "en");
  const isZh = isChineseLocale(locale);
  const msg = isZh
    ? action === "marked"
      ? `已标记会话为完成: "${newTitle}"`
      : `已取消会话完成标记: "${newTitle}"`
    : action === "marked"
      ? `Marked session as done: "${newTitle}"`
      : `Unmarked session: "${newTitle}"`;

  showFinderNoticeToast(doc, win, msg, false);

  return {
    ok: true,
    workspaceId: effectiveWsId,
    previousTitle: currentTitle,
    newTitle,
    action,
    message: msg,
  };
}

export function focusWorkspaceInApp(
  workspaceId: string,
  projectId?: string | null,
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
  projectMeta?: {
    projectKey?: string | null;
    projectName?: string | null;
  },
): boolean {
  const cleanId = workspaceId.trim();
  const win = winOverride ?? getWebWindow();
  const doc = docOverride ?? win?.document ?? null;
  if (!doc) return false;

  if (projectId || projectMeta?.projectKey || projectMeta?.projectName) {
    locateProjectInSidebar(
      {
        projectId,
        projectKey: projectMeta?.projectKey,
        projectName: projectMeta?.projectName,
        expandIfCollapsed: true,
        highlightFlash: true,
      },
      doc,
      win,
    );
  }

  if (!cleanId) {
    return Boolean(projectId || projectMeta?.projectKey || projectMeta?.projectName);
  }

  const isAlreadyOnTargetRoute = (): boolean => {
    const currentPath = win?.location?.pathname ?? "";
    return currentPath.endsWith(`/workspace/${encodeURIComponent(cleanId)}`);
  };

  const tryFocusAndRevealOnce = (allowExpandCollapsedProject: boolean): boolean => {
    const row = findSidebarWorkspaceRow(doc, cleanId);
    if (row) {
      flashAndScrollWorkspaceRow(row, doc, win, true);
      if (!isAlreadyOnTargetRoute()) {
        row.click?.();
      }
      return true;
    }
    if (
      allowExpandCollapsedProject &&
      (projectId || projectMeta?.projectKey || projectMeta?.projectName)
    ) {
      locateProjectInSidebar(
        {
          projectId,
          projectKey: projectMeta?.projectKey,
          projectName: projectMeta?.projectName,
          expandIfCollapsed: true,
          highlightFlash: false,
        },
        doc,
        win,
      );
      const rowAfterSyncExpand = findSidebarWorkspaceRow(doc, cleanId);
      if (rowAfterSyncExpand) {
        flashAndScrollWorkspaceRow(rowAfterSyncExpand, doc, win, true);
        if (!isAlreadyOnTargetRoute()) {
          rowAfterSyncExpand.click?.();
        }
        return true;
      }
    }
    return false;
  };

  if (tryFocusAndRevealOnce(true)) {
    return true;
  }

  // Fast route navigation: When the target workspace row is not immediately mounted in the sidebar
  // (e.g. sidebar is in "By Status" mode or project folder is still expanding), navigate immediately
  // instead of stalling 500ms behind retry timers.
  const navigateRouteImmediately = (): boolean => {
    if (isAlreadyOnTargetRoute() || !win?.history?.pushState) return false;
    const serverId = inferActiveServerId(doc, win);
    const route = `/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(cleanId)}`;
    try {
      win.history.pushState({}, "", route);
      if (win.PopStateEvent) {
        win.dispatchEvent?.(new win.PopStateEvent("popstate"));
      }
      return true;
    } catch {
      return false;
    }
  };

  const navigatedImmediately = navigateRouteImmediately();
  const hasProjectGroupingRows =
    (doc.querySelectorAll?.('[data-testid^="sidebar-project-row-"]')?.length ?? 0) > 0;

  if (!hasProjectGroupingRows) {
    // In "By Status" sidebar mode there are no project folder rows to expand; check once after
    // route change in case Paseo mounts the active workspace row in the sidebar.
    setTimeout(() => {
      const mountedRow = findSidebarWorkspaceRow(doc, cleanId);
      if (mountedRow) {
        flashAndScrollWorkspaceRow(mountedRow, doc, win, true);
      }
    }, 90);
    return navigatedImmediately;
  }

  let expandedTried = false;
  let completed = false;
  const retryDelays = [60, 180, 420];
  for (const delay of retryDelays) {
    setTimeout(() => {
      if (completed) return;
      const allowExpand = delay >= 180 && !expandedTried;
      if (allowExpand) expandedTried = true;
      const row = findSidebarWorkspaceRow(doc, cleanId);
      if (row) {
        completed = true;
        flashAndScrollWorkspaceRow(row, doc, win, true);
        if (!isAlreadyOnTargetRoute()) {
          row.click?.();
        }
        return;
      }
      if (allowExpand) {
        revealWorkspaceInSidebar(
          {
            workspaceId: cleanId,
            projectId,
            projectKey: projectMeta?.projectKey,
            projectName: projectMeta?.projectName,
            highlightFlash: true,
          },
          doc,
          win,
        );
      }
    }, delay);
  }

  return navigatedImmediately;
}

export function openNewWorkspaceInApp(
  options: {
    projectId?: string | null;
    projectKey?: string | null;
    projectName?: string | null;
    projectDirectory?: string | null;
    serverId?: string | null;
  },
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
): boolean {
  const win = winOverride ?? getWebWindow();
  const doc = docOverride ?? win?.document ?? null;
  if (!doc) return false;

  const cleanProjectId = (options.projectId ?? "").trim();
  const cleanProjectKey = (options.projectKey ?? "").trim();
  const cleanProjectName = (options.projectName ?? "").trim();
  const cleanDirectory = (options.projectDirectory ?? "").trim();

  if (cleanProjectId || cleanProjectKey || cleanProjectName) {
    locateProjectInSidebar(
      {
        projectId: cleanProjectId || undefined,
        projectKey: cleanProjectKey || undefined,
        projectName: cleanProjectName || undefined,
        expandIfCollapsed: true,
        highlightFlash: true,
      },
      doc,
      win,
    );
  }

  let triggeredNativePress = false;
  const findAndClickNewBtn = (): boolean => {
    if (cleanProjectKey || cleanProjectId) {
      const directSelectors = [
        cleanProjectKey ? `[data-testid="sidebar-project-new-worktree-${cleanProjectKey}"]` : null,
        cleanProjectKey ? `[data-testid$=":${cleanProjectKey}"] [data-testid^="sidebar-project-new-worktree-"]` : null,
        cleanProjectId ? `[data-testid="sidebar-project-new-worktree-${cleanProjectId}"]` : null,
        cleanProjectId ? `[data-testid$=":${cleanProjectId}"] [data-testid^="sidebar-project-new-worktree-"]` : null,
        cleanProjectKey ? `[data-testid="sidebar-project-new-workspace-row-${cleanProjectKey}"]` : null,
        cleanProjectId ? `[data-testid="sidebar-project-new-workspace-row-${cleanProjectId}"]` : null,
      ].filter(Boolean) as string[];

      for (const sel of directSelectors) {
        const btn = doc.querySelector(sel);
        if (btn && typeof btn.click === "function") {
          btn.click();
          return true;
        }
      }
    }

    const projRows = doc.querySelectorAll('[data-testid^="sidebar-project-row-"]');
    for (let i = 0; i < projRows.length; i += 1) {
      const prow = projRows[i];
      if (!prow) continue;
      const ptid = prow.getAttribute?.("data-testid") ?? "";
      const text = (prow.textContent ?? "").trim().toLowerCase();
      const isMatch =
        (cleanProjectKey && (ptid.endsWith(`:${cleanProjectKey}`) || ptid.replace(/^sidebar-project-row-/, "") === cleanProjectKey)) ||
        (cleanProjectId && (ptid.endsWith(`:${cleanProjectId}`) || ptid.replace(/^sidebar-project-row-/, "") === cleanProjectId)) ||
        (cleanProjectName && text === cleanProjectName.toLowerCase());
      if (isMatch) {
        const trailingBtn = prow.querySelector?.('[data-testid^="sidebar-project-new-worktree-"]');
        if (trailingBtn && typeof trailingBtn.click === "function") {
          trailingBtn.click();
          return true;
        }
        const viewKey = ptid.replace(/^sidebar-project-row-/, "");
        const ghostRow = doc.querySelector(`[data-testid="sidebar-project-new-workspace-row-${viewKey}"]`);
        if (ghostRow && typeof ghostRow.click === "function") {
          ghostRow.click();
          return true;
        }
      }
    }
    return false;
  };

  triggeredNativePress = findAndClickNewBtn();

  const serverId = options.serverId || inferActiveServerId(doc, win) || "local";
  const params: string[] = [];
  if (serverId) params.push(`serverId=${encodeURIComponent(serverId)}`);
  if (cleanDirectory) params.push(`dir=${encodeURIComponent(cleanDirectory)}`);
  if (cleanProjectName) params.push(`name=${encodeURIComponent(cleanProjectName)}`);
  if (cleanProjectId) params.push(`projectId=${encodeURIComponent(cleanProjectId)}`);
  const targetRoute = `/new${params.length > 0 ? `?${params.join("&")}` : ""}`;

  const currentPath = win?.location?.pathname ?? "";
  const currentSearch = win?.location?.search ?? "";
  const fullCurrent = `${currentPath}${currentSearch}`;

  if (!triggeredNativePress || fullCurrent !== targetRoute) {
    try {
      if (win?.history?.pushState) {
        win.history.pushState({}, "", targetRoute);
        if (win.PopStateEvent) {
          win.dispatchEvent?.(new win.PopStateEvent("popstate"));
        }
      }
    } catch {
      // Non-fatal
    }
  }

  const focusComposer = (): boolean => {
    const openPickerEl =
      doc.querySelector('input[placeholder="Search projects"]') ??
      doc.querySelector('[data-testid="combobox-desktop-container"]');
    if (openPickerEl) {
      const rect = openPickerEl.getBoundingClientRect?.();
      if (!rect || (rect.width > 0 && rect.height > 0)) {
        return true;
      }
    }
    const textarea = doc.querySelector(
      '[data-testid="message-input-root"] textarea, textarea',
    );
    if (textarea && typeof textarea.focus === "function") {
      try {
        textarea.focus();
        return true;
      } catch {}
    }
    const input = doc.querySelector(
      '[data-testid="message-input-root"] input, [data-testid="composer-input"], [contenteditable="true"]',
    );
    if (input && typeof input.focus === "function") {
      try {
        input.focus();
        return true;
      } catch {}
    }
    return false;
  };

  if (!focusComposer()) {
    const delays = [40, 100, 220, 450, 750];
    for (const d of delays) {
      setTimeout(() => {
        focusComposer();
      }, d);
    }
  }

  return true;
}

export function dismissNativeMenu(win: MinimalWindow | null, doc: MinimalDocument): void {
  try {
    // Only dismiss when a real host/native menu surface is currently open.
    // Never dispatch global Escape unconditionally, because Paseo binds global Escape
    // to `agent.interrupt` and would pause/cancel a running agent turn.
    const openMenuSurface = doc.querySelector?.(
      '[data-menu-surface="true"], [data-radix-popper-content-wrapper], [role="menu"]:not([data-paseo-finder-injected="true"])',
    );
    if (!openMenuSurface) {
      return;
    }

    // 1. Prefer clicking Paseo's MenuOverlay backdrop directly (zero keyboard side effects).
    const isMenuBackdropElement = (candidate: MinimalElement | null | undefined): boolean => {
      if (!candidate || typeof candidate.click !== "function") return false;
      const testId = candidate.getAttribute?.("data-testid") ?? "";
      const ariaLabel = (candidate.getAttribute?.("aria-label") ?? "").trim().toLowerCase();
      const role = candidate.getAttribute?.("role") ?? "";
      const tag = (candidate.tagName ?? "").toUpperCase();
      return (
        testId.endsWith("-backdrop") ||
        ariaLabel === "menu backdrop" ||
        ariaLabel.includes("backdrop") ||
        role === "button" ||
        tag === "BUTTON"
      );
    };

    const clickMenuBackdrop = (backdropEl: MinimalElement): void => {
      // React Native Web's `<Pressable onPress={close}>` requires pointer/mouse down+up
      // before `click` to recognize a press gesture; a bare `.click()` is ignored in live web.
      const w = win as unknown as {
        PointerEvent?: new (type: string, init?: Record<string, unknown>) => unknown;
        MouseEvent?: new (type: string, init?: Record<string, unknown>) => unknown;
      } | null;
      try {
        if (typeof backdropEl.dispatchEvent === "function") {
          const evInit = { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 1, isPrimary: true };
          if (w?.PointerEvent) {
            backdropEl.dispatchEvent(new w.PointerEvent("pointerdown", evInit));
          }
          if (w?.MouseEvent) {
            backdropEl.dispatchEvent(new w.MouseEvent("mousedown", evInit));
          }
          if (w?.PointerEvent) {
            backdropEl.dispatchEvent(new w.PointerEvent("pointerup", { ...evInit, buttons: 0 }));
          }
          if (w?.MouseEvent) {
            backdropEl.dispatchEvent(new w.MouseEvent("mouseup", { ...evInit, buttons: 0 }));
          }
        }
      } catch {
        // Fallback to direct click below
      }
      backdropEl.click?.();
    };

    let clickedBackdrop = false;
    // Walk up up to 4 levels from openMenuSurface (Paseo 0.16.2 wraps `data-menu-surface="true"`
    // inside a container whose previousElementSibling is `<button aria-label="Menu backdrop">`).
    let surfaceCursor: MinimalElement | null = openMenuSurface;
    for (let depth = 0; surfaceCursor && depth < 4; depth += 1) {
      const prevSibling = surfaceCursor.previousElementSibling;
      if (
        prevSibling &&
        typeof prevSibling.click === "function" &&
        (isMenuBackdropElement(prevSibling) ||
          (depth === 0 && openMenuSurface.getAttribute?.("data-menu-surface") === "true"))
      ) {
        clickMenuBackdrop(prevSibling);
        clickedBackdrop = true;
        break;
      }
      const parent: MinimalElement | null = surfaceCursor.parentElement ?? null;
      if (
        !parent ||
        parent === doc.body ||
        (parent.getAttribute?.("id") ?? "") === "overlay-root"
      ) {
        break;
      }
      surfaceCursor = parent;
    }

    if (!clickedBackdrop) {
      const explicitBackdrop = doc.querySelector?.(
        '#overlay-root button[aria-label="Menu backdrop"], #overlay-root [aria-label="Menu backdrop"], #overlay-root [data-testid$="-backdrop"], [aria-label="Menu backdrop"][role="button"], [data-testid$="-backdrop"]',
      );
      if (explicitBackdrop && typeof explicitBackdrop.click === "function") {
        clickMenuBackdrop(explicitBackdrop);
        clickedBackdrop = true;
      }
    }

    // If the backdrop click already unmounted Paseo's MenuOverlay surface, stop here with 0 Escapes.
    if (clickedBackdrop && !doc.querySelector?.('[data-menu-surface="true"]')) {
      return;
    }

    // 2. Fallback: when Paseo's MenuOverlay (`data-menu-surface="true"`) is still open
    // (e.g. React Native Web `<Pressable>` backdrop ignored synthetic `.click()`), dispatch a single
    // Escape on `win` — captured and `stopImmediatePropagation()`'d by MenuOverlay's overlay stack
    // so it closes the menu cleanly and releases its `focusin` trap without leaking to `agent.interrupt`.
    if (
      win?.KeyboardEvent &&
      doc.querySelector?.('[data-menu-surface="true"]')
    ) {
      const escDown = new win.KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        bubbles: true,
        cancelable: true,
      });
      win.dispatchEvent?.(escDown);
    }
  } catch {
    // Ignore if synthetic dismissal is unsupported
  }
}

function createNativeStyledMenuItem(
  doc: MinimalDocument,
  templateItem: MinimalElement,
  testId: string,
  label: string,
  iconKey: keyof typeof LUCIDE_SVGS,
  onSelect: () => void,
): MinimalElement {
  const row = templateItem.cloneNode ? templateItem.cloneNode(true) : doc.createElement("div");
  row.setAttribute?.("data-testid", testId);
  row.setAttribute?.("data-paseo-finder-injected", "true");
  row.setAttribute?.("role", "menuitem");

  // Update leading icon slot and label text if cloned from Paseo's native MenuItem
  const children = row.children;
  if (children && children.length >= 2) {
    const leadingSlot = children[0];
    const contentSlot = children[1];
    if (leadingSlot) {
      leadingSlot.innerHTML = LUCIDE_SVGS[iconKey];
    }
    const textLeaf = contentSlot?.children?.[0] ?? contentSlot;
    if (textLeaf) {
      textLeaf.textContent = label;
    }
  } else {
    // Fallback construction if template had no deep child structure
    row.textContent = label;
  }

  if (row.style) {
    row.style.cursor = "pointer";
  }

  row.addEventListener?.("mouseenter", () => {
    if (row.style) row.style.backgroundColor = "rgba(255, 255, 255, 0.06)";
  });
  row.addEventListener?.("mouseleave", () => {
    if (row.style) row.style.backgroundColor = "";
  });
  row.addEventListener?.("click", (ev) => {
    const me = ev as MinimalMouseEvent;
    me.preventDefault?.();
    me.stopPropagation?.();
    onSelect();
  });

  return row;
}

export function injectIntoNativeTabMenus(
  doc: MinimalDocument,
  callbacks: DesktopRevealHelperCallbacks,
  fallbackPath?: string | null,
  win: MinimalWindow | null = null,
): number {
  if (!callbacks.isEnabled()) return 0;
  const copyItems = doc.querySelectorAll(
    '[data-testid^="workspace-tab-context-"][data-testid$="-copy-file-path"]',
  );
  if (!copyItems || copyItems.length === 0) return 0;

  const catalog = getCatalogForLocale(callbacks.getLocale?.());
  let injectedCount = 0;

  for (let i = 0; i < copyItems.length; i += 1) {
    const copyItem = copyItems[i];
    if (!copyItem) continue;
    if (copyItem.getAttribute?.("data-paseo-finder-extended") === "true") continue;
    const parent = copyItem.parentElement;
    if (!parent) continue;

    const filePath = extractFilePathFromCopyMenuItem(copyItem, doc, fallbackPath);
    if (!filePath) continue;

    copyItem.setAttribute?.("data-paseo-finder-extended", "true");
    const copyTestId = copyItem.getAttribute?.("data-testid") ?? "workspace-tab-context-file";
    const baseTestId = copyTestId.replace(/-copy-file-path$/, "");

    const itemsToInject: {
      key: string;
      label: string;
      icon: keyof typeof LUCIDE_SVGS;
      target: OpenerTarget;
    }[] = [
      {
        key: "open-system-default",
        label: catalog.actions.openInSystemDefault,
        icon: "ExternalLink",
        target: "system-default",
      },
      {
        key: "reveal-in-finder",
        label: catalog.actions.revealInFinder,
        icon: "FolderOpen",
        target: "finder-reveal",
      },
      {
        key: "open-containing-folder",
        label: catalog.actions.openContainingFolder,
        icon: "Folder",
        target: "finder-folder",
      },
      {
        key: "open-in-preview",
        label: catalog.actions.openInPreview,
        icon: "ExternalLink",
        target: "system-preview",
      },
    ];

    let anchor: MinimalElement | null = copyItem.nextSibling ?? null;
    for (const spec of itemsToInject) {
      const itemEl = createNativeStyledMenuItem(
        doc,
        copyItem,
        `${baseTestId}-${spec.key}`,
        spec.label,
        spec.icon,
        () => {
          dismissNativeMenu(win, doc);
          void callbacks.onOpenTarget(filePath, spec.target);
        },
      );
      if (parent.insertBefore) {
        parent.insertBefore(itemEl, anchor);
      } else {
        parent.appendChild?.(itemEl);
      }
      injectedCount += 1;
    }
  }

  return injectedCount;
}

export function isMacPlatform(win?: MinimalWindow | null): boolean {
  const nav = (win?.navigator ?? (typeof navigator !== "undefined" ? navigator : null)) as {
    platform?: string;
    userAgent?: string;
  } | null;
  if (nav) {
    const p = nav.platform ?? "";
    const u = nav.userAgent ?? "";
    if (p || u) {
      return /Mac|iPhone|iPad/i.test(p) || /Mac OS/i.test(u);
    }
  }
  return true;
}

export function isInsideSidebarOrWorkspaceRow(
  el: MinimalElement | null,
  doc?: MinimalDocument | null,
): boolean {
  if (!el) return false;
  if (typeof el.closest === "function") {
    try {
      if (
        el.closest(
          '[data-testid^="sidebar-workspace-"], [data-testid^="sidebar-project-"], [data-testid^="sidebar-"], [data-testid*="sidebar"], [data-testid="sidebar"], [data-testid="sidebar-content"], [data-testid="sidebar-scroll-body"], [data-testid="sidebar-status-list-scroll"]',
        )
      ) {
        return true;
      }
    } catch {
      // Ignore selector errors
    }
  }
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 25; depth += 1) {
    const tid = (curr.getAttribute?.("data-testid") ?? "").toLowerCase();
    if (
      tid.includes("sidebar") ||
      tid.startsWith("sidebar-workspace-") ||
      tid.startsWith("sidebar-project-") ||
      tid.startsWith("sidebar-workspace-row-") ||
      tid.startsWith("sidebar-") ||
      tid === "sidebar" ||
      tid === "sidebar-content" ||
      tid === "sidebar-scroll-body" ||
      tid === "sidebar-status-list-scroll"
    ) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  if (doc) {
    const sidebar = findLeftSidebarContainer(doc, el);
    if (
      sidebar &&
      (sidebar === el ||
        (typeof sidebar.contains === "function" && sidebar.contains(el as MinimalElement)))
    ) {
      return true;
    }
  }
  return false;
}

export function isInsideWorkspaceHeaderOrTab(el: MinimalElement | null): boolean {
  let curr: MinimalElement | null = el;
  for (let depth = 0; curr && depth < 10; depth += 1) {
    const tid = curr.getAttribute?.("data-testid") ?? "";
    if (
      tid.startsWith("workspace-header") ||
      tid.startsWith("workspace-tab-") ||
      tid === "workspace-header-title"
    ) {
      return true;
    }
    curr = curr.parentElement ?? null;
  }
  return false;
}

export function hasOpenWorkspaceContextMenu(doc: MinimalDocument): boolean {
  return Boolean(
    doc.querySelector?.(
      '[data-testid^="sidebar-workspace-menu-labels-"], [data-testid^="sidebar-workspace-menu-rename-"], [data-testid^="sidebar-workspace-menu-archive-"], [data-testid^="sidebar-workspace-menu-pin-"], [data-testid^="sidebar-workspace-context-menu-"]',
    ),
  );
}

function dedupeMenuContainers(items: MinimalElement[]): MinimalElement[] {
  const result: MinimalElement[] = [];
  for (const item of items) {
    if (!item) continue;
    const isContained = items.some(
      (other) =>
        other !== item &&
        typeof other.contains === "function" &&
        other.contains(item),
    );
    if (!isContained && !result.includes(item)) {
      result.push(item);
    }
  }
  return result;
}

function isInjectedMenuShortcutBadge(el: MinimalElement | null | undefined): boolean {
  if (!el) return false;
  if (el.getAttribute?.("data-paseo-finder-shortcut-hint") === "true") return true;
  const tid = el.getAttribute?.("data-testid") ?? "";
  return tid.endsWith("-shortcut-hint");
}

export interface NativeMenuRowPalette {
  colorScheme: "light" | "dark";
  textColor: string;
  iconColor: string;
  shortcutTextColor: string;
  shortcutBgColor: string;
  hoverBgColor: string;
  fontFamily: string | null;
  fontSize: string | null;
  fontWeight: string | null;
  lineHeight: string | null;
  rowPadding: string | null;
  rowGap: string | null;
  rowMinHeight: string | null;
  rowBorderRadius: string | null;
}

function parseMenuCssColorLuminance(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "transparent" || trimmed === "none" || trimmed === "currentcolor") {
    return null;
  }
  const rgbMatch = trimmed.match(
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/,
  );
  if (rgbMatch) {
    const alpha = rgbMatch[4] !== undefined ? Number.parseFloat(rgbMatch[4]) : 1;
    if (Number.isFinite(alpha) && alpha < 0.15) return null;
    const r = Number.parseInt(rgbMatch[1] ?? "0", 10);
    const g = Number.parseInt(rgbMatch[2] ?? "0", 10);
    const b = Number.parseInt(rgbMatch[3] ?? "0", 10);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  const hex = trimmed.startsWith("#") ? trimmed.slice(1) : "";
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    const r = Number.parseInt(`${hex[0]}${hex[0]}`, 16);
    const g = Number.parseInt(`${hex[1]}${hex[1]}`, 16);
    const b = Number.parseInt(`${hex[2]}${hex[2]}`, 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }
  return null;
}

function isReadableMenuColor(raw: string | undefined | null, scheme: "light" | "dark", minDarkLum: number, maxLightLum: number): boolean {
  const lum = parseMenuCssColorLuminance(raw);
  if (lum === null) return false;
  return scheme === "dark" ? lum >= minDarkLum : lum <= maxLightLum;
}

/**
 * Resolves native Paseo context-menu foreground, icon, shortcut pill, typography, and layout
 * styles from the active Paseo theme + live sibling `sampleMenuRow` computed styles.
 *
 * React Native Web `<Pressable>` menu rows do NOT set CSS `color` on their outer `<div>`,
 * so `currentColor` / uncolored spans inherit browser-default `rgb(0, 0, 0)` in Dark themes.
 * Sampling inner native `<Text>`/`<svg>` children with luminance validation guarantees crisp
 * contrast across all 7 Paseo themes (`light`, `dark`, `zinc`, `midnight`, `claude`, `ghostty`,
 * `pureBlack`).
 */
export function resolveNativeMenuRowPalette(
  sampleMenuRow: MinimalElement | null | undefined,
  doc: MinimalDocument | null | undefined,
  win: MinimalWindow | null | undefined,
): NativeMenuRowPalette {
  const resolvedTokens = syncPaseoThemeCssVariables(doc as never, win as never);
  let scheme: "light" | "dark" = resolvedTokens.colorScheme;

  if (sampleMenuRow && win?.getComputedStyle) {
    let cur: MinimalElement | null | undefined = sampleMenuRow;
    for (let depth = 0; cur && depth < 6; depth += 1) {
      try {
        const bg = win.getComputedStyle(cur)?.backgroundColor;
        const bgLum = parseMenuCssColorLuminance(bg);
        if (bgLum !== null) {
          scheme = bgLum < 0.45 ? "dark" : "light";
          break;
        }
      } catch {
        // Ignore computed style error on mock DOM
      }
      cur = cur.parentElement ?? null;
    }
  }

  const effectiveTokens =
    scheme === resolvedTokens.colorScheme
      ? resolvedTokens
      : scheme === "dark"
        ? PASEO_THEMES.dark
        : PASEO_THEMES.light;

  let textColor = effectiveTokens.foreground;
  let iconColor = effectiveTokens.foregroundMuted;
  let shortcutTextColor = effectiveTokens.foregroundMuted;
  let shortcutBgColor =
    scheme === "dark" ? "rgba(255, 255, 255, 0.09)" : "rgba(0, 0, 0, 0.06)";
  const hoverBgColor = effectiveTokens.interactionHighlight;
  let fontFamily: string | null = null;
  let fontSize: string | null = null;
  let fontWeight: string | null = null;
  let lineHeight: string | null = null;
  let rowPadding: string | null = null;
  let rowGap: string | null = null;
  let rowMinHeight: string | null = null;
  let rowBorderRadius: string | null = null;

  if (sampleMenuRow && win?.getComputedStyle) {
    try {
      const rowCs = win.getComputedStyle(sampleMenuRow);
      if (rowCs?.padding && rowCs.padding !== "0px") rowPadding = rowCs.padding;
      if (rowCs?.gap && rowCs.gap !== "normal" && rowCs.gap !== "0px") rowGap = rowCs.gap;
      if (rowCs?.minHeight && rowCs.minHeight !== "0px" && rowCs.minHeight !== "auto") {
        rowMinHeight = rowCs.minHeight;
      }
      if (rowCs?.borderRadius && rowCs.borderRadius !== "0px") {
        rowBorderRadius = rowCs.borderRadius;
      }
    } catch {
      // Ignore
    }

    const rawDescendants = sampleMenuRow.querySelectorAll?.("*");
    const descendants =
      rawDescendants && rawDescendants.length > 0
        ? Array.from(rawDescendants)
        : sampleMenuRow.children
          ? Array.from(sampleMenuRow.children)
          : [];
    let sampledText = false;
    let sampledIcon = false;
    for (let i = 0; i < descendants.length; i += 1) {
      const child = descendants[i];
      if (!child || isInjectedMenuShortcutBadge(child)) continue;
      const tag = (child.tagName ?? "").toUpperCase();
      if (!sampledIcon && tag === "SVG") {
        try {
          const svgCs = win.getComputedStyle(child);
          const strokeAttr = child.getAttribute?.("stroke");
          const candidate =
            (strokeAttr && strokeAttr !== "currentColor" ? strokeAttr : null) ??
            (svgCs?.stroke && svgCs.stroke !== "none" ? svgCs.stroke : null) ??
            svgCs?.color;
          if (isReadableMenuColor(candidate, scheme, 0.35, 0.65)) {
            iconColor = candidate as string;
            sampledIcon = true;
          }
        } catch {
          // Ignore
        }
        continue;
      }
      if (!sampledText && tag !== "PATH" && tag !== "LINE" && tag !== "POLYLINE" && tag !== "RECT" && tag !== "CIRCLE") {
        const isLeaf = !child.children || child.children.length === 0;
        const hasChildSvg = Boolean(child.querySelector?.("svg"));
        const text = (child.textContent ?? "").trim();
        if (isLeaf && text.length > 0 && !hasChildSvg) {
          try {
            const cs = win.getComputedStyle(child);
            if (isReadableMenuColor(cs?.color, scheme, 0.5, 0.45)) {
              textColor = cs!.color as string;
              if (cs?.fontFamily) fontFamily = cs.fontFamily;
              if (cs?.fontSize) fontSize = cs.fontSize;
              if (cs?.fontWeight) fontWeight = cs.fontWeight;
              if (cs?.lineHeight && cs.lineHeight !== "normal") lineHeight = cs.lineHeight;
              sampledText = true;
            }
          } catch {
            // Ignore
          }
        }
      }
      if (sampledText && sampledIcon) break;
    }

    // Match native trailing shortcut pill (e.g. Archive's `⇧⌘⌫`) when present in the same menu.
    const menuSurface = sampleMenuRow.parentElement?.parentElement ?? sampleMenuRow.parentElement ?? null;
    const archiveRow =
      menuSurface?.querySelector?.('[data-testid^="sidebar-workspace-menu-archive-"]') ?? null;
    if (archiveRow) {
      const trailingSlot = findNativeMenuTrailingSlot(archiveRow);
      if (trailingSlot && !isInjectedMenuShortcutBadge(trailingSlot)) {
        try {
          const rawPillNodes = trailingSlot.querySelectorAll?.("*");
          const pillNodes =
            rawPillNodes && rawPillNodes.length > 0
              ? [trailingSlot, ...Array.from(rawPillNodes)]
              : trailingSlot.children
                ? [trailingSlot, ...Array.from(trailingSlot.children)]
                : [trailingSlot];
          for (let i = 0; i < pillNodes.length; i += 1) {
            const node = pillNodes[i];
            if (!node) continue;
            const cs = win.getComputedStyle(node);
            if (isReadableMenuColor(cs?.color, scheme, 0.35, 0.65) && (node.textContent ?? "").trim()) {
              shortcutTextColor = cs!.color as string;
            }
            if (cs?.backgroundColor && parseMenuCssColorLuminance(cs.backgroundColor) !== null) {
              shortcutBgColor = cs.backgroundColor;
            }
          }
        } catch {
          // Ignore
        }
      }
    }
  }

  return {
    colorScheme: scheme,
    textColor,
    iconColor,
    shortcutTextColor,
    shortcutBgColor,
    hoverBgColor,
    fontFamily,
    fontSize,
    fontWeight,
    lineHeight,
    rowPadding,
    rowGap,
    rowMinHeight,
    rowBorderRadius,
  };
}

/**
 * Applies native-parity Paseo `<Shortcut />` pill styling to an injected context-menu badge.
 * Matches Paseo's `borderRadius.md` (6px), `fontSize.sm` (12px), `paddingVertical: 2px`,
 * explicit theme-aware contrast (never inheriting black `currentColor` on Dark menus),
 * and right-edge alignment so injected badges (`⌥R`, `⌘⌥P`, `⌘L`, `⌥M`, `⌫`) sit cleanly alongside
 * Paseo's built-in shortcuts (`⇧⌘⌫`) and chevrons (`>`).
 */
export function applyMenuShortcutBadgeStyle(
  badge: MinimalElement,
  marginRight = "0px",
  context?: {
    doc?: MinimalDocument | null;
    win?: MinimalWindow | null;
    sampleMenuRow?: MinimalElement | null;
    palette?: NativeMenuRowPalette | null;
  },
): void {
  if (!badge.style) return;
  const palette =
    context?.palette ??
    resolveNativeMenuRowPalette(
      context?.sampleMenuRow ?? badge.parentElement ?? null,
      context?.doc ?? null,
      context?.win ?? null,
    );
  badge.style.marginLeft = "auto";
  badge.style.marginRight = marginRight;
  badge.style.fontSize = "12px";
  badge.style.lineHeight = "15px";
  badge.style.padding = "2px 5px";
  badge.style.borderRadius = "6px";
  badge.style.backgroundColor = palette.shortcutBgColor;
  badge.style.color = palette.shortcutTextColor;
  badge.style.opacity = "1";
  if (palette.fontFamily) {
    badge.style.fontFamily = palette.fontFamily;
  }
  badge.style.pointerEvents = "none";
  badge.style.userSelect = "none";
  badge.style.fontWeight = "400";
  badge.style.letterSpacing = "0.01em";
  badge.style.whiteSpace = "nowrap";
  badge.style.flexShrink = "0";
  badge.style.display = "inline-flex";
  badge.style.alignItems = "center";
  badge.style.justifyContent = "center";
}

/**
 * Detects Paseo's native `trailingSlot` child inside a `MenuItem` / `MenuSubTrigger`.
 *
 * Paseo `MenuItem` renders: `[leadingSlot, itemContent]` (2 children, e.g. Rename / Pin)
 * or `[leadingSlot, itemContent, trailingSlot]` (3 children, e.g. Labels chevron `>` or
 * Archive native `⇧⌘⌫` pill). Returning `null` for 2-child `[icon, label]` rows prevents
 * inserting a shortcut pill *before* the item's label text.
 */
function findNativeMenuTrailingSlot(item: MinimalElement): MinimalElement | null {
  const rawChildren = item.children ? Array.from(item.children) : [];
  const nativeChildren = rawChildren.filter((c) => !isInjectedMenuShortcutBadge(c));
  if (nativeChildren.length >= 3) {
    return nativeChildren[nativeChildren.length - 1] ?? null;
  }
  if (nativeChildren.length === 2) {
    const first = nativeChildren[0];
    const second = nativeChildren[1];
    if (!first || !second) return null;
    const firstText = (first.textContent ?? "").trim();
    const secondText = (second.textContent ?? "").trim();
    const secondTag = (second.tagName ?? "").toUpperCase();
    const secondHasSvg = secondTag === "SVG" || Boolean(second.querySelector?.("svg"));
    // Only treat the 2nd child as a trailing slot when the item has NO leading icon
    // (1st child is the label text) AND the 2nd child is a trailing icon/shortcut slot.
    if (
      firstText.length > 0 &&
      (secondHasSvg || secondText.length === 0 || second.style?.marginLeft === "auto")
    ) {
      return second;
    }
  }
  return null;
}

function restoreTrailingSlotMargin(item: MinimalElement): void {
  const rawChildren = item.children ? Array.from(item.children) : [];
  for (const child of rawChildren) {
    if (child?.getAttribute?.("data-paseo-finder-trailing-margin-reset") === "true") {
      if (child.style) {
        child.style.marginLeft = "";
      }
      child.removeAttribute?.("data-paseo-finder-trailing-margin-reset");
    }
  }
}

function reconcileMenuShortcutBadge(
  doc: MinimalDocument,
  item: MinimalElement,
  options: {
    testId: string;
    text: string;
    enabled: boolean;
    compactTrailingGap?: boolean;
    win?: MinimalWindow | null;
  },
): number {
  if (isInjectedMenuShortcutBadge(item)) return 0;

  const existingBadges = item.querySelectorAll?.(`[data-testid="${options.testId}"]`);
  const existingList = (existingBadges ? Array.from(existingBadges) : []).filter(
    (b) => b && b !== item,
  );

  if (!options.enabled) {
    let removed = 0;
    for (const b of existingList) {
      b?.remove?.();
      removed += 1;
    }
    restoreTrailingSlotMargin(item);
    return removed > 0 ? 1 : 0;
  }

  let changed = 0;
  for (let i = 1; i < existingList.length; i += 1) {
    existingList[i]?.remove?.();
    changed = 1;
  }

  let badge: MinimalElement | null = existingList[0] ?? null;
  let isNewBadge = false;
  if (!badge) {
    const parentBadge = item.parentElement?.querySelector?.(`[data-testid="${options.testId}"]`);
    if (parentBadge && parentBadge !== item) {
      if (parentBadge.textContent !== options.text) {
        parentBadge.textContent = options.text;
        return 1;
      }
      return 0;
    }
    badge = doc.createElement("span");
    badge.setAttribute?.("data-testid", options.testId);
    badge.setAttribute?.("data-paseo-finder-shortcut-hint", "true");
    isNewBadge = true;
    changed = 1;
  } else if (badge.getAttribute?.("data-paseo-finder-shortcut-hint") !== "true") {
    badge.setAttribute?.("data-paseo-finder-shortcut-hint", "true");
  }

  if (badge.textContent !== options.text) {
    badge.textContent = options.text;
    changed = 1;
  }

  item.setAttribute?.("data-paseo-shortcut-annotated", "true");

  const hasChildrenList = Boolean(item.children);
  const trailingSlot = findNativeMenuTrailingSlot(item);
  // MenuItem uses `gap: 8px` (`spacing[2]`). When placed before a native trailing slot:
  // - Reset `trailingSlot.style.marginLeft = "0px"` so two `marginLeft: auto` siblings
  //   do NOT split free space 50/50 and float the shortcut badge in the middle of the row.
  // - Use `-4px` before a native shortcut pill (net 4px gap, matching Paseo's Shortcut sequence)
  //   or `-2px` before a trailing chevron (net 6px gap).
  const marginRight = trailingSlot
    ? (options.compactTrailingGap ? "-4px" : "-2px")
    : "0px";
  applyMenuShortcutBadgeStyle(badge, marginRight, {
    doc,
    win: options.win ?? null,
    sampleMenuRow: item,
  });

  if (trailingSlot) {
    if (trailingSlot.style && trailingSlot.style.marginLeft !== "0px") {
      trailingSlot.style.marginLeft = "0px";
      changed = 1;
    }
    trailingSlot.setAttribute?.("data-paseo-finder-trailing-margin-reset", "true");

    const currentChildren = hasChildrenList ? Array.from(item.children!) : [];
    const badgeIdx = currentChildren.indexOf(badge);
    const trailingIdx = currentChildren.indexOf(trailingSlot);
    if (isNewBadge || (hasChildrenList && (badgeIdx === -1 || (trailingIdx !== -1 && badgeIdx !== trailingIdx - 1)))) {
      if (item.insertBefore) {
        item.insertBefore(badge, trailingSlot);
      } else {
        item.appendChild?.(badge);
      }
      changed = 1;
    }
  } else {
    restoreTrailingSlotMargin(item);
    const currentChildren = hasChildrenList ? Array.from(item.children!) : [];
    const badgeIdx = currentChildren.indexOf(badge);
    if (isNewBadge || (hasChildrenList && (badgeIdx === -1 || badgeIdx !== currentChildren.length - 1))) {
      item.appendChild?.(badge);
      changed = 1;
    }
  }

  return changed;
}

export type SidebarWorkspaceMenuDecorator = (ctx: {
  doc: MinimalDocument;
  parentMenu: MinimalElement;
  sampleMenuRow: MinimalElement;
  workspaceKey: string;
  win: MinimalWindow | null;
}) => number;

const sidebarWorkspaceMenuDecorators = new Set<SidebarWorkspaceMenuDecorator>();

export function registerSidebarWorkspaceMenuDecorator(
  decorator: SidebarWorkspaceMenuDecorator,
): () => void {
  sidebarWorkspaceMenuDecorators.add(decorator);
  return () => {
    sidebarWorkspaceMenuDecorators.delete(decorator);
  };
}

export function annotateNativeWorkspaceMenusWithShortcuts(
  doc: MinimalDocument,
  prefs: InlineRenamePreferences,
  win: MinimalWindow | null = null,
): number {
  let annotatedCount = 0;
  const mac = isMacPlatform(win);
  const combo = prefs.labelShortcutCombo ?? "both";
  const labelShortcutText =
    combo === "cmd_shift_l"
      ? (mac ? "⇧⌘L" : "Ctrl+Shift+L")
      : (mac ? "⌘L" : "Ctrl+L");
  const renameShortcutText = formatInlineRenameShortcutBadge(prefs, win) || "F2";
  const archiveShortcutText = mac ? "⌫" : "Del";
  const pinShortcutText = mac ? "⌘⌥P" : "Ctrl+Alt+P";

  const quickShortcutsActive =
    Boolean(prefs.enableDesktopContextMenuHelper) ||
    Boolean(prefs.enableQuickRenameAndLabelShortcuts);
  const archiveShortcutActive = prefs.enableSidebarDeleteKeyArchive !== false;
  const pinShortcutActive = prefs.enablePinWorkspaceShortcut !== false;

  const filterRealMenuItems = (raw: ArrayLike<MinimalElement> | null | undefined): MinimalElement[] =>
    dedupeMenuContainers(
      (raw ? Array.from(raw) : []).filter((el) => Boolean(el) && !isInjectedMenuShortcutBadge(el)),
    );

  // 1. Labels trigger: [data-testid^="sidebar-workspace-menu-labels-"]
  const labelItems = filterRealMenuItems(
    doc.querySelectorAll?.('[data-testid^="sidebar-workspace-menu-labels-"]'),
  );
  for (const item of labelItems) {
    annotatedCount += reconcileMenuShortcutBadge(doc, item, {
      testId: "sidebar-workspace-menu-label-shortcut-hint",
      text: labelShortcutText,
      enabled: quickShortcutsActive,
      compactTrailingGap: false,
      win,
    });
  }

  // 2. Rename item: [data-testid^="sidebar-workspace-menu-rename-"]
  const renameItems = filterRealMenuItems(
    doc.querySelectorAll?.('[data-testid^="sidebar-workspace-menu-rename-"]'),
  );
  for (const item of renameItems) {
    annotatedCount += reconcileMenuShortcutBadge(doc, item, {
      testId: "sidebar-workspace-menu-rename-shortcut-hint",
      text: renameShortcutText,
      enabled: quickShortcutsActive,
      win,
    });
  }

  // 3. Archive item: [data-testid^="sidebar-workspace-menu-archive-"]
  const archiveItems = filterRealMenuItems(
    doc.querySelectorAll?.('[data-testid^="sidebar-workspace-menu-archive-"]'),
  );
  for (const item of archiveItems) {
    annotatedCount += reconcileMenuShortcutBadge(doc, item, {
      testId: "sidebar-workspace-menu-archive-shortcut-hint",
      text: archiveShortcutText,
      enabled: archiveShortcutActive,
      compactTrailingGap: true,
      win,
    });
  }

  // 3.1. Pin item: [data-testid^="sidebar-workspace-menu-pin-"]
  const pinItems = filterRealMenuItems(
    doc.querySelectorAll?.('[data-testid^="sidebar-workspace-menu-pin-"]'),
  );
  for (const item of pinItems) {
    annotatedCount += reconcileMenuShortcutBadge(doc, item, {
      testId: "sidebar-workspace-menu-pin-shortcut-hint",
      text: pinShortcutText,
      enabled: pinShortcutActive,
      win,
    });
  }

  if (
    !prefs.enableDesktopContextMenuHelper &&
    !prefs.enableQuickRenameAndLabelShortcuts &&
    !prefs.enableSidebarDeleteKeyArchive &&
    prefs.enablePinWorkspaceShortcut === false
  ) {
    return annotatedCount;
  }

  // 4. Cadence Run item: [data-testid^="sidebar-workspace-menu-run-cadence-"]
  const allMenuRows = dedupeMenuContainers([
    ...renameItems,
    ...labelItems,
    ...archiveItems,
    ...pinItems,
  ]);
  const processedMenus = new Set<MinimalElement>();
  for (const sampleMenuRow of allMenuRows) {
    if (!sampleMenuRow || !sampleMenuRow.parentElement) continue;
    const parentMenu = sampleMenuRow.parentElement;
    if (processedMenus.has(parentMenu)) continue;
    processedMenus.add(parentMenu);

    const testId = sampleMenuRow.getAttribute?.("data-testid") ?? "";
    const workspaceKey = testId
      .replace(/^sidebar-workspace-menu-(?:rename|labels|archive|pin)-/, "")
      .trim();
    if (workspaceKey) {
      const parsed = parseSidebarWorkspaceRowTestId(
        `sidebar-workspace-row-${workspaceKey}`,
      );
      const cleanWorkspaceId = parsed?.workspaceId ?? workspaceKey;
      const rowEl = findSidebarWorkspaceRow(doc, cleanWorkspaceId);
      const titleEl =
        (rowEl ? findSidebarRowTitleElement(rowEl, workspaceKey) : null) ??
        doc.querySelector?.(
          `[data-testid="sidebar-workspace-title-${workspaceKey}"]`,
        ) ??
        doc.querySelector?.(
          `[data-testid="sidebar-workspace-title-local:${cleanWorkspaceId}"]`,
        );
      const wsTitle = titleEl?.textContent?.trim() || null;
      const cadenceSched = findCadenceScheduleForWorkspace(cleanWorkspaceId, wsTitle);
      const existingCadenceItem = parentMenu.querySelector?.(
        `[data-testid="sidebar-workspace-menu-run-cadence-${workspaceKey}"]`,
      );
      if (cadenceSched) {
        if (!existingCadenceItem) {
          const runCadenceItem = doc.createElement("div");
          runCadenceItem.setAttribute?.(
            "data-testid",
            `sidebar-workspace-menu-run-cadence-${workspaceKey}`,
          );
          runCadenceItem.setAttribute?.("role", "menuitem");
          runCadenceItem.setAttribute?.("tabindex", "-1");
          runCadenceItem.setAttribute?.("data-paseo-shortcut-annotated", "true");
          const isZh = (win?.navigator?.language ?? "").toLowerCase().startsWith("zh");

          const cadencePalette = resolveNativeMenuRowPalette(sampleMenuRow, doc, win);
          if (sampleMenuRow.className) {
            runCadenceItem.className = sampleMenuRow.className;
          }
          runCadenceItem.setAttribute?.("data-paseo-hover-bg", cadencePalette.hoverBgColor);
          if (runCadenceItem.style) {
            runCadenceItem.style.display = "flex";
            runCadenceItem.style.alignItems = "center";
            runCadenceItem.style.gap = cadencePalette.rowGap ?? "8px";
            runCadenceItem.style.padding = cadencePalette.rowPadding ?? "6px 8px";
            if (cadencePalette.rowMinHeight) {
              runCadenceItem.style.minHeight = cadencePalette.rowMinHeight;
            }
            runCadenceItem.style.fontSize = cadencePalette.fontSize ?? "13px";
            runCadenceItem.style.lineHeight = cadencePalette.lineHeight ?? "18px";
            if (cadencePalette.fontFamily) {
              runCadenceItem.style.fontFamily = cadencePalette.fontFamily;
            }
            if (cadencePalette.fontWeight) {
              runCadenceItem.style.fontWeight = cadencePalette.fontWeight;
            }
            runCadenceItem.style.color = cadencePalette.textColor;
            runCadenceItem.style.cursor = "pointer";
            runCadenceItem.style.userSelect = "none";
            runCadenceItem.style.borderRadius = cadencePalette.rowBorderRadius ?? "4px";
            runCadenceItem.style.transition = "background-color 100ms ease";
          }

          runCadenceItem.addEventListener?.("mouseenter", () => {
            if (runCadenceItem.style) {
              runCadenceItem.style.backgroundColor =
                runCadenceItem.getAttribute?.("data-paseo-hover-bg") ||
                "var(--paseo-hover-bg, rgba(128, 128, 128, 0.12))";
            }
          });
          runCadenceItem.addEventListener?.("mouseleave", () => {
            if (runCadenceItem.style) {
              runCadenceItem.style.backgroundColor = "transparent";
            }
          });

          const iconWrap = doc.createElement("span");
          iconWrap.innerHTML = CADENCE_TIMER_SVG;
          if (iconWrap.style) {
            iconWrap.style.display = "inline-flex";
            iconWrap.style.alignItems = "center";
            iconWrap.style.justifyContent = "center";
            iconWrap.style.flexShrink = "0";
            iconWrap.style.color = cadencePalette.iconColor;
            iconWrap.style.opacity = "1";
          }
          runCadenceItem.appendChild?.(iconWrap);

          const textSpan = doc.createElement("span");
          textSpan.textContent = isZh ? "立即运行节奏" : "Run Cadence Now";
          if (textSpan.style) {
            textSpan.style.color = cadencePalette.textColor;
            if (cadencePalette.fontFamily) textSpan.style.fontFamily = cadencePalette.fontFamily;
            if (cadencePalette.fontSize) textSpan.style.fontSize = cadencePalette.fontSize;
            if (cadencePalette.fontWeight) textSpan.style.fontWeight = cadencePalette.fontWeight;
            if (cadencePalette.lineHeight) textSpan.style.lineHeight = cadencePalette.lineHeight;
          }
          runCadenceItem.appendChild?.(textSpan);

          const hintBadge = doc.createElement("span");
          hintBadge.textContent = "Alt+↵";
          hintBadge.setAttribute?.(
            "data-testid",
            "sidebar-workspace-menu-run-cadence-shortcut-hint",
          );
          hintBadge.setAttribute?.("data-paseo-finder-shortcut-hint", "true");
          applyMenuShortcutBadgeStyle(hintBadge, "0px", {
            doc,
            win,
            sampleMenuRow,
            palette: cadencePalette,
          });
          runCadenceItem.appendChild?.(hintBadge);

          runCadenceItem.addEventListener?.("click", (ev) => {
            const me = ev as { stopPropagation?: () => void; preventDefault?: () => void };
            me.stopPropagation?.();
            me.preventDefault?.();
            void triggerRunScheduleNow(cadenceSched.id);
            const menuRoot = doc.querySelector?.('[data-radix-popper-content-wrapper], [role="menu"]');
            menuRoot?.remove?.();
          });

          if (sampleMenuRow && parentMenu.insertBefore) {
            parentMenu.insertBefore(runCadenceItem, sampleMenuRow);
          } else {
            parentMenu.appendChild?.(runCadenceItem);
          }
          annotatedCount += 1;
        }
      } else if (existingCadenceItem) {
        existingCadenceItem.remove?.();
        annotatedCount += 1;
      }

      // 5. Registered modular sidebar workspace menu extensions (e.g. Move Thread to Project)
      sidebarWorkspaceMenuDecorators.forEach((decorate) => {
        try {
          annotatedCount += decorate({
            doc,
            parentMenu,
            sampleMenuRow,
            workspaceKey,
            win,
          });
        } catch {
          // Isolate faulty menu decorator
        }
      });
    }
  }

  return annotatedCount;
}

export interface OpenQuickWorkspaceSwitcherOptions {
  initialQuery?: string;
  initialCandidates?: ProjectJumpCandidate[];
  enableClientCache?: boolean;
  locale?: string;
  defaultJumpMode?: QuickJumpAction;
  onListJumpProjects: (query?: string) => Promise<ProjectJumpCandidate[]>;
  onExecuteQuickJump: (input: {
    projectId?: string;
    query?: string;
    jumpMode?: QuickJumpAction;
    source?: "quick-switcher";
  }) => Promise<QuickJumpExecutionSummary | null>;
  onAfterJump?: (summary: QuickJumpExecutionSummary) => void;
  onDisposed?: () => void;
}

interface QuickJumpRowRefs {
  row: MinimalElement;
  threadsBadge: MinimalElement;
  newBtn: MinimalElement;
  locateBtn: MinimalElement;
  threadBtn: MinimalElement;
}

export async function openQuickWorkspaceSwitcherModal(
  options: OpenQuickWorkspaceSwitcherOptions,
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
): Promise<MinimalElement | null> {
  const openStartMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  const win = winOverride ?? getWebWindow();
  const doc = docOverride ?? win?.document ?? null;
  if (!doc || !doc.body) return null;

  const existing = doc.querySelector('[data-testid="paseo-finder-quick-jump-modal"]');
  existing?.remove?.();

  const catalog = getCatalogForLocale(options.locale ?? win?.navigator?.language);
  const jumpPrefs = readQuickJumpPreferences(win?.localStorage);
  const defaultAction: QuickJumpAction =
    options.defaultJumpMode ?? jumpPrefs.quickJumpDefaultAction;
  const scopeServerId = inferActiveServerId(doc, win);

  const seededCandidates =
    options.initialCandidates && options.initialCandidates.length > 0
      ? options.initialCandidates
      : options.enableClientCache
        ? resolveInitialQuickJumpCandidates(doc, win, 50)
        : [];

  let allCandidates: ProjectJumpCandidate[];
  const usedSeededCache = seededCandidates.length > 0;
  if (usedSeededCache) {
    allCandidates = [...seededCandidates];
  } else {
    allCandidates = await options.onListJumpProjects("").catch(() => []);
    if (options.enableClientCache && allCandidates.length > 0) {
      setCachedQuickJumpCandidates(scopeServerId, allCandidates, "rpc");
    }
  }
  if (!doc.body) return null;

  ensureInlineRenameStyleTag(doc, win);
  const tokens = syncPaseoThemeCssVariables(doc, win);
  const isLight = tokens.colorScheme === "light";

  // Pre-index left sidebar project visuals once (O(1) per row instead of 50x DOM + getComputedStyle scans)
  let resolveProjectVisualFast = createSidebarProjectVisualResolver(doc, win);
  // Pre-compile search entries once per candidate list update (<0.3ms keystroke filtering)
  let preparedByProjectId = new Map<string, PreparedProjectJumpSearchEntry>();
  const rebuildSearchIndex = (items: readonly ProjectJumpCandidate[]) => {
    const next = new Map<string, PreparedProjectJumpSearchEntry>();
    for (const c of items) {
      next.set(c.projectId, prepareProjectJumpSearchEntry(c));
    }
    preparedByProjectId = next;
  };
  rebuildSearchIndex(allCandidates);

  const backdrop = doc.createElement("div");
  backdrop.setAttribute?.("data-testid", "paseo-finder-quick-jump-modal");
  backdrop.setAttribute?.("data-paseo-finder-injected", "true");
  backdrop.setAttribute?.("data-paseo-theme", tokens.name);
  backdrop.setAttribute?.("role", "dialog");
  backdrop.setAttribute?.("popover", "manual");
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
  card.setAttribute?.("data-testid", "paseo-finder-quick-jump-card");
  if (card.style) {
    card.style.width = "min(640px, calc(100vw - 32px))";
    card.style.maxHeight = "min(560px, calc(100vh - 96px))";
    card.style.backgroundColor = tokens.surface0;
    card.style.border = `1px solid ${tokens.border}`;
    card.style.borderRadius = "8px";
    card.style.boxShadow = tokens.shadowLg;
    card.style.display = "flex";
    card.style.flexDirection = "column";
    card.style.overflow = "hidden";
  }

  let closed = false;
  const closeModal = () => {
    if (closed) return;
    closed = true;
    unmountPluginModalPopover(backdrop);
    options.onDisposed?.();
  };

  backdrop.addEventListener?.("click", (ev) => {
    const me = ev as MinimalMouseEvent;
    if (me.target === backdrop) {
      me.preventDefault?.();
      me.stopPropagation?.();
      closeModal();
    }
  });

  // Top Header + Search Input (matching Paseo CommandCenter `Me.header` & `Me.searchRow`)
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

  const titleLabel = doc.createElement("div");
  titleLabel.textContent = catalog.actions.quickJumpTitle;
  if (titleLabel.style) {
    titleLabel.style.display = "inline-flex";
    titleLabel.style.alignItems = "center";
    titleLabel.style.gap = "6px";
    titleLabel.style.fontSize = "12px";
    titleLabel.style.fontWeight = "500";
    titleLabel.style.color = tokens.foreground;
    titleLabel.style.backgroundColor = tokens.surface2;
    titleLabel.style.border = `1px solid ${tokens.borderAccent}`;
    titleLabel.style.borderRadius = "6px";
    titleLabel.style.padding = "3px 8px";
    titleLabel.style.flexShrink = "0";
  }

  const searchInput = doc.createElement("input");
  searchInput.type = "text";
  searchInput.value = options.initialQuery ?? "";
  searchInput.placeholder = catalog.actions.quickJumpPlaceholder;
  searchInput.setAttribute?.("data-testid", "paseo-finder-quick-jump-input");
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

  const subtitleBadge = doc.createElement("div");
  subtitleBadge.textContent = `${allCandidates.length}`;
  if (subtitleBadge.style) {
    subtitleBadge.style.fontSize = "12px";
    subtitleBadge.style.color = tokens.foregroundMuted;
    subtitleBadge.style.backgroundColor = tokens.surface1;
    subtitleBadge.style.border = `1px solid ${tokens.border}`;
    subtitleBadge.style.borderRadius = "999px";
    subtitleBadge.style.padding = "1px 8px";
    subtitleBadge.style.flexShrink = "0";
  }

  headerBox.appendChild?.(titleLabel);
  headerBox.appendChild?.(searchInput);
  headerBox.appendChild?.(subtitleBadge);
  card.appendChild?.(headerBox);

  // Results List Container
  const listContainer = doc.createElement("div");
  listContainer.setAttribute?.("data-testid", "paseo-finder-quick-jump-list");
  if (listContainer.style) {
    listContainer.style.display = "flex";
    listContainer.style.flexDirection = "column";
    listContainer.style.padding = "4px 0";
    listContainer.style.overflowY = "auto";
    listContainer.style.maxHeight = "420px";
    listContainer.style.backgroundColor = tokens.surface0;
  }
  card.appendChild?.(listContainer);

  // Footer Keyboard Hints
  const footerBox = doc.createElement("div");
  footerBox.textContent = catalog.actions.quickJumpFooterHint;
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
  let renderedRowRefs: QuickJumpRowRefs[] = [];
  let suppressMouseEnterUntilMs = 0;

  const nowPerf = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  const applyButtonVisualState = (
    btn: MinimalElement,
    isPrimary: boolean,
    isSelected: boolean,
  ) => {
    if (!btn.style) return;
    if (isPrimary && isSelected) {
      btn.style.backgroundColor = tokens.primary;
      btn.style.color = tokens.primaryForeground;
      btn.style.border = `1px solid ${tokens.primary}`;
    } else if (isPrimary) {
      btn.style.backgroundColor = tokens.surface2;
      btn.style.color = tokens.foreground;
      btn.style.border = `1px solid ${tokens.border}`;
    } else {
      btn.style.backgroundColor = isSelected ? tokens.surface0 : tokens.surface1;
      btn.style.color = tokens.foregroundMuted;
      btn.style.border = `1px solid ${tokens.border}`;
    }
  };

  const applySingleRowSelectionVisual = (refs: QuickJumpRowRefs | undefined, isSelected: boolean) => {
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
    applyButtonVisualState(refs.newBtn, defaultAction === "new-workspace", isSelected);
    applyButtonVisualState(refs.locateBtn, defaultAction === "locate-sidebar", isSelected);
    applyButtonVisualState(refs.threadBtn, defaultAction === "open-latest", isSelected);
  };

  // O(1) selection transition: updates only outgoing & incoming rows with 0 childList DOM mutations!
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
      applySingleRowSelectionVisual(renderedRowRefs[prevIdx], false);
      applySingleRowSelectionVisual(renderedRowRefs[selectedIndex], true);
      quickJumpTelemetry.lastSelectionDomMutations = 0;
    }
    if (opts?.scrollIntoView) {
      const targetRow = renderedRowRefs[selectedIndex]?.row;
      try {
        targetRow?.scrollIntoView?.({ block: "nearest" });
      } catch {
        try {
          targetRow?.scrollIntoView?.(false);
        } catch {}
      }
    }
  };

  const computeFiltered = (rawQuery: string): ProjectJumpCandidate[] => {
    const f0 = nowPerf();
    const q = rawQuery.trim();
    if (!q) {
      quickJumpTelemetry.lastFilterLatencyMs = Math.round((nowPerf() - f0) * 100) / 100;
      return [...allCandidates];
    }
    const scored: ProjectJumpCandidate[] = [];
    for (const item of allCandidates) {
      const prepared =
        preparedByProjectId.get(item.projectId) ?? prepareProjectJumpSearchEntry(item);
      const score = scorePreparedProjectJumpQuery(prepared, q);
      if (score > 0) {
        scored.push({
          ...item,
          score: score + Math.min(25, item.activeWorkspaceCount * 2),
        });
      }
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.projectName.localeCompare(b.projectName);
    });
    quickJumpTelemetry.lastFilterLatencyMs = Math.round((nowPerf() - f0) * 100) / 100;
    return scored;
  };

  const locateCandidateInAnySidebarMode = (
    proj: {
      projectId?: string | null;
      projectKey?: string | null;
      projectName?: string | null;
    },
    candidateWorkspaces: Array<string | null | undefined>,
  ): boolean => {
    const locatedProject = locateProjectInSidebar(
      {
        projectId: proj.projectId,
        projectKey: proj.projectKey,
        projectName: proj.projectName,
        expandIfCollapsed: true,
        highlightFlash: true,
      },
      doc,
      win,
    );
    if (locatedProject) return true;

    // If the left sidebar is grouped "By Status" (0 `sidebar-project-row-*` elements),
    // first try flashing & scrolling any visible workspace row of this project in the status list;
    // otherwise switch sidebar grouping to "project" so the requested project folder is revealed.
    for (const wsId of candidateWorkspaces) {
      const cleanWs = (wsId ?? "").trim();
      if (!cleanWs) continue;
      const wsRow = findSidebarWorkspaceRow(doc, cleanWs);
      if (wsRow) {
        flashAndScrollWorkspaceRow(wsRow, doc, win, true);
        return true;
      }
    }

    const projectRowsNow = doc.querySelectorAll?.('[data-testid^="sidebar-project-row-"]')?.length ?? 0;
    if (projectRowsNow === 0) {
      const switched = triggerSidebarGroupingFromShortcut("project");
      if (switched) {
        for (const delay of [40, 140]) {
          setTimeout(() => {
            locateProjectInSidebar(
              {
                projectId: proj.projectId,
                projectKey: proj.projectKey,
                projectName: proj.projectName,
                expandIfCollapsed: true,
                highlightFlash: true,
              },
              doc,
              win,
            );
          }, delay);
        }
        return true;
      }
    }
    return false;
  };

  const triggerJump = async (
    candidate: ProjectJumpCandidate | undefined,
    jumpMode: QuickJumpAction,
  ) => {
    if (!candidate) return;
    const querySnapshot = searchInput.value ?? "";
    closeModal();
    const rawQ = querySnapshot.trim().replace(/^#/, "").toLowerCase();
    const isSessionSpecificQuery =
      rawQ.length >= 4 &&
      Boolean(
        candidate.matchedWorkspaceId ||
          candidate.matchedAgentId ||
          candidate.workspaceIds?.some(
            (wid) =>
              wid.toLowerCase() === rawQ ||
              wid.toLowerCase().replace(/^wks_/, "").startsWith(rawQ),
          ) ||
          candidate.searchTokens?.some(
            (t) =>
              t.toLowerCase() === rawQ ||
              t.toLowerCase().replace(/^wks_/, "").startsWith(rawQ),
          ),
      );

    const effectiveOptimisticMode: QuickJumpAction =
      isSessionSpecificQuery && jumpMode === "new-workspace" ? "open-latest" : jumpMode;
    const optimisticWorkspaceId =
      candidate.matchedWorkspaceId ?? candidate.primaryWorkspaceId ?? null;

    let performedOptimisticLocate = false;
    let performedOptimisticNew = false;
    let optimisticFocusedWorkspaceId: string | null = null;

    if (effectiveOptimisticMode === "locate-sidebar") {
      locateCandidateInAnySidebarMode(
        {
          projectId: candidate.projectId,
          projectKey: candidate.projectKey,
          projectName: candidate.projectName,
        },
        [optimisticWorkspaceId, ...(candidate.workspaceIds ?? [])],
      );
      performedOptimisticLocate = true;
    } else if (effectiveOptimisticMode === "new-workspace") {
      openNewWorkspaceInApp(
        {
          projectId: candidate.projectId,
          projectKey: candidate.projectKey,
          projectName: candidate.projectName,
          projectDirectory: candidate.projectRootPath,
        },
        doc,
        win,
      );
      performedOptimisticNew = true;
    } else if (effectiveOptimisticMode === "open-latest" && optimisticWorkspaceId) {
      focusWorkspaceInApp(
        optimisticWorkspaceId,
        candidate.projectId,
        doc,
        win,
        {
          projectKey: candidate.projectKey,
          projectName: candidate.projectName,
        },
      );
      optimisticFocusedWorkspaceId = optimisticWorkspaceId;
    }

    const summary = await options
      .onExecuteQuickJump({
        projectId: candidate.projectId,
        query: querySnapshot,
        jumpMode,
        source: "quick-switcher",
      })
      .catch(() => null);
    if (!summary) return;
    if (summary.ok) {
      if (summary.jumpMode === "locate-sidebar") {
        if (!performedOptimisticLocate) {
          locateCandidateInAnySidebarMode(
            {
              projectId: summary.targetProjectId ?? candidate.projectId,
              projectKey: summary.targetProjectKey ?? candidate.projectKey,
              projectName: summary.targetProjectName ?? candidate.projectName,
            },
            [summary.targetWorkspaceId, optimisticWorkspaceId],
          );
        }
      } else if (summary.jumpMode === "new-workspace") {
        if (!performedOptimisticNew) {
          openNewWorkspaceInApp(
            {
              projectId: summary.targetProjectId ?? candidate.projectId,
              projectKey: summary.targetProjectKey ?? candidate.projectKey,
              projectName: summary.targetProjectName ?? candidate.projectName,
              projectDirectory: summary.targetDirectory ?? candidate.projectRootPath,
            },
            doc,
            win,
          );
        }
      } else if (
        summary.targetWorkspaceId &&
        summary.targetWorkspaceId !== optimisticFocusedWorkspaceId
      ) {
        focusWorkspaceInApp(
          summary.targetWorkspaceId,
          summary.targetProjectId ?? candidate.projectId,
          doc,
          win,
          {
            projectKey: summary.targetProjectKey ?? candidate.projectKey,
            projectName: summary.targetProjectName ?? candidate.projectName,
          },
        );
      }
    }
    options.onAfterJump?.(summary);
  };

  const renderList = () => {
    renderedRowRefs = [];
    subtitleBadge.textContent = `${filtered.length} / ${allCandidates.length}`;
    if (filtered.length === 0) {
      const emptyEl = doc.createElement("div");
      emptyEl.setAttribute?.("data-testid", "paseo-finder-quick-jump-empty");
      emptyEl.textContent = catalog.actions.quickJumpEmpty;
      if (emptyEl.style) {
        emptyEl.style.padding = "24px 16px";
        emptyEl.style.textAlign = "center";
        emptyEl.style.color = tokens.foregroundMuted;
        emptyEl.style.fontSize = "13px";
      }
      if (typeof listContainer.replaceChildren === "function") {
        listContainer.replaceChildren(emptyEl);
      } else {
        while (listContainer.children && listContainer.children.length > 0) {
          const first = listContainer.children[0];
          if (!first?.remove) break;
          first.remove();
        }
        if (listContainer.innerHTML !== undefined) {
          listContainer.innerHTML = "";
        }
        listContainer.appendChild?.(emptyEl);
      }
      return;
    }

    if (selectedIndex >= filtered.length) {
      selectedIndex = Math.max(0, filtered.length - 1);
    }

    const newRows: MinimalElement[] = [];
    for (let idx = 0; idx < filtered.length; idx += 1) {
      const item = filtered[idx];
      if (!item) continue;
      const isSelected = idx === selectedIndex;

      const row = doc.createElement("div");
      row.setAttribute?.(
        "data-testid",
        `paseo-finder-quick-jump-item-${item.projectId}`,
      );
      row.setAttribute?.("data-selected", isSelected ? "true" : "false");
      if (row.style) {
        row.style.display = "flex";
        row.style.flexDirection = "row";
        row.style.alignItems = "center";
        row.style.justifyContent = "space-between";
        row.style.gap = "12px";
        row.style.padding = "8px 16px";
        row.style.cursor = "pointer";
        row.style.backgroundColor = isSelected
          ? isLight
            ? tokens.surface2
            : tokens.surface1
          : "transparent";
      }

      // Paseo-native `ProjectIconView` leading square badge matching left sidebar (O(1) pre-indexed)
      const visual = resolveProjectVisualFast({
        projectId: item.projectId,
        projectKey: item.projectKey,
        projectName: item.projectName,
      });

      const iconBadge = doc.createElement("div");
      iconBadge.setAttribute?.("data-testid", `paseo-finder-quick-jump-icon-${item.projectId}`);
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
          ? catalog.actions.quickJumpEmptyBadge
          : item.activeWorkspaceCount === 1
            ? catalog.actions.quickJumpSingleThreadBadge
            : `${item.activeWorkspaceCount} ${catalog.actions.quickJumpThreadsBadge}`;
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
      const activeSub = item.primaryWorkspaceTitle
        ? ` · ${item.primaryWorkspaceTitle}`
        : "";
      bottomLine.textContent = `${item.shortPath}${activeSub}`;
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

      const actionsCol = doc.createElement("div");
      if (actionsCol.style) {
        actionsCol.style.display = "flex";
        actionsCol.style.flexDirection = "row";
        actionsCol.style.alignItems = "center";
        actionsCol.style.gap = "5px";
        actionsCol.style.flexShrink = "0";
      }

      const makeBtn = (
        btnKey: string,
        label: string,
        mode: QuickJumpAction,
        isPrimary: boolean,
      ) => {
        const btn = doc.createElement("div");
        btn.setAttribute?.(
          "data-testid",
          `paseo-finder-quick-jump-${btnKey}-${item.projectId}`,
        );
        btn.textContent = label;
        if (btn.style) {
          btn.style.fontSize = "11.5px";
          btn.style.fontWeight = isPrimary ? "500" : "400";
          btn.style.padding = "3px 7px";
          btn.style.borderRadius = "6px";
          btn.style.cursor = "pointer";
          btn.style.userSelect = "none";
        }
        applyButtonVisualState(btn, isPrimary, isSelected);
        btn.addEventListener?.("click", (ev) => {
          const me = ev as MinimalMouseEvent;
          me.preventDefault?.();
          me.stopPropagation?.();
          void triggerJump(item, mode);
        });
        return btn;
      };

      const newBtn = makeBtn(
        "new",
        catalog.actions.quickJumpBtnNew,
        "new-workspace",
        defaultAction === "new-workspace",
      );
      const locateBtn = makeBtn(
        "locate",
        catalog.actions.quickJumpBtnSidebar,
        "locate-sidebar",
        defaultAction === "locate-sidebar",
      );
      const threadBtn = makeBtn(
        "thread",
        catalog.actions.quickJumpBtnThread,
        "open-latest",
        defaultAction === "open-latest",
      );

      actionsCol.appendChild?.(newBtn);
      actionsCol.appendChild?.(locateBtn);
      actionsCol.appendChild?.(threadBtn);

      row.appendChild?.(mainWrap);
      row.appendChild?.(actionsCol);

      const rowIndex = renderedRowRefs.length;
      renderedRowRefs.push({
        row,
        threadsBadge,
        newBtn,
        locateBtn,
        threadBtn,
      });

      row.addEventListener?.("mouseenter", () => {
        if (nowPerf() < suppressMouseEnterUntilMs) return;
        if (selectedIndex !== rowIndex) {
          setSelectedIndexFast(rowIndex, { scrollIntoView: false, fromKeyboard: false });
        }
      });

      row.addEventListener?.("click", (ev) => {
        const me = ev as MinimalMouseEvent;
        me.preventDefault?.();
        me.stopPropagation?.();
        const mode: QuickJumpAction = me.altKey
          ? "open-latest"
          : me.shiftKey
            ? "locate-sidebar"
            : defaultAction;
        void triggerJump(item, mode);
      });

      newRows.push(row);
    }

    if (typeof listContainer.replaceChildren === "function") {
      listContainer.replaceChildren(...newRows);
    } else {
      while (listContainer.children && listContainer.children.length > 0) {
        const first = listContainer.children[0];
        if (!first?.remove) break;
        first.remove();
      }
      if (listContainer.innerHTML !== undefined) {
        listContainer.innerHTML = "";
      }
      for (const r of newRows) {
        listContainer.appendChild?.(r);
      }
    }
  };

  if (options.initialQuery) {
    filtered = computeFiltered(options.initialQuery);
  }
  renderList();

  searchInput.addEventListener?.("input", () => {
    filtered = computeFiltered(searchInput.value ?? "");
    selectedIndex = 0;
    renderList();
  });

  searchInput.addEventListener?.("keydown", (ev) => {
    const ke = ev as MinimalKeyboardEvent;
    if (ke.key === "Escape") {
      ke.preventDefault?.();
      ke.stopPropagation?.();
      closeModal();
      return;
    }
    if (ke.key === "ArrowDown") {
      ke.preventDefault?.();
      ke.stopPropagation?.();
      if (filtered.length > 0) {
        setSelectedIndexFast(selectedIndex + 1, { scrollIntoView: true, fromKeyboard: true });
      }
      return;
    }
    if (ke.key === "ArrowUp") {
      ke.preventDefault?.();
      ke.stopPropagation?.();
      if (filtered.length > 0) {
        setSelectedIndexFast(selectedIndex - 1, { scrollIntoView: true, fromKeyboard: true });
      }
      return;
    }
    if (ke.key === "Enter") {
      if (ke.isComposing || ke.keyCode === 229) return;
      ke.preventDefault?.();
      ke.stopPropagation?.();
      const targetCandidate = filtered[selectedIndex] ?? filtered[0];
      const mode: QuickJumpAction = ke.altKey
        ? "open-latest"
        : ke.shiftKey
          ? "locate-sidebar"
          : defaultAction;
      void triggerJump(targetCandidate, mode);
    }
  });

  backdrop.appendChild?.(card);
  mountPluginModalPopover(backdrop, doc.body);

  const openElapsedMs = Math.round((nowPerf() - openStartMs) * 100) / 100;
  quickJumpTelemetry.lastOpenLatencyMs = openElapsedMs;
  quickJumpTelemetry.totalOpens += 1;
  if (usedSeededCache) {
    quickJumpTelemetry.instantCacheOpens += 1;
  }

  searchInput.focus?.();
  if (options.initialQuery) {
    searchInput.select?.();
  }
  setTimeout(() => {
    if (closed) return;
    searchInput.focus?.();
    if (options.initialQuery) {
      searchInput.select?.();
    }
  }, 10);

  // Stale-While-Revalidate: When opened instantaneously from cache/session-store, refresh from
  // server RPC in the background and patch only if the candidate list actually changed.
  if (usedSeededCache) {
    const prevSig = computeQuickJumpCandidatesSignature(allCandidates);
    void options
      .onListJumpProjects("")
      .then((fresh) => {
        if (!Array.isArray(fresh) || fresh.length === 0) return;
        if (options.enableClientCache) {
          setCachedQuickJumpCandidates(scopeServerId, fresh, "rpc");
        }
        if (closed || !doc.body) return;
        const nextSig = computeQuickJumpCandidatesSignature(fresh);
        if (nextSig === prevSig) return;
        const prevSelectedProjectId = filtered[selectedIndex]?.projectId ?? null;
        const prevScrollTop = (listContainer as unknown as { scrollTop?: number }).scrollTop ?? 0;
        allCandidates = [...fresh];
        resolveProjectVisualFast = createSidebarProjectVisualResolver(doc, win);
        rebuildSearchIndex(allCandidates);
        filtered = computeFiltered(searchInput.value ?? "");
        if (prevSelectedProjectId) {
          const preservedIdx = filtered.findIndex((c) => c.projectId === prevSelectedProjectId);
          if (preservedIdx >= 0) selectedIndex = preservedIdx;
        }
        renderList();
        if (prevScrollTop > 0 && "scrollTop" in listContainer) {
          (listContainer as unknown as { scrollTop: number }).scrollTop = prevScrollTop;
        }
      })
      .catch(() => {});
  }

  return backdrop;
}

const INLINE_ELIGIBLE_BUILTIN_COMMANDS = new Set([
  "plan",
  "goal",
  "boost",
  "teamwork",
  "swarm",
  "run-workflow",
  "council",
  "deepagent",
  "grill-me",
  "browser",
  "schedule",
  "learn",
  "review",
  "compact",
]);

export interface SubharnessSlashCatalogItem {
  name: string;
  description: string;
  argumentHint: string;
  kind: "command" | "skill";
  pinned: boolean;
}

export interface SubharnessSlashCatalogFetchResult {
  unchanged: boolean;
  signature: string;
  pinnedSlashCommands: string[];
  disabledSlashCommands: string[];
  commands: SubharnessSlashCatalogItem[];
}

const subharnessSlashCatalogState: {
  enabled: boolean;
  signature: string;
  commands: SubharnessSlashCatalogItem[];
  byName: Map<string, SubharnessSlashCatalogItem>;
  pinnedRank: Map<string, number>;
  disabledSet: Set<string>;
  lastCheckAtMs: number;
  inFlight: Promise<boolean> | null;
  fetcher: ((knownSignature?: string) => Promise<SubharnessSlashCatalogFetchResult>) | null;
  isEnabledGetter: (() => boolean) | null;
} = {
  enabled: true,
  signature: "",
  commands: [],
  byName: new Map(),
  pinnedRank: new Map(),
  disabledSet: new Set(),
  lastCheckAtMs: 0,
  inFlight: null,
  fetcher: null,
  isEnabledGetter: null,
};

const trackedAgentCommandsQueryClients = new Set<unknown>();

function isSubharnessSlashMergeActive(): boolean {
  const dynamicEnabled = subharnessSlashCatalogState.isEnabledGetter
    ? subharnessSlashCatalogState.isEnabledGetter()
    : subharnessSlashCatalogState.enabled;
  return Boolean(dynamicEnabled) && (subharnessSlashCatalogState.commands.length > 0 || subharnessSlashCatalogState.disabledSet.size > 0);
}

function isBrokenBlockScalarDescription(desc: unknown): boolean {
  if (typeof desc !== "string") return false;
  const trimmed = desc.trim();
  return trimmed === ">-" || trimmed === ">" || trimmed === "|-" || trimmed === "|";
}

export function applySubharnessSlashCatalogSnapshot(snapshot: {
  signature: string;
  commands: SubharnessSlashCatalogItem[];
  pinnedSlashCommands?: string[];
  disabledSlashCommands?: string[];
}): void {
  subharnessSlashCatalogState.signature = snapshot.signature;
  subharnessSlashCatalogState.commands = [...snapshot.commands];
  subharnessSlashCatalogState.byName = new Map(
    snapshot.commands.map((c) => [c.name.trim().toLowerCase(), c]),
  );
  subharnessSlashCatalogState.pinnedRank = new Map(
    (snapshot.pinnedSlashCommands ?? []).map((s, idx) => [s.trim().toLowerCase(), idx]),
  );
  subharnessSlashCatalogState.disabledSet = new Set(
    (snapshot.disabledSlashCommands ?? []).map((s) => s.trim().toLowerCase()),
  );
}

export function resetSubharnessSlashCatalogForTest(): void {
  subharnessSlashCatalogState.enabled = true;
  subharnessSlashCatalogState.signature = "";
  subharnessSlashCatalogState.commands = [];
  subharnessSlashCatalogState.byName.clear();
  subharnessSlashCatalogState.pinnedRank.clear();
  subharnessSlashCatalogState.disabledSet.clear();
  subharnessSlashCatalogState.lastCheckAtMs = 0;
  subharnessSlashCatalogState.inFlight = null;
  subharnessSlashCatalogState.fetcher = null;
  subharnessSlashCatalogState.isEnabledGetter = null;
}

export function mergeSubharnessSlashCatalogIntoCommands(
  inputCommands: unknown[],
): { commands: Record<string, unknown>[]; changed: boolean } {
  let changed = false;
  const mergeActive = isSubharnessSlashMergeActive();
  const seenNames = new Set<string>();
  const normalized: Record<string, unknown>[] = [];

  for (const item of inputCommands) {
    if (!item || typeof item !== "object") continue;
    const orig = item as Record<string, unknown>;
    const name = typeof orig.name === "string" ? orig.name.trim().toLowerCase() : "";
    if (mergeActive && name && subharnessSlashCatalogState.disabledSet.has(name)) {
      changed = true;
      continue;
    }
    if (name && seenNames.has(name)) {
      changed = true;
      continue;
    }
    if (name) seenNames.add(name);

    const cmd: Record<string, unknown> = { ...orig };
    const hint = typeof cmd.argumentHint === "string" ? cmd.argumentHint : "";
    if (hint === "[skill]" || hint.startsWith("[skill] ")) {
      cmd.kind = "skill";
      const restHint = hint.slice(7).trim();
      cmd.argumentHint = restHint || "";
      changed = true;
    } else if (INLINE_ELIGIBLE_BUILTIN_COMMANDS.has(name) && cmd.kind !== "skill") {
      cmd.kind = "skill";
      if (typeof cmd.argumentHint !== "string") cmd.argumentHint = "";
      changed = true;
    } else if (typeof cmd.argumentHint !== "string") {
      cmd.argumentHint = "";
      changed = true;
    }

    if (mergeActive && name && isBrokenBlockScalarDescription(cmd.description)) {
      const catEntry = subharnessSlashCatalogState.byName.get(name);
      if (catEntry?.description) {
        cmd.description = catEntry.description;
        changed = true;
      }
    }
    normalized.push(cmd);
  }

  if (mergeActive) {
    for (const catItem of subharnessSlashCatalogState.commands) {
      const low = catItem.name.trim().toLowerCase();
      if (!low || seenNames.has(low) || subharnessSlashCatalogState.disabledSet.has(low)) {
        continue;
      }
      seenNames.add(low);
      normalized.push({
        name: catItem.name,
        description: catItem.description,
        argumentHint: catItem.argumentHint || "",
        kind: "skill",
      });
      changed = true;
    }

    if (subharnessSlashCatalogState.pinnedRank.size > 0 && normalized.length > 1) {
      const withIdx = normalized.map((c, idx) => {
        const low = typeof c.name === "string" ? c.name.trim().toLowerCase() : "";
        const rank = subharnessSlashCatalogState.pinnedRank.get(low);
        return { cmd: c, rank: rank !== undefined ? rank : 100_000 + idx, origIdx: idx };
      });
      withIdx.sort((a, b) => a.rank - b.rank);
      for (let i = 0; i < normalized.length; i += 1) {
        if (withIdx[i].origIdx !== i) {
          changed = true;
          break;
        }
      }
      if (changed) {
        normalized.splice(0, normalized.length, ...withIdx.map((x) => x.cmd));
      }
    }
  }

  return { commands: normalized, changed };
}

function upgradeSkillCommandsArrayInPlace(commands: unknown[]): boolean {
  const { commands: merged, changed } = mergeSubharnessSlashCatalogIntoCommands(commands);
  if (!changed) return false;
  commands.splice(0, commands.length, ...merged);
  return true;
}

export function normalizeListCommandsResponsePayload(parsed: unknown): unknown {
  if (Array.isArray(parsed)) {
    upgradeSkillCommandsArrayInPlace(parsed);
    return parsed;
  }
  if (!parsed || typeof parsed !== "object") return parsed;
  const msg = parsed as Record<string, unknown>;
  if (msg.type === "list_commands_response") {
    const payload = msg.payload as Record<string, unknown> | undefined;
    if (payload && typeof payload === "object" && Array.isArray(payload.commands)) {
      upgradeSkillCommandsArrayInPlace(payload.commands);
    }
    return parsed;
  }
  if (msg.message && typeof msg.message === "object") {
    normalizeListCommandsResponsePayload(msg.message);
  }
  if (Array.isArray(msg.commands)) {
    upgradeSkillCommandsArrayInPlace(msg.commands);
  }
  if (msg.payload && typeof msg.payload === "object") {
    const payload = msg.payload as Record<string, unknown>;
    if (Array.isArray(payload.commands)) {
      upgradeSkillCommandsArrayInPlace(payload.commands);
    }
  }
  return parsed;
}

function wrapDaemonClientListCommands(client: unknown): void {
  if (!client || typeof client !== "object") return;
  const target = client as {
    listCommands?: (...args: unknown[]) => Promise<unknown>;
    __paseoInlineSkillListCommandsWrapped?: boolean;
  };
  if (
    typeof target.listCommands !== "function" ||
    target.__paseoInlineSkillListCommandsWrapped
  ) {
    return;
  }
  const origListCommands = target.listCommands;
  target.listCommands = async function patchedListCommands(
    ...args: unknown[]
  ): Promise<unknown> {
    const res = await origListCommands.apply(this, args);
    return normalizeListCommandsResponsePayload(res);
  };
  target.__paseoInlineSkillListCommandsWrapped = true;
}

function upgradeSingleAgentCommandsQuery(
  qc: { setQueryData?: (queryKey: unknown, updater: unknown) => void },
  query: unknown,
): void {
  if (!query || typeof query !== "object") return;
  const q = query as {
    queryKey?: unknown;
    state?: { data?: unknown };
  };
  if (!Array.isArray(q.queryKey) || q.queryKey[0] !== "agentCommands") return;
  const data = q.state?.data;
  if (!Array.isArray(data)) return;
  if (data.length === 0 && !isSubharnessSlashMergeActive()) return;

  const targetSig = isSubharnessSlashMergeActive()
    ? `merged:${subharnessSlashCatalogState.signature}`
    : "inline-only";
  const stampedSig = (data as unknown as { __vecMergedSlashSig?: string }).__vecMergedSlashSig;
  if (stampedSig === targetSig) {
    let hasRawSkillHint = false;
    for (const item of data) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim().toLowerCase() : "";
      const hint = typeof rec.argumentHint === "string" ? rec.argumentHint : "";
      if (
        hint === "[skill]" ||
        hint.startsWith("[skill] ") ||
        (INLINE_ELIGIBLE_BUILTIN_COMMANDS.has(name) && rec.kind !== "skill")
      ) {
        hasRawSkillHint = true;
        break;
      }
    }
    if (!hasRawSkillHint) return;
  }

  const { commands: merged, changed } = mergeSubharnessSlashCatalogIntoCommands(data);
  if (!changed) {
    try {
      Object.defineProperty(data, "__vecMergedSlashSig", {
        value: targetSig,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch {}
    return;
  }
  try {
    Object.defineProperty(merged, "__vecMergedSlashSig", {
      value: targetSig,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {}
  qc.setQueryData?.(q.queryKey, merged);
}

function sweepTrackedQueryClients(win?: MinimalWindow | null): void {
  const docCandidate =
    win?.document ??
    (globalThis as unknown as { document?: MinimalDocument | null }).document ??
    null;
  for (const qc of findQueryClientsFromDom(docCandidate)) {
    syncQueryClientAgentCommandsCache(qc);
  }
  for (const rawQc of trackedAgentCommandsQueryClients) {
    const qc = rawQc as {
      getQueryCache?: () => { getAll?: () => unknown[] };
      setQueryData?: (queryKey: unknown, updater: unknown) => void;
    };
    const all = qc.getQueryCache?.()?.getAll?.();
    if (!Array.isArray(all)) continue;
    for (const q of all) {
      upgradeSingleAgentCommandsQuery(qc, q);
    }
  }
}

export async function refreshSubharnessSlashCatalogNow(options?: {
  force?: boolean;
  win?: MinimalWindow | null;
}): Promise<boolean> {
  const fetcher = subharnessSlashCatalogState.fetcher;
  if (!fetcher) return false;
  const enabled = subharnessSlashCatalogState.isEnabledGetter
    ? subharnessSlashCatalogState.isEnabledGetter()
    : subharnessSlashCatalogState.enabled;
  if (!enabled) return false;

  const now = Date.now();
  if (!options?.force && subharnessSlashCatalogState.signature && now - subharnessSlashCatalogState.lastCheckAtMs < 15_000) {
    return false;
  }
  if (subharnessSlashCatalogState.inFlight) {
    return subharnessSlashCatalogState.inFlight;
  }

  const runPromise = (async () => {
    try {
      subharnessSlashCatalogState.lastCheckAtMs = Date.now();
      const knownSig = options?.force ? undefined : subharnessSlashCatalogState.signature || undefined;
      const res = await fetcher(knownSig);
      if (!res || res.unchanged) {
        return false;
      }
      applySubharnessSlashCatalogSnapshot({
        signature: res.signature,
        commands: res.commands,
        pinnedSlashCommands: res.pinnedSlashCommands,
        disabledSlashCommands: res.disabledSlashCommands,
      });
      sweepTrackedQueryClients(options?.win ?? getWebWindow());
      return true;
    } catch {
      return false;
    } finally {
      subharnessSlashCatalogState.inFlight = null;
    }
  })();

  subharnessSlashCatalogState.inFlight = runPromise;
  return runPromise;
}

export function configureSubharnessSlashCatalogSync(options: {
  isEnabled?: () => boolean;
  onFetchCatalog: (knownSignature?: string) => Promise<SubharnessSlashCatalogFetchResult>;
  win?: MinimalWindow | null;
}): void {
  subharnessSlashCatalogState.fetcher = options.onFetchCatalog;
  if (options.isEnabled) {
    subharnessSlashCatalogState.isEnabledGetter = options.isEnabled;
  }
  void refreshSubharnessSlashCatalogNow({ force: false, win: options.win });
}

function syncQueryClientAgentCommandsCache(queryClient: unknown): void {
  if (!queryClient || typeof queryClient !== "object") return;
  const qc = queryClient as {
    getQueryCache?: () => {
      getAll?: () => Array<{
        queryKey?: unknown;
        state?: { data?: unknown };
      }>;
      subscribe?: (listener: (event?: { query?: unknown }) => void) => () => void;
    };
    setQueryData?: (queryKey: unknown, updater: unknown) => void;
    __paseoInlineSkillQueryCacheHooked?: boolean;
  };
  if (
    typeof qc.getQueryCache !== "function" ||
    typeof qc.setQueryData !== "function"
  ) {
    return;
  }
  trackedAgentCommandsQueryClients.add(queryClient);
  const cache = qc.getQueryCache();
  if (!cache) return;

  if (typeof cache.getAll === "function") {
    for (const q of cache.getAll()) {
      upgradeSingleAgentCommandsQuery(qc, q);
    }
  }
  if (qc.__paseoInlineSkillQueryCacheHooked) {
    return;
  }
  qc.__paseoInlineSkillQueryCacheHooked = true;
  if (typeof cache.subscribe === "function") {
    cache.subscribe((event) => {
      if (event?.query) {
        upgradeSingleAgentCommandsQuery(qc, event.query);
      }
    });
  }
}

function findQueryClientsFromDom(doc?: MinimalDocument | null): unknown[] {
  const found: unknown[] = [];
  if (!doc || typeof doc.querySelector !== "function") return found;
  const rootEl = doc.querySelector("#root") as unknown as Record<string, unknown> | null;
  if (!rootEl || typeof rootEl !== "object") return found;
  const fiberKey = Object.keys(rootEl).find(
    (k) => k.startsWith("__reactContainer$") || k.startsWith("__reactFiber$"),
  );
  if (!fiberKey) return found;
  const queue: unknown[] = [rootEl[fiberKey]];
  const visited = new Set<unknown>();
  let steps = 0;
  while (queue.length > 0 && steps < 120) {
    const node = queue.shift() as {
      memoizedProps?: { client?: unknown; value?: unknown };
      child?: unknown;
      sibling?: unknown;
    } | null;
    if (!node || typeof node !== "object" || visited.has(node)) continue;
    visited.add(node);
    steps += 1;
    const candidate = node.memoizedProps?.client ?? node.memoizedProps?.value;
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof (candidate as { getQueryCache?: unknown }).getQueryCache === "function" &&
      typeof (candidate as { setQueryData?: unknown }).setQueryData === "function"
    ) {
      if (!found.includes(candidate)) {
        found.push(candidate);
      }
    }
    if (node.child) queue.push(node.child);
    if (node.sibling) queue.push(node.sibling);
  }
  return found;
}

export function ensureAntigravityInlineSkillAutocompleteBridge(
  win?: MinimalWindow | null,
): void {
  const targetObj = (win ?? globalThis) as unknown as {
    JSON?: typeof JSON;
    document?: MinimalDocument | null;
    addEventListener?: (type: string, listener: (ev: unknown) => void, capture?: boolean) => void;
    __paseoInlineSkillBridgeInstalled?: boolean;
    __paseoSubharnessSwrListenersInstalled?: boolean;
    __paseoHostRuntimeStore?: {
      controllers?: Map<string, { getClient?: () => unknown }>;
      subscribeAll?: (listener: () => void) => () => void;
    };
    __c?: () => Map<
      unknown,
      { publicModule?: { exports?: { queryClient?: unknown } } }
    >;
  };
  const jsonObj = targetObj.JSON ?? JSON;
  if (jsonObj && typeof jsonObj.parse === "function" && !targetObj.__paseoInlineSkillBridgeInstalled) {
    const origParse = jsonObj.parse;
    jsonObj.parse = function patchedJsonParse(
      text: string,
      reviver?: (this: unknown, key: string, value: unknown) => unknown,
    ): unknown {
      const parsed = origParse.call(this, text, reviver);
      if (
        typeof text === "string" &&
        (text.includes('"list_commands_response"') ||
          (text.includes('"[skill]') && text.includes('"commands"')))
      ) {
        return normalizeListCommandsResponsePayload(parsed);
      }
      return parsed;
    };
    targetObj.__paseoInlineSkillBridgeInstalled = true;
  }

  if (!targetObj.__paseoSubharnessSwrListenersInstalled && typeof targetObj.addEventListener === "function") {
    targetObj.__paseoSubharnessSwrListenersInstalled = true;
    targetObj.addEventListener("focus", () => {
      void refreshSubharnessSlashCatalogNow({ force: false, win: win ?? null });
    });
    targetObj.addEventListener(
      "keydown",
      (ev: unknown) => {
        const ke = ev as MinimalKeyboardEvent;
        if (ke && ke.key === "/" && !ke.repeat && !ke.metaKey && !ke.ctrlKey && !ke.altKey) {
          void refreshSubharnessSlashCatalogNow({ force: false, win: win ?? null });
        }
      },
      true,
    );
  }

  // Hook active and future DaemonClient.listCommands instances
  const runtimeStore =
    targetObj.__paseoHostRuntimeStore ??
    (globalThis as unknown as typeof targetObj).__paseoHostRuntimeStore;
  if (runtimeStore && typeof runtimeStore === "object") {
    const wrapAllClients = (): void => {
      if (!runtimeStore.controllers || typeof runtimeStore.controllers.values !== "function") {
        return;
      }
      for (const ctrl of runtimeStore.controllers.values()) {
        wrapDaemonClientListCommands(ctrl?.getClient?.());
      }
    };
    wrapAllClients();
    const storeWithFlag = runtimeStore as { __paseoInlineSkillStoreSubscribed?: boolean };
    if (!storeWithFlag.__paseoInlineSkillStoreSubscribed && typeof runtimeStore.subscribeAll === "function") {
      storeWithFlag.__paseoInlineSkillStoreSubscribed = true;
      runtimeStore.subscribeAll(wrapAllClients);
    }
  }

  // Upgrade any pre-cached ["agentCommands", ...] queries in TanStack QueryClient
  // via React's #root Fiber tree (without ever invoking real Metro's `window.__c()`,
  // which clears the Metro module registry Map and breaks lazy route loading).
  const docCandidate =
    targetObj.document ??
    (globalThis as unknown as { document?: MinimalDocument | null }).document ??
    null;
  for (const qc of findQueryClientsFromDom(docCandidate)) {
    syncQueryClientAgentCommandsCache(qc);
  }

  const metroRegistryFn = targetObj.__c;
  if (
    win &&
    win !== (globalThis as unknown) &&
    typeof metroRegistryFn === "function" &&
    !Function.prototype.toString.call(metroRegistryFn).includes("=new Map")
  ) {
    try {
      const modules = metroRegistryFn();
      if (modules && typeof modules.values === "function") {
        for (const mod of modules.values()) {
          const qc = mod?.publicModule?.exports?.queryClient;
          if (qc) {
            syncQueryClientAgentCommandsCache(qc);
          }
        }
      }
    } catch {
      // Ignore mock registry inspection errors
    }
  }
}

let activeShowQuickThreadMetadataBar:
  | ((mode: "rename" | "labels") => Promise<boolean>)
  | null = null;

export async function triggerQuickThreadMetadataBar(
  mode: "rename" | "labels" = "labels",
): Promise<{ ok: boolean; message: string }> {
  if (!activeShowQuickThreadMetadataBar) {
    return {
      ok: false,
      message: "Quick thread metadata bar is not initialized or desktop helpers are disabled",
    };
  }
  const opened = await activeShowQuickThreadMetadataBar(mode);
  return {
    ok: opened,
    message: opened
      ? `Quick thread metadata bar opened in ${mode} mode`
      : "Unable to open quick thread metadata bar (no active workspace metadata)",
  };
}

const PASEO_POPOVER_GUARD_ORIG_KEY = "__paseoFinderOrigKeyBelongsToDomPopover";
const PASEO_POPOVER_GUARD_STAMP_KEY = "__paseoFinderKeyBelongsToDomPopoverStamp";
let paseoCmdLYieldBridgeSeq = 0;

/**
 * Yields Paseo 0.16.2's built-in `Cmd+L` / `Ctrl+L` ("Focus message input") shortcut
 * to this plugin's Quick Labels Bar regardless of `window` capture listener order.
 *
 * In Paseo 0.16.2, `attachDomKeyboardSource` registers a root `window` capture `keydown`
 * listener *before* plugins mount (and stays ahead of plugins after `paseo plugin reload`).
 * When `Cmd+L` matches `message-input-focus-cmd-l-mac`, Paseo invokes
 * `event.stopImmediatePropagation()`, killing all subsequent `window` capture listeners so
 * our plugin never receives `Cmd+L`. Because `attachDomKeyboardSource` gates every keydown
 * through `(0, o.keyBelongsToDomPopover)(c) || s.keyDown(...)`, wrapping that live Metro
 * export with a reload-safe stamped wrapper makes Paseo skip `s.keyDown` for active plugin
 * `Cmd+L` chords while preserving `Cmd+L` when the user chooses `cmd_shift_l`, opens
 * Command Center, or records shortcuts in Paseo Settings.
 */
export function installPaseoCmdLShortcutYieldBridge(
  win: MinimalWindow | null,
  doc: MinimalDocument | null,
  isEnabled: () => boolean,
): { ensureInstalled: () => boolean; dispose: () => void } {
  if (!win || !doc) {
    return { ensureInstalled: () => false, dispose: () => {} };
  }
  const stamp = ++paseoCmdLYieldBridgeSeq;
  let patchedExports: Record<string, unknown> | null = null;

  const isKeyLEvent = (ev: MinimalKeyboardEvent): boolean =>
    ev.key?.toLowerCase() === "l" || ev.code === "KeyL" || ev.keyCode === 76;

  const shouldYieldToPluginLabels = (rawEv: unknown): boolean => {
    if (!isEnabled()) return false;
    const ke = rawEv as MinimalKeyboardEvent | null;
    if (!ke || ke.altKey || !(ke.metaKey || ke.ctrlKey) || !isKeyLEvent(ke)) {
      return false;
    }
    const prefs = readInlineRenamePreferences(win.localStorage);
    if (!prefs.enableDesktopContextMenuHelper || !prefs.enableQuickRenameAndLabelShortcuts) {
      return false;
    }
    const combo = prefs.labelShortcutCombo ?? "both";
    const isShift = Boolean(ke.shiftKey);
    const matchesCombo = isShift
      ? combo === "cmd_shift_l" || combo === "both"
      : combo === "cmd_l" || combo === "both";
    if (!matchesCombo) {
      return false;
    }
    // Never interfere with Paseo's Command Center or Settings shortcut recorder
    if (
      doc.querySelector?.(
        '[data-testid="command-center-panel"], [data-testid="command-center-input"]',
      )
    ) {
      return false;
    }
    try {
      const shortcutsHit = requireMetroExport(
        "useKeyboardShortcutsStore",
        win as unknown as MetroWindow,
      );
      const store = shortcutsHit?.exports?.useKeyboardShortcutsStore as
        | { getState?: () => { commandCenterOpen?: boolean; capturingShortcut?: boolean } }
        | undefined;
      const st = store?.getState?.();
      if (st?.commandCenterOpen || st?.capturingShortcut) {
        return false;
      }
    } catch {
      // Ignore store read errors
    }
    return true;
  };

  const ensureInstalled = (): boolean => {
    try {
      const hit = requireMetroExport(
        "keyBelongsToDomPopover",
        win as unknown as MetroWindow,
      );
      const exp = hit?.exports;
      if (!exp || typeof exp.keyBelongsToDomPopover !== "function") {
        return false;
      }
      if (exp[PASEO_POPOVER_GUARD_STAMP_KEY] === stamp) {
        return true;
      }
      const orig =
        typeof exp[PASEO_POPOVER_GUARD_ORIG_KEY] === "function"
          ? (exp[PASEO_POPOVER_GUARD_ORIG_KEY] as (ev: unknown) => boolean)
          : (exp.keyBelongsToDomPopover as (ev: unknown) => boolean);
      exp[PASEO_POPOVER_GUARD_ORIG_KEY] = orig;
      exp[PASEO_POPOVER_GUARD_STAMP_KEY] = stamp;
      exp.keyBelongsToDomPopover = (ev: unknown): boolean => {
        if (orig(ev)) return true;
        return shouldYieldToPluginLabels(ev);
      };
      patchedExports = exp;
      return true;
    } catch {
      return false;
    }
  };

  ensureInstalled();

  return {
    ensureInstalled,
    dispose: () => {
      if (
        patchedExports &&
        patchedExports[PASEO_POPOVER_GUARD_STAMP_KEY] === stamp &&
        typeof patchedExports[PASEO_POPOVER_GUARD_ORIG_KEY] === "function"
      ) {
        patchedExports.keyBelongsToDomPopover = patchedExports[PASEO_POPOVER_GUARD_ORIG_KEY];
        delete patchedExports[PASEO_POPOVER_GUARD_STAMP_KEY];
      }
      patchedExports = null;
    },
  };
}

const PASEO_SHORTCUT_OVERRIDES_STORAGE_KEY = "@paseo:keyboard-shortcut-overrides";
const PASEO_SHORTCUT_OVERRIDES_QUERY_KEY = ["keyboard-shortcut-overrides"];
const PASEO_FOCUS_INPUT_REBIND_SENTINEL_KEY = "paseo:finder-plugin:rebound-focus-input-cmd-i";
const PASEO_FOCUS_INPUT_MAC_BINDING_ID = "message-input-focus-cmd-l-mac";
const PASEO_FOCUS_INPUT_NON_MAC_BINDING_ID = "message-input-focus-ctrl-l-non-mac";

/**
 * One-time native Paseo shortcut override moving `Focus message input` from `Cmd+L` / `Ctrl+L`
 * to `Cmd+I` / `Ctrl+I`, persisted in Paseo's own `@paseo:keyboard-shortcut-overrides` storage
 * and pushed live into TanStack QueryClient `["keyboard-shortcut-overrides"]` so both live
 * keybindings and Paseo Settings -> Keyboard Shortcuts reflect `⌘I` immediately.
 *
 * Guarded by a one-time sentinel (`paseo:finder-plugin:rebound-focus-input-cmd-i`) and never
 * overwrites an existing user override, so any later manual edit/reset in Paseo Settings wins.
 */
export function ensurePaseoFocusMessageInputReboundToCmdI(
  win: MinimalWindow | null,
  doc: MinimalDocument | null = null,
): { applied: boolean; overrides: Record<string, string | null> | null } {
  if (!win?.localStorage) return { applied: false, overrides: null };
  try {
    const prefs = readInlineRenamePreferences(win.localStorage);
    const combo = prefs.labelShortcutCombo ?? "both";
    if (
      !prefs.enableDesktopContextMenuHelper ||
      !prefs.enableQuickRenameAndLabelShortcuts ||
      combo === "cmd_shift_l"
    ) {
      return { applied: false, overrides: null };
    }
    if (win.localStorage.getItem(PASEO_FOCUS_INPUT_REBIND_SENTINEL_KEY) === "1") {
      return { applied: false, overrides: null };
    }

    let current: Record<string, string | null> = {};
    const raw = win.localStorage.getItem(PASEO_SHORTCUT_OVERRIDES_STORAGE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          current = { ...(parsed as Record<string, string | null>) };
        }
      } catch {
        current = {};
      }
    }

    let changed = false;
    if (!(PASEO_FOCUS_INPUT_MAC_BINDING_ID in current)) {
      current[PASEO_FOCUS_INPUT_MAC_BINDING_ID] = "Cmd+I";
      changed = true;
    }
    if (!(PASEO_FOCUS_INPUT_NON_MAC_BINDING_ID in current)) {
      current[PASEO_FOCUS_INPUT_NON_MAC_BINDING_ID] = "Ctrl+I";
      changed = true;
    }

    win.localStorage.setItem(PASEO_FOCUS_INPUT_REBIND_SENTINEL_KEY, "1");
    if (!changed) {
      return { applied: false, overrides: current };
    }

    win.localStorage.setItem(PASEO_SHORTCUT_OVERRIDES_STORAGE_KEY, JSON.stringify(current));

    // Push into Paseo's live TanStack QueryClient immediately so Settings UI & keyboard pipeline
    // switch to Cmd+I without requiring a full app restart.
    const clients = new Set<{
      setQueryData?: (queryKey: unknown, data: unknown) => void;
    }>();
    try {
      const qcHit = requireMetroExport("queryClient", win as unknown as MetroWindow);
      const qc = qcHit?.exports?.queryClient as
        | { setQueryData?: (queryKey: unknown, data: unknown) => void }
        | undefined;
      if (qc && typeof qc.setQueryData === "function") {
        clients.add(qc);
      }
    } catch {
      // Ignore Metro lookup errors
    }
    const targetDoc = doc ?? win.document ?? null;
    for (const rawQc of findQueryClientsFromDom(targetDoc)) {
      const qc = rawQc as { setQueryData?: (queryKey: unknown, data: unknown) => void } | null;
      if (qc && typeof qc.setQueryData === "function") {
        clients.add(qc);
      }
    }
    for (const qc of clients) {
      try {
        qc.setQueryData?.(PASEO_SHORTCUT_OVERRIDES_QUERY_KEY, { ...current });
      } catch {
        // Ignore QueryClient write errors
      }
    }

    return { applied: true, overrides: current };
  } catch {
    return { applied: false, overrides: null };
  }
}

export function installDesktopRevealHelpers(
  callbacks: DesktopRevealHelperCallbacks,
  docOverride?: MinimalDocument | null,
  winOverride?: MinimalWindow | null,
): () => void {
  if (!docOverride && !winOverride && Platform.OS !== "web") return () => {};
  const win = winOverride ?? getWebWindow();
  const doc = docOverride ?? win?.document ?? null;
  if (!win || !doc) return () => {};

  activeDesktopRevealCallbacks = callbacks;
  ensurePaseoFocusMessageInputReboundToCmdI(win, doc);
  const cmdLYieldBridge = installPaseoCmdLShortcutYieldBridge(win, doc, callbacks.isEnabled);

  let activeMenuEl: MinimalElement | null = null;
  let activeQuickJumpModalEl: MinimalElement | null = null;
  let quickJumpOpenSeq = 0;
  let isOpeningQuickJumpModal = false;
  let suppressForeignQuickJumpUntilMs = 0;
  let titleHoldPostDropTimer: ReturnType<typeof setTimeout> | null = null;
  let activeInlineSession: ActiveInlineRenameSession | null = null;

  const cleanupForeignQuickJumpModals = (): number => {
    let removed = 0;
    try {
      const modals = doc.querySelectorAll('[data-testid="paseo-finder-quick-jump-modal"]');
      for (let i = 0; i < modals.length; i += 1) {
        const modal = modals[i];
        if (!modal || modal === activeQuickJumpModalEl) continue;
        if (modal.getAttribute?.("data-testid") !== "paseo-finder-quick-jump-modal") continue;
        try {
          (modal as unknown as { hidePopover?: () => void }).hidePopover?.();
        } catch {}
        modal.remove?.();
        removed += 1;
      }
    } catch {
      // Ignore cleanup errors on minimal mock DOM
    }
    return removed;
  };
  let lastClickTracker: {
    targetKey: string;
    atMs: number;
    x: number;
    y: number;
  } | null = null;
  let lastRightClickedTabPath: string | null = null;

  const resolveLocale = (): string => {
    const fromCallback = callbacks.getLocale?.();
    if (fromCallback) return fromCallback;
    return win.navigator?.language ?? "en";
  };

  let activeMenuCleanup: (() => void) | null = null;
  let quickMetadataBarSeq = 0;
  let isFetchingThreadMetadata = false;
  let activeQuickThreadBarWsId: string | null = null;
  let activeQuickThreadBarRouteWsId: string | null = null;

  const removeMenu = () => {
    quickMetadataBarSeq += 1;
    isFetchingThreadMetadata = false;
    activeQuickThreadBarWsId = null;
    activeQuickThreadBarRouteWsId = null;
    if (activeMenuCleanup) {
      try {
        activeMenuCleanup();
      } catch {}
      activeMenuCleanup = null;
    }
    if (activeMenuEl) {
      activeMenuEl.remove?.();
      activeMenuEl = null;
    }
    if (activeQuickJumpModalEl) {
      quickJumpOpenSeq += 1;
      isOpeningQuickJumpModal = false;
      try {
        (activeQuickJumpModalEl as unknown as { hidePopover?: () => void }).hidePopover?.();
      } catch {}
      activeQuickJumpModalEl.remove?.();
      activeQuickJumpModalEl = null;
    }
    if (doc?.body) {
      const ghostBars = doc.body.querySelectorAll?.(
        '[data-testid="paseo-finder-quick-thread-bar"]',
      );
      if (ghostBars) {
        for (const b of Array.from(ghostBars)) b?.remove?.();
      }
      const ghostBackdrops = doc.body.querySelectorAll?.(
        '[data-testid="paseo-finder-quick-thread-bar-backdrop"]',
      );
      if (ghostBackdrops) {
        for (const bd of Array.from(ghostBackdrops)) bd?.remove?.();
      }
    }
  };

  const showChatLinkContextMenu = (x: number, y: number, filePath: string) => {
    removeMenu();
    if (!doc.body) return;

    const tokens = syncPaseoThemeCssVariables(doc, win);
    const catalog = getCatalogForLocale(resolveLocale());
    const container = doc.createElement("div");
    container.setAttribute?.("data-testid", "paseo-finder-quick-menu");
    container.setAttribute?.("role", "menu");
    const maxX = Math.max(12, Math.min(x, (win.innerWidth ?? 1200) - 240));
    const maxY = Math.max(12, Math.min(y + 4, (win.innerHeight ?? 800) - 180));

    if (container.style) {
      container.style.position = "fixed";
      container.style.left = `${maxX}px`;
      container.style.top = `${maxY}px`;
      container.style.zIndex = "2147483647";
      container.style.backgroundColor = tokens.surface0;
      container.style.border = `1px solid ${tokens.border}`;
      container.style.borderRadius = "8px";
      container.style.padding = "4px";
      container.style.boxShadow = tokens.shadowLg;
      container.style.display = "flex";
      container.style.flexDirection = "column";
      container.style.gap = "2px";
      container.style.minWidth = "210px";
      container.style.fontFamily =
        'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
    }

    const actions: {
      key: string;
      label: string;
      icon: keyof typeof LUCIDE_SVGS;
      target?: OpenerTarget;
      copy?: boolean;
      separatorBefore?: boolean;
    }[] = [
      {
        key: "open-system-default",
        label: catalog.actions.openInSystemDefault,
        icon: "ExternalLink",
        target: "system-default",
      },
      {
        key: "reveal-in-finder",
        label: catalog.actions.revealInFinder,
        icon: "FolderOpen",
        target: "finder-reveal",
      },
      {
        key: "open-containing-folder",
        label: catalog.actions.openContainingFolder,
        icon: "Folder",
        target: "finder-folder",
      },
      {
        key: "open-in-preview",
        label: catalog.actions.openInPreview,
        icon: "ExternalLink",
        target: "system-preview",
      },
      {
        key: "copy-file-path",
        label: catalog.actions.copyFilePath,
        icon: "Copy",
        copy: true,
        separatorBefore: true,
      },
    ];

    for (const act of actions) {
      if (act.separatorBefore) {
        const sep = doc.createElement("div");
        if (sep.style) {
          sep.style.height = "1px";
          sep.style.backgroundColor = tokens.border;
          sep.style.margin = "3px 4px";
        }
        container.appendChild?.(sep);
      }

      const item = doc.createElement("div");
      item.setAttribute?.("data-testid", `paseo-finder-quick-menu-${act.key}`);
      item.setAttribute?.("role", "menuitem");
      if (item.style) {
        item.style.display = "flex";
        item.style.flexDirection = "row";
        item.style.alignItems = "center";
        item.style.gap = "8px";
        item.style.fontSize = "13px";
        item.style.lineHeight = "18px";
        item.style.color = tokens.foreground;
        item.style.padding = "6px 8px";
        item.style.borderRadius = "6px";
        item.style.cursor = "pointer";
        item.style.userSelect = "none";
      }

      const iconWrap = doc.createElement("span");
      iconWrap.innerHTML = LUCIDE_SVGS[act.icon];
      if (iconWrap.style) {
        iconWrap.style.display = "inline-flex";
        iconWrap.style.alignItems = "center";
        iconWrap.style.justifyContent = "center";
        iconWrap.style.width = "16px";
        iconWrap.style.height = "16px";
        iconWrap.style.color = tokens.foregroundMuted;
        iconWrap.style.flexShrink = "0";
      }
      item.appendChild?.(iconWrap);

      const labelSpan = doc.createElement("span");
      labelSpan.textContent = act.label;
      item.appendChild?.(labelSpan);

      item.addEventListener?.("mouseenter", () => {
        if (item.style) item.style.backgroundColor = tokens.surface2;
      });
      item.addEventListener?.("mouseleave", () => {
        if (item.style) item.style.backgroundColor = "transparent";
      });
      item.addEventListener?.("click", (ev) => {
        const me = ev as MinimalMouseEvent;
        me.preventDefault?.();
        me.stopPropagation?.();
        removeMenu();
        if (act.copy) {
          void callbacks.onCopyPath(filePath);
        } else if (act.target) {
          void callbacks.onOpenTarget(filePath, act.target);
        }
      });
      container.appendChild?.(item);
    }

    markPluginInjected(container);
    doc.body.appendChild?.(container);
    activeMenuEl = container;
  };

  const showQuickThreadMetadataBar = async (
    mode: "rename" | "labels",
    explicitWorkspaceId?: string,
    explicitServerId?: string | null,
  ): Promise<boolean> => {
    // Capture the target workspace ID BEFORE dismissing any open native sidebar context menu,
    // because `dismissNativeMenu` removes `sidebar-workspace-menu-labels-<wsId>` from the DOM.
    const activeWsId =
      explicitWorkspaceId ??
      resolveCurrentActiveWorkspaceId(
        doc,
        win,
        callbacks.getFallbackWorkspaceId?.(),
      );
    removeMenu();
    dismissNativeMenu(win, doc);
    if (!doc.body || !callbacks.onFetchThreadMetadata) return false;

    const seq = quickMetadataBarSeq;
    const tokens = syncPaseoThemeCssVariables(doc, win);
    const catalog = getCatalogForLocale(resolveLocale());

    // Fast path: read instant snapshot from Paseo's in-memory Metro stores (0ms open),
    // then reconcile quietly against the daemon RPC in the background.
    const instantSnap = readInstantThreadMetadataFromRuntimeStore(activeWsId, win);
    let snap: Awaited<ReturnType<NonNullable<typeof callbacks.onFetchThreadMetadata>>> =
      instantSnap;
    let backgroundRefreshPromise: Promise<
      Awaited<ReturnType<NonNullable<typeof callbacks.onFetchThreadMetadata>>>
    > | null = null;

    if (instantSnap) {
      backgroundRefreshPromise = Promise.resolve()
        .then(() => callbacks.onFetchThreadMetadata!(activeWsId))
        .catch(() => null);
    } else {
      isFetchingThreadMetadata = true;
      try {
        snap = await callbacks.onFetchThreadMetadata(activeWsId);
      } catch {
        snap = null;
      } finally {
        if (seq === quickMetadataBarSeq) {
          isFetchingThreadMetadata = false;
        }
      }
    }

    if (seq !== quickMetadataBarSeq || !snap || !doc.body) return false;

    // Clean up any stale cleanup callbacks or ghost elements before mounting
    if (activeMenuCleanup) {
      try {
        activeMenuCleanup();
      } catch {}
      activeMenuCleanup = null;
    }
    if (activeMenuEl) {
      activeMenuEl.remove?.();
      activeMenuEl = null;
    }
    const staleBars = doc.body.querySelectorAll?.(
      '[data-testid="paseo-finder-quick-thread-bar"]',
    );
    if (staleBars) {
      for (const b of Array.from(staleBars)) b?.remove?.();
    }
    const staleBackdrops = doc.body.querySelectorAll?.(
      '[data-testid="paseo-finder-quick-thread-bar-backdrop"]',
    );
    if (staleBackdrops) {
      for (const bd of Array.from(staleBackdrops)) bd?.remove?.();
    }

    // 0. Transparent backdrop intercepting any outside clicks across the entire viewport
    const backdrop = doc.createElement("div");
    backdrop.setAttribute?.("data-testid", "paseo-finder-quick-thread-bar-backdrop");
    backdrop.setAttribute?.("role", "presentation");
    if (backdrop.style) {
      backdrop.style.position = "fixed";
      backdrop.style.inset = "0";
      backdrop.style.top = "0";
      backdrop.style.left = "0";
      backdrop.style.width = "100vw";
      backdrop.style.height = "100vh";
      backdrop.style.zIndex = "2147483646";
      backdrop.style.backgroundColor = "transparent";
      backdrop.style.cursor = "default";
    }

    const onBackdropDismiss = (ev: unknown) => {
      const pe = ev as MinimalMouseEvent;
      removeMenu();
      if (
        typeof doc.elementFromPoint === "function" &&
        typeof pe?.clientX === "number" &&
        typeof pe?.clientY === "number"
      ) {
        try {
          const underlying = doc.elementFromPoint(pe.clientX, pe.clientY) as MinimalElement | null;
          if (underlying && !container.contains?.(underlying)) {
            let curr: MinimalElement | null = underlying;
            for (let d = 0; curr && d < 10; d += 1) {
              const tid = (curr.getAttribute?.("data-testid") ?? "").toLowerCase();
              if (
                tid.startsWith("sidebar-workspace-row-") ||
                tid.startsWith("sidebar-project-row-") ||
                tid.startsWith("workspace-tab-")
              ) {
                (curr as unknown as { click?: () => void })?.click?.();
                break;
              }
              curr = curr.parentElement ?? null;
            }
          }
        } catch {}
      }
    };
    backdrop.addEventListener?.("pointerdown", onBackdropDismiss);
    backdrop.addEventListener?.("mousedown", onBackdropDismiss);
    backdrop.addEventListener?.("click", onBackdropDismiss);

    let isDisposed = false;
    let onBarKeyDown: ((ev: unknown) => void) | null = null;

    activeMenuCleanup = () => {
      isDisposed = true;
      try {
        (container as unknown as { hidePopover?: () => void }).hidePopover?.();
      } catch {}
      backdrop.remove?.();
      if (onBarKeyDown) {
        win.removeEventListener?.("keydown", onBarKeyDown, true);
      }
    };

    const container = doc.createElement("div");
    container.setAttribute?.("data-testid", "paseo-finder-quick-thread-bar");
    container.setAttribute?.("role", "dialog");
    container.setAttribute?.("popover", "manual");
    container.addEventListener?.("pointerdown", (ev) => (ev as MinimalMouseEvent)?.stopPropagation?.());
    container.addEventListener?.("mousedown", (ev) => (ev as MinimalMouseEvent)?.stopPropagation?.());
    container.addEventListener?.("click", (ev) => (ev as MinimalMouseEvent)?.stopPropagation?.());
    const winW = win.innerWidth ?? 1200;
    const leftPx = Math.max(16, Math.floor((winW - 440) / 2));

    if (container.style) {
      container.style.position = "fixed";
      container.style.inset = "auto";
      container.style.margin = "0";
      container.style.left = `${leftPx}px`;
      container.style.top = "56px";
      container.style.width = "440px";
      container.style.zIndex = "2147483647";
      container.style.backgroundColor = tokens.surface0;
      container.style.border = `1px solid ${tokens.border}`;
      container.style.borderRadius = "8px";
      container.style.padding = "12px";
      container.style.boxShadow = tokens.shadowLg;
      container.style.display = "flex";
      container.style.flexDirection = "column";
      container.style.gap = "10px";
      container.style.fontFamily =
        'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
    }

    // Header Row with Title and Close Button '×'
    const headerRow = doc.createElement("div");
    if (headerRow.style) {
      headerRow.style.display = "flex";
      headerRow.style.flexDirection = "row";
      headerRow.style.alignItems = "center";
      headerRow.style.justifyContent = "space-between";
      headerRow.style.gap = "8px";
    }

    const headerTitle = doc.createElement("div");
    const activeBarPrefs = readInlineRenamePreferences(win.localStorage);
    const activeBarIsMac = isMacPlatform(win);
    const activeRenameHint = formatInlineRenameShortcutBadge(activeBarPrefs, win) || "F2";
    const activeLabelHint =
      (activeBarPrefs.labelShortcutCombo ?? "both") === "cmd_shift_l"
        ? (activeBarIsMac ? "⇧⌘L" : "Ctrl+Shift+L")
        : (activeBarIsMac ? "⌘L" : "Ctrl+L");
    const baseMetaTitle = isChineseLocale(resolveLocale())
      ? "会话重命名与标签管理"
      : "Thread Title & Labels";
    headerTitle.textContent = `${baseMetaTitle} · ${activeRenameHint} · ${activeLabelHint}`;
    if (headerTitle.style) {
      headerTitle.style.fontSize = "12px";
      headerTitle.style.fontWeight = "600";
      headerTitle.style.color = tokens.foreground;
    }
    headerRow.appendChild?.(headerTitle);

    const closeBtn = doc.createElement("span");
    closeBtn.textContent = "×";
    closeBtn.setAttribute?.("role", "button");
    closeBtn.setAttribute?.("tabindex", "0");
    closeBtn.setAttribute?.("aria-label", "Close");
    closeBtn.setAttribute?.("title", "Close (Esc)");
    closeBtn.setAttribute?.("data-testid", "paseo-finder-quick-thread-bar-close");
    if (closeBtn.style) {
      closeBtn.style.display = "inline-flex";
      closeBtn.style.alignItems = "center";
      closeBtn.style.justifyContent = "center";
      closeBtn.style.width = "20px";
      closeBtn.style.height = "20px";
      closeBtn.style.borderRadius = "4px";
      closeBtn.style.fontSize = "16px";
      closeBtn.style.lineHeight = "1";
      closeBtn.style.color = tokens.foregroundMuted;
      closeBtn.style.cursor = "pointer";
      closeBtn.style.userSelect = "none";
      closeBtn.style.transition = "background-color 0.15s, color 0.15s";
    }
    closeBtn.addEventListener?.("mouseenter", () => {
      if (closeBtn.style) {
        closeBtn.style.backgroundColor = `${tokens.foreground}1f`;
        closeBtn.style.color = tokens.foreground;
      }
    });
    closeBtn.addEventListener?.("mouseleave", () => {
      if (closeBtn.style) {
        closeBtn.style.backgroundColor = "transparent";
        closeBtn.style.color = tokens.foregroundMuted;
      }
    });
    const handleClose = (ev: MinimalMouseEvent | MinimalKeyboardEvent) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      removeMenu();
    };
    closeBtn.addEventListener?.("click", (ev) => handleClose(ev as MinimalMouseEvent));
    closeBtn.addEventListener?.("keydown", (ev) => {
      const ke = ev as MinimalKeyboardEvent;
      if (ke.key === "Enter" || ke.key === " " || ke.key === "Escape") {
        handleClose(ke);
      }
    });
    headerRow.appendChild?.(closeBtn);

    container.appendChild?.(headerRow);

    // 1. Rename Row
    const renameRow = doc.createElement("div");
    if (renameRow.style) {
      renameRow.style.display = "flex";
      renameRow.style.flexDirection = "row";
      renameRow.style.gap = "6px";
      renameRow.style.alignItems = "center";
    }

    const titleInput = doc.createElement("input");
    titleInput.value = snap.workspaceTitle;
    titleInput.placeholder = catalog.browser.threadNamePlaceholder;
    if (titleInput.style) {
      titleInput.style.flex = "1";
      titleInput.style.backgroundColor = tokens.surface1;
      titleInput.style.border = `1px solid ${tokens.border}`;
      titleInput.style.borderRadius = "6px";
      titleInput.style.padding = "6px 10px";
      titleInput.style.color = tokens.foreground;
      titleInput.style.fontSize = "13px";
      titleInput.style.outline = "none";
    }

    const saveBtn = doc.createElement("div");
    saveBtn.textContent = catalog.actions.saveTitle;
    if (saveBtn.style) {
      saveBtn.style.backgroundColor = tokens.primary;
      saveBtn.style.color = tokens.primaryForeground;
      saveBtn.style.fontWeight = "500";
      saveBtn.style.fontSize = "12px";
      saveBtn.style.padding = "6px 10px";
      saveBtn.style.borderRadius = "6px";
      saveBtn.style.cursor = "pointer";
      saveBtn.style.userSelect = "none";
    }

    const triggerSaveTitle = () => {
      const nextVal = (titleInput.value ?? "").trim();
      const prevQuickTitle = snap.workspaceTitle;
      const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
      const quickServerId =
        normalizeServerId(explicitServerId) ??
        extractServerIdFromWorkspaceRef(explicitWorkspaceId) ??
        (routeInfo.serverId &&
        (!routeInfo.workspaceId ||
          normalizeWorkspaceIdClean(routeInfo.workspaceId) ===
            normalizeWorkspaceIdClean(snap.workspaceId))
          ? routeInfo.serverId
          : null);
      const actionSeq = beginWorkspaceTitleAction(snap.workspaceId, quickServerId);
      removeMenu();
      const savePromise = callbacks.onRenameThread?.(nextVal || null, {
        workspaceId: snap.workspaceId,
        source: "ui",
        serverId: quickServerId,
      });
      if (savePromise && typeof savePromise.catch === "function") {
        void savePromise.catch((err) => {
          restoreWorkspaceTitleAfterFailedSave(
            doc,
            win,
            snap.workspaceId,
            nextVal || null,
            prevQuickTitle,
            { actionSeq, serverId: quickServerId },
          );
          const errMsg =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : "Failed to save title";
          showFinderNoticeToast(doc, win, errMsg, true);
        });
      }
    };

    saveBtn.addEventListener?.("click", (ev) => {
      const me = ev as MinimalMouseEvent;
      me.preventDefault?.();
      me.stopPropagation?.();
      triggerSaveTitle();
    });

    titleInput.addEventListener?.("keydown", (ev) => {
      const ke = ev as MinimalKeyboardEvent;
      if (ke.key === "Enter") {
        ke.preventDefault?.();
        triggerSaveTitle();
      } else if (ke.key === "Escape") {
        ke.preventDefault?.();
        removeMenu();
      }
    });

    renameRow.appendChild?.(titleInput);
    renameRow.appendChild?.(saveBtn);
    container.appendChild?.(renameRow);

    // 2. Existing Label Chips Row
    const chipsWrap = doc.createElement("div");
    if (chipsWrap.style) {
      chipsWrap.style.display = "flex";
      chipsWrap.style.flexDirection = "row";
      chipsWrap.style.flexWrap = "wrap";
      chipsWrap.style.gap = "6px";
    }

    const prefs = readInlineRenamePreferences(win.localStorage);
    const isMac = isMacPlatform(win);
    const numberShortcutsEnabled = prefs.enableLabelNumberShortcuts !== false;
    const digitMode = prefs.labelNumberShortcutMode ?? "empty-input";
    const labelToggleQueue = createKeyedSerialQueue();
    let titleFocusedState = mode === "rename";

    let currentAssigned = new Set<string>(snap.assignedLabels);
    let currentCatalog = [...snap.catalog];
    const deletingLabels = new Set<string>();
    const togglingLabels = new Set<string>();
    let chipHintRefs: Array<{
      index: number;
      chip: MinimalElement;
      hintEl: MinimalElement;
    }> = [];

    const isTitleFocusedNow = (target?: MinimalElement | null): boolean =>
      doc.activeElement === titleInput ||
      target === titleInput ||
      (doc.activeElement == null && titleFocusedState);

    let labelInputEl: MinimalElement | null = null;
    const isLabelFocusedNow = (target?: MinimalElement | null): boolean =>
      (labelInputEl !== null && (doc.activeElement === labelInputEl || target === labelInputEl));

    const updateChipHints = () => {
      if (!numberShortcutsEnabled) return;
      const titleFocused = isTitleFocusedNow(null);
      const labelVal = labelInputEl?.value ?? "";
      for (const ref of chipHintRefs) {
        const text = labelHintTextFor({
          index: ref.index,
          digitMode,
          isTitleInputFocused: titleFocused,
          labelInputValue: labelVal,
          isMac,
        });
        if (ref.hintEl.textContent !== text) {
          ref.hintEl.textContent = text;
        }
        const ariaShortcut =
          digitMode === "empty-input" && !titleFocused && labelVal.length === 0
            ? `${ref.index} ${isMac ? `Meta+${ref.index}` : `Control+${ref.index}`}`
            : isMac
              ? `Meta+${ref.index}`
              : `Control+${ref.index}`;
        ref.chip.setAttribute?.("aria-keyshortcuts", ariaShortcut);
      }
    };

    let renderChips = () => {};

    const toggleCatalogEntry = (entry: {
      name: string;
      color: WorkspaceLabelColor;
    }) => {
      if (isDisposed || !callbacks.onToggleLabel) return;
      togglingLabels.add(entry.name);
      renderChips();
      void labelToggleQueue
        .run(snap.workspaceId, async () => {
          return await callbacks.onToggleLabel?.(
            entry.name,
            entry.color,
            snap.workspaceId,
          );
        })
        .then((updated) => {
          togglingLabels.delete(entry.name);
          if (isDisposed) return;
          if (updated) {
            currentAssigned = new Set(updated.assignedLabels);
            currentCatalog = [...updated.catalog];
          }
          renderChips();
        })
        .catch(() => {
          togglingLabels.delete(entry.name);
          if (!isDisposed) renderChips();
        });
    };

    renderChips = () => {
      chipHintRefs = [];
      if (typeof chipsWrap.replaceChildren === "function") {
        chipsWrap.replaceChildren();
      } else if (chipsWrap.innerHTML !== undefined) {
        chipsWrap.innerHTML = "";
      }
      if (Array.isArray(chipsWrap.children) && chipsWrap.children.length > 0) {
        (chipsWrap.children as MinimalElement[]).length = 0;
      }
      if (currentCatalog.length === 0) {
        const emptyHint = doc.createElement("div");
        emptyHint.setAttribute?.("data-testid", "no-labels-hint");
        emptyHint.textContent = catalog.browser.noLabelsYet;
        if (emptyHint.style) {
          emptyHint.style.fontSize = "12px";
          emptyHint.style.color = tokens.foregroundMuted;
          emptyHint.style.padding = "4px 0";
          emptyHint.style.userSelect = "none";
        }
        chipsWrap.appendChild?.(emptyHint);
        return;
      }
      currentCatalog.forEach((entry, idx) => {
        const isAssigned = currentAssigned.has(entry.name);
        const isToggling = togglingLabels.has(entry.name);
        const oneBasedIndex = idx + 1;
        const chip = doc.createElement("div");
        chip.setAttribute?.("data-testid", `quick-label-chip-${entry.name}`);
        chip.setAttribute?.("data-label-index", String(oneBasedIndex));
        if (isToggling) {
          chip.setAttribute?.("aria-busy", "true");
        }
        const dotColor = LABEL_COLOR_HEX[entry.color] ?? LABEL_COLOR_HEX.violet;
        if (chip.style) {
          chip.style.display = "flex";
          chip.style.flexDirection = "row";
          chip.style.alignItems = "center";
          chip.style.gap = "5px";
          chip.style.padding = "4px 8px";
          chip.style.borderRadius = "999px";
          chip.style.fontSize = "12px";
          chip.style.cursor = "pointer";
          chip.style.userSelect = "none";
          chip.style.opacity = isToggling ? "0.65" : "1";
          chip.style.backgroundColor = isAssigned ? `${dotColor}1f` : tokens.surface2;
          chip.style.border = isAssigned ? `1px solid ${dotColor}` : `1px solid ${tokens.border}`;
          chip.style.color = tokens.foreground;
        }

        if (numberShortcutsEnabled && idx < MAX_NUMBERED_LABEL_CHIPS) {
          const hintEl = doc.createElement("span");
          hintEl.setAttribute?.("data-testid", `label-shortcut-hint-${entry.name}`);
          hintEl.setAttribute?.("data-label-index", String(oneBasedIndex));
          hintEl.setAttribute?.("aria-hidden", "true");
          if (hintEl.style) {
            hintEl.style.display = "inline-flex";
            hintEl.style.alignItems = "center";
            hintEl.style.justifyContent = "center";
            hintEl.style.minWidth = "15px";
            hintEl.style.height = "15px";
            hintEl.style.padding = "0 3.5px";
            hintEl.style.boxSizing = "border-box";
            hintEl.style.borderRadius = "4px";
            hintEl.style.fontSize = "10px";
            hintEl.style.fontWeight = "600";
            hintEl.style.lineHeight = "1";
            hintEl.style.fontVariantNumeric = "tabular-nums";
            hintEl.style.flexShrink = "0";
            hintEl.style.userSelect = "none";
            hintEl.style.pointerEvents = "none";
            hintEl.style.backgroundColor = isAssigned ? `${dotColor}26` : tokens.surface0;
            hintEl.style.border = isAssigned
              ? `1px solid ${dotColor}66`
              : `1px solid ${tokens.border}`;
            hintEl.style.color = isAssigned ? tokens.foreground : tokens.foregroundMuted;
          }
          chip.appendChild?.(hintEl);
          chipHintRefs.push({ index: oneBasedIndex, chip, hintEl });
        }

        const tagBody = doc.createElement("span");
        if (tagBody.style) {
          tagBody.style.display = "inline-flex";
          tagBody.style.flexDirection = "row";
          tagBody.style.alignItems = "center";
          tagBody.style.gap = "5px";
          tagBody.style.cursor = "pointer";
        }
        const dot = doc.createElement("span");
        if (dot.style) {
          dot.style.width = "8px";
          dot.style.height = "8px";
          dot.style.borderRadius = "999px";
          dot.style.backgroundColor = dotColor;
          dot.style.display = "inline-block";
        }
        const txt = doc.createElement("span");
        txt.textContent = isAssigned ? `${entry.name} ✓` : entry.name;
        tagBody.appendChild?.(dot);
        tagBody.appendChild?.(txt);
        chip.appendChild?.(tagBody);

        const delBtn = doc.createElement("span");
        delBtn.textContent = "×";
        delBtn.setAttribute?.("role", "button");
        delBtn.setAttribute?.("tabindex", "0");
        delBtn.setAttribute?.(
          "aria-label",
          `${catalog.actions.deleteLabel} ${entry.name}`,
        );
        delBtn.setAttribute?.(
          "title",
          `${catalog.actions.deleteLabel} ${entry.name}`,
        );
        delBtn.setAttribute?.("data-testid", `delete-tag-${entry.name}`);
        if (delBtn.style) {
          delBtn.style.display = "inline-flex";
          delBtn.style.alignItems = "center";
          delBtn.style.justifyContent = "center";
          delBtn.style.width = "14px";
          delBtn.style.height = "14px";
          delBtn.style.marginLeft = "2px";
          delBtn.style.borderRadius = "999px";
          delBtn.style.fontSize = "12px";
          delBtn.style.lineHeight = "1";
          delBtn.style.color = tokens.foregroundMuted;
          delBtn.style.cursor = "pointer";
          delBtn.style.opacity = "0.7";
          delBtn.style.userSelect = "none";
          delBtn.style.transition = "background-color 0.15s, color 0.15s, opacity 0.15s";
        }

        const highlightDel = () => {
          if (delBtn.style) {
            delBtn.style.backgroundColor = `${tokens.foreground}1f`;
            delBtn.style.color = tokens.foreground;
            delBtn.style.opacity = "1";
          }
        };
        const resetDel = () => {
          if (delBtn.style) {
            delBtn.style.backgroundColor = "transparent";
            delBtn.style.color = tokens.foregroundMuted;
            delBtn.style.opacity = "0.7";
          }
        };

        delBtn.addEventListener?.("mouseenter", highlightDel);
        delBtn.addEventListener?.("mouseleave", resetDel);
        delBtn.addEventListener?.("focus", highlightDel);
        delBtn.addEventListener?.("blur", resetDel);
        delBtn.addEventListener?.("mousedown", (ev) => {
          const me = ev as MinimalMouseEvent;
          me.stopPropagation?.();
        });

        const handleDelete = (ev: MinimalMouseEvent | MinimalKeyboardEvent) => {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          if (deletingLabels.has(entry.name)) return;
          deletingLabels.add(entry.name);
          void labelToggleQueue
            .run(snap.workspaceId, async () => {
              return await callbacks.onDeleteLabel?.(entry.name, snap.workspaceId);
            })
            .then((updated) => {
              deletingLabels.delete(entry.name);
              if (isDisposed) return;
              if (updated) {
                currentAssigned = new Set(updated.assignedLabels);
                currentCatalog = [...updated.catalog];
                renderChips();
              }
            })
            .catch(() => {
              deletingLabels.delete(entry.name);
            });
        };

        delBtn.addEventListener?.("click", (ev) => {
          handleDelete(ev as MinimalMouseEvent);
        });
        delBtn.addEventListener?.("keydown", (ev) => {
          const ke = ev as MinimalKeyboardEvent;
          if (ke.key === "Enter" || ke.key === " " || ke.key === "Delete" || ke.key === "Backspace") {
            handleDelete(ke);
          }
        });

        chip.appendChild?.(delBtn);

        const handleToggle = (ev: MinimalMouseEvent) => {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          toggleCatalogEntry(entry);
        };

        tagBody.addEventListener?.("click", (ev) => handleToggle(ev as MinimalMouseEvent));
        chip.addEventListener?.("click", (ev) => handleToggle(ev as MinimalMouseEvent));
        chipsWrap.appendChild?.(chip);
      });
      updateChipHints();
    };

    renderChips();
    container.appendChild?.(chipsWrap);

    // 3. New Label Row
    const newLabelRow = doc.createElement("div");
    if (newLabelRow.style) {
      newLabelRow.style.display = "flex";
      newLabelRow.style.flexDirection = "row";
      newLabelRow.style.gap = "6px";
      newLabelRow.style.alignItems = "center";
    }

    const labelInput = doc.createElement("input");
    labelInputEl = labelInput;
    labelInput.placeholder = catalog.browser.newLabelPlaceholder;
    if (labelInput.style) {
      labelInput.style.flex = "1";
      labelInput.style.backgroundColor = tokens.surface1;
      labelInput.style.border = `1px solid ${tokens.border}`;
      labelInput.style.borderRadius = "6px";
      labelInput.style.padding = "5px 10px";
      labelInput.style.color = tokens.foreground;
      labelInput.style.fontSize = "12px";
      labelInput.style.outline = "none";
    }

    let selectedColor: WorkspaceLabelColor = "amber";
    const colorDotsWrap = doc.createElement("div");
    if (colorDotsWrap.style) {
      colorDotsWrap.style.display = "flex";
      colorDotsWrap.style.flexDirection = "row";
      colorDotsWrap.style.gap = "4px";
      colorDotsWrap.style.alignItems = "center";
    }

    const renderColorDots = () => {
      if (colorDotsWrap.innerHTML !== undefined) {
        colorDotsWrap.innerHTML = "";
      }
      for (const c of WORKSPACE_LABEL_COLORS.slice(0, 6)) {
        const dotBtn = doc.createElement("div");
        if (dotBtn.style) {
          dotBtn.style.width = "14px";
          dotBtn.style.height = "14px";
          dotBtn.style.borderRadius = "999px";
          dotBtn.style.backgroundColor = LABEL_COLOR_HEX[c];
          dotBtn.style.cursor = "pointer";
          dotBtn.style.border =
            selectedColor === c ? `2px solid ${tokens.foreground}` : "1px solid transparent";
        }
        dotBtn.addEventListener?.("click", (ev) => {
          const me = ev as MinimalMouseEvent;
          me.preventDefault?.();
          me.stopPropagation?.();
          selectedColor = c;
          renderColorDots();
        });
        colorDotsWrap.appendChild?.(dotBtn);
      }
    };
    renderColorDots();

    const addLabelBtn = doc.createElement("div");
    addLabelBtn.textContent = catalog.actions.addLabel;
    if (addLabelBtn.style) {
      addLabelBtn.style.backgroundColor = tokens.surface2;
      addLabelBtn.style.border = `1px solid ${tokens.border}`;
      addLabelBtn.style.color = tokens.foreground;
      addLabelBtn.style.fontSize = "12px";
      addLabelBtn.style.padding = "5px 8px";
      addLabelBtn.style.borderRadius = "6px";
      addLabelBtn.style.cursor = "pointer";
      addLabelBtn.style.userSelect = "none";
    }

    const triggerAddLabel = () => {
      const nameVal = (labelInput.value ?? "").trim();
      if (!nameVal) return;
      labelInput.value = "";
      updateChipHints();
      void labelToggleQueue
        .run(snap.workspaceId, async () => {
          return await callbacks.onToggleLabel?.(
            nameVal,
            selectedColor,
            snap.workspaceId,
          );
        })
        .then((updated) => {
          if (isDisposed) return;
          if (updated) {
            currentAssigned = new Set(updated.assignedLabels);
            currentCatalog = [...updated.catalog];
            renderChips();
          }
        })
        .catch(() => null);
    };

    addLabelBtn.addEventListener?.("click", (ev) => {
      const me = ev as MinimalMouseEvent;
      me.preventDefault?.();
      me.stopPropagation?.();
      triggerAddLabel();
    });

    titleInput.addEventListener?.("focus", () => {
      titleFocusedState = true;
      updateChipHints();
    });
    titleInput.addEventListener?.("blur", () => {
      titleFocusedState = false;
      updateChipHints();
    });

    labelInput.addEventListener?.("focus", () => {
      titleFocusedState = false;
      updateChipHints();
    });
    labelInput.addEventListener?.("input", () => {
      updateChipHints();
    });

    labelInput.addEventListener?.("keydown", (ev) => {
      const ke = ev as MinimalKeyboardEvent;
      if (ke.key === "Enter") {
        ke.preventDefault?.();
        triggerAddLabel();
      } else if (ke.key === "Escape") {
        ke.preventDefault?.();
        removeMenu();
      }
    });

    newLabelRow.appendChild?.(labelInput);
    newLabelRow.appendChild?.(colorDotsWrap);
    newLabelRow.appendChild?.(addLabelBtn);
    container.appendChild?.(newLabelRow);

    onBarKeyDown = (ev: unknown) => {
      if (isDisposed || activeMenuEl !== container) return;
      const ke = ev as MinimalKeyboardEvent;
      if (ke.key === "Escape") {
        ke.preventDefault?.();
        ke.stopPropagation?.();
        removeMenu();
        return;
      }
      if (!numberShortcutsEnabled) return;
      const targetEl = (ke.target ?? null) as MinimalElement | null;
      const action = resolveLabelDigitAction({
        event: ke,
        digitMode,
        isTitleInputFocused: isTitleFocusedNow(targetEl),
        isLabelInputFocused: isLabelFocusedNow(targetEl),
        labelInputValue: labelInput.value ?? "",
        catalogLength: currentCatalog.length,
        isMac,
      });
      if (!action) return;
      ke.preventDefault?.();
      ke.stopPropagation?.();
      ke.stopImmediatePropagation?.();
      if (ke.repeat) return;
      if (action.swallowOnly) return;
      const entry = currentCatalog[action.index - 1];
      if (!entry) return;
      toggleCatalogEntry(entry);
    };
    win.addEventListener?.("keydown", onBarKeyDown, true);

    markPluginInjected(backdrop);
    markPluginInjected(container);
    doc.body.appendChild?.(backdrop);
    doc.body.appendChild?.(container);
    try {
      (container as unknown as { showPopover?: () => void }).showPopover?.();
    } catch {}
    activeMenuEl = container;
    activeQuickThreadBarWsId = activeWsId ?? null;
    activeQuickThreadBarRouteWsId = resolveMainPaneRouteWorkspaceId(win) ?? null;

    const focusPreferredInput = () => {
      if (isDisposed || activeMenuEl !== container) return;
      if (mode === "labels") {
        titleFocusedState = false;
        labelInput.focus?.();
      } else {
        titleFocusedState = true;
        const renamePrefs = readInlineRenamePreferences(win.localStorage);
        applyInlineInputCaret(titleInput, renamePrefs.inlineRenameCaretPosition);
      }
      updateChipHints();
    };
    setTimeout(focusPreferredInput, 10);
    // Re-assert focus once after Paseo's closing MenuOverlay finishes its async restoreFocus commit.
    setTimeout(() => {
      if (isDisposed || activeMenuEl !== container) return;
      const curActive = doc.activeElement as MinimalElement | null;
      if (!curActive || !container.contains?.(curActive)) {
        focusPreferredInput();
      }
    }, 60);

    if (backgroundRefreshPromise) {
      const initialTitleAtMount = titleInput.value ?? "";
      void backgroundRefreshPromise.then((fresh) => {
        if (isDisposed || activeMenuEl !== container || !fresh) return;
        if (
          fresh.workspaceTitle &&
          titleInput.value === initialTitleAtMount &&
          fresh.workspaceTitle !== titleInput.value
        ) {
          titleInput.value = fresh.workspaceTitle;
        }
        if (togglingLabels.size === 0 && deletingLabels.size === 0) {
          const sameAssigned =
            fresh.assignedLabels.length === currentAssigned.size &&
            fresh.assignedLabels.every((l) => currentAssigned.has(l));
          const sameCatalog =
            fresh.catalog.length === currentCatalog.length &&
            fresh.catalog.every(
              (c, i) =>
                currentCatalog[i]?.name === c.name && currentCatalog[i]?.color === c.color,
            );
          if (!sameAssigned || !sameCatalog) {
            currentAssigned = new Set(fresh.assignedLabels);
            currentCatalog = [...fresh.catalog];
            renderChips();
          }
        }
      });
    }
    return true;
  };
  activeShowQuickThreadMetadataBar = showQuickThreadMetadataBar;

  const startInlineRename = (
    target: InlineRenameTarget,
    options?: { caretPosition?: InlineRenameCaretPosition },
  ) => {
    activeInlineSession?.cancel();
    removeMenu();
    activeInlineSession = mountInlineTitleInput(
      doc,
      win,
      target,
      async (nextTitle, meta) => {
        await callbacks.onRenameThread?.(nextTitle, meta);
      },
      () => {
        activeInlineSession = null;
      },
      options,
    );
  };

  let tabMenuRafId: number | null = null;
  let domSub: DomMutationSubscription | null = null;
  const autoHealedBannerByWs = new Map<string, number>();
  let lastObservedWorkspaceId: string | undefined = resolveCurrentActiveWorkspaceId(
    doc,
    win,
  );
  let lastSidebarDirectClickWsId: string | null = null;
  let lastSidebarDirectClickServerId: string | null = null;
  let lastSidebarDirectClickAtMs = 0;
  let lastHoveredElement: MinimalElement | null = null;
  let lastHoveredSidebarWorkspaceId: string | null = null;
  let lastHoveredSidebarServerId: string | null = null;
  let lastHoveredSidebarRowEl: MinimalElement | null = null;
  let isMouseInsideSidebar = false;
  let pendingCommandCenterHint: {
    workspaceId?: string;
    candidateProjectNames: string[];
    atMs: number;
  } | null = null;

  const onPointerMoveCapture = (ev: unknown) => {
    const me = ev as MinimalMouseEvent;
    const target = (me.target ?? null) as MinimalElement | null;
    lastHoveredElement = target;
    if (!target) {
      isMouseInsideSidebar = false;
      lastHoveredSidebarWorkspaceId = null;
      lastHoveredSidebarServerId = null;
      lastHoveredSidebarRowEl = null;
      return;
    }
    let inside = isInsideSidebarOrWorkspaceRow(target, doc);
    if (!inside && typeof me.clientX === "number") {
      const leftSidebar = findLeftSidebarContainer(doc, target);
      if (leftSidebar && typeof leftSidebar.getBoundingClientRect === "function") {
        try {
          const rect = leftSidebar.getBoundingClientRect();
          const left = rect.left ?? 0;
          const top = rect.top ?? 0;
          const right = left + (rect.width ?? 320);
          const bottom = top + (rect.height ?? 9999);
          if (
            me.clientX >= left &&
            me.clientX <= right + 4 &&
            me.clientY >= top &&
            me.clientY <= bottom
          ) {
            inside = true;
          }
        } catch {}
      } else if (me.clientX >= 0 && me.clientX <= 340) {
        inside = true;
      }
    }
    isMouseInsideSidebar = inside;
    if (!inside) {
      lastHoveredSidebarWorkspaceId = null;
      lastHoveredSidebarServerId = null;
      lastHoveredSidebarRowEl = null;
      return;
    }
    let curr: MinimalElement | null = target;
    let foundWs = false;
    for (let depth = 0; curr && depth < 20; depth += 1) {
      const tid = curr.getAttribute?.("data-testid") ?? "";
      if (tid.startsWith("sidebar-workspace-row-")) {
        const parsed = parseSidebarWorkspaceRowTestId(tid);
        if (parsed?.workspaceId) {
          lastHoveredSidebarWorkspaceId = parsed.workspaceId;
          lastHoveredSidebarServerId = parsed.serverId ?? null;
          lastHoveredSidebarRowEl = curr;
          foundWs = true;
          break;
        }
      }
      curr = curr.parentElement ?? null;
    }
    if (!foundWs) {
      lastHoveredSidebarWorkspaceId = null;
      lastHoveredSidebarServerId = null;
      lastHoveredSidebarRowEl = null;
    }
  };

  // Ensure CSS variables, inline /skill autocomplete bridge, and arrival-pulse styles are active
  ensureInlineRenameStyleTag(doc, win);
  ensureAntigravityInlineSkillAutocompleteBridge(win);
  clearSidebarJumpFlashes(doc);

  const triggerAutoRevealForWorkspace = (
    workspaceId: string,
    candidateProjectNames?: string[],
  ) => {
    const cleanWsId = workspaceId.trim();
    if (!cleanWsId) return;
    const jumpPrefs = readQuickJumpPreferences(win.localStorage);
    if (!jumpPrefs.autoRevealActiveWorkspaceInSidebar) return;

    revealWorkspaceInSidebar(
      {
        workspaceId: cleanWsId,
        candidateProjectNames,
        highlightFlash: true,
      },
      doc,
      win,
    );

    if (
      callbacks.onResolveWorkspaceProject &&
      !findSidebarWorkspaceRow(doc, cleanWsId)
    ) {
      void Promise.resolve(callbacks.onResolveWorkspaceProject(cleanWsId))
        .then((meta) => {
          if (!meta) return;
          if (findSidebarWorkspaceRow(doc, cleanWsId)) return;
          revealWorkspaceInSidebar(
            {
              workspaceId: cleanWsId,
              projectId: meta.projectId,
              projectKey: meta.projectKey,
              projectName: meta.projectName,
              candidateProjectNames,
              highlightFlash: true,
            },
            doc,
            win,
          );
        })
        .catch(() => {});
    }
  };

  const threadHistoryCallbacks: ThreadHistoryNavigateCallbacks = {
    resolveWorkspaceTitle: (wsId, targetDoc, targetWin) => {
      const storeTitle = resolveWorkspaceTitleFromRuntimeStore(
        wsId,
        (targetWin ?? win) as MinimalWindow | null,
      );
      if (storeTitle) return storeTitle;
      const d = (targetDoc ?? doc) as MinimalDocument;
      const row = findSidebarWorkspaceRow(d, wsId);
      if (row) {
        const tid = row.getAttribute?.("data-testid") ?? "";
        const parsed = parseSidebarWorkspaceRowTestId(tid);
        const titleEl = findSidebarRowTitleElement(row, parsed?.workspaceKey ?? wsId);
        const text = titleEl?.textContent?.trim();
        if (text) return text;
      }
      const routeWs = resolveMainPaneRouteWorkspaceId((targetWin ?? win) as MinimalWindow | null);
      if (routeWs && normalizeWorkspaceIdClean(routeWs) === normalizeWorkspaceIdClean(wsId)) {
        const headerTitle = findVisibleWorkspaceHeaderTitle(d, (targetWin ?? win) as MinimalWindow | null);
        const text = headerTitle?.textContent?.trim();
        if (text) return text;
      }
      return undefined;
    },
    resolveServerId: (targetDoc, targetWin) =>
      inferActiveServerId((targetDoc ?? doc) as MinimalDocument, (targetWin ?? win) as MinimalWindow | null),
    onAfterNavigate: (target, targetDoc, targetWin) => {
      lastObservedWorkspaceId = target.workspaceId;
      const d = targetDoc as unknown as MinimalDocument;
      const w = (targetWin ?? win) as MinimalWindow;
      const row = findSidebarWorkspaceRow(d, target.workspaceId);
      if (row) {
        flashAndScrollWorkspaceRow(row, d, w, true);
      } else {
        triggerAutoRevealForWorkspace(target.workspaceId);
      }
      healWorkspaceBubblesAfterShift(target.workspaceId, d, w);
    },
  };

  // Seed initial thread visit on startup so the first workspace before switching is always recorded
  syncThreadVisitFromHost(
    doc as unknown as ThreadHistoryDocument,
    win as unknown as ThreadHistoryWindow,
    { callbacks: threadHistoryCallbacks },
  );

  const checkActiveWorkspaceRouteSync = () => {
    syncThreadVisitFromHost(
      doc as unknown as ThreadHistoryDocument,
      win as unknown as ThreadHistoryWindow,
      { callbacks: threadHistoryCallbacks },
    );
    // Track actual main-pane route / selected-row navigation (never let an open sidebar
    // context menu on another row masquerade as a route switch and close Quick Labels Bar).
    const routeWsId = resolveMainPaneRouteWorkspaceId(win);
    let currentWsId = routeWsId;
    if (!currentWsId) {
      const selectedRow = doc.querySelector(
        '[data-testid^="sidebar-workspace-row-"][aria-selected="true"]',
      );
      const selectedTid = selectedRow?.getAttribute?.("data-testid") ?? "";
      currentWsId = parseSidebarWorkspaceRowTestId(selectedTid)?.workspaceId;
    }
    if (!currentWsId || currentWsId === lastObservedWorkspaceId) {
      return;
    }
    lastObservedWorkspaceId = currentWsId;
    if (activeMenuEl) {
      removeMenu();
    }
    if (
      lastSidebarDirectClickWsId === currentWsId &&
      Date.now() - lastSidebarDirectClickAtMs < 650
    ) {
      return;
    }
    const hintNames =
      pendingCommandCenterHint && Date.now() - pendingCommandCenterHint.atMs < 3000
        ? pendingCommandCenterHint.candidateProjectNames
        : undefined;
    triggerAutoRevealForWorkspace(currentWsId, hintNames);
  };

  const decorateTimelineSyncErrorBanner = (): number => {
    if (!callbacks.onHealAgentHistory) return 0;
    const banners = doc.querySelectorAll('[data-testid="agent-timeline-sync-error"]');
    if (!banners || banners.length === 0) return 0;
    let decorated = 0;
    const isZh = (resolveLocale() ?? "").toLowerCase().startsWith("zh");
    for (let i = 0; i < banners.length; i += 1) {
      const banner = banners[i];
      if (!banner) continue;
      if (banner.getAttribute?.("data-paseo-finder-history-heal") === "true") continue;
      banner.setAttribute?.("data-paseo-finder-history-heal", "true");
      const retryBtn = banner.querySelector?.('[data-testid="agent-timeline-sync-retry"]');
      const parent = retryBtn?.parentElement ?? banner;
      const tokens = syncPaseoThemeCssVariables(doc, win);
      const healBtn = doc.createElement("div");
      healBtn.setAttribute?.("data-testid", "paseo-finder-agent-history-heal-btn");
      healBtn.setAttribute?.("role", "button");
      healBtn.textContent = isZh ? "恢复记录" : "Heal History";
      if (healBtn.style) {
        healBtn.style.display = "inline-flex";
        healBtn.style.alignItems = "center";
        healBtn.style.padding = "4px 9px";
        healBtn.style.marginLeft = "6px";
        healBtn.style.borderRadius = "6px";
        healBtn.style.fontSize = "11.5px";
        healBtn.style.fontWeight = "600";
        healBtn.style.cursor = "pointer";
        healBtn.style.userSelect = "none";
        healBtn.style.backgroundColor = tokens.surface2;
        healBtn.style.border = `1px solid ${tokens.border}`;
        healBtn.style.color = tokens.foreground;
      }
      const triggerHeal = (autoTriggered: boolean) => {
        const wsId =
          resolveCurrentActiveWorkspaceId(doc, win) ?? callbacks.getFallbackWorkspaceId?.();
        healBtn.textContent = isZh ? "正在恢复..." : "Healing...";
        void callbacks
          .onHealAgentHistory?.(wsId)
          .then((res) => {
            healBtn.textContent = isZh ? "已恢复 · 重试中" : "Healed · Retrying";
            const liveRetry = doc.querySelector('[data-testid="agent-timeline-sync-retry"]');
            liveRetry?.click?.();
            if (res?.message && !autoTriggered) {
              showDropReceiptToast(res.message, !res.ok);
            }
          })
          .catch(() => {
            healBtn.textContent = isZh ? "恢复记录" : "Heal History";
          });
      };
      healBtn.addEventListener?.("click", (ev) => {
        const me = ev as MinimalMouseEvent;
        me.preventDefault?.();
        me.stopPropagation?.();
        triggerHeal(false);
      });
      parent.appendChild?.(healBtn);
      decorated += 1;

      const wsKey =
        resolveCurrentActiveWorkspaceId(doc, win) ??
        callbacks.getFallbackWorkspaceId?.() ??
        "default";
      const lastAt = autoHealedBannerByWs.get(wsKey) ?? 0;
      if (Date.now() - lastAt > 45_000) {
        autoHealedBannerByWs.set(wsKey, Date.now());
        setTimeout(() => {
          triggerHeal(true);
        }, 120);
      }
    }
    return decorated;
  };

  let lastObservedRoutePath = win.location?.pathname ?? "";

  const runTabMenuInjectPass = () => {
    cmdLYieldBridge.ensureInstalled();
    const currentRouteWsId = resolveMainPaneRouteWorkspaceId(win) ?? null;
    const currentWsId = resolveCurrentActiveWorkspaceId(doc, win);
    const currentPath = win.location?.pathname ?? "";
    if (activeMenuEl) {
      const routeWsChanged =
        activeQuickThreadBarRouteWsId !== null
          ? Boolean(currentRouteWsId && currentRouteWsId !== activeQuickThreadBarRouteWsId)
          : Boolean(
              activeQuickThreadBarWsId &&
                currentWsId &&
                currentWsId !== activeQuickThreadBarWsId,
            );
      if (
        routeWsChanged ||
        (lastObservedRoutePath && currentPath && currentPath !== lastObservedRoutePath)
      ) {
        removeMenu();
      }
    }
    if (currentPath) {
      lastObservedRoutePath = currentPath;
    }
    checkActiveWorkspaceRouteSync();

    reconcileExplicitPinSyncWithStore(win);
    if (suppressForeignQuickJumpUntilMs > 0) {
      if (Date.now() <= suppressForeignQuickJumpUntilMs) {
        cleanupForeignQuickJumpModals();
      } else {
        suppressForeignQuickJumpUntilMs = 0;
      }
    }

    // Reconcile and synchronize active header title and sidebar title without delay
    // during the active title sync grace window (3.5s after explicit rename/done action).
    // E16 Rule 5: if another writer reverts our held title more than twice within 1s,
    // drop the hold, record a flap on `web:title-hold`, and re-sync once from the store
    // after 3.5 s (K12) so the DOM does not stay stuck on the reverted title.
    let titleHoldRestored = false;
    if (!activeInlineSession) {
      const pendingSync = getActiveExplicitTitleSync(win);
      if (pendingSync) {
        const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
        const routeWsId = routeInfo.workspaceId ?? resolveMainPaneRouteWorkspaceId(win);
        const activeWsId = resolveCurrentActiveWorkspaceId(doc, win, callbacks.getFallbackWorkspaceId?.());
        const cleanRoute = normalizeWorkspaceIdClean(routeWsId).toLowerCase();
        const cleanActive = normalizeWorkspaceIdClean(activeWsId).toLowerCase();
        const holdServerId = pendingSync.serverId ?? null;
        const routeServer = routeInfo.serverId;
        const hostMatchesRoute =
          !holdServerId || !routeServer || routeServer === holdServerId;
        if (cleanActive && cleanActive === pendingSync.workspaceKey) {
          const syncTitle = pendingSync.title;
          const headerTitleEl =
            (!cleanRoute || cleanRoute === pendingSync.workspaceKey) && hostMatchesRoute
              ? findVisibleWorkspaceHeaderTitle(doc, win)
              : null;
          const headerDiverged = Boolean(
            headerTitleEl && headerTitleEl.textContent !== syncTitle,
          );
          const row = findSidebarWorkspaceRow(doc, activeWsId, holdServerId);
          let sbTitleEl: MinimalElement | null = null;
          if (row) {
            const rowTid = row.getAttribute?.("data-testid") ?? "";
            const parsed = parseSidebarWorkspaceRowTestId(rowTid);
            const candidate = findSidebarRowTitleElement(
              row,
              parsed?.workspaceKey ?? activeWsId ?? "",
            );
            if (
              candidate &&
              !isSkippedRowElement(candidate) &&
              (!candidate.children || candidate.children.length === 0)
            ) {
              sbTitleEl = candidate;
            }
          }
          const sidebarDiverged = Boolean(sbTitleEl && sbTitleEl.textContent !== syncTitle);
          if (headerDiverged || sidebarDiverged) {
            const verdict = recordTitleHoldRevertAndCheckDrop(
              pendingSync.revertTimestampsMs ?? [],
              Date.now(),
            );
            pendingSync.revertTimestampsMs = verdict.prunedTimestamps;
            if (verdict.shouldDrop) {
              const droppedWsId = activeWsId ?? pendingSync.workspaceKey;
              activeExplicitTitleSync = null;
              recordFlap(
                {
                  module: TITLE_HOLD_FLAP_MODULE,
                  surface: TITLE_HOLD_FLAP_SURFACE,
                  kind: "foreign-overwrite",
                  writer: "foreign",
                  trigger: "title-hold-drop",
                  detail: `reverted-${verdict.revertCountInWindow}-in-1s`,
                },
                win as unknown as Window,
              );
              if (titleHoldPostDropTimer) {
                clearTimeout(titleHoldPostDropTimer);
                titleHoldPostDropTimer = null;
              }
              titleHoldPostDropTimer = setTimeout(() => {
                titleHoldPostDropTimer = null;
                if (activeInlineSession || getActiveExplicitTitleSync(win)) return;
                const storeTitle = resolveWorkspaceRuntimeStoreInfo(
                  droppedWsId,
                  win,
                  holdServerId,
                ).title;
                if (storeTitle) {
                  synchronizeWorkspaceTitleDom(doc, win, droppedWsId, storeTitle, {
                    recordHold: false,
                    serverId: holdServerId,
                  });
                  domSub?.takeRecords();
                }
              }, TITLE_HOLD_POST_DROP_RESYNC_MS);
            } else {
              if (headerDiverged && headerTitleEl) {
                headerTitleEl.textContent = syncTitle;
                titleHoldRestored = true;
              }
              if (sidebarDiverged && sbTitleEl) {
                sbTitleEl.textContent = syncTitle;
                titleHoldRestored = true;
              }
            }
          }
        }
      }
    }
    repairClobberedProjectIconsInDoc(doc);

    const renamePrefs = readInlineRenamePreferences(win.localStorage);
    const count =
      injectIntoNativeTabMenus(doc, callbacks, lastRightClickedTabPath, win) +
      decorateTimelineSyncErrorBanner() +
      annotateNativeWorkspaceMenusWithShortcuts(doc, renamePrefs, win);
    if (count > 0 || titleHoldRestored) {
      domSub?.takeRecords();
    }
  };

  const scheduleNativeTabMenuExtension = () => {
    runTabMenuInjectPass();
    win.requestAnimationFrame?.(() => {
      runTabMenuInjectPass();
    });
    setTimeout(() => {
      runTabMenuInjectPass();
    }, 20);
  };

  domSub = subscribeDomMutations(
    "desktop-context-menu-helper",
    () => {
      if (win.requestAnimationFrame) {
        if (tabMenuRafId !== null) return;
        tabMenuRafId = win.requestAnimationFrame(() => {
          tabMenuRafId = null;
          runTabMenuInjectPass();
        });
      } else {
        runTabMenuInjectPass();
      }
    },
    {
      doc,
      win: win as never,
      childListOnly: true,
      minIntervalMs: 120,
    },
  );

  const onPointerDownCapture = (ev: unknown) => {
    const me = ev as MinimalMouseEvent;
    if (activeMenuEl && (!me.target || !activeMenuEl.contains?.(me.target))) {
      removeMenu();
    }
    if (activeInlineSession) {
      if (
        me.target !== activeInlineSession.inputEl &&
        !activeInlineSession.inputEl.contains?.(me.target)
      ) {
        activeInlineSession.markOutsidePointerDown();
      }
    }
    let currClickEl: MinimalElement | null = me.target;
    let clickedInsideSidebar = false;
    for (let depth = 0; currClickEl && depth < 20; depth += 1) {
      const tid = currClickEl.getAttribute?.("data-testid") ?? "";
      if (tid.startsWith("sidebar-workspace-row-")) {
        const parsed = parseSidebarWorkspaceRowTestId(tid);
        if (parsed?.workspaceId) {
          lastSidebarDirectClickWsId = parsed.workspaceId;
          lastSidebarDirectClickServerId = parsed.serverId ?? null;
          lastSidebarDirectClickAtMs = Date.now();
          clickedInsideSidebar = true;
        }
        break;
      }
      if (tid.startsWith("sidebar-project-row-") || isInsideSidebarOrWorkspaceRow(currClickEl)) {
        clickedInsideSidebar = true;
      }
      currClickEl = currClickEl.parentElement ?? null;
    }
    if (!clickedInsideSidebar && !hasOpenWorkspaceContextMenu(doc)) {
      lastSidebarDirectClickWsId = null;
      lastSidebarDirectClickServerId = null;
      lastSidebarDirectClickAtMs = 0;
    }
  };

  const onClickCapture = (ev: unknown) => {
    if (!callbacks.isEnabled()) return;
    const me = ev as MinimalMouseEvent;
    if (activeMenuEl && (!me.target || !activeMenuEl.contains?.(me.target))) {
      removeMenu();
    }
    const prefs = readInlineRenamePreferences(win.localStorage);
    if (!prefs.enableDesktopContextMenuHelper) return;

    // Programmatic `.click()` (our own reveal/expand presses, other plugins) is not a user
    // choice. Treating it as one re-entered the reveal and froze the window (T-028).
    const isUserClick = (ev as { isTrusted?: boolean }).isTrusted !== false;

    // Track direct clicks on left sidebar workspace rows so we don't re-scroll what's already under the cursor,
    // and immediately clear any active jump-flash or lingering inline selection styles on other rows.
    let currClickEl: MinimalElement | null = isUserClick ? me.target : null;
    let clickedInsideSidebar = false;
    for (let depth = 0; currClickEl && depth < 20; depth += 1) {
      const tid = currClickEl.getAttribute?.("data-testid") ?? "";
      if (tid.startsWith("sidebar-workspace-row-")) {
        clearSidebarJumpFlashes(doc);
        const parsed = parseSidebarWorkspaceRowTestId(tid);
        lastNavigatedWorkspaceKey =
          parsed?.workspaceKey ?? tid.replace(/^sidebar-workspace-row-/, "");
        if (parsed?.workspaceId) {
          lastSidebarDirectClickWsId = parsed.workspaceId;
          lastSidebarDirectClickServerId = parsed.serverId ?? null;
          lastSidebarDirectClickAtMs = Date.now();
          clickedInsideSidebar = true;
        }
        break;
      }
      if (tid.startsWith("sidebar-project-row-")) {
        clearSidebarJumpFlashes(doc);
        clickedInsideSidebar = true;
        break;
      }
      if (isInsideSidebarOrWorkspaceRow(currClickEl)) {
        clickedInsideSidebar = true;
      }
      currClickEl = currClickEl.parentElement ?? null;
    }
    if (isUserClick && !clickedInsideSidebar && !isInsideSidebarOrWorkspaceRow(me.target) && !hasOpenWorkspaceContextMenu(doc)) {
      lastSidebarDirectClickWsId = null;
      lastSidebarDirectClickServerId = null;
      lastSidebarDirectClickAtMs = 0;
    }

    // Detect clicks on Workspace or Agent rows inside Paseo's native Search / CommandCenter (⌘K / ⌘F)
    const ccHint = isUserClick ? extractCommandCenterSelectionHint(me.target, doc) : null;
    if (ccHint) {
      if (activeMenuEl) {
        removeMenu();
      }
      pendingCommandCenterHint = {
        ...ccHint,
        atMs: Date.now(),
      };
      if (ccHint.workspaceId) {
        lastObservedWorkspaceId = ccHint.workspaceId;
        triggerAutoRevealForWorkspace(
          ccHint.workspaceId,
          ccHint.candidateProjectNames,
        );
      } else {
        for (const delayMs of [35, 130, 280]) {
          setTimeout(() => {
            checkActiveWorkspaceRouteSync();
          }, delayMs);
        }
      }
    }

    // Option+Click (Alt+Click) on any file link or file tab immediately reveals in Finder
    if (me.altKey && me.button === 0) {
      const detected = extractFilePathFromElement(me.target, doc);
      if (detected) {
        me.preventDefault();
        me.stopPropagation();
        void callbacks.onOpenTarget(detected, "finder-reveal");
        return;
      }
    }

    // ⌘+Click (Cmd+Click / Ctrl+Click) on file links, pills, tabs, or left sidebar rows directly opens in system default app / Finder
    if (
      prefs.enableCmdClickOpenSystemDefault &&
      (me.metaKey || me.ctrlKey) &&
      !me.altKey &&
      me.button === 0
    ) {
      // 1. Check if left sidebar workspace or project row was clicked
      if (prefs.enableSidebarCmdClickFinder) {
        let sidebarTargetEl: MinimalElement | null = isUserClick ? me.target : null;
        for (let depth = 0; sidebarTargetEl && depth < 8; depth += 1) {
          const tid = sidebarTargetEl.getAttribute?.("data-testid") ?? "";
          if (tid.startsWith("sidebar-workspace-row-")) {
            const parsed = parseSidebarWorkspaceRowTestId(tid);
            if (parsed?.workspaceId) {
              me.preventDefault();
              me.stopPropagation();
              void callbacks.onOpenTarget(".", "finder-folder", parsed.workspaceId);
              return;
            }
            break;
          }
          if (tid.startsWith("sidebar-project-row-")) {
            const projName = (sidebarTargetEl.textContent ?? "").trim();
            me.preventDefault();
            me.stopPropagation();
            void callbacks.onOpenTarget(".", "finder-folder", undefined, projName);
            return;
          }
          sidebarTargetEl = sidebarTargetEl.parentElement ?? null;
        }
      }

      // 2. Check if a file link, tool-call pill, code block, or file tab was clicked
      const detected = extractFilePathFromElement(me.target, doc);
      if (detected) {
        me.preventDefault();
        me.stopPropagation();
        const targetOpener = prefs.cmdClickDefaultTarget ?? "system-default";
        void callbacks.onOpenTarget(detected, targetOpener);
        return;
      }
    }

    // Rapid 2nd-click fallback across row remounts: if Click 1 selected a workspace row
    // and remounted its DOM node before native `dblclick` fired, a second click within 360ms
    // on the same target key triggers inline rename seamlessly.
    if (
      isUserClick &&
      prefs.enableInlineDoubleClickRename &&
      !activeInlineSession &&
      me.button === 0 &&
      !me.altKey &&
      !me.ctrlKey &&
      !me.metaKey
    ) {
      const inlineTarget = resolveInlineRenameTarget(
        me.target,
        doc,
        win,
        callbacks.getFallbackWorkspaceId?.(),
      );
      if (inlineTarget) {
        const now = Date.now();
        const prev = lastClickTracker;
        if (
          prev &&
          prev.targetKey === inlineTarget.targetKey &&
          now - prev.atMs <= 360 &&
          Math.hypot((me.clientX || 0) - prev.x, (me.clientY || 0) - prev.y) <= 12
        ) {
          lastClickTracker = null;
          me.preventDefault();
          me.stopPropagation();
          me.stopImmediatePropagation?.();
          cleanupForeignInlineRenameInputs();
          const liveTarget =
            resolveLiveInlineRenameTargetByKey(
              inlineTarget.targetKey,
              doc,
              win,
              callbacks.getFallbackWorkspaceId?.(),
            ) ?? inlineTarget;
          startInlineRename(liveTarget);
          return;
        }
        lastClickTracker = {
          targetKey: inlineTarget.targetKey,
          atMs: now,
          x: me.clientX || 0,
          y: me.clientY || 0,
        };
      } else {
        lastClickTracker = null;
      }
    }
  };

  const onContextMenuCapture = (ev: unknown) => {
    if ((ev as { defaultPrevented?: boolean } | null)?.defaultPrevented) return;
    if (!callbacks.isEnabled()) return;
    const prefs = readInlineRenamePreferences(win.localStorage);
    if (!prefs.enableDesktopContextMenuHelper) return;
    const me = ev as MinimalMouseEvent;

    let currTargetEl: MinimalElement | null = me.target;
    for (let depth = 0; currTargetEl && depth < 20; depth += 1) {
      const tid = currTargetEl.getAttribute?.("data-testid") ?? "";
      if (tid.startsWith("sidebar-workspace-row-")) {
        const parsed = parseSidebarWorkspaceRowTestId(tid);
        if (parsed?.workspaceId) {
          lastSidebarDirectClickWsId = parsed.workspaceId;
          lastSidebarDirectClickServerId = parsed.serverId ?? null;
          lastSidebarDirectClickAtMs = Date.now();
        }
        break;
      }
      currTargetEl = currTargetEl.parentElement ?? null;
    }

    // 1. Inside Paseo's File Explorer or existing context menu: let Paseo's native menu handle it
    if (isInsideFileExplorer(me.target) || isEditableInput(me.target)) {
      removeMenu();
      return;
    }

    // 2. Inside a Paseo Workspace Tab: DO NOT pop up a second floating menu!
    // Instead, extend Paseo's official native tab context menu in-place right below "Copy file path".
    if (isInsideWorkspaceTab(me.target)) {
      removeMenu();
      lastRightClickedTabPath = extractFilePathFromElement(me.target, doc);
      scheduleNativeTabMenuExtension();
      return;
    }

    // 3. Inline file path in chat / markdown / tool output (where Paseo has no native context menu):
    const detected = extractFilePathFromElement(me.target, doc);
    if (!detected) {
      removeMenu();
      return;
    }

    // Prevent Electron's fallback "Copy / Paste / Select All" OS menu from overlapping!
    me.preventDefault();
    me.stopPropagation();
    showChatLinkContextMenu(me.clientX, me.clientY, detected);
  };

  const onDblClickCapture = (ev: unknown) => {
    if (!callbacks.isEnabled()) return;
    const prefs = readInlineRenamePreferences(win.localStorage);
    if (!prefs.enableDesktopContextMenuHelper) return;
    const me = ev as MinimalMouseEvent;

    if (prefs.enableInlineDoubleClickRename) {
      const target = resolveInlineRenameTarget(
        me.target,
        doc,
        win,
        callbacks.getFallbackWorkspaceId?.(),
      );
      if (target) {
        me.preventDefault();
        me.stopPropagation();
        me.stopImmediatePropagation?.();
        lastClickTracker = null;
        // E17: when a legacy copy ran earlier in document capture (on rapid 2nd-click or dblclick),
        // tear down its input and settle its activeInlineSession via detached Escape before continuing.
        const removedForeign = cleanupForeignInlineRenameInputs();
        // If rapid 2nd-click in onClickCapture already mounted OUR inline session on this exact target,
        // keep our input intact (re-focusing it if legacy stole focus before being cleaned up).
        if (activeInlineSession?.target.targetKey === target.targetKey && !me.altKey) {
          if (removedForeign > 0) {
            activeInlineSession.inputEl.focus?.();
          }
          return;
        }
        const overrideCaret: InlineRenameCaretPosition | undefined = me.altKey
          ? prefs.inlineRenameCaretPosition === "start"
            ? "select-all"
            : "start"
          : undefined;
        startInlineRename(target, overrideCaret ? { caretPosition: overrideCaret } : undefined);
        return;
      }
    } else if (
      prefs.enableQuickRenameAndLabelShortcuts &&
      isInsideWorkspaceHeaderTitle(me.target)
    ) {
      me.preventDefault();
      me.stopPropagation();
      me.stopImmediatePropagation?.();
      cleanupForeignInlineRenameInputs();
      void showQuickThreadMetadataBar("rename");
    }
  };

  const resolveOwnCopyServerId = (): string | null =>
    normalizeServerId(callbacks.getOwnServerId?.()) ?? MODULE_OWN_SERVER_ID;

  // E16 rev 2 (K2): count ONLY older (legacy) copies in this window — NEVER a standby copy of >= 1.9.8,
  // because standby copies install zero key listeners.
  const isLegacyCopyPresentInWindow = (): boolean => {
    if (typeof callbacks.isOtherCopyPresent === "function") {
      try {
        return Boolean(callbacks.isOtherCopyPresent());
      } catch {
        // Fall through to live window checks
      }
    }
    try {
      const status = getWindowLeaderStatus(win as unknown as Window | null);
      if (status.legacyPeerDetected) {
        return true;
      }
    } catch {
      // Ignore registry lookup errors in minimal mock DOM
    }
    try {
      const legacy = getLegacyPeerState(win as unknown as Window | undefined);
      if (legacy.detected) {
        return true;
      }
    } catch {
      // Ignore legacy peer lookup errors
    }
    try {
      const legacyStyle = doc.getElementById?.("paseo-finder-sidebar-child-sessions-style");
      if (legacyStyle && hasLegacyStyleFingerprint(legacyStyle.textContent ?? "")) {
        return true;
      }
    } catch {
      // Ignore DOM lookup errors
    }
    return false;
  };

  const resolveSessionShortcutOwnership = (
    ke: MinimalKeyboardEvent,
    targetWorkspaceId?: string | null,
    actionKind: ShortcutActionKind = "owner-plugin-server",
    explicitServerId?: string | null,
  ): {
    ownership: SessionHostOwnership;
    targetServerId: string | null;
    decision: SessionShortcutDecision;
  } => {
    const ownServerId = resolveOwnCopyServerId();
    const rawTarget = (targetWorkspaceId ?? "").trim();
    const cleanTarget = normalizeWorkspaceIdClean(rawTarget);

    // R3 + S2 target serverId precedence (never treat placeholder "local" as a real host):
    //   1. Explicit host from clicked/hovered row, context menu, or workspace ref prefix (`srv_x:wks_y`)
    //   2. Main-pane route `/h/<serverId>/workspace/<wsId>` when the route matches target workspace
    //   3. Authoritative Metro `useSessionStore` sessions map (preferring any resolved serverId)
    //   4. Keyed sidebar row `data-testid` (only when it carries a real host prefix)
    let targetServerId: string | null =
      normalizeExplicitHostServerId(explicitServerId) ??
      normalizeExplicitHostServerId(extractServerIdFromWorkspaceRef(rawTarget));
    if (!targetServerId) {
      const routeInfo = extractServerIdFromRoutePath(win.location?.pathname);
      if (
        routeInfo.serverId &&
        (!cleanTarget ||
          !routeInfo.workspaceId ||
          normalizeWorkspaceIdClean(routeInfo.workspaceId) === cleanTarget)
      ) {
        targetServerId = normalizeExplicitHostServerId(routeInfo.serverId);
      }
    }
    const storeInfo = resolveWorkspaceRuntimeStoreInfo(rawTarget || undefined, win, targetServerId);
    if (!targetServerId && storeInfo.serverId) {
      targetServerId = normalizeExplicitHostServerId(storeInfo.serverId);
    }
    if (!targetServerId && cleanTarget) {
      const row = findSidebarWorkspaceRow(doc, rawTarget || cleanTarget);
      const rowTid = row?.getAttribute?.("data-testid") ?? "";
      targetServerId = normalizeExplicitHostServerId(extractServerIdFromWorkspaceRef(rowTid));
    }

    const ownership = classifySessionHostOwnership({
      ownServerId,
      targetServerId,
      localServerId: storeInfo.localServerId,
    });
    const decision = decideSessionShortcutAction({
      ownership,
      actionKind,
      legacyCopyPresent: isLegacyCopyPresentInWindow(),
      defaultPrevented: Boolean(ke.defaultPrevented),
    });
    return { ownership, targetServerId, decision };
  };

  const cleanupForeignInlineRenameInputs = (): number => {
    let removedCount = 0;
    try {
      const foreignInputs = doc.querySelectorAll('[data-testid="paseo-finder-inline-rename-input"]');
      for (let i = 0; i < foreignInputs.length; i += 1) {
        const inp = foreignInputs[i];
        if (!inp || inp === activeInlineSession?.inputEl) continue;
        if (inp.getAttribute?.("data-testid") !== "paseo-finder-inline-rename-input") continue;
        inp.remove?.();
        removedCount += 1;
        // E16 rev 2 K1 (allowed exception to E3): input is now detached from the DOM, so dispatching
        // a non-bubbling Escape keydown directly on it settles legacy's `activeInlineSession` cleanly
        // without ever reaching `window` listeners (Paseo's Escape = interrupt agent).
        try {
          const KbdCtor =
            win.KeyboardEvent ??
            (globalThis as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent;
          const target = inp as unknown as { dispatchEvent?: (ev: unknown) => boolean };
          if (KbdCtor && typeof target.dispatchEvent === "function") {
            target.dispatchEvent(new KbdCtor("keydown", { key: "Escape", cancelable: true }));
          }
        } catch {
          // Ignore dispatch errors on minimal mock DOM
        }
      }
      const hiddenTitles = doc.querySelectorAll('[data-paseo-inline-rename-hidden="true"]');
      for (let i = 0; i < hiddenTitles.length; i += 1) {
        const el = hiddenTitles[i];
        if (!el || el === activeInlineSession?.target.titleEl) continue;
        if (el.getAttribute?.("data-paseo-inline-rename-hidden") !== "true") continue;
        el.removeAttribute?.("data-paseo-inline-rename-hidden");
      }
      const hiddenRows = doc.querySelectorAll('[data-paseo-inline-rename-row="true"]');
      for (let i = 0; i < hiddenRows.length; i += 1) {
        const el = hiddenRows[i];
        if (!el || el === activeInlineSession?.target.rowEl) continue;
        if (el.getAttribute?.("data-paseo-inline-rename-row") !== "true") continue;
        el.removeAttribute?.("data-paseo-inline-rename-row");
      }
    } catch {
      // Ignore cleanup errors on minimal mock DOM
    }
    return removedCount;
  };

  const onKeyDownCapture = (ev: unknown) => {
    if (!callbacks.isEnabled()) return;
    const ke = ev as MinimalKeyboardEvent;

    if (activeInlineSession && ke.target === activeInlineSession.inputEl) {
      if (ke.key === "Escape") {
        ke.preventDefault();
        ke.stopPropagation?.();
        activeInlineSession.cancel();
        return;
      }
      if (ke.key === "Enter") {
        if (ke.isComposing || ke.keyCode === 229) {
          return;
        }
        ke.preventDefault();
        ke.stopPropagation?.();
        void activeInlineSession.commit();
        return;
      }
      return;
    }

    const prefs = readInlineRenamePreferences(win.localStorage);
    if (!prefs.enableDesktopContextMenuHelper) return;

    if (ke.key === "Escape") {
      if (activeMenuEl) {
        ke.preventDefault?.();
        ke.stopPropagation?.();
        ke.stopImmediatePropagation?.();
        removeMenu();
        return;
      }
      removeMenu();
      return;
    }
    // When pressing Enter inside Paseo's native Search / CommandCenter (⌘K / ⌘F), auto-reveal the selected workspace in the left sidebar
    if (
      ke.key === "Enter" &&
      !ke.isComposing &&
      ke.keyCode !== 229 &&
      doc.querySelector('[data-testid="command-center-panel"]')
    ) {
      const ccHint = extractCommandCenterSelectionHint(ke.target ?? null, doc);
      if (ccHint) {
        pendingCommandCenterHint = {
          ...ccHint,
          atMs: Date.now(),
        };
      }
      for (const delayMs of [30, 110, 240]) {
        setTimeout(() => {
          checkActiveWorkspaceRouteSync();
        }, delayMs);
      }
    }
    // Alt+Enter / Option+Enter: Trigger immediate run for active/focused cadence workspace
    if (
      ke.altKey &&
      (ke.key === "Enter" || ke.key === "Return") &&
      !ke.metaKey &&
      !ke.ctrlKey &&
      !ke.shiftKey &&
      !ke.isComposing &&
      ke.keyCode !== 229 &&
      !isEditableInput(ke.target ?? null)
    ) {
      const activeWsId = resolveCurrentActiveWorkspaceId(doc, win, callbacks.getFallbackWorkspaceId?.());
      const renameTarget = findF2InlineRenameTarget(doc, win, activeWsId);
      const targetWsId = renameTarget?.workspaceId ?? activeWsId;
      const targetTitle = renameTarget?.initialTitle ?? renameTarget?.titleEl?.textContent?.trim() ?? null;
      const sched = findCadenceScheduleForWorkspace(targetWsId, targetTitle);
      if (sched) {
        const { decision } = resolveSessionShortcutOwnership(
          ke,
          targetWsId,
          "owner-plugin-server",
        );
        if (!decision.shouldAct) return;
        applySessionShortcutEventGuards(ke, decision);
        void triggerRunScheduleNow(sched.id);
        return;
      }
    }
    // Cmd+Shift+R reveals active file tab in Finder
    if ((ke.metaKey || ke.ctrlKey) && ke.shiftKey && ke.key.toLowerCase() === "r") {
      const activeFile = findActiveFileTabPath(doc);
      if (activeFile) {
        const activeWsId = resolveCurrentActiveWorkspaceId(
          doc,
          win,
          callbacks.getFallbackWorkspaceId?.(),
        );
        const { decision } = resolveSessionShortcutOwnership(
          ke,
          activeWsId,
          "owner-plugin-server",
        );
        if (!decision.shouldAct) return;
        applySessionShortcutEventGuards(ke, decision);
        void callbacks.onOpenTarget(activeFile, "finder-reveal");
      }
      return;
    }
    // Cmd+; (Back to previous visited thread) / Cmd+' (Forward to next/latest visited thread)
    if (
      prefs.enableThreadNavigationShortcuts !== false &&
      (isPreviousThreadKeyboardEvent(ke) || isNextThreadKeyboardEvent(ke)) &&
      !isBlockedFromThreadNavigation(ke.target ?? null, doc.activeElement ?? null, doc)
    ) {
      ke.preventDefault();
      ke.stopPropagation?.();
      ke.stopImmediatePropagation?.();
      if (ke.repeat) return;
      const direction: ThreadHistoryDirection = isPreviousThreadKeyboardEvent(ke)
        ? "back"
        : "forward";
      const res = navigateThreadHistory({
        direction,
        doc: doc as unknown as ThreadHistoryDocument,
        win: win as unknown as ThreadHistoryWindow,
        callbacks: threadHistoryCallbacks,
      });
      const isZh = isChineseLocale(resolveLocale());
      if (res.ok && res.targetTitle) {
        showDropReceiptToast(
          direction === "back"
            ? isZh
              ? `上一访问会话: ${res.targetTitle}`
              : `Previous visited: ${res.targetTitle}`
            : isZh
              ? `下一访问会话: ${res.targetTitle}`
              : `Next visited: ${res.targetTitle}`,
        );
      } else if (!res.ok) {
        showDropReceiptToast(
          res.status === "at-oldest"
            ? isZh
              ? "已是最早访问会话"
              : "At oldest visited thread"
            : res.status === "at-newest"
              ? isZh
                ? "已是最新访问会话"
                : "At latest visited thread"
              : isZh
                ? "暂无会话访问记录"
                : "No thread visit history yet",
        );
      }
      return;
    }
    // Cmd+Option+P (Mac, ⌘⌥P) / Ctrl+Alt+P (non-Mac): Toggle pin/unpin on current workspace
    // Works reliably whether cursor is hovering over the sidebar, focused on a sidebar row,
    // or inside the main session (even if the chat composer textarea has focus).
    if (
      shouldTriggerPinWorkspaceShortcut({
        event: ke,
        doc,
        win,
        hoveredElement: lastHoveredSidebarRowEl ?? lastHoveredElement,
        isMouseInsideSidebar,
        lastSidebarDirectClickWsId,
        lastSidebarDirectClickAtMs,
        prefs,
      })
    ) {
      const pinTargetWsId =
        lastHoveredSidebarWorkspaceId ??
        lastSidebarDirectClickWsId ??
        resolveCurrentActiveWorkspaceId(doc, win, callbacks.getFallbackWorkspaceId?.());
      const pinExplicitServerId = lastHoveredSidebarWorkspaceId
        ? lastHoveredSidebarServerId
        : lastSidebarDirectClickWsId
          ? lastSidebarDirectClickServerId
          : null;
      const { decision, targetServerId } = resolveSessionShortcutOwnership(
        ke,
        pinTargetWsId,
        "direct-owner-save",
        pinExplicitServerId,
      );
      if (!decision.shouldAct) return;
      applySessionShortcutEventGuards(ke, decision);
      const res = toggleActiveWorkspacePin({
        doc,
        win,
        callbacks,
        targetWorkspaceId: lastHoveredSidebarWorkspaceId ?? lastSidebarDirectClickWsId,
        hoveredWorkspaceId: lastHoveredSidebarWorkspaceId,
        hoveredRowEl: lastHoveredSidebarRowEl,
        otherCopyRanFirst: decision.otherCopyRanFirst,
        targetServerId,
      });
      if (res.pending) {
        void res.pending.then((outcome) => {
          showDropReceiptToast(outcome.message, !outcome.ok);
        });
      } else {
        showDropReceiptToast(res.message, !res.ok);
      }
      return;
    }
    // Configurable rename shortcut (default ⌥R / Alt+R, plus F2) triggers zero-popup inline rename
    // (or falls back to Quick Bar if inline is disabled)
    if (
      !activeInlineSession &&
      !doc.querySelector?.(
        '[data-testid="command-center-panel"], [data-testid="command-center-input"], [role="dialog"][aria-modal="true"]',
      ) &&
      isInlineRenameKeyboardEvent(ke, prefs, win)
    ) {
      const targetWsIdBeforeDismiss = resolveCurrentActiveWorkspaceId(
        doc,
        win,
        callbacks.getFallbackWorkspaceId?.(),
      );
      const { decision, targetServerId } = resolveSessionShortcutOwnership(
        ke,
        targetWsIdBeforeDismiss,
        "direct-owner-save",
      );
      if (!decision.shouldAct) return;
      applySessionShortcutEventGuards(ke, decision);
      if (decision.otherCopyRanFirst) {
        cleanupForeignInlineRenameInputs();
      }
      const inlineTarget = prefs.enableInlineDoubleClickRename
        ? findF2InlineRenameTarget(
            doc,
            win,
            targetWsIdBeforeDismiss ?? callbacks.getFallbackWorkspaceId?.(),
            targetServerId,
          )
        : null;
      dismissNativeMenu(win, doc);
      if (inlineTarget) {
        startInlineRename(inlineTarget);
        return;
      }
      void showQuickThreadMetadataBar("rename", targetWsIdBeforeDismiss, targetServerId);
      return;
    }
    // Option+D (Alt+D) or Option+Shift+D: Mark/unmark current session as done ("d " prefix)
    // and flash its sidebar row in place (no scroll, no expand)
    if (
      prefs.enableMarkDoneShortcut &&
      isMarkDoneKeyboardEvent(ke) &&
      !activeInlineSession &&
      !doc.querySelector?.(
        '[data-testid="command-center-panel"], [data-testid="command-center-input"], [role="dialog"][aria-modal="true"]',
      )
    ) {
      const keyTarget = (ke.target ?? doc.activeElement ?? null) as MinimalElement | null;
      const inNonComposerSingleLineInput = Boolean(
        keyTarget?.closest?.("input") && !isInsideSidebarOrWorkspaceRow(keyTarget, doc),
      );
      const inCodeEditor = Boolean(
        keyTarget?.closest?.(
          '.cm-editor, .cm-content, .cm-line, .monaco-editor, [contenteditable="true"], [contenteditable="plaintext-only"]',
        ),
      );
      if (!inNonComposerSingleLineInput && !inCodeEditor) {
        const useRecentClick = Boolean(
          !hasOpenWorkspaceContextMenu(doc) &&
            lastSidebarDirectClickWsId &&
            Date.now() - lastSidebarDirectClickAtMs < 1500,
        );
        const recentSidebarClickWsId = useRecentClick ? (lastSidebarDirectClickWsId ?? undefined) : undefined;
        const recentSidebarClickServerId = useRecentClick ? lastSidebarDirectClickServerId : null;
        const resolvedDoneTargetWsId =
          recentSidebarClickWsId ??
          resolveCurrentActiveWorkspaceId(doc, win, callbacks.getFallbackWorkspaceId?.());
        const { decision, targetServerId } = resolveSessionShortcutOwnership(
          ke,
          resolvedDoneTargetWsId,
          "direct-owner-save",
          recentSidebarClickServerId,
        );
        if (!decision.shouldAct) return;
        applySessionShortcutEventGuards(ke, decision);
        void toggleCurrentSessionDone({
          workspaceId: recentSidebarClickWsId,
          doc,
          win,
          callbacks,
          prefix: prefs.markDonePrefix ?? "d ",
          otherCopyRanFirst: decision.otherCopyRanFirst,
          targetServerId,
        });
        return;
      }
    }
    // Delete or Backspace press once archives clicked/selected sidebar session (same as ⌘+⇧+del)
    if (
      prefs.enableSidebarDeleteKeyArchive !== false &&
      isSidebarDeleteKeyboardEvent(ke) &&
      shouldTriggerSidebarDeleteArchive({
        event: ke,
        doc,
        win,
        activeInlineSession,
        activeQuickJumpModalEl,
        lastSidebarDirectClickWsId,
        lastSidebarDirectClickAtMs,
        fallbackWorkspaceId: callbacks.getFallbackWorkspaceId?.(),
        enableSidebarDeleteKeyArchive: prefs.enableSidebarDeleteKeyArchive,
      })
    ) {
      const wsToArchive = lastSidebarDirectClickWsId;
      const serverToArchive = lastSidebarDirectClickServerId;
      const archiveTarget = resolveSidebarArchiveTarget(
        doc,
        win,
        callbacks.getFallbackWorkspaceId?.(),
        wsToArchive,
        serverToArchive,
      );
      const { decision, targetServerId } = resolveSessionShortcutOwnership(
        ke,
        archiveTarget?.workspaceId ?? wsToArchive,
        "direct-owner-save",
        archiveTarget?.serverId ?? serverToArchive,
      );
      if (!decision.shouldAct) return;
      applySessionShortcutEventGuards(ke, decision);
      lastSidebarDirectClickWsId = null;
      lastSidebarDirectClickServerId = null;
      lastSidebarDirectClickAtMs = 0;
      // Native menu archive button acts directly in Paseo UI: avoid clicking it twice or archiving a
      // previously-clicked fallback session when legacy already clicked Archive and closed the menu
      // in a microtask (E16 rev 2 K4: composedPath() stays frozen at dispatch time).
      const keyCameFromMenu = isEventFromSidebarWorkspaceMenu(ke);
      if (decision.otherCopyRanFirst && (archiveTarget?.menuArchiveBtn || keyCameFromMenu)) {
        return;
      }
      const enrichedTarget = archiveTarget
        ? { ...archiveTarget, serverId: archiveTarget.serverId ?? targetServerId }
        : null;
      void archiveCurrentSidebarSession({
        doc,
        win,
        callbacks,
        target: enrichedTarget,
        lastClickedWsId: wsToArchive,
        lastClickedServerId: serverToArchive ?? targetServerId,
        onArchiveComplete: () => {
          lastSidebarDirectClickWsId = null;
          lastSidebarDirectClickServerId = null;
          lastSidebarDirectClickAtMs = 0;
        },
      });
      return;
    }
    // Cmd+L or Cmd+Shift+L opens Quick Workspace Rename & Labels Bar (focused on labels)
    const isCmdOrCtrl = ke.metaKey || ke.ctrlKey;
    const isKeyL =
      ke.key?.toLowerCase() === "l" ||
      ke.code === "KeyL" ||
      ke.keyCode === 76;

    if (
      prefs.enableQuickRenameAndLabelShortcuts &&
      isCmdOrCtrl &&
      !ke.altKey &&
      isKeyL
    ) {
      const combo = prefs.labelShortcutCombo ?? "both";
      const isShift = Boolean(ke.shiftKey);
      const matchesCombo = isShift
        ? combo === "cmd_shift_l" || combo === "both"
        : combo === "cmd_l" || combo === "both";

      if (matchesCombo) {
        const targetWsId = resolveCurrentActiveWorkspaceId(
          doc,
          win,
          callbacks.getFallbackWorkspaceId?.(),
        );
        const { decision, targetServerId } = resolveSessionShortcutOwnership(
          ke,
          targetWsId,
          "owner-plugin-server",
        );
        if (!decision.shouldAct) return;

        // Blur composer/editable element (including doc.activeElement in case Paseo's Cmd+L
        // focus-message-input handler ran earlier in window capture) before opening labels bar:
        if (isEditableInput(ke.target ?? null)) {
          (ke.target as unknown as { blur?: () => void })?.blur?.();
        }
        if (doc.activeElement && doc.activeElement !== ke.target && isEditableInput(doc.activeElement)) {
          (doc.activeElement as unknown as { blur?: () => void })?.blur?.();
        }

        applySessionShortcutEventGuards(ke, decision);

        // If the quick labels bar is already open on screen, pressing the configured shortcut toggles it off!
        if (activeMenuEl) {
          removeMenu();
          return;
        }

        void showQuickThreadMetadataBar("labels", targetWsId, targetServerId);
        return;
      }
    }
    // Cmd+J (Ctrl+J) or Cmd+Shift+O (Ctrl+Shift+O) opens Quick Project Workspace Switcher
    const jumpPrefs = readQuickJumpPreferences(win.localStorage);
    if (
      jumpPrefs.enableWorkspaceQuickJump &&
      callbacks.onListJumpProjects &&
      callbacks.onExecuteQuickJump &&
      (ke.metaKey || ke.ctrlKey) &&
      !ke.altKey &&
      ((!ke.shiftKey && ke.key.toLowerCase() === "j") ||
        (ke.shiftKey && ke.key.toLowerCase() === "o"))
    ) {
      const activeWsId = resolveCurrentActiveWorkspaceId(
        doc,
        win,
        callbacks.getFallbackWorkspaceId?.(),
      );
      const { decision } = resolveSessionShortcutOwnership(
        ke,
        activeWsId,
        "owner-plugin-server",
      );
      if (!decision.shouldAct) return;
      applySessionShortcutEventGuards(ke, decision);
      const existingDomModal = doc.querySelector('[data-testid="paseo-finder-quick-jump-modal"]');
      // E16 rev 2 K8: on our session when legacy ran first, close legacy's remote dialog
      // (and briefly sweep any late async mount from legacy) instead of yielding or toggling closed.
      if (decision.otherCopyRanFirst) {
        if (activeQuickJumpModalEl || isOpeningQuickJumpModal) {
          quickJumpOpenSeq += 1;
          isOpeningQuickJumpModal = false;
          try {
            (activeQuickJumpModalEl as unknown as { hidePopover?: () => void })?.hidePopover?.();
          } catch {}
          activeQuickJumpModalEl?.remove?.();
          activeQuickJumpModalEl = null;
          cleanupForeignQuickJumpModals();
          return;
        }
        cleanupForeignQuickJumpModals();
        suppressForeignQuickJumpUntilMs = Date.now() + 2000;
      } else if (activeQuickJumpModalEl || existingDomModal || isOpeningQuickJumpModal) {
        quickJumpOpenSeq += 1;
        isOpeningQuickJumpModal = false;
        try {
          (activeQuickJumpModalEl as unknown as { hidePopover?: () => void })?.hidePopover?.();
        } catch {}
        activeQuickJumpModalEl?.remove?.();
        existingDomModal?.remove?.();
        activeQuickJumpModalEl = null;
        return;
      }
      removeMenu();
      const mySeq = ++quickJumpOpenSeq;
      isOpeningQuickJumpModal = true;
      void openQuickWorkspaceSwitcherModal(
        {
          enableClientCache: true,
          locale: resolveLocale(),
          defaultJumpMode: jumpPrefs.quickJumpDefaultAction,
          onListJumpProjects: (q) => callbacks.onListJumpProjects!(q),
          onExecuteQuickJump: (input) => callbacks.onExecuteQuickJump!(input),
          onAfterJump: (summary) => {
            showDropReceiptToast(summary.message, !summary.ok);
          },
          onDisposed: () => {
            isOpeningQuickJumpModal = false;
            activeQuickJumpModalEl = null;
          },
        },
        doc,
        win,
      ).then((el) => {
        if (mySeq !== quickJumpOpenSeq) {
          el?.remove?.();
          return;
        }
        isOpeningQuickJumpModal = false;
        activeQuickJumpModalEl = el;
        if (suppressForeignQuickJumpUntilMs > 0) {
          cleanupForeignQuickJumpModals();
        }
      });
    }
  };

  let activeDropOverlayEl: MinimalElement | null = null;
  let activeDropWatchdog: ReturnType<typeof setTimeout> | null = null;
  let activeDropToastEl: MinimalElement | null = null;
  let activeDropToastTimer: ReturnType<typeof setTimeout> | null = null;

  const hideSidebarDropOverlay = () => {
    if (activeDropWatchdog) {
      clearTimeout(activeDropWatchdog);
      activeDropWatchdog = null;
    }
    if (activeDropOverlayEl) {
      activeDropOverlayEl.remove?.();
      activeDropOverlayEl = null;
    }
  };

  const showDropReceiptToast = (text: string, isError = false) => {
    if (!doc.body) return;
    if (activeDropToastTimer) {
      clearTimeout(activeDropToastTimer);
      activeDropToastTimer = null;
    }
    if (activeDropToastEl) {
      activeDropToastEl.remove?.();
      activeDropToastEl = null;
    }
    const tokens = syncPaseoThemeCssVariables(doc, win);
    const toastEl = doc.createElement("div");
    toastEl.setAttribute?.("data-testid", "paseo-finder-folder-drop-toast");
    toastEl.textContent = text;
    if (toastEl.style) {
      toastEl.style.position = "fixed";
      toastEl.style.left = "16px";
      toastEl.style.bottom = "16px";
      toastEl.style.zIndex = "10000";
      toastEl.style.maxWidth = "420px";
      toastEl.style.padding = "8px 14px";
      toastEl.style.borderRadius = "8px";
      toastEl.style.backgroundColor = tokens.surface0;
      toastEl.style.border = `1px solid ${isError ? tokens.destructive : tokens.border}`;
      toastEl.style.color = isError ? tokens.destructive : tokens.foreground;
      toastEl.style.fontSize = "12.5px";
      toastEl.style.fontWeight = "500";
      toastEl.style.boxShadow = tokens.shadowLg;
      toastEl.style.pointerEvents = "none";
      toastEl.style.fontFamily =
        "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, sans-serif";
    }
    markPluginInjected(toastEl);
    doc.body.appendChild?.(toastEl);
    activeDropToastEl = toastEl;
    activeDropToastTimer = setTimeout(() => {
      toastEl.remove?.();
      if (activeDropToastEl === toastEl) {
        activeDropToastEl = null;
      }
    }, 3200);
  };

  const showSidebarDropOverlay = (
    target: MinimalElement | null,
    forceNew: boolean,
  ) => {
    if (!doc.body) return;
    const tokens = syncPaseoThemeCssVariables(doc, win);
    const catalog = getCatalogForLocale(callbacks.getLocale?.() ?? win.navigator?.language);
    const container = findLeftSidebarContainer(doc, target);
    const rect = container?.getBoundingClientRect?.();

    const left = rect && rect.width > 40 ? Math.max(4, Math.round(rect.left) + 6) : 8;
    const top = rect && rect.height > 40 ? Math.max(4, Math.round(rect.top) + 6) : 38;
    const width =
      rect && rect.width > 40 ? Math.max(160, Math.round(rect.width) - 12) : 248;
    const height =
      rect && rect.height > 40
        ? Math.max(80, Math.round(rect.height) - 12)
        : Math.max(240, (win.innerHeight ?? 760) - 48);

    const accentHex = forceNew ? tokens.statusWarning : tokens.accent;
    const bgTint = forceNew ? tokens.statusWarningTint : tokens.statusSuccessTint;
    const titleText = forceNew
      ? catalog.actions.dropOverlayForceNewTitle
      : catalog.actions.dropOverlayTitle;
    const hintText = forceNew
      ? catalog.actions.dropOverlayForceNewHint
      : catalog.actions.dropOverlayHint;

    if (!activeDropOverlayEl) {
      const overlay = doc.createElement("div");
      overlay.setAttribute?.("data-testid", "paseo-finder-sidebar-drop-overlay");
      if (overlay.style) {
        overlay.style.position = "fixed";
        overlay.style.zIndex = "9998";
        overlay.style.pointerEvents = "none";
        overlay.style.borderRadius = "10px";
        overlay.style.display = "flex";
        overlay.style.flexDirection = "column";
        overlay.style.alignItems = "center";
        overlay.style.justifyContent = "center";
        overlay.style.padding = "16px";
        overlay.style.boxSizing = "border-box";
        overlay.style.backdropFilter = "blur(2px)";
        overlay.style.fontFamily =
          "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, sans-serif";
      }

      const card = doc.createElement("div");
      if (card.style) {
        card.style.backgroundColor = tokens.surface0;
        card.style.border = `1px solid ${tokens.border}`;
        card.style.borderRadius = "8px";
        card.style.padding = "12px 14px";
        card.style.display = "flex";
        card.style.flexDirection = "column";
        card.style.alignItems = "center";
        card.style.gap = "6px";
        card.style.textAlign = "center";
        card.style.maxWidth = "230px";
        card.style.boxShadow = tokens.shadowLg;
      }

      const iconWrap = doc.createElement("div");
      iconWrap.innerHTML = LUCIDE_SVGS.FolderPlus;
      if (iconWrap.style) {
        iconWrap.style.color = accentHex;
        iconWrap.style.display = "flex";
        iconWrap.style.alignItems = "center";
        iconWrap.style.justifyContent = "center";
      }

      const titleNode = doc.createElement("div");
      titleNode.setAttribute?.("data-role", "drop-title");
      if (titleNode.style) {
        titleNode.style.color = tokens.foreground;
        titleNode.style.fontSize = "12.5px";
        titleNode.style.fontWeight = "600";
        titleNode.style.lineHeight = "1.35";
      }

      const hintNode = doc.createElement("div");
      hintNode.setAttribute?.("data-role", "drop-hint");
      if (hintNode.style) {
        hintNode.style.color = tokens.foregroundMuted;
        hintNode.style.fontSize = "11px";
        hintNode.style.lineHeight = "1.35";
      }

      card.appendChild?.(iconWrap);
      card.appendChild?.(titleNode);
      card.appendChild?.(hintNode);
      overlay.appendChild?.(card);
      markPluginInjected(overlay);
      doc.body.appendChild?.(overlay);
      activeDropOverlayEl = overlay;
    }

    if (activeDropOverlayEl.style) {
      activeDropOverlayEl.style.left = `${left}px`;
      activeDropOverlayEl.style.top = `${top}px`;
      activeDropOverlayEl.style.width = `${width}px`;
      activeDropOverlayEl.style.height = `${height}px`;
      activeDropOverlayEl.style.border = `2px dashed ${accentHex}`;
      activeDropOverlayEl.style.backgroundColor = bgTint;
    }

    const titleEl = activeDropOverlayEl.querySelector?.('[data-role="drop-title"]');
    if (titleEl) titleEl.textContent = titleText;
    const hintEl = activeDropOverlayEl.querySelector?.('[data-role="drop-hint"]');
    if (hintEl) hintEl.textContent = hintText;

    if (activeDropWatchdog) {
      clearTimeout(activeDropWatchdog);
    }
    activeDropWatchdog = setTimeout(() => {
      hideSidebarDropOverlay();
    }, 240);
  };

  const canHandleSidebarFolderDrop = (de: MinimalDragEvent): boolean => {
    if (!callbacks.isEnabled() || !callbacks.onDropFolders) return false;
    const prefs = readSidebarDropPreferences(win.localStorage);
    if (!prefs.enabled) return false;
    if (!isExternalFileDragEvent(de)) return false;
    return isInsideSidebarDropZone(de.target, doc);
  };

  const onDragEnterOrOver = (ev: unknown) => {
    const de = ev as MinimalDragEvent;
    if (!canHandleSidebarFolderDrop(de)) {
      hideSidebarDropOverlay();
      return;
    }
    de.preventDefault();
    de.stopPropagation();
    if (de.dataTransfer) {
      de.dataTransfer.dropEffect = "copy";
    }
    const prefs = readSidebarDropPreferences(win.localStorage);
    const forceNew = Boolean(de.altKey) || prefs.defaultBehavior === "always-create";
    showSidebarDropOverlay(de.target, forceNew);
  };

  const onDragLeave = (ev: unknown) => {
    const de = ev as MinimalDragEvent;
    if (!de.relatedTarget || !isInsideSidebarDropZone(de.relatedTarget, doc)) {
      hideSidebarDropOverlay();
    }
  };

  const onDropCapture = (ev: unknown) => {
    const de = ev as MinimalDragEvent;
    if (!canHandleSidebarFolderDrop(de)) {
      hideSidebarDropOverlay();
      return;
    }
    de.preventDefault();
    de.stopPropagation();
    hideSidebarDropOverlay();

    const droppedPaths = extractDroppedFilePaths(de, win);
    if (droppedPaths.length === 0 || !callbacks.onDropFolders) {
      return;
    }

    const prefs = readSidebarDropPreferences(win.localStorage);
    const forceNew = Boolean(de.altKey) || prefs.defaultBehavior === "always-create";
    const catalog = getCatalogForLocale(callbacks.getLocale?.() ?? win.navigator?.language);

    void callbacks
      .onDropFolders(droppedPaths, { forceNew })
      .then((res) => {
        if (!res) return;
        if (!res.ok) {
          showDropReceiptToast(res.message, true);
          return;
        }
        if (res.primaryWorkspaceId) {
          focusWorkspaceInApp(res.primaryWorkspaceId, res.primaryProjectId, doc, win);
        }
        if (res.createdCount + res.reusedCount > 1) {
          showDropReceiptToast(
            `${catalog.actions.workspaceImportedBatchToast}: ${res.primaryWorkspaceName} (+${res.createdCount + res.reusedCount - 1})`,
          );
        } else if (res.createdCount > 0) {
          showDropReceiptToast(
            `${catalog.actions.workspaceCreatedToast}: ${res.primaryWorkspaceName}`,
          );
        } else {
          showDropReceiptToast(
            `${catalog.actions.workspaceReusedToast}: ${res.primaryWorkspaceName}`,
          );
        }
      })
      .catch((err) => {
        showDropReceiptToast(err instanceof Error ? err.message : String(err), true);
      });
  };

  const onPopState = () => {
    if (activeMenuEl) {
      removeMenu();
    }
    checkActiveWorkspaceRouteSync();
  };

  const onWindowBlur = () => {
    hideSidebarDropOverlay();
    isMouseInsideSidebar = false;
    lastHoveredSidebarWorkspaceId = null;
    lastHoveredSidebarRowEl = null;
  };

  doc.addEventListener("pointerdown", onPointerDownCapture, true);
  doc.addEventListener("mousedown", onPointerDownCapture, true);
  doc.addEventListener("pointermove", onPointerMoveCapture, { capture: true, passive: true } as unknown as boolean);
  doc.addEventListener("click", onClickCapture, true);
  doc.addEventListener("dblclick", onDblClickCapture, true);
  doc.addEventListener("contextmenu", onContextMenuCapture, true);
  doc.addEventListener("dragenter", onDragEnterOrOver, true);
  doc.addEventListener("dragover", onDragEnterOrOver, true);
  doc.addEventListener("dragleave", onDragLeave, true);
  doc.addEventListener("dragend", hideSidebarDropOverlay, true);
  doc.addEventListener("drop", onDropCapture, true);
  win.addEventListener("keydown", onKeyDownCapture, true);
  win.addEventListener("popstate", onPopState, false);
  win.addEventListener("hashchange", onPopState, false);
  win.addEventListener("blur", onWindowBlur, false);

  const quickJumpGlobalBridge = {
    status: () => getQuickJumpClientStatus(doc, win),
    open: async (initialQuery?: string) => {
      if (!callbacks.onListJumpProjects || !callbacks.onExecuteQuickJump) return null;
      const jumpPrefs = readQuickJumpPreferences(win.localStorage);
      return openQuickWorkspaceSwitcherModal(
        {
          initialQuery,
          enableClientCache: true,
          locale: resolveLocale(),
          defaultJumpMode: jumpPrefs.quickJumpDefaultAction,
          onListJumpProjects: (q) => callbacks.onListJumpProjects!(q),
          onExecuteQuickJump: (input) => callbacks.onExecuteQuickJump!(input),
          onAfterJump: (summary) => {
            showDropReceiptToast(summary.message, !summary.ok);
          },
          onDisposed: () => {
            isOpeningQuickJumpModal = false;
            activeQuickJumpModalEl = null;
          },
        },
        doc,
        win,
      );
    },
    refreshCache: async () => {
      if (!callbacks.onListJumpProjects) return 0;
      const scope = inferActiveServerId(doc, win);
      const fresh = await callbacks.onListJumpProjects("");
      setCachedQuickJumpCandidates(scope, fresh, "rpc");
      return fresh.length;
    },
    clearCache: () => {
      clearCachedQuickJumpCandidates();
    },
  };
  const threadHistoryGlobalBridge = {
    status: () => getThreadHistoryStatus(win as unknown as ThreadHistoryWindow),
    back: () =>
      navigateThreadHistory({
        direction: "back",
        doc: doc as unknown as ThreadHistoryDocument,
        win: win as unknown as ThreadHistoryWindow,
        callbacks: threadHistoryCallbacks,
      }),
    forward: () =>
      navigateThreadHistory({
        direction: "forward",
        doc: doc as unknown as ThreadHistoryDocument,
        win: win as unknown as ThreadHistoryWindow,
        callbacks: threadHistoryCallbacks,
      }),
    sync: () =>
      syncThreadVisitFromHost(
        doc as unknown as ThreadHistoryDocument,
        win as unknown as ThreadHistoryWindow,
        { callbacks: threadHistoryCallbacks },
      ),
    clear: () => clearThreadVisitHistory(win as unknown as ThreadHistoryWindow),
  };
  if (typeof globalThis !== "undefined") {
    (globalThis as Record<string, unknown>).__paseoFinderQuickJump = quickJumpGlobalBridge;
    (globalThis as Record<string, unknown>).__paseoFinderThreadHistory =
      threadHistoryGlobalBridge;
  }

  return () => {
    if (typeof globalThis !== "undefined") {
      const g = globalThis as Record<string, unknown>;
      if (g.__paseoFinderQuickJump === quickJumpGlobalBridge) {
        delete g.__paseoFinderQuickJump;
      }
      if (g.__paseoFinderThreadHistory === threadHistoryGlobalBridge) {
        delete g.__paseoFinderThreadHistory;
      }
    }
    activeShowQuickThreadMetadataBar = null;
    cmdLYieldBridge.dispose();
    if (activeDesktopRevealCallbacks === callbacks) {
      activeDesktopRevealCallbacks = null;
    }
    activeInlineSession?.cancel();
    removeMenu();
    hideSidebarDropOverlay();
    if (titleHoldPostDropTimer) {
      clearTimeout(titleHoldPostDropTimer);
      titleHoldPostDropTimer = null;
    }
    clearPendingPostFailureResyncTimers();
    suppressForeignQuickJumpUntilMs = 0;
    if (activeDropToastTimer) clearTimeout(activeDropToastTimer);
    activeDropToastEl?.remove?.();
    if (tabMenuRafId !== null) {
      win.cancelAnimationFrame?.(tabMenuRafId);
      tabMenuRafId = null;
    }
    domSub?.unsubscribe();
    domSub = null;
    doc.removeEventListener("pointerdown", onPointerDownCapture, true);
    doc.removeEventListener("mousedown", onPointerDownCapture, true);
    doc.removeEventListener("pointermove", onPointerMoveCapture, true);
    doc.removeEventListener("click", onClickCapture, true);
    doc.removeEventListener("dblclick", onDblClickCapture, true);
    doc.removeEventListener("contextmenu", onContextMenuCapture, true);
    doc.removeEventListener("dragenter", onDragEnterOrOver, true);
    doc.removeEventListener("dragover", onDragEnterOrOver, true);
    doc.removeEventListener("dragleave", onDragLeave, true);
    doc.removeEventListener("dragend", hideSidebarDropOverlay, true);
    doc.removeEventListener("drop", onDropCapture, true);
    win.removeEventListener("keydown", onKeyDownCapture, true);
    win.removeEventListener("popstate", onPopState, false);
    win.removeEventListener("hashchange", onPopState, false);
    win.removeEventListener("blur", onWindowBlur, false);
  };
}

/**
 * Normalizes in-memory Paseo timeline wire frames (`fetch_agent_timeline_response` and `agent_stream`)
 * where a `tool_call` has `status: "failed"` alongside `error: null | undefined`, which would otherwise
 * fail `ToolCallFailedPayloadSchema` (`NonNullUnknownSchema`) in `@getpaseo/client` and freeze the UI.
 */
export function sanitizeTimelineWireObjectDetailed(parsed: unknown): {
  repairedToolCalls: number;
  sanitizedSystemMessages: number;
} {
  if (!parsed || typeof parsed !== "object") {
    return { repairedToolCalls: 0, sanitizedSystemMessages: 0 };
  }
  const root = parsed as Record<string, unknown>;
  const msg =
    root.type === "session_message" && root.message && typeof root.message === "object"
      ? (root.message as Record<string, unknown>)
      : root.type === "session" && root.message && typeof root.message === "object"
        ? (root.message as Record<string, unknown>)
        : root;
  const msgType = msg.type;
  if (msgType !== "fetch_agent_timeline_response" && msgType !== "agent_stream") {
    return { repairedToolCalls: 0, sanitizedSystemMessages: 0 };
  }
  const payload =
    msg.payload && typeof msg.payload === "object"
      ? (msg.payload as Record<string, unknown>)
      : null;
  if (!payload) return { repairedToolCalls: 0, sanitizedSystemMessages: 0 };

  let repaired = 0;
  const fixItem = (item: unknown): { repairedToolCalls: number; sanitizedLeaks: number; dropEmpty: boolean } => {
    if (!item || typeof item !== "object") {
      return { repairedToolCalls: 0, sanitizedLeaks: 0, dropEmpty: false };
    }
    const rec = item as Record<string, unknown>;
    let repairedToolCalls = 0;
    let sanitizedLeaks = 0;
    let dropEmpty = false;

    if (rec.type === "tool_call" && rec.status === "failed") {
      if (rec.error === null || rec.error === undefined) {
        rec.error = { message: "Tool call failed" };
        repairedToolCalls += 1;
      }
    }

    if (
      rec.type === "assistant_message" &&
      typeof rec.text === "string" &&
      rec.text.includes("SYSTEM_MESSAGE>") &&
      isSanitizeLeakedSystemMessagesEnabled()
    ) {
      const cleaned = sanitizeLeakedAntigravitySystemMessages(rec.text);
      if (cleaned.changed) {
        rec.text = cleaned.text;
        sanitizedLeaks += cleaned.strippedCount;
        if (!cleaned.text.trim()) {
          dropEmpty = true;
        }
      }
    }
    return { repairedToolCalls, sanitizedLeaks, dropEmpty };
  };

  let sanitizedLeaks = 0;
  if (Array.isArray(payload.entries)) {
    const kept: unknown[] = [];
    let droppedAny = false;
    for (const entry of payload.entries) {
      if (entry && typeof entry === "object") {
        const eRec = entry as Record<string, unknown>;
        const mainRes = fixItem(eRec.item);
        repaired += mainRes.repairedToolCalls;
        sanitizedLeaks += mainRes.sanitizedLeaks;
        if (Array.isArray(eRec.collapsed)) {
          for (const c of eRec.collapsed) {
            if (c && typeof c === "object") {
              const cRes = fixItem((c as Record<string, unknown>).item ?? c);
              repaired += cRes.repairedToolCalls;
              sanitizedLeaks += cRes.sanitizedLeaks;
            }
          }
        }
        if (mainRes.dropEmpty) {
          droppedAny = true;
          continue;
        }
      }
      kept.push(entry);
    }
    if (droppedAny) {
      payload.entries = kept;
    }
  }
  if (payload.item && typeof payload.item === "object") {
    const itemRes = fixItem(payload.item);
    repaired += itemRes.repairedToolCalls;
    sanitizedLeaks += itemRes.sanitizedLeaks;
  }
  if (
    payload.event &&
    typeof payload.event === "object" &&
    (payload.event as Record<string, unknown>).item &&
    typeof (payload.event as Record<string, unknown>).item === "object"
  ) {
    const evRes = fixItem((payload.event as Record<string, unknown>).item);
    repaired += evRes.repairedToolCalls;
    sanitizedLeaks += evRes.sanitizedLeaks;
  }
  return { repairedToolCalls: repaired, sanitizedSystemMessages: sanitizedLeaks };
}

export function sanitizeFailedToolCallWireObject(parsed: unknown): number {
  const res = sanitizeTimelineWireObjectDetailed(parsed);
  return res.repairedToolCalls + res.sanitizedSystemMessages;
}

export function installTimelineWireSanitizer(win?: unknown): {
  installed: boolean;
  getRepairedCount: () => number;
  getSanitizedSystemMessageCount: () => number;
} {
  if (win === null) {
    return { installed: false, getRepairedCount: () => 0, getSanitizedSystemMessageCount: () => 0 };
  }
  const target = (
    win !== undefined
      ? win
      : typeof window !== "undefined" && typeof (window as { document?: unknown }).document !== "undefined"
        ? window
        : null
  ) as (Record<string, unknown> & { JSON?: typeof JSON }) | null;
  if (!target || !target.JSON || typeof target.JSON.parse !== "function") {
    return { installed: false, getRepairedCount: () => 0, getSanitizedSystemMessageCount: () => 0 };
  }
  const existing = target.__paseoFinderTimelineWireSanitizer as
    | {
        installed: boolean;
        getRepairedCount: () => number;
        getSanitizedSystemMessageCount?: () => number;
      }
    | undefined;
  if (existing?.installed && typeof existing.getSanitizedSystemMessageCount === "function") {
    return existing as {
      installed: boolean;
      getRepairedCount: () => number;
      getSanitizedSystemMessageCount: () => number;
    };
  }
  const origParse = target.JSON.parse.bind(target.JSON);
  let repairedTotal = 0;
  let sanitizedSysMsgTotal = 0;
  target.JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    const res = origParse(text, reviver);
    if (
      typeof text === "string" &&
      (text.includes('"fetch_agent_timeline_response"') || text.includes('"agent_stream"')) &&
      ((text.includes('"status":"failed"') && text.includes('"error":null')) ||
        text.includes("SYSTEM_MESSAGE>"))
    ) {
      const detail = sanitizeTimelineWireObjectDetailed(res);
      repairedTotal += detail.repairedToolCalls + detail.sanitizedSystemMessages;
      sanitizedSysMsgTotal += detail.sanitizedSystemMessages;
    }
    return res;
  }) as typeof JSON.parse;
  const handle = {
    installed: true,
    getRepairedCount: () => repairedTotal,
    getSanitizedSystemMessageCount: () => sanitizedSysMsgTotal,
  };
  target.__paseoFinderTimelineWireSanitizer = handle;
  return handle;
}
