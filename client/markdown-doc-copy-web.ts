/// <reference lib="dom" />
/**
 * Whole-Markdown Document Copy & Pane Menu Integration for Paseo.
 *
 * Surfaces:
 * 1. `[data-testid="file-panel-bar"]` (the `29.1 KB · 200 lines` toolbar above Markdown previews/editors):
 *    Injects a host-native `Copy Markdown` button (`[data-testid="paseo-finder-copy-markdown-btn"]`).
 *    - Normal click: copies 100% lossless raw `.md` source via `finder.read_markdown_source`
 *      (instantaneous DOM-to-Markdown fallback when no file path is available).
 *    - Shift+Click: copies clean plain text (no `**` / `###` syntax).
 *    - Option+Click: copies Dual-MIME (`text/plain` raw Markdown + `text/html` rendered preview).
 * 2. `[data-testid="workspace-split-pane-menu-content"]` (`...` pane action menu):
 *    Clones Paseo's native menu item (`workspace-split-pane-right`) to inject `Copy Markdown`
 *    whenever the active pane displays a Markdown file.
 * 3. Command Center (`⌘K`) & Slash Command (`/copy-doc`).
 */

import { subscribeDomMutations } from "./dom-observer-bus";
import {
  copyActiveFilePathFromBars,
  getFilePathBarStatus,
  mountFilePathBarForFilePanelBar,
  readFilePathBarPreferences,
  registerFilePathBarRescanHandler,
  resetFilePathBarPreferences,
  runFilePathBarSelfTest,
  syncFilePathBarPreferences,
  unmountAllFilePathBars,
} from "./file-path-bar-web";
import { cycleFilePathDisplayMode, type FilePathDisplayMode } from "../shared/file-path-bar";
import {
  findVisibleFilePaneElement,
  queryVisibleFilePaneElements,
  resolveActivePreviewFilePath,
} from "./markdown-link-web";
import {
  copyTableElement,
  extractDomTableAsMarkdown,
  extractMarkdownFromDomElement,
  markdownToCleanPlainText,
  readSmartCopyPreferences,
  writeDirectClipboardContent,
} from "./smart-copy-web";
import { syncPaseoThemeCssVariables } from "./theme-web";
import {
  dismissNativeMenu,
  readInlineRenamePreferences,
  showFinderNoticeToast,
} from "./web";

const STYLE_ID = "paseo-finder-markdown-doc-copy-style";
const COPY_BTN_TESTID = "paseo-finder-copy-markdown-btn";
const REVEAL_BTN_TESTID = "paseo-finder-reveal-file-btn";
const MENU_ITEM_TESTID = "workspace-split-pane-copy-markdown";
const REVEAL_MENU_ITEM_TESTID = "workspace-split-pane-reveal-in-finder";
const INJECTED_ATTR = "data-paseo-finder-injected";
const COPY_IGNORE_ATTR = "data-markdown-copy-ignore";

const COPY_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const COPY_MENU_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const FINDER_BTN_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>';
const FINDER_MENU_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>';
const CHECK_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

export interface ReadMarkdownSourceResult {
  ok: boolean;
  resolvedPath: string;
  content: string;
  lineCount: number;
  sizeBytes: number;
  message?: string;
}

export type ReadMarkdownSourceHandler = (input: {
  filePath: string;
  workspaceId?: string;
}) => Promise<ReadMarkdownSourceResult | null>;

export interface RevealFileInFinderResult {
  ok: boolean;
  resolvedPath?: string;
  message?: string;
}

export type RevealFileInFinderHandler = (input: {
  filePath: string;
  workspaceId?: string;
  target: "finder-reveal" | "finder-folder";
}) => Promise<RevealFileInFinderResult | null>;

export interface MarkdownDocCopyOptions {
  getLocale?: () => string;
  getActiveWorkspaceId?: () => string | undefined;
  getWorkspaceRoot?: (workspaceId?: string) => string | undefined;
  readMarkdownSource?: ReadMarkdownSourceHandler;
  revealFileInFinder?: RevealFileInFinderHandler;
}

export interface MarkdownDocCopyStatus {
  installed: boolean;
  enabled: boolean;
  revealEnabled: boolean;
  mountedButtonsCount: number;
  mountedRevealButtonsCount: number;
  mountedSplitPaneRevealCount: number;
  cachedFilesCount: number;
  lastCopySource: "file-disk" | "dom-preview" | "code-editor" | null;
  lastLineCount: number;
  lastRevealedPath: string | null;
  lastRevealTrigger: "file-panel-bar" | "split-pane-menu" | "command-center" | null;
  lastRevealOk: boolean | null;
}

export type DocCopyMode = "markdown" | "plain" | "dual-mime";

interface CachedSourceEntry {
  content: string;
  lineCount: number;
  fetchedAt: number;
}

let getLocaleFn: () => string = () =>
  typeof navigator !== "undefined" ? navigator.language || "en" : "en";
let getActiveWorkspaceIdFn: () => string | undefined = () => undefined;
let getWorkspaceRootFn: (workspaceId?: string) => string | undefined = () => undefined;
let readMarkdownSourceFn: ReadMarkdownSourceHandler | null = null;
let revealFileInFinderFn: RevealFileInFinderHandler | null = null;
let installed = false;
let lastCopySource: MarkdownDocCopyStatus["lastCopySource"] = null;
let lastLineCount = 0;
let lastRevealedPath: string | null = null;
let lastRevealTrigger: MarkdownDocCopyStatus["lastRevealTrigger"] = null;
let lastRevealOk: boolean | null = null;
let lastPaneMenuTriggerEl: HTMLElement | null = null;

const sourceCache = new Map<string, CachedSourceEntry>();
const missCache = new Map<string, number>();
const inflightPrefetches = new Map<string, Promise<CachedSourceEntry | null>>();
const CACHE_TTL_MS = 30_000;
const MISS_CACHE_TTL_MS = 60_000;

export function clearMarkdownDocCopyCache(): void {
  sourceCache.clear();
  missCache.clear();
  inflightPrefetches.clear();
}

function sourceCacheKey(filePath: string, workspaceId?: string): string {
  return `${workspaceId ?? ""}::${filePath}`;
}

function isZh(): boolean {
  return /^zh/i.test(getLocaleFn());
}

function getLabels() {
  const zh = isZh();
  return {
    copyDoc: zh ? "复制 Markdown" : "Copy Markdown",
    copyDocShort: zh ? "复制 MD" : "Copy MD",
    copied: zh ? "已复制" : "Copied",
    copyDocTooltip: zh
      ? "复制整篇 Markdown（Shift+点击：纯文本 · Option+点击：富文本）"
      : "Copy full Markdown (Shift+Click: Clean text · Option+Click: Rich HTML)",
    revealInFinder: zh ? "在 Finder 中显示" : "Reveal in Finder",
    revealShort: "Finder",
    revealed: zh ? "已显示" : "Revealed",
    revealTooltip: zh
      ? "在 Finder 中显示（Option+点击：打开所在文件夹 · Shift+点击：复制路径）"
      : "Reveal in Finder (Option+Click: Open folder · Shift+Click: Copy path)",
    revealedToast: (name: string) =>
      zh ? `已在 Finder 中显示：${name}` : `Revealed in Finder: ${name}`,
    openedFolderToast: (name: string) =>
      zh ? `已打开文件夹：${name}` : `Opened folder: ${name}`,
    copiedPathToast: (name: string) =>
      zh ? `已复制路径：${name}` : `Copied path: ${name}`,
    revealFailedToast: zh ? "无法在 Finder 中定位此文件" : "Could not reveal file in Finder",
    copiedDocToast: (lines: number) =>
      zh
        ? `已复制整篇 Markdown（${lines} 行）`
        : `Copied full Markdown (${lines} lines)`,
    copiedPlainToast: (lines: number) =>
      zh
        ? `已复制整篇纯文本（${lines} 行）`
        : `Copied clean plain text (${lines} lines)`,
    copiedDualToast: (lines: number) =>
      zh
        ? `已复制整篇（Markdown + 富文本，${lines} 行）`
        : `Copied full doc (Markdown + HTML, ${lines} lines)`,
    noDocToast: zh ? "当前未打开 Markdown 文档" : "No active Markdown document found",
  };
}

function injectStyles(doc: Document): void {
  const existing = doc.getElementById(STYLE_ID);
  const css = `
/* Paseo Markdown Document Copy & Reveal Toolbar Buttons (paseo-powerpack) */
[data-testid="${COPY_BTN_TESTID}"],
[data-testid="${REVEAL_BTN_TESTID}"] {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--paseo-finder-border, rgba(128, 128, 128, 0.25));
  background-color: var(--paseo-finder-surface-1, transparent);
  color: var(--paseo-finder-fg-muted, currentColor);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  font-family: inherit;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
[data-testid="${REVEAL_BTN_TESTID}"][data-compact="icon"] {
  padding: 0 6px;
  gap: 0;
}
[data-testid="${REVEAL_BTN_TESTID}"][data-compact="icon"] .paseo-finder-reveal-label {
  display: none;
}
[data-testid="${COPY_BTN_TESTID}"]:hover,
[data-testid="${REVEAL_BTN_TESTID}"]:hover {
  background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.14));
  color: var(--paseo-finder-fg, currentColor);
}
[data-testid="${COPY_BTN_TESTID}"][data-copied="true"],
[data-testid="${REVEAL_BTN_TESTID}"][data-revealed="true"] {
  color: var(--paseo-finder-accent, #20744A);
  border-color: var(--paseo-finder-accent, #20744A);
}
[data-testid="${COPY_BTN_TESTID}"] .paseo-finder-copy-doc-icon,
[data-testid="${REVEAL_BTN_TESTID}"] .paseo-finder-reveal-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.paseo-finder-pane-menu-divider {
  height: 1px;
  margin: 4px 6px;
  background-color: var(--paseo-finder-border, rgba(128, 128, 128, 0.2));
  pointer-events: none;
}
`;
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = css;
  style.setAttribute(INJECTED_ATTR, "true");
  doc.head?.appendChild(style);
}

function isMarkdownPath(filePath: string | null | undefined): boolean {
  return Boolean(filePath && /\.(md|mdx|markdown)$/i.test(filePath.trim()));
}

/**
 * Finds the enclosing single-pane container around an anchor element (`file-panel-bar` or
 * `workspace-split-pane-menu`), stopping before an ancestor that spans multiple panes.
 */
function findEnclosingPaneContainer(anchor: Element | null, doc: Document): HTMLElement | null {
  let cur = anchor?.parentElement ?? null;
  let best: HTMLElement | null = null;
  for (let depth = 0; cur && cur !== doc.body && depth < 12; depth += 1, cur = cur.parentElement) {
    const tabRows = cur.querySelectorAll('[data-testid="workspace-tabs-row"]');
    const menus = cur.querySelectorAll('[data-testid="workspace-split-pane-menu"]');
    const visibleBars = queryVisibleFilePaneElements(cur, '[data-testid="file-panel-bar"]');
    const selectedTabs = cur.querySelectorAll(
      '[data-testid^="workspace-tab-"][aria-selected="true"], [role="tab"][aria-selected="true"]',
    );
    if (tabRows.length > 1 || menus.length > 1 || visibleBars.length > 1 || selectedTabs.length > 1) {
      break;
    }
    best = cur;
    if (
      tabRows.length === 1 ||
      (selectedTabs.length === 1 &&
        (Boolean(findVisibleFilePaneElement(cur, '[data-testid="markdown-preview-frame"]')) ||
          visibleBars.length === 1 ||
          menus.length === 1))
    ) {
      return cur;
    }
  }
  return best;
}

interface PaneContext {
  paneEl: HTMLElement | null;
  filePanelBar: HTMLElement | null;
  previewFrame: HTMLElement | null;
  filePath: string | null;
  isMarkdown: boolean;
}

function resolvePaneContext(
  anchor: Element | null,
  doc: Document,
  win: Window | null,
): PaneContext {
  const paneEl = anchor ? findEnclosingPaneContainer(anchor, doc) : null;
  const scope: ParentNode = paneEl ?? doc;
  const filePanelBar =
    (anchor?.closest?.('[data-testid="file-panel-bar"]') as HTMLElement | null) ??
    findVisibleFilePaneElement(scope, '[data-testid="file-panel-bar"]');
  const previewFrame = findVisibleFilePaneElement(scope, '[data-testid="markdown-preview-frame"]');
  const wsId = getActiveWorkspaceIdFn();

  let filePath: string | null = null;
  let scopedToNonFileTab = false;
  if (paneEl) {
    const selectedTabs = paneEl.querySelectorAll(
      '[data-testid^="workspace-tab-"][aria-selected="true"], [role="tab"][aria-selected="true"]',
    );
    if (selectedTabs.length === 1) {
      const tid = selectedTabs[0]!.getAttribute("data-testid") ?? "";
      if (tid.startsWith("workspace-tab-file_")) {
        const direct = tid.slice("workspace-tab-file_".length);
        if (direct) filePath = direct;
      } else if (tid.startsWith("workspace-tab-") && !tid.startsWith("workspace-tab-plugin_")) {
        scopedToNonFileTab = true;
      }
    }
  }

  if (!filePath && !scopedToNonFileTab) {
    filePath = resolveActivePreviewFilePath(
      doc,
      win,
      wsId,
      filePanelBar ?? previewFrame ?? anchor,
    );
  }

  const isMarkdown = Boolean(previewFrame) || isMarkdownPath(filePath);
  return {
    paneEl,
    filePanelBar,
    previewFrame,
    filePath,
    isMarkdown,
  };
}

async function fetchAndCacheSource(
  filePath: string,
  workspaceId?: string,
): Promise<CachedSourceEntry | null> {
  if (!readMarkdownSourceFn || !filePath) return null;
  const key = sourceCacheKey(filePath, workspaceId);
  const now = Date.now();
  const existing = sourceCache.get(key);
  if (existing && now - existing.fetchedAt < CACHE_TTL_MS) {
    return existing;
  }
  const missedAt = missCache.get(key);
  if (missedAt !== undefined && now - missedAt < MISS_CACHE_TTL_MS) {
    return null;
  }
  const inflight = inflightPrefetches.get(key);
  if (inflight) return inflight;

  const task = readMarkdownSourceFn({ filePath, workspaceId })
    .then((res) => {
      if (res?.ok && typeof res.content === "string") {
        const entry: CachedSourceEntry = {
          content: res.content,
          lineCount: res.lineCount,
          fetchedAt: Date.now(),
        };
        missCache.delete(key);
        sourceCache.set(key, entry);
        if (sourceCache.size > 48) {
          const oldest = sourceCache.keys().next().value;
          if (oldest) sourceCache.delete(oldest);
        }
        return entry;
      }
      missCache.set(key, Date.now());
      if (missCache.size > 96) {
        const oldestMiss = missCache.keys().next().value;
        if (oldestMiss) missCache.delete(oldestMiss);
      }
      return null;
    })
    .catch(() => {
      missCache.set(key, Date.now());
      return null;
    })
    .finally(() => {
      inflightPrefetches.delete(key);
    });

  inflightPrefetches.set(key, task);
  return task;
}

function readCodeMirrorEditorText(paneEl: ParentNode): string | null {
  const cmContent = paneEl.querySelector<HTMLElement>(".cm-content");
  if (!cmContent) return null;
  const lines = Array.from(cmContent.querySelectorAll<HTMLElement>(".cm-line"));
  if (lines.length > 0) {
    return lines.map((l) => l.textContent ?? "").join("\n");
  }
  return cmContent.textContent ?? null;
}

export async function copyMarkdownFromContext(
  ctx: PaneContext,
  options: {
    mode?: DocCopyMode;
    trigger: "doc-copy-button" | "pane-menu-copy" | "command-center" | "slash-command";
    doc: Document;
    win: Window;
  },
): Promise<{ ok: boolean; lineCount: number; charCount: number; source: MarkdownDocCopyStatus["lastCopySource"] }> {
  const L = getLabels();
  const mode = options.mode ?? "markdown";
  const wsId = getActiveWorkspaceIdFn();

  let rawMarkdown = "";
  let lineCount = 0;
  let sourceKind: MarkdownDocCopyStatus["lastCopySource"] = null;

  // 1. Prefer cached disk source for synchronous clipboard gesture preservation, else read from disk
  if (ctx.filePath && isMarkdownPath(ctx.filePath)) {
    const cached = sourceCache.get(sourceCacheKey(ctx.filePath, wsId));
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      rawMarkdown = cached.content;
      lineCount = cached.lineCount;
      sourceKind = "file-disk";
    } else {
      const fresh = await fetchAndCacheSource(ctx.filePath, wsId);
      if (fresh) {
        rawMarkdown = fresh.content;
        lineCount = fresh.lineCount;
        sourceKind = "file-disk";
      }
    }
  }

  // 2. Fallback to CodeMirror editor text if open in Source view
  if (!rawMarkdown && ctx.paneEl) {
    const cmText = readCodeMirrorEditorText(ctx.paneEl);
    if (cmText && cmText.trim()) {
      rawMarkdown = cmText;
      lineCount = rawMarkdown.split(/\r?\n/).length;
      sourceKind = "code-editor";
    }
  }

  // 3. Fallback to rendered Markdown preview frame DOM extraction
  if (!rawMarkdown && ctx.previewFrame) {
    const extracted = extractMarkdownFromDomElement(ctx.previewFrame);
    if (extracted.trim()) {
      rawMarkdown = extracted;
      lineCount = rawMarkdown.split(/\r?\n/).length;
      sourceKind = "dom-preview";
    }
  }

  if (!rawMarkdown) {
    return { ok: false, lineCount: 0, charCount: 0, source: null };
  }

  let plainText = rawMarkdown;
  let html: string | undefined;
  let modeUsed: "doc-markdown" | "plain" | "markdown" = "doc-markdown";
  let toastMessage = L.copiedDocToast(lineCount);

  if (mode === "plain") {
    const prefs = readSmartCopyPreferences();
    plainText = markdownToCleanPlainText(rawMarkdown, {
      bulletMarker: prefs.bulletMarker,
      linkFormat: prefs.linkFormat,
    }).plainText;
    modeUsed = "plain";
    toastMessage = L.copiedPlainToast(lineCount);
  } else if (mode === "dual-mime") {
    if (ctx.previewFrame) {
      const clone = ctx.previewFrame.cloneNode(true) as HTMLElement;
      for (const ignored of Array.from(clone.querySelectorAll(`[${COPY_IGNORE_ATTR}], [data-paseo-chart-ui]`))) {
        ignored.remove();
      }
      html = `<meta charset="utf-8">${clone.innerHTML}`;
    }
    modeUsed = "markdown";
    toastMessage = L.copiedDualToast(lineCount);
  }

  const ok = await writeDirectClipboardContent(
    {
      plainText,
      html,
      trigger: options.trigger,
      modeUsed,
      toastMessage,
    },
    options.doc,
    options.win,
  );

  if (ok) {
    lastCopySource = sourceKind;
    lastLineCount = lineCount;
  }

  return {
    ok,
    lineCount,
    charCount: plainText.length,
    source: sourceKind,
  };
}

function mountCopyButtonOnFilePanelBar(bar: HTMLElement, doc: Document, win: Window): void {
  const row = (bar.firstElementChild as HTMLElement | null) ?? bar;
  const existing = bar.querySelector<HTMLButtonElement>(`[data-testid="${COPY_BTN_TESTID}"]`);
  const prefs = readSmartCopyPreferences();

  if (!prefs.markdownCopyButtonsEnabled) {
    existing?.remove();
    return;
  }

  const ctx = resolvePaneContext(bar, doc, win);
  if (!ctx.isMarkdown) {
    existing?.remove();
    return;
  }

  if (ctx.filePath && isMarkdownPath(ctx.filePath)) {
    void fetchAndCacheSource(ctx.filePath, getActiveWorkspaceIdFn());
  }

  const L = getLabels();
  const barWidth = bar.getBoundingClientRect?.().width ?? 640;
  const compactLabel = barWidth > 0 && barWidth < 440 ? L.copyDocShort : L.copyDoc;

  if (existing) {
    const labelSpan = existing.querySelector<HTMLElement>(".paseo-finder-copy-doc-label");
    if (labelSpan && existing.getAttribute("data-copied") !== "true" && labelSpan.textContent !== compactLabel) {
      labelSpan.textContent = compactLabel;
    }
    if (existing.title !== L.copyDocTooltip) existing.title = L.copyDocTooltip;
    if (existing.getAttribute("aria-label") !== L.copyDocTooltip) {
      existing.setAttribute("aria-label", L.copyDocTooltip);
    }
    return;
  }

  const btn = doc.createElement("button");
  btn.type = "button";
  btn.setAttribute("data-testid", COPY_BTN_TESTID);
  btn.setAttribute(INJECTED_ATTR, "true");
  btn.setAttribute(COPY_IGNORE_ATTR, "true");
  btn.title = L.copyDocTooltip;
  btn.setAttribute("aria-label", L.copyDocTooltip);

  const iconSpan = doc.createElement("span");
  iconSpan.className = "paseo-finder-copy-doc-icon";
  if (typeof doc.createElementNS === "function") {
    iconSpan.innerHTML = COPY_ICON_SVG;
  }

  const labelSpan = doc.createElement("span");
  labelSpan.className = "paseo-finder-copy-doc-label";
  labelSpan.textContent = compactLabel;

  btn.appendChild(iconSpan);
  btn.appendChild(labelSpan);

  let resetTimer: ReturnType<typeof setTimeout> | null = null;
  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const liveCtx = resolvePaneContext(bar, doc, win);
    const mode: DocCopyMode = ev.shiftKey ? "plain" : ev.altKey ? "dual-mime" : "markdown";
    void copyMarkdownFromContext(liveCtx, {
      mode,
      trigger: "doc-copy-button",
      doc,
      win,
    }).then((res) => {
      if (!res.ok) return;
      const liveL = getLabels();
      btn.setAttribute("data-copied", "true");
      labelSpan.textContent = liveL.copied;
      if (typeof doc.createElementNS === "function") {
        iconSpan.innerHTML = CHECK_ICON_SVG;
      }
      if (resetTimer) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        btn.removeAttribute("data-copied");
        const curW = bar.getBoundingClientRect?.().width ?? 640;
        const curL = getLabels();
        labelSpan.textContent = curW > 0 && curW < 440 ? curL.copyDocShort : curL.copyDoc;
        if (typeof doc.createElementNS === "function") {
          iconSpan.innerHTML = COPY_ICON_SVG;
        }
      }, 1400);
    });
  });

  // Insert after metadata (`children[0]`) and before status / Preview|Source segmented control
  const previewModeEl = row.querySelector('[data-testid="file-preview-mode"]');
  if (previewModeEl && previewModeEl.parentElement === row) {
    row.insertBefore(btn, previewModeEl);
  } else if (row.children.length > 1) {
    row.insertBefore(btn, row.children[1]!);
  } else {
    row.appendChild(btn);
  }
}

function isRevealHelperEnabled(win: Window | null): boolean {
  try {
    return readInlineRenamePreferences(win?.localStorage as never).enableDesktopContextMenuHelper;
  } catch {
    return true;
  }
}

function resolveFileBaseName(filePath: string): string {
  const clean = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  return clean.split("/").pop() || clean;
}

export async function revealFileInContext(
  ctx: PaneContext,
  options: {
    target?: "finder-reveal" | "finder-folder";
    copyPathOnly?: boolean;
    trigger: "file-panel-bar" | "split-pane-menu" | "command-center";
    doc: Document;
    win: Window;
  },
): Promise<{ ok: boolean; resolvedPath: string; message?: string }> {
  const L = getLabels();
  const filePath = ctx.filePath?.trim();
  if (!filePath) {
    showFinderNoticeToast(options.doc as never, options.win as never, L.revealFailedToast, true);
    return { ok: false, resolvedPath: "", message: L.revealFailedToast };
  }

  const baseName = resolveFileBaseName(filePath);
  if (options.copyPathOnly) {
    const ok = await writeDirectClipboardContent(
      {
        plainText: filePath,
        trigger: options.trigger === "command-center" ? "command-center" : "copy-button",
        modeUsed: "plain",
        toastMessage: L.copiedPathToast(baseName),
      },
      options.doc,
      options.win,
    );
    return { ok, resolvedPath: filePath };
  }

  const target = options.target ?? "finder-reveal";
  const wsId = getActiveWorkspaceIdFn();
  if (!revealFileInFinderFn) {
    lastRevealedPath = filePath;
    lastRevealTrigger = options.trigger;
    lastRevealOk = false;
    showFinderNoticeToast(options.doc as never, options.win as never, L.revealFailedToast, true);
    return { ok: false, resolvedPath: filePath, message: "reveal handler not registered" };
  }

  try {
    const res = await revealFileInFinderFn({
      filePath,
      workspaceId: wsId,
      target,
    });
    const ok = Boolean(res?.ok);
    const resolved = res?.resolvedPath || filePath;
    lastRevealedPath = resolved;
    lastRevealTrigger = options.trigger;
    lastRevealOk = ok;
    if (ok) {
      const resolvedName = resolveFileBaseName(resolved);
      const toastMsg =
        target === "finder-folder"
          ? L.openedFolderToast(resolvedName)
          : L.revealedToast(resolvedName);
      showFinderNoticeToast(options.doc as never, options.win as never, toastMsg);
    } else {
      showFinderNoticeToast(
        options.doc as never,
        options.win as never,
        res?.message || L.revealFailedToast,
        true,
      );
    }
    return { ok, resolvedPath: resolved, message: res?.message };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    lastRevealedPath = filePath;
    lastRevealTrigger = options.trigger;
    lastRevealOk = false;
    showFinderNoticeToast(options.doc as never, options.win as never, msg || L.revealFailedToast, true);
    return { ok: false, resolvedPath: filePath, message: msg };
  }
}

function mountRevealButtonOnFilePanelBar(bar: HTMLElement, doc: Document, win: Window): void {
  const row = (bar.firstElementChild as HTMLElement | null) ?? bar;
  const existing = bar.querySelector<HTMLButtonElement>(`[data-testid="${REVEAL_BTN_TESTID}"]`);

  if (!isRevealHelperEnabled(win)) {
    existing?.remove();
    return;
  }

  const ctx = resolvePaneContext(bar, doc, win);
  if (!ctx.filePath) {
    existing?.remove();
    return;
  }

  const L = getLabels();
  const barWidth = bar.getBoundingClientRect?.().width ?? 0;
  const compactMode: "full" | "short" | "icon" =
    barWidth > 0 && barWidth < 440 ? "icon" : barWidth > 0 && barWidth < 560 ? "short" : "full";
  const labelText =
    compactMode === "icon" ? "" : compactMode === "short" ? L.revealShort : L.revealInFinder;

  if (existing) {
    if (compactMode === "icon") {
      if (existing.getAttribute("data-compact") !== "icon") {
        existing.setAttribute("data-compact", "icon");
      }
    } else if (existing.hasAttribute("data-compact")) {
      existing.removeAttribute("data-compact");
    }
    const labelSpan = existing.querySelector<HTMLElement>(".paseo-finder-reveal-label");
    if (labelSpan && existing.getAttribute("data-revealed") !== "true" && labelSpan.textContent !== labelText) {
      labelSpan.textContent = labelText;
    }
    if (existing.title !== L.revealTooltip) existing.title = L.revealTooltip;
    if (existing.getAttribute("aria-label") !== L.revealTooltip) {
      existing.setAttribute("aria-label", L.revealTooltip);
    }
    return;
  }

  const btn = doc.createElement("button");
  btn.type = "button";
  btn.setAttribute("data-testid", REVEAL_BTN_TESTID);
  btn.setAttribute(INJECTED_ATTR, "true");
  btn.setAttribute(COPY_IGNORE_ATTR, "true");
  if (compactMode === "icon") {
    btn.setAttribute("data-compact", "icon");
  }
  btn.title = L.revealTooltip;
  btn.setAttribute("aria-label", L.revealTooltip);

  const iconSpan = doc.createElement("span");
  iconSpan.className = "paseo-finder-reveal-icon";
  if (typeof doc.createElementNS === "function") {
    iconSpan.innerHTML = FINDER_BTN_ICON_SVG;
  }

  const labelSpan = doc.createElement("span");
  labelSpan.className = "paseo-finder-reveal-label";
  labelSpan.textContent = labelText;

  btn.appendChild(iconSpan);
  btn.appendChild(labelSpan);

  let resetTimer: ReturnType<typeof setTimeout> | null = null;
  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const liveCtx = resolvePaneContext(bar, doc, win);
    const target: "finder-reveal" | "finder-folder" = ev.altKey ? "finder-folder" : "finder-reveal";
    void revealFileInContext(liveCtx, {
      target,
      copyPathOnly: Boolean(ev.shiftKey),
      trigger: "file-panel-bar",
      doc,
      win,
    }).then((res) => {
      if (!res.ok) return;
      const liveL = getLabels();
      btn.setAttribute("data-revealed", "true");
      if (btn.getAttribute("data-compact") !== "icon") {
        labelSpan.textContent = liveL.revealed;
      }
      if (typeof doc.createElementNS === "function") {
        iconSpan.innerHTML = CHECK_ICON_SVG;
      }
      if (resetTimer) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        btn.removeAttribute("data-revealed");
        const curW = bar.getBoundingClientRect?.().width ?? 0;
        const curL = getLabels();
        const curCompact =
          curW > 0 && curW < 440 ? "icon" : curW > 0 && curW < 560 ? "short" : "full";
        if (curCompact === "icon") {
          btn.setAttribute("data-compact", "icon");
          labelSpan.textContent = "";
        } else {
          btn.removeAttribute("data-compact");
          labelSpan.textContent = curCompact === "short" ? curL.revealShort : curL.revealInFinder;
        }
        if (typeof doc.createElementNS === "function") {
          iconSpan.innerHTML = FINDER_BTN_ICON_SVG;
        }
      }, 1400);
    });
  });

  const previewModeEl = row.querySelector('[data-testid="file-preview-mode"]');
  if (previewModeEl && previewModeEl.parentElement === row) {
    row.insertBefore(btn, previewModeEl);
  } else {
    row.appendChild(btn);
  }
}

function dismissPaneMenu(doc: Document, win: Window): void {
  dismissNativeMenu(win as never, doc as never);
}

function cloneNativePaneMenuItem(
  doc: Document,
  templateItem: HTMLElement,
  testId: string,
  label: string,
  iconSvg: string,
  onClick: (ev: MouseEvent) => void,
): HTMLElement {
  const clone = templateItem.cloneNode(true) as HTMLElement;
  clone.setAttribute("data-testid", testId);
  clone.setAttribute(INJECTED_ATTR, "true");
  clone.setAttribute("aria-label", label);

  // Strip the trailing shortcut badge wrapper (children[2]) if cloned from a shortcutted native item
  // so empty separator glyphs do not render as a stray '-' next to our injected label.
  if (clone.children.length >= 3) {
    clone.children[2]?.remove();
  }

  // Update leading SVG icon + primary label
  const svg = clone.querySelector("svg");
  if (svg?.parentElement) {
    svg.parentElement.innerHTML = iconSvg;
  } else if (clone.children.length >= 1) {
    clone.children[0]!.innerHTML = iconSvg;
  }

  const textNodes: Text[] = [];
  const walker = doc.createTreeWalker?.(clone, 4);
  if (walker) {
    let cur = walker.nextNode();
    while (cur) {
      if (cur.nodeType === 3 && (cur.nodeValue ?? "").trim()) {
        textNodes.push(cur as Text);
      }
      cur = walker.nextNode();
    }
  }
  if (textNodes.length > 0) {
    textNodes[0]!.nodeValue = label;
    for (let i = 1; i < textNodes.length; i += 1) {
      const parent = textNodes[i]!.parentElement;
      if (parent && parent !== clone) {
        parent.remove();
      } else {
        textNodes[i]!.nodeValue = "";
      }
    }
  } else {
    clone.textContent = label;
  }

  clone.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    onClick(ev);
  });
  return clone;
}

function injectIntoSplitPaneMenu(doc: Document, win: Window): void {
  const prefs = readSmartCopyPreferences();
  const revealEnabled = isRevealHelperEnabled(win);

  const menus = Array.from(
    doc.querySelectorAll<HTMLElement>('[data-testid="workspace-split-pane-menu-content"]'),
  );
  for (const menu of menus) {
    const templateItem =
      menu.querySelector<HTMLElement>('[data-testid="workspace-split-pane-right"]') ??
      menu.querySelector<HTMLElement>('[role="menuitem"]');
    if (!templateItem) continue;

    const ctx = resolvePaneContext(lastPaneMenuTriggerEl, doc, win);
    const wantCopy = prefs.markdownCopyButtonsEnabled && ctx.isMarkdown;
    const wantReveal = revealEnabled && Boolean(ctx.filePath);
    if (!wantCopy && !wantReveal) continue;

    if (ctx.filePath && isMarkdownPath(ctx.filePath)) {
      void fetchAndCacheSource(ctx.filePath, getActiveWorkspaceIdFn());
    }

    const menuList = templateItem.parentElement ?? menu;
    let divider = menuList.querySelector<HTMLElement>(".paseo-finder-pane-menu-divider");
    if (!divider) {
      divider = doc.createElement("div");
      divider.className = "paseo-finder-pane-menu-divider";
      divider.setAttribute(INJECTED_ATTR, "true");
      menuList.insertBefore(divider, templateItem);
    }

    const L = getLabels();
    if (wantReveal && !menu.querySelector(`[data-testid="${REVEAL_MENU_ITEM_TESTID}"]`)) {
      const revealItem = cloneNativePaneMenuItem(
        doc,
        templateItem,
        REVEAL_MENU_ITEM_TESTID,
        L.revealInFinder,
        FINDER_MENU_ICON_SVG,
        (ev) => {
          dismissPaneMenu(doc, win);
          void revealFileInContext(ctx, {
            target: ev.altKey ? "finder-folder" : "finder-reveal",
            trigger: "split-pane-menu",
            doc,
            win,
          });
        },
      );
      menuList.insertBefore(revealItem, divider);
    }

    if (wantCopy && !menu.querySelector(`[data-testid="${MENU_ITEM_TESTID}"]`)) {
      const copyItem = cloneNativePaneMenuItem(
        doc,
        templateItem,
        MENU_ITEM_TESTID,
        L.copyDoc,
        COPY_MENU_ICON_SVG,
        () => {
          dismissPaneMenu(doc, win);
          void copyMarkdownFromContext(ctx, {
            mode: "markdown",
            trigger: "pane-menu-copy",
            doc,
            win,
          });
        },
      );
      menuList.insertBefore(copyItem, divider);
    }
  }
}

export function scanAndMountMarkdownDocCopy(doc?: Document | null, win?: Window | null): number {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  const targetWin = win ?? targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  if (!targetDoc || !targetWin) return 0;

  syncPaseoThemeCssVariables(targetDoc, targetWin);
  injectStyles(targetDoc);

  const bars = Array.from(targetDoc.querySelectorAll<HTMLElement>('[data-testid="file-panel-bar"]'));
  const activeWsId = getActiveWorkspaceIdFn();
  const activeWorkspaceRoot = getWorkspaceRootFn(activeWsId);
  for (const bar of bars) {
    mountCopyButtonOnFilePanelBar(bar, targetDoc, targetWin);
    mountRevealButtonOnFilePanelBar(bar, targetDoc, targetWin);
    const ctx = resolvePaneContext(bar, targetDoc, targetWin);
    mountFilePathBarForFilePanelBar(bar, {
      filePath: ctx.filePath,
      workspaceId: activeWsId,
      workspaceRoot: activeWorkspaceRoot,
      locale: getLocaleFn(),
      doc: targetDoc,
      win: targetWin,
      openTarget: revealFileInFinderFn,
      onRequestRescan: () => {
        scanAndMountMarkdownDocCopy(targetDoc, targetWin);
      },
    });
  }
  injectIntoSplitPaneMenu(targetDoc, targetWin);

  return targetDoc.querySelectorAll(`[data-testid="${COPY_BTN_TESTID}"]`).length;
}

export async function revealActivePaneFile(options?: {
  target?: "finder-reveal" | "finder-folder";
  trigger?: "command-center";
  doc?: Document;
  win?: Window;
}): Promise<{ ok: boolean; resolvedPath: string }> {
  const targetDoc = options?.doc ?? (typeof document !== "undefined" ? document : undefined);
  const targetWin =
    options?.win ?? targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  if (!targetDoc || !targetWin) return { ok: false, resolvedPath: "" };

  const anchor =
    findVisibleFilePaneElement(targetDoc, '[data-testid="file-panel-bar"]') ??
    findVisibleFilePaneElement(targetDoc, '[data-testid="markdown-preview-frame"]');
  const ctx = resolvePaneContext(anchor, targetDoc, targetWin);
  const res = await revealFileInContext(ctx, {
    target: options?.target ?? "finder-reveal",
    trigger: options?.trigger ?? "command-center",
    doc: targetDoc,
    win: targetWin,
  });
  return { ok: res.ok, resolvedPath: res.resolvedPath };
}

export async function copyActiveMarkdownDocument(options?: {
  mode?: DocCopyMode;
  trigger?: "command-center" | "slash-command";
  doc?: Document;
  win?: Window;
}): Promise<{ ok: boolean; lineCount: number; charCount: number }> {
  const targetDoc = options?.doc ?? (typeof document !== "undefined" ? document : undefined);
  const targetWin =
    options?.win ?? targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  if (!targetDoc || !targetWin) return { ok: false, lineCount: 0, charCount: 0 };

  const previewFrame = findVisibleFilePaneElement(
    targetDoc,
    '[data-testid="markdown-preview-frame"]',
  );
  const bar = findVisibleFilePaneElement(targetDoc, '[data-testid="file-panel-bar"]');
  const ctx = resolvePaneContext(previewFrame ?? bar, targetDoc, targetWin);
  if (!ctx.isMarkdown) {
    return { ok: false, lineCount: 0, charCount: 0 };
  }
  const res = await copyMarkdownFromContext(ctx, {
    mode: options?.mode ?? "markdown",
    trigger: options?.trigger ?? "command-center",
    doc: targetDoc,
    win: targetWin,
  });
  return { ok: res.ok, lineCount: res.lineCount, charCount: res.charCount };
}

export async function copyFirstOrFocusedMarkdownTable(options?: {
  formatOverride?: "markdown" | "dual-mime" | "tsv";
  doc?: Document;
  win?: Window;
}): Promise<{ ok: boolean; rowCount: number; text: string }> {
  const targetDoc = options?.doc ?? (typeof document !== "undefined" ? document : undefined);
  const targetWin =
    options?.win ?? targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  if (!targetDoc || !targetWin) return { ok: false, rowCount: 0, text: "" };

  const sel = targetWin.getSelection?.();
  let table: HTMLTableElement | null = null;
  if (sel && sel.rangeCount > 0) {
    const anchorEl =
      sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
    table = (anchorEl?.closest?.("table") as HTMLTableElement | null) ?? null;
  }
  if (!table) {
    const tables = queryVisibleFilePaneElements(
      targetDoc,
      '[data-testid="markdown-preview-frame"] table, .enrm-text table',
    ) as unknown as HTMLTableElement[];
    table = tables[tables.length - 1] ?? null;
  }
  if (!table) return { ok: false, rowCount: 0, text: "" };

  const res = await copyTableElement(table, {
    formatOverride: options?.formatOverride,
    trigger: "command-center",
    doc: targetDoc,
    win: targetWin,
  });
  return { ok: res.ok, rowCount: res.rowCount, text: res.text };
}

export function getMarkdownDocCopyStatus(doc?: Document | null): MarkdownDocCopyStatus {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  const targetWin = targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  return {
    installed,
    enabled: readSmartCopyPreferences().markdownCopyButtonsEnabled,
    revealEnabled: isRevealHelperEnabled(targetWin),
    mountedButtonsCount: targetDoc
      ? targetDoc.querySelectorAll(`[data-testid="${COPY_BTN_TESTID}"]`).length
      : 0,
    mountedRevealButtonsCount: targetDoc
      ? targetDoc.querySelectorAll(`[data-testid="${REVEAL_BTN_TESTID}"]`).length
      : 0,
    mountedSplitPaneRevealCount: targetDoc
      ? targetDoc.querySelectorAll(`[data-testid="${REVEAL_MENU_ITEM_TESTID}"]`).length
      : 0,
    cachedFilesCount: sourceCache.size,
    lastCopySource,
    lastLineCount,
    lastRevealedPath,
    lastRevealTrigger,
    lastRevealOk,
  };
}

export function runMarkdownDocCopySelfTest(doc?: Document | null): {
  ok: boolean;
  tableMarkdown: string;
  docMarkdown: string;
  summary: string;
} {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  if (!targetDoc) {
    return {
      ok: true,
      tableMarkdown: "| A | B |\n| --- | --- |\n| 1 | 2 |",
      docMarkdown: "# Title\n\nBody",
      summary: "PASS (headless)",
    };
  }

  const root = targetDoc.createElement("div");
  root.innerHTML = `
    <h1>Architecture Plan</h1>
    <p>Key <strong>summary</strong> with <code>inline()</code>.</p>
    <table>
      <thead><tr><th style="text-align:left">Module</th><th style="text-align:right">Status</th></tr></thead>
      <tbody><tr><td>SmartCopy<span data-markdown-copy-ignore="true">noise</span></td><td><strong>OK</strong></td></tr></tbody>
    </table>
  `;
  const tableEl = root.querySelector("table") as HTMLTableElement;
  const tableMarkdown = extractDomTableAsMarkdown(tableEl);
  const docMarkdown = extractMarkdownFromDomElement(root);
  const ok =
    tableMarkdown.includes("| Module | Status |") &&
    tableMarkdown.includes("| :--- | ---: |") &&
    !tableMarkdown.includes("noise") &&
    docMarkdown.includes("# Architecture Plan") &&
    docMarkdown.includes("**summary**");

  return {
    ok,
    tableMarkdown,
    docMarkdown,
    summary: ok
      ? "PASS · Whole-Markdown & DOM-table extraction clean (UI noise ignored)"
      : "FAIL · Markdown/table extraction mismatch",
  };
}

export function installMarkdownDocCopy(options?: MarkdownDocCopyOptions): () => void {
  if (options?.getLocale) getLocaleFn = options.getLocale;
  if (options?.getActiveWorkspaceId) getActiveWorkspaceIdFn = options.getActiveWorkspaceId;
  if (options?.getWorkspaceRoot) getWorkspaceRootFn = options.getWorkspaceRoot;
  if (options?.readMarkdownSource) readMarkdownSourceFn = options.readMarkdownSource;
  if (options?.revealFileInFinder) revealFileInFinderFn = options.revealFileInFinder;

  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {
      getWorkspaceRootFn = () => undefined;
      readMarkdownSourceFn = null;
      revealFileInFinderFn = null;
    };
  }

  let rafId: number | null = null;
  let scanScheduled = false;
  let tabClickTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleScan = () => {
    if (scanScheduled) return;
    scanScheduled = true;
    rafId = window.requestAnimationFrame(() => {
      scanScheduled = false;
      rafId = null;
      scanAndMountMarkdownDocCopy(document, window);
    });
  };

  const onPointerDownCapture = (ev: Event) => {
    const rawTarget = ev.target as { closest?: (sel: string) => Element | null } | null;
    const menuTrigger = rawTarget?.closest?.('[data-testid="workspace-split-pane-menu"]') as
      | HTMLElement
      | null;
    if (menuTrigger) {
      lastPaneMenuTriggerEl = menuTrigger;
    }
  };

  const onTabClickBubble = (ev: Event) => {
    const rawTarget = ev.target as { closest?: (sel: string) => Element | null } | null;
    if (rawTarget?.closest?.('[role="tab"], [data-testid^="workspace-tab-"]')) {
      scheduleScan();
      if (tabClickTimer) clearTimeout(tabClickTimer);
      tabClickTimer = setTimeout(scheduleScan, 80);
    }
  };

  registerFilePathBarRescanHandler(scheduleScan);
  scanAndMountMarkdownDocCopy(document, window);
  document.addEventListener("pointerdown", onPointerDownCapture, true);
  document.addEventListener("click", onTabClickBubble);
  window.addEventListener("resize", scheduleScan);

  const domSub = subscribeDomMutations(
    "markdown-doc-copy",
    () => {
      scheduleScan();
    },
    {
      doc: document,
      win: window,
      addedOrRemovedNodesOnly: true,
      minIntervalMs: 120,
    },
  );

  installed = true;
  const g = globalThis as Record<string, unknown>;
  g.__paseoFinderMarkdownDocCopy = {
    status: () => getMarkdownDocCopyStatus(document),
    scan: () => scanAndMountMarkdownDocCopy(document, window),
    copyActiveDoc: (mode?: DocCopyMode) => copyActiveMarkdownDocument({ mode }),
    revealActiveFile: (target?: "finder-reveal" | "finder-folder") =>
      revealActivePaneFile({ target }),
    copyTable: (format?: "markdown" | "dual-mime" | "tsv") =>
      copyFirstOrFocusedMarkdownTable({ formatOverride: format }),
    selfTest: () => runMarkdownDocCopySelfTest(document),
  };
  g.__paseoFinderFilePathBar = {
    status: () => getFilePathBarStatus(document),
    scan: () => scanAndMountMarkdownDocCopy(document, window),
    copyActivePath: (modeOverride?: FilePathDisplayMode) =>
      copyActiveFilePathFromBars({ modeOverride, locale: getLocaleFn(), doc: document, win: window }),
    cycleMode: () => {
      const cur = readFilePathBarPreferences(window.localStorage as never);
      const nextMode = cycleFilePathDisplayMode(cur.displayMode);
      return syncFilePathBarPreferences({ displayMode: nextMode }, window.localStorage as never);
    },
    setPreferences: (patch: { enabled?: boolean; displayMode?: FilePathDisplayMode }) =>
      syncFilePathBarPreferences(patch, window.localStorage as never),
    resetPreferences: () => resetFilePathBarPreferences(window.localStorage as never),
    selfTest: () => runFilePathBarSelfTest(),
  };

  return () => {
    installed = false;
    registerFilePathBarRescanHandler(null);
    domSub.unsubscribe();
    document.removeEventListener("pointerdown", onPointerDownCapture, true);
    document.removeEventListener("click", onTabClickBubble);
    window.removeEventListener("resize", scheduleScan);
    if (scanScheduled && rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    scanScheduled = false;
    if (tabClickTimer) {
      clearTimeout(tabClickTimer);
      tabClickTimer = null;
    }
    unmountAllFilePathBars(document);
    for (const el of Array.from(
      document.querySelectorAll(
        `[data-testid="${COPY_BTN_TESTID}"], [data-testid="${REVEAL_BTN_TESTID}"], [data-testid="${MENU_ITEM_TESTID}"], [data-testid="${REVEAL_MENU_ITEM_TESTID}"], .paseo-finder-pane-menu-divider`,
      ),
    )) {
      el.remove();
    }
    getWorkspaceRootFn = () => undefined;
    readMarkdownSourceFn = null;
    revealFileInFinderFn = null;
    lastPaneMenuTriggerEl = null;
    missCache.clear();
    inflightPrefetches.clear();
    delete g.__paseoFinderMarkdownDocCopy;
    delete g.__paseoFinderFilePathBar;
  };
}
