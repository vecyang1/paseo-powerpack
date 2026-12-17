import {
  type ChartKind,
  type ChartLayoutRecord,
  type ChartWidthMode,
  type ChartWidthPreferences,
  DEFAULT_CHART_WIDTH_PREFS,
  MAX_MERMAID_HEIGHT_PX,
  MAX_TABLE_COL_WIDTH_PX,
  MIN_CHART_BLOCK_WIDTH_PX,
  MIN_MERMAID_HEIGHT_PX,
  MIN_TABLE_COL_WIDTH_PX,
  clampNumber,
  computeBreakoutGeometry,
  computeChartFingerprint,
  computeColumnDropTarget,
  computeColumnResizeDelta,
  computeHandleDragWidth,
  computeHorizontalDragAutoScrollDelta,
  computeSmartColumnAutoWidth,
  computeWideTargetWidth,
  invertColumnOrder,
  pruneChartLayoutMap,
  scaleColumnWidthsProportionally,
} from "../shared/chart-width-math";
import {
  applyColumnOrder,
  composeColumnOrders,
  isIdentityColumnOrder,
  moveColumnOrder,
  reorderMarkdownTableInDocument,
  validateColumnOrder,
} from "../shared/table-ast-utils";
import {
  copyTableElement,
  readSmartCopyPreferences,
} from "./smart-copy-web";
import { syncPaseoThemeCssVariables } from "./theme-web";
import {
  CADENCE_PILL_V2_ATTR,
  GITHUB_REPO_PILL_V2_ATTR,
  LEGACY_CADENCE_PILL_ATTR,
  LEGACY_GITHUB_REPO_PILL_ATTR,
  LEGACY_NOTION_PILL_ATTR,
  NOTION_PILL_V2_ATTR,
} from "../shared/legacy-coexistence-dom";

export const CHART_WIDTH_PREFS_STORAGE_KEY = "paseo_finder_chart_width_prefs";
export const CHART_WIDTH_LAYOUTS_STORAGE_KEY = "paseo_finder_chart_width_layouts";
export const CHART_WIDTH_STATUS_EVENT = "paseo-finder:chart-width-status";
export const TABLE_TOOLBAR_OFFSET_PX = 34;
const STYLE_ELEMENT_ID = "paseo-finder-chart-width-style";
const DYNAMIC_STYLE_ELEMENT_ID = "paseo-finder-chart-dynamic-style";

const UI_ATTR = "data-paseo-chart-ui";
const COPY_IGNORE_ATTR = "data-markdown-copy-ignore";
const CHART_ID_ATTR = "data-paseo-chart-id";
const CHART_KIND_ATTR = "data-paseo-chart-kind";
const CHART_MODE_ATTR = "data-paseo-chart-mode";
const TABLE_RESIZED_ATTR = "data-paseo-table-resized";
const TABLE_ANTI_CRUSH_ATTR = "data-paseo-table-anti-crush";
const TABLE_ORIG_ID_ATTR = "data-paseo-orig-chart-id";
const TABLE_ORIG_HEADERS_ATTR = "data-paseo-orig-headers";
const TABLE_COL_ORDER_ATTR = "data-paseo-applied-col-order";
const TH_REORDERABLE_ATTR = "data-paseo-col-reorderable";
const TH_REORDER_BOUND_ATTR = "data-paseo-col-reorder-bound";
const CELL_DRAG_SRC_ATTR = "data-paseo-col-drag-source";
const WRAPPER_REORDERING_ATTR = "data-paseo-col-reordering";
const BODY_COL_DRAGGING_ATTR = "data-paseo-table-col-dragging";
const SHORT_TH_ATTR = "data-paseo-short-th";
const SHORT_LINK_ATTR = "data-paseo-short-link";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface PreviewTableReorderContext {
  table: HTMLTableElement;
  tableIndex: number;
  prevHeaders: string[];
  firstRowCells: string[];
  columnOrder: number[];
}

export type ReorderPreviewTableHandler = (
  ctx: PreviewTableReorderContext,
) => Promise<{ ok: boolean; changed: boolean; resolvedPath?: string; message?: string } | null>;

export interface ChartWidthReceipt {
  at: string;
  action:
    | "drag-width"
    | "drag-col"
    | "reorder-cols"
    | "drag-height"
    | "preset"
    | "auto-fit"
    | "copy"
    | "reset"
    | "clear-all"
    | "self-test";
  kind: ChartKind | "system";
  chartId: string;
  detail: string;
}

export interface ChartWidthStatus {
  preferences: ChartWidthPreferences;
  tablesEnhanced: number;
  mermaidsEnhanced: number;
  savedLayoutsCount: number;
  lastAction: ChartWidthReceipt | null;
  receipts: ChartWidthReceipt[];
}

export interface ChartWidthSelfTestResult {
  ok: boolean;
  fingerprintStable: boolean;
  breakoutSymmetric: boolean;
  narrowPaneScrollSafe: boolean;
  columnDeltaExact: boolean;
  colReorderVerified: boolean;
  domHandlesMounted: boolean;
  toolbarOutsideTable: boolean;
  summary: string;
}

let currentPrefs: ChartWidthPreferences = { ...DEFAULT_CHART_WIDTH_PREFS };
let cachedLayouts: Record<string, ChartLayoutRecord> | null = null;
let getLocaleFn: () => string = () =>
  typeof navigator !== "undefined" ? navigator.language || "en" : "en";
let onReorderPreviewTableFn: ReorderPreviewTableHandler | null = null;
let tablesEnhancedCount = 0;
let mermaidsEnhancedCount = 0;
export let isDraggingNow = false;
const receipts: ChartWidthReceipt[] = [];
const activeTableRealignCleanup = new WeakMap<HTMLTableElement, () => void>();
const registeredDomCleanups = new Set<() => void>();

function listenDom(
  target: {
    addEventListener: (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => void;
    removeEventListener?: (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => void;
  },
  type: string,
  handler: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions,
): void {
  target.addEventListener(type, handler, options);
  registeredDomCleanups.add(() => {
    target.removeEventListener?.(type, handler, options);
  });
}

function scheduleDragFrame(win: Window | null | undefined, cb: () => void): number | null {
  const raf =
    win?.requestAnimationFrame?.bind(win) ??
    (typeof requestAnimationFrame === "function" ? requestAnimationFrame : null);
  if (!raf) {
    cb();
    return null;
  }
  return raf(cb);
}

function cancelDragFrame(win: Window | null | undefined, id: number | null): void {
  if (id === null) return;
  const caf =
    win?.cancelAnimationFrame?.bind(win) ??
    (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : null);
  caf?.(id);
}
const pendingMermaidObservers = new WeakSet<HTMLElement>();
const dynamicChartRules = new Map<string, {
  width?: string;
  maxWidth?: string;
  marginLeft?: string;
  marginRight?: string;
  alignSelf?: string;
  height?: string;
}>();

function flushDynamicChartStyleSheet(doc?: Document | null): void {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  if (!targetDoc || !targetDoc.head) return;
  let styleEl = targetDoc.getElementById(DYNAMIC_STYLE_ELEMENT_ID);
  if (dynamicChartRules.size === 0) {
    if (styleEl) styleEl.remove();
    return;
  }
  const lines: string[] = [];
  for (const [chartId, rule] of dynamicChartRules.entries()) {
    const safeId = chartId.replace(/["\\]/g, "\\$&");
    const decls: string[] = [];
    if (rule.width) decls.push(`width: ${rule.width} !important;`);
    if (rule.maxWidth) decls.push(`max-width: ${rule.maxWidth} !important;`);
    if (rule.marginLeft) decls.push(`margin-left: ${rule.marginLeft} !important;`);
    if (rule.marginRight) decls.push(`margin-right: ${rule.marginRight} !important;`);
    if (rule.alignSelf) decls.push(`align-self: ${rule.alignSelf} !important;`);
    if (rule.height) decls.push(`height: ${rule.height} !important;`);
    if (decls.length > 0) {
      lines.push(`[${CHART_ID_ATTR}="${safeId}"] { ${decls.join(" ")} }`);
    }
  }
  const css = lines.join("\n");
  if (!styleEl) {
    styleEl = targetDoc.createElement("style");
    styleEl.id = DYNAMIC_STYLE_ELEMENT_ID;
    targetDoc.head.appendChild(styleEl);
  }
  if (styleEl.textContent !== css) {
    styleEl.textContent = css;
  }
}

function updateDynamicChartRule(
  doc: Document | null | undefined,
  chartId: string | null | undefined,
  patch: Partial<{
    width: string | null;
    maxWidth: string | null;
    marginLeft: string | null;
    marginRight: string | null;
    alignSelf: string | null;
    height: string | null;
  }>,
): void {
  if (!chartId) return;
  const cur = { ...(dynamicChartRules.get(chartId) ?? {}) };
  for (const [k, v] of Object.entries(patch) as Array<[keyof typeof cur, string | null | undefined]>) {
    if (v === null) {
      delete cur[k];
    } else if (typeof v === "string") {
      cur[k] = v;
    }
  }
  if (Object.keys(cur).length === 0) {
    dynamicChartRules.delete(chartId);
  } else {
    dynamicChartRules.set(chartId, cur);
  }
  flushDynamicChartStyleSheet(doc);
}

const LABELS = {
  en: {
    copy: "Copy",
    copied: "Copied",
    copyTableHint: "Copy table as Markdown (Shift+Click: TSV · Option+Click: Rich HTML)",
    fit: "Fit",
    wide: "Wide",
    reset: "Reset",
    dragWidth: "Drag to resize width (double-click to reset)",
    dragHeight: "Drag to resize height (double-click to reset)",
    dragCol: "Drag to resize column (double-click to auto-fit)",
    dragReorderCol: "Drag header to reorder column",
  },
  zh: {
    copy: "复制",
    copied: "已复制",
    copyTableHint: "复制表格为 Markdown（Shift+点击：TSV · Option+点击：富文本）",
    fit: "适宽",
    wide: "加宽",
    reset: "重置",
    dragWidth: "拖拽调整宽度（双击重置）",
    dragHeight: "拖拽调整高度（双击重置）",
    dragCol: "拖拽调整列宽（双击自适应）",
    dragReorderCol: "拖拽表头调整列顺序",
  },
} as const;

function currentLang(): "en" | "zh" {
  return /^zh/i.test(getLocaleFn()) ? "zh" : "en";
}

function getStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function emitStatus(): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    window.dispatchEvent(new CustomEvent(CHART_WIDTH_STATUS_EVENT, { detail: getChartWidthStatus() }));
  } catch {
    // ignore
  }
}

function recordReceipt(entry: Omit<ChartWidthReceipt, "at">): void {
  receipts.unshift({ ...entry, at: new Date().toISOString() });
  if (receipts.length > 20) receipts.length = 20;
  emitStatus();
}

export function readChartWidthPreferences(storage?: StorageLike | null): ChartWidthPreferences {
  const store = getStorage(storage);
  if (store) {
    try {
      const raw = store.getItem(CHART_WIDTH_PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ChartWidthPreferences>;
        currentPrefs = {
          enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_CHART_WIDTH_PREFS.enabled,
          antiCrushWideTables:
            typeof parsed.antiCrushWideTables === "boolean"
              ? parsed.antiCrushWideTables
              : DEFAULT_CHART_WIDTH_PREFS.antiCrushWideTables,
          columnReorderEnabled:
            typeof parsed.columnReorderEnabled === "boolean"
              ? parsed.columnReorderEnabled
              : DEFAULT_CHART_WIDTH_PREFS.columnReorderEnabled,
          defaultWidthMode:
            parsed.defaultWidthMode === "wide" || parsed.defaultWidthMode === "auto"
              ? parsed.defaultWidthMode
              : DEFAULT_CHART_WIDTH_PREFS.defaultWidthMode,
          maxBreakoutWidthPx:
            typeof parsed.maxBreakoutWidthPx === "number" && Number.isFinite(parsed.maxBreakoutWidthPx)
              ? Math.round(clampNumber(parsed.maxBreakoutWidthPx, 640, 2400))
              : DEFAULT_CHART_WIDTH_PREFS.maxBreakoutWidthPx,
        };
      }
    } catch {
      // ignore storage errors
    }
  }
  return { ...currentPrefs };
}

export function loadSavedChartLayouts(storage?: StorageLike | null): Record<string, ChartLayoutRecord> {
  if (cachedLayouts && storage === undefined) return cachedLayouts;
  const store = getStorage(storage);
  let loaded: Record<string, ChartLayoutRecord> = {};
  if (store) {
    try {
      const raw = store.getItem(CHART_WIDTH_LAYOUTS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, ChartLayoutRecord>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          loaded = parsed;
        }
      }
    } catch {
      loaded = {};
    }
  }
  if (storage === undefined) cachedLayouts = loaded;
  return loaded;
}

function persistSavedChartLayouts(
  map: Record<string, ChartLayoutRecord>,
  storage?: StorageLike | null,
): void {
  const pruned = pruneChartLayoutMap(map);
  if (storage === undefined) cachedLayouts = pruned;
  const store = getStorage(storage);
  if (store) {
    try {
      store.setItem(CHART_WIDTH_LAYOUTS_STORAGE_KEY, JSON.stringify(pruned));
    } catch {
      // ignore quota errors
    }
  }
}

export function getSavedChartLayout(
  chartId: string,
  storage?: StorageLike | null,
): ChartLayoutRecord | null {
  const all = loadSavedChartLayouts(storage);
  return all[chartId] ?? null;
}

export function upsertSavedChartLayout(
  record: ChartLayoutRecord,
  storage?: StorageLike | null,
): void {
  const all = { ...loadSavedChartLayouts(storage) };
  all[record.id] = record;
  persistSavedChartLayouts(all, storage);
  emitStatus();
}

export function deleteSavedChartLayout(
  chartId: string,
  storage?: StorageLike | null,
): void {
  const all = { ...loadSavedChartLayouts(storage) };
  if (!(chartId in all)) return;
  delete all[chartId];
  persistSavedChartLayouts(all, storage);
  emitStatus();
}

export function clearSavedChartLayouts(
  doc?: Document | null,
  storage?: StorageLike | null,
): number {
  const all = loadSavedChartLayouts(storage);
  const count = Object.keys(all).length;
  cachedLayouts = {};
  const store = getStorage(storage);
  if (store) {
    try {
      if (typeof store.removeItem === "function") {
        store.removeItem(CHART_WIDTH_LAYOUTS_STORAGE_KEY);
      } else {
        store.setItem(CHART_WIDTH_LAYOUTS_STORAGE_KEY, "{}");
      }
    } catch {
      // ignore
    }
  }
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  if (targetDoc) {
    resetAllChartStylesInDom(targetDoc);
    scanAndEnhanceChartWidths(targetDoc);
  }
  recordReceipt({
    action: "clear-all",
    kind: "system",
    chartId: "all",
    detail: `cleared ${count} saved layout(s)`,
  });
  return count;
}

export function syncChartWidthPreferences(
  prefs: Partial<ChartWidthPreferences>,
  storage?: StorageLike | null,
): ChartWidthPreferences {
  currentPrefs = {
    ...currentPrefs,
    ...prefs,
  };
  if (typeof currentPrefs.maxBreakoutWidthPx === "number") {
    currentPrefs.maxBreakoutWidthPx = Math.round(
      clampNumber(currentPrefs.maxBreakoutWidthPx, 640, 2400),
    );
  }
  const store = getStorage(storage);
  if (store) {
    try {
      store.setItem(CHART_WIDTH_PREFS_STORAGE_KEY, JSON.stringify(currentPrefs));
    } catch {
      // ignore
    }
  }
  if (typeof document !== "undefined") {
    injectChartWidthStyles(document);
    if (!currentPrefs.enabled) {
      teardownAllChartHandlesInDom(document);
    } else {
      scanAndEnhanceChartWidths(document);
    }
  }
  emitStatus();
  return { ...currentPrefs };
}

export function getChartWidthStatus(): ChartWidthStatus {
  const layouts = loadSavedChartLayouts();
  return {
    preferences: { ...currentPrefs },
    tablesEnhanced: tablesEnhancedCount,
    mermaidsEnhanced: mermaidsEnhancedCount,
    savedLayoutsCount: Object.keys(layouts).length,
    lastAction: receipts[0] ?? null,
    receipts: [...receipts],
  };
}

export function injectChartWidthStyles(doc?: Document | null): void {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  if (!targetDoc || !targetDoc.head) return;

  try {
    syncPaseoThemeCssVariables(targetDoc);
  } catch {
    // ignore in minimal mock DOMs
  }

  const existing = targetDoc.getElementById(STYLE_ELEMENT_ID);
  if (!currentPrefs.enabled && !currentPrefs.antiCrushWideTables && !currentPrefs.columnReorderEnabled) {
    if (existing) existing.remove();
    return;
  }

  const css = `
/* Paseo Notion-Style Chart & Table Width Controls + Anti-Crush Guard (paseo-powerpack) */
.enrm-text table[${TABLE_ANTI_CRUSH_ATTR}="true"]:not([${TABLE_RESIZED_ATTR}="true"]) {
  width: max-content !important;
  min-width: 100% !important;
  max-width: none !important;
  table-layout: auto !important;
}
.enrm-text table[${TABLE_ANTI_CRUSH_ATTR}="true"]:not([${TABLE_RESIZED_ATTR}="true"]) th,
.enrm-text table[${TABLE_ANTI_CRUSH_ATTR}="true"]:not([${TABLE_RESIZED_ATTR}="true"]) td {
  min-width: 56px !important;
  max-width: 340px;
}
.enrm-text table[${TABLE_ANTI_CRUSH_ATTR}="true"]:not([${TABLE_RESIZED_ATTR}="true"]) th[${SHORT_TH_ATTR}="true"] {
  white-space: nowrap !important;
}
.enrm-text table[${TABLE_ANTI_CRUSH_ATTR}="true"]:not([${TABLE_RESIZED_ATTR}="true"]) td a[${SHORT_LINK_ATTR}="true"] {
  white-space: nowrap !important;
  word-break: keep-all !important;
  overflow-wrap: normal !important;
}
.enrm-text table[${TABLE_RESIZED_ATTR}="true"] {
  table-layout: fixed !important;
  max-width: none !important;
}
.enrm-text table[${TABLE_RESIZED_ATTR}="true"] th,
.enrm-text table[${TABLE_RESIZED_ATTR}="true"] td {
  min-width: 0 !important;
  max-width: none !important;
  overflow-wrap: break-word;
}
.enrm-text table[${TABLE_RESIZED_ATTR}="true"] th {
  overflow: visible !important;
}

[${CHART_KIND_ATTR}="table"] {
  --paseo-table-toolbar-offset: ${TABLE_TOOLBAR_OFFSET_PX}px;
  position: relative !important;
  overflow-x: auto !important;
  overflow-y: hidden !important;
  padding-top: var(--paseo-table-toolbar-offset, ${TABLE_TOOLBAR_OFFSET_PX}px) !important;
  scrollbar-width: thin;
}
[${CHART_KIND_ATTR}="table"] > table {
  border-radius: 6px;
  transition: outline-color 120ms ease;
}
[${CHART_KIND_ATTR}="table"] > table > thead > tr:first-child > th:first-child,
[${CHART_KIND_ATTR}="table"] > table > thead > tr:first-child > td:first-child,
[${CHART_KIND_ATTR}="table"] > table:not(:has(> thead)) > tbody > tr:first-child > th:first-child,
[${CHART_KIND_ATTR}="table"] > table:not(:has(> thead)) > tbody > tr:first-child > td:first-child {
  border-top-left-radius: 5px;
}
[${CHART_KIND_ATTR}="table"] > table > thead > tr:first-child > th:last-child,
[${CHART_KIND_ATTR}="table"] > table > thead > tr:first-child > td:last-child,
[${CHART_KIND_ATTR}="table"] > table:not(:has(> thead)) > tbody > tr:first-child > th:last-child,
[${CHART_KIND_ATTR}="table"] > table:not(:has(> thead)) > tbody > tr:first-child > td:last-child {
  border-top-right-radius: 5px;
}
[${CHART_KIND_ATTR}="table"] > table > tbody > tr:last-child > td:first-child,
[${CHART_KIND_ATTR}="table"] > table > tbody > tr:last-child > th:first-child {
  border-bottom-left-radius: 5px;
}
[${CHART_KIND_ATTR}="table"] > table > tbody > tr:last-child > td:last-child,
[${CHART_KIND_ATTR}="table"] > table > tbody > tr:last-child > th:last-child {
  border-bottom-right-radius: 5px;
}
[${CHART_KIND_ATTR}="table"]:hover > table,
[${CHART_KIND_ATTR}="table"][data-paseo-chart-dragging="true"] > table {
  outline: 1px solid var(--paseo-finder-border-accent, var(--paseo-finder-border, rgba(128,128,128,0.22)));
  outline-offset: -1px;
}

[${CHART_KIND_ATTR}="mermaid"] {
  transition: box-shadow 120ms ease;
}
[${CHART_KIND_ATTR}="mermaid"][data-paseo-chart-dragging="true"] {
  box-shadow: 0 0 0 1.5px var(--paseo-finder-accent, #20744A) !important;
}

.paseo-chart-sticky-overlay {
  position: sticky;
  left: 0;
  top: 0;
  width: 100%;
  height: 0;
  overflow: visible;
  z-index: 12;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

.paseo-chart-toolbar {
  position: absolute;
  top: 6px;
  right: 6px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px 4px;
  height: 26px;
  box-sizing: border-box;
  border-radius: 7px;
  background-color: var(--paseo-finder-surface-0, #ffffff);
  border: 1px solid var(--paseo-finder-border, rgba(128, 128, 128, 0.25));
  box-shadow: var(--paseo-finder-shadow-sm, 0 1px 4px rgba(0, 0, 0, 0.1));
  color: var(--paseo-finder-fg, inherit);
  font-size: 11px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
  z-index: 15;
  user-select: none;
  -webkit-user-select: none;
}
[${CHART_KIND_ATTR}="table"] .paseo-chart-toolbar {
  top: auto;
  bottom: 5px;
  right: 2px;
}
[${CHART_KIND_ATTR}="mermaid"] > .paseo-chart-toolbar {
  right: auto;
  left: 8px;
  top: 8px;
}
[${CHART_KIND_ATTR}]:hover .paseo-chart-toolbar,
[${CHART_KIND_ATTR}]:focus-within .paseo-chart-toolbar,
[${CHART_KIND_ATTR}][data-paseo-chart-dragging="true"] .paseo-chart-toolbar {
  opacity: 1;
  pointer-events: auto;
}

.paseo-chart-toolbar-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--paseo-finder-fg-muted, currentColor);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
  font-family: inherit;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.paseo-chart-toolbar-btn[data-copied="true"] {
  color: var(--paseo-finder-accent, #20744A);
  font-weight: 600;
}
.paseo-chart-toolbar-divider {
  width: 1px;
  height: 12px;
  margin: 0 2px;
  background-color: var(--paseo-finder-border, rgba(128, 128, 128, 0.25));
}
.paseo-chart-toolbar-btn:hover {
  background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.14));
  color: var(--paseo-finder-fg, currentColor);
}
.paseo-chart-toolbar-btn[data-active="true"] {
  background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.18));
  color: var(--paseo-finder-fg, currentColor);
  font-weight: 600;
}
.paseo-chart-size-badge {
  padding: 0 5px;
  font-size: 10.5px;
  color: var(--paseo-finder-fg-muted, currentColor);
  white-space: nowrap;
}

.paseo-chart-edge-handle {
  position: absolute;
  top: calc(var(--paseo-chart-block-h, 160px) * 0.5);
  transform: translateY(-50%);
  width: 14px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: ew-resize;
  touch-action: none;
  pointer-events: auto;
  opacity: 0;
  transition: opacity 120ms ease;
  z-index: 14;
  user-select: none;
  -webkit-user-select: none;
}
[${CHART_KIND_ATTR}="mermaid"] > .paseo-chart-edge-handle {
  top: 50%;
}
.paseo-chart-edge-handle[data-paseo-chart-handle="left"] {
  left: 2px;
}
.paseo-chart-edge-handle[data-paseo-chart-handle="right"] {
  right: 2px;
}
.paseo-chart-edge-handle::after {
  content: "";
  width: 4px;
  height: 32px;
  border-radius: 999px;
  background-color: var(--paseo-finder-surface-4, rgba(128, 128, 128, 0.5));
  border: 1px solid var(--paseo-finder-surface-0, rgba(255, 255, 255, 0.25));
  box-shadow: var(--paseo-finder-shadow-sm, 0 1px 4px rgba(0, 0, 0, 0.2));
  transition: background-color 120ms ease, transform 120ms ease;
}
[${CHART_KIND_ATTR}]:hover .paseo-chart-edge-handle,
[${CHART_KIND_ATTR}][data-paseo-chart-dragging="true"] .paseo-chart-edge-handle {
  opacity: 1;
}
.paseo-chart-edge-handle:hover::after,
.paseo-chart-edge-handle[data-dragging="true"]::after {
  background-color: var(--paseo-finder-accent, #20744A);
  transform: scaleY(1.12);
}

.paseo-chart-bottom-handle {
  position: absolute;
  left: 50%;
  bottom: 2px;
  transform: translateX(-50%);
  width: 48px;
  height: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: ns-resize;
  touch-action: none;
  pointer-events: auto;
  opacity: 0;
  transition: opacity 120ms ease;
  z-index: 14;
  user-select: none;
  -webkit-user-select: none;
}
.paseo-chart-bottom-handle::after {
  content: "";
  width: 34px;
  height: 4px;
  border-radius: 999px;
  background-color: var(--paseo-finder-surface-4, rgba(128, 128, 128, 0.5));
  border: 1px solid var(--paseo-finder-surface-0, rgba(255, 255, 255, 0.25));
  box-shadow: var(--paseo-finder-shadow-sm, 0 1px 4px rgba(0, 0, 0, 0.2));
  transition: background-color 120ms ease, transform 120ms ease;
}
[${CHART_KIND_ATTR}="mermaid"]:hover .paseo-chart-bottom-handle,
[${CHART_KIND_ATTR}="mermaid"][data-paseo-chart-dragging="true"] .paseo-chart-bottom-handle {
  opacity: 1;
}
.paseo-chart-bottom-handle:hover::after,
.paseo-chart-bottom-handle[data-dragging="true"]::after {
  background-color: var(--paseo-finder-accent, #20744A);
  transform: scaleX(1.12);
}

.paseo-chart-col-handle {
  position: absolute;
  top: 0;
  right: -4px;
  width: 8px;
  height: 100%;
  cursor: col-resize;
  touch-action: none;
  z-index: 10;
  user-select: none;
  -webkit-user-select: none;
}
.paseo-chart-col-handle[data-last-col="true"] {
  right: 0;
  width: 6px;
}
.paseo-chart-col-handle::after {
  content: "";
  position: absolute;
  top: 2px;
  bottom: 2px;
  left: 3px;
  width: 2px;
  border-radius: 2px;
  background-color: transparent;
  transition: background-color 100ms ease;
}
.paseo-chart-col-handle:hover::after,
.paseo-chart-col-handle[data-dragging="true"]::after {
  background-color: var(--paseo-finder-accent, #20744A);
  height: var(--paseo-chart-table-h, 100%);
  bottom: auto;
  top: 0;
}

/* Table Column Header Drag-and-Drop Reorder (paseo-powerpack) */
[${TH_REORDERABLE_ATTR}="true"] {
  cursor: grab;
  -webkit-user-drag: none;
  touch-action: pan-y;
  transition: background-color 110ms ease, opacity 110ms ease;
}
[${TH_REORDERABLE_ATTR}="true"] a,
[${TH_REORDERABLE_ATTR}="true"] button,
[${TH_REORDERABLE_ATTR}="true"] input,
[${TH_REORDERABLE_ATTR}="true"] code[${NOTION_PILL_V2_ATTR}],
[${TH_REORDERABLE_ATTR}="true"] code[${CADENCE_PILL_V2_ATTR}],
[${TH_REORDERABLE_ATTR}="true"] code[${GITHUB_REPO_PILL_V2_ATTR}],
[${TH_REORDERABLE_ATTR}="true"] code[${LEGACY_NOTION_PILL_ATTR}],
[${TH_REORDERABLE_ATTR}="true"] code[${LEGACY_CADENCE_PILL_ATTR}],
[${TH_REORDERABLE_ATTR}="true"] code[${LEGACY_GITHUB_REPO_PILL_ATTR}] {
  cursor: pointer;
}
.paseo-table-col-grip {
  position: absolute;
  top: 2px;
  left: 50%;
  transform: translateX(-50%);
  width: 26px;
  height: 10px;
  border-radius: 4px;
  cursor: grab;
  touch-action: none;
  opacity: 0;
  pointer-events: auto;
  z-index: 9;
  user-select: none;
  -webkit-user-select: none;
  -webkit-user-drag: none;
  transition: opacity 110ms ease, background-color 110ms ease;
  color: var(--paseo-finder-fg-muted, currentColor);
  background-image: radial-gradient(circle, currentColor 1px, transparent 1.15px);
  background-size: 4px 4px;
  background-position: 5px 1px;
}
[${CHART_KIND_ATTR}="table"] > table:hover .paseo-table-col-grip {
  opacity: 0.34;
}
[${TH_REORDERABLE_ATTR}="true"]:hover .paseo-table-col-grip,
[${TH_REORDERABLE_ATTR}="true"]:focus-within .paseo-table-col-grip {
  opacity: 0.82;
}
.paseo-table-col-grip:hover {
  opacity: 1 !important;
  background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.14));
}
body[${BODY_COL_DRAGGING_ATTR}="true"],
body[${BODY_COL_DRAGGING_ATTR}="true"] * {
  cursor: grabbing !important;
  user-select: none !important;
  -webkit-user-select: none !important;
}
[${WRAPPER_REORDERING_ATTR}="true"] .paseo-chart-toolbar {
  opacity: 0 !important;
  pointer-events: none !important;
}
[${CELL_DRAG_SRC_ATTR}="true"] {
  opacity: 0.42 !important;
  background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.12)) !important;
}
.paseo-table-col-drop-indicator {
  position: absolute;
  top: 0;
  width: 2.5px;
  height: var(--paseo-chart-table-h, 100%);
  border-radius: 2px;
  background-color: var(--paseo-finder-accent, #20744A);
  box-shadow: 0 0 0 1px var(--paseo-finder-surface-0, rgba(255, 255, 255, 0.6));
  pointer-events: none;
  z-index: 20;
}
[${CHART_KIND_ATTR}="table"] > .paseo-table-col-drop-indicator {
  top: var(--paseo-table-toolbar-offset, ${TABLE_TOOLBAR_OFFSET_PX}px);
}
.paseo-table-col-drop-indicator::before {
  content: "";
  position: absolute;
  top: -3px;
  left: -3px;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background-color: var(--paseo-finder-accent, #20744A);
  border: 1.5px solid var(--paseo-finder-surface-0, #ffffff);
}
.paseo-table-col-drag-ghost {
  position: fixed;
  pointer-events: none;
  z-index: 99999;
  padding: 5px 10px;
  border-radius: 6px;
  background-color: var(--paseo-finder-surface-0, #ffffff);
  color: var(--paseo-finder-fg, #1a1a1e);
  border: 1.5px solid var(--paseo-finder-accent, #20744A);
  box-shadow: var(--paseo-finder-shadow-md, 0 6px 18px rgba(0, 0, 0, 0.18));
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  opacity: 0.96;
}

@media (hover: none) {
  .paseo-chart-edge-handle,
  .paseo-chart-bottom-handle {
    opacity: 0.72;
  }
  [${CHART_KIND_ATTR}][data-paseo-chart-mode="wide"] .paseo-chart-toolbar,
  [${CHART_KIND_ATTR}][data-paseo-chart-mode="custom"] .paseo-chart-toolbar {
    opacity: 0.92;
  }
}
`;

  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const style = targetDoc.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = css;
  targetDoc.head.appendChild(style);
}

function isExcludedContainer(el: Element): boolean {
  return Boolean(
    el.closest(
      '[data-testid="mermaid-settings-result"], [data-testid="finder-settings-root"], [data-testid^="settings-"]',
    ),
  );
}

function findReadingColumnElement(wrapper: HTMLElement): HTMLElement {
  return (
    (wrapper.closest(".enrm-text") as HTMLElement | null) ??
    (wrapper.closest('[data-testid="markdown-preview-frame"]') as HTMLElement | null) ??
    wrapper.parentElement ??
    wrapper
  );
}

function findEnclosingPaneBounds(
  wrapper: HTMLElement,
  columnEl: HTMLElement,
): { paneLeftPx: number; paneRightPx: number; paneWidthPx: number } {
  const doc = wrapper.ownerDocument;
  const win = doc?.defaultView;
  const colRect = columnEl.getBoundingClientRect();
  const winW = win?.innerWidth ?? 1280;

  let cur: HTMLElement | null = columnEl.parentElement;
  for (let depth = 0; depth < 14 && cur; depth++, cur = cur.parentElement) {
    if (cur === doc.body || cur === doc.documentElement) break;
    let cs: CSSStyleDeclaration | null = null;
    try {
      cs = win?.getComputedStyle?.(cur) ?? null;
    } catch {
      cs = null;
    }
    const r = cur.getBoundingClientRect();
    const overflowY = cs?.overflowY ?? "";
    const isScrollPane =
      overflowY === "auto" ||
      overflowY === "scroll" ||
      cur.getAttribute("data-testid") === "markdown-preview-frame";
    if (isScrollPane && r.width >= colRect.width - 2) {
      return {
        paneLeftPx: r.left,
        paneRightPx: r.right,
        paneWidthPx: Math.max(colRect.width, r.width),
      };
    }
    if (r.width >= colRect.width + 64 && r.width <= winW) {
      return {
        paneLeftPx: r.left,
        paneRightPx: r.right,
        paneWidthPx: r.width,
      };
    }
  }
  return {
    paneLeftPx: 0,
    paneRightPx: winW,
    paneWidthPx: Math.max(colRect.width, winW),
  };
}

function measureContextMetrics(wrapper: HTMLElement): {
  columnEl: HTMLElement;
  columnWidthPx: number;
  colLeftPx: number;
  colRightPx: number;
  paneLeftPx: number;
  paneRightPx: number;
  paneWidthPx: number;
} {
  const columnEl = findReadingColumnElement(wrapper);
  const colRect = columnEl.getBoundingClientRect();
  const columnWidthPx = Math.max(240, Math.round(colRect.width || wrapper.getBoundingClientRect().width || 600));
  const pane = findEnclosingPaneBounds(wrapper, columnEl);
  return {
    columnEl,
    columnWidthPx,
    colLeftPx: colRect.left,
    colRightPx: colRect.right || colRect.left + columnWidthPx,
    ...pane,
  };
}

function deriveTableFingerprint(table: HTMLTableElement): { id: string; colCount: number } {
  const headerCells = Array.from(table.querySelectorAll("thead tr th, thead tr td"));
  const firstRowCells =
    headerCells.length > 0
      ? headerCells
      : Array.from(table.querySelectorAll("tr:first-child th, tr:first-child td"));
  const colCount = Math.max(1, firstRowCells.length);
  const bodyFirstRow = Array.from(
    table.querySelectorAll("tbody tr:first-child td, tbody tr:first-child th"),
  );
  const signature = [
    ...firstRowCells.map((c) => c.textContent ?? ""),
    ...bodyFirstRow.slice(0, 4).map((c) => c.textContent ?? ""),
  ].join("|");
  return {
    id: computeChartFingerprint("table", signature, colCount),
    colCount,
  };
}

function extractNonUiText(el: Element): string {
  let out = "";
  const nodes = (el as { childNodes?: ArrayLike<Node> }).childNodes;
  if (!nodes) return el.textContent ?? "";
  for (const node of Array.from(nodes)) {
    if (node.nodeType === 3) {
      out += node.nodeValue ?? "";
    } else if (node.nodeType === 1) {
      const child = node as Element;
      if (
        child.hasAttribute(UI_ATTR) ||
        child.getAttribute("data-testid") === "mermaid-viewport-toolbar"
      ) {
        continue;
      }
      out += extractNonUiText(child);
    }
  }
  return out;
}

function deriveMermaidFingerprint(viewport: HTMLElement): string {
  const parent = viewport.parentElement;
  const sourceSibling = parent
    ? (Array.from(parent.children).find(
        (child) =>
          child !== viewport &&
          !child.hasAttribute(UI_ATTR) &&
          (child.textContent ?? "").trim().length > 0,
      ) as HTMLElement | undefined)
    : undefined;
  const iframeSrcDoc = viewport.querySelector?.("iframe")?.getAttribute?.("srcdoc") ?? "";
  const aria = viewport.querySelector?.('[role="img"]')?.getAttribute?.("aria-label") ?? "";
  const nonUi = extractNonUiText(viewport).trim();
  const raw =
    sourceSibling?.textContent?.trim() ||
    (iframeSrcDoc ? iframeSrcDoc.slice(0, 600) : "") ||
    nonUi ||
    aria;
  return computeChartFingerprint("mermaid", raw || `mermaid-el-${viewport.offsetTop}`);
}

function markUiElement<T extends HTMLElement>(el: T): T {
  el.setAttribute(UI_ATTR, "true");
  el.setAttribute(COPY_IGNORE_ATTR, "true");
  el.setAttribute("data-paseo-finder-injected", "true");
  return el;
}

function applyColumnWidthsToTable(table: HTMLTableElement, colWidthsPx: number[]): void {
  if (colWidthsPx.length === 0) return;
  const doc = table.ownerDocument;
  let colgroup = table.querySelector<HTMLTableColElement>(":scope > colgroup");
  if (!colgroup) {
    colgroup = doc.createElement("colgroup");
    markUiElement(colgroup);
    table.insertBefore(colgroup, table.firstChild);
  }
  const existingCols = Array.from(colgroup.querySelectorAll("col"));
  while (existingCols.length < colWidthsPx.length) {
    const c = doc.createElement("col");
    colgroup.appendChild(c);
    existingCols.push(c);
  }
  while (existingCols.length > colWidthsPx.length) {
    existingCols.pop()?.remove();
  }
  let total = 0;
  for (let i = 0; i < colWidthsPx.length; i++) {
    const w = Math.max(MIN_TABLE_COL_WIDTH_PX, Math.round(colWidthsPx[i]!));
    total += w;
    existingCols[i]!.style.width = `${w}px`;
  }
  table.setAttribute(TABLE_RESIZED_ATTR, "true");
  table.style.setProperty("width", `${total}px`, "important");
  table.style.setProperty("min-width", `${total}px`, "important");
  table.style.setProperty("max-width", "none", "important");
  table.style.setProperty("table-layout", "fixed", "important");

  const headerCells = getTableHeaderCells(table);
  for (let i = 0; i < headerCells.length && i < colWidthsPx.length; i++) {
    headerCells[i]!.style.width = `${Math.round(colWidthsPx[i]!)}px`;
  }
}

function clearCustomColumnWidthsFromTable(table: HTMLTableElement): void {
  table.removeAttribute(TABLE_RESIZED_ATTR);
  table.style.removeProperty("width");
  table.style.removeProperty("min-width");
  table.style.removeProperty("max-width");
  table.style.removeProperty("table-layout");
  table.querySelector(":scope > colgroup")?.remove();
  for (const cell of getTableHeaderCells(table)) {
    cell.style.removeProperty("width");
  }
}

function getTableHeaderCells(table: HTMLTableElement): HTMLElement[] {
  const theadRow = table.querySelector("thead tr");
  if (theadRow) {
    return Array.from(theadRow.querySelectorAll<HTMLElement>(":scope > th, :scope > td"));
  }
  const firstRow = table.querySelector("tr");
  if (!firstRow) return [];
  return Array.from(firstRow.querySelectorAll<HTMLElement>(":scope > th, :scope > td"));
}

function measureCurrentColumnWidths(table: HTMLTableElement): number[] {
  const cells = getTableHeaderCells(table);
  return cells.map((cell) =>
    Math.max(MIN_TABLE_COL_WIDTH_PX, Math.round(cell.getBoundingClientRect().width || 80)),
  );
}

function applyWrapperBreakoutStyles(
  wrapper: HTMLElement,
  desiredWidthPx: number | null,
  innerTable?: HTMLTableElement | null,
): void {
  const chartId = wrapper.getAttribute(CHART_ID_ATTR);
  if (desiredWidthPx === null) {
    wrapper.style.removeProperty("width");
    wrapper.style.removeProperty("max-width");
    wrapper.style.removeProperty("margin-left");
    wrapper.style.removeProperty("margin-right");
    wrapper.style.removeProperty("align-self");
    updateDynamicChartRule(wrapper.ownerDocument, chartId, {
      width: null,
      maxWidth: null,
      marginLeft: null,
      marginRight: null,
      alignSelf: null,
    });
    if (innerTable && !innerTable.hasAttribute(TABLE_RESIZED_ATTR)) {
      innerTable.style.removeProperty("width");
      innerTable.style.removeProperty("min-width");
    }
    return;
  }

  const metrics = measureContextMetrics(wrapper);
  const geo = computeBreakoutGeometry({
    desiredWidthPx,
    columnWidthPx: metrics.columnWidthPx,
    paneLeftPx: metrics.paneLeftPx,
    paneRightPx: metrics.paneRightPx,
    colLeftPx: metrics.colLeftPx,
    colRightPx: metrics.colRightPx,
    maxBreakoutWidthPx: currentPrefs.maxBreakoutWidthPx,
  });

  if (geo.centered) {
    wrapper.style.setProperty("width", `${geo.frameWidthPx}px`, "important");
    wrapper.style.setProperty("max-width", "100%", "important");
    wrapper.style.setProperty("margin-left", "auto", "important");
    wrapper.style.setProperty("margin-right", "auto", "important");
    wrapper.style.setProperty("align-self", "center", "important");
    updateDynamicChartRule(wrapper.ownerDocument, chartId, {
      width: `${geo.frameWidthPx}px`,
      maxWidth: "100%",
      marginLeft: "auto",
      marginRight: "auto",
      alignSelf: "center",
    });
  } else {
    wrapper.style.setProperty("width", `${geo.frameWidthPx}px`, "important");
    wrapper.style.setProperty("max-width", "none", "important");
    wrapper.style.setProperty("margin-left", `${geo.marginLeftPx}px`, "important");
    wrapper.style.setProperty("margin-right", `${geo.marginRightPx}px`, "important");
    wrapper.style.removeProperty("align-self");
    updateDynamicChartRule(wrapper.ownerDocument, chartId, {
      width: `${geo.frameWidthPx}px`,
      maxWidth: "none",
      marginLeft: `${geo.marginLeftPx}px`,
      marginRight: `${geo.marginRightPx}px`,
      alignSelf: null,
    });
  }

  if (innerTable && !innerTable.hasAttribute(TABLE_RESIZED_ATTR)) {
    innerTable.style.setProperty("width", `${geo.innerWidthPx}px`, "important");
    innerTable.style.setProperty("min-width", `${geo.innerWidthPx}px`, "important");
  }
}

function updateBlockHeightVar(wrapper: HTMLElement): void {
  const tableEl = wrapper.querySelector<HTMLElement>(":scope > table");
  const target = tableEl ?? wrapper;
  const h = Math.round(target.getBoundingClientRect().height || target.offsetHeight || 160);
  if (h > 0) {
    wrapper.style.setProperty("--paseo-chart-block-h", `${h}px`);
    if (tableEl) {
      wrapper.style.setProperty("--paseo-chart-table-h", `${h}px`);
      tableEl.style.setProperty("--paseo-chart-table-h", `${h}px`);
    }
  }
}

function updateToolbarState(
  wrapper: HTMLElement,
  mode: ChartWidthMode,
  widthLabelPx?: number | null,
  heightLabelPx?: number | null,
  hasCustomColOrder = false,
): void {
  wrapper.setAttribute(CHART_MODE_ATTR, mode);
  const toolbar = wrapper.querySelector<HTMLElement>(`:scope .paseo-chart-toolbar[${UI_ATTR}="true"]`);
  if (!toolbar) return;
  const fitBtn = toolbar.querySelector<HTMLButtonElement>('[data-chart-action="fit"]');
  const wideBtn = toolbar.querySelector<HTMLButtonElement>('[data-chart-action="wide"]');
  const resetBtn = toolbar.querySelector<HTMLButtonElement>('[data-chart-action="reset"]');
  const badge = toolbar.querySelector<HTMLElement>(".paseo-chart-size-badge");

  if (fitBtn) fitBtn.setAttribute("data-active", mode === "fit" ? "true" : "false");
  if (wideBtn) wideBtn.setAttribute("data-active", mode === "wide" ? "true" : "false");
  if (resetBtn) {
    resetBtn.style.display =
      mode === "auto" && !heightLabelPx && !hasCustomColOrder ? "none" : "inline-flex";
  }
  if (badge) {
    if (widthLabelPx && heightLabelPx) {
      badge.textContent = `${Math.round(widthLabelPx)}×${Math.round(heightLabelPx)}`;
      badge.style.display = "inline";
    } else if (widthLabelPx && mode !== "auto") {
      badge.textContent = `${Math.round(widthLabelPx)}px`;
      badge.style.display = "inline";
    } else if (heightLabelPx) {
      badge.textContent = `H ${Math.round(heightLabelPx)}px`;
      badge.style.display = "inline";
    } else {
      badge.textContent = "";
      badge.style.display = "none";
    }
  }
}

function parseAppliedColOrder(table: HTMLTableElement, colCount: number): number[] {
  const raw = table.getAttribute(TABLE_COL_ORDER_ATTR);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && validateColumnOrder(parsed as number[], colCount)) {
        return parsed as number[];
      }
    } catch {
      // ignore
    }
  }
  return Array.from({ length: colCount }, (_, i) => i);
}

function syncColumnHandleIndices(table: HTMLTableElement): void {
  const headerCells = getTableHeaderCells(table);
  headerCells.forEach((cell, idx) => {
    const colHandle = cell.querySelector<HTMLElement>(`.paseo-chart-col-handle[${UI_ATTR}="true"]`);
    if (colHandle) {
      colHandle.setAttribute("data-col-index", String(idx));
      if (idx === headerCells.length - 1) {
        colHandle.setAttribute("data-last-col", "true");
      } else {
        colHandle.removeAttribute("data-last-col");
      }
    }
    const grip = cell.querySelector<HTMLElement>(`.paseo-table-col-grip[${UI_ATTR}="true"]`);
    if (grip) {
      grip.setAttribute("data-col-index", String(idx));
    }
  });
}

/**
 * Permutes all `<col>`, `<th>`, and `<td>` cells of an HTML table in place
 * according to `columnOrder` (`columnOrder[newPos] = oldPos`), keeping event
 * listeners, child DOM nodes, and resize handles intact.
 */
export function reorderDomTableColumns(
  table: HTMLTableElement,
  columnOrder: readonly number[],
  options?: { includeColgroup?: boolean },
): boolean {
  const headerCells = getTableHeaderCells(table);
  const colCount = headerCells.length;
  if (colCount < 2 || !validateColumnOrder(columnOrder, colCount)) {
    return false;
  }
  if (isIdentityColumnOrder(columnOrder)) {
    return false;
  }

  if (options?.includeColgroup !== false) {
    const colgroup = table.querySelector(":scope > colgroup");
    if (colgroup) {
      const cols = Array.from(colgroup.querySelectorAll<HTMLElement>(":scope > col"));
      if (cols.length >= colCount) {
        const reorderedCols = columnOrder.map((oldIdx) => cols[oldIdx]!);
        const trailingCols = cols.slice(colCount);
        for (const c of [...reorderedCols, ...trailingCols]) {
          colgroup.appendChild(c);
        }
      }
    }
  }

  const rows = Array.from(table.querySelectorAll("tr"));
  for (const row of rows) {
    const cells = Array.from(row.querySelectorAll<HTMLElement>(":scope > th, :scope > td"));
    if (cells.length < colCount) continue;
    const hasColSpan = cells.some((c) => Number((c as HTMLTableCellElement).colSpan || 1) > 1);
    if (hasColSpan) continue;
    const reorderedCells = columnOrder.map((oldIdx) => cells[oldIdx]!);
    const trailingCells = cells.slice(colCount);
    for (const c of [...reorderedCells, ...trailingCells]) {
      row.appendChild(c);
    }
  }

  syncColumnHandleIndices(table);
  return true;
}

function readTableHeaderTexts(table: HTMLTableElement): string[] {
  return getTableHeaderCells(table).map((cell) => extractNonUiText(cell).trim());
}

function readOriginalTableHeaders(table: HTMLTableElement): string[] | null {
  const raw = table.getAttribute(TABLE_ORIG_HEADERS_ATTR);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every((v) => typeof v === "string")
      ? (parsed as string[])
      : null;
  } catch {
    return null;
  }
}

function captureOriginalTableHeadersIfUnset(table: HTMLTableElement): void {
  if (table.hasAttribute(TABLE_COL_ORDER_ATTR)) return;
  const existing = readOriginalTableHeaders(table);
  const current = readTableHeaderTexts(table);
  if (!existing || existing.length !== current.length) {
    table.setAttribute(TABLE_ORIG_HEADERS_ATTR, JSON.stringify(current));
  }
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function restoreOriginalDomColumnOrder(table: HTMLTableElement): boolean {
  const headerCells = getTableHeaderCells(table);
  const colCount = headerCells.length;
  const raw = table.getAttribute(TABLE_COL_ORDER_ATTR);
  if (!raw || colCount < 2) {
    table.removeAttribute(TABLE_COL_ORDER_ATTR);
    return false;
  }
  const applied = parseAppliedColOrder(table, colCount);
  table.removeAttribute(TABLE_COL_ORDER_ATTR);
  if (isIdentityColumnOrder(applied)) return false;

  const origHeaders = readOriginalTableHeaders(table);
  const currentHeaders = readTableHeaderTexts(table);
  if (
    origHeaders &&
    origHeaders.length === colCount &&
    stringArraysEqual(currentHeaders, origHeaders)
  ) {
    const expected = applyColumnOrder(origHeaders, applied);
    if (!stringArraysEqual(expected, origHeaders)) {
      return false;
    }
  }
  return reorderDomTableColumns(table, invertColumnOrder(applied));
}

function applySavedLayoutToTable(
  wrapper: HTMLElement,
  table: HTMLTableElement,
  chartId: string,
): void {
  const saved = getSavedChartLayout(chartId);
  const headerCells = getTableHeaderCells(table);
  const colCount = headerCells.length;

  const hasValidSavedColOrder = Boolean(
    currentPrefs.columnReorderEnabled &&
      saved?.colOrder &&
      colCount >= 2 &&
      validateColumnOrder(saved.colOrder, colCount) &&
      !isIdentityColumnOrder(saved.colOrder),
  );
  if (hasValidSavedColOrder && saved?.colOrder) {
    const hasAppliedAttr = table.hasAttribute(TABLE_COL_ORDER_ATTR);
    let revertedInPlaceByHost = false;
    if (hasAppliedAttr) {
      const origHeaders = readOriginalTableHeaders(table);
      if (origHeaders && origHeaders.length === colCount) {
        const curHeaders = readTableHeaderTexts(table);
        const expectedHeaders = applyColumnOrder(origHeaders, saved.colOrder);
        if (
          stringArraysEqual(curHeaders, origHeaders) &&
          !stringArraysEqual(curHeaders, expectedHeaders)
        ) {
          revertedInPlaceByHost = true;
        }
      }
    }
    if (!hasAppliedAttr || revertedInPlaceByHost) {
      const hasMatchingSavedWidths = Boolean(saved.colWidthsPx && saved.colWidthsPx.length === colCount);
      reorderDomTableColumns(table, saved.colOrder, {
        includeColgroup: !revertedInPlaceByHost || !hasMatchingSavedWidths,
      });
      table.setAttribute(TABLE_COL_ORDER_ATTR, JSON.stringify(saved.colOrder));
    }
  }

  const hasCustomColOrder = Boolean(
    saved?.colOrder &&
      colCount >= 2 &&
      validateColumnOrder(saved.colOrder, colCount) &&
      !isIdentityColumnOrder(saved.colOrder),
  );

  if (!saved) {
    if (currentPrefs.defaultWidthMode === "wide") {
      const metrics = measureContextMetrics(wrapper);
      const naturalW = Math.max(metrics.columnWidthPx, Math.round(table.scrollWidth || 0));
      const targetW = computeWideTargetWidth({
        columnWidthPx: metrics.columnWidthPx,
        paneWidthPx: metrics.paneWidthPx,
        naturalContentWidthPx: naturalW,
        maxBreakoutWidthPx: currentPrefs.maxBreakoutWidthPx,
      });
      applyWrapperBreakoutStyles(wrapper, targetW, table);
      updateToolbarState(wrapper, "wide", targetW, null, false);
    } else {
      clearCustomColumnWidthsFromTable(table);
      applyWrapperBreakoutStyles(wrapper, null, table);
      updateToolbarState(wrapper, "auto", null, null, false);
    }
    return;
  }

  if (saved.colWidthsPx && saved.colWidthsPx.length > 0) {
    if (saved.colWidthsPx.length === colCount) {
      applyColumnWidthsToTable(table, saved.colWidthsPx);
    }
  } else {
    clearCustomColumnWidthsFromTable(table);
  }

  if (saved.widthMode === "wide") {
    const metrics = measureContextMetrics(wrapper);
    const colSum = saved.colWidthsPx?.reduce((a, b) => a + b, 0) ?? 0;
    const targetW = computeWideTargetWidth({
      columnWidthPx: metrics.columnWidthPx,
      paneWidthPx: metrics.paneWidthPx,
      naturalContentWidthPx: Math.max(colSum, Math.round(table.scrollWidth || 0)),
      maxBreakoutWidthPx: currentPrefs.maxBreakoutWidthPx,
    });
    applyWrapperBreakoutStyles(wrapper, targetW, table);
    updateToolbarState(wrapper, "wide", targetW, null, hasCustomColOrder);
  } else if (saved.widthMode === "fit") {
    const metrics = measureContextMetrics(wrapper);
    applyWrapperBreakoutStyles(wrapper, metrics.columnWidthPx, table);
    updateToolbarState(wrapper, "fit", metrics.columnWidthPx, null, hasCustomColOrder);
  } else if (typeof saved.blockWidthPx === "number") {
    applyWrapperBreakoutStyles(wrapper, saved.blockWidthPx, table);
    updateToolbarState(wrapper, saved.widthMode, saved.blockWidthPx, null, hasCustomColOrder);
  } else {
    applyWrapperBreakoutStyles(wrapper, null, table);
    updateToolbarState(wrapper, saved.widthMode, null, null, hasCustomColOrder);
  }
}

function applySavedLayoutToMermaid(viewport: HTMLElement, chartId: string): void {
  const saved = getSavedChartLayout(chartId);
  if (!saved) {
    if (currentPrefs.defaultWidthMode === "wide") {
      const metrics = measureContextMetrics(viewport);
      const targetW = computeWideTargetWidth({
        columnWidthPx: metrics.columnWidthPx,
        paneWidthPx: metrics.paneWidthPx,
        maxBreakoutWidthPx: currentPrefs.maxBreakoutWidthPx,
      });
      applyWrapperBreakoutStyles(viewport, targetW);
      updateToolbarState(viewport, "wide", targetW, null);
    } else {
      applyWrapperBreakoutStyles(viewport, null);
      viewport.style.removeProperty("height");
      updateDynamicChartRule(viewport.ownerDocument, chartId, { height: null });
      updateToolbarState(viewport, "auto", null, null);
    }
    return;
  }

  if (typeof saved.heightPx === "number" && Number.isFinite(saved.heightPx)) {
    const h = Math.round(clampNumber(saved.heightPx, MIN_MERMAID_HEIGHT_PX, MAX_MERMAID_HEIGHT_PX));
    viewport.style.setProperty("height", `${h}px`, "important");
    updateDynamicChartRule(viewport.ownerDocument, chartId, { height: `${h}px` });
  } else {
    viewport.style.removeProperty("height");
    updateDynamicChartRule(viewport.ownerDocument, chartId, { height: null });
  }

  let effectiveW: number | null = null;
  if (saved.widthMode === "wide") {
    const metrics = measureContextMetrics(viewport);
    effectiveW = computeWideTargetWidth({
      columnWidthPx: metrics.columnWidthPx,
      paneWidthPx: metrics.paneWidthPx,
      maxBreakoutWidthPx: currentPrefs.maxBreakoutWidthPx,
    });
    applyWrapperBreakoutStyles(viewport, effectiveW);
  } else if (saved.widthMode === "fit") {
    const metrics = measureContextMetrics(viewport);
    effectiveW = metrics.columnWidthPx;
    applyWrapperBreakoutStyles(viewport, effectiveW);
  } else if (typeof saved.blockWidthPx === "number") {
    effectiveW = saved.blockWidthPx;
    applyWrapperBreakoutStyles(viewport, effectiveW);
  } else {
    applyWrapperBreakoutStyles(viewport, null);
  }
  updateToolbarState(viewport, saved.widthMode, effectiveW, saved.heightPx ?? null);
}

const TABLE_COPY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const TABLE_CHECK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

function createToolbarElement(
  doc: Document,
  kind: ChartKind,
  onAction: (action: "fit" | "wide" | "reset") => void,
  onCopyTable?: (ev: MouseEvent) => Promise<boolean> | boolean,
): HTMLElement {
  const L = LABELS[currentLang()];
  const bar = markUiElement(doc.createElement("div"));
  bar.className = "paseo-chart-toolbar";
  bar.setAttribute("data-testid", `paseo-chart-toolbar-${kind}`);

  const stopBubble = (ev: Event) => {
    ev.stopPropagation();
  };
  bar.addEventListener("pointerdown", stopBubble);
  bar.addEventListener("mousedown", stopBubble);
  bar.addEventListener("click", stopBubble);

  const badge = markUiElement(doc.createElement("span"));
  badge.className = "paseo-chart-size-badge";
  badge.style.display = "none";
  bar.appendChild(badge);

  if (kind === "table" && onCopyTable && readSmartCopyPreferences().markdownCopyButtonsEnabled) {
    const copyBtn = markUiElement(doc.createElement("button"));
    copyBtn.type = "button";
    copyBtn.className = "paseo-chart-toolbar-btn";
    copyBtn.setAttribute("data-chart-action", "copy");
    copyBtn.setAttribute("data-testid", "paseo-chart-copy-table-btn");
    copyBtn.title = L.copyTableHint;
    copyBtn.setAttribute("aria-label", L.copyTableHint);

    const iconSpan = markUiElement(doc.createElement("span"));
    iconSpan.style.display = "inline-flex";
    iconSpan.style.alignItems = "center";
    if (typeof doc.createElementNS === "function") {
      iconSpan.innerHTML = TABLE_COPY_SVG;
    }
    const labelSpan = markUiElement(doc.createElement("span"));
    labelSpan.textContent = L.copy;
    copyBtn.appendChild(iconSpan);
    copyBtn.appendChild(labelSpan);

    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    copyBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void Promise.resolve(onCopyTable(ev)).then((ok) => {
        if (!ok) return;
        const liveL = LABELS[currentLang()];
        copyBtn.setAttribute("data-copied", "true");
        labelSpan.textContent = liveL.copied;
        if (typeof doc.createElementNS === "function") {
          iconSpan.innerHTML = TABLE_CHECK_SVG;
        }
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          copyBtn.removeAttribute("data-copied");
          labelSpan.textContent = LABELS[currentLang()].copy;
          if (typeof doc.createElementNS === "function") {
            iconSpan.innerHTML = TABLE_COPY_SVG;
          }
        }, 1300);
      });
    });
    bar.appendChild(copyBtn);

    const divider = markUiElement(doc.createElement("span"));
    divider.className = "paseo-chart-toolbar-divider";
    bar.appendChild(divider);
  }

  const mkBtn = (action: "fit" | "wide" | "reset", text: string) => {
    const btn = markUiElement(doc.createElement("button"));
    btn.type = "button";
    btn.className = "paseo-chart-toolbar-btn";
    btn.setAttribute("data-chart-action", action);
    btn.textContent = text;
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      onAction(action);
    });
    return btn;
  };

  bar.appendChild(mkBtn("fit", L.fit));
  bar.appendChild(mkBtn("wide", L.wide));
  const resetBtn = mkBtn("reset", L.reset);
  resetBtn.style.display = "none";
  bar.appendChild(resetBtn);
  return bar;
}

function attachEdgeDragBehavior(
  handle: HTMLElement,
  side: "left" | "right",
  wrapper: HTMLElement,
  kind: ChartKind,
  chartId: string,
  innerTable?: HTMLTableElement | null,
): void {
  const L = LABELS[currentLang()];
  handle.title = L.dragWidth;

  handle.addEventListener("mousedown", (ev) => ev.stopPropagation());
  handle.addEventListener("click", (ev) => ev.stopPropagation());

  handle.addEventListener("dblclick", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const liveChartId =
      innerTable?.getAttribute(TABLE_ORIG_ID_ATTR) ||
      wrapper.getAttribute(CHART_ID_ATTR) ||
      chartId;
    const existing = getSavedChartLayout(liveChartId);
    if (kind === "table" && innerTable) {
      if (
        (existing?.colWidthsPx && existing.colWidthsPx.length > 0) ||
        (existing?.colOrder && existing.colOrder.length > 0)
      ) {
        upsertSavedChartLayout({
          ...existing,
          widthMode: "auto",
          blockWidthPx: undefined,
          updatedAt: new Date().toISOString(),
        });
      } else {
        deleteSavedChartLayout(liveChartId);
      }
      applySavedLayoutToTable(wrapper, innerTable, liveChartId);
    } else {
      if (existing?.heightPx) {
        upsertSavedChartLayout({
          ...existing,
          widthMode: "auto",
          blockWidthPx: undefined,
          updatedAt: new Date().toISOString(),
        });
      } else {
        deleteSavedChartLayout(liveChartId);
      }
      applySavedLayoutToMermaid(wrapper, liveChartId);
    }
    recordReceipt({ action: "reset", kind, chartId: liveChartId, detail: "double-click reset width" });
  });

  handle.addEventListener("pointerdown", (ev: PointerEvent) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();

    const metrics = measureContextMetrics(wrapper);
    const startRect = wrapper.getBoundingClientRect();
    const startWidthPx = Math.max(
      MIN_CHART_BLOCK_WIDTH_PX,
      Math.round(
        kind === "table" && innerTable
          ? Math.max(startRect.width, innerTable.getBoundingClientRect().width)
          : startRect.width,
      ),
    );
    const startColWidths =
      kind === "table" && innerTable && innerTable.hasAttribute(TABLE_RESIZED_ATTR)
        ? measureCurrentColumnWidths(innerTable)
        : null;
    const availLeftGutterPx = Math.max(0, metrics.colLeftPx - metrics.paneLeftPx - 12);
    const availRightGutterPx = Math.max(0, metrics.paneRightPx - metrics.colRightPx - 12);
    const startX = ev.clientX;
    let latestDesiredWidth = startWidthPx;

    isDraggingNow = true;
    handle.setAttribute("data-dragging", "true");
    wrapper.setAttribute("data-paseo-chart-dragging", "true");
    try {
      handle.setPointerCapture(ev.pointerId);
    } catch {
      // ignore in synthetic test DOM
    }

    const win = wrapper.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
    const startMermaidH =
      kind === "mermaid" ? Math.round(startRect.height || 0) : null;
    let finished = false;
    let pendingFrame: number | null = null;

    const onMove = (moveEv: PointerEvent) => {
      if (finished) return;
      const dx = moveEv.clientX - startX;
      latestDesiredWidth = computeHandleDragWidth({
        startWidthPx,
        side,
        deltaX: dx,
        columnWidthPx: metrics.columnWidthPx,
        availLeftGutterPx,
        availRightGutterPx,
        maxBreakoutWidthPx: currentPrefs.maxBreakoutWidthPx,
      });

      if (pendingFrame !== null) return;
      pendingFrame = scheduleDragFrame(win, () => {
        pendingFrame = null;
        if (finished) return;
        if (kind === "table" && innerTable && startColWidths && startColWidths.length > 0) {
          const scaled = scaleColumnWidthsProportionally(startColWidths, latestDesiredWidth);
          applyColumnWidthsToTable(innerTable, scaled);
        }
        wrapper.style.width = `${latestDesiredWidth}px`;
        wrapper.style.maxWidth = `${latestDesiredWidth}px`;
        updateToolbarState(wrapper, "custom", latestDesiredWidth, startMermaidH);
      });
    };

    const finish = (upEv?: Event) => {
      if (finished) return;
      finished = true;
      cancelDragFrame(win, pendingFrame);
      pendingFrame = null;
      isDraggingNow = false;
      handle.removeAttribute("data-dragging");
      wrapper.removeAttribute("data-paseo-chart-dragging");
      win?.removeEventListener("pointermove", onMove as EventListener, true);
      win?.removeEventListener("pointerup", finish as EventListener, true);
      win?.removeEventListener("pointercancel", finish as EventListener, true);
      win?.removeEventListener("blur", finish as EventListener);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", finish as EventListener);
      handle.removeEventListener("pointercancel", finish as EventListener);
      try {
        const pid = (upEv as PointerEvent | undefined)?.pointerId ?? ev.pointerId;
        if (handle.hasPointerCapture?.(pid)) {
          handle.releasePointerCapture(pid);
        }
      } catch {
        // ignore
      }

      if (kind === "table" && innerTable && startColWidths && startColWidths.length > 0) {
        const scaled = scaleColumnWidthsProportionally(startColWidths, latestDesiredWidth);
        applyColumnWidthsToTable(innerTable, scaled);
      }
      // Final style sync to the persistent stylesheet
      applyWrapperBreakoutStyles(wrapper, latestDesiredWidth, innerTable);
      updateToolbarState(wrapper, "custom", latestDesiredWidth, startMermaidH);

      const liveChartId =
        innerTable?.getAttribute(TABLE_ORIG_ID_ATTR) ||
        wrapper.getAttribute(CHART_ID_ATTR) ||
        chartId;
      const prev = getSavedChartLayout(liveChartId);
      const nextColWidths =
        kind === "table" && innerTable && innerTable.hasAttribute(TABLE_RESIZED_ATTR)
          ? measureCurrentColumnWidths(innerTable)
          : prev?.colWidthsPx;
      upsertSavedChartLayout({
        id: liveChartId,
        kind,
        widthMode: "custom",
        blockWidthPx: latestDesiredWidth,
        ...(nextColWidths ? { colWidthsPx: nextColWidths } : {}),
        ...(prev?.colOrder ? { colOrder: prev.colOrder } : {}),
        ...(prev?.heightPx ? { heightPx: prev.heightPx } : {}),
        updatedAt: new Date().toISOString(),
      });
      recordReceipt({
        action: "drag-width",
        kind,
        chartId: liveChartId,
        detail: `${latestDesiredWidth}px`,
      });
    };

    win?.addEventListener("pointermove", onMove as EventListener, true);
    win?.addEventListener("pointerup", finish as EventListener, true);
    win?.addEventListener("pointercancel", finish as EventListener, true);
    win?.addEventListener("blur", finish as EventListener);
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", finish as EventListener);
    handle.addEventListener("pointercancel", finish as EventListener);
  });
}

function attachMermaidHeightDragBehavior(
  handle: HTMLElement,
  viewport: HTMLElement,
  chartId: string,
): void {
  const L = LABELS[currentLang()];
  handle.title = L.dragHeight;

  handle.addEventListener("mousedown", (ev) => ev.stopPropagation());
  handle.addEventListener("click", (ev) => ev.stopPropagation());

  handle.addEventListener("dblclick", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const prev = getSavedChartLayout(chartId);
    if (prev) {
      if (prev.widthMode === "auto" && !prev.blockWidthPx) {
        deleteSavedChartLayout(chartId);
      } else {
        upsertSavedChartLayout({
          ...prev,
          heightPx: undefined,
          updatedAt: new Date().toISOString(),
        });
      }
    }
    applySavedLayoutToMermaid(viewport, chartId);
    recordReceipt({ action: "reset", kind: "mermaid", chartId, detail: "double-click reset height" });
  });

  handle.addEventListener("pointerdown", (ev: PointerEvent) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();

    const startRect = viewport.getBoundingClientRect();
    const startH = Math.max(MIN_MERMAID_HEIGHT_PX, Math.round(startRect.height || 240));
    const startY = ev.clientY;
    let latestH = startH;

    isDraggingNow = true;
    handle.setAttribute("data-dragging", "true");
    viewport.setAttribute("data-paseo-chart-dragging", "true");
    try {
      handle.setPointerCapture(ev.pointerId);
    } catch {
      // ignore
    }

    const win = viewport.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
    const startW = Math.round(startRect.width || 0);
    const startMode = getSavedChartLayout(chartId)?.widthMode ?? "auto";
    let finished = false;
    let pendingFrame: number | null = null;

    const onMove = (moveEv: PointerEvent) => {
      if (finished) return;
      const dy = moveEv.clientY - startY;
      latestH = Math.round(clampNumber(startH + dy, MIN_MERMAID_HEIGHT_PX, MAX_MERMAID_HEIGHT_PX));
      if (pendingFrame !== null) return;
      pendingFrame = scheduleDragFrame(win, () => {
        pendingFrame = null;
        if (finished) return;
        viewport.style.setProperty("height", `${latestH}px`, "important");
        updateToolbarState(viewport, startMode, startW, latestH);
      });
    };

    const finish = (upEv?: Event) => {
      if (finished) return;
      finished = true;
      cancelDragFrame(win, pendingFrame);
      pendingFrame = null;

      viewport.style.setProperty("height", `${latestH}px`, "important");
      // Sync to stylesheet once on finish
      updateDynamicChartRule(viewport.ownerDocument, chartId, { height: `${latestH}px` });
      updateToolbarState(viewport, startMode, startW, latestH);
      
      isDraggingNow = false;
      handle.removeAttribute("data-dragging");
      viewport.removeAttribute("data-paseo-chart-dragging");
      win?.removeEventListener("pointermove", onMove as EventListener, true);
      win?.removeEventListener("pointerup", finish as EventListener, true);
      win?.removeEventListener("pointercancel", finish as EventListener, true);
      win?.removeEventListener("blur", finish as EventListener);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", finish as EventListener);
      handle.removeEventListener("pointercancel", finish as EventListener);
      try {
        const pid = (upEv as PointerEvent | undefined)?.pointerId ?? ev.pointerId;
        if (handle.hasPointerCapture?.(pid)) {
          handle.releasePointerCapture(pid);
        }
      } catch {
        // ignore
      }

      const prev = getSavedChartLayout(chartId);
      upsertSavedChartLayout({
        id: chartId,
        kind: "mermaid",
        widthMode: prev?.widthMode ?? "auto",
        ...(prev?.blockWidthPx ? { blockWidthPx: prev.blockWidthPx } : {}),
        heightPx: latestH,
        updatedAt: new Date().toISOString(),
      });
      recordReceipt({
        action: "drag-height",
        kind: "mermaid",
        chartId,
        detail: `H ${latestH}px`,
      });
    };

    win?.addEventListener("pointermove", onMove as EventListener, true);
    win?.addEventListener("pointerup", finish as EventListener, true);
    win?.addEventListener("pointercancel", finish as EventListener, true);
    win?.addEventListener("blur", finish as EventListener);
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", finish as EventListener);
    handle.addEventListener("pointercancel", finish as EventListener);
  });
}

function measureNaturalColumnAutoWidth(table: HTMLTableElement, colIndex: number): number {
  const rows = Array.from(table.querySelectorAll("tr"));
  let headerLen = 0;
  let maxCellLen = 0;
  let hasUrlOrCode = false;
  let maxNaturalPx = 0;
  const doc = table.ownerDocument;
  const win = doc?.defaultView;

  rows.forEach((row, rowIdx) => {
    const cells = Array.from(row.querySelectorAll<HTMLElement>(":scope > th, :scope > td"));
    const cell = cells[colIndex];
    if (!cell) return;
    const text = (cell.textContent ?? "").trim();
    if (rowIdx === 0) headerLen = text.length;
    if (text.length > maxCellLen) maxCellLen = text.length;
    if (cell.querySelector("code, a")) hasUrlOrCode = true;

    // Measure unconstrained inline width via temporary clone or range if available
    if (doc && win && typeof doc.createRange === "function" && text.length > 0 && text.length <= 64) {
      try {
        const range = doc.createRange();
        range.selectNodeContents(cell);
        const rects = range.getClientRects?.();
        if (rects && rects.length === 1) {
          maxNaturalPx = Math.max(maxNaturalPx, rects[0]!.width);
        }
      } catch {
        // ignore range failure
      }
    }
  });

  return computeSmartColumnAutoWidth({
    measuredContentWidthPx: maxNaturalPx > 0 ? maxNaturalPx : undefined,
    headerTextLength: headerLen,
    maxCellTextLength: maxCellLen,
    hasUrlOrCode,
  });
}

function getLiveColIndex(handle: HTMLElement, fallback: number): number {
  const attr = handle.getAttribute("data-col-index");
  const parsed = attr !== null ? Number.parseInt(attr, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function getTableColumnCells(table: HTMLTableElement, colIndex: number): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const row of Array.from(table.querySelectorAll("tr"))) {
    const cells = Array.from(row.querySelectorAll<HTMLElement>(":scope > th, :scope > td"));
    const cell = cells[colIndex];
    if (cell) out.push(cell);
  }
  return out;
}

function attachColumnHandlesToTable(
  wrapper: HTMLElement,
  table: HTMLTableElement,
  chartId: string,
): void {
  const doc = table.ownerDocument;
  const L = LABELS[currentLang()];
  const headerCells = getTableHeaderCells(table);
  if (headerCells.length < 2) return;

  headerCells.forEach((cell, colIndex) => {
    if (cell.querySelector(`.paseo-chart-col-handle[${UI_ATTR}="true"]`)) return;
    cell.style.position = "relative";
    const handle = markUiElement(doc.createElement("span"));
    handle.className = "paseo-chart-col-handle";
    handle.setAttribute("data-col-index", String(colIndex));
    if (colIndex === headerCells.length - 1) {
      handle.setAttribute("data-last-col", "true");
    }
    handle.title = L.dragCol;

    handle.addEventListener("mouseenter", () => {
      const thH = Math.round(table.getBoundingClientRect().height || table.offsetHeight || 120);
      table.style.setProperty("--paseo-chart-table-h", `${thH}px`);
      wrapper.style.setProperty("--paseo-chart-table-h", `${thH}px`);
    });
    handle.addEventListener("mousedown", (ev) => ev.stopPropagation());
    handle.addEventListener("click", (ev) => ev.stopPropagation());

    handle.addEventListener("dblclick", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const activeIdx = getLiveColIndex(handle, colIndex);
      const liveChartId = table.getAttribute(TABLE_ORIG_ID_ATTR) || chartId;
      const baseWidths = measureCurrentColumnWidths(table);
      const autoW = measureNaturalColumnAutoWidth(table, activeIdx);
      const delta = autoW - (baseWidths[activeIdx] ?? autoW);
      const res = computeColumnResizeDelta({
        colWidthsPx: baseWidths,
        colIndex: activeIdx,
        deltaX: delta,
      });
      applyColumnWidthsToTable(table, res.nextColWidthsPx);

      const metrics = measureContextMetrics(wrapper);
      const targetWrapperW = Math.max(metrics.columnWidthPx, res.nextTotalWidthPx);
      applyWrapperBreakoutStyles(wrapper, targetWrapperW, table);
      updateBlockHeightVar(wrapper);
      const prev = getSavedChartLayout(liveChartId);
      updateToolbarState(
        wrapper,
        "custom",
        res.nextTotalWidthPx,
        null,
        Boolean(prev?.colOrder && !isIdentityColumnOrder(prev.colOrder)),
      );

      upsertSavedChartLayout({
        id: liveChartId,
        kind: "table",
        widthMode: "custom",
        blockWidthPx: targetWrapperW,
        colWidthsPx: res.nextColWidthsPx,
        ...(prev?.colOrder ? { colOrder: prev.colOrder } : {}),
        updatedAt: new Date().toISOString(),
      });
      recordReceipt({
        action: "auto-fit",
        kind: "table",
        chartId: liveChartId,
        detail: `col #${activeIdx + 1} -> ${res.nextColWidthsPx[activeIdx]}px`,
      });
    });

    handle.addEventListener("pointerdown", (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();

      const activeIdx = getLiveColIndex(handle, colIndex);
      const liveChartId = table.getAttribute(TABLE_ORIG_ID_ATTR) || chartId;
      const startWidths = measureCurrentColumnWidths(table);
      applyColumnWidthsToTable(table, startWidths);

      const startX = ev.clientX;
      const thH = Math.round(table.getBoundingClientRect().height || table.offsetHeight || 120);
      table.style.setProperty("--paseo-chart-table-h", `${thH}px`);
      wrapper.style.setProperty("--paseo-chart-table-h", `${thH}px`);

      let latestWidths = [...startWidths];
      let latestTotal = startWidths.reduce((a, b) => a + b, 0);

      isDraggingNow = true;
      handle.setAttribute("data-dragging", "true");
      wrapper.setAttribute("data-paseo-chart-dragging", "true");
      try {
        handle.setPointerCapture(ev.pointerId);
      } catch {
        // ignore
      }

      const win = table.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
      const startMetrics = measureContextMetrics(wrapper);
      const prevSavedAtStart = getSavedChartLayout(liveChartId);
      const hasColOrder = Boolean(
        prevSavedAtStart?.colOrder && !isIdentityColumnOrder(prevSavedAtStart.colOrder),
      );
      let finished = false;
      let pendingFrame: number | null = null;

      const onMove = (moveEv: PointerEvent) => {
        if (finished) return;
        const dx = moveEv.clientX - startX;
        const deltaRes = computeColumnResizeDelta({
          colWidthsPx: startWidths,
          colIndex: activeIdx,
          deltaX: dx,
          minColWidthPx: MIN_TABLE_COL_WIDTH_PX,
          maxColWidthPx: MAX_TABLE_COL_WIDTH_PX,
        });
        latestWidths = deltaRes.nextColWidthsPx;
        latestTotal = deltaRes.nextTotalWidthPx;

        if (pendingFrame !== null) return;
        pendingFrame = scheduleDragFrame(win, () => {
          pendingFrame = null;
          if (finished) return;
          applyColumnWidthsToTable(table, latestWidths);
          const frameW = Math.max(startMetrics.columnWidthPx, latestTotal);
          wrapper.style.width = `${frameW}px`;
          wrapper.style.maxWidth = `${frameW}px`;
          updateToolbarState(wrapper, "custom", latestTotal, null, hasColOrder);
        });
      };

      const finish = (upEv?: Event) => {
        if (finished) return;
        finished = true;
        cancelDragFrame(win, pendingFrame);
        pendingFrame = null;
        isDraggingNow = false;
        handle.removeAttribute("data-dragging");
        wrapper.removeAttribute("data-paseo-chart-dragging");
        win?.removeEventListener("pointermove", onMove as EventListener, true);
        win?.removeEventListener("pointerup", finish as EventListener, true);
        win?.removeEventListener("pointercancel", finish as EventListener, true);
        win?.removeEventListener("blur", finish as EventListener);
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", finish as EventListener);
        handle.removeEventListener("pointercancel", finish as EventListener);
        try {
          const pid = (upEv as PointerEvent | undefined)?.pointerId ?? ev.pointerId;
          if (handle.hasPointerCapture?.(pid)) {
            handle.releasePointerCapture(pid);
          }
        } catch {
          // ignore
        }

        applyColumnWidthsToTable(table, latestWidths);
        const targetBlockW = Math.max(startMetrics.columnWidthPx, latestTotal);
        applyWrapperBreakoutStyles(wrapper, targetBlockW, table);
        updateBlockHeightVar(wrapper);
        updateToolbarState(wrapper, "custom", latestTotal, null, hasColOrder);
        const prev = getSavedChartLayout(liveChartId);
        upsertSavedChartLayout({
          id: liveChartId,
          kind: "table",
          widthMode: "custom",
          blockWidthPx: targetBlockW,
          colWidthsPx: latestWidths,
          ...(prev?.colOrder ? { colOrder: prev.colOrder } : {}),
          updatedAt: new Date().toISOString(),
        });
        recordReceipt({
          action: "drag-col",
          kind: "table",
          chartId: liveChartId,
          detail: `col #${activeIdx + 1} -> ${latestWidths[activeIdx]}px (total ${latestTotal}px)`,
        });
      };

      win?.addEventListener("pointermove", onMove as EventListener, true);
      win?.addEventListener("pointerup", finish as EventListener, true);
      win?.addEventListener("pointercancel", finish as EventListener, true);
      win?.addEventListener("blur", finish as EventListener);
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", finish as EventListener);
      handle.addEventListener("pointercancel", finish as EventListener);
    });

    cell.appendChild(handle);
  });
  syncColumnHandleIndices(table);
}

/**
 * Performs a column reorder (`fromIndex -> toIndex`) on an enhanced DOM table,
 * reorders any custom `<colgroup>` column widths, persists `colOrder` to `localStorage`,
 * and — when inside Markdown Preview with a file writeback handler — writes the
 * reordered GFM table back to the underlying `.md` document via `finder.reorder_markdown_table`.
 */
export function performTableColumnReorder(
  table: HTMLTableElement,
  fromIndex: number,
  toIndex: number,
): boolean {
  const headerCells = getTableHeaderCells(table);
  const colCount = headerCells.length;
  if (colCount < 2 || fromIndex < 0 || fromIndex >= colCount || toIndex < 0 || toIndex >= colCount) {
    return false;
  }
  if (fromIndex === toIndex) return false;

  const wrapper = table.parentElement as HTMLElement | null;
  captureOriginalTableHeadersIfUnset(table);
  const origChartId =
    table.getAttribute(TABLE_ORIG_ID_ATTR) ||
    wrapper?.getAttribute(CHART_ID_ATTR) ||
    deriveTableFingerprint(table).id;

  const prevHeaders = headerCells.map((h) => extractNonUiText(h).trim());
  const firstBodyRowEl =
    table.querySelector("tbody tr") ??
    Array.from(table.querySelectorAll("tr"))[1] ??
    null;
  const firstRowCells = firstBodyRowEl
    ? Array.from(firstBodyRowEl.querySelectorAll<HTMLElement>(":scope > td, :scope > th"))
        .slice(0, colCount)
        .map((c) => extractNonUiText(c).trim())
    : [];

  const previewFrame =
    typeof table.closest === "function"
      ? (table.closest('[data-testid="markdown-preview-frame"]') as HTMLElement | null)
      : null;
  const tableIndex = previewFrame
    ? Math.max(0, Array.from(previewFrame.querySelectorAll("table")).indexOf(table))
    : 0;

  const stepOrder = moveColumnOrder(colCount, fromIndex, toIndex);
  const hadCustomWidths = table.hasAttribute(TABLE_RESIZED_ATTR);
  const prevWidths = hadCustomWidths ? measureCurrentColumnWidths(table) : undefined;

  if (!reorderDomTableColumns(table, stepOrder)) {
    return false;
  }

  const nextWidths =
    prevWidths && prevWidths.length === colCount
      ? applyColumnOrder(prevWidths, stepOrder)
      : undefined;
  if (nextWidths) {
    applyColumnWidthsToTable(table, nextWidths);
  }

  const prevApplied = parseAppliedColOrder(table, colCount);
  const nextApplied = composeColumnOrders(prevApplied, stepOrder);
  if (isIdentityColumnOrder(nextApplied)) {
    table.removeAttribute(TABLE_COL_ORDER_ATTR);
  } else {
    table.setAttribute(TABLE_COL_ORDER_ATTR, JSON.stringify(nextApplied));
  }

  const prevSaved = getSavedChartLayout(origChartId);
  if (
    isIdentityColumnOrder(nextApplied) &&
    !prevSaved?.blockWidthPx &&
    !nextWidths &&
    (prevSaved?.widthMode ?? "auto") === "auto"
  ) {
    deleteSavedChartLayout(origChartId);
  } else {
    upsertSavedChartLayout({
      id: origChartId,
      kind: "table",
      widthMode: prevSaved?.widthMode ?? "auto",
      ...(typeof prevSaved?.blockWidthPx === "number" ? { blockWidthPx: prevSaved.blockWidthPx } : {}),
      ...(nextWidths
        ? { colWidthsPx: nextWidths }
        : prevSaved?.colWidthsPx
          ? { colWidthsPx: applyColumnOrder(prevSaved.colWidthsPx, stepOrder) }
          : {}),
      ...(isIdentityColumnOrder(nextApplied) ? {} : { colOrder: nextApplied }),
      updatedAt: new Date().toISOString(),
    });
  }

  if (wrapper) {
    const savedNow = getSavedChartLayout(origChartId);
    updateToolbarState(
      wrapper,
      savedNow?.widthMode ?? "auto",
      savedNow?.blockWidthPx ?? null,
      null,
      !isIdentityColumnOrder(nextApplied),
    );
  }

  const movedLabel = prevHeaders[fromIndex] || `#${fromIndex + 1}`;
  recordReceipt({
    action: "reorder-cols",
    kind: "table",
    chartId: origChartId,
    detail: `${movedLabel}: #${fromIndex + 1} -> #${toIndex + 1}`,
  });

  if (previewFrame && onReorderPreviewTableFn) {
    activeTableRealignCleanup.get(table)?.();
    activeTableRealignCleanup.delete(table);

    const postReorderChartId = deriveTableFingerprint(table).id;
    const expectedAfterHeaders = applyColumnOrder(prevHeaders, stepOrder);
    const inverseStep = invertColumnOrder(stepOrder);
    let realigned = false;
    let obs: MutationObserver | null = null;
    let obsTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupObserver = () => {
      obs?.disconnect();
      obs = null;
      if (obsTimer) {
        clearTimeout(obsTimer);
        obsTimer = null;
      }
      if (activeTableRealignCleanup.get(table) === cleanupObserver) {
        activeTableRealignCleanup.delete(table);
      }
    };

    const tryRealignAfterHostRerender = (): boolean => {
      if (realigned) return true;
      const nowHeaders = getTableHeaderCells(table).map((h) => extractNonUiText(h).trim());
      if (nowHeaders.length !== expectedAfterHeaders.length) return false;
      const matchesExpected = nowHeaders.every((txt, i) => txt === expectedAfterHeaders[i]);
      if (matchesExpected) return false;
      // Host Markdown re-render wrote the new column content into the old index-keyed cells;
      // move the <tr> cells back to host fiber order while preserving our <colgroup>.
      const invHeaders = applyColumnOrder(nowHeaders, inverseStep);
      const invMatches = invHeaders.every((txt, i) => txt === expectedAfterHeaders[i]);
      if (invMatches) {
        realigned = true;
        reorderDomTableColumns(table, inverseStep, { includeColgroup: false });
        cleanupObserver();
        return true;
      }
      return false;
    };

    if (typeof MutationObserver === "function") {
      obs = new MutationObserver(() => {
        tryRealignAfterHostRerender();
      });
      obs.observe(table, { childList: true, characterData: true, subtree: true });
      obsTimer = setTimeout(cleanupObserver, 15000);
      activeTableRealignCleanup.set(table, cleanupObserver);
    }

    void onReorderPreviewTableFn({
      table,
      tableIndex,
      prevHeaders,
      firstRowCells,
      columnOrder: stepOrder,
    })
      .then((res) => {
        if (res && res.ok && res.changed) {
          tryRealignAfterHostRerender();
          const newId = table.isConnected ? deriveTableFingerprint(table).id : postReorderChartId;
          const oldRecord = getSavedChartLayout(origChartId);
          table.setAttribute(TABLE_ORIG_ID_ATTR, newId);
          table.removeAttribute(TABLE_COL_ORDER_ATTR);
          table.setAttribute(TABLE_ORIG_HEADERS_ATTR, JSON.stringify(readTableHeaderTexts(table)));
          if (wrapper) wrapper.setAttribute(CHART_ID_ATTR, newId);
          if (origChartId !== newId) {
            deleteSavedChartLayout(origChartId);
          }
          if (
            oldRecord &&
            (oldRecord.blockWidthPx || oldRecord.colWidthsPx || oldRecord.widthMode !== "auto")
          ) {
            const { colOrder: _drop, ...rest } = oldRecord;
            upsertSavedChartLayout({
              ...rest,
              id: newId,
              updatedAt: new Date().toISOString(),
            });
          } else if (origChartId === newId) {
            deleteSavedChartLayout(origChartId);
          }
          if (wrapper) {
            const savedNew = getSavedChartLayout(newId);
            updateToolbarState(
              wrapper,
              savedNew?.widthMode ?? "auto",
              savedNew?.blockWidthPx ?? null,
              null,
              false,
            );
          }
          if (table.ownerDocument) {
            scanAndEnhanceChartWidths(table.ownerDocument);
          }
          recordReceipt({
            action: "reorder-cols",
            kind: "table",
            chartId: newId,
            detail: `${movedLabel}: #${fromIndex + 1} -> #${toIndex + 1} (saved)`,
          });
        } else {
          cleanupObserver();
          if (res && !res.ok) {
            recordReceipt({
              action: "reorder-cols",
              kind: "table",
              chartId: origChartId,
              detail: `file sync skipped: ${res.message ?? "not matched"}`,
            });
          } else if (!res) {
            recordReceipt({
              action: "reorder-cols",
              kind: "table",
              chartId: origChartId,
              detail: "file sync skipped: no active preview markdown path",
            });
          }
        }
      })
      .catch((err) => {
        cleanupObserver();
        recordReceipt({
          action: "reorder-cols",
          kind: "table",
          chartId: origChartId,
          detail: `file sync error: ${err instanceof Error ? err.message : String(err)}`,
        });
      });
  }

  return true;
}

const HEADER_DRAG_EXCLUDED_SELECTOR =
  `.paseo-chart-col-handle, .paseo-chart-toolbar, .paseo-chart-edge-handle, a, button, input, textarea, select, [role="button"], code[${NOTION_PILL_V2_ATTR}], code[${CADENCE_PILL_V2_ATTR}], code[${GITHUB_REPO_PILL_V2_ATTR}], code[${LEGACY_NOTION_PILL_ATTR}], code[${LEGACY_CADENCE_PILL_ATTR}], code[${LEGACY_GITHUB_REPO_PILL_ATTR}]`;

function isExcludedHeaderChild(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  return Boolean((target as Element).closest(HEADER_DRAG_EXCLUDED_SELECTOR));
}

function attachColumnReorderToTable(
  wrapper: HTMLElement,
  table: HTMLTableElement,
): void {
  const doc = table.ownerDocument;
  const L = LABELS[currentLang()];
  const headerCells = getTableHeaderCells(table);

  if (!currentPrefs.columnReorderEnabled || headerCells.length < 2) {
    for (const cell of headerCells) {
      cell.removeAttribute(TH_REORDERABLE_ATTR);
      cell.querySelector(`.paseo-table-col-grip[${UI_ATTR}="true"]`)?.remove();
    }
    return;
  }

  headerCells.forEach((cell, idx) => {
    cell.style.position = "relative";
    cell.setAttribute(TH_REORDERABLE_ATTR, "true");

    let grip = cell.querySelector<HTMLElement>(`.paseo-table-col-grip[${UI_ATTR}="true"]`);
    if (!grip) {
      grip = markUiElement(doc.createElement("span"));
      grip.className = "paseo-table-col-grip";
      grip.setAttribute("data-col-index", String(idx));
      grip.title = L.dragReorderCol;
      cell.appendChild(grip);
    }

    if (cell.getAttribute(TH_REORDER_BOUND_ATTR) === "true") return;
    cell.setAttribute(TH_REORDER_BOUND_ATTR, "true");

    listenDom(cell, "dragstart", (ev) => {
      if (!currentPrefs.columnReorderEnabled) return;
      if (isExcludedHeaderChild(ev.target)) return;
      ev.preventDefault();
      ev.stopPropagation();
    });

    listenDom(cell, "mousedown", (ev) => {
      const me = ev as MouseEvent;
      if (!currentPrefs.columnReorderEnabled || me.button !== 0) return;
      if (isExcludedHeaderChild(me.target)) return;
      // Prevent native header text selection and HTML5 selection-drag inside draggable headers
      // while preserving paragraph-to-table text selection when dragging from outside <th>.
      me.preventDefault();
    });

    listenDom(cell, "pointerdown", (rawEv) => {
      const ev = rawEv as PointerEvent;
      if (!currentPrefs.columnReorderEnabled || ev.button !== 0) return;
      const target = ev.target as Element | null;
      if (isExcludedHeaderChild(target)) return;

      const liveHeaders = getTableHeaderCells(table);
      const fromIndex = liveHeaders.indexOf(cell);
      if (fromIndex < 0 || liveHeaders.length < 2) return;

      const startX = ev.clientX;
      const startY = ev.clientY;
      const startedOnGrip = Boolean(
        target && typeof target.closest === "function" && target.closest(".paseo-table-col-grip"),
      );
      if (ev.pointerType !== "touch" || startedOnGrip) {
        ev.preventDefault();
      }
      if (startedOnGrip) {
        ev.stopPropagation();
      }

      const win = table.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
      let dragActive = false;
      let finished = false;
      let pendingFrame: number | null = null;
      let autoScrollFrame: number | null = null;
      let inAutoScrollSync = false;
      let syncAutoScrollCount = 0;
      let currentToIndex = fromIndex;
      let currentChanged = false;
      let latestPointerX = startX;
      let latestPointerY = startY;
      let latestIndicatorLeftPx = 0;
      let startColRects: Array<{ left: number; right: number }> = [];
      let startWrapperLeft = 0;
      let startScrollL = 0;
      let ghostEl: HTMLElement | null = null;
      let indicatorEl: HTMLElement | null = null;
      let sourceCells: HTMLElement[] = [];

      const activateDrag = (curEv: PointerEvent) => {
        if (dragActive) return;
        dragActive = true;
        isDraggingNow = true;
        try {
          win?.getSelection?.()?.removeAllRanges?.();
        } catch {
          // ignore
        }

        const headersAtStart = getTableHeaderCells(table);
        startColRects = headersAtStart.map((h) => {
          const r = h.getBoundingClientRect();
          return { left: r.left, right: r.right };
        });
        startWrapperLeft = wrapper.getBoundingClientRect().left;
        startScrollL = (wrapper as { scrollLeft?: number }).scrollLeft ?? 0;

        const thH = Math.round(table.getBoundingClientRect().height || table.offsetHeight || 120);
        table.style.setProperty("--paseo-chart-table-h", `${thH}px`);
        wrapper.style.setProperty("--paseo-chart-table-h", `${thH}px`);
        updateBlockHeightVar(wrapper);
        wrapper.setAttribute("data-paseo-chart-dragging", "true");
        wrapper.setAttribute(WRAPPER_REORDERING_ATTR, "true");
        doc.body?.setAttribute(BODY_COL_DRAGGING_ATTR, "true");

        sourceCells = getTableColumnCells(table, fromIndex);
        for (const sc of sourceCells) {
          sc.setAttribute(CELL_DRAG_SRC_ATTR, "true");
        }

        indicatorEl = markUiElement(doc.createElement("div"));
        indicatorEl.className = "paseo-table-col-drop-indicator";
        indicatorEl.style.display = "none";
        wrapper.appendChild(indicatorEl);

        ghostEl = markUiElement(doc.createElement("div"));
        ghostEl.className = "paseo-table-col-drag-ghost";
        ghostEl.textContent = extractNonUiText(cell).trim() || `Col ${fromIndex + 1}`;
        const initGhostW = Math.min(180, Math.max(80, Math.round(cell.getBoundingClientRect().width || 120)));
        const initMaxLeft = Math.max(8, (win?.innerWidth ?? 1280) - initGhostW - 8);
        const initMaxTop = Math.max(8, (win?.innerHeight ?? 800) - 36);
        ghostEl.style.left = `${Math.round(clampNumber(curEv.clientX + 12, 8, initMaxLeft))}px`;
        ghostEl.style.top = `${Math.round(clampNumber(curEv.clientY - 14, 8, initMaxTop))}px`;
        (doc.body ?? wrapper).appendChild(ghostEl);

        try {
          cell.setPointerCapture?.(ev.pointerId);
        } catch {
          // ignore
        }
      };

      const recomputeDropTarget = () => {
        const scrollL = (wrapper as { scrollLeft?: number }).scrollLeft ?? 0;
        const scrollDelta = scrollL - startScrollL;
        const colRects =
          scrollDelta === 0
            ? startColRects
            : startColRects.map((r) => ({
                left: r.left - scrollDelta,
                right: r.right - scrollDelta,
              }));
        const drop = computeColumnDropTarget({
          colRects,
          fromIndex,
          pointerX: latestPointerX,
        });
        currentToIndex = drop.toIndex;
        currentChanged = drop.changed;
        latestIndicatorLeftPx = drop.indicatorLeftPx;
      };

      const paintDropGuide = () => {
        if (ghostEl) {
          const ghostW = ghostEl.offsetWidth || 140;
          const ghostH = ghostEl.offsetHeight || 28;
          const viewW = win?.innerWidth ?? 1280;
          const viewH = win?.innerHeight ?? 800;
          const preferredX = latestPointerX + 12;
          const clampedX =
            preferredX + ghostW > viewW - 8
              ? clampNumber(latestPointerX - ghostW - 12, 8, Math.max(8, viewW - ghostW - 8))
              : clampNumber(preferredX, 8, Math.max(8, viewW - ghostW - 8));
          const clampedY = clampNumber(latestPointerY - 14, 8, Math.max(8, viewH - ghostH - 8));
          ghostEl.style.left = `${Math.round(clampedX)}px`;
          ghostEl.style.top = `${Math.round(clampedY)}px`;
        }
        if (indicatorEl) {
          if (currentChanged) {
            const scrollL = (wrapper as { scrollLeft?: number }).scrollLeft ?? 0;
            const wrapRect = wrapper.getBoundingClientRect?.();
            const liveWrapLeft =
              wrapRect && Number.isFinite(wrapRect.left) ? wrapRect.left : startWrapperLeft;
            const rawLocalX = latestIndicatorLeftPx - liveWrapLeft + scrollL;
            const contentW = Math.max(
              (wrapper as { scrollWidth?: number }).scrollWidth ?? 0,
              (table as { scrollWidth?: number }).scrollWidth ?? 0,
              wrapRect?.width ?? 0,
            );
            const maxLocalX = contentW > 4 ? contentW - 3 : rawLocalX;
            const localX = Math.round(clampNumber(rawLocalX, 1, Math.max(1, maxLocalX)));
            indicatorEl.style.left = `${localX}px`;
            indicatorEl.style.display = "block";
          } else {
            indicatorEl.style.display = "none";
          }
        }
      };

      let lastAutoScrollMs = 0;
      const getAutoScrollDeltaNow = (maxStepPx = 34): number => {
        const wrapRect = wrapper.getBoundingClientRect?.();
        const scrollL = (wrapper as { scrollLeft?: number }).scrollLeft ?? 0;
        const clientW =
          typeof (wrapper as { clientWidth?: number }).clientWidth === "number" &&
          (wrapper as { clientWidth: number }).clientWidth > 0
            ? (wrapper as { clientWidth: number }).clientWidth
            : Math.round(wrapRect?.width ?? 0);
        const scrollW = (wrapper as { scrollWidth?: number }).scrollWidth ?? clientW;
        if (!wrapRect || scrollW <= clientW + 1) return 0;
        return computeHorizontalDragAutoScrollDelta({
          pointerX: latestPointerX,
          containerLeft: wrapRect.left,
          containerRight: wrapRect.right,
          scrollLeft: scrollL,
          scrollWidth: scrollW,
          clientWidth: clientW,
          edgeZonePx: 56,
          maxStepPx,
        });
      };

      const ensureAutoScrollRunning = () => {
        if (finished || !dragActive || autoScrollFrame !== null) return;
        if (inAutoScrollSync) {
          if (syncAutoScrollCount >= 240) return;
          syncAutoScrollCount++;
        } else {
          syncAutoScrollCount = 0;
          lastAutoScrollMs = 0;
        }
        if (getAutoScrollDeltaNow() === 0) return;
        const step = () => {
          autoScrollFrame = null;
          if (finished || !dragActive) return;
          const nowMs = Date.now();
          const dtScale =
            !inAutoScrollSync && lastAutoScrollMs > 0
              ? clampNumber((nowMs - lastAutoScrollMs) / 16.67, 0.75, 3.0)
              : 1;
          lastAutoScrollMs = nowMs;
          const delta = getAutoScrollDeltaNow(Math.round(34 * dtScale));
          if (delta === 0) return;
          const beforeScrollL = (wrapper as { scrollLeft?: number }).scrollLeft ?? 0;
          try {
            (wrapper as { scrollLeft: number }).scrollLeft = beforeScrollL + delta;
          } catch {
            return;
          }
          const afterScrollL = (wrapper as { scrollLeft?: number }).scrollLeft ?? 0;
          if (afterScrollL === beforeScrollL) return;
          recomputeDropTarget();
          paintDropGuide();
          if (getAutoScrollDeltaNow() !== 0) {
            inAutoScrollSync = true;
            try {
              ensureAutoScrollRunning();
            } finally {
              inAutoScrollSync = false;
            }
          }
        };
        autoScrollFrame = scheduleDragFrame(win, step);
      };

      const updateDropGuide = (moveEv: PointerEvent) => {
        latestPointerX = moveEv.clientX;
        latestPointerY = moveEv.clientY;
        recomputeDropTarget();
        ensureAutoScrollRunning();

        if (pendingFrame !== null) return;
        pendingFrame = scheduleDragFrame(win, () => {
          pendingFrame = null;
          if (finished) return;
          paintDropGuide();
        });
      };

      const onMove = (moveEv: PointerEvent) => {
        if (finished) return;
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        if (!dragActive) {
          if (!startedOnGrip && Math.hypot(dx, dy) < 5) {
            return;
          }
          if (
            !startedOnGrip &&
            moveEv.pointerType === "touch" &&
            Math.abs(dy) > Math.abs(dx) * 1.4 &&
            Math.abs(dy) > 8
          ) {
            cleanupListeners();
            return;
          }
          activateDrag(moveEv);
        }
        updateDropGuide(moveEv);
      };

      const cleanupListeners = () => {
        cancelDragFrame(win, pendingFrame);
        pendingFrame = null;
        cancelDragFrame(win, autoScrollFrame);
        autoScrollFrame = null;
        win?.removeEventListener("pointermove", onMove as EventListener, true);
        win?.removeEventListener("pointerup", finish as EventListener, true);
        win?.removeEventListener("pointercancel", finish as EventListener, true);
        win?.removeEventListener("blur", finish as EventListener);
        cell.removeEventListener("pointermove", onMove);
        cell.removeEventListener("pointerup", finish as EventListener);
        cell.removeEventListener("pointercancel", finish as EventListener);
      };

      const finish = (upEv?: Event) => {
        if (finished) return;
        finished = true;
        cleanupListeners();

        if (!dragActive) return;

        isDraggingNow = false;
        wrapper.removeAttribute("data-paseo-chart-dragging");
        wrapper.removeAttribute(WRAPPER_REORDERING_ATTR);
        doc.body?.removeAttribute(BODY_COL_DRAGGING_ATTR);
        for (const sc of sourceCells) {
          sc.removeAttribute(CELL_DRAG_SRC_ATTR);
        }
        ghostEl?.remove();
        indicatorEl?.remove();
        try {
          const pid = (upEv as PointerEvent | undefined)?.pointerId ?? ev.pointerId;
          if (cell.hasPointerCapture?.(pid)) {
            cell.releasePointerCapture(pid);
          }
        } catch {
          // ignore
        }

        if (currentChanged && currentToIndex !== fromIndex) {
          performTableColumnReorder(table, fromIndex, currentToIndex);
        }
      };

      win?.addEventListener("pointermove", onMove as EventListener, true);
      win?.addEventListener("pointerup", finish as EventListener, true);
      win?.addEventListener("pointercancel", finish as EventListener, true);
      win?.addEventListener("blur", finish as EventListener);
      cell.addEventListener("pointermove", onMove);
      cell.addEventListener("pointerup", finish as EventListener);
      cell.addEventListener("pointercancel", finish as EventListener);
    });
  });

  syncColumnHandleIndices(table);
}

function applyAntiCrushTableMetadata(table: HTMLTableElement, colCount: number): void {
  if (!currentPrefs.antiCrushWideTables || colCount < 3) {
    table.removeAttribute(TABLE_ANTI_CRUSH_ATTR);
    return;
  }
  table.setAttribute(TABLE_ANTI_CRUSH_ATTR, "true");
  for (const th of Array.from(table.querySelectorAll<HTMLElement>("th"))) {
    const len = (th.textContent ?? "").replace(/\s+/g, "").length;
    if (len > 0 && len <= 14) {
      th.setAttribute(SHORT_TH_ATTR, "true");
    } else {
      th.removeAttribute(SHORT_TH_ATTR);
    }
  }
  for (const link of Array.from(table.querySelectorAll<HTMLElement>("td a"))) {
    const txt = (link.textContent ?? "").trim();
    if (txt.length > 0 && txt.length <= 16 && !/^https?:\/\//i.test(txt)) {
      link.setAttribute(SHORT_LINK_ATTR, "true");
    } else {
      link.removeAttribute(SHORT_LINK_ATTR);
    }
  }
}

function enhanceTableWrapper(table: HTMLTableElement): void {
  const wrapper = table.parentElement as HTMLElement | null;
  if (!wrapper || isExcludedContainer(table)) return;
  const doc = table.ownerDocument;
  captureOriginalTableHeadersIfUnset(table);
  const { id: derivedId, colCount } = deriveTableFingerprint(table);
  const chartId = table.getAttribute(TABLE_ORIG_ID_ATTR) || derivedId;
  table.setAttribute(TABLE_ORIG_ID_ATTR, chartId);

  applyAntiCrushTableMetadata(table, colCount);

  if (!currentPrefs.enabled) {
    attachColumnReorderToTable(wrapper, table);
    if (!isDraggingNow) {
      applySavedLayoutToTable(wrapper, table, chartId);
    }
    return;
  }

  const alreadyMounted = wrapper.getAttribute(CHART_ID_ATTR) === chartId &&
    Boolean(wrapper.querySelector(`:scope > .paseo-chart-sticky-overlay[${UI_ATTR}="true"]`));

  wrapper.setAttribute(CHART_ID_ATTR, chartId);
  wrapper.setAttribute(CHART_KIND_ATTR, "table");
  updateBlockHeightVar(wrapper);

  if (!alreadyMounted) {
    wrapper.querySelectorAll(`:scope > .paseo-chart-sticky-overlay[${UI_ATTR}="true"]`).forEach((n) => n.remove());
    const overlay = markUiElement(doc.createElement("div"));
    overlay.className = "paseo-chart-sticky-overlay";

    const toolbar = createToolbarElement(
      doc,
      "table",
      (action) => {
        const liveChartId = table.getAttribute(TABLE_ORIG_ID_ATTR) || chartId;
        const metrics = measureContextMetrics(wrapper);
        if (action === "reset") {
          restoreOriginalDomColumnOrder(table);
          deleteSavedChartLayout(liveChartId);
          clearCustomColumnWidthsFromTable(table);
          applyWrapperBreakoutStyles(wrapper, null, table);
          updateToolbarState(wrapper, "auto", null, null, false);
          recordReceipt({ action: "reset", kind: "table", chartId: liveChartId, detail: "reset to auto" });
          return;
        }
        if (action === "fit") {
          const prev = getSavedChartLayout(liveChartId);
          const hasColOrder = Boolean(prev?.colOrder && !isIdentityColumnOrder(prev.colOrder));
          const curWidths = table.hasAttribute(TABLE_RESIZED_ATTR)
            ? scaleColumnWidthsProportionally(measureCurrentColumnWidths(table), metrics.columnWidthPx)
            : undefined;
          if (curWidths) applyColumnWidthsToTable(table, curWidths);
          applyWrapperBreakoutStyles(wrapper, metrics.columnWidthPx, table);
          updateToolbarState(wrapper, "fit", metrics.columnWidthPx, null, hasColOrder);
          upsertSavedChartLayout({
            id: liveChartId,
            kind: "table",
            widthMode: "fit",
            blockWidthPx: metrics.columnWidthPx,
            ...(curWidths ? { colWidthsPx: curWidths } : {}),
            ...(hasColOrder && prev?.colOrder ? { colOrder: prev.colOrder } : {}),
            updatedAt: new Date().toISOString(),
          });
          recordReceipt({ action: "preset", kind: "table", chartId: liveChartId, detail: `fit ${metrics.columnWidthPx}px` });
          return;
        }
        if (action === "wide") {
          const prev = getSavedChartLayout(liveChartId);
          const hasColOrder = Boolean(prev?.colOrder && !isIdentityColumnOrder(prev.colOrder));
          const naturalW = Math.max(metrics.columnWidthPx, Math.round(table.scrollWidth || 0));
          const wideTarget = computeWideTargetWidth({
            columnWidthPx: metrics.columnWidthPx,
            paneWidthPx: metrics.paneWidthPx,
            naturalContentWidthPx: naturalW,
            maxBreakoutWidthPx: currentPrefs.maxBreakoutWidthPx,
          });
          const hasCustomCols = table.hasAttribute(TABLE_RESIZED_ATTR);
          const rawCols = hasCustomCols ? measureCurrentColumnWidths(table) : undefined;
          const rawColSum = rawCols ? rawCols.reduce((a, b) => a + b, 0) : 0;
          const curWidths =
            rawCols && rawColSum < wideTarget
              ? scaleColumnWidthsProportionally(rawCols, wideTarget)
              : rawCols;
          const targetW = Math.max(wideTarget, rawColSum);
          if (curWidths) applyColumnWidthsToTable(table, curWidths);
          applyWrapperBreakoutStyles(wrapper, targetW, table);
          updateToolbarState(wrapper, "wide", targetW, null, hasColOrder);
          upsertSavedChartLayout({
            id: liveChartId,
            kind: "table",
            widthMode: "wide",
            blockWidthPx: targetW,
            ...(curWidths ? { colWidthsPx: curWidths } : {}),
            ...(hasColOrder && prev?.colOrder ? { colOrder: prev.colOrder } : {}),
            updatedAt: new Date().toISOString(),
          });
          recordReceipt({ action: "preset", kind: "table", chartId: liveChartId, detail: `wide ${targetW}px` });
        }
      },
      async (ev) => {
        const liveChartId = table.getAttribute(TABLE_ORIG_ID_ATTR) || chartId;
        const formatOverride = ev.shiftKey ? "tsv" : ev.altKey ? "dual-mime" : undefined;
        const res = await copyTableElement(table, {
          formatOverride,
          trigger: "table-copy-button",
          doc,
          win: doc.defaultView ?? undefined,
        });
        if (res.ok) {
          recordReceipt({
            action: "copy",
            kind: "table",
            chartId: liveChartId,
            detail: `${res.formatUsed} (${res.rowCount} rows)`,
          });
        }
        return res.ok;
      },
    );

    const leftHandle = markUiElement(doc.createElement("div"));
    leftHandle.className = "paseo-chart-edge-handle";
    leftHandle.setAttribute("data-paseo-chart-handle", "left");
    attachEdgeDragBehavior(leftHandle, "left", wrapper, "table", chartId, table);

    const rightHandle = markUiElement(doc.createElement("div"));
    rightHandle.className = "paseo-chart-edge-handle";
    rightHandle.setAttribute("data-paseo-chart-handle", "right");
    attachEdgeDragBehavior(rightHandle, "right", wrapper, "table", chartId, table);

    overlay.appendChild(toolbar);
    overlay.appendChild(leftHandle);
    overlay.appendChild(rightHandle);
    wrapper.insertBefore(overlay, wrapper.firstChild);

    listenDom(wrapper, "mouseenter", () => updateBlockHeightVar(wrapper));
  }

  const copyBtn = wrapper.querySelector<HTMLElement>(
    `:scope .paseo-chart-toolbar[${UI_ATTR}="true"] [data-chart-action="copy"]`,
  );
  if (copyBtn) {
    const showCopy = readSmartCopyPreferences().markdownCopyButtonsEnabled;
    copyBtn.style.display = showCopy ? "inline-flex" : "none";
    const copyDivider = copyBtn.nextElementSibling as HTMLElement | null;
    if (copyDivider?.classList.contains("paseo-chart-toolbar-divider")) {
      copyDivider.style.display = showCopy ? "inline-block" : "none";
    }
  }

  attachColumnHandlesToTable(wrapper, table, chartId);
  attachColumnReorderToTable(wrapper, table);
  if (!isDraggingNow) {
    applySavedLayoutToTable(wrapper, table, chartId);
  }
}

function enhanceMermaidViewport(viewport: HTMLElement): void {
  if (!currentPrefs.enabled || isExcludedContainer(viewport)) return;
  const doc = viewport.ownerDocument;
  // Wait until Mermaid diagram is actually visible (not hidden opacity:0 source fallback)
  let csOpacity = "1";
  try {
    csOpacity = doc.defaultView?.getComputedStyle?.(viewport)?.opacity ?? "1";
  } catch {
    csOpacity = "1";
  }
  if (csOpacity === "0") {
    if (!pendingMermaidObservers.has(viewport) && typeof ResizeObserver === "function") {
      pendingMermaidObservers.add(viewport);
      const ro = new ResizeObserver(() => {
        try {
          if ((doc.defaultView?.getComputedStyle?.(viewport)?.opacity ?? "1") !== "0") {
            ro.disconnect();
            enhanceMermaidViewport(viewport);
          }
        } catch {
          ro.disconnect();
        }
      });
      ro.observe(viewport);
    }
    return;
  }

  const chartId = deriveMermaidFingerprint(viewport);
  const alreadyMounted = viewport.getAttribute(CHART_ID_ATTR) === chartId &&
    Boolean(viewport.querySelector(`:scope > .paseo-chart-toolbar[${UI_ATTR}="true"]`));

  viewport.setAttribute(CHART_ID_ATTR, chartId);
  viewport.setAttribute(CHART_KIND_ATTR, "mermaid");

  if (!alreadyMounted) {
    viewport.querySelectorAll(`:scope > [${UI_ATTR}="true"]`).forEach((n) => n.remove());

    const toolbar = createToolbarElement(doc, "mermaid", (action) => {
      const metrics = measureContextMetrics(viewport);
      const prev = getSavedChartLayout(chartId);
      if (action === "reset") {
        deleteSavedChartLayout(chartId);
        applyWrapperBreakoutStyles(viewport, null);
        viewport.style.removeProperty("height");
        updateDynamicChartRule(viewport.ownerDocument, chartId, { height: null });
        updateToolbarState(viewport, "auto", null, null);
        recordReceipt({ action: "reset", kind: "mermaid", chartId, detail: "reset to auto" });
        return;
      }
      if (action === "fit") {
        applyWrapperBreakoutStyles(viewport, metrics.columnWidthPx);
        updateToolbarState(viewport, "fit", metrics.columnWidthPx, prev?.heightPx ?? null);
        upsertSavedChartLayout({
          id: chartId,
          kind: "mermaid",
          widthMode: "fit",
          blockWidthPx: metrics.columnWidthPx,
          ...(prev?.heightPx ? { heightPx: prev.heightPx } : {}),
          updatedAt: new Date().toISOString(),
        });
        recordReceipt({ action: "preset", kind: "mermaid", chartId, detail: `fit ${metrics.columnWidthPx}px` });
        return;
      }
      if (action === "wide") {
        const targetW = computeWideTargetWidth({
          columnWidthPx: metrics.columnWidthPx,
          paneWidthPx: metrics.paneWidthPx,
          maxBreakoutWidthPx: currentPrefs.maxBreakoutWidthPx,
        });
        applyWrapperBreakoutStyles(viewport, targetW);
        updateToolbarState(viewport, "wide", targetW, prev?.heightPx ?? null);
        upsertSavedChartLayout({
          id: chartId,
          kind: "mermaid",
          widthMode: "wide",
          blockWidthPx: targetW,
          ...(prev?.heightPx ? { heightPx: prev.heightPx } : {}),
          updatedAt: new Date().toISOString(),
        });
        recordReceipt({ action: "preset", kind: "mermaid", chartId, detail: `wide ${targetW}px` });
      }
    });

    const leftHandle = markUiElement(doc.createElement("div"));
    leftHandle.className = "paseo-chart-edge-handle";
    leftHandle.setAttribute("data-paseo-chart-handle", "left");
    attachEdgeDragBehavior(leftHandle, "left", viewport, "mermaid", chartId);

    const rightHandle = markUiElement(doc.createElement("div"));
    rightHandle.className = "paseo-chart-edge-handle";
    rightHandle.setAttribute("data-paseo-chart-handle", "right");
    attachEdgeDragBehavior(rightHandle, "right", viewport, "mermaid", chartId);

    const bottomHandle = markUiElement(doc.createElement("div"));
    bottomHandle.className = "paseo-chart-bottom-handle";
    bottomHandle.setAttribute("data-paseo-chart-handle", "bottom");
    attachMermaidHeightDragBehavior(bottomHandle, viewport, chartId);

    viewport.appendChild(toolbar);
    viewport.appendChild(leftHandle);
    viewport.appendChild(rightHandle);
    viewport.appendChild(bottomHandle);
  }

  if (!isDraggingNow) {
    applySavedLayoutToMermaid(viewport, chartId);
  }
}

function resetAllChartStylesInDom(doc: Document): void {
  dynamicChartRules.clear();
  flushDynamicChartStyleSheet(doc);
  for (const table of Array.from(doc.querySelectorAll<HTMLTableElement>(`table[${TABLE_COL_ORDER_ATTR}]`))) {
    restoreOriginalDomColumnOrder(table);
  }
  for (const table of Array.from(doc.querySelectorAll<HTMLTableElement>(`table[${TABLE_RESIZED_ATTR}]`))) {
    clearCustomColumnWidthsFromTable(table);
  }
  for (const wrapper of Array.from(doc.querySelectorAll<HTMLElement>(`[${CHART_KIND_ATTR}]`))) {
    applyWrapperBreakoutStyles(wrapper, null);
    if (wrapper.getAttribute(CHART_KIND_ATTR) === "mermaid") {
      wrapper.style.removeProperty("height");
    }
    updateToolbarState(wrapper, "auto", null, null, false);
  }
}

function teardownAllChartHandlesInDom(doc: Document): void {
  isDraggingNow = false;
  for (const fn of Array.from(registeredDomCleanups)) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
  registeredDomCleanups.clear();
  resetAllChartStylesInDom(doc);
  for (const ui of Array.from(doc.querySelectorAll(`[${UI_ATTR}="true"]`))) {
    ui.remove();
  }
  for (const th of Array.from(doc.querySelectorAll<HTMLElement>(`[${TH_REORDERABLE_ATTR}]`))) {
    th.removeAttribute(TH_REORDERABLE_ATTR);
  }
  for (const th of Array.from(doc.querySelectorAll<HTMLElement>(`[${TH_REORDER_BOUND_ATTR}]`))) {
    th.removeAttribute(TH_REORDER_BOUND_ATTR);
  }
  for (const tbl of Array.from(doc.querySelectorAll<HTMLElement>(`table[${TABLE_ORIG_ID_ATTR}]`))) {
    tbl.removeAttribute(TABLE_ORIG_ID_ATTR);
    tbl.removeAttribute(TABLE_ORIG_HEADERS_ATTR);
  }
  for (const wrapper of Array.from(doc.querySelectorAll<HTMLElement>(`[${CHART_KIND_ATTR}]`))) {
    wrapper.removeAttribute(CHART_KIND_ATTR);
    wrapper.removeAttribute(CHART_ID_ATTR);
    wrapper.removeAttribute(CHART_MODE_ATTR);
    wrapper.removeAttribute(WRAPPER_REORDERING_ATTR);
  }
  doc.body?.removeAttribute(BODY_COL_DRAGGING_ATTR);
}

export function scanAndEnhanceChartWidths(root?: ParentNode | null): {
  tablesEnhanced: number;
  mermaidsEnhanced: number;
} {
  const doc =
    root && "ownerDocument" in root && root.ownerDocument
      ? root.ownerDocument
      : typeof document !== "undefined"
        ? document
        : null;
  const queryRoot = root ?? doc;
  if (!doc || !queryRoot) {
    return { tablesEnhanced: 0, mermaidsEnhanced: 0 };
  }

  injectChartWidthStyles(doc);

  const tables = Array.from(
    queryRoot.querySelectorAll<HTMLTableElement>(
      '.enrm-text table, [data-testid="markdown-preview-frame"] table',
    ),
  );
  let tCount = 0;
  for (const table of tables) {
    if (isExcludedContainer(table)) continue;
    enhanceTableWrapper(table);
    tCount++;
  }

  const mermaids = Array.from(
    queryRoot.querySelectorAll<HTMLElement>('[data-testid="mermaid-viewport"]'),
  );
  let mCount = 0;
  for (const vp of mermaids) {
    if (isExcludedContainer(vp)) continue;
    enhanceMermaidViewport(vp);
    mCount++;
  }

  tablesEnhancedCount = tCount;
  mermaidsEnhancedCount = mCount;
  return { tablesEnhanced: tCount, mermaidsEnhanced: mCount };
}

export function runChartWidthSelfTest(): ChartWidthSelfTestResult {
  const fp1 = computeChartFingerprint("table", "Rank|Name|Sales|Amount", 4);
  const fp2 = computeChartFingerprint("table", "Rank |  Name | Sales | Amount", 4);
  const fingerprintStable = fp1 === fp2 && fp1.startsWith("table:4:");

  const wideGeo = computeBreakoutGeometry({
    desiredWidthPx: 1080,
    columnWidthPx: 820,
    paneLeftPx: 260,
    paneRightPx: 1440,
    colLeftPx: 440,
    colRightPx: 1260,
  });
  const breakoutSymmetric =
    wideGeo.frameWidthPx === 1080 &&
    wideGeo.marginLeftPx === -130 &&
    wideGeo.marginRightPx === -130 &&
    !wideGeo.overflowsPane;

  const narrowGeo = computeBreakoutGeometry({
    desiredWidthPx: 920,
    columnWidthPx: 520,
    paneLeftPx: 260,
    paneRightPx: 804,
    colLeftPx: 272,
    colRightPx: 792,
  });
  const narrowPaneScrollSafe =
    narrowGeo.frameWidthPx <= 520 &&
    narrowGeo.overflowsPane &&
    narrowGeo.innerWidthPx === 920;

  const colDelta = computeColumnResizeDelta({
    colWidthsPx: [80, 180, 90, 110],
    colIndex: 1,
    deltaX: 60,
  });
  const columnDeltaExact =
    colDelta.nextColWidthsPx[1] === 240 && colDelta.nextTotalWidthPx === 520;

  const dropRes = computeColumnDropTarget({
    colRects: [
      { left: 0, right: 100 },
      { left: 100, right: 200 },
      { left: 200, right: 300 },
      { left: 300, right: 400 },
    ],
    fromIndex: 1,
    pointerX: 360,
  });
  const autoScrollRight = computeHorizontalDragAutoScrollDelta({
    pointerX: 792,
    containerLeft: 0,
    containerRight: 800,
    scrollLeft: 0,
    scrollWidth: 1400,
    clientWidth: 800,
  });
  const autoScrollLeft = computeHorizontalDragAutoScrollDelta({
    pointerX: 8,
    containerLeft: 0,
    containerRight: 800,
    scrollLeft: 220,
    scrollWidth: 1400,
    clientWidth: 800,
  });
  const autoScrollMid = computeHorizontalDragAutoScrollDelta({
    pointerX: 400,
    containerLeft: 0,
    containerRight: 800,
    scrollLeft: 220,
    scrollWidth: 1400,
    clientWidth: 800,
  });
  const mdReorderRes = reorderMarkdownTableInDocument(
    "| A | B | C | D |\n| :--- | :---: | ---: | --- |\n| 1 | 2 | 3 | 4 |\n",
    { columnOrder: moveColumnOrder(4, 1, 3) },
  );
  let colReorderVerified =
    dropRes.changed &&
    dropRes.toIndex === 3 &&
    autoScrollRight > 0 &&
    autoScrollLeft < 0 &&
    autoScrollMid === 0 &&
    mdReorderRes.ok &&
    mdReorderRes.nextHeaders.join("|") === "A|C|D|B";

  let domHandlesMounted = false;
  let toolbarOutsideTable = false;
  if (typeof document !== "undefined" && document.createElement) {
    try {
      injectChartWidthStyles(document);
      const styleText = document.getElementById(STYLE_ELEMENT_ID)?.textContent ?? "";
      const hasTopGutterRule =
        styleText.includes("padding-top: var(--paseo-table-toolbar-offset") &&
        styleText.includes(`[${CHART_KIND_ATTR}="table"] .paseo-chart-toolbar`) &&
        styleText.includes("top: auto;") &&
        styleText.includes("bottom: 5px;");
      toolbarOutsideTable = hasTopGutterRule;

      const host = document.createElement("div");
      host.className = "enrm-text";
      const wrap = document.createElement("div");
      const tbl = document.createElement("table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (const title of ["Rank", "Item", "Sales", "Link"]) {
        const th = document.createElement("th");
        th.textContent = title;
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      const tbody = document.createElement("tbody");
      const btr = document.createElement("tr");
      for (const val of ["1", "Binding", "120", "View"]) {
        const td = document.createElement("td");
        td.textContent = val;
        btr.appendChild(td);
      }
      tbody.appendChild(btr);
      tbl.appendChild(thead);
      tbl.appendChild(tbody);
      wrap.appendChild(tbl);
      host.appendChild(wrap);
      enhanceTableWrapper(tbl);
      const handles = host.querySelectorAll(".paseo-chart-col-handle, .paseo-chart-edge-handle");
      const grips = host.querySelectorAll(".paseo-table-col-grip");
      domHandlesMounted =
        handles.length >= 5 &&
        (!currentPrefs.columnReorderEnabled || grips.length === 4) &&
        Boolean(wrap.style.getPropertyValue("--paseo-chart-table-h"));

      const step = moveColumnOrder(4, 0, 2);
      const moved = reorderDomTableColumns(tbl, step);
      const afterHeaders = getTableHeaderCells(tbl).map((h) => h.textContent);
      const inv = invertColumnOrder(step);
      reorderDomTableColumns(tbl, inv);
      const restoredHeaders = getTableHeaderCells(tbl).map((h) => h.textContent);
      colReorderVerified =
        colReorderVerified &&
        moved &&
        afterHeaders.join("|") === "Item|Sales|Rank|Link" &&
        restoredHeaders.join("|") === "Rank|Item|Sales|Link";
    } catch {
      domHandlesMounted = false;
      toolbarOutsideTable = false;
    }
  } else {
    domHandlesMounted = true;
    toolbarOutsideTable = true;
  }

  const ok =
    fingerprintStable &&
    breakoutSymmetric &&
    narrowPaneScrollSafe &&
    columnDeltaExact &&
    colReorderVerified &&
    domHandlesMounted &&
    toolbarOutsideTable;

  const zh = currentLang() === "zh";
  const summary = ok
    ? zh
      ? "图表宽度与表头拖拽自检通过：指纹稳定、工具栏外置表格上方零遮挡、对称破框扩宽、窄分栏滚动、列宽调整与表头拖拽换序均正常。"
      : "Chart width & column reorder self-test passed: fingerprints, non-overlapping external table toolbar, breakout, column resize, and header drag-and-drop verified."
    : zh
      ? `图表宽度与表头拖拽自检异常：fp=${fingerprintStable}, breakout=${breakoutSymmetric}, narrow=${narrowPaneScrollSafe}, col=${columnDeltaExact}, reorder=${colReorderVerified}, dom=${domHandlesMounted}, toolbarOut=${toolbarOutsideTable}`
      : `Chart width self-test failed: fp=${fingerprintStable}, breakout=${breakoutSymmetric}, narrow=${narrowPaneScrollSafe}, col=${columnDeltaExact}, reorder=${colReorderVerified}, dom=${domHandlesMounted}, toolbarOut=${toolbarOutsideTable}`;

  recordReceipt({
    action: "self-test",
    kind: "system",
    chartId: "self-test",
    detail: summary.slice(0, 100),
  });

  return {
    ok,
    fingerprintStable,
    breakoutSymmetric,
    narrowPaneScrollSafe,
    columnDeltaExact,
    colReorderVerified,
    domHandlesMounted,
    toolbarOutsideTable,
    summary,
  };
}

export function installChartWidthEnhancer(options?: {
  getLocale?: () => string;
  onReorderPreviewTable?: ReorderPreviewTableHandler;
}): () => void {
  if (options?.getLocale) {
    getLocaleFn = options.getLocale;
  }
  if (options?.onReorderPreviewTable) {
    onReorderPreviewTableFn = options.onReorderPreviewTable;
  }
  readChartWidthPreferences();
  loadSavedChartLayouts();

  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {
      onReorderPreviewTableFn = null;
    };
  }

  injectChartWidthStyles(document);
  scanAndEnhanceChartWidths(document);

  let resizeRaf: number | null = null;
  const onResize = () => {
    if (!currentPrefs.enabled && !currentPrefs.columnReorderEnabled) return;
    if (resizeRaf !== null) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = null;
      scanAndEnhanceChartWidths(document);
    });
  };
  window.addEventListener("resize", onResize);

  const g = globalThis as Record<string, unknown>;
  g.__paseoFinderChartWidth = {
    status: () => getChartWidthStatus(),
    prefs: () => ({ ...currentPrefs }),
    setPrefs: (next: Partial<ChartWidthPreferences>) => syncChartWidthPreferences(next),
    scan: () => scanAndEnhanceChartWidths(document),
    reorderColumn: (table: HTMLTableElement, fromIndex: number, toIndex: number) =>
      performTableColumnReorder(table, fromIndex, toIndex),
    clearSavedLayouts: () => clearSavedChartLayouts(document),
    selfTest: () => runChartWidthSelfTest(),
  };

  return () => {
    window.removeEventListener("resize", onResize);
    if (resizeRaf !== null) {
      window.cancelAnimationFrame(resizeRaf);
      resizeRaf = null;
    }
    teardownAllChartHandlesInDom(document);
    onReorderPreviewTableFn = null;
    delete g.__paseoFinderChartWidth;
  };
}
