export type ChartKind = "table" | "mermaid";

export type ChartWidthMode = "auto" | "fit" | "wide" | "custom";

export type DefaultChartWidthMode = "auto" | "wide";

export interface ChartWidthPreferences {
  enabled: boolean;
  antiCrushWideTables: boolean;
  columnReorderEnabled: boolean;
  defaultWidthMode: DefaultChartWidthMode;
  maxBreakoutWidthPx: number;
}

export const DEFAULT_CHART_WIDTH_PREFS: ChartWidthPreferences = {
  enabled: true,
  antiCrushWideTables: true,
  columnReorderEnabled: true,
  defaultWidthMode: "auto",
  maxBreakoutWidthPx: 1480,
};

export interface ChartLayoutRecord {
  id: string;
  kind: ChartKind;
  widthMode: ChartWidthMode;
  blockWidthPx?: number;
  colWidthsPx?: number[];
  colOrder?: number[];
  heightPx?: number;
  updatedAt: string;
}

export interface BreakoutGeometryInput {
  desiredWidthPx: number;
  columnWidthPx: number;
  paneLeftPx: number;
  paneRightPx: number;
  colLeftPx: number;
  colRightPx: number;
  gutterPaddingPx?: number;
  minWidthPx?: number;
  maxBreakoutWidthPx?: number;
}

export interface BreakoutGeometryResult {
  frameWidthPx: number;
  innerWidthPx: number;
  marginLeftPx: number;
  marginRightPx: number;
  centered: boolean;
  overflowsPane: boolean;
  availablePaneWidthPx: number;
}

export const MIN_CHART_BLOCK_WIDTH_PX = 240;
export const MIN_TABLE_COL_WIDTH_PX = 44;
export const MAX_TABLE_COL_WIDTH_PX = 960;
export const MIN_MERMAID_HEIGHT_PX = 120;
export const MAX_MERMAID_HEIGHT_PX = 1200;
export const MAX_SAVED_CHART_LAYOUTS = 400;

/**
 * Deterministic 32-bit FNV-1a hash so re-mounted virtualized chat bubbles or
 * reloaded Markdown previews recover their exact dragged widths.
 */
export function fnv1aHash32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function normalizeFingerprintText(raw: string, maxChars = 400): string {
  return raw.replace(/\s*\|\s*/g, "|").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

export function computeChartFingerprint(
  kind: ChartKind,
  signatureText: string,
  columnCount?: number,
): string {
  const normalized = normalizeFingerprintText(signatureText);
  const hash = fnv1aHash32(`${kind}:${columnCount ?? 0}:${normalized}`);
  if (kind === "table") {
    return `table:${Math.max(1, columnCount ?? 1)}:${hash}`;
  }
  return `mermaid:${hash}`;
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(min, value));
}

/**
 * Computes Notion-style symmetric breakout geometry inside a centered reading
 * column (`maxWidth: contentMaxWidth`) bounded by the enclosing pane/viewport.
 *
 * - When `desiredWidthPx < columnWidthPx`: centers the shrunk chart cleanly.
 * - When `columnWidthPx <= desiredWidthPx <= availablePaneWidth`: breaks out
 *   symmetrically into left/right margins without clipping past the pane.
 * - When `desiredWidthPx > availablePaneWidth` (split pane / mobile): expands
 *   the wrapper to `availablePaneWidth` and preserves `innerWidthPx` for smooth
 *   horizontal scrolling rather than crushing columns vertically.
 */
export function computeBreakoutGeometry(
  input: BreakoutGeometryInput,
): BreakoutGeometryResult {
  const gutter = Math.max(0, input.gutterPaddingPx ?? 12);
  const minW = Math.max(120, input.minWidthPx ?? MIN_CHART_BLOCK_WIDTH_PX);
  const maxBreakout = Math.max(
    minW,
    input.maxBreakoutWidthPx ?? DEFAULT_CHART_WIDTH_PREFS.maxBreakoutWidthPx,
  );
  const colW = Math.max(minW, Math.round(input.columnWidthPx));
  const paneW = Math.max(colW, Math.round(input.paneRightPx - input.paneLeftPx));

  const availLeft = Math.max(0, Math.floor(input.colLeftPx - input.paneLeftPx - gutter));
  const availRight = Math.max(0, Math.floor(input.paneRightPx - input.colRightPx - gutter));
  const maxPaneExpandW = Math.min(maxBreakout, colW + availLeft + availRight, Math.max(colW, paneW - gutter * 2));

  const desired = Math.round(clampNumber(input.desiredWidthPx, minW, maxBreakout));

  if (desired < colW) {
    return {
      frameWidthPx: desired,
      innerWidthPx: desired,
      marginLeftPx: 0,
      marginRightPx: 0,
      centered: true,
      overflowsPane: false,
      availablePaneWidthPx: maxPaneExpandW,
    };
  }

  const frameWidthPx = Math.min(desired, maxPaneExpandW);
  const extra = Math.max(0, frameWidthPx - colW);

  let shiftLeft = Math.min(extra / 2, availLeft);
  let shiftRight = Math.min(extra - shiftLeft, availRight);
  if (shiftLeft + shiftRight < extra) {
    const deficit = extra - (shiftLeft + shiftRight);
    const extraLeft = Math.min(deficit, availLeft - shiftLeft);
    shiftLeft += extraLeft;
    const rem = deficit - extraLeft;
    if (rem > 0) {
      shiftRight += Math.min(rem, availRight - shiftRight);
    }
  }

  return {
    frameWidthPx: Math.round(frameWidthPx),
    innerWidthPx: Math.round(desired),
    marginLeftPx: -Math.round(shiftLeft),
    marginRightPx: -Math.round(shiftRight),
    centered: false,
    overflowsPane: desired > frameWidthPx + 1,
    availablePaneWidthPx: Math.round(maxPaneExpandW),
  };
}

export function computeWideTargetWidth(params: {
  columnWidthPx: number;
  paneWidthPx: number;
  naturalContentWidthPx?: number;
  gutterPaddingPx?: number;
  maxBreakoutWidthPx?: number;
}): number {
  const gutter = Math.max(0, params.gutterPaddingPx ?? 16);
  const maxBreakout = Math.max(
    params.columnWidthPx,
    params.maxBreakoutWidthPx ?? DEFAULT_CHART_WIDTH_PREFS.maxBreakoutWidthPx,
  );
  const paneTarget = Math.max(params.columnWidthPx, Math.round(params.paneWidthPx - gutter * 2));
  const naturalTarget = Math.round(params.naturalContentWidthPx ?? 0);
  const boundedNatural = Math.min(naturalTarget, Math.max(paneTarget, 980));
  const chosen = Math.max(paneTarget, boundedNatural);
  return Math.round(clampNumber(chosen, params.columnWidthPx, maxBreakout));
}

export function computeColumnResizeDelta(params: {
  colWidthsPx: number[];
  colIndex: number;
  deltaX: number;
  minColWidthPx?: number;
  maxColWidthPx?: number;
}): {
  nextColWidthsPx: number[];
  nextTotalWidthPx: number;
} {
  const minCol = Math.max(28, params.minColWidthPx ?? MIN_TABLE_COL_WIDTH_PX);
  const maxCol = Math.max(minCol, params.maxColWidthPx ?? MAX_TABLE_COL_WIDTH_PX);
  const next = params.colWidthsPx.map((w) =>
    Math.round(clampNumber(w, minCol, maxCol)),
  );
  if (params.colIndex >= 0 && params.colIndex < next.length) {
    const base = next[params.colIndex]!;
    next[params.colIndex] = Math.round(clampNumber(base + params.deltaX, minCol, maxCol));
  }
  const total = next.reduce((acc, w) => acc + w, 0);
  return {
    nextColWidthsPx: next,
    nextTotalWidthPx: Math.round(total),
  };
}

export function scaleColumnWidthsProportionally(
  colWidthsPx: number[],
  targetTotalWidthPx: number,
  minColWidthPx = MIN_TABLE_COL_WIDTH_PX,
): number[] {
  if (colWidthsPx.length === 0) return [];
  const clean = colWidthsPx.map((w) => Math.max(minColWidthPx, Math.round(w)));
  const currentSum = clean.reduce((a, b) => a + b, 0);
  if (currentSum <= 0) return clean;
  const target = Math.max(minColWidthPx * clean.length, Math.round(targetTotalWidthPx));
  const ratio = target / currentSum;
  const scaled = clean.map((w) => Math.max(minColWidthPx, Math.round(w * ratio)));
  const scaledSum = scaled.reduce((a, b) => a + b, 0);
  const diff = target - scaledSum;
  if (diff !== 0 && scaled.length > 0) {
    const lastIdx = scaled.length - 1;
    scaled[lastIdx] = Math.max(minColWidthPx, (scaled[lastIdx] ?? minColWidthPx) + diff);
  }
  return scaled;
}

export function computeSmartColumnAutoWidth(params: {
  measuredContentWidthPx?: number;
  headerTextLength: number;
  maxCellTextLength: number;
  hasUrlOrCode?: boolean;
}): number {
  if (
    typeof params.measuredContentWidthPx === "number" &&
    Number.isFinite(params.measuredContentWidthPx) &&
    params.measuredContentWidthPx > 0
  ) {
    return Math.round(clampNumber(params.measuredContentWidthPx + 22, 56, 460));
  }
  const effectiveChars = Math.max(params.headerTextLength, Math.min(36, params.maxCellTextLength));
  const pxPerChar = params.hasUrlOrCode ? 8.5 : 11;
  return Math.round(clampNumber(effectiveChars * pxPerChar + 28, 56, 380));
}

export function computeHandleDragWidth(params: {
  startWidthPx: number;
  side: "left" | "right";
  deltaX: number;
  columnWidthPx: number;
  availLeftGutterPx: number;
  availRightGutterPx: number;
  minWidthPx?: number;
  maxBreakoutWidthPx?: number;
}): number {
  const minW = Math.max(120, params.minWidthPx ?? MIN_CHART_BLOCK_WIDTH_PX);
  const maxW = Math.max(minW, params.maxBreakoutWidthPx ?? DEFAULT_CHART_WIDTH_PREFS.maxBreakoutWidthPx);
  const signedDelta = params.side === "right" ? params.deltaX : -params.deltaX;
  const symmetricCapacity =
    params.columnWidthPx + Math.min(params.availLeftGutterPx, params.availRightGutterPx) * 2;
  const canMoveSymmetrically =
    params.availLeftGutterPx > 2 &&
    params.availRightGutterPx > 2 &&
    params.startWidthPx <= symmetricCapacity + 2;
  const multiplier = canMoveSymmetrically ? 2 : 1;
  return Math.round(clampNumber(params.startWidthPx + signedDelta * multiplier, minW, maxW));
}

export function pruneChartLayoutMap(
  map: Record<string, ChartLayoutRecord>,
  maxEntries = MAX_SAVED_CHART_LAYOUTS,
): Record<string, ChartLayoutRecord> {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) return map;
  entries.sort((a, b) => {
    const ta = Date.parse(a[1]?.updatedAt ?? "") || 0;
    const tb = Date.parse(b[1]?.updatedAt ?? "") || 0;
    return tb - ta;
  });
  const kept: Record<string, ChartLayoutRecord> = {};
  for (const [key, val] of entries.slice(0, maxEntries)) {
    kept[key] = val;
  }
  return kept;
}

export interface ColumnDropTargetInput {
  colRects: ReadonlyArray<{ left: number; right: number }>;
  fromIndex: number;
  pointerX: number;
}

export interface ColumnDropTargetResult {
  dropSlot: number;
  toIndex: number;
  indicatorLeftPx: number;
  changed: boolean;
}

/**
 * Computes the insertion slot (0..N), target column index (`toIndex`), and
 * vertical insertion guide X coordinate while dragging table column `fromIndex`.
 * Dropping immediately before or after `fromIndex` (`rawSlot === fromIndex` or
 * `fromIndex + 1`) is treated as a no-op so hovering the source column never
 * triggers accidental swaps.
 */
export function computeColumnDropTarget(
  input: ColumnDropTargetInput,
): ColumnDropTargetResult {
  const n = input.colRects.length;
  if (n < 2 || input.fromIndex < 0 || input.fromIndex >= n) {
    return {
      dropSlot: Math.max(0, input.fromIndex),
      toIndex: Math.max(0, input.fromIndex),
      indicatorLeftPx: input.colRects[0]?.left ?? 0,
      changed: false,
    };
  }

  let rawSlot = n;
  for (let i = 0; i < n; i++) {
    const rect = input.colRects[i]!;
    const mid = (rect.left + rect.right) / 2;
    if (input.pointerX < mid) {
      rawSlot = i;
      break;
    }
  }

  if (rawSlot === input.fromIndex || rawSlot === input.fromIndex + 1) {
    return {
      dropSlot: rawSlot,
      toIndex: input.fromIndex,
      indicatorLeftPx: input.colRects[input.fromIndex]!.left,
      changed: false,
    };
  }

  if (rawSlot < input.fromIndex) {
    return {
      dropSlot: rawSlot,
      toIndex: rawSlot,
      indicatorLeftPx: input.colRects[rawSlot]!.left,
      changed: true,
    };
  }

  return {
    dropSlot: rawSlot,
    toIndex: rawSlot - 1,
    indicatorLeftPx: input.colRects[rawSlot - 1]!.right,
    changed: true,
  };
}

export interface HorizontalDragAutoScrollInput {
  pointerX: number;
  containerLeft: number;
  containerRight: number;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  edgeZonePx?: number;
  maxStepPx?: number;
}

/**
 * Computes the horizontal scrollLeft step (in px) while dragging a column
 * header near the left/right edges of an overflowing `overflow-x: auto` table
 * wrapper so off-screen/clipped columns can be reached and reordered freely.
 */
export function computeHorizontalDragAutoScrollDelta(
  input: HorizontalDragAutoScrollInput,
): number {
  const maxScroll = Math.max(0, input.scrollWidth - input.clientWidth);
  if (!Number.isFinite(maxScroll) || maxScroll <= 1) return 0;

  const containerWidth = Math.max(1, input.containerRight - input.containerLeft);
  const edgeZone = Math.min(
    Math.max(16, input.edgeZonePx ?? 56),
    Math.max(16, containerWidth * 0.28),
  );
  const maxStep = Math.max(4, input.maxStepPx ?? 34);
  const curScroll = clampNumber(input.scrollLeft, 0, maxScroll);

  if (input.pointerX <= input.containerLeft + edgeZone && curScroll > 0.5) {
    const depth = input.containerLeft + edgeZone - input.pointerX;
    const ratio = clampNumber(depth / edgeZone, 0.14, 1.75);
    const step = Math.max(4, Math.round(ratio * maxStep));
    return -Math.min(Math.ceil(curScroll), step);
  }

  if (input.pointerX >= input.containerRight - edgeZone && maxScroll - curScroll > 0.5) {
    const remaining = Math.max(0, Math.ceil(maxScroll - curScroll));
    if (remaining <= 0) return 0;
    const depth = input.pointerX - (input.containerRight - edgeZone);
    const ratio = clampNumber(depth / edgeZone, 0.14, 1.75);
    const step = Math.max(4, Math.round(ratio * maxStep));
    return Math.min(remaining, step);
  }

  return 0;
}

/**
 * Returns the inverse permutation of `columnOrder` (`inv[columnOrder[i]] = i`)
 * so a reordered DOM table can be restored cleanly back to its original order.
 */
export function invertColumnOrder(columnOrder: readonly number[]): number[] {
  const n = columnOrder.length;
  const inv = Array.from({ length: n }, (_, i) => i);
  const seen = new Set<number>();
  for (let i = 0; i < n; i++) {
    const src = columnOrder[i]!;
    if (!Number.isInteger(src) || src < 0 || src >= n || seen.has(src)) {
      return Array.from({ length: n }, (_, idx) => idx);
    }
    seen.add(src);
    inv[src] = i;
  }
  return inv;
}
