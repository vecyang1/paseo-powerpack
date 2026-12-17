/**
 * Deterministic GFM Markdown table scanner, locator, and column-permutation engine.
 *
 * Preserves:
 * - Escaped pipes (`\|`), inline code spans (`` `a | b` ``, ```` ``a | b`` ````), and math (`$|x|$`)
 * - Delimiter row column alignments (`:---`, `:---:`, `---:`, `---`) moving with their columns
 * - Leading indentation & blockquote prefixes (`> | a | b |`)
 * - Leading/trailing pipe style (`| a | b |` vs `a | b`) and line endings (`\n` vs `\r\n`)
 * - Short rows (padded safely) and extra trailing cells beyond header count
 * - YAML front-matter (`---`) and fenced code blocks (` ``` ` / `~~~`) skipped cleanly
 */

export interface ParsedTableRow {
  rawLine: string;
  prefix: string;
  hasLeadingPipe: boolean;
  hasTrailingPipe: boolean;
  cells: string[];
}

export interface ParsedMarkdownTable {
  tableIndex: number;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  lineSeparator: "\n" | "\r\n";
  rawMarkdown: string;
  columnCount: number;
  headerRow: ParsedTableRow;
  delimiterRow: ParsedTableRow;
  bodyRows: ParsedTableRow[];
  normalizedHeaders: string[];
  normalizedFirstBodyRow: string[];
}

export interface TableLocateSelector {
  tableIndex?: number;
  expectedHeaders?: readonly string[];
  firstRowCells?: readonly string[];
  columnCount: number;
}

export interface ReorderDocumentTableInput {
  tableIndex?: number;
  expectedHeaders?: readonly string[];
  firstRowCells?: readonly string[];
  columnOrder: readonly number[];
}

export type ReorderDocumentTableResult =
  | {
      ok: true;
      updatedMarkdown: string;
      changed: boolean;
      tableIndex: number;
      startLine: number;
      endLine: number;
      previousHeaders: string[];
      nextHeaders: string[];
      previewTableMarkdown: string;
    }
  | {
      ok: false;
      error: string;
    };

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

/**
 * Splits a single GFM table line into unescaped cells outside inline code spans.
 * Returns `null` if the line contains no unescaped top-level pipe character.
 */
export function splitGfmTableRow(rawLine: string): ParsedTableRow | null {
  const line = rawLine.replace(/\r$/, "");
  const prefixMatch = line.match(/^(\s*(?:>\s*)*)/);
  const prefix = prefixMatch ? prefixMatch[1]! : "";
  const rest = line.slice(prefix.length);
  const trimmedRight = rest.replace(/\s+$/, "");
  if (!trimmedRight) return null;

  const pipeIndices: number[] = [];
  let i = 0;
  while (i < trimmedRight.length) {
    const ch = trimmedRight[i]!;
    if (ch === "`" && !isEscapedAt(trimmedRight, i)) {
      let tickCount = 1;
      while (i + tickCount < trimmedRight.length && trimmedRight[i + tickCount] === "`") {
        tickCount++;
      }
      const fence = "`".repeat(tickCount);
      let closePos = -1;
      let searchFrom = i + tickCount;
      while (searchFrom < trimmedRight.length) {
        const candidate = trimmedRight.indexOf(fence, searchFrom);
        if (candidate === -1) break;
        const afterEnd = candidate + tickCount;
        if (
          trimmedRight[candidate - 1] !== "`" &&
          trimmedRight[afterEnd] !== "`"
        ) {
          closePos = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (closePos !== -1) {
        i = closePos + tickCount;
        continue;
      }
      i += tickCount;
      continue;
    }
    if (ch === "|" && !isEscapedAt(trimmedRight, i)) {
      pipeIndices.push(i);
    }
    i++;
  }

  if (pipeIndices.length === 0) return null;

  const firstNonSpace = trimmedRight.search(/\S/);
  const hasLeadingPipe = firstNonSpace !== -1 && pipeIndices[0] === firstNonSpace;
  const lastNonSpace = trimmedRight.length - 1;
  const hasTrailingPipe =
    pipeIndices.length > (hasLeadingPipe ? 1 : 0) &&
    pipeIndices[pipeIndices.length - 1] === lastNonSpace;

  const startSlice = hasLeadingPipe ? pipeIndices[0]! + 1 : 0;
  const endSlice = hasTrailingPipe ? pipeIndices[pipeIndices.length - 1]! : trimmedRight.length;
  const interiorPipes = pipeIndices.filter((p) => p >= startSlice && p < endSlice);

  const cells: string[] = [];
  let cursor = startSlice;
  for (const pipePos of interiorPipes) {
    cells.push(trimmedRight.slice(cursor, pipePos));
    cursor = pipePos + 1;
  }
  cells.push(trimmedRight.slice(cursor, endSlice));

  return {
    rawLine: line,
    prefix,
    hasLeadingPipe,
    hasTrailingPipe,
    cells,
  };
}

export function isGfmDelimiterCell(cell: string): boolean {
  return /^\s*:?-{1,}:?\s*$/.test(cell);
}

export function isGfmDelimiterRow(row: ParsedTableRow | null, expectedCols?: number): boolean {
  if (!row || row.cells.length === 0) return false;
  if (expectedCols !== undefined && row.cells.length !== expectedCols) return false;
  return row.cells.every(isGfmDelimiterCell);
}

/**
 * Normalizes a raw Markdown table cell into comparable plain text matching DOM `textContent`.
 */
export function normalizeTableCellPlainText(rawCell: string): string {
  return rawCell
    .replace(/\u2028/g, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\\\|/g, "|")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Computes the resulting `columnOrder` (`columnOrder[newPos] = oldPos`) when dragging
 * `fromIndex` to `toIndex`.
 */
export function moveColumnOrder(
  columnCount: number,
  fromIndex: number,
  toIndex: number,
): number[] {
  const n = Math.max(0, Math.trunc(columnCount));
  const order = Array.from({ length: n }, (_, idx) => idx);
  if (
    n < 2 ||
    fromIndex < 0 ||
    fromIndex >= n ||
    toIndex < 0 ||
    toIndex >= n ||
    fromIndex === toIndex
  ) {
    return order;
  }
  const [moved] = order.splice(fromIndex, 1);
  order.splice(toIndex, 0, moved!);
  return order;
}

export function validateColumnOrder(
  columnOrder: readonly number[],
  columnCount: number,
): boolean {
  if (!Array.isArray(columnOrder) || columnOrder.length !== columnCount || columnCount < 1) {
    return false;
  }
  const seen = new Set<number>();
  for (const idx of columnOrder) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= columnCount || seen.has(idx)) {
      return false;
    }
    seen.add(idx);
  }
  return seen.size === columnCount;
}

export function isIdentityColumnOrder(columnOrder: readonly number[]): boolean {
  return columnOrder.every((val, idx) => val === idx);
}

/**
 * Composes two sequential permutations (`first` applied to original, then `second` applied to result).
 */
export function composeColumnOrders(
  firstOrder: readonly number[],
  secondOrder: readonly number[],
): number[] {
  if (firstOrder.length !== secondOrder.length) return [...secondOrder];
  if (!validateColumnOrder(firstOrder, firstOrder.length)) return [...secondOrder];
  if (!validateColumnOrder(secondOrder, secondOrder.length)) return [...firstOrder];
  return secondOrder.map((posInFirst) => firstOrder[posInFirst]!);
}

export function applyColumnOrder<T>(
  items: readonly T[],
  columnOrder: readonly number[],
): T[] {
  if (!validateColumnOrder(columnOrder, items.length)) {
    return [...items];
  }
  return columnOrder.map((oldIdx) => items[oldIdx]!);
}

function serializeTableRow(
  row: ParsedTableRow,
  columnCount: number,
  columnOrder: readonly number[],
  padFactory: (colIdx: number) => string,
): string {
  const paddedCells = Array.from({ length: columnCount }, (_, idx) =>
    idx < row.cells.length ? row.cells[idx]! : padFactory(idx),
  );
  const reordered = columnOrder.map((oldIdx) => paddedCells[oldIdx]!);
  const extraTrailing = row.cells.length > columnCount ? row.cells.slice(columnCount) : [];
  const allCells = [...reordered, ...extraTrailing];
  const lead = row.hasLeadingPipe || (!row.hasLeadingPipe && !row.hasTrailingPipe ? false : row.hasLeadingPipe);
  const headPipe = lead ? "|" : "";
  const tailPipe = row.hasTrailingPipe ? "|" : "";
  return `${row.prefix}${headPipe}${allCells.join("|")}${tailPipe}`;
}

function blockquoteDepth(prefix: string): number {
  return (prefix.match(/>/g) ?? []).length;
}

function parseFenceOpen(rawLine: string): { markerChar: "`" | "~"; markerLen: number; quoteDepth: number } | null {
  const line = rawLine.replace(/\r$/, "");
  const m = line.match(/^(\s*(?:>\s*)*)(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const fence = m[2]!;
  const info = m[3] ?? "";
  const ch = fence[0] as "`" | "~";
  if (ch === "`" && info.includes("`")) return null;
  return {
    markerChar: ch,
    markerLen: fence.length,
    quoteDepth: blockquoteDepth(m[1]!),
  };
}

function isFenceClose(
  rawLine: string,
  openFence: { markerChar: "`" | "~"; markerLen: number; quoteDepth: number },
): boolean {
  const line = rawLine.replace(/\r$/, "");
  const m = line.match(/^(\s*(?:>\s*)*)(`{3,}|~{3,})\s*$/);
  if (!m) return false;
  const fence = m[2]!;
  return (
    fence[0] === openFence.markerChar &&
    fence.length >= openFence.markerLen &&
    blockquoteDepth(m[1]!) <= openFence.quoteDepth
  );
}

function isBlockInterruptionLine(rawLine: string): boolean {
  const stripped = rawLine.replace(/\r$/, "").replace(/^\s*(?:>\s*)*/, "");
  if (!stripped.trim()) return true;
  if (/^#{1,6}\s/.test(stripped)) return true;
  if (/^(?:\*\s*){3,}$|^(?:-\s*){3,}$|^(?:_\s*){3,}$/.test(stripped.trim())) return true;
  return false;
}

/**
 * Scans a Markdown document and extracts all valid GFM tables with exact byte/char offsets
 * and 1-based line spans, skipping YAML front-matter and fenced code blocks.
 */
export function parseMarkdownTables(markdown: string): ParsedMarkdownTable[] {
  if (!markdown || !markdown.includes("|")) return [];

  const lineSeparator: "\n" | "\r\n" = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines: Array<{ text: string; startOffset: number; endOffset: number; lineNumber: number }> = [];
  let pos = 0;
  let lineNum = 1;
  while (pos <= markdown.length) {
    const nlIdx = markdown.indexOf("\n", pos);
    if (nlIdx === -1) {
      lines.push({
        text: markdown.slice(pos),
        startOffset: pos,
        endOffset: markdown.length,
        lineNumber: lineNum,
      });
      break;
    }
    const lineEnd = nlIdx > pos && markdown[nlIdx - 1] === "\r" ? nlIdx - 1 : nlIdx;
    lines.push({
      text: markdown.slice(pos, lineEnd),
      startOffset: pos,
      endOffset: lineEnd,
      lineNumber: lineNum,
    });
    pos = nlIdx + 1;
    lineNum++;
    if (pos === markdown.length) break;
  }

  let idx = 0;
  // Skip YAML front-matter at line 1 (`--- ... ---`)
  if (lines.length >= 2 && lines[0]!.text.trim() === "---") {
    for (let j = 1; j < lines.length; j++) {
      const t = lines[j]!.text.trim();
      if (t === "---" || t === "...") {
        idx = j + 1;
        break;
      }
    }
  }

  const tables: ParsedMarkdownTable[] = [];
  let activeFence: { markerChar: "`" | "~"; markerLen: number; quoteDepth: number } | null = null;

  while (idx < lines.length) {
    const cur = lines[idx]!;
    if (activeFence) {
      if (isFenceClose(cur.text, activeFence)) {
        activeFence = null;
      }
      idx++;
      continue;
    }

    const fenceOpen = parseFenceOpen(cur.text);
    if (fenceOpen) {
      activeFence = fenceOpen;
      idx++;
      continue;
    }

    if (idx + 1 < lines.length) {
      const headerRow = splitGfmTableRow(cur.text);
      const nextLine = lines[idx + 1]!;
      const delimFence = parseFenceOpen(nextLine.text);
      const delimiterRow = !delimFence ? splitGfmTableRow(nextLine.text) : null;

      if (
        headerRow &&
        headerRow.cells.length >= 1 &&
        delimiterRow &&
        blockquoteDepth(headerRow.prefix) === blockquoteDepth(delimiterRow.prefix) &&
        isGfmDelimiterRow(delimiterRow, headerRow.cells.length)
      ) {
        const colCount = headerRow.cells.length;
        const qDepth = blockquoteDepth(headerRow.prefix);
        const bodyRows: ParsedTableRow[] = [];
        let endIdx = idx + 1;

        for (let b = idx + 2; b < lines.length; b++) {
          const bodyLine = lines[b]!;
          if (parseFenceOpen(bodyLine.text) || isBlockInterruptionLine(bodyLine.text)) {
            break;
          }
          const parsedBody = splitGfmTableRow(bodyLine.text);
          if (!parsedBody || blockquoteDepth(parsedBody.prefix) !== qDepth) {
            break;
          }
          bodyRows.push(parsedBody);
          endIdx = b;
        }

        const startOffset = cur.startOffset;
        const endOffset = lines[endIdx]!.endOffset;
        const normalizedHeaders = headerRow.cells.map(normalizeTableCellPlainText);
        const normalizedFirstBodyRow =
          bodyRows.length > 0
            ? bodyRows[0]!.cells.slice(0, colCount).map(normalizeTableCellPlainText)
            : [];

        tables.push({
          tableIndex: tables.length,
          startOffset,
          endOffset,
          startLine: cur.lineNumber,
          endLine: lines[endIdx]!.lineNumber,
          lineSeparator,
          rawMarkdown: markdown.slice(startOffset, endOffset),
          columnCount: colCount,
          headerRow,
          delimiterRow,
          bodyRows,
          normalizedHeaders,
          normalizedFirstBodyRow,
        });

        idx = endIdx + 1;
        continue;
      }
    }

    idx++;
  }

  return tables;
}

export function reorderParsedMarkdownTable(
  table: ParsedMarkdownTable,
  columnOrder: readonly number[],
): string {
  if (!validateColumnOrder(columnOrder, table.columnCount)) {
    throw new Error(
      `Invalid columnOrder [${columnOrder.join(",")}] for ${table.columnCount}-column table`,
    );
  }
  if (isIdentityColumnOrder(columnOrder)) {
    return table.rawMarkdown;
  }

  const outLines: string[] = [];
  outLines.push(serializeTableRow(table.headerRow, table.columnCount, columnOrder, () => " "));
  outLines.push(
    serializeTableRow(table.delimiterRow, table.columnCount, columnOrder, () => " --- "),
  );
  for (const bodyRow of table.bodyRows) {
    outLines.push(serializeTableRow(bodyRow, table.columnCount, columnOrder, () => " "));
  }
  return outLines.join(table.lineSeparator);
}

function convertOldToNewMapToColumnOrder(
  fromToMap: ReadonlyMap<number, number>,
  columnCount: number,
): number[] {
  const order = new Array<number>(columnCount).fill(-1);
  for (const [oldIdx, newIdx] of fromToMap.entries()) {
    if (
      Number.isInteger(oldIdx) &&
      Number.isInteger(newIdx) &&
      oldIdx >= 0 &&
      oldIdx < columnCount &&
      newIdx >= 0 &&
      newIdx < columnCount
    ) {
      order[newIdx] = oldIdx;
    }
  }
  if (!validateColumnOrder(order, columnCount)) {
    return Array.from({ length: columnCount }, (_, i) => i);
  }
  return order;
}

/**
 * Reorders columns in a standalone Markdown table string.
 * Accepts either `columnOrder` (`newPos -> oldPos`) or `Map<oldIndex, newIndex>`.
 */
export function reorderTableMarkdown(
  markdown: string,
  orderOrMap: readonly number[] | ReadonlyMap<number, number>,
): string {
  const tables = parseMarkdownTables(markdown);
  if (tables.length === 0) return markdown;
  const target = tables[0]!;
  const columnOrder = Array.isArray(orderOrMap)
    ? orderOrMap
    : convertOldToNewMapToColumnOrder(orderOrMap as ReadonlyMap<number, number>, target.columnCount);
  if (!validateColumnOrder(columnOrder, target.columnCount)) {
    return markdown;
  }
  const replaced = reorderParsedMarkdownTable(target, columnOrder);
  return (
    markdown.slice(0, target.startOffset) + replaced + markdown.slice(target.endOffset)
  );
}

function scoreTableMatch(
  table: ParsedMarkdownTable,
  selector: TableLocateSelector,
): number {
  if (table.columnCount !== selector.columnCount) return -1;
  let score = 10;

  if (
    typeof selector.tableIndex === "number" &&
    selector.tableIndex >= 0 &&
    table.tableIndex === selector.tableIndex
  ) {
    score += 40;
  } else if (typeof selector.tableIndex === "number" && selector.tableIndex >= 0) {
    score -= Math.min(15, Math.abs(table.tableIndex - selector.tableIndex) * 3);
  }

  if (selector.expectedHeaders && selector.expectedHeaders.length === table.columnCount) {
    const wanted = selector.expectedHeaders.map((h) => normalizeTableCellPlainText(h).toLowerCase());
    const actual = table.normalizedHeaders.map((h) => h.toLowerCase());
    let exactMatches = 0;
    for (let i = 0; i < table.columnCount; i++) {
      if (wanted[i] === actual[i]) {
        exactMatches++;
      }
    }
    if (exactMatches === table.columnCount) {
      score += 100;
    } else if (exactMatches === 0) {
      return -1;
    } else {
      score += Math.round((exactMatches / table.columnCount) * 50);
    }
  }

  if (
    selector.firstRowCells &&
    selector.firstRowCells.length > 0 &&
    table.normalizedFirstBodyRow.length > 0
  ) {
    const limit = Math.min(selector.firstRowCells.length, table.normalizedFirstBodyRow.length);
    let bodyMatches = 0;
    for (let i = 0; i < limit; i++) {
      const w = normalizeTableCellPlainText(selector.firstRowCells[i]!).toLowerCase();
      const a = table.normalizedFirstBodyRow[i]!.toLowerCase();
      if (w === a) bodyMatches++;
    }
    score += Math.round((bodyMatches / limit) * 30);
  }

  return score;
}

export function locateTargetMarkdownTable(
  tables: readonly ParsedMarkdownTable[],
  selector: TableLocateSelector,
): ParsedMarkdownTable | null {
  let best: ParsedMarkdownTable | null = null;
  let bestScore = -1;
  for (const t of tables) {
    const s = scoreTableMatch(t, selector);
    if (s > bestScore) {
      bestScore = s;
      best = t;
    }
  }
  return bestScore >= 10 ? best : null;
}

/**
 * Locates and reorders a target GFM table inside a full Markdown document without
 * disturbing surrounding prose, YAML front-matter, code fences, or other tables.
 */
export function reorderMarkdownTableInDocument(
  markdown: string,
  input: ReorderDocumentTableInput,
): ReorderDocumentTableResult {
  const colCount = input.columnOrder.length;
  if (colCount < 2 || !validateColumnOrder(input.columnOrder, colCount)) {
    return {
      ok: false,
      error: `Invalid columnOrder [${input.columnOrder.join(",")}]: must be a permutation of 0..${Math.max(0, colCount - 1)}`,
    };
  }

  const tables = parseMarkdownTables(markdown);
  if (tables.length === 0) {
    return {
      ok: false,
      error: "No GFM Markdown table found in document",
    };
  }

  const target = locateTargetMarkdownTable(tables, {
    tableIndex: input.tableIndex,
    expectedHeaders: input.expectedHeaders,
    firstRowCells: input.firstRowCells,
    columnCount: colCount,
  });

  if (!target) {
    return {
      ok: false,
      error: `Target ${colCount}-column GFM table not found in document (scanned ${tables.length} table(s))`,
    };
  }

  const previousHeaders = [...target.normalizedHeaders];
  const nextHeaders = applyColumnOrder(target.normalizedHeaders, input.columnOrder);

  if (isIdentityColumnOrder(input.columnOrder)) {
    return {
      ok: true,
      updatedMarkdown: markdown,
      changed: false,
      tableIndex: target.tableIndex,
      startLine: target.startLine,
      endLine: target.endLine,
      previousHeaders,
      nextHeaders,
      previewTableMarkdown: target.rawMarkdown,
    };
  }

  const reorderedBlock = reorderParsedMarkdownTable(target, input.columnOrder);
  const updatedMarkdown =
    markdown.slice(0, target.startOffset) + reorderedBlock + markdown.slice(target.endOffset);

  return {
    ok: true,
    updatedMarkdown,
    changed: updatedMarkdown !== markdown,
    tableIndex: target.tableIndex,
    startLine: target.startLine,
    endLine: target.endLine,
    previousHeaders,
    nextHeaders,
    previewTableMarkdown: reorderedBlock,
  };
}

export type TableAlignment = "left" | "center" | "right" | null;

/**
 * Escapes unescaped pipes (`|`) outside inline code spans and collapses newlines into `<br>`
 * so a cell never breaks a single-line GFM table row.
 */
export function formatMarkdownTableCell(rawText: string): string {
  const normalized = String(rawText ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u2063\u200a|\u2028/g, "<br>")
    .replace(/ *\n */g, "<br>")
    .trim();
  if (!normalized) return "";

  let out = "";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "`" && !isEscapedAt(normalized, i)) {
      let ticks = 1;
      while (i + ticks < normalized.length && normalized[i + ticks] === "`") {
        ticks++;
      }
      const fence = "`".repeat(ticks);
      let closePos = -1;
      let searchFrom = i + ticks;
      while (searchFrom < normalized.length) {
        const candidate = normalized.indexOf(fence, searchFrom);
        if (candidate === -1) break;
        if (normalized[candidate - 1] !== "`" && normalized[candidate + ticks] !== "`") {
          closePos = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (closePos !== -1) {
        out += normalized.slice(i, closePos + ticks);
        i = closePos + ticks;
        continue;
      }
    }
    if (ch === "|" && !isEscapedAt(normalized, i)) {
      out += "\\|";
    } else {
      out += ch;
    }
    i++;
  }
  return out;
}

function delimiterForAlignment(align: TableAlignment | undefined): string {
  if (align === "left") return ":---";
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  return "---";
}

/**
 * Serializes header cells, alignments, and body rows into a valid GFM Markdown table.
 */
export function formatMarkdownTableFromRows(input: {
  headers: readonly string[];
  rows: ReadonlyArray<readonly string[]>;
  alignments?: readonly TableAlignment[];
}): string {
  const colCount = Math.max(
    input.headers.length,
    ...input.rows.map((r) => r.length),
  );
  if (colCount === 0) return "";

  const padRow = (cells: readonly string[]) =>
    Array.from({ length: colCount }, (_, idx) => formatMarkdownTableCell(cells[idx] ?? ""));

  const headerLine = `| ${padRow(input.headers).join(" | ")} |`;
  const delimCells = Array.from({ length: colCount }, (_, idx) =>
    delimiterForAlignment(input.alignments?.[idx]),
  );
  const delimLine = `| ${delimCells.join(" | ")} |`;
  const bodyLines = input.rows.map((row) => `| ${padRow(row).join(" | ")} |`);

  return [headerLine, delimLine, ...bodyLines].join("\n");
}

function formatTsvCell(rawText: string): string {
  const clean = String(rawText ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u2063\u200a|\u2028/g, "\n")
    .replace(/\t/g, " ")
    .trim();
  if (/[\n"]/.test(clean)) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

/**
 * Serializes headers and body rows into Tab-Separated Values (TSV) for Excel / Google Sheets / Numbers.
 */
export function formatTsvFromRows(input: {
  headers: readonly string[];
  rows: ReadonlyArray<readonly string[]>;
}): string {
  const colCount = Math.max(
    input.headers.length,
    ...input.rows.map((r) => r.length),
  );
  if (colCount === 0) return "";
  const formatRow = (cells: readonly string[]) =>
    Array.from({ length: colCount }, (_, idx) => formatTsvCell(cells[idx] ?? "")).join("\t");
  const lines = [formatRow(input.headers), ...input.rows.map(formatRow)];
  return lines.join("\n");
}
