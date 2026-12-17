/// <reference lib="dom" />
/**
 * Shared host-native sidebar tree primitives and unified soft-clear store
 * consumed by `client/sidebar-child-sessions-web.ts`, `client/subagents-tree-web.ts`,
 * and `client/settings-screen.tsx`.
 *
 * Keeps curved elbow/stem geometry, `@container` responsive title protection,
 * hover-swap clear buttons (zero nested `<button>`), restore rows, and the
 * `paseo:finder-plugin:sidebar-cleared-children-v1` persistence store in one SSOT.
 */
import type { PaseoThemeTokens } from "../shared/paseo-theme";
import {
  SIDEBAR_CLEARED_CHILDREN_STORAGE_KEY,
  normalizeDismissedChildrenState,
  restoreDismissedChildren,
  upsertDismissedChildEntries,
  type DismissedChildEntry,
  type DismissedChildrenState,
} from "../shared/sidebar-child-sessions";
import { resolveExplicitWebWindow } from "./metro-registry";
import {
  ensureAccessibleContrastColor,
  resolveAccessibleMutedColor,
} from "./model-brand-icon-web";
import { MODEL_BRAND_MIN_CONTRAST } from "../shared/model-brand-icons";

export const SIDEBAR_TREE_INDENT_PX = 22;
export const SIDEBAR_TREE_CONNECTOR_X_PX = 16;
export const SIDEBAR_TREE_PRIMITIVES_STYLE_ID = "paseo-finder-sidebar-tree-primitives-style";
export const CHILD_ROW_CLEAR_BTN_TESTID = "paseo-finder-child-row-clear";
export const CLEARED_RESTORE_ROW_TESTID = "paseo-finder-cleared-restore-row";
export const CLEARED_RESTORE_BTN_TESTID = "paseo-finder-cleared-restore-btn";
export const CLEARED_ARCHIVE_BTN_TESTID = "paseo-finder-cleared-archive-btn";
export const DISMISSED_CHILDREN_CHANGED_EVENT = "paseo-finder:dismissed-children-changed";
const LEGACY_ARCHIVED_SUBAGENTS_KEY = "paseo:finder-plugin:archived-subagents-v1";
const LEGACY_MIGRATION_DONE_KEY = "paseo:finder-plugin:sidebar-cleared-migrated-v1";

const CLEAR_X_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6"/></svg>';

export interface SidebarTreeThemePalette {
  name?: string;
  foreground: string;
  foregroundMuted: string;
  foregroundExtraMuted: string;
  border: string;
  surfaceSidebar: string;
  surfaceSidebarHover: string;
  surfaceSidebarSelected: string;
  surface2: string;
  statusDotRunning: string;
}

export function pickSidebarTreeThemePalette(
  tokens: Pick<
    PaseoThemeTokens,
    | "name"
    | "foreground"
    | "foregroundMuted"
    | "foregroundExtraMuted"
    | "border"
    | "surfaceSidebar"
    | "surfaceSidebarHover"
    | "surfaceSidebarSelected"
    | "surface2"
    | "statusDotRunning"
  >,
): SidebarTreeThemePalette {
  return {
    name: tokens.name,
    foreground: tokens.foreground,
    foregroundMuted: tokens.foregroundMuted,
    foregroundExtraMuted: tokens.foregroundExtraMuted,
    border: tokens.border,
    surfaceSidebar: tokens.surfaceSidebar,
    surfaceSidebarHover: tokens.surfaceSidebarHover,
    surfaceSidebarSelected: tokens.surfaceSidebarSelected,
    surface2: tokens.surface2,
    statusDotRunning: tokens.statusDotRunning,
  };
}

/**
 * Resolve a muted text color that meets `>= 4.6:1` against both resting sidebar surface
 * and hover surfaces (`surfaceSidebar`, `surfaceSidebarHover`, `surface2`) across all 7 themes.
 */
export function resolveRestoreRowTextColor(p: SidebarTreeThemePalette): string {
  const minRatio = MODEL_BRAND_MIN_CONTRAST + 0.1;
  let color = resolveAccessibleMutedColor(
    { foreground: p.foreground, foregroundMuted: p.foregroundMuted },
    p.surfaceSidebar,
    minRatio,
  );
  color = ensureAccessibleContrastColor(color, p.foreground, p.surfaceSidebarHover, minRatio);
  color = ensureAccessibleContrastColor(color, p.foreground, p.surface2, minRatio);
  return color;
}

/**
 * Shared stylesheet for curved connectors, `@container` narrow-sidebar safety,
 * non-nested `div[role="button"]` rows, hover-swap clear buttons, and restore bars.
 */
export function buildSidebarTreePrimitivesCss(p: SidebarTreeThemePalette): string {
  const accessibleMuted = resolveRestoreRowTextColor(p);
  return [
    `.pff-tree-block{display:flex;flex-direction:column;position:relative;container-type:inline-size;}`,
    `.pff-row{box-sizing:border-box;position:relative;display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;border-radius:7px;cursor:pointer;color:${p.foreground};font:400 12.5px/18px system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;min-width:0;}`,
    `.pff-row:hover{background:${p.surfaceSidebarHover};}`,
    `.pff-row[aria-current="true"]{background:${p.surfaceSidebarSelected};font-weight:500;}`,
    `.pff-row:focus-visible{outline:2px solid ${p.statusDotRunning};outline-offset:-2px;}`,
    `.pff-row .pff-title{flex:1 1 auto;min-width:64px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}`,
    `.pff-row .pff-tail{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:flex-end;margin-left:2px;}`,
    `.pff-row .pff-age{flex:0 0 auto;font-size:11px;color:${accessibleMuted};font-variant-numeric:tabular-nums;white-space:nowrap;}`,
    `.pff-row .pff-clear-btn{display:none;align-items:center;justify-content:center;width:24px;height:24px;margin:-2px -4px -2px 0;padding:0;border:none;border-radius:5px;background:transparent;color:${accessibleMuted};cursor:pointer;flex-shrink:0;line-height:0;}`,
    `.pff-row .pff-clear-btn:hover{background:${p.surface2};color:${p.foreground};}`,
    `.pff-row .pff-clear-btn:focus-visible{outline:1.5px solid ${p.statusDotRunning};outline-offset:1px;}`,
    `.pff-row[data-clearable="true"]:hover .pff-age,.pff-row[data-clearable="true"]:focus-within .pff-age{display:none;}`,
    `.pff-row[data-clearable="true"]:hover .pff-clear-btn,.pff-row[data-clearable="true"]:focus-within .pff-clear-btn{display:inline-flex;}`,
    `.pff-row:hover .pff-brand-icon,.pff-row[aria-current="true"] .pff-brand-icon{opacity:1 !important;}`,
    `.pff-elbow{position:absolute;top:-3px;height:calc(50% + 3px);width:6px;border-left:1px solid ${p.border};border-bottom:1px solid ${p.border};border-bottom-left-radius:6px;pointer-events:none;}`,
    `.pff-stem{position:absolute;top:50%;bottom:0;border-left:1px solid ${p.border};pointer-events:none;}`,
    `.pff-restore-row{box-sizing:border-box;position:relative;display:flex;align-items:center;gap:5px;height:24px;padding:0 8px;border-radius:6px;font:400 11px/16px system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:${accessibleMuted};user-select:none;min-width:0;}`,
    `.pff-restore-row:hover{background:${p.surfaceSidebarHover};}`,
    `.pff-restore-btn,.pff-restore-archive-btn{border:none;background:transparent;padding:0 4px;height:20px;border-radius:4px;font-size:11px;line-height:16px;cursor:pointer;color:${accessibleMuted};font-family:inherit;}`,
    `.pff-restore-btn:hover,.pff-restore-archive-btn:hover{color:${p.foreground};background:${p.surface2};}`,
    `.pff-restore-archive-btn,.pff-restore-archive{margin-left:auto;visibility:hidden;pointer-events:none;opacity:0;transition:opacity 100ms ease;}`,
    `.pff-restore-row:hover .pff-restore-archive-btn,.pff-restore-row:focus-within .pff-restore-archive-btn,.pff-restore-row:hover .pff-restore-archive,.pff-restore-row:focus-within .pff-restore-archive{visibility:visible;pointer-events:auto;opacity:1;}`,
    `@container (max-width: 160px){.pff-model-tag{display:none !important;}}`,
  ].join("\n");
}

export function ensureSidebarTreePrimitivesStyle(
  doc: Document,
  palette: SidebarTreeThemePalette,
): HTMLStyleElement | null {
  if (!doc?.head) return null;
  let style = doc.getElementById(SIDEBAR_TREE_PRIMITIVES_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement("style");
    style.id = SIDEBAR_TREE_PRIMITIVES_STYLE_ID;
    doc.head.appendChild(style);
  }
  const css = buildSidebarTreePrimitivesCss(palette);
  if (style.textContent !== css) {
    style.textContent = css;
  }
  return style;
}

/**
 * Append curved `.pff-elbow` and optional continuing `.pff-stem` to a tree row.
 */
export function appendTreeConnectors(
  doc: Document,
  rowEl: HTMLElement,
  opts: {
    hasNext: boolean;
    connectorLeftPx?: number;
  },
): void {
  const leftPx = opts.connectorLeftPx ?? SIDEBAR_TREE_CONNECTOR_X_PX - SIDEBAR_TREE_INDENT_PX;
  const elbow = doc.createElement("span");
  elbow.className = "pff-elbow";
  elbow.style.left = `${leftPx}px`;
  rowEl.appendChild(elbow);
  if (opts.hasNext) {
    const stem = doc.createElement("span");
    stem.className = "pff-stem";
    stem.style.left = `${leftPx}px`;
    rowEl.appendChild(stem);
  }
}

/**
 * Bind click and keyboard (Enter / Space) activation onto a `<div role="button" tabindex="0">`
 * without intercepting clicks or keystrokes originating inside nested interactive controls.
 */
export function bindAccessibleRowActivation(
  rowEl: HTMLElement,
  onActivate: (ev: MouseEvent | KeyboardEvent) => void,
): void {
  rowEl.addEventListener("click", (ev) => {
    const target = ev.target as Element | null;
    if (target && target !== rowEl && target.closest?.("button, a, input, select")) {
      return;
    }
    onActivate(ev);
  });
  rowEl.addEventListener("keydown", (ev) => {
    const target = ev.target as Element | null;
    if (target && target !== rowEl && target.closest?.("button, a, input, select")) {
      return;
    }
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      onActivate(ev);
    }
  });
}

export interface CreateChildRowClearButtonOptions {
  zh?: boolean;
  canClear?: boolean;
  title?: string;
  ariaLabel?: string;
  onClear: (ev: MouseEvent) => void;
  onArchive?: (ev: MouseEvent) => void;
}

/**
 * Hover-revealed 18x18 `×` clear button for non-running sidebar child rows.
 * Plain click soft-clears; Option/Alt+Click triggers explicit real archive when wired.
 */
export function createChildRowClearButton(
  doc: Document,
  opts: CreateChildRowClearButtonOptions,
): HTMLButtonElement | null {
  if (opts.canClear === false) return null;
  const zh = Boolean(opts.zh);
  const btn = doc.createElement("button");
  btn.type = "button";
  btn.className = "pff-clear-btn";
  btn.setAttribute("data-testid", CHILD_ROW_CLEAR_BTN_TESTID);

  const defaultLabel = opts.onArchive
    ? zh
      ? "从视图清除 · ⌥+点击归档"
      : "Clear from view · ⌥+Click to archive"
    : zh
      ? "从视图清除"
      : "Clear from view";
  btn.setAttribute("aria-label", opts.ariaLabel ?? defaultLabel);
  btn.title = opts.title ?? defaultLabel;
  btn.innerHTML = CLEAR_X_SVG;

  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.altKey && opts.onArchive) {
      opts.onArchive(ev);
    } else {
      opts.onClear(ev);
    }
  });
  btn.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.stopPropagation();
    }
  });

  return btn;
}

export interface CreateClearedRestoreRowOptions {
  count: number;
  zh?: boolean;
  indentPx?: number;
  connectorLeftPx?: number;
  hasNext?: boolean;
  onRestore: () => void;
  onArchive?: () => void;
}

/**
 * Quiet footer row at the bottom of a parent's child tree:
 * `╰ N cleared · Restore` (with optional hover `Archive` action for Paseo child sessions).
 */
export function createClearedRestoreRow(
  doc: Document,
  opts: CreateClearedRestoreRowOptions,
): HTMLDivElement | null {
  if (opts.count <= 0) return null;
  const zh = Boolean(opts.zh);
  const row = doc.createElement("div");
  row.className = "pff-restore-row";
  row.setAttribute("data-testid", CLEARED_RESTORE_ROW_TESTID);
  row.setAttribute("data-cleared-count", String(opts.count));
  row.style.marginLeft = `${opts.indentPx ?? SIDEBAR_TREE_INDENT_PX}px`;

  appendTreeConnectors(doc, row, {
    hasNext: Boolean(opts.hasNext),
    connectorLeftPx: opts.connectorLeftPx,
  });

  const label = doc.createElement("span");
  label.textContent = zh ? `已清除 ${opts.count} 项` : `${opts.count} cleared`;
  row.appendChild(label);

  const sep = doc.createElement("span");
  sep.textContent = "·";
  sep.setAttribute("aria-hidden", "true");
  row.appendChild(sep);

  const restoreBtn = doc.createElement("button");
  restoreBtn.type = "button";
  restoreBtn.className = "pff-restore-btn";
  restoreBtn.setAttribute("data-testid", CLEARED_RESTORE_BTN_TESTID);
  restoreBtn.textContent = zh ? "恢复" : "Restore";
  restoreBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    opts.onRestore();
  });
  row.appendChild(restoreBtn);

  if (opts.onArchive) {
    const archiveBtn = doc.createElement("button");
    archiveBtn.type = "button";
    archiveBtn.className = "pff-restore-archive-btn pff-restore-archive";
    archiveBtn.setAttribute("data-testid", CLEARED_ARCHIVE_BTN_TESTID);
    archiveBtn.textContent = zh ? "归档" : "Archive";
    archiveBtn.title = zh
      ? "在 Paseo 中真实归档这些已完成子会话"
      : "Archive these finished sub-sessions in Paseo";
    archiveBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      opts.onArchive?.();
    });
    row.appendChild(archiveBtn);
  }

  return row;
}

// ---------------------------------------------------------------------------
// Unified soft-clear store (wraps `shared/sidebar-child-sessions.ts` pure logic)
// ---------------------------------------------------------------------------

function normalizeLegacySubagentId(raw: string): string {
  return raw.replace(/^vec-subagent:/i, "").trim();
}

function migrateLegacyArchivedSubagents(
  w: Window,
  baseState: DismissedChildrenState,
): DismissedChildrenState {
  try {
    const storage = w.localStorage;
    if (!storage) return baseState;
    if (storage.getItem(LEGACY_MIGRATION_DONE_KEY) === "1") return baseState;
    const rawLegacy = storage.getItem(LEGACY_ARCHIVED_SUBAGENTS_KEY);
    if (!rawLegacy) {
      storage.setItem(LEGACY_MIGRATION_DONE_KEY, "1");
      return baseState;
    }
    const parsed = JSON.parse(rawLegacy) as Record<string, unknown>;
    const additions: DismissedChildEntry[] = [];
    const nowMs = Date.now();
    Object.values(parsed ?? {}).forEach((list) => {
      if (!Array.isArray(list)) return;
      list.forEach((rawId) => {
        if (typeof rawId !== "string") return;
        const norm = normalizeLegacySubagentId(rawId);
        if (!norm || baseState.entries[norm]) return;
        additions.push({
          id: norm,
          parentWorkspaceId: "",
          kind: "internal-subagent",
          clearedAtMs: nowMs,
          lastActivityAtClearMs: null,
        });
      });
    });
    const nextState =
      additions.length > 0 ? upsertDismissedChildEntries(baseState, additions) : baseState;
    storage.setItem(SIDEBAR_CLEARED_CHILDREN_STORAGE_KEY, JSON.stringify(nextState));
    storage.setItem(LEGACY_MIGRATION_DONE_KEY, "1");
    return nextState;
  } catch {
    return baseState;
  }
}

function purgeIdsFromLegacyArchivedKey(w: Window, removedIds: ReadonlySet<string>): void {
  if (removedIds.size === 0) return;
  try {
    const storage = w.localStorage;
    const raw = storage?.getItem(LEGACY_ARCHIVED_SUBAGENTS_KEY);
    if (!raw || !storage) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    let touched = false;
    const next: Record<string, unknown> = {};
    Object.entries(parsed ?? {}).forEach(([k, val]) => {
      if (!Array.isArray(val)) {
        next[k] = val;
        return;
      }
      const kept = val.filter((item) => {
        if (typeof item !== "string") return true;
        const norm = normalizeLegacySubagentId(item);
        const drop = removedIds.has(item) || removedIds.has(norm);
        if (drop) touched = true;
        return !drop;
      });
      if (kept.length > 0) next[k] = kept;
    });
    if (touched) {
      storage.setItem(LEGACY_ARCHIVED_SUBAGENTS_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage errors
  }
}

export function purgeLegacyArchivedSubagentIds(
  win: Window | null | undefined,
  removedIds: ReadonlySet<string>,
): void {
  const w = resolveExplicitWebWindow<Window>(win);
  if (!w || removedIds.size === 0) return;
  purgeIdsFromLegacyArchivedKey(w, removedIds);
}

export function readDismissedChildrenState(win?: Window | null): DismissedChildrenState {
  const w = resolveExplicitWebWindow<Window>(win);
  if (!w?.localStorage) return { version: 1, entries: {} };
  try {
    const raw = w.localStorage.getItem(SIDEBAR_CLEARED_CHILDREN_STORAGE_KEY);
    const state = normalizeDismissedChildrenState(raw);
    return migrateLegacyArchivedSubagents(w, state);
  } catch {
    return { version: 1, entries: {} };
  }
}

export function writeDismissedChildrenState(
  win: Window | null | undefined,
  next: DismissedChildrenState,
  opts: { emitEvent?: boolean } = {},
): DismissedChildrenState {
  const normalized = normalizeDismissedChildrenState(next);
  const w = resolveExplicitWebWindow<Window>(win);
  try {
    w?.localStorage?.setItem(SIDEBAR_CLEARED_CHILDREN_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage errors
  }
  if (opts.emitEvent !== false) {
    try {
      w?.dispatchEvent(new CustomEvent(DISMISSED_CHILDREN_CHANGED_EVENT, { detail: normalized }));
    } catch {
      // Ignore event errors
    }
  }
  return normalized;
}

export function dismissChildren(
  win: Window | null | undefined,
  entries: readonly DismissedChildEntry[],
): DismissedChildrenState {
  const current = readDismissedChildrenState(win);
  const next = upsertDismissedChildEntries(current, entries);
  return writeDismissedChildrenState(win, next);
}

export function restoreDismissedChildrenInStore(
  win: Window | null | undefined,
  filter: {
    ids?: readonly string[];
    parentWorkspaceId?: string;
    kind?: DismissedChildEntry["kind"];
    all?: boolean;
  },
): { nextState: DismissedChildrenState; restoredCount: number } {
  const current = readDismissedChildrenState(win);
  const res = restoreDismissedChildren(current, filter);
  if (res.restoredCount > 0) {
    const w = resolveExplicitWebWindow<Window>(win);
    if (w) {
      const removed = new Set<string>();
      Object.keys(current.entries).forEach((id) => {
        if (!res.nextState.entries[id]) removed.add(id);
      });
      purgeIdsFromLegacyArchivedKey(w, removed);
    }
    writeDismissedChildrenState(win, res.nextState);
  }
  return res;
}
