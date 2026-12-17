/// <reference lib="dom" />
/**
 * Host-native File Path Breadcrumb Bar directly beneath Paseo's `[data-testid="file-panel-bar"]`.
 *
 * Mounts on every text, Markdown, HTML, and code file pane without altering Paseo's sealed app
 * bundle or adding a separate `document.body` MutationObserver (invoked from `markdown-doc-copy-web.ts`).
 *
 * Interactions:
 * - Click any ancestor directory segment: open that folder in Finder (`Shift+Click` copies its path)
 * - Click filename segment: copy displayed file path (`Shift+Click` relative, `Option+Click` reveal in Finder)
 * - Click mode chip (`~/` | `./` | `/`): cycle path display format live across all open panes
 * - Click copy icon: copy displayed path (`Shift+Click` relative, `Option+Click` full absolute)
 */

import {
  type BreadcrumbSegment,
  DEFAULT_FILE_PATH_BAR_PREFERENCES,
  type FilePathBarPreferences,
  type FilePathDisplayMode,
  type ResolvedFilePathInfo,
  collapseBreadcrumbSegmentsForWidth,
  cycleFilePathDisplayMode,
  estimateBreadcrumbMaxChars,
  formatModeBadgeLabel,
  normalizeFilePathDisplayMode,
  resolveFilePathInfo,
} from "../shared/file-path-bar";
import { writeDirectClipboardContent } from "./smart-copy-web";
import { syncPaseoThemeCssVariables } from "./theme-web";
import { showFinderNoticeToast } from "./web";

export const FILE_PATH_BAR_STORAGE_KEY = "paseo:finder-plugin:file-path-bar-prefs";
export const FILE_PATH_BAR_EVENT = "paseo:finder-file-path-bar-event";

const STYLE_ID = "paseo-finder-file-path-bar-style";
export const FILE_PATH_BAR_TESTID = "paseo-finder-file-path-bar";
export const FILE_PATH_COPY_BTN_TESTID = "paseo-finder-copy-path-btn";
export const FILE_PATH_MODE_BTN_TESTID = "paseo-finder-path-mode-btn";
const INJECTED_ATTR = "data-paseo-finder-injected";
const COPY_IGNORE_ATTR = "data-markdown-copy-ignore";
const SIG_ATTR = "data-paseo-path-sig";

const COPY_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const CHECK_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

export interface FilePathBarReceipt {
  at: string;
  action: "copy-path" | "open-folder" | "reveal-file" | "cycle-mode";
  path: string;
  mode: FilePathDisplayMode;
  ok: boolean;
}

export interface FilePathBarStatus {
  preferences: FilePathBarPreferences;
  source: "default" | "localStorage";
  mountedBarsCount: number;
  activePaths: string[];
  lastResolvedPath: string | null;
  lastReceipt: FilePathBarReceipt | null;
}

export interface FilePathBarSelfTestResult {
  ok: boolean;
  tildeSample: string;
  relativeSample: string;
  absoluteSample: string;
  narrowCollapsed: string;
  summary: string;
}

export type OpenFilePathTargetHandler = (input: {
  filePath: string;
  workspaceId?: string;
  target: "finder-reveal" | "finder-folder";
}) => Promise<{ ok: boolean; resolvedPath?: string; message?: string } | null>;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

let cachedPrefs: FilePathBarPreferences = { ...DEFAULT_FILE_PATH_BAR_PREFERENCES };
let cachedPrefsSource: "default" | "localStorage" = "default";
let lastResolvedPath: string | null = null;
let lastReceipt: FilePathBarReceipt | null = null;
let rescanRequestFn: (() => void) | null = null;

const barResizeObservers = new WeakMap<HTMLElement, ResizeObserver>();
const mountedPathsByBar = new WeakMap<HTMLElement, ResolvedFilePathInfo>();
const hydrationRetriedBars = new WeakSet<HTMLElement>();

export function registerFilePathBarRescanHandler(fn: (() => void) | null): void {
  rescanRequestFn = fn;
}

function emitStatusChanged(win?: Window | null): void {
  const targetWin = win ?? (typeof window !== "undefined" ? window : null);
  if (!targetWin?.dispatchEvent) return;
  try {
    targetWin.dispatchEvent(new CustomEvent(FILE_PATH_BAR_EVENT));
  } catch {
    // ignore
  }
}

function recordReceipt(entry: Omit<FilePathBarReceipt, "at">, win?: Window | null): void {
  lastReceipt = {
    at: new Date().toISOString(),
    ...entry,
  };
  emitStatusChanged(win);
}

export function readFilePathBarPreferences(
  storageOverride?: StorageLike | null,
): FilePathBarPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (!storage) {
    cachedPrefsSource = "default";
    return { ...cachedPrefs };
  }
  try {
    const raw = storage.getItem(FILE_PATH_BAR_STORAGE_KEY);
    if (!raw) {
      cachedPrefsSource = "default";
      return { ...DEFAULT_FILE_PATH_BAR_PREFERENCES };
    }
    const parsed = JSON.parse(raw) as Partial<FilePathBarPreferences>;
    const next: FilePathBarPreferences = {
      enabled: parsed.enabled !== false,
      displayMode: normalizeFilePathDisplayMode(parsed.displayMode),
    };
    cachedPrefs = next;
    cachedPrefsSource = "localStorage";
    return { ...next };
  } catch {
    cachedPrefsSource = "default";
    return { ...DEFAULT_FILE_PATH_BAR_PREFERENCES };
  }
}

export function syncFilePathBarPreferences(
  patch: Partial<FilePathBarPreferences>,
  storageOverride?: StorageLike | null,
): FilePathBarPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  const base = readFilePathBarPreferences(storage);
  const next: FilePathBarPreferences = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : base.enabled,
    displayMode:
      patch.displayMode !== undefined
        ? normalizeFilePathDisplayMode(patch.displayMode)
        : base.displayMode,
  };
  cachedPrefs = next;
  if (storage) {
    try {
      storage.setItem(FILE_PATH_BAR_STORAGE_KEY, JSON.stringify(next));
      cachedPrefsSource = "localStorage";
    } catch {
      // ignore
    }
  }
  emitStatusChanged();
  rescanRequestFn?.();
  return { ...next };
}

export function resetFilePathBarPreferences(
  storageOverride?: StorageLike | null,
): FilePathBarPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (storage?.removeItem) {
    try {
      storage.removeItem(FILE_PATH_BAR_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  cachedPrefs = { ...DEFAULT_FILE_PATH_BAR_PREFERENCES };
  cachedPrefsSource = "default";
  emitStatusChanged();
  rescanRequestFn?.();
  return { ...cachedPrefs };
}

export function subscribeFilePathBarStatus(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(FILE_PATH_BAR_EVENT, listener);
  return () => {
    window.removeEventListener(FILE_PATH_BAR_EVENT, listener);
  };
}

function getLabels(locale: string) {
  const zh = /^zh/i.test(locale);
  return {
    navAria: zh ? "文件路径" : "File path",
    openFolderTip: (dir: string) =>
      zh
        ? `在 Finder 中打开目录：${dir}（Shift+点击复制目录路径）`
        : `Open folder in Finder: ${dir} (Shift+Click: Copy folder path)`,
    fileSegmentTip: (abs: string) =>
      zh
        ? `${abs}\n点击复制路径 · Shift+点击复制相对路径 · Option+点击在 Finder 中显示`
        : `${abs}\nClick: Copy path · Shift+Click: Copy relative · Option+Click: Reveal in Finder`,
    ellipsisTip: (hidden: string[], abs: string) =>
      zh
        ? `已折叠路径：${hidden.join(" / ")}\n完整路径：${abs}（点击复制完整路径）`
        : `Collapsed: ${hidden.join(" / ")}\nFull path: ${abs} (Click to copy)`,
    copyBtnTip: (mode: FilePathDisplayMode) => {
      const modeName =
        mode === "tilde"
          ? zh
            ? "家目录简写路径"
            : "tilde path"
          : mode === "relative"
            ? zh
              ? "工作区相对路径"
              : "relative path"
            : zh
              ? "完整绝对路径"
              : "full path";
      return zh
        ? `复制${modeName}（Shift+点击：相对路径 · Option+点击：绝对路径）`
        : `Copy ${modeName} (Shift+Click: Relative · Option+Click: Absolute)`;
    },
    modeBtnTip: (mode: FilePathDisplayMode) => {
      const next = cycleFilePathDisplayMode(mode);
      const labelOf = (m: FilePathDisplayMode) =>
        m === "tilde"
          ? zh
            ? "家目录简写 (~/)"
            : "Home-shortened (~/)"
          : m === "relative"
            ? zh
              ? "工作区相对 (./)"
              : "Workspace-relative (./)"
            : zh
              ? "完整路径 (/)"
              : "Full absolute (/)";
      return zh
        ? `当前格式：${labelOf(mode)} · 点击切换为 ${labelOf(next)}`
        : `Format: ${labelOf(mode)} · Click to switch to ${labelOf(next)}`;
    },
    copiedPathToast: (p: string) => (zh ? `已复制路径：${p}` : `Copied path: ${p}`),
    openedFolderToast: (name: string) =>
      zh ? `已打开目录：${name}` : `Opened folder: ${name}`,
    revealedFileToast: (name: string) =>
      zh ? `已在 Finder 中显示：${name}` : `Revealed in Finder: ${name}`,
    openFailedToast: zh ? "无法在 Finder 中打开此路径" : "Could not open path in Finder",
  };
}

function injectFilePathBarStyles(doc: Document): void {
  const existing = doc.getElementById(STYLE_ID);
  const css = `
/* Paseo Direct File Path Breadcrumb Bar (paseo-powerpack) */
[data-testid="${FILE_PATH_BAR_TESTID}"] {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 28px;
  min-height: 28px;
  padding: 0 12px;
  box-sizing: border-box;
  flex-shrink: 0;
  background-color: var(--paseo-finder-surface-1, #fafafa);
  border-bottom: 1px solid var(--paseo-finder-border, rgba(128, 128, 128, 0.2));
  color: var(--paseo-finder-fg-muted, #71717a);
  font-size: 11.5px;
  line-height: 1.2;
  user-select: none;
  overflow: hidden;
}
[data-testid="${FILE_PATH_BAR_TESTID}"] .paseo-finder-path-nav {
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
[data-testid="${FILE_PATH_BAR_TESTID}"] .paseo-finder-path-seg {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--paseo-finder-fg-muted, #71717a);
  font-family: inherit;
  font-size: 11.5px;
  line-height: 1.25;
  padding: 2px 4px;
  margin: 0 -2px;
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background-color 110ms ease, color 110ms ease;
}
[data-testid="${FILE_PATH_BAR_TESTID}"] .paseo-finder-path-seg:hover {
  background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.14));
  color: var(--paseo-finder-fg, #1a1a1e);
}
[data-testid="${FILE_PATH_BAR_TESTID}"] .paseo-finder-path-seg[data-file="true"] {
  color: var(--paseo-finder-fg, #1a1a1e);
  font-weight: 500;
  flex-shrink: 1;
  min-width: 48px;
  max-width: none;
}
[data-testid="${FILE_PATH_BAR_TESTID}"] .paseo-finder-path-seg[data-ellipsis="true"] {
  color: var(--paseo-finder-fg-extra-muted, #a1a1aa);
  padding: 2px 4px;
}
[data-testid="${FILE_PATH_BAR_TESTID}"] .paseo-finder-path-sep {
  color: var(--paseo-finder-fg-extra-muted, #a1a1aa);
  opacity: 0.65;
  padding: 0 3px;
  font-size: 11px;
  flex-shrink: 0;
  pointer-events: none;
}
[data-testid="${FILE_PATH_BAR_TESTID}"] .paseo-finder-path-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
[data-testid="${FILE_PATH_MODE_BTN_TESTID}"] {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  min-width: 24px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--paseo-finder-fg-extra-muted, #a1a1aa);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  transition: background-color 110ms ease, color 110ms ease, border-color 110ms ease;
}
[data-testid="${FILE_PATH_MODE_BTN_TESTID}"]:hover {
  background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.14));
  border-color: var(--paseo-finder-border, rgba(128, 128, 128, 0.25));
  color: var(--paseo-finder-fg, #1a1a1e);
}
[data-testid="${FILE_PATH_COPY_BTN_TESTID}"] {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 20px;
  padding: 0;
  border-radius: 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--paseo-finder-fg-muted, #71717a);
  cursor: pointer;
  transition: background-color 110ms ease, color 110ms ease, border-color 110ms ease;
}
[data-testid="${FILE_PATH_COPY_BTN_TESTID}"]:hover {
  background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.14));
  color: var(--paseo-finder-fg, #1a1a1e);
}
[data-testid="${FILE_PATH_COPY_BTN_TESTID}"][data-copied="true"] {
  color: var(--paseo-finder-accent, #20744A);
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

function findExistingPathBarForFilePanelBar(bar: HTMLElement): HTMLElement | null {
  const next = bar.nextElementSibling as HTMLElement | null;
  if (next?.getAttribute?.("data-testid") === FILE_PATH_BAR_TESTID) {
    return next;
  }
  const parent = bar.parentElement;
  if (!parent) return null;
  for (const ch of Array.from(parent.children)) {
    if ((ch as HTMLElement).getAttribute?.("data-testid") === FILE_PATH_BAR_TESTID) {
      return ch as HTMLElement;
    }
  }
  return null;
}

function ensureResizeObserver(bar: HTMLElement, onResize: () => void): void {
  if (barResizeObservers.has(bar)) return;
  if (typeof ResizeObserver !== "function") return;
  try {
    let lastBucket = Math.round((bar.getBoundingClientRect?.().width ?? 0) / 24);
    const ro = new ResizeObserver(() => {
      const nextBucket = Math.round((bar.getBoundingClientRect?.().width ?? 0) / 24);
      if (nextBucket !== lastBucket) {
        lastBucket = nextBucket;
        onResize();
      }
    });
    ro.observe(bar);
    barResizeObservers.set(bar, ro);
  } catch {
    // ignore in minimal test environments
  }
}

export function disconnectFilePathBarResizeObserver(bar: HTMLElement): void {
  const ro = barResizeObservers.get(bar);
  if (ro) {
    ro.disconnect();
    barResizeObservers.delete(bar);
  }
}

async function copyTextWithToast(
  text: string,
  toastMsg: string,
  mode: FilePathDisplayMode,
  doc: Document,
  win: Window,
  flashBtn?: HTMLButtonElement | null,
): Promise<boolean> {
  const ok = await writeDirectClipboardContent(
    {
      plainText: text,
      trigger: "copy-button",
      modeUsed: "plain",
      toastMessage: toastMsg,
    },
    doc,
    win,
  );
  recordReceipt({ action: "copy-path", path: text, mode, ok }, win);
  if (ok && flashBtn) {
    flashBtn.setAttribute("data-copied", "true");
    if (typeof doc.createElementNS === "function") {
      flashBtn.innerHTML = CHECK_ICON_SVG;
    }
    setTimeout(() => {
      flashBtn.removeAttribute("data-copied");
      if (typeof doc.createElementNS === "function") {
        flashBtn.innerHTML = COPY_ICON_SVG;
      }
    }, 1200);
  }
  return ok;
}

async function openTargetPathInFinder(params: {
  targetPath: string;
  target: "finder-reveal" | "finder-folder";
  workspaceId?: string;
  mode: FilePathDisplayMode;
  locale: string;
  doc: Document;
  win: Window;
  openTarget?: OpenFilePathTargetHandler | null;
}): Promise<boolean> {
  const L = getLabels(params.locale);
  if (!params.openTarget) {
    showFinderNoticeToast(params.doc as never, params.win as never, L.openFailedToast, true);
    recordReceipt(
      {
        action: params.target === "finder-folder" ? "open-folder" : "reveal-file",
        path: params.targetPath,
        mode: params.mode,
        ok: false,
      },
      params.win,
    );
    return false;
  }
  try {
    const res = await params.openTarget({
      filePath: params.targetPath,
      workspaceId: params.workspaceId,
      target: params.target,
    });
    const ok = Boolean(res?.ok);
    const resolved = res?.resolvedPath || params.targetPath;
    const baseName = resolved.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || resolved;
    if (ok) {
      const msg =
        params.target === "finder-folder"
          ? L.openedFolderToast(baseName)
          : L.revealedFileToast(baseName);
      showFinderNoticeToast(params.doc as never, params.win as never, msg);
    } else {
      showFinderNoticeToast(
        params.doc as never,
        params.win as never,
        res?.message || L.openFailedToast,
        true,
      );
    }
    recordReceipt(
      {
        action: params.target === "finder-folder" ? "open-folder" : "reveal-file",
        path: resolved,
        mode: params.mode,
        ok,
      },
      params.win,
    );
    return ok;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    showFinderNoticeToast(params.doc as never, params.win as never, msg || L.openFailedToast, true);
    recordReceipt(
      {
        action: params.target === "finder-folder" ? "open-folder" : "reveal-file",
        path: params.targetPath,
        mode: params.mode,
        ok: false,
      },
      params.win,
    );
    return false;
  }
}

export interface MountFilePathBarOptions {
  filePath: string | null;
  workspaceId?: string;
  workspaceRoot?: string | null;
  locale: string;
  doc: Document;
  win: Window;
  openTarget?: OpenFilePathTargetHandler | null;
  onRequestRescan?: () => void;
}

export function mountFilePathBarForFilePanelBar(
  bar: HTMLElement,
  options: MountFilePathBarOptions,
): HTMLElement | null {
  const { doc, win, locale } = options;
  const existing = findExistingPathBarForFilePanelBar(bar);
  const prefs = readFilePathBarPreferences(win.localStorage as never);

  if (!prefs.enabled || !options.filePath || !options.filePath.trim()) {
    existing?.remove();
    mountedPathsByBar.delete(bar);
    return null;
  }

  const parent = bar.parentElement;
  if (!parent) return null;

  syncPaseoThemeCssVariables(doc, win);
  injectFilePathBarStyles(doc);

  const info = resolveFilePathInfo({
    rawPath: options.filePath,
    workspaceRoot: options.workspaceRoot,
    mode: prefs.displayMode,
  });
  lastResolvedPath = info.absolutePath;
  mountedPathsByBar.set(bar, info);

  const barWidth = bar.getBoundingClientRect?.().width ?? 640;
  const widthBucket = Math.round(barWidth / 24);
  const sig = `${prefs.displayMode}|${info.displayPath}|${info.absolutePath}|${widthBucket}|${locale}`;

  if (existing && existing.getAttribute(SIG_ATTR) === sig) {
    return existing;
  }

  const maxChars = estimateBreadcrumbMaxChars(barWidth);
  const visibleSegments = collapseBreadcrumbSegmentsForWidth(info.segments, maxChars);
  const L = getLabels(locale);

  const container = existing ?? doc.createElement("div");
  container.setAttribute("data-testid", FILE_PATH_BAR_TESTID);
  container.setAttribute(INJECTED_ATTR, "true");
  container.setAttribute(COPY_IGNORE_ATTR, "true");
  container.setAttribute(SIG_ATTR, sig);
  container.setAttribute("data-path-mode", info.modeUsed);
  container.setAttribute("data-absolute-path", info.absolutePath);
  container.setAttribute("data-display-path", info.displayPath);

  while (container.firstChild) {
    container.firstChild.remove();
  }

  const nav = doc.createElement("nav");
  nav.className = "paseo-finder-path-nav";
  nav.setAttribute("aria-label", L.navAria);
  nav.title = info.absolutePath;

  const actionsWrap = doc.createElement("div");
  actionsWrap.className = "paseo-finder-path-actions";

  const copyBtn = doc.createElement("button");
  copyBtn.type = "button";
  copyBtn.setAttribute("data-testid", FILE_PATH_COPY_BTN_TESTID);
  copyBtn.setAttribute(INJECTED_ATTR, "true");
  copyBtn.setAttribute(COPY_IGNORE_ATTR, "true");
  copyBtn.title = L.copyBtnTip(prefs.displayMode);
  copyBtn.setAttribute("aria-label", L.copyBtnTip(prefs.displayMode));
  if (typeof doc.createElementNS === "function") {
    copyBtn.innerHTML = COPY_ICON_SVG;
  } else {
    copyBtn.textContent = "Copy";
  }

  const modeBtn = doc.createElement("button");
  modeBtn.type = "button";
  modeBtn.setAttribute("data-testid", FILE_PATH_MODE_BTN_TESTID);
  modeBtn.setAttribute(INJECTED_ATTR, "true");
  modeBtn.setAttribute(COPY_IGNORE_ATTR, "true");
  modeBtn.textContent = formatModeBadgeLabel(prefs.displayMode);
  modeBtn.title = L.modeBtnTip(prefs.displayMode);
  modeBtn.setAttribute("aria-label", L.modeBtnTip(prefs.displayMode));

  const renderSegment = (seg: BreadcrumbSegment, index: number) => {
    if (index > 0) {
      const sep = doc.createElement("span");
      sep.className = "paseo-finder-path-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "/";
      nav.appendChild(sep);
    }

    const segBtn = doc.createElement("button");
    segBtn.type = "button";
    segBtn.className = "paseo-finder-path-seg";
    segBtn.setAttribute(INJECTED_ATTR, "true");
    segBtn.setAttribute(COPY_IGNORE_ATTR, "true");
    segBtn.setAttribute("data-path-segment", seg.targetPath);
    if (seg.isFile) segBtn.setAttribute("data-file", "true");
    if (seg.isEllipsis) segBtn.setAttribute("data-ellipsis", "true");
    segBtn.textContent = seg.label;

    if (seg.isEllipsis) {
      segBtn.title = L.ellipsisTip(seg.collapsedLabels ?? [], info.absolutePath);
      segBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        void copyTextWithToast(
          info.absolutePath,
          L.copiedPathToast(info.displayPath),
          prefs.displayMode,
          doc,
          win,
          copyBtn,
        );
      });
    } else if (seg.isFile) {
      segBtn.title = L.fileSegmentTip(info.absolutePath);
      segBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.altKey) {
          void openTargetPathInFinder({
            targetPath: info.absolutePath,
            target: "finder-reveal",
            workspaceId: options.workspaceId,
            mode: prefs.displayMode,
            locale,
            doc,
            win,
            openTarget: options.openTarget,
          });
          return;
        }
        const textToCopy = ev.shiftKey
          ? info.relativePath ?? info.tildePath
          : info.displayPath;
        void copyTextWithToast(
          textToCopy,
          L.copiedPathToast(textToCopy),
          prefs.displayMode,
          doc,
          win,
          copyBtn,
        );
      });
    } else {
      segBtn.title = L.openFolderTip(seg.targetPath);
      segBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.shiftKey) {
          void copyTextWithToast(
            seg.targetPath,
            L.copiedPathToast(seg.targetPath),
            prefs.displayMode,
            doc,
            win,
            copyBtn,
          );
          return;
        }
        void openTargetPathInFinder({
          targetPath: seg.targetPath,
          target: "finder-folder",
          workspaceId: options.workspaceId,
          mode: prefs.displayMode,
          locale,
          doc,
          win,
          openTarget: options.openTarget,
        });
      });
    }

    nav.appendChild(segBtn);
  };

  for (let i = 0; i < visibleSegments.length; i += 1) {
    renderSegment(visibleSegments[i]!, i);
  }

  modeBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const cur = readFilePathBarPreferences(win.localStorage as never);
    const nextMode = cycleFilePathDisplayMode(cur.displayMode);
    syncFilePathBarPreferences({ displayMode: nextMode }, win.localStorage as never);
    recordReceipt({ action: "cycle-mode", path: info.absolutePath, mode: nextMode, ok: true }, win);
    options.onRequestRescan?.();
  });

  copyBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const textToCopy = ev.shiftKey
      ? info.relativePath ?? info.tildePath
      : ev.altKey
        ? info.absolutePath
        : info.displayPath;
    void copyTextWithToast(
      textToCopy,
      L.copiedPathToast(textToCopy),
      prefs.displayMode,
      doc,
      win,
      copyBtn,
    );
  });

  actionsWrap.appendChild(modeBtn);
  actionsWrap.appendChild(copyBtn);
  container.appendChild(nav);
  container.appendChild(actionsWrap);

  if (!existing) {
    const nextSib = bar.nextElementSibling;
    if (nextSib) {
      parent.insertBefore(container, nextSib);
    } else {
      parent.appendChild(container);
    }
  }

  if (options.onRequestRescan) {
    ensureResizeObserver(bar, options.onRequestRescan);
    // One-shot cold-load retry when workspaceRoot hasn't hydrated from useSessionStore yet
    if (!options.workspaceRoot && !info.absolutePath.startsWith("/") && !hydrationRetriedBars.has(bar)) {
      hydrationRetriedBars.add(bar);
      setTimeout(() => options.onRequestRescan?.(), 400);
    }
  }

  return container;
}

export function unmountAllFilePathBars(doc: Document): void {
  const fileBars = Array.from(doc.querySelectorAll<HTMLElement>('[data-testid="file-panel-bar"]'));
  for (const bar of fileBars) {
    disconnectFilePathBarResizeObserver(bar);
    mountedPathsByBar.delete(bar);
  }
  for (const el of Array.from(doc.querySelectorAll(`[data-testid="${FILE_PATH_BAR_TESTID}"]`))) {
    el.remove();
  }
}

export async function copyActiveFilePathFromBars(options?: {
  modeOverride?: FilePathDisplayMode;
  locale?: string;
  doc?: Document;
  win?: Window;
}): Promise<{ ok: boolean; path: string }> {
  const targetDoc = options?.doc ?? (typeof document !== "undefined" ? document : undefined);
  const targetWin =
    options?.win ?? targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  if (!targetDoc || !targetWin) return { ok: false, path: "" };

  const allPathBars = Array.from(
    targetDoc.querySelectorAll<HTMLElement>(`[data-testid="${FILE_PATH_BAR_TESTID}"]`),
  );
  const pathBar =
    allPathBars.find((el) => {
      const r = el.getBoundingClientRect?.();
      return Boolean(r && r.width > 0 && r.height > 0);
    }) ?? allPathBars[0] ?? null;
  if (!pathBar) return { ok: false, path: "" };

  const abs = pathBar.getAttribute("data-absolute-path") ?? "";
  const disp = pathBar.getAttribute("data-display-path") ?? abs;
  const prefs = readFilePathBarPreferences(targetWin.localStorage as never);
  const effectiveMode = options?.modeOverride ?? prefs.displayMode;
  const targetPath =
    options?.modeOverride === "absolute"
      ? abs
      : options?.modeOverride === "tilde" || options?.modeOverride === "relative"
        ? resolveFilePathInfo({ rawPath: abs, mode: options.modeOverride }).displayPath
        : disp;
  if (!targetPath) return { ok: false, path: "" };

  const locale = options?.locale ?? targetWin.navigator?.language ?? "en";
  const L = getLabels(locale);
  const copyBtn = pathBar.querySelector<HTMLButtonElement>(
    `[data-testid="${FILE_PATH_COPY_BTN_TESTID}"]`,
  );
  const ok = await copyTextWithToast(
    targetPath,
    L.copiedPathToast(targetPath),
    effectiveMode,
    targetDoc,
    targetWin,
    copyBtn,
  );
  return { ok, path: targetPath };
}

export function getFilePathBarStatus(doc?: Document | null): FilePathBarStatus {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  const targetWin = targetDoc?.defaultView ?? (typeof window !== "undefined" ? window : null);
  const prefs = readFilePathBarPreferences(targetWin?.localStorage as never);
  const mountedBars = targetDoc
    ? Array.from(targetDoc.querySelectorAll<HTMLElement>(`[data-testid="${FILE_PATH_BAR_TESTID}"]`))
    : [];
  const activePaths = mountedBars
    .map((el) => el.getAttribute("data-display-path") || el.getAttribute("data-absolute-path") || "")
    .filter(Boolean);
  return {
    preferences: prefs,
    source: cachedPrefsSource,
    mountedBarsCount: mountedBars.length,
    activePaths,
    lastResolvedPath,
    lastReceipt,
  };
}

export function runFilePathBarSelfTest(): FilePathBarSelfTestResult {
  const sampleRoot = "/Users/example/workspace/knowledge-vault";
  const sampleRel = "02 - Initiatives/2026-11-20-alpha/00-workbench.md";

  const tildeInfo = resolveFilePathInfo({
    rawPath: sampleRel,
    workspaceRoot: sampleRoot,
    mode: "tilde",
  });
  const relInfo = resolveFilePathInfo({
    rawPath: sampleRel,
    workspaceRoot: sampleRoot,
    mode: "relative",
  });
  const absInfo = resolveFilePathInfo({
    rawPath: sampleRel,
    workspaceRoot: sampleRoot,
    mode: "absolute",
  });
  const collapsed = collapseBreadcrumbSegmentsForWidth(tildeInfo.segments, 38)
    .map((s) => s.label)
    .join(" / ");

  const ok =
    tildeInfo.displayPath === "~/workspace/knowledge-vault/02 - Initiatives/2026-11-20-alpha/00-workbench.md" &&
    relInfo.displayPath === sampleRel &&
    absInfo.displayPath === `${sampleRoot}/${sampleRel}` &&
    collapsed.startsWith("~ / … /") &&
    collapsed.endsWith("/ 00-workbench.md");

  return {
    ok,
    tildeSample: tildeInfo.displayPath,
    relativeSample: relInfo.displayPath,
    absoluteSample: absInfo.displayPath,
    narrowCollapsed: collapsed,
    summary: ok
      ? `PASS · tilde/relative/absolute + middle-collapse (${collapsed})`
      : "FAIL · file path formatter check mismatch",
  };
}
