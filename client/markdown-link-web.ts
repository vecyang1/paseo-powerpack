import { Platform } from "react-native";
import {
  DEFAULT_MARKDOWN_LINK_PREFERENCES,
  DEFAULT_MARKDOWN_LINK_SAMPLE,
  type MarkdownLineAnchor,
  type MarkdownLinkPreferences,
  type ParsedMarkdownLinkTarget,
  type ResolveMarkdownLinkInput,
  type ResolveMarkdownLinkOutput,
  decodeMarkdownUriSafe,
  encodeMarkdownLinkDestination,
  isMarkdownDocumentPath,
  isPlausibleSpaceInlineCodeFileToken,
  normalizeMarkdownLinksForPaseo,
  parseMarkdownLinkTarget,
  patchPaseoLinkRecognitionRegex,
  repairMarkdownAstCjkLinks,
  shouldOpenMarkdownLineInPreview,
  slugifyMarkdownHeading,
  splitAutolinkWithCjkPunctuation,
  stripTrailingCjkPunctuationFromUrl,
} from "../shared/markdown-link-contracts";
import {
  extractHttpUrls,
  inferWebUrlForSitePath,
  isSiteRelativePathToken,
} from "../shared/site-path-web-link";
import { subscribeDomMutations } from "./dom-observer-bus";
import { getMetroModuleMap, requireMetroExport } from "./metro-registry";
import { syncPaseoThemeCssVariables } from "./theme-web";
import {
  findActiveFileTabPath,
  getWebWindow,
  resolveCurrentActiveWorkspaceId,
  showFinderNoticeToast,
} from "./web";

export const MARKDOWN_LINK_STORAGE_KEY = "paseo:finder-plugin:markdown-link-prefs";
export const MARKDOWN_LINK_EVENT = "paseo:finder-markdown-link-event";

export interface MarkdownLinkReceipt {
  at: string;
  trigger:
    | "metro-resolve"
    | "dom-wikilink"
    | "dom-cjk-url"
    | "heading-anchor"
    | "cross-file-heading"
    | "line-preview-scroll"
    | "site-path-web"
    | "self-test";
  rawLink: string;
  resolvedTarget: string;
  strategy: string;
  ok: boolean;
}

export interface MarkdownLinkStatus {
  preferences: MarkdownLinkPreferences;
  source: "default" | "localStorage";
  metroHookInstalled: boolean;
  hookedExports: string[];
  wikiLinksConvertedTotal: number;
  spaceLinksEncodedTotal: number;
  cjkUrlBoundariesFixedTotal: number;
  cjkUrlAstRepairedTotal: number;
  cjkUrlDomHealedTotal: number;
  domWikiLinksHealedTotal: number;
  linksResolvedTotal: number;
  sitePathWebOpenedTotal: number;
  headingJumpsTotal: number;
  linePreviewJumpsTotal: number;
  cachedHomeDir: string | null;
  receipts: MarkdownLinkReceipt[];
}

export interface MarkdownLinkSelfTestResult {
  ok: boolean;
  inputSample: string;
  normalizedMarkdown: string;
  wikiLinksConverted: number;
  spaceLinksEncoded: number;
  cjkUrlBoundariesFixed: number;
  cjkUrlBoundaryProtected: boolean;
  /** Inline-code link labels come back intact instead of leaking an `MDLINKMASK<n>` token. */
  nestedMaskRestored: boolean;
  /** Markdown `#L` links stay in Preview while code `#L` links and Shift+Click still jump to Source. */
  linePreviewPolicyProtected: boolean;
  idempotent: boolean;
  codeBlockProtected: boolean;
  headingSlugSample: string;
  rpcResolution?: ResolveMarkdownLinkOutput | null;
  summary: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

let currentPrefs: MarkdownLinkPreferences = { ...DEFAULT_MARKDOWN_LINK_PREFERENCES };
let currentPrefsSource: "default" | "localStorage" = "default";
let metroHookInstalled = false;
const hookedExportsSet = new Set<string>();
let wikiLinksConvertedTotal = 0;
let spaceLinksEncodedTotal = 0;
let cjkUrlBoundariesFixedTotal = 0;
let cjkUrlAstRepairedTotal = 0;
let cjkUrlDomHealedTotal = 0;
let domWikiLinksHealedTotal = 0;
let linksResolvedTotal = 0;
let sitePathWebOpenedTotal = 0;
let headingJumpsTotal = 0;
let linePreviewJumpsTotal = 0;
let cachedHomeDir: string | null = null;
const receipts: MarkdownLinkReceipt[] = [];
const wrappedOnLinkPressMap = new WeakMap<
  (link: { url: string; sourceType?: string }) => unknown,
  (link: { url: string; sourceType?: string }) => unknown
>();

type ResolveLinkRpcFn = (input: ResolveMarkdownLinkInput) => Promise<ResolveMarkdownLinkOutput>;
type OpenDirectoryFallbackFn = (absPath: string, workspaceId?: string) => Promise<unknown>;
let activeResolveRpc: ResolveLinkRpcFn | null = null;
let activeOpenDirFallback: OpenDirectoryFallbackFn | null = null;

interface LinkLookupMeta {
  rawToken: string;
  parsed: ParsedMarkdownLinkTarget;
  workspaceRoot?: string;
  relativePathBase?: string;
}

const targetMetaMap = new WeakMap<object, LinkLookupMeta>();
const lookupQueryMetaMap = new Map<string, LinkLookupMeta>();
const resolvedLinkCache = new Map<string, ResolveMarkdownLinkOutput>();
const MAX_CACHE_ENTRIES = 240;

interface PendingCrossFileNavigation {
  pathHint: string;
  headingAnchor: string | null;
  lineAnchor: MarkdownLineAnchor | null;
  ensurePreview: boolean;
  previewSwitchAttempts: number;
  previousTabPath: string | null;
  expiresAt: number;
}
let pendingCrossFileNavigation: PendingCrossFileNavigation | null = null;
let currentWrappedPrepare: unknown = null;
let currentWrappedParseSync: unknown = null;
let currentWrappedParseAsync: unknown = null;
let currentWrappedEnriched: unknown = null;
let currentWrappedClassify: unknown = null;
let currentWrappedForRes: unknown = null;
let currentWrappedFetch: unknown = null;

function emitStatusChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(MARKDOWN_LINK_EVENT));
  } catch {
    // ignore
  }
}

function recordReceipt(entry: Omit<MarkdownLinkReceipt, "at">): void {
  receipts.unshift({
    at: new Date().toISOString(),
    ...entry,
  });
  if (receipts.length > 24) {
    receipts.length = 24;
  }
  emitStatusChanged();
}

function inferHomeDirFromPath(pathStr?: string | null): void {
  if (cachedHomeDir || !pathStr) return;
  const normalized = pathStr.replace(/\\/g, "/");
  const match = normalized.match(/^(\/(?:Users|home)\/[^/]+)(?:\/|$)/);
  if (match?.[1]) {
    cachedHomeDir = match[1];
  }
}

function expandTildeWithCachedHome(rawPath: string): string {
  if (!cachedHomeDir) return rawPath;
  if (rawPath === "~") return cachedHomeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return `${cachedHomeDir}/${rawPath.slice(2)}`;
  }
  return rawPath;
}

export function readMarkdownLinkPreferences(
  storageOverride?: StorageLike | null,
): MarkdownLinkPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (!storage) {
    currentPrefsSource = "default";
    return { ...DEFAULT_MARKDOWN_LINK_PREFERENCES };
  }
  try {
    const raw = storage.getItem(MARKDOWN_LINK_STORAGE_KEY);
    if (!raw) {
      currentPrefsSource = "default";
      return { ...DEFAULT_MARKDOWN_LINK_PREFERENCES };
    }
    const parsed = JSON.parse(raw) as Partial<MarkdownLinkPreferences>;
    currentPrefsSource = "localStorage";
    return {
      enabled: parsed.enabled !== false,
      enableWikiLinks: parsed.enableWikiLinks !== false,
      enableSpacePathLinks: parsed.enableSpacePathLinks !== false,
      enableHeadingAnchors: parsed.enableHeadingAnchors !== false,
      enableExtensionlessMdFallback: parsed.enableExtensionlessMdFallback !== false,
      enableCjkUrlPunctuationBoundary: parsed.enableCjkUrlPunctuationBoundary !== false,
      enableSitePathWebLinks: parsed.enableSitePathWebLinks !== false,
      openMarkdownLineLinksInPreview: parsed.openMarkdownLineLinksInPreview !== false,
    };
  } catch {
    currentPrefsSource = "default";
    return { ...DEFAULT_MARKDOWN_LINK_PREFERENCES };
  }
}

export function syncMarkdownLinkPreferences(
  updates: Partial<MarkdownLinkPreferences>,
  storageOverride?: StorageLike | null,
): MarkdownLinkPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  const base = readMarkdownLinkPreferences(storage);
  const next: MarkdownLinkPreferences = {
    ...base,
    ...updates,
  };
  currentPrefs = next;
  resolvedLinkCache.clear();
  if (storage) {
    try {
      storage.setItem(MARKDOWN_LINK_STORAGE_KEY, JSON.stringify(next));
      currentPrefsSource = "localStorage";
    } catch {
      // ignore
    }
  }
  emitStatusChanged();
  return next;
}

export function resetMarkdownLinkPreferences(
  storageOverride?: StorageLike | null,
): MarkdownLinkPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (storage?.removeItem) {
    try {
      storage.removeItem(MARKDOWN_LINK_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  currentPrefs = { ...DEFAULT_MARKDOWN_LINK_PREFERENCES };
  currentPrefsSource = "default";
  resolvedLinkCache.clear();
  emitStatusChanged();
  return { ...currentPrefs };
}

export function getMarkdownLinkStatus(): MarkdownLinkStatus {
  return {
    preferences: { ...currentPrefs },
    source: currentPrefsSource,
    metroHookInstalled,
    hookedExports: [...hookedExportsSet],
    wikiLinksConvertedTotal,
    spaceLinksEncodedTotal,
    cjkUrlBoundariesFixedTotal,
    cjkUrlAstRepairedTotal,
    cjkUrlDomHealedTotal,
    domWikiLinksHealedTotal,
    linksResolvedTotal,
    sitePathWebOpenedTotal,
    headingJumpsTotal,
    linePreviewJumpsTotal,
    cachedHomeDir,
    receipts: [...receipts],
  };
}

export async function runMarkdownLinkSelfTest(
  sampleInput = DEFAULT_MARKDOWN_LINK_SAMPLE,
  options?: {
    workspaceId?: string;
    workspaceRoot?: string;
    sourceFilePath?: string;
    resolveRpc?: ResolveLinkRpcFn | null;
  },
): Promise<MarkdownLinkSelfTestResult> {
  const firstPass = normalizeMarkdownLinksForPaseo(sampleInput, currentPrefs);
  const secondPass = normalizeMarkdownLinksForPaseo(firstPass.text, currentPrefs);
  const idempotent =
    firstPass.text === secondPass.text &&
    secondPass.wikiLinksConverted === 0 &&
    secondPass.cjkUrlBoundariesFixed === 0;

  const codeProbe = normalizeMarkdownLinksForPaseo(
    "`[[not/converted]]`\n```md\n[[also/not/converted]]\nhttps://example.com/code。\n```",
    currentPrefs,
  );
  const codeBlockProtected =
    codeProbe.wikiLinksConverted === 0 &&
    codeProbe.cjkUrlBoundariesFixed === 0 &&
    codeProbe.text.includes("`[[not/converted]]`") &&
    codeProbe.text.includes("https://example.com/code。");

  const cjkUrlProbe = normalizeMarkdownLinksForPaseo(
    "已上线至 https://docs.example.com/intake。",
    currentPrefs,
  );
  const cjkUrlBoundaryProtected =
    !currentPrefs.enableCjkUrlPunctuationBoundary ||
    (cjkUrlProbe.text === "已上线至 <https://docs.example.com/intake>。" &&
      cjkUrlProbe.cjkUrlBoundariesFixed === 1);

  // A link whose label is inline code is masked twice (code span, then the whole link); a leaked
  // inner token renders as "MDLINKMASK<n>" in place of the label.
  const nestedMaskProbe = normalizeMarkdownLinksForPaseo(
    "见 [`o/r`](https://github.com/o/r)，以及 https://example.com/x。",
    currentPrefs,
  );
  const nestedMaskRestored =
    !nestedMaskProbe.text.includes("MDLINKMASK") &&
    nestedMaskProbe.text.includes("[`o/r`](https://github.com/o/r)");

  const headingSlugSample = slugifyMarkdownHeading("2. 重估“有出息”与工作快乐的稀缺性");
  const linePreviewPolicyProtected =
    shouldOpenMarkdownLineInPreview("notes/profile.md", {
      lineStart: 66,
      openMarkdownLineLinksInPreview: true,
    }) === true &&
    shouldOpenMarkdownLineInPreview("src/app.ts", {
      lineStart: 66,
      openMarkdownLineLinksInPreview: true,
    }) === false &&
    shouldOpenMarkdownLineInPreview("notes/profile.md", {
      lineStart: 66,
      openMarkdownLineLinksInPreview: true,
      forceSourceMode: true,
    }) === false &&
    shouldOpenMarkdownLineInPreview("notes/profile.md", {
      lineStart: 66,
      openMarkdownLineLinksInPreview: false,
    }) === false;

  let rpcResolution: ResolveMarkdownLinkOutput | null = null;
  const rpcFn = options?.resolveRpc ?? activeResolveRpc;
  if (rpcFn) {
    const trimmed = sampleInput.trim();
    const firstWiki = trimmed.match(/\[\[([^[\]\r\n]+)\]\]/);
    const firstMdLink = trimmed.match(/\[[^\]]+\]\(([^)\r\n]+)\)/);
    const probeLink = firstWiki ? `[[${firstWiki[1]}]]` : firstMdLink ? firstMdLink[1]! : trimmed.split(/\r?\n/)[0]!;
    if (probeLink) {
      try {
        rpcResolution = await rpcFn({
          rawLink: probeLink,
          workspaceId: options?.workspaceId,
          workspaceRoot: options?.workspaceRoot,
          sourceFilePath: options?.sourceFilePath,
          allowExtensionlessMd: currentPrefs.enableExtensionlessMdFallback,
          contextUrls: extractHttpUrls(sampleInput),
          allowSitePathWeb: currentPrefs.enableSitePathWebLinks,
        });
      } catch {
        rpcResolution = null;
      }
    }
  }

  const ok =
    idempotent &&
    codeBlockProtected &&
    cjkUrlBoundaryProtected &&
    nestedMaskRestored &&
    linePreviewPolicyProtected &&
    headingSlugSample.length > 0;
  recordReceipt({
    trigger: "self-test",
    rawLink: sampleInput.slice(0, 64).replace(/\s+/g, " "),
    resolvedTarget:
      rpcResolution?.resolvedPath ?? rpcResolution?.webUrl ?? rpcResolution?.kind ?? firstPass.text.slice(0, 64),
    strategy: rpcResolution?.matchedStrategy ?? "pure-normalizer",
    ok,
  });

  return {
    ok,
    inputSample: sampleInput,
    normalizedMarkdown: firstPass.text,
    wikiLinksConverted: firstPass.wikiLinksConverted,
    spaceLinksEncoded: firstPass.spaceLinksEncoded,
    cjkUrlBoundariesFixed: firstPass.cjkUrlBoundariesFixed,
    cjkUrlBoundaryProtected,
    nestedMaskRestored,
    linePreviewPolicyProtected,
    idempotent,
    codeBlockProtected,
    headingSlugSample,
    rpcResolution,
    summary: `${firstPass.wikiLinksConverted} WikiLinks, ${firstPass.spaceLinksEncoded} space paths, ${firstPass.cjkUrlBoundariesFixed} CJK URL guards, linePreview=${linePreviewPolicyProtected}, idempotent=${idempotent}`,
  };
}

function injectMarkdownLinkStyles(doc: Document): void {
  const styleId = "paseo-finder-markdown-link-styles";
  if (doc.getElementById(styleId)) return;
  const style = doc.createElement("style");
  style.id = styleId;
  style.textContent = `
@keyframes paseoFinderHeadingFlash {
  0% { background-color: var(--paseo-finder-surface-2, rgba(128, 128, 128, 0.22)); }
  100% { background-color: transparent; }
}
[data-paseo-heading-flash="true"] {
  border-radius: 6px;
  animation: paseoFinderHeadingFlash 1.5s ease-out forwards;
}
tr[data-paseo-heading-flash="true"] > td,
tr[data-paseo-heading-flash="true"] > th {
  animation: paseoFinderHeadingFlash 1.6s ease-out forwards;
}
[data-testid="markdown-preview-frame"] h1,
[data-testid="markdown-preview-frame"] h2,
[data-testid="markdown-preview-frame"] h3,
[data-testid="markdown-preview-frame"] h4,
[data-testid="markdown-preview-frame"] h5,
[data-testid="markdown-preview-frame"] h6,
[data-testid="markdown-preview-frame"] tr {
  scroll-margin-top: 24px;
}
a[data-paseo-healed-wikilink="true"] {
  color: var(--paseo-finder-accent, inherit);
  text-decoration: none;
  cursor: pointer;
  overflow-wrap: anywhere;
}
a[data-paseo-healed-wikilink="true"]:hover {
  text-decoration: underline;
}
`;
  (doc.head ?? doc.documentElement)?.appendChild(style);
}

function listVisibleMarkdownPreviewFrames(doc: Document): HTMLElement[] {
  const frames = Array.from(
    doc.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
  );
  if (frames.length === 0) return [];
  const visible = frames.filter((f) => {
    const rect = f.getBoundingClientRect?.();
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  });
  return visible.length > 0 ? visible : [frames[frames.length - 1]!];
}

function findVisibleMarkdownPreviewFrame(doc: Document): HTMLElement | null {
  const visible = listVisibleMarkdownPreviewFrames(doc);
  return visible[visible.length - 1] ?? null;
}

export function findOwningWorkspaceIdForPath(resolvedPath: string): {
  workspaceId: string | null;
  relativePath: string | null;
} {
  const normFile = resolvedPath.replace(/\\/g, "/");
  let bestWsId: string | null = null;
  let bestRel: string | null = null;
  let bestRootLen = -1;

  const considerWorkspace = (idRaw: unknown, dirRaw: unknown) => {
    const id = typeof idRaw === "string" ? idRaw : "";
    const dir =
      typeof dirRaw === "string" ? dirRaw.replace(/\\/g, "/").replace(/\/+$/, "") : "";
    if (!dir || !id) return;
    if (normFile === dir || normFile.startsWith(`${dir}/`)) {
      if (dir.length > bestRootLen) {
        bestRootLen = dir.length;
        bestWsId = id;
        bestRel = normFile === dir ? "." : normFile.slice(dir.length + 1);
      }
    }
  };

  try {
    const hit = requireMetroExport("useSessionStore", getWebWindow() as never);
    const useSessionStore = hit?.exports?.useSessionStore as
      | { getState?: () => { sessions?: Record<string, any> } }
      | undefined;
    const sessions = useSessionStore?.getState?.()?.sessions ?? {};
    for (const sess of Object.values(sessions)) {
      if (!sess || typeof sess !== "object") continue;
      const wsEntries: Array<[string, any]> =
        sess.workspaces instanceof Map
          ? Array.from(sess.workspaces.entries())
          : sess.workspaces && typeof sess.workspaces === "object"
            ? Object.entries(sess.workspaces)
            : [];
      for (const [key, ws] of wsEntries) {
        considerWorkspace(
          ws?.id ?? key,
          ws?.directory ?? ws?.workspaceDirectory ?? ws?.rootPath ?? ws?.cwd,
        );
      }
    }
  } catch {
    // Ignore and fall back to legacy host store
  }

  const store = (globalThis as Record<string, any>).__paseoHostRuntimeStore;
  if (store?.controllers?.values) {
    for (const ctrl of store.controllers.values() as Iterable<any>) {
      const snap = ctrl?.getSnapshot?.() ?? ctrl?.state ?? null;
      for (const ws of snap?.workspaces ?? []) {
        considerWorkspace(ws?.id, ws?.directory ?? ws?.workspaceDirectory);
      }
    }
  }
  return { workspaceId: bestWsId, relativePath: bestRel };
}

export function resolveActivePreviewFilePath(
  doc: Document,
  win: unknown,
  activeWsId?: string,
  originEl?: Element | null,
): string | null {
  // 0. Direct pane-local tab inspection when originEl sits inside a WorkspaceDesktopTabsRow pane
  if (originEl) {
    let anc: Element | null = originEl;
    while (anc && anc !== doc.body) {
      const tabRows = anc.querySelectorAll?.('[data-testid="workspace-tabs-row"]');
      const splitMenus = anc.querySelectorAll?.('[data-testid="workspace-split-pane-menu"]');
      const fileBars = anc.querySelectorAll?.('[data-testid="file-panel-bar"]');
      if (
        (tabRows && tabRows.length > 1) ||
        (splitMenus && splitMenus.length > 1) ||
        (fileBars && fileBars.length > 1)
      ) {
        break;
      }
      const selectedTabs = anc.querySelectorAll?.(
        '[data-testid^="workspace-tab-"][aria-selected="true"], [role="tab"][aria-selected="true"], [data-selected="true"]',
      );
      if (selectedTabs && selectedTabs.length === 1) {
        const selectedTab = selectedTabs[0]!;
        const tid = selectedTab.getAttribute?.("data-testid") ?? "";
        if (tid.startsWith("workspace-tab-file_")) {
          const directPath = tid.slice("workspace-tab-file_".length);
          if (directPath) return directPath;
        }
        if (tid.startsWith("workspace-tab-") && !tid.startsWith("workspace-tab-plugin_")) {
          // Active tab in this specific pane is an agent/terminal/diff/files tab, not a file
          return null;
        }
        break;
      }
      anc = anc.parentElement;
    }
  }

  const storeHit = requireMetroExport("useWorkspaceLayoutStore", win as never);
  const useStore = storeHit?.exports?.useWorkspaceLayoutStore as
    | { getState?: () => { layoutByWorkspace?: Record<string, any> } }
    | undefined;
  let layoutByWs = useStore?.getState?.()?.layoutByWorkspace;
  if (!layoutByWs || typeof layoutByWs !== "object") {
    try {
      const rawJson = (win as { localStorage?: Storage } | null)?.localStorage?.getItem(
        "workspace-layout-state",
      );
      if (rawJson) {
        const parsed = JSON.parse(rawJson);
        layoutByWs = (parsed?.state ?? parsed)?.layoutByWorkspace;
      }
    } catch {
      // ignore
    }
  }
  if (layoutByWs && typeof layoutByWs === "object") {
    const cleanWs = (activeWsId ?? "").replace(/^[^:]+:/, "").trim();
    const wsKey =
      (cleanWs
        ? Object.keys(layoutByWs).find((k) => k === cleanWs || k.endsWith(`:${cleanWs}`))
        : null) ?? Object.keys(layoutByWs)[0];
    const entry = wsKey ? layoutByWs[wsKey] : null;
    if (entry && typeof entry === "object") {
      const panes: any[] = [];
      const collectPanes = (node: any): void => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node.tabs) && !node.hidden) panes.push(node);
        if (node.pane && typeof node.pane === "object") collectPanes(node.pane);
        if (node.group && typeof node.group === "object") collectPanes(node.group);
        if (Array.isArray(node.panes)) {
          for (const p of node.panes) collectPanes(p);
        }
        if (Array.isArray(node.children)) {
          for (const c of node.children) collectPanes(c);
        }
        if (node.root) collectPanes(node.root);
      };
      collectPanes(entry);

      const filePanes: Array<{ pane: any; filePath: string }> = [];
      for (const pane of panes) {
        const tabs = Array.isArray(pane?.tabs) ? pane.tabs : [];
        const focusedId = pane?.focusedTabId ?? pane?.activeTabId;
        const activeTab =
          (focusedId ? tabs.find((t: any) => (t?.tabId ?? t?.id) === focusedId) : null) ??
          tabs[tabs.length - 1];
        if (activeTab?.target?.kind === "file" && typeof activeTab.target.path === "string") {
          filePanes.push({ pane, filePath: activeTab.target.path });
        }
      }

      // Split-pane disambiguation: match the exact pane containing originEl before falling back to focusedPaneId
      if (filePanes.length > 0 && originEl) {
        let anc: Element | null = originEl;
        while (anc && anc !== doc.body) {
          const selectedTabs = anc.querySelectorAll?.(
            '[data-testid^="workspace-tab-"][aria-selected="true"], [role="tab"][aria-selected="true"], [data-selected="true"]',
          );
          if (selectedTabs && selectedTabs.length === 1) {
            const tabLabel = (selectedTabs[0]!.textContent ?? "").trim().toLowerCase();
            if (tabLabel) {
              const matched = filePanes.find(({ filePath }) => {
                const norm = filePath.replace(/\\/g, "/").toLowerCase();
                const base = norm.split("/").pop() ?? norm;
                const stem = base.replace(/\.[^.]+$/, "");
                return tabLabel.includes(base) || (stem.length >= 3 && tabLabel.includes(stem));
              });
              if (matched) return matched.filePath;
            }
            break;
          }
          anc = anc.parentElement;
        }

        const originFrame = originEl.closest?.(
          '[data-testid="markdown-preview-frame"]',
        ) as HTMLElement | null;
        if (originFrame && filePanes.length > 1) {
          const visibleFrames = listVisibleMarkdownPreviewFrames(doc)
            .slice()
            .sort(
              (a, b) =>
                (a.getBoundingClientRect?.()?.left ?? 0) -
                (b.getBoundingClientRect?.()?.left ?? 0),
            );
          const frameIdx = visibleFrames.indexOf(originFrame);
          if (frameIdx >= 0 && visibleFrames.length === filePanes.length) {
            return filePanes[frameIdx]!.filePath;
          }
        }
      }

      const focusedId = entry.focusedPaneId;
      filePanes.sort((a, b) => (a.pane?.id === focusedId ? -1 : b.pane?.id === focusedId ? 1 : 0));
      if (filePanes.length > 0) {
        return filePanes[0]!.filePath;
      }
    }
  }
  return findActiveFileTabPath(doc as never);
}

function extractHeadingCleanText(headingEl: HTMLElement): string {
  const mathSpans = headingEl.querySelectorAll?.('span[role="math"][aria-label]');
  if (mathSpans && mathSpans.length > 0) {
    const clone = headingEl.cloneNode(true) as HTMLElement;
    for (const m of Array.from(clone.querySelectorAll('span[role="math"][aria-label]'))) {
      const tex = m.getAttribute("aria-label") ?? "";
      m.textContent = tex;
    }
    return (clone.textContent ?? "").trim();
  }
  return (headingEl.textContent ?? "").trim();
}

function normalizeForPreviewMatch(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function findHeadingElementInScope(
  scope: ParentNode,
  rawHeadingTarget: string,
  targetOccurrence?: number,
): HTMLElement | null {
  const decoded = decodeMarkdownUriSafe(rawHeadingTarget).replace(/^#+/, "").trim();
  if (!decoded) return null;
  const targetSlug = slugifyMarkdownHeading(decoded);
  const lowerRaw = decoded.toLowerCase();
  const hasExplicitDupSuffix = /-\d+$/.test(targetSlug);
  const headings = scope.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, [id]");
  let partialCandidate: HTMLElement | null = null;
  const seenSlugs = new Map<string, number>();

  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i]!;
    const idAttr = (h.getAttribute("id") ?? "").trim();
    if (
      targetOccurrence === undefined &&
      idAttr &&
      (idAttr === decoded ||
        idAttr.toLowerCase() === lowerRaw ||
        slugifyMarkdownHeading(idAttr) === targetSlug)
    ) {
      return h;
    }
    if (!/^H[1-6]$/.test(h.tagName)) continue;
    const text = extractHeadingCleanText(h);
    if (!text) continue;
    const baseSlug = slugifyMarkdownHeading(text);
    const prevCount = baseSlug ? seenSlugs.get(baseSlug) : undefined;
    const nextCount = prevCount === undefined ? 0 : prevCount + 1;
    if (baseSlug) {
      seenSlugs.set(baseSlug, nextCount);
    }
    const effectiveSlug = baseSlug && nextCount > 0 ? `${baseSlug}-${nextCount}` : baseSlug;

    if (targetOccurrence !== undefined) {
      if (
        nextCount === targetOccurrence &&
        (text.toLowerCase() === lowerRaw || (targetSlug && baseSlug === targetSlug))
      ) {
        return h;
      }
    } else if (
      (!hasExplicitDupSuffix && text.toLowerCase() === lowerRaw) ||
      (targetSlug && effectiveSlug === targetSlug)
    ) {
      return h;
    }

    if (
      !hasExplicitDupSuffix &&
      !partialCandidate &&
      targetSlug &&
      baseSlug &&
      (baseSlug.includes(targetSlug) || targetSlug.includes(baseSlug))
    ) {
      partialCandidate = h;
    }
  }
  return partialCandidate;
}

function pulsePreviewTargetElement(
  el: HTMLElement,
  blockAlign: "start" | "center",
): void {
  el.scrollIntoView?.({ behavior: "smooth", block: blockAlign });
  el.setAttribute("data-paseo-heading-flash", "true");
  setTimeout(() => {
    el.removeAttribute("data-paseo-heading-flash");
  }, 1600);

  // Re-center once async layout enhancements (e.g. wide GFM tables, KaTeX, Mermaid) settle above
  // the target element, unless the user has started manually scrolling or interacting.
  const ownerDoc = el.ownerDocument;
  const ownerWin = ownerDoc?.defaultView;
  if (!ownerDoc || !ownerWin || typeof el.getBoundingClientRect !== "function") return;
  let userInterrupted = false;
  const cancelRecenter = () => {
    userInterrupted = true;
    ownerWin.removeEventListener("wheel", cancelRecenter, true);
    ownerWin.removeEventListener("pointerdown", cancelRecenter, true);
    ownerWin.removeEventListener("touchstart", cancelRecenter, true);
    ownerWin.removeEventListener("keydown", cancelRecenter, true);
  };
  ownerWin.addEventListener("wheel", cancelRecenter, { capture: true, passive: true });
  ownerWin.addEventListener("pointerdown", cancelRecenter, { capture: true, passive: true });
  ownerWin.addEventListener("touchstart", cancelRecenter, { capture: true, passive: true });
  ownerWin.addEventListener("keydown", cancelRecenter, { capture: true, passive: true });

  const checkRecenter = () => {
    if (userInterrupted || !el.isConnected) return;
    const rect = el.getBoundingClientRect();
    const vh = ownerWin.innerHeight || 900;
    if (rect.width <= 0 || rect.height <= 0) return;
    let safeTop = 148;
    let safeBottom = vh - 24;
    let sc: HTMLElement | null = el.parentElement;
    for (let depth = 0; sc && depth < 10; depth += 1) {
      if (sc.scrollHeight > sc.clientHeight + 24 && typeof sc.getBoundingClientRect === "function") {
        const scRect = sc.getBoundingClientRect();
        if (scRect.height > 80) {
          safeTop = Math.max(safeTop, scRect.top + 8);
          safeBottom = Math.min(safeBottom, scRect.bottom - 12);
          break;
        }
      }
      sc = sc.parentElement;
    }
    const driftedOut = rect.top < safeTop || rect.bottom > safeBottom;
    if (driftedOut) {
      el.scrollIntoView?.({ behavior: "auto", block: blockAlign });
    }
  };
  setTimeout(checkRecenter, 280);
  setTimeout(() => {
    checkRecenter();
    cancelRecenter();
  }, 750);
}

export function isElementVisiblySized(el: Element | null): boolean {
  if (!el) return false;
  const rect = (el as HTMLElement).getBoundingClientRect?.();
  if (!rect) return true;
  return rect.width > 0 && rect.height > 0;
}

/**
 * Queries file-pane DOM elements while filtering out hidden background tabs kept mounted in
 * Paseo v0.17.5+ `RetainedPanel` (`display: none`, PR #10195).
 */
export function queryVisibleFilePaneElements(
  root: ParentNode | null | undefined,
  selector: string,
): HTMLElement[] {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter((el) =>
    isElementVisiblySized(el),
  );
}

/**
 * Returns the latest visibly-sized file-pane element matching `selector` (never silently
 * hijacking a `0x0` hidden `RetainedPanel` background tab).
 */
export function findVisibleFilePaneElement(
  root: ParentNode | null | undefined,
  selector: string,
): HTMLElement | null {
  const visible = queryVisibleFilePaneElements(root, selector);
  return visible[visible.length - 1] ?? null;
}

function pathMatchesHint(candidatePath: string | null | undefined, pathHint: string): boolean {
  if (!candidatePath || !pathHint) return false;
  const normCand = candidatePath.replace(/\\/g, "/").toLowerCase().trim();
  const normHint = pathHint.replace(/\\/g, "/").toLowerCase().trim();
  if (!normCand || !normHint) return false;
  if (normCand === normHint) return true;
  if (normHint.endsWith(`/${normCand}`) || normCand.endsWith(`/${normHint}`)) return true;
  const candBase = normCand.split("/").pop() ?? "";
  const hintBase = normHint.split("/").pop() ?? "";
  return Boolean(candBase && hintBase && candBase === hintBase);
}

function findEnclosingPaneForBar(bar: HTMLElement): HTMLElement {
  const pane = bar.closest?.('[data-testid^="workspace-pane-"]') as HTMLElement | null;
  if (pane) return pane;
  let cur: HTMLElement | null = bar.parentElement;
  for (let depth = 0; cur && depth < 8; depth += 1) {
    const visibleBars = queryVisibleFilePaneElements(cur, '[data-testid="file-panel-bar"]');
    if (visibleBars.length > 1) break;
    if (
      findVisibleFilePaneElement(cur, '[data-testid="markdown-preview-frame"]') ||
      cur.querySelector?.(".cm-editor")
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return bar.parentElement ?? bar;
}

function resolvePanePathHintFromDom(pane: HTMLElement): string | null {
  const visiblePathBar = findVisibleFilePaneElement(
    pane,
    '[data-testid="paseo-finder-file-path-bar"]',
  );
  const absAttr =
    visiblePathBar?.getAttribute("data-absolute-path") ??
    visiblePathBar?.getAttribute("data-display-path") ??
    "";
  if (absAttr.trim()) return absAttr.trim();
  const activeTab = pane.querySelector<HTMLElement>(
    '[data-testid^="workspace-tab-file_"][aria-selected="true"]',
  );
  const tabLabel = activeTab?.textContent?.trim() ?? "";
  return tabLabel || null;
}

/**
 * Ensures an already-open Markdown file tab matching `pathHint` is showing Paseo's rendered
 * `Preview` view instead of raw CodeMirror `Source`. Returns `true` when it clicked `Preview`.
 */
export function ensureMarkdownTabPreviewMode(
  doc: Document,
  pathHint?: string | null,
): boolean {
  const bars = queryVisibleFilePaneElements(doc, '[data-testid="file-panel-bar"]');
  if (bars.length === 0) return false;

  let targetBar: HTMLElement | null = null;
  if (pathHint) {
    for (let i = bars.length - 1; i >= 0; i -= 1) {
      const bar = bars[i]!;
      const siblingPathBar = bar.nextElementSibling as HTMLElement | null;
      const barPathAttr =
        siblingPathBar?.getAttribute?.("data-testid") === "paseo-finder-file-path-bar"
          ? siblingPathBar.getAttribute("data-absolute-path") ??
            siblingPathBar.getAttribute("data-display-path")
          : null;
      if (pathMatchesHint(barPathAttr, pathHint)) {
        targetBar = bar;
        break;
      }
      const pane = findEnclosingPaneForBar(bar);
      if (pathMatchesHint(resolvePanePathHintFromDom(pane), pathHint)) {
        targetBar = bar;
        break;
      }
    }
  }
  if (!targetBar && bars.length === 1) {
    targetBar = bars[0]!;
  }
  if (!targetBar) return false;

  const previewBtn = targetBar.querySelector<HTMLElement>('[data-testid="file-mode-preview"]');
  const sourceBtn = targetBar.querySelector<HTMLElement>('[data-testid="file-mode-source"]');
  if (!previewBtn) return false;

  const previewSelected = previewBtn.getAttribute("aria-selected") === "true";
  const sourceSelected = sourceBtn?.getAttribute("aria-selected") === "true";
  if (!previewSelected && (sourceSelected || previewBtn.getAttribute("aria-selected") === "false")) {
    previewBtn.click();
    return true;
  }
  return false;
}

function findMarkdownPreviewFrameForPath(
  doc: Document,
  pathHint?: string | null,
): HTMLElement | null {
  // Strictly require a genuinely visible preview frame (never fall back to a hidden retained tab
  // while the newly opened file tab is still loading).
  const visibleFrames = queryVisibleFilePaneElements(doc, '[data-testid="markdown-preview-frame"]');
  if (visibleFrames.length === 0) return null;
  if (!pathHint) {
    return visibleFrames[visibleFrames.length - 1] ?? null;
  }
  for (let i = visibleFrames.length - 1; i >= 0; i -= 1) {
    const frame = visibleFrames[i]!;
    const pane = frame.closest?.('[data-testid^="workspace-pane-"]') as HTMLElement | null;
    if (pane && pathMatchesHint(resolvePanePathHintFromDom(pane), pathHint)) {
      return frame;
    }
  }
  // If path bars have not hydrated yet on a fresh single-pane load, allow the lone visible frame
  // only when its enclosing pane does not clearly belong to a different file.
  if (visibleFrames.length === 1) {
    const lone = visibleFrames[0]!;
    const pane = lone.closest?.('[data-testid^="workspace-pane-"]') as HTMLElement | null;
    const panePath = pane ? resolvePanePathHintFromDom(pane) : null;
    if (!panePath || pathMatchesHint(panePath, pathHint)) {
      return lone;
    }
  }
  return null;
}

function scoreCandidateForLineAnchor(
  el: HTMLElement,
  lineAnchor: MarkdownLineAnchor,
  normFragments: string[],
  candidateIndex: number,
  totalCandidates: number,
): number {
  const tag = (el.tagName ?? "").toUpperCase();
  const text = normalizeForPreviewMatch(el.textContent ?? "");
  if (!text) return 0;

  let matchedCount = 0;
  let longestMatchLen = 0;
  let exactCellHit = false;
  let score = 0;

  for (let i = 0; i < normFragments.length; i += 1) {
    const frag = normFragments[i]!;
    if (!frag) continue;
    if (text.includes(frag)) {
      matchedCount += 1;
      if (frag.length > longestMatchLen) longestMatchLen = frag.length;
      score += 36 + Math.min(frag.length, 48);
      if (i === 0 && tag === "TR") {
        const firstCell = el.querySelector?.("td, th");
        if (firstCell && normalizeForPreviewMatch(firstCell.textContent ?? "") === frag) {
          exactCellHit = true;
          score += 55;
        }
      }
    }
  }

  if (matchedCount === 0) return 0;
  // Guard short single tokens (<= 5 chars like `work` or `high`) unless they matched an exact primary table cell
  if (matchedCount === 1 && longestMatchLen <= 5 && !exactCellHit) {
    return 0;
  }

  if (lineAnchor.lineKind === "table-row") {
    if (tag === "TR") {
      score += 32;
      if (el.closest?.("thead")) score -= 24;
    } else if (tag === "TD" || tag === "TH") {
      score += 8;
    }
  } else if (lineAnchor.lineKind === "list-item" && tag === "LI") {
    score += 24;
    // Prefer leaf <li> over outer wrapper <li> that also contains nested <li> elements
    if (el.querySelector?.("li")) {
      score -= 18;
    }
  } else if (lineAnchor.lineKind === "code-block" && tag === "PRE") {
    score += 30;
  } else if (lineAnchor.lineKind === "paragraph" && (tag === "P" || tag === "BLOCKQUOTE")) {
    score += 18;
  }

  // Light proximity tie-breaker favoring candidates near the expected document ratio
  if (totalCandidates > 1) {
    const candidateRatio = candidateIndex / Math.max(1, totalCandidates - 1);
    const dist = Math.abs(candidateRatio - lineAnchor.bodyLineRatio);
    score += Math.max(0, Math.round((1 - dist) * 10));
  }

  return score;
}

/**
 * Scrolls Paseo's rendered Markdown Preview directly to the element corresponding to a source
 * `#L<n>` line anchor (`frontmatter` row, `heading`, `table-row`, `list-item`, `paragraph`,
 * `code-block`, enclosing section heading, or proportional scroll fallback).
 */
export function scrollToMarkdownLineInPreview(
  previewFrame: HTMLElement | null,
  lineAnchor: MarkdownLineAnchor,
): { matched: boolean; strategy: string } {
  if (!previewFrame) return { matched: false, strategy: "no-preview-frame" };

  // Tier 0: YAML frontmatter row
  if (lineAnchor.lineKind === "frontmatter") {
    const fmTable = previewFrame.querySelector<HTMLElement>('[data-testid="markdown-front-matter"]');
    if (fmTable) {
      const targetKey = normalizeForPreviewMatch(lineAnchor.frontMatterKey ?? "");
      const fmRows = Array.from(fmTable.children ?? []) as HTMLElement[];
      const hitRow = fmRows.find((row) => {
        const firstCell = row.firstElementChild as HTMLElement | null;
        const keyTxt = normalizeForPreviewMatch(firstCell?.textContent ?? "");
        return Boolean(targetKey && keyTxt === targetKey);
      });
      const targetEl = hitRow ?? fmTable;
      pulsePreviewTargetElement(targetEl, "center");
      linePreviewJumpsTotal += 1;
      return { matched: true, strategy: hitRow ? "preview-frontmatter-row" : "preview-frontmatter" };
    }
  }

  // Tier 1: Line itself is a heading
  if (lineAnchor.lineKind === "heading" && lineAnchor.sectionHeading) {
    const headingEl = findHeadingElementInScope(
      previewFrame,
      lineAnchor.sectionHeading,
      lineAnchor.sectionHeadingOccurrence,
    );
    if (headingEl) {
      pulsePreviewTargetElement(headingEl, "start");
      linePreviewJumpsTotal += 1;
      return { matched: true, strategy: "preview-line-heading" };
    }
  }

  const normFragments = (lineAnchor.searchFragments ?? [])
    .map((f) => normalizeForPreviewMatch(f))
    .filter((f) => f.length >= 2);
  const allCandidates = Array.from(
    previewFrame.querySelectorAll<HTMLElement>("tr, li, p, blockquote, pre, h1, h2, h3, h4, h5, h6"),
  );
  const sectionHeadingEl = lineAnchor.sectionHeading
    ? findHeadingElementInScope(
        previewFrame,
        lineAnchor.sectionHeading,
        lineAnchor.sectionHeadingOccurrence,
      )
    : null;

  // Tier 2: Scoped match within the enclosing Markdown section
  if (normFragments.length > 0 && sectionHeadingEl) {
    const sectionIdx = allCandidates.indexOf(sectionHeadingEl);
    if (sectionIdx >= 0) {
      const sectionLevelMatch = sectionHeadingEl.tagName.match(/^H([1-6])$/i);
      const sectionLevel = sectionLevelMatch ? Number.parseInt(sectionLevelMatch[1]!, 10) : 6;
      const slice: Array<{ el: HTMLElement; globalIdx: number }> = [];
      for (let i = sectionIdx + 1; i < allCandidates.length; i += 1) {
        const cand = allCandidates[i]!;
        const hm = cand.tagName.match(/^H([1-6])$/i);
        if (hm && Number.parseInt(hm[1]!, 10) <= sectionLevel) {
          break;
        }
        slice.push({ el: cand, globalIdx: i });
      }
      let bestEl: HTMLElement | null = null;
      let bestScore = 0;
      for (let i = 0; i < slice.length; i += 1) {
        const item = slice[i]!;
        const sc = scoreCandidateForLineAnchor(
          item.el,
          lineAnchor,
          normFragments,
          item.globalIdx,
          allCandidates.length,
        );
        if (sc > bestScore) {
          bestScore = sc;
          bestEl = item.el;
        }
      }
      if (bestEl) {
        pulsePreviewTargetElement(bestEl, "center");
        linePreviewJumpsTotal += 1;
        return { matched: true, strategy: `preview-section-${lineAnchor.lineKind}` };
      }
    }
  }

  // Tier 3: Full-frame candidate match weighted by line ratio
  if (normFragments.length > 0 && allCandidates.length > 0) {
    let bestEl: HTMLElement | null = null;
    let bestScore = 0;
    for (let i = 0; i < allCandidates.length; i += 1) {
      const cand = allCandidates[i]!;
      const sc = scoreCandidateForLineAnchor(cand, lineAnchor, normFragments, i, allCandidates.length);
      if (sc > bestScore) {
        bestScore = sc;
        bestEl = cand;
      }
    }
    if (bestEl) {
      pulsePreviewTargetElement(bestEl, "center");
      linePreviewJumpsTotal += 1;
      return { matched: true, strategy: `preview-frame-${lineAnchor.lineKind}` };
    }
  }

  // Tier 4: Enclosing section heading fallback
  if (sectionHeadingEl) {
    pulsePreviewTargetElement(sectionHeadingEl, "start");
    linePreviewJumpsTotal += 1;
    return { matched: true, strategy: "preview-section-heading-fallback" };
  }

  // Tier 5: Proportional ScrollView scroll fallback
  let scrollEl: HTMLElement | null = previewFrame.parentElement;
  for (let depth = 0; scrollEl && depth < 6; depth += 1) {
    if (
      typeof scrollEl.scrollHeight === "number" &&
      typeof scrollEl.clientHeight === "number" &&
      scrollEl.scrollHeight > scrollEl.clientHeight + 24
    ) {
      const targetTop = Math.round(
        lineAnchor.bodyLineRatio * Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight),
      );
      if (typeof scrollEl.scrollTo === "function") {
        scrollEl.scrollTo({ top: targetTop, behavior: "smooth" });
      } else {
        scrollEl.scrollTop = targetTop;
      }
      linePreviewJumpsTotal += 1;
      return { matched: true, strategy: "preview-ratio-fallback" };
    }
    scrollEl = scrollEl.parentElement;
  }

  return { matched: false, strategy: "preview-no-match" };
}

/**
 * Scrolls to a target heading (`<h1>`–`<h6>`) inside the nearest Markdown preview frame or chat message,
 * honoring GFM duplicate-heading counters (`#summary`, `#summary-1`, `#summary-2`).
 */
export function scrollToMarkdownHeading(
  originEl: Element | null,
  rawHeadingTarget: string,
  doc: Document = document,
): boolean {
  const decoded = decodeMarkdownUriSafe(rawHeadingTarget).replace(/^#+/, "").trim();
  if (!decoded) return false;

  const scopes: ParentNode[] = [];
  const previewFrame =
    originEl?.closest?.('[data-testid="markdown-preview-frame"]') ??
    findVisibleMarkdownPreviewFrame(doc);
  if (previewFrame) scopes.push(previewFrame);
  const enrmRoot = originEl?.closest?.(".enrm-text");
  if (enrmRoot && !scopes.includes(enrmRoot)) scopes.push(enrmRoot);
  scopes.push(doc);

  let matchedHeading: HTMLElement | null = null;
  for (const scope of scopes) {
    matchedHeading = findHeadingElementInScope(scope, decoded);
    if (matchedHeading) break;
  }

  if (!matchedHeading) return false;

  pulsePreviewTargetElement(matchedHeading, "start");
  headingJumpsTotal += 1;
  return true;
}

function tryFlushPendingCrossFileNavigation(doc: Document): boolean {
  if (!pendingCrossFileNavigation) return false;
  if (Date.now() > pendingCrossFileNavigation.expiresAt) {
    pendingCrossFileNavigation = null;
    return false;
  }
  const activeTab =
    resolveActivePreviewFilePath(doc, getWebWindow())?.replace(/\\/g, "/").toLowerCase() ?? null;
  const activeMatchesTarget = Boolean(
    activeTab && pathMatchesHint(activeTab, pendingCrossFileNavigation.pathHint),
  );

  if (
    pendingCrossFileNavigation.previousTabPath &&
    activeTab &&
    activeTab === pendingCrossFileNavigation.previousTabPath &&
    !activeMatchesTarget
  ) {
    return false;
  }

  // If the target Markdown tab is currently stuck in Source mode, switch it back to Preview first.
  if (
    pendingCrossFileNavigation.ensurePreview &&
    pendingCrossFileNavigation.previewSwitchAttempts < 3
  ) {
    const switched = ensureMarkdownTabPreviewMode(doc, pendingCrossFileNavigation.pathHint);
    if (switched) {
      pendingCrossFileNavigation.previewSwitchAttempts += 1;
      return false;
    }
  }

  const targetFrame = findMarkdownPreviewFrameForPath(doc, pendingCrossFileNavigation.pathHint);
  if (!targetFrame) return false;

  if (pendingCrossFileNavigation.lineAnchor) {
    const lineRes = scrollToMarkdownLineInPreview(targetFrame, pendingCrossFileNavigation.lineAnchor);
    if (lineRes.matched) {
      recordReceipt({
        trigger: "line-preview-scroll",
        rawLink: `${pendingCrossFileNavigation.pathHint}#L${pendingCrossFileNavigation.lineAnchor.lineStart}`,
        resolvedTarget:
          pendingCrossFileNavigation.lineAnchor.snippet ??
          pendingCrossFileNavigation.lineAnchor.sectionHeading ??
          `L${pendingCrossFileNavigation.lineAnchor.resolvedLine}`,
        strategy: lineRes.strategy,
        ok: true,
      });
      pendingCrossFileNavigation = null;
      return true;
    }
    return false;
  }

  if (pendingCrossFileNavigation.headingAnchor) {
    if (scrollToMarkdownHeading(targetFrame, pendingCrossFileNavigation.headingAnchor, doc)) {
      recordReceipt({
        trigger: "cross-file-heading",
        rawLink: `${pendingCrossFileNavigation.pathHint}#${pendingCrossFileNavigation.headingAnchor}`,
        resolvedTarget: `#${pendingCrossFileNavigation.headingAnchor}`,
        strategy: "preview-heading-scroll",
        ok: true,
      });
      pendingCrossFileNavigation = null;
      return true;
    }
    return false;
  }

  // Pure ensurePreview completion (no heading or line scroll requested)
  pendingCrossFileNavigation = null;
  return true;
}

function scheduleCrossFilePreviewNavigation(
  pathHint: string,
  nav: {
    headingAnchor?: string | null;
    lineAnchor?: MarkdownLineAnchor | null;
    ensurePreview?: boolean;
  },
  doc: Document,
  previousTabPath?: string | null,
): void {
  if (!nav.headingAnchor && !nav.lineAnchor && !nav.ensurePreview) return;
  const normalizedHint = pathHint.replace(/\\/g, "/").toLowerCase();
  const prevNorm = previousTabPath ? previousTabPath.replace(/\\/g, "/").toLowerCase() : null;
  pendingCrossFileNavigation = {
    pathHint: normalizedHint,
    headingAnchor: nav.headingAnchor ?? null,
    lineAnchor: nav.lineAnchor ?? null,
    ensurePreview: Boolean(nav.ensurePreview),
    previewSwitchAttempts: 0,
    previousTabPath: prevNorm,
    expiresAt: Date.now() + 5000,
  };

  for (const delayMs of [60, 180, 380, 750, 1300, 2200, 3500]) {
    setTimeout(() => {
      tryFlushPendingCrossFileNavigation(doc);
    }, delayMs);
  }
}

/**
 * Opens a resolved file path in Paseo's active workspace using Paseo's layout store.
 */
export function openResolvedFileInPaseoWorkspace(
  resolvedPath: string,
  options?: {
    workspaceId?: string;
    workspaceRelativePath?: string | null;
    lineStart?: number;
    lineEnd?: number;
    lineAnchor?: MarkdownLineAnchor | null;
    headingAnchor?: string | null;
    forceSourceMode?: boolean;
  },
): boolean {
  if (Platform.OS !== "web") return false;
  const win = getWebWindow();
  const doc = (typeof document !== "undefined" ? document : null) as Document | null;
  const ownerLookup = findOwningWorkspaceIdForPath(resolvedPath);
  const effectiveWsId =
    options?.workspaceId ??
    (doc ? resolveCurrentActiveWorkspaceId(doc as never, win) : null) ??
    ownerLookup.workspaceId ??
    "";
  const previousTabPath = doc ? resolveActivePreviewFilePath(doc, win, effectiveWsId) : null;
  const storeHit = requireMetroExport("useWorkspaceLayoutStore", win as never);
  const useStore = storeHit?.exports?.useWorkspaceLayoutStore as
    | {
        getState?: () => {
          layoutByWorkspace?: Record<string, unknown>;
          ensureSidePane?: (workspaceKey: string) => string | null;
          openTab?: (input: {
            workspaceKey: string;
            target: { kind: "file"; path: string; lineStart?: number; lineEnd?: number };
            intent?: string;
            placement?: { mode: "pane"; paneId: string };
          }) => string | null;
        };
      }
    | undefined;

  const st = useStore?.getState?.();
  if (!st || typeof st.openTab !== "function") return false;

  const layoutByWs = st.layoutByWorkspace ?? {};
  const cleanWs = effectiveWsId.replace(/^[^:]+:/, "").trim();
  const ownerCleanWs = (ownerLookup.workspaceId ?? "").replace(/^[^:]+:/, "").trim();
  const workspaceKey =
    (cleanWs
      ? Object.keys(layoutByWs).find((k) => k === cleanWs || k.endsWith(`:${cleanWs}`))
      : null) ??
    (ownerCleanWs
      ? Object.keys(layoutByWs).find((k) => k === ownerCleanWs || k.endsWith(`:${ownerCleanWs}`))
      : null) ??
    Object.keys(layoutByWs)[0] ??
    null;
  if (!workspaceKey) return false;

  const revealHit = requireMetroExport("revealWorkspaceTab", win as never);
  const revealFn = revealHit?.exports?.revealWorkspaceTab as
    | ((wsKey: string, tabId: string | null) => void)
    | undefined;

  const sidePaneId = typeof st.ensureSidePane === "function" ? st.ensureSidePane(workspaceKey) : null;
  const isMarkdown = isMarkdownDocumentPath(resolvedPath);
  const openLineInPreview = shouldOpenMarkdownLineInPreview(resolvedPath, {
    lineStart: options?.lineStart,
    openMarkdownLineLinksInPreview: currentPrefs.openMarkdownLineLinksInPreview,
    forceSourceMode: options?.forceSourceMode,
  });
  const keepPreviewMode =
    (isMarkdown && Boolean(options?.headingAnchor) && !options?.lineStart) || openLineInPreview;
  const effectiveRelPath =
    options?.workspaceRelativePath ??
    (ownerCleanWs && (workspaceKey === ownerCleanWs || workspaceKey.endsWith(`:${ownerCleanWs}`))
      ? ownerLookup.relativePath
      : null);
  const tabTargetPath =
    effectiveRelPath && effectiveRelPath !== "."
      ? effectiveRelPath
      : resolvedPath;

  const tabId = st.openTab({
    workspaceKey,
    target: {
      kind: "file",
      path: tabTargetPath,
      ...(!keepPreviewMode && options?.lineStart ? { lineStart: options.lineStart } : {}),
      ...(!keepPreviewMode && options?.lineStart && options?.lineEnd ? { lineEnd: options.lineEnd } : {}),
    },
    intent: "reveal",
    placement: sidePaneId ? { mode: "pane", paneId: sidePaneId } : undefined,
  });

  if (tabId && typeof revealFn === "function") {
    try {
      revealFn(workspaceKey, tabId);
    } catch {
      // ignore
    }
  }

  if (doc) {
    if (openLineInPreview) {
      scheduleCrossFilePreviewNavigation(
        resolvedPath,
        {
          lineAnchor: options?.lineAnchor ?? null,
          headingAnchor: options?.headingAnchor ?? null,
          ensurePreview: true,
        },
        doc,
        previousTabPath,
      );
    } else if (options?.headingAnchor && currentPrefs.enableHeadingAnchors) {
      scheduleCrossFilePreviewNavigation(
        resolvedPath,
        {
          headingAnchor: options.headingAnchor,
          ensurePreview: isMarkdown,
        },
        doc,
        previousTabPath,
      );
    }
  }

  return Boolean(tabId);
}

/**
 * Heals any already-mounted `.enrm-text` blocks that rendered BEFORE Metro hooks ran
 * (for example, an open Markdown Preview tab right after hot-reloading the plugin)
 * where `[[path|alias]]` or `[label](path with spaces.md)` was left with literal brackets
 * or half-linked by `recognizeTextLinks`.
 */
export function healRenderedDomWikiLinks(doc: Document): number {
  if (!currentPrefs.enabled || (!currentPrefs.enableWikiLinks && !currentPrefs.enableSpacePathLinks)) {
    return 0;
  }
  syncPaseoThemeCssVariables(doc as never, getWebWindow());

  const blocks = doc.querySelectorAll<HTMLElement>(
    ".enrm-text strong, .enrm-text em, .enrm-text del, .enrm-text s, .enrm-text u, .enrm-text mark, .enrm-text p, .enrm-text li, .enrm-text td, .enrm-text th, .enrm-text blockquote, .enrm-text h1, .enrm-text h2, .enrm-text h3, .enrm-text h4, .enrm-text h5, .enrm-text h6, .enrm-text > span",
  );
  let healed = 0;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.closest("pre, code, a")) continue;
    const text = block.textContent ?? "";
    const hasWikiBrackets =
      currentPrefs.enableWikiLinks && text.includes("[[") && text.includes("]]");
    const hasBrokenSpaceMd =
      currentPrefs.enableSpacePathLinks &&
      text.includes("[") &&
      text.includes("](") &&
      text.includes(")");
    if (!hasWikiBrackets && !hasBrokenSpaceMd) continue;

    // Skip outer block containers that wrap child block elements
    if (block.querySelector("p, ul, ol, table, pre")) continue;
    // Skip outer container if an inline formatting child (`<strong>`, `<em>`, etc.) owns the broken link
    // so healing runs on the inner formatting element and preserves bold/italic styling.
    const nestedInline = block.querySelector<HTMLElement>("strong, em, del, s, u, mark");
    if (nestedInline) {
      const innerTxt = nestedInline.textContent ?? "";
      if (
        (innerTxt.includes("[[") && innerTxt.includes("]]")) ||
        (innerTxt.includes("[") && innerTxt.includes("](") && innerTxt.includes(")"))
      ) {
        continue;
      }
    }

    const childNodes = Array.from(block.childNodes);
    let mutated = false;
    let cursor = 0;

    while (cursor < childNodes.length) {
      const startNode = childNodes[cursor]!;
      if (
        startNode.nodeType === Node.ELEMENT_NODE &&
        ((startNode as Element).tagName === "CODE" ||
          ((startNode as Element).tagName === "A" &&
            (startNode as Element).getAttribute("data-paseo-healed-wikilink") === "true"))
      ) {
        cursor += 1;
        continue;
      }
      const startTxt = startNode.textContent ?? "";
      if (!startTxt.includes("[")) {
        cursor += 1;
        continue;
      }

      let searchFrom = 0;
      let healedInStartNode = false;

      while (searchFrom < startTxt.length) {
        const nextWikiIdx = currentPrefs.enableWikiLinks ? startTxt.indexOf("[[", searchFrom) : -1;
        const nextMdIdx = currentPrefs.enableSpacePathLinks ? startTxt.indexOf("[", searchFrom) : -1;

        let mode: "wiki" | "md" | null = null;
        let openIdx = -1;
        if (nextWikiIdx >= 0 && (nextMdIdx < 0 || nextWikiIdx <= nextMdIdx)) {
          mode = "wiki";
          openIdx = nextWikiIdx;
        } else if (nextMdIdx >= 0) {
          mode = "md";
          openIdx = nextMdIdx;
        }
        if (!mode || openIdx < 0) break;

        if (openIdx > 0 && (startTxt[openIdx - 1] === "!" || startTxt[openIdx - 1] === "\\")) {
          searchFrom = openIdx + (mode === "wiki" ? 2 : 1);
          continue;
        }

        let combined = "";
        let endIdxInCombined = -1;
        let endDelimLen = 0;
        let endCursor = cursor;
        let hitForbiddenNode = false;
        let inheritedLinkColor = "";

        while (endCursor < childNodes.length) {
          const n = childNodes[endCursor]!;
          let piece = "";
          if (n.nodeType === Node.ELEMENT_NODE) {
            const el = n as HTMLElement;
            const tag = el.tagName;
            if (tag === "CODE" || tag === "PRE" || tag === "IMG" || tag === "BR") {
              hitForbiddenNode = true;
              break;
            }
            const innerAnchor = tag === "A" ? el : el.querySelector<HTMLElement>("a");
            if (innerAnchor && !inheritedLinkColor && innerAnchor.style?.color) {
              inheritedLinkColor = innerAnchor.style.color;
            }
            // Only substitute innerAnchor.textContent when `el` is purely Paseo's link/tooltip wrapper
            if (
              innerAnchor &&
              (tag === "A" ||
                (tag === "SPAN" &&
                  !(el.textContent ?? "").includes("[") &&
                  !(el.textContent ?? "").includes("]")))
            ) {
              piece = innerAnchor.textContent ?? "";
            } else {
              piece = el.textContent ?? "";
            }
          } else {
            piece = n.textContent ?? "";
          }

          combined += piece;
          if (mode === "wiki") {
            const closePos = combined.indexOf("]]", openIdx + 2);
            if (closePos >= 0) {
              endIdxInCombined = closePos;
              endDelimLen = 2;
              break;
            }
          } else {
            const midPos = combined.indexOf("](", openIdx + 1);
            if (midPos >= 0) {
              let depth = 1;
              let p = midPos + 2;
              while (p < combined.length && depth > 0) {
                if (combined[p] === "(") depth += 1;
                else if (combined[p] === ")") depth -= 1;
                if (depth === 0) break;
                p += 1;
              }
              if (depth === 0 && p < combined.length) {
                endIdxInCombined = p;
                endDelimLen = 1;
                break;
              }
            }
          }
          endCursor += 1;
        }

        if (hitForbiddenNode || endIdxInCombined < 0) {
          searchFrom = openIdx + (mode === "wiki" ? 2 : 1);
          continue;
        }

        const candidateRaw = combined.slice(openIdx, endIdxInCombined + endDelimLen);
        const normProbe = normalizeMarkdownLinksForPaseo(candidateRaw, currentPrefs);
        const converted =
          mode === "wiki" ? normProbe.wikiLinksConverted > 0 : normProbe.spaceLinksEncoded > 0;
        const mdMatch = normProbe.text.match(/^\[([\s\S]+)\]\(([^)\r\n]+)\)$/);
        if (!converted || !mdMatch) {
          searchFrom = openIdx + (mode === "wiki" ? 2 : 1);
          continue;
        }

        const beforeText = combined.slice(0, openIdx);
        const afterText = combined.slice(endIdxInCombined + endDelimLen);
        const displayLabel = mdMatch[1]!.replace(/\\([[\]])/g, "$1");
        const encodedHref = mdMatch[2]!;

        const frag = doc.createDocumentFragment();
        if (beforeText) frag.appendChild(doc.createTextNode(beforeText));
        const a = doc.createElement("a");
        a.setAttribute("href", encodedHref);
        a.setAttribute("data-paseo-healed-wikilink", "true");
        if (inheritedLinkColor) {
          a.style.color = inheritedLinkColor;
        }
        a.textContent = displayLabel;
        frag.appendChild(a);
        if (afterText) frag.appendChild(doc.createTextNode(afterText));

        const refNode = childNodes[cursor]!;
        block.insertBefore(frag, refNode);
        for (let k = cursor; k <= endCursor; k += 1) {
          childNodes[k]?.parentNode?.removeChild(childNodes[k]!);
        }

        mutated = true;
        healedInStartNode = true;
        healed += 1;
        break;
      }

      if (healedInStartNode) {
        break;
      }
      cursor += 1;
    }

    if (mutated) {
      // Re-scan same block in case multiple WikiLinks or space links sit on the same line
      i -= 1;
    }
  }

  if (healed > 0) {
    domWikiLinksHealedTotal += healed;
    emitStatusChanged();
  }
  return healed;
}

/**
 * Repairs any already-mounted autolink `<a href="https://...。">https://...。</a>` elements
 * inside settled `.enrm-text` containers (e.g. sessions already rendered before plugin reload).
 */
export function healRenderedDomCjkUrlLinks(doc: Document): number {
  if (!currentPrefs.enabled || !currentPrefs.enableCjkUrlPunctuationBoundary) {
    return 0;
  }
  if (typeof doc.querySelectorAll !== "function") {
    return 0;
  }
  const anchors = doc.querySelectorAll<HTMLAnchorElement>(
    '.enrm-text a[href^="http://"], .enrm-text a[href^="https://"]',
  );
  let healed = 0;

  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i]!;
    if (
      a.hasAttribute("data-paseo-healed-cjk-url") ||
      a.hasAttribute("data-paseo-commit-origin") ||
      a.hasAttribute("data-paseo-session-ref") ||
      a.hasAttribute("data-paseo-lineage")
    ) {
      continue;
    }
    const enrmRoot = a.closest?.(".enrm-text");
    if (enrmRoot?.getAttribute?.("aria-busy") === "true") continue;

    const rawHref = (a.getAttribute("href") ?? "").trim();
    const rawText = (a.textContent ?? "").trim();
    if (!rawHref || rawHref !== rawText) continue;

    const segs = splitAutolinkWithCjkPunctuation(rawHref);
    if (segs.length <= 1 && !(segs.length === 1 && segs[0]!.value !== rawHref)) {
      continue;
    }
    const firstLink = segs.find((s) => s.kind === "link");
    if (!firstLink) continue;

    a.setAttribute("href", firstLink.value);
    a.textContent = firstLink.value;
    a.setAttribute("data-paseo-healed-cjk-url", "true");

    // If Paseo's WEB_RENDERERS.link wrapped `<a>` inside a single-child `<span>` TooltipTrigger,
    // insert trailing punctuation/links after that wrapper `<span>` so hover tooltips stay scoped to the URL.
    const parentEl = a.parentElement;
    const insertAfterNode: Node =
      parentEl &&
      parentEl.tagName === "SPAN" &&
      parentEl.childNodes.length === 1 &&
      parentEl.parentNode
        ? parentEl
        : a;
    const container = insertAfterNode.parentNode;
    if (container) {
      const frag = doc.createDocumentFragment();
      let passedFirstLink = false;
      for (const seg of segs) {
        if (!passedFirstLink && seg === firstLink) {
          passedFirstLink = true;
          continue;
        }
        if (seg.kind === "link") {
          const extraA = doc.createElement("a");
          extraA.setAttribute("href", seg.value);
          extraA.setAttribute("target", "_blank");
          extraA.setAttribute("rel", "noopener noreferrer");
          extraA.setAttribute("data-paseo-healed-cjk-url", "true");
          const existingStyle = a.getAttribute("style");
          if (existingStyle) {
            extraA.setAttribute("style", existingStyle);
          }
          extraA.textContent = seg.value;
          frag.appendChild(extraA);
        } else {
          frag.appendChild(doc.createTextNode(seg.value));
        }
      }
      container.insertBefore(frag, insertAfterNode.nextSibling);
    }

    healed += 1;
    recordReceipt({
      trigger: "dom-cjk-url",
      rawLink: rawHref,
      resolvedTarget: firstLink.value,
      strategy: "dom-cjk-url-trim",
      ok: true,
    });
  }

  if (healed > 0) {
    cjkUrlDomHealedTotal += healed;
    emitStatusChanged();
  }
  return healed;
}

function putResolvedCache(key: string, val: ResolveMarkdownLinkOutput): void {
  if (resolvedLinkCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = resolvedLinkCache.keys().next().value;
    if (oldest !== undefined) resolvedLinkCache.delete(oldest);
  }
  resolvedLinkCache.set(key, val);
}

export function installMetroMarkdownLinkHooks(
  winOverride?: unknown,
): { installed: boolean; hookedExports: string[]; cleanup: () => void } {
  const targetWin = (winOverride ?? (typeof window !== "undefined" ? window : null)) as
    | (Record<string, unknown> & { __r?: unknown })
    | null;
  const mapRef = getMetroModuleMap(targetWin as never);
  const req = targetWin?.__r as ((moduleId: number) => unknown) | undefined;
  if (!mapRef || typeof req !== "function") {
    return { installed: false, hookedExports: [], cleanup: () => {} };
  }

  // Ensure target markdown & file-link modules are initialized
  for (const [id, mod] of mapRef.entries()) {
    if (mod && !mod.isInitialized && typeof mod.factory === "function") {
      try {
        const src = Function.prototype.toString.call(mod.factory);
        if (
          src.includes("prepareMarkdownSource") ||
          src.includes("EnrichedMarkdownText") ||
          src.includes("classifyAssistantFileLink") ||
          src.includes("classifyForResolution")
        ) {
          req(id);
        }
      } catch {
        // ignore
      }
    }
  }

  const restorers: Array<() => void> = [];

  for (const [, mod] of mapRef.entries()) {
    const exp = mod?.publicModule?.exports as Record<string, unknown> | undefined;
    if (!exp || typeof exp !== "object") continue;

    // 1. Hook prepareMarkdownSource (Module 4116): convert [[WikiLinks]] & space-bearing links, forwarding ALL args!
    if (
      typeof exp.prepareMarkdownSource === "function" &&
      !Object.getOwnPropertyDescriptor(exp, "prepareMarkdownSource")?.get
    ) {
      if (exp.prepareMarkdownSource === currentWrappedPrepare) {
        hookedExportsSet.add("prepareMarkdownSource");
      } else {
        const currentPrepare = exp.prepareMarkdownSource as {
          (input: string, ...rest: unknown[]): unknown;
          __vecMdLinkOrig?: (input: string, ...rest: unknown[]) => unknown;
          __vecTableHooked?: boolean;
          __vecTableOrigPrepare?: unknown;
        };
        const origPrepare = currentPrepare.__vecMdLinkOrig ?? currentPrepare;
        const wrappedPrepare = function (input: string, ...rest: unknown[]): unknown {
          if (typeof rest[0] === "string") {
            inferHomeDirFromPath(rest[0]);
          }
          if (!currentPrefs.enabled || typeof input !== "string") {
            return origPrepare(input, ...rest);
          }
          const norm = normalizeMarkdownLinksForPaseo(input, currentPrefs);
          if (
            norm.wikiLinksConverted > 0 ||
            norm.spaceLinksEncoded > 0 ||
            norm.cjkUrlBoundariesFixed > 0
          ) {
            wikiLinksConvertedTotal += norm.wikiLinksConverted;
            spaceLinksEncodedTotal += norm.spaceLinksEncoded;
            cjkUrlBoundariesFixedTotal += norm.cjkUrlBoundariesFixed;
          }
          const prepared = origPrepare(norm.text, ...rest) as
            | (Record<string, unknown> & {
                linkRecognition?: { text?: RegExp; inlineCode?: RegExp };
              })
            | undefined;
          if (
            currentPrefs.enableCjkUrlPunctuationBoundary &&
            prepared &&
            typeof prepared === "object" &&
            prepared.linkRecognition &&
            prepared.linkRecognition.text instanceof RegExp
          ) {
            const patchedTextRe = patchPaseoLinkRecognitionRegex(prepared.linkRecognition.text);
            if (patchedTextRe !== prepared.linkRecognition.text) {
              return {
                ...prepared,
                linkRecognition: {
                  ...prepared.linkRecognition,
                  text: patchedTextRe,
                },
              };
            }
          }
          return prepared;
        };
        (
          wrappedPrepare as {
            __vecMdLinkOrig?: unknown;
            __vecTableHooked?: boolean;
            __vecTableOrigPrepare?: unknown;
          }
        ).__vecMdLinkOrig = origPrepare;
        if ((origPrepare as { __vecTableHooked?: boolean }).__vecTableHooked) {
          (wrappedPrepare as { __vecTableHooked?: boolean }).__vecTableHooked = true;
          (wrappedPrepare as { __vecTableOrigPrepare?: unknown }).__vecTableOrigPrepare = (
            origPrepare as { __vecTableOrigPrepare?: unknown }
          ).__vecTableOrigPrepare;
        }
        try {
          exp.prepareMarkdownSource = wrappedPrepare;
          currentWrappedPrepare = wrappedPrepare;
          hookedExportsSet.add("prepareMarkdownSource");
          restorers.push(() => {
            try {
              if (exp.prepareMarkdownSource === wrappedPrepare) {
                exp.prepareMarkdownSource = origPrepare;
              }
              if (currentWrappedPrepare === wrappedPrepare) {
                currentWrappedPrepare = null;
              }
            } catch {
              // ignore
            }
          });
        } catch {
          // ignore
        }
      }
    }

    // 1b. Hook parseMarkdownSync & parseMarkdown (Module 3993): idempotent fallback for direct EnrichedMarkdownText callers
    if (
      typeof exp.parseMarkdownSync === "function" &&
      !Object.getOwnPropertyDescriptor(exp, "parseMarkdownSync")?.get
    ) {
      if (exp.parseMarkdownSync === currentWrappedParseSync) {
        hookedExportsSet.add("parseMarkdownSync");
      } else {
        const currentParseSync = exp.parseMarkdownSync as {
          (input: string, opts?: Record<string, unknown>): unknown;
          __vecMdLinkOrig?: (input: string, opts?: Record<string, unknown>) => unknown;
          __vecTableHooked?: boolean;
        };
        const origParseSync = currentParseSync.__vecMdLinkOrig ?? currentParseSync;
        const wrappedParseSync = function (
          input: string,
          opts?: Record<string, unknown>,
        ): unknown {
          if (!currentPrefs.enabled || typeof input !== "string") {
            return origParseSync(input, opts);
          }
          const norm = normalizeMarkdownLinksForPaseo(input, currentPrefs);
          if (norm.cjkUrlBoundariesFixed > 0) {
            cjkUrlBoundariesFixedTotal += norm.cjkUrlBoundariesFixed;
          }
          const rawAst = origParseSync(norm.text, opts);
          if (!currentPrefs.enableCjkUrlPunctuationBoundary) {
            return rawAst;
          }
          const repaired = repairMarkdownAstCjkLinks(rawAst);
          if (repaired.linksRepaired > 0) {
            cjkUrlAstRepairedTotal += repaired.linksRepaired;
          }
          return repaired.ast;
        };
        (
          wrappedParseSync as { __vecMdLinkOrig?: unknown; __vecTableHooked?: boolean }
        ).__vecMdLinkOrig = origParseSync;
        if ((origParseSync as { __vecTableHooked?: boolean }).__vecTableHooked) {
          (wrappedParseSync as { __vecTableHooked?: boolean }).__vecTableHooked = true;
        }
        try {
          exp.parseMarkdownSync = wrappedParseSync;
          currentWrappedParseSync = wrappedParseSync;
          hookedExportsSet.add("parseMarkdownSync");
          restorers.push(() => {
            try {
              if (exp.parseMarkdownSync === wrappedParseSync) {
                exp.parseMarkdownSync = origParseSync;
              }
              if (currentWrappedParseSync === wrappedParseSync) {
                currentWrappedParseSync = null;
              }
            } catch {
              // ignore
            }
          });
        } catch {
          // ignore
        }
      }
    }

    if (
      typeof exp.parseMarkdown === "function" &&
      !Object.getOwnPropertyDescriptor(exp, "parseMarkdown")?.get
    ) {
      if (exp.parseMarkdown === currentWrappedParseAsync) {
        hookedExportsSet.add("parseMarkdown");
      } else {
        const currentParseAsync = exp.parseMarkdown as {
          (input: string, opts?: Record<string, unknown>): Promise<unknown>;
          __vecMdLinkOrig?: (input: string, opts?: Record<string, unknown>) => Promise<unknown>;
          __vecTableHooked?: boolean;
        };
        const origParseAsync = currentParseAsync.__vecMdLinkOrig ?? currentParseAsync;
        const wrappedParseAsync = async function (
          input: string,
          opts?: Record<string, unknown>,
        ): Promise<unknown> {
          if (!currentPrefs.enabled || typeof input !== "string") {
            return origParseAsync(input, opts);
          }
          const norm = normalizeMarkdownLinksForPaseo(input, currentPrefs);
          if (norm.cjkUrlBoundariesFixed > 0) {
            cjkUrlBoundariesFixedTotal += norm.cjkUrlBoundariesFixed;
          }
          const rawAst = await origParseAsync(norm.text, opts);
          if (!currentPrefs.enableCjkUrlPunctuationBoundary) {
            return rawAst;
          }
          const repaired = repairMarkdownAstCjkLinks(rawAst);
          if (repaired.linksRepaired > 0) {
            cjkUrlAstRepairedTotal += repaired.linksRepaired;
          }
          return repaired.ast;
        };
        (
          wrappedParseAsync as { __vecMdLinkOrig?: unknown; __vecTableHooked?: boolean }
        ).__vecMdLinkOrig = origParseAsync;
        if ((origParseAsync as { __vecTableHooked?: boolean }).__vecTableHooked) {
          (wrappedParseAsync as { __vecTableHooked?: boolean }).__vecTableHooked = true;
        }
        try {
          exp.parseMarkdown = wrappedParseAsync;
          currentWrappedParseAsync = wrappedParseAsync;
          hookedExportsSet.add("parseMarkdown");
          restorers.push(() => {
            try {
              if (exp.parseMarkdown === wrappedParseAsync) {
                exp.parseMarkdown = origParseAsync;
              }
              if (currentWrappedParseAsync === wrappedParseAsync) {
                currentWrappedParseAsync = null;
              }
            } catch {
              // ignore
            }
          });
        } catch {
          // ignore
        }
      }
    }

    // 2. Hook EnrichedMarkdownText (Module 3986): idempotent link normalization for direct callers
    if (
      typeof exp.EnrichedMarkdownText === "function" &&
      !Object.getOwnPropertyDescriptor(exp, "EnrichedMarkdownText")?.get
    ) {
      if (exp.EnrichedMarkdownText === currentWrappedEnriched) {
        hookedExportsSet.add("EnrichedMarkdownText");
      } else {
        const currentEnriched = exp.EnrichedMarkdownText as {
          (props: Record<string, unknown>): unknown;
          __vecMdLinkOrig?: (props: Record<string, unknown>) => unknown;
        };
        const origEnriched = currentEnriched.__vecMdLinkOrig ?? currentEnriched;
        const wrappedEnriched = function (props: Record<string, unknown>): unknown {
          if (!currentPrefs.enabled || typeof props?.markdown !== "string") {
            return origEnriched(props);
          }
          let nextProps: Record<string, unknown> | null = null;
          const norm = normalizeMarkdownLinksForPaseo(props.markdown, currentPrefs);
          if (norm.text !== props.markdown) {
            nextProps = { ...props, markdown: norm.text };
          }
          if (currentPrefs.enableCjkUrlPunctuationBoundary) {
            const linkRec = props.linkRecognition as
              | { text?: RegExp; inlineCode?: RegExp }
              | undefined;
            if (linkRec && linkRec.text instanceof RegExp) {
              const patchedTextRe = patchPaseoLinkRecognitionRegex(linkRec.text);
              if (patchedTextRe !== linkRec.text) {
                nextProps = {
                  ...(nextProps ?? props),
                  linkRecognition: { ...linkRec, text: patchedTextRe },
                };
              }
            }
            if (typeof props.onLinkPress === "function") {
              const origPress = props.onLinkPress as (link: {
                url: string;
                sourceType?: string;
              }) => unknown;
              let safePress = wrappedOnLinkPressMap.get(origPress);
              if (!safePress) {
                safePress = (link: { url: string; sourceType?: string }) => {
                  if (
                    currentPrefs.enabled &&
                    currentPrefs.enableCjkUrlPunctuationBoundary &&
                    link &&
                    typeof link.url === "string" &&
                    /^https?:\/\//i.test(link.url)
                  ) {
                    const cleaned = stripTrailingCjkPunctuationFromUrl(link.url);
                    if (cleaned !== link.url) {
                      return origPress({ ...link, url: cleaned });
                    }
                  }
                  return origPress(link);
                };
                wrappedOnLinkPressMap.set(origPress, safePress);
              }
              nextProps = {
                ...(nextProps ?? props),
                onLinkPress: safePress,
              };
            }
          }
          return origEnriched(nextProps ?? props);
        };
        (
          wrappedEnriched as { __vecMdLinkOrig?: unknown; __vecMathHooked?: boolean }
        ).__vecMdLinkOrig = origEnriched;
        if ((origEnriched as { __vecMathHooked?: boolean }).__vecMathHooked) {
          (wrappedEnriched as { __vecMathHooked?: boolean }).__vecMathHooked = true;
        }
        try {
          exp.EnrichedMarkdownText = wrappedEnriched;
          if (exp.default === currentEnriched) {
            exp.default = wrappedEnriched;
          }
          currentWrappedEnriched = wrappedEnriched;
          hookedExportsSet.add("EnrichedMarkdownText");
          restorers.push(() => {
            try {
              if (exp.EnrichedMarkdownText === wrappedEnriched) {
                exp.EnrichedMarkdownText = origEnriched;
              }
              if (currentWrappedEnriched === wrappedEnriched) {
                currentWrappedEnriched = null;
              }
            } catch {
              // ignore
            }
          });
        } catch {
          // ignore
        }
      }
    }

    // 3. Hook classifyAssistantFileLink (Module 4010 — skip Module 4009 getter re-export)
    if (
      typeof exp.classifyAssistantFileLink === "function" &&
      !Object.getOwnPropertyDescriptor(exp, "classifyAssistantFileLink")?.get &&
      exp.classifyAssistantFileLink !== currentWrappedClassify
    ) {
      const currentClassify = exp.classifyAssistantFileLink as {
        (token: string, opts?: Record<string, unknown>): unknown;
        __vecMdLinkOrig?: (token: string, opts?: Record<string, unknown>) => unknown;
      };
      const origClassify = currentClassify.__vecMdLinkOrig ?? currentClassify;

      const wrappedClassify = function (
        token: string,
        opts: Record<string, unknown> = {},
      ): unknown {
        const wsRoot = typeof opts.workspaceRoot === "string" ? opts.workspaceRoot : undefined;
        const relBase =
          typeof opts.relativePathBase === "string" ? opts.relativePathBase : undefined;
        inferHomeDirFromPath(wsRoot ?? relBase);

        if (!currentPrefs.enabled || typeof token !== "string") {
          return origClassify(token, opts);
        }

        const parsed = parseMarkdownLinkTarget(token);
        if (parsed.kind === "external") {
          return origClassify(token, opts);
        }
        if (parsed.kind === "anchor") {
          return null;
        }

        const explicit = Boolean(opts.explicitLink);
        const spaceInlineCodeFile = !explicit && isPlausibleSpaceInlineCodeFileToken(token);
        const allowSpacesAndExtensionless =
          explicit ||
          spaceInlineCodeFile ||
          parsed.isFileProtocol ||
          parsed.isTildePath ||
          parsed.isExplicitRelative ||
          parsed.cleanPath.startsWith("/");

        if (!allowSpacesAndExtensionless) {
          return origClassify(token, opts);
        }

        const expandedPath = expandTildeWithCachedHome(parsed.cleanPath);
        if (!expandedPath) return null;

        const withLine =
          parsed.lineStart !== undefined
            ? `${expandedPath}:${parsed.lineStart}${
                parsed.lineEnd !== undefined ? `-${parsed.lineEnd}` : ""
              }`
            : expandedPath;
        const safeEncoded = encodeMarkdownLinkDestination(withLine);

        const res = origClassify(safeEncoded, {
          ...opts,
          decodeHref: true,
          explicitLink: true,
        }) as
          | {
              kind: string;
              target?: { raw: string; path: string; lineStart?: number; lineEnd?: number };
            }
          | null;

        if (res && res.target && typeof res.target === "object") {
          const nextTarget = {
            ...res.target,
            raw: token,
          };
          targetMetaMap.set(nextTarget, {
            rawToken: token,
            parsed,
            workspaceRoot: wsRoot,
            relativePathBase: relBase,
          });
          return {
            kind: spaceInlineCodeFile ? "ambiguousFileCandidate" : res.kind,
            target: nextTarget,
          };
        }

        // Fallback when workspaceRoot is absent or Paseo's classifier rejected a valid explicit target
        const fallbackTarget = {
          raw: token,
          path: expandedPath,
          ...(parsed.lineStart !== undefined ? { lineStart: parsed.lineStart } : {}),
          ...(parsed.lineEnd !== undefined ? { lineEnd: parsed.lineEnd } : {}),
        };
        targetMetaMap.set(fallbackTarget, {
          rawToken: token,
          parsed,
          workspaceRoot: wsRoot,
          relativePathBase: relBase,
        });
        return {
          kind: spaceInlineCodeFile ? "ambiguousFileCandidate" : "directFile",
          target: fallbackTarget,
        };
      };

      (wrappedClassify as { __vecMdLinkOrig?: unknown }).__vecMdLinkOrig = origClassify;
      try {
        exp.classifyAssistantFileLink = wrappedClassify;
        currentWrappedClassify = wrappedClassify;
        hookedExportsSet.add("classifyAssistantFileLink");
        restorers.push(() => {
          try {
            if (exp.classifyAssistantFileLink === wrappedClassify) {
              exp.classifyAssistantFileLink = origClassify;
            }
            if (currentWrappedClassify === wrappedClassify) {
              currentWrappedClassify = null;
            }
          } catch {
            // ignore
          }
        });
      } catch {
        // ignore
      }
    }

    // 4. Hook classifyForResolution & fetchDaemonResolution (Module 4016)
    if (
      typeof exp.classifyForResolution === "function" &&
      typeof exp.fetchDaemonResolution === "function" &&
      !Object.getOwnPropertyDescriptor(exp, "classifyForResolution")?.get &&
      (exp.classifyForResolution !== currentWrappedForRes ||
        exp.fetchDaemonResolution !== currentWrappedFetch)
    ) {
      const currentForRes = exp.classifyForResolution as {
        (source: Record<string, unknown>, ctx: Record<string, unknown>): unknown;
        __vecMdLinkOrig?: (source: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
      };
      const origForRes = currentForRes.__vecMdLinkOrig ?? currentForRes;

      const currentFetch = exp.fetchDaemonResolution as {
        (params: Record<string, unknown>): Promise<unknown>;
        __vecMdLinkOrig?: (params: Record<string, unknown>) => Promise<unknown>;
      };
      const origFetch = currentFetch.__vecMdLinkOrig ?? currentFetch;

      const wrappedForRes = function (
        source: Record<string, unknown>,
        ctx: Record<string, unknown>,
      ): unknown {
        if (!currentPrefs.enabled || !source || typeof source !== "object") {
          return origForRes(source, ctx);
        }
        const wsRoot = typeof ctx?.workspaceRoot === "string" ? ctx.workspaceRoot : undefined;
        const relBase =
          typeof ctx?.relativePathBase === "string" ? ctx.relativePathBase : undefined;
        inferHomeDirFromPath(wsRoot ?? relBase);

        const isAutoLinkified =
          source.markup === "linkify" || source.sourceInfo === "auto";
        const isInlineCode = source.sourceType === "inline-code";
        const isExplicitMarkdownLink = !isAutoLinkified && !isInlineCode;

        const rawHref = typeof source.href === "string" ? source.href : "";
        const rawText = typeof source.text === "string" ? source.text : "";
        const rawToken = (isExplicitMarkdownLink ? rawHref : rawText.trim() || rawHref).trim();

        if (!rawToken) {
          return origForRes(source, ctx);
        }

        const parsed = parseMarkdownLinkTarget(rawToken);
        if (parsed.kind === "external") {
          return origForRes(source, ctx);
        }
        if (parsed.kind === "anchor") {
          return { kind: "resolved", value: { kind: "ignored" } };
        }

        const cacheKey = JSON.stringify([
          rawToken,
          wsRoot ?? "",
          relBase ?? "",
          currentPrefs.enableExtensionlessMdFallback,
        ]);
        const cached = resolvedLinkCache.get(cacheKey);
        if (cached?.ok && cached.resolvedPath) {
          const keepCachedPreview =
            (isMarkdownDocumentPath(cached.resolvedPath) &&
              Boolean(cached.headingAnchor) &&
              !parsed.lineStart) ||
            shouldOpenMarkdownLineInPreview(cached.resolvedPath, {
              lineStart: parsed.lineStart,
              openMarkdownLineLinksInPreview: currentPrefs.openMarkdownLineLinksInPreview,
            });
          const cachedTarget = {
            raw: rawToken,
            path: cached.resolvedPath,
            ...(!keepCachedPreview && parsed.lineStart !== undefined
              ? { lineStart: parsed.lineStart }
              : {}),
            ...(!keepCachedPreview && parsed.lineStart !== undefined && parsed.lineEnd !== undefined
              ? { lineEnd: parsed.lineEnd }
              : {}),
          };
          targetMetaMap.set(cachedTarget, {
            rawToken,
            parsed,
            workspaceRoot: wsRoot,
            relativePathBase: relBase,
          });
          return {
            kind: "resolved",
            value: { kind: "file", target: cachedTarget },
          };
        }

        const baseRes = origForRes(source, ctx) as {
          kind: string;
          ambiguousQuery?: string;
          token?: string;
          target?: { raw: string; path: string; lineStart?: number; lineEnd?: number };
          value?: {
            kind: string;
            url?: string;
            target?: { raw: string; path: string; lineStart?: number; lineEnd?: number };
          };
        };

        const spaceInlineCode = isInlineCode && isPlausibleSpaceInlineCodeFileToken(rawToken);
        const isBaseFileCandidate =
          baseRes.kind === "resolved" && baseRes.value?.kind === "file";
        if (!isExplicitMarkdownLink && !parsed.isTildePath && !spaceInlineCode && !isBaseFileCandidate) {
          return baseRes;
        }

        const hasExplicitExt = /\.[a-zA-Z0-9]{1,8}$/.test(parsed.cleanPath);
        const isAbsoluteOrFileUrl =
          parsed.isFileProtocol || parsed.cleanPath.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(parsed.cleanPath);
        const normClean = parsed.cleanPath.replace(/\\/g, "/");
        const normWs = wsRoot ? wsRoot.replace(/\\/g, "/").replace(/\/+$/, "") : "";
        const isOutsideWorkspaceRoot = Boolean(
          normWs && isAbsoluteOrFileUrl && normClean !== normWs && !normClean.startsWith(`${normWs}/`),
        );

        const shouldForceAsyncLookup =
          (baseRes.kind === "resolved" && baseRes.value?.kind === "ignored") ||
          isBaseFileCandidate ||
          parsed.isTildePath ||
          parsed.isFileProtocol ||
          isOutsideWorkspaceRoot ||
          spaceInlineCode ||
          Boolean(parsed.headingAnchor) ||
          !hasExplicitExt ||
          !isAbsoluteOrFileUrl;

        if (!shouldForceAsyncLookup) {
          return baseRes;
        }

        const seedTarget = baseRes.target ??
          baseRes.value?.target ?? {
            raw: rawToken,
            path: expandTildeWithCachedHome(parsed.cleanPath),
            ...(parsed.lineStart !== undefined ? { lineStart: parsed.lineStart } : {}),
            ...(parsed.lineEnd !== undefined ? { lineEnd: parsed.lineEnd } : {}),
          };

        const lookupKey = `mdlink:${relBase ? `${rawToken}@@base=${relBase}` : rawToken}`;
        const meta: LinkLookupMeta = {
          rawToken,
          parsed,
          workspaceRoot: wsRoot,
          relativePathBase: relBase,
        };
        targetMetaMap.set(seedTarget, meta);
        lookupQueryMetaMap.set(lookupKey, meta);
        if (lookupQueryMetaMap.size > 400) {
          const firstKey = lookupQueryMetaMap.keys().next().value;
          if (firstKey !== undefined) lookupQueryMetaMap.delete(firstKey);
        }

        return {
          kind: "needsLookup",
          ambiguousQuery: lookupKey,
          token: rawToken,
          target: seedTarget,
        };
      };

      const wrappedFetch = async function (params: Record<string, unknown>): Promise<unknown> {
        const targetObj =
          params.target && typeof params.target === "object"
            ? (params.target as { raw?: string; path?: string; lineStart?: number; lineEnd?: number })
            : undefined;
        const rawAmbQuery =
          typeof params.ambiguousQuery === "string" ? params.ambiguousQuery : "";
        const meta =
          (targetObj ? targetMetaMap.get(targetObj) : undefined) ??
          lookupQueryMetaMap.get(rawAmbQuery);

        const wsRoot =
          typeof params.workspaceRoot === "string"
            ? params.workspaceRoot
            : meta?.workspaceRoot;
        const relBase = meta?.relativePathBase;
        const rawToken =
          meta?.rawToken ??
          (typeof params.token === "string"
            ? params.token
            : rawAmbQuery.replace(/^mdlink:/, "").split("@@base=")[0] ?? "");
        const parsed = meta?.parsed ?? parseMarkdownLinkTarget(rawToken);

        // 1. Primary resolution via canonical plugin RPC (handles WikiLinks, spaces, relative vs workspace-root, .md fallback, ~/)
        if (activeResolveRpc && rawToken) {
          try {
            const rpcRes = await activeResolveRpc({
              rawLink: rawToken,
              workspaceRoot: wsRoot,
              relativePathBase: relBase,
              allowExtensionlessMd: currentPrefs.enableExtensionlessMdFallback,
            });
            if (rpcRes.homeDir) {
              cachedHomeDir = rpcRes.homeDir;
            }
            if (rpcRes.ok && rpcRes.resolvedPath) {
              const cacheKey = JSON.stringify([
                rawToken,
                wsRoot ?? "",
                relBase ?? "",
                currentPrefs.enableExtensionlessMdFallback,
              ]);
              putResolvedCache(cacheKey, rpcRes);
              linksResolvedTotal += 1;
              recordReceipt({
                trigger: "metro-resolve",
                rawLink: rawToken,
                resolvedTarget: rpcRes.resolvedPath,
                strategy: rpcRes.matchedStrategy,
                ok: true,
              });
              const isMd = isMarkdownDocumentPath(rpcRes.resolvedPath);
              const keepPreview =
                (isMd && Boolean(rpcRes.headingAnchor) && !parsed.lineStart) ||
                shouldOpenMarkdownLineInPreview(rpcRes.resolvedPath, {
                  lineStart: parsed.lineStart,
                  openMarkdownLineLinksInPreview: currentPrefs.openMarkdownLineLinksInPreview,
                });
              const baseTarget = { ...(targetObj ?? {}) };
              if (keepPreview) {
                delete baseTarget.lineStart;
                delete baseTarget.lineEnd;
              }
              const resolvedTarget = {
                ...baseTarget,
                raw: rawToken,
                path: rpcRes.resolvedPath,
                ...(!keepPreview && parsed.lineStart !== undefined
                  ? { lineStart: parsed.lineStart }
                  : {}),
                ...(!keepPreview && parsed.lineStart !== undefined && parsed.lineEnd !== undefined
                  ? { lineEnd: parsed.lineEnd }
                  : {}),
              };
              return resolvedTarget;
            }
          } catch {
            // Fall through to daemon directory suggestions fallback
          }
        }

        // 2. Client-side fallback via Paseo's getDirectorySuggestions
        const getSuggestions = params.getDirectorySuggestions as
          | ((q: {
              query: string;
              cwd: string;
              includeFiles: boolean;
              includeDirectories: boolean;
              matchMode: string;
              limit: number;
            }) => Promise<{ entries?: Array<{ kind: string; path: string }>; error?: unknown }>)
          | undefined;

        if (typeof getSuggestions === "function" && wsRoot && parsed.cleanPath) {
          const cleanRel = parsed.cleanPath.replace(/^(\.\/|\.\.\/)+/, "").replace(/^\/+/, "");
          const hasExt = /\.[a-zA-Z0-9]{1,8}$/.test(cleanRel);
          const baseName = cleanRel.split("/").pop() ?? cleanRel;
          const queries = Array.from(
            new Set(
              [
                cleanRel,
                ...(currentPrefs.enableExtensionlessMdFallback && !hasExt ? [`${cleanRel}.md`] : []),
                baseName,
                ...(currentPrefs.enableExtensionlessMdFallback && !hasExt ? [`${baseName}.md`] : []),
              ].filter(Boolean),
            ),
          );

          for (const q of queries) {
            try {
              const res = await getSuggestions({
                query: q,
                cwd: wsRoot,
                includeFiles: true,
                includeDirectories: false,
                matchMode: "suffix",
                limit: 5,
              });
              const fileHit = res.entries?.find((e) => e.kind === "file");
              if (fileHit && !res.error) {
                const fullPath = fileHit.path.startsWith("/")
                  ? fileHit.path
                  : `${wsRoot.replace(/\/+$/, "")}/${fileHit.path.replace(/^\/+/, "")}`;
                linksResolvedTotal += 1;
                recordReceipt({
                  trigger: "metro-resolve",
                  rawLink: rawToken,
                  resolvedTarget: fullPath,
                  strategy: "daemon-suggestions-fallback",
                  ok: true,
                });
                return {
                  ...(targetObj ?? {}),
                  raw: rawToken,
                  path: fullPath,
                };
              }
            } catch {
              // continue
            }
          }
        }

        return origFetch({
          ...params,
          ambiguousQuery: parsed.cleanPath || rawToken,
        });
      };

      (wrappedForRes as { __vecMdLinkOrig?: unknown }).__vecMdLinkOrig = origForRes;
      (wrappedFetch as { __vecMdLinkOrig?: unknown }).__vecMdLinkOrig = origFetch;
      try {
        exp.classifyForResolution = wrappedForRes;
        exp.fetchDaemonResolution = wrappedFetch;
        currentWrappedForRes = wrappedForRes;
        currentWrappedFetch = wrappedFetch;
        hookedExportsSet.add("classifyForResolution");
        hookedExportsSet.add("fetchDaemonResolution");
        restorers.push(() => {
          try {
            if (exp.classifyForResolution === wrappedForRes) {
              exp.classifyForResolution = origForRes;
            }
            if (exp.fetchDaemonResolution === wrappedFetch) {
              exp.fetchDaemonResolution = origFetch;
            }
            if (currentWrappedForRes === wrappedForRes) {
              currentWrappedForRes = null;
            }
            if (currentWrappedFetch === wrappedFetch) {
              currentWrappedFetch = null;
            }
          } catch {
            // ignore
          }
        });
      } catch {
        // ignore
      }
    }
  }

  metroHookInstalled = hookedExportsSet.size > 0;
  return {
    installed: metroHookInstalled,
    hookedExports: [...hookedExportsSet],
    cleanup: () => {
      for (const restore of restorers) restore();
    },
  };
}

const CHAT_MESSAGE_SELECTOR = '[data-testid="assistant-message"], [data-testid="user-message"]';

/**
 * HTTP(S) URLs strictly within the clicked message/turn (never earlier turns).
 * Prevents generic multi-site routes like `/api/health` from bleeding to a different origin from an earlier topic.
 */
export function collectSameTurnContextUrls(
  anchorEl: Element,
  options: { maxUrls?: number } = {},
): string[] {
  return collectConversationContextUrls(anchorEl, {
    maxEarlierMessages: 0,
    maxUrls: options.maxUrls ?? 40,
    includeLaterMessages: false,
  });
}

/**
 * HTTP(S) URLs near a clicked link, nearest first: the clicked turn, then earlier turns, then the
 * next two. Feeds `contextUrls` so `/p/<code>/` resolves against the site the agent was talking about.
 */
export function collectConversationContextUrls(
  anchorEl: Element,
  options: { maxEarlierMessages?: number; maxUrls?: number; includeLaterMessages?: boolean } = {},
): string[] {
  const maxEarlier = options.maxEarlierMessages ?? 12;
  const maxUrls = options.maxUrls ?? 40;
  const includeLater = options.includeLaterMessages !== false;
  const ownMessage = anchorEl.closest(CHAT_MESSAGE_SELECTOR);
  const scope =
    ownMessage ?? anchorEl.closest('[data-testid="markdown-preview-frame"]') ?? anchorEl.parentElement;
  if (!scope) return [];

  const ordered: Element[] = [scope];
  const allMessages = ownMessage
    ? Array.from(anchorEl.ownerDocument?.querySelectorAll(CHAT_MESSAGE_SELECTOR) ?? [])
    : [];
  const ownIdx = ownMessage ? allMessages.indexOf(ownMessage) : -1;
  if (ownIdx >= 0) {
    for (let i = ownIdx - 1; i >= 0 && i >= ownIdx - maxEarlier; i -= 1) ordered.push(allMessages[i]!);
    if (includeLater) {
      for (let i = ownIdx + 1; i < allMessages.length && i <= ownIdx + 2; i += 1) ordered.push(allMessages[i]!);
    }
  }

  const seen = new Set<string>();
  const urls: string[] = [];
  const push = (url: string | null | undefined): void => {
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url) || urls.length >= maxUrls) return;
    seen.add(url);
    urls.push(url);
  };
  for (const el of ordered) {
    for (const link of Array.from(el.querySelectorAll("a[href]"))) push(link.getAttribute("href"));
    for (const url of extractHttpUrls(el.textContent ?? "", maxUrls)) push(url);
    if (urls.length >= maxUrls) break;
  }
  return urls;
}

type WindowOpen = (url: string, target: string, features: string) => unknown;

function openSitePathWebResult(
  win: ReturnType<typeof getWebWindow>,
  rawLink: string,
  res: ResolveMarkdownLinkOutput & { webUrl: string },
): void {
  // `noopener` makes window.open return null even on success, so the return value says nothing.
  (win as { open?: WindowOpen } | null)?.open?.(res.webUrl, "_blank", "noopener");
  sitePathWebOpenedTotal += 1;
  if (win?.document) {
    showFinderNoticeToast(win.document, win, res.message);
  }
  recordReceipt({
    trigger: "site-path-web",
    rawLink,
    resolvedTarget: res.webUrl,
    strategy: res.matchedStrategy,
    ok: true,
  });
}

export interface InstallMarkdownLinkEnhancerOptions {
  resolveLinkRpc?: ResolveLinkRpcFn;
  openDirectoryFallback?: OpenDirectoryFallbackFn;
}

export function installMarkdownLinkNavigationEnhancer(
  options?: InstallMarkdownLinkEnhancerOptions,
): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  currentPrefs = readMarkdownLinkPreferences(window.localStorage);
  activeResolveRpc = options?.resolveLinkRpc ?? null;
  activeOpenDirFallback = options?.openDirectoryFallback ?? null;
  injectMarkdownLinkStyles(document);

  let metroCleanup = installMetroMarkdownLinkHooks(window).cleanup;
  healRenderedDomWikiLinks(document);
  healRenderedDomCjkUrlLinks(document);

  let rafId: number | null = null;
  const scheduleDomScan = (): void => {
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      if (!metroHookInstalled) {
        metroCleanup = installMetroMarkdownLinkHooks(window).cleanup;
      }
      healRenderedDomWikiLinks(document);
      healRenderedDomCjkUrlLinks(document);
      tryFlushPendingCrossFileNavigation(document);
    });
  };

  const domSub = subscribeDomMutations(
    "markdown-link",
    () => {
      if (!currentPrefs.enabled) return;
      scheduleDomScan();
    },
    {
      doc: document,
      win: window,
      addedNodesOnly: true,
      minIntervalMs: 150,
    },
  );

  const onDocumentClickCapture = (ev: MouseEvent): void => {
    if (!currentPrefs.enabled) return;
    if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.altKey) {
      return;
    }

    let anchorEl: Element | null =
      ev.target instanceof Element ? ev.target.closest("a[href]") : null;
    let shadowDocHost: Element | null = null;

    if (!anchorEl && typeof ev.composedPath === "function") {
      const pathNodes = ev.composedPath();
      for (let i = 0; i < pathNodes.length; i += 1) {
        const node = pathNodes[i];
        if (node instanceof Element) {
          if (!anchorEl && node.tagName === "A" && node.hasAttribute("href")) {
            anchorEl = node;
          }
          if (
            !shadowDocHost &&
            (node.getAttribute("data-testid") ?? "").startsWith("paseo-doc-html-")
          ) {
            shadowDocHost = node;
          }
        }
      }
      if (!shadowDocHost) {
        anchorEl = null;
      }
    }

    if (!anchorEl) return;

    // Never interfere with session/commit lineage pills injected by sibling plugin features
    if (
      anchorEl.hasAttribute("data-paseo-commit-origin") ||
      anchorEl.hasAttribute("data-paseo-session-ref") ||
      anchorEl.hasAttribute("data-paseo-lineage")
    ) {
      return;
    }

    const inMarkdownSurface =
      Boolean(shadowDocHost) ||
      Boolean(
        anchorEl.closest(
          '.enrm-text, [data-testid="markdown-preview-frame"], [data-testid="assistant-message"], [data-testid="user-message"]',
        ),
      );
    if (!inMarkdownSurface) return;

    const rawHref = (anchorEl.getAttribute("href") ?? "").trim();
    if (!rawHref) return;

    const parsed = parseMarkdownLinkTarget(rawHref);
    const isMarkdownLineLink =
      parsed.lineStart !== undefined &&
      (parsed.kind === "anchor" || isMarkdownDocumentPath(parsed.cleanPath));
    // Reserve Shift+Click override strictly for Markdown `#L` links (forces Source line jump).
    if (ev.shiftKey && !isMarkdownLineLink) {
      return;
    }

    // 1. Same-document #L10-L20 line anchor or #heading anchor jump
    if (parsed.kind === "anchor") {
      const win = getWebWindow();
      const activeWsId = resolveCurrentActiveWorkspaceId(document as never, win) ?? undefined;
      if (parsed.lineStart !== undefined) {
        const sourceFile = resolveActivePreviewFilePath(document, win, activeWsId, anchorEl);
        if (sourceFile) {
          ev.preventDefault();
          ev.stopPropagation();
          const stayInPreview = shouldOpenMarkdownLineInPreview(sourceFile, {
            lineStart: parsed.lineStart,
            openMarkdownLineLinksInPreview: currentPrefs.openMarkdownLineLinksInPreview,
            forceSourceMode: ev.shiftKey,
          });
          if (stayInPreview && activeResolveRpc) {
            void activeResolveRpc({
              rawLink: rawHref,
              workspaceId: activeWsId,
              sourceFilePath: sourceFile,
              allowExtensionlessMd: currentPrefs.enableExtensionlessMdFallback,
            }).then((res) => {
              const targetFrame =
                (anchorEl?.closest?.('[data-testid="markdown-preview-frame"]') as HTMLElement | null) ??
                findMarkdownPreviewFrameForPath(document, sourceFile);
              if (res.lineAnchor && targetFrame) {
                const scrollRes = scrollToMarkdownLineInPreview(targetFrame, res.lineAnchor);
                recordReceipt({
                  trigger: "line-preview-scroll",
                  rawLink: rawHref,
                  resolvedTarget: res.lineAnchor.snippet ?? `${sourceFile}:L${parsed.lineStart}`,
                  strategy: scrollRes.strategy,
                  ok: scrollRes.matched,
                });
                return;
              }
              openResolvedFileInPaseoWorkspace(sourceFile, {
                workspaceId: activeWsId,
                workspaceRelativePath: sourceFile.startsWith("/") ? null : sourceFile,
                lineStart: parsed.lineStart,
                lineEnd: parsed.lineEnd,
                lineAnchor: res.lineAnchor ?? null,
              });
            });
            return;
          }
          const ok = openResolvedFileInPaseoWorkspace(sourceFile, {
            workspaceId: activeWsId,
            workspaceRelativePath: sourceFile.startsWith("/") ? null : sourceFile,
            lineStart: parsed.lineStart,
            lineEnd: parsed.lineEnd,
            forceSourceMode: ev.shiftKey,
          });
          recordReceipt({
            trigger: "heading-anchor",
            rawLink: rawHref,
            resolvedTarget: `${sourceFile}:${parsed.lineStart}`,
            strategy: ev.shiftKey ? "same-document-line-source" : "same-document-line",
            ok,
          });
          return;
        }
      }
      if (currentPrefs.enableHeadingAnchors) {
        ev.preventDefault();
        ev.stopPropagation();
        const targetHeading = parsed.headingAnchor ?? rawHref.slice(1);
        const ok = scrollToMarkdownHeading(anchorEl, targetHeading, document);
        recordReceipt({
          trigger: "heading-anchor",
          rawLink: rawHref,
          resolvedTarget: `#${targetHeading}`,
          strategy: "same-document-heading",
          ok,
        });
        return;
      }
    }

    if (parsed.kind !== "path" || !activeResolveRpc) {
      return;
    }

    // Never hijack slash-command inline-code pills like `/commit` or `/customize`
    const isSlashCommandPill =
      Boolean(anchorEl.querySelector("code")) && /^\/[a-z0-9_:-]+$/i.test(rawHref);
    if (isSlashCommandPill) {
      return;
    }

    const inPreviewFrame =
      Boolean(shadowDocHost) ||
      Boolean(anchorEl.closest('[data-testid="markdown-preview-frame"]'));
    const isHealedWikiLink = anchorEl.getAttribute("data-paseo-healed-wikilink") === "true";
    const inChatTurn = Boolean(
      anchorEl.closest('[data-testid="assistant-message"], [data-testid="user-message"]'),
    );
    const hasExplicitExt = /\.[a-zA-Z0-9]{1,8}$/.test(parsed.cleanPath);
    const isMarkdownLinePreviewCandidate =
      parsed.lineStart !== undefined &&
      isMarkdownDocumentPath(parsed.cleanPath) &&
      (currentPrefs.openMarkdownLineLinksInPreview || ev.shiftKey);

    // Site-relative web paths (`/p/<code>/`, `/@user/video/<id>`) that may name a web page
    const isSitePathCandidate =
      currentPrefs.enableSitePathWebLinks && isSiteRelativePathToken(rawHref);
    const contextUrls = isSitePathCandidate ? collectConversationContextUrls(anchorEl) : undefined;
    const sameTurnContextUrls = isSitePathCandidate
      ? collectSameTurnContextUrls(anchorEl)
      : undefined;
    const sitePathHasWebMatch =
      isSitePathCandidate &&
      inferWebUrlForSitePath(rawHref, { contextUrls, sameTurnContextUrls }) !== null;

    // 2. Direct capture-phase resolution for:
    //    - Any local/vault/relative/file:// link inside Markdown Preview or Document Preview
    //    - Any DOM-healed WikiLink / space-path link (`data-paseo-healed-wikilink="true"`)
    //    - Any `file://` URL, tilde (`~/...`), `#heading`-bearing, Markdown `#L`/`:line`, or extensionless link
    if (
      isHealedWikiLink ||
      inPreviewFrame ||
      !inChatTurn ||
      parsed.isFileProtocol ||
      parsed.isTildePath ||
      Boolean(parsed.headingAnchor) ||
      isMarkdownLinePreviewCandidate ||
      !hasExplicitExt ||
      sitePathHasWebMatch
    ) {
      ev.preventDefault();
      ev.stopPropagation();
      const forceSourceMode = ev.shiftKey;
      const win = getWebWindow();
      const activeWsId = resolveCurrentActiveWorkspaceId(document as never, win) ?? undefined;
      const sourceFile = inPreviewFrame
        ? resolveActivePreviewFilePath(document, win, activeWsId, shadowDocHost ?? anchorEl) ??
          undefined
        : undefined;
      void activeResolveRpc({
        rawLink: rawHref,
        workspaceId: activeWsId,
        sourceFilePath: sourceFile,
        allowExtensionlessMd: currentPrefs.enableExtensionlessMdFallback,
        contextUrls,
        sameTurnContextUrls,
        allowSitePathWeb: currentPrefs.enableSitePathWebLinks,
      }).then(async (res) => {
        if (res.homeDir) cachedHomeDir = res.homeDir;
        if (res.kind === "web" && res.webUrl) {
          openSitePathWebResult(win, rawHref, { ...res, webUrl: res.webUrl });
          return;
        }
        if (res.ok && res.resolvedPath) {
          let opened = false;
          if (res.kind === "directory" && activeOpenDirFallback) {
            await activeOpenDirFallback(res.resolvedPath, activeWsId);
            opened = true;
          } else {
            opened = openResolvedFileInPaseoWorkspace(res.resolvedPath, {
              workspaceId: activeWsId,
              workspaceRelativePath: res.workspaceRelativePath,
              lineStart: parsed.lineStart,
              lineEnd: parsed.lineEnd,
              lineAnchor: res.lineAnchor ?? null,
              headingAnchor: res.headingAnchor,
              forceSourceMode,
            });
          }
          linksResolvedTotal += 1;
          recordReceipt({
            trigger: isHealedWikiLink ? "dom-wikilink" : "metro-resolve",
            rawLink: rawHref,
            resolvedTarget: res.resolvedPath,
            strategy: forceSourceMode ? `${res.matchedStrategy}:source` : res.matchedStrategy,
            ok: opened,
          });
        } else {
          if (win?.document) {
            showFinderNoticeToast(win.document, win, res.message, true);
          }
          recordReceipt({
            trigger: isHealedWikiLink ? "dom-wikilink" : "metro-resolve",
            rawLink: rawHref,
            resolvedTarget: res.message,
            strategy: res.matchedStrategy,
            ok: false,
          });
        }
      });
      return;
    }
  };

  document.addEventListener("click", onDocumentClickCapture, true);

  (globalThis as Record<string, unknown>).__paseoFinderMarkdownLinks = {
    status: () => getMarkdownLinkStatus(),
    selfTest: (sample?: string) => runMarkdownLinkSelfTest(sample),
    setPrefs: (next: Partial<MarkdownLinkPreferences>) => syncMarkdownLinkPreferences(next),
    resetPrefs: () => resetMarkdownLinkPreferences(),
    healDom: () => healRenderedDomWikiLinks(document) + healRenderedDomCjkUrlLinks(document),
    healCjkUrls: () => healRenderedDomCjkUrlLinks(document),
  };

  return () => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    domSub.unsubscribe();
    document.removeEventListener("click", onDocumentClickCapture, true);
    metroCleanup();
    if (activeResolveRpc === options?.resolveLinkRpc) {
      activeResolveRpc = null;
    }
    if (activeOpenDirFallback === options?.openDirectoryFallback) {
      activeOpenDirFallback = null;
    }
  };
}
