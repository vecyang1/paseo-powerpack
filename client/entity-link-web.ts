import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  DEFAULT_ENTITY_LINK_PREFERENCES,
  DEFAULT_ENTITY_LINK_SAMPLE,
  DEFAULT_NOTION_CODE_PREFIXES,
  type EntityLinkPreferences,
  type EntityRefResolution,
  type ManageEntityLinksOutput,
  type NotionCodeSource,
  type NotionOpenTarget,
  type PlainTextEntityCandidate,
  buildGitHubRepoUrl,
  buildNotionUrls,
  extractCadenceId,
  extractGitHubRepoSlug,
  extractNotionCompactId,
  extractNotionShortCode,
  findEntityCandidatesInText,
  githubRepoCacheKey,
  hasNotionSurroundingContext,
  isNotionUrlLike,
  manageEntityLinksRpc,
  normalizeCodePrefixSet,
  openEntityLinkRpc,
  resolveEntityRefsRpc,
  resolveNotionWebFallbackUrl,
  selectNotionTargetUrl,
} from "../shared/entity-link-contracts";
import { createVisibilityAwareInterval, recordFlap, subscribeDomMutations } from "./dom-observer-bus";
import {
  type ResolveMarkdownLinkInput,
  type ResolveMarkdownLinkOutput,
  parseMarkdownLinkTarget,
} from "../shared/markdown-link-contracts";
import { openFileTargetRpc } from "../shared/contracts";
import { isChineseLocale } from "./i18n";
import { openResolvedFileInPaseoWorkspace, resolveActivePreviewFilePath } from "./markdown-link-web";
import {
  extractCurrentWorkspaceAndAgent,
  openLineageTarget,
  resolveSessionReference,
} from "./session-lineage-web";
import { syncPaseoThemeCssVariables } from "./theme-web";
import { getWebWindow, resolveCurrentActiveWorkspaceId, showFinderNoticeToast } from "./web";
import {
  CADENCE_PILL_V2_ATTR,
  CADENCE_PILL_V2_BOUND_ATTR,
  CADENCE_PILL_V2_META_ATTR,
  CADENCE_PILL_V2_TESTID_PREFIX,
  COMMIT_PILL_V2_ATTR,
  ENTITY_LINK_FLAP_MODULE,
  ENTITY_LINK_V2_STYLE_ID,
  ENTITY_PILL_V2_CHECKED_ATTR,
  ENTITY_PILL_V2_DOT_VAR,
  ENTITY_LINK_PILL_FLAP_SURFACE,
  GITHUB_REPO_PILL_V2_ATTR,
  GITHUB_REPO_PILL_V2_BOUND_ATTR,
  GITHUB_REPO_PILL_V2_META_ATTR,
  GITHUB_REPO_PILL_V2_TESTID_PREFIX,
  LEGACY_CADENCE_PILL_ATTR,
  LEGACY_COEXISTENCE_FOREIGN_REMOVE_DETAIL,
  LEGACY_COMMIT_PILL_ATTR,
  LEGACY_GITHUB_REPO_PILL_ATTR,
  LEGACY_NOTION_PILL_ATTR,
  LEGACY_SESSION_LINEAGE_BAR_TESTID,
  NOTION_PILL_V2_ATTR,
  NOTION_PILL_V2_BOUND_ATTR,
  NOTION_PILL_V2_META_ATTR,
  NOTION_PILL_V2_TESTID_PREFIX,
  SESSION_LINEAGE_BAR_TESTID,
  ensureSharedChatPillAttributes,
} from "../shared/legacy-coexistence-dom";

export const ENTITY_LINK_STORAGE_KEY = "paseo:finder-plugin:entity-link-prefs";
export const ENTITY_LINK_EVENT = "paseo:finder-entity-link-event";
export const NOTION_REF_HIGHLIGHT = "paseo-finder-notion-ref";
export const ENTITY_REF_HIGHLIGHT = "paseo-finder-entity-ref";
export const NOTION_PILL_ATTR = NOTION_PILL_V2_ATTR;
export const CADENCE_PILL_ATTR = CADENCE_PILL_V2_ATTR;
export const GITHUB_REPO_PILL_ATTR = GITHUB_REPO_PILL_V2_ATTR;

const STYLE_ID = ENTITY_LINK_V2_STYLE_ID;
const TOOLTIP_ID = "paseo-finder-entity-ref-tooltip";
const CONTEXT_MENU_ID = "paseo-finder-entity-context-menu";
const HOVER_ATTR = "data-paseo-finder-entity-ref-hover";
const LAST_CLICK_ATTR = "data-paseo-finder-entity-ref-last-click";
const CHECKED_ATTR = ENTITY_PILL_V2_CHECKED_ATTR;
const BOUND_ATTR = NOTION_PILL_V2_BOUND_ATTR;
const META_ATTR = NOTION_PILL_V2_META_ATTR;
const CADENCE_BOUND_ATTR = CADENCE_PILL_V2_BOUND_ATTR;
const CADENCE_META_ATTR = CADENCE_PILL_V2_META_ATTR;
const GITHUB_REPO_BOUND_ATTR = GITHUB_REPO_PILL_V2_BOUND_ATTR;
const GITHUB_REPO_META_ATTR = GITHUB_REPO_PILL_V2_META_ATTR;
const handledEntityPillEvents = new WeakSet<Event>();

function hasAnyLegacyEntityPill(el: { hasAttribute(name: string): boolean }): boolean {
  return (
    el.hasAttribute(LEGACY_NOTION_PILL_ATTR) ||
    el.hasAttribute(LEGACY_CADENCE_PILL_ATTR) ||
    el.hasAttribute(LEGACY_GITHUB_REPO_PILL_ATTR)
  );
}

const CONTAINER_SELECTOR =
  '[data-testid="assistant-message"], [data-testid="user-message"], [data-testid="markdown-preview-frame"], [data-testid="provider-subagent-panel"]';
const SKIP_ANCESTORS =
  `code, pre, a, button, [role="button"], textarea, input, [contenteditable="true"], [data-testid="${SESSION_LINEAGE_BAR_TESTID}"], [data-testid="${LEGACY_SESSION_LINEAGE_BAR_TESTID}"], [data-testid="message-input-root"], [data-paseo-finder-injected="true"]`;
const FULL_REFRESH_MS = 15_000;
const LOOKUP_DEBOUNCE_MS = 220;
const BATCH_MAX = 40;
const FAILED_RETRY_MS = 60_000;
const NOT_FOUND_RETRY_MS = 5 * 60_000;

const STYLE_TEXT = `
::highlight(${NOTION_REF_HIGHLIGHT}) {
  color: var(--paseo-finder-accent);
  text-decoration: underline dotted;
  text-decoration-color: var(--paseo-finder-accent);
  text-underline-offset: 3px;
}
::highlight(${ENTITY_REF_HIGHLIGHT}) {
  color: var(--paseo-finder-accent);
  text-decoration: underline dotted;
  text-decoration-color: var(--paseo-finder-accent);
  text-underline-offset: 3px;
}
html[${HOVER_ATTR}] ${CONTAINER_SELECTOR.split(", ").join(`, html[${HOVER_ATTR}] `)} {
  cursor: pointer !important;
}
#${TOOLTIP_ID} {
  position: fixed;
  z-index: 2147483000;
  pointer-events: none;
  max-width: 380px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 1px solid var(--paseo-finder-border);
  background: var(--paseo-finder-surface-2);
  color: var(--paseo-finder-fg);
  font: 12px/1.4 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18);
  white-space: pre-line;
}
body code[${NOTION_PILL_ATTR}],
body code[${CADENCE_PILL_ATTR}],
body code[${GITHUB_REPO_PILL_ATTR}] {
  display: inline-flex !important;
  align-items: center;
  gap: 5px;
  padding: 1px 7px !important;
  margin: 0 2px;
  border-radius: 5px !important;
  border: 1px solid var(--paseo-finder-border) !important;
  background-color: var(--paseo-finder-surface-1) !important;
  color: var(--paseo-finder-fg) !important;
  font-weight: 600;
  line-height: 1.4;
  vertical-align: baseline;
  cursor: pointer;
}
body code[${NOTION_PILL_ATTR}]::before,
body code[${CADENCE_PILL_ATTR}]::before,
body code[${GITHUB_REPO_PILL_ATTR}]::before {
  content: "" !important;
  width: 5px;
  height: 5px;
  border-radius: 999px;
  flex-shrink: 0;
  background-color: var(${ENTITY_PILL_V2_DOT_VAR}, var(--paseo-finder-accent)) !important;
}
body code[${NOTION_PILL_ATTR}]::after {
  content: attr(${META_ATTR}) !important;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 0.88em;
  font-weight: 400;
  color: var(--paseo-finder-fg-muted);
}
body code[${CADENCE_PILL_ATTR}]::after {
  content: attr(${CADENCE_META_ATTR}) !important;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 0.88em;
  font-weight: 400;
  color: var(--paseo-finder-fg-muted);
}
body code[${GITHUB_REPO_PILL_ATTR}]::after {
  content: attr(${GITHUB_REPO_META_ATTR}) !important;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 0.88em;
  font-weight: 400;
  color: var(--paseo-finder-fg-muted);
}
body code[${NOTION_PILL_ATTR}]:hover,
body code[${CADENCE_PILL_ATTR}]:hover,
body code[${GITHUB_REPO_PILL_ATTR}]:hover {
  border-color: var(--paseo-finder-border-accent) !important;
  background-color: var(--paseo-finder-surface-2) !important;
}
body code[${NOTION_PILL_ATTR}]:focus-visible,
body code[${CADENCE_PILL_ATTR}]:focus-visible,
body code[${GITHUB_REPO_PILL_ATTR}]:focus-visible {
  outline: 2px solid var(--paseo-finder-accent);
  outline-offset: 1px;
}
#${CONTEXT_MENU_ID} {
  position: fixed;
  z-index: 2147483100;
  min-width: 184px;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--paseo-finder-border);
  background: var(--paseo-finder-surface-0);
  color: var(--paseo-finder-fg);
  font: 12.5px/1.4 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
}
#${CONTEXT_MENU_ID} button {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
#${CONTEXT_MENU_ID} button:hover {
  background: var(--paseo-finder-surface-2);
}
`;

export interface EntityLinkReceipt {
  at: string;
  kind: string;
  token: string;
  target: string;
  ok: boolean;
}

export interface EntityLinkStatus {
  preferences: EntityLinkPreferences;
  source: "default" | "localStorage";
  notionTokenConfigured: boolean;
  notionAppInstalled: boolean;
  githubTokenConfigured: boolean;
  serverCacheCount: number;
  serverGitHubCacheCount: number;
  serverCodeSources: NotionCodeSource[];
  knownCodePrefixes: string[];
  clientResolvedCount: number;
  activePlainTextHighlights: number;
  activeNotionPills: number;
  receipts: EntityLinkReceipt[];
}

export interface EntityLinkSelfTestResult {
  ok: boolean;
  sampleText: string;
  candidatesDetected: number;
  notionResults: EntityRefResolution[];
  githubResults: EntityRefResolution[];
  fileResults: Array<{ token: string; ok: boolean; resolvedPath: string | null }>;
  summary: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface EntityLinkWebClient {
  resolveEntities: (
    input: RpcInput<typeof resolveEntityRefsRpc>,
  ) => Promise<RpcOutput<typeof resolveEntityRefsRpc>>;
  openEntityLink: (
    input: RpcInput<typeof openEntityLinkRpc>,
  ) => Promise<RpcOutput<typeof openEntityLinkRpc>>;
  manageEntityLinks?: (
    input: RpcInput<typeof manageEntityLinksRpc>,
  ) => Promise<RpcOutput<typeof manageEntityLinksRpc>>;
  resolveMarkdownLink?: (input: ResolveMarkdownLinkInput) => Promise<ResolveMarkdownLinkOutput>;
  openFileTarget?: (
    input: RpcInput<typeof openFileTargetRpc>,
  ) => Promise<RpcOutput<typeof openFileTargetRpc>>;
  openCadenceId?: (
    cadenceId: string,
  ) => Promise<{ matched: boolean; scheduleId: string | null; scheduleName: string | null }>;
  getLocale?: () => string | null | undefined;
}

let currentPrefs: EntityLinkPreferences = { ...DEFAULT_ENTITY_LINK_PREFERENCES };
let currentPrefsSource: "default" | "localStorage" = "default";
let activeClient: EntityLinkWebClient | null = null;
let serverNotionTokenConfigured = false;
let serverNotionAppInstalled = false;
let serverGitHubTokenConfigured = false;
let serverCacheCount = 0;
let serverGitHubCacheCount = 0;
let serverCodeSources: NotionCodeSource[] = [];
let serverKnownCodePrefixes: string[] = [...DEFAULT_NOTION_CODE_PREFIXES];
let prefixesVersion = 0;
let activePlainTextHighlights = 0;
let activeNotionPills = 0;
const receipts: EntityLinkReceipt[] = [];

type NotionLookupEntry =
  | { state: "pending" }
  | { state: "failed"; at: number }
  | { state: "done"; result: EntityRefResolution; at: number };

type FileLookupEntry =
  | { state: "pending" }
  | { state: "failed"; at: number }
  | { state: "done"; result: ResolveMarkdownLinkOutput; at: number };

const notionCache = new Map<string, NotionLookupEntry>();
const githubCache = new Map<string, NotionLookupEntry>();
const fileCache = new Map<string, FileLookupEntry>();

export function clearInlineEntityPill(
  code: {
    hasAttribute(name: string): boolean;
    getAttribute(name: string): string | null;
    removeAttribute(name: string): void;
    style: { removeProperty(name: string): void };
  },
  kind: "notion" | "cadence" | "github",
): boolean {
  const pillAttr =
    kind === "notion"
      ? NOTION_PILL_ATTR
      : kind === "cadence"
        ? CADENCE_PILL_ATTR
        : GITHUB_REPO_PILL_ATTR;
  if (!code.hasAttribute(pillAttr)) return false;
  const metaAttr =
    kind === "notion"
      ? META_ATTR
      : kind === "cadence"
        ? CADENCE_META_ATTR
        : GITHUB_REPO_META_ATTR;
  const testIdPrefix =
    kind === "notion"
      ? NOTION_PILL_V2_TESTID_PREFIX
      : kind === "cadence"
        ? CADENCE_PILL_V2_TESTID_PREFIX
        : GITHUB_REPO_PILL_V2_TESTID_PREFIX;
  code.removeAttribute(pillAttr);
  code.removeAttribute(metaAttr);
  code.removeAttribute(CHECKED_ATTR);
  code.style.removeProperty(ENTITY_PILL_V2_DOT_VAR);
  // E10: Preserve shared attributes when an older copy also holds a pill on this element.
  if (!hasAnyLegacyEntityPill(code)) {
    code.removeAttribute("role");
    code.removeAttribute("tabindex");
    code.removeAttribute("title");
    if ((code.getAttribute("data-testid") ?? "").startsWith(testIdPrefix)) {
      code.removeAttribute("data-testid");
    }
  }
  return true;
}

export function isVerifiedGitHubRepoResolution(
  res: EntityRefResolution | null | undefined,
): res is EntityRefResolution {
  return Boolean(res && res.kind === "github_repo" && res.canonicalId);
}

/**
 * Decides whether a bare plain-text UUID/32-hex `notion-id` should be highlighted.
 * Never overrides an authoritative Notion API `not_found` response with surrounding prose context;
 * explicit Notion context fallback applies only when no Notion API token is configured.
 */
export function shouldHighlightPlainTextNotionId(
  candidate: PlainTextEntityCandidate,
  notionRes: EntityRefResolution | null,
  notionTokenConfigured: boolean,
): boolean {
  if (
    notionRes &&
    (notionRes.kind === "notion_page" || notionRes.kind === "notion_database")
  ) {
    return true;
  }
  if (notionTokenConfigured) {
    return false;
  }
  return hasNotionSurroundingContext(candidate.surroundingText);
}

function normalizePrefixList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    const cleaned = String(item ?? "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (cleaned && cleaned.length <= 8) out.add(cleaned);
  }
  return Array.from(out).sort();
}

function getActiveCodePrefixes(): string[] {
  return Array.from(
    normalizeCodePrefixSet([
      ...DEFAULT_NOTION_CODE_PREFIXES,
      ...serverKnownCodePrefixes,
      ...(currentPrefs.customCodePrefixes ?? []),
    ]),
  ).sort();
}

function notionLookupCacheKey(rawToken: string, matchedCode?: string | null): string | null {
  const compact = extractNotionCompactId(rawToken);
  if (compact) return compact;
  const code =
    matchedCode?.trim().toUpperCase() ||
    extractNotionShortCode(rawToken, getActiveCodePrefixes());
  if (code) return `code:${code}`;
  return null;
}

export function applyEntityLinkManageResult(res: ManageEntityLinksOutput): void {
  serverNotionTokenConfigured = res.notionTokenConfigured;
  serverNotionAppInstalled = res.notionAppInstalled;
  if (typeof res.githubTokenConfigured === "boolean") {
    serverGitHubTokenConfigured = res.githubTokenConfigured;
  }
  serverCacheCount = res.cacheCount;
  if (typeof res.githubCacheCount === "number") {
    serverGitHubCacheCount = res.githubCacheCount;
  }
  if (Array.isArray(res.codeSources)) {
    serverCodeSources = res.codeSources;
  }
  if (Array.isArray(res.knownCodePrefixes) && res.knownCodePrefixes.length > 0) {
    serverKnownCodePrefixes = normalizePrefixList(res.knownCodePrefixes);
    prefixesVersion += 1;
  }
  if (res.action === "clear_cache") {
    notionCache.clear();
    githubCache.clear();
    prefixesVersion += 1;
  } else if (res.action === "discover_code_sources") {
    // Allow previously missed short-codes to be re-queried after fresh source discovery
    for (const [key, entry] of Array.from(notionCache.entries())) {
      if (
        key.startsWith("code:") &&
        (entry.state === "failed" || (entry.state === "done" && entry.result.kind === "not_found"))
      ) {
        notionCache.delete(key);
      }
    }
    prefixesVersion += 1;
  }
  emitStatusChanged();
}

function emitStatusChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(ENTITY_LINK_EVENT));
  } catch {
    // ignore
  }
}

function recordReceipt(entry: Omit<EntityLinkReceipt, "at">): void {
  receipts.unshift({ at: new Date().toISOString(), ...entry });
  if (receipts.length > 24) receipts.length = 24;
  emitStatusChanged();
}

export function readEntityLinkPreferences(
  storageOverride?: StorageLike | null,
): EntityLinkPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (!storage) {
    currentPrefsSource = "default";
    return { ...DEFAULT_ENTITY_LINK_PREFERENCES, customCodePrefixes: [...DEFAULT_ENTITY_LINK_PREFERENCES.customCodePrefixes] };
  }
  try {
    const raw = storage.getItem(ENTITY_LINK_STORAGE_KEY);
    if (!raw) {
      currentPrefsSource = "default";
      return { ...DEFAULT_ENTITY_LINK_PREFERENCES, customCodePrefixes: [...DEFAULT_ENTITY_LINK_PREFERENCES.customCodePrefixes] };
    }
    const parsed = JSON.parse(raw) as Partial<EntityLinkPreferences>;
    currentPrefsSource = "localStorage";
    const validTarget =
      parsed.notionOpenTarget === "auto" ||
      parsed.notionOpenTarget === "notion-app" ||
      parsed.notionOpenTarget === "notion-web-app" ||
      parsed.notionOpenTarget === "notion-web-so"
        ? parsed.notionOpenTarget
        : DEFAULT_ENTITY_LINK_PREFERENCES.notionOpenTarget;
    return {
      enabled: parsed.enabled !== false,
      enableNotionLinks: parsed.enableNotionLinks !== false,
      enableNotionShortCodes: parsed.enableNotionShortCodes !== false,
      enableCadenceLinks: parsed.enableCadenceLinks !== false,
      enableGitHubRepoLinks: parsed.enableGitHubRepoLinks !== false,
      enablePlainTextCjkFiles: parsed.enablePlainTextCjkFiles !== false,
      enablePlainTextUriSchemes: parsed.enablePlainTextUriSchemes !== false,
      interceptAnchorNotionLinks: parsed.interceptAnchorNotionLinks !== false,
      notionOpenTarget: validTarget,
      customCodePrefixes: normalizePrefixList(parsed.customCodePrefixes),
    };
  } catch {
    currentPrefsSource = "default";
    return { ...DEFAULT_ENTITY_LINK_PREFERENCES, customCodePrefixes: [...DEFAULT_ENTITY_LINK_PREFERENCES.customCodePrefixes] };
  }
}

export function syncEntityLinkPreferences(
  updates: Partial<EntityLinkPreferences>,
  storageOverride?: StorageLike | null,
): EntityLinkPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  const base = readEntityLinkPreferences(storage);
  const next: EntityLinkPreferences = {
    ...base,
    ...updates,
    customCodePrefixes:
      updates.customCodePrefixes !== undefined
        ? normalizePrefixList(updates.customCodePrefixes)
        : base.customCodePrefixes,
  };
  currentPrefs = next;
  if (storage) {
    try {
      storage.setItem(ENTITY_LINK_STORAGE_KEY, JSON.stringify(next));
      currentPrefsSource = "localStorage";
    } catch {
      // ignore
    }
  }
  emitStatusChanged();
  return next;
}

export function resetEntityLinkPreferences(
  storageOverride?: StorageLike | null,
): EntityLinkPreferences {
  const storage =
    storageOverride !== undefined
      ? storageOverride
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (storage?.removeItem) {
    try {
      storage.removeItem(ENTITY_LINK_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  currentPrefs = {
    ...DEFAULT_ENTITY_LINK_PREFERENCES,
    customCodePrefixes: [...DEFAULT_ENTITY_LINK_PREFERENCES.customCodePrefixes],
  };
  currentPrefsSource = "default";
  emitStatusChanged();
  return { ...currentPrefs, customCodePrefixes: [...currentPrefs.customCodePrefixes] };
}

export function getEntityLinkStatus(): EntityLinkStatus {
  const resolvedUnique = new Set<string>();
  for (const [k, entry] of notionCache.entries()) {
    if (entry.state === "done" && entry.result.kind !== "not_found") {
      resolvedUnique.add(entry.result.compactId ?? k);
    }
  }
  for (const [k, entry] of githubCache.entries()) {
    if (entry.state === "done" && isVerifiedGitHubRepoResolution(entry.result)) {
      resolvedUnique.add(entry.result.canonicalId ?? k);
    }
  }
  let resolvedCount = resolvedUnique.size;
  for (const entry of fileCache.values()) {
    if (entry.state === "done" && entry.result.ok) resolvedCount += 1;
  }
  return {
    preferences: { ...currentPrefs, customCodePrefixes: [...currentPrefs.customCodePrefixes] },
    source: currentPrefsSource,
    notionTokenConfigured: serverNotionTokenConfigured,
    notionAppInstalled: serverNotionAppInstalled,
    githubTokenConfigured: serverGitHubTokenConfigured,
    serverCacheCount,
    serverGitHubCacheCount,
    serverCodeSources: [...serverCodeSources],
    knownCodePrefixes: getActiveCodePrefixes(),
    clientResolvedCount: resolvedCount,
    activePlainTextHighlights,
    activeNotionPills,
    receipts: [...receipts],
  };
}

export async function runEntityLinkSelfTest(
  sampleText = DEFAULT_ENTITY_LINK_SAMPLE,
  options?: { client?: EntityLinkWebClient | null; workspaceId?: string; sourceFilePath?: string },
): Promise<EntityLinkSelfTestResult> {
  const cli = options?.client ?? activeClient;
  const candidates = findEntityCandidatesInText(sampleText, {
    enableNotionLinks: currentPrefs.enableNotionLinks,
    enableNotionShortCodes: currentPrefs.enableNotionShortCodes,
    enableCadenceLinks: currentPrefs.enableCadenceLinks,
    enableGitHubRepoLinks: currentPrefs.enableGitHubRepoLinks,
    enablePlainTextCjkFiles: currentPrefs.enablePlainTextCjkFiles,
    enablePlainTextUriSchemes: currentPrefs.enablePlainTextUriSchemes,
    knownCodePrefixes: getActiveCodePrefixes(),
  });

  const notionTokens = candidates
    .filter((c) => c.kind === "notion-id" || c.kind === "notion-url" || c.kind === "notion-code")
    .map((c) => c.token);
  const githubTokens = candidates
    .filter((c) => c.kind === "github-repo")
    .map((c) => c.token);
  const serverTokens = Array.from(new Set([...notionTokens, ...githubTokens]));
  const githubTokenSet = new Set(githubTokens);

  let notionResults: EntityRefResolution[] = [];
  let githubResults: EntityRefResolution[] = [];
  if (cli && serverTokens.length > 0) {
    try {
      const res = await cli.resolveEntities({
        tokens: serverTokens,
        workspaceId: options?.workspaceId,
        source: "self-test",
      });
      serverNotionTokenConfigured = res.notionTokenConfigured;
      serverNotionAppInstalled = res.notionAppInstalled;
      if (typeof res.githubTokenConfigured === "boolean") {
        serverGitHubTokenConfigured = res.githubTokenConfigured;
      }
      serverCacheCount = res.cacheCount;
      if (typeof res.githubCacheCount === "number") {
        serverGitHubCacheCount = res.githubCacheCount;
      }
      if (Array.isArray(res.knownCodePrefixes) && res.knownCodePrefixes.length > 0) {
        serverKnownCodePrefixes = normalizePrefixList(res.knownCodePrefixes);
      }
      for (const r of res.results) {
        if (r.kind === "github_repo" || githubTokenSet.has(r.token)) {
          githubResults.push(r);
        } else {
          notionResults.push(r);
        }
      }
    } catch {
      notionResults = [];
      githubResults = [];
    }
  }

  const fileResults: Array<{ token: string; ok: boolean; resolvedPath: string | null }> = [];
  if (cli?.resolveMarkdownLink) {
    for (const fc of candidates.filter((c) => c.kind === "file-path").slice(0, 6)) {
      try {
        const res = await cli.resolveMarkdownLink({
          rawLink: fc.token,
          workspaceId: options?.workspaceId,
          sourceFilePath: options?.sourceFilePath,
          allowExtensionlessMd: true,
        });
        fileResults.push({ token: fc.token, ok: res.ok, resolvedPath: res.resolvedPath });
      } catch {
        fileResults.push({ token: fc.token, ok: false, resolvedPath: null });
      }
    }
  }

  const notionOkCount = notionResults.filter((r) => r.kind !== "not_found").length;
  const githubOkCount = githubResults.filter((r) => isVerifiedGitHubRepoResolution(r)).length;
  const fileOkCount = fileResults.filter((f) => f.ok).length;
  const directWebCount = candidates.filter(
    (c) =>
      c.kind === "cadence-id" ||
      c.kind === "bare-web-url" ||
      c.kind === "app-uri",
  ).length;
  const ok =
    candidates.length > 0 &&
    (notionOkCount > 0 || githubOkCount > 0 || fileOkCount > 0 || directWebCount > 0 || !cli);

  recordReceipt({
    kind: "self-test",
    token: sampleText.slice(0, 48).replace(/\s+/g, " "),
    target: `notion=${notionOkCount}/${notionTokens.length}, github=${githubOkCount}/${githubTokens.length}, files=${fileOkCount}/${fileResults.length}`,
    ok,
  });

  return {
    ok,
    sampleText,
    candidatesDetected: candidates.length,
    notionResults,
    githubResults,
    fileResults,
    summary: `detected=${candidates.length}, notion=${notionOkCount}/${notionTokens.length}, github=${githubOkCount}/${githubTokens.length}, files=${fileOkCount}/${fileResults.length}`,
  };
}

function truncateText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function needsNotionLookup(entry: NotionLookupEntry | undefined, now: number): boolean {
  if (!entry) return true;
  if (entry.state === "failed") return now - entry.at > FAILED_RETRY_MS;
  if (entry.state === "done" && entry.result.kind === "not_found") {
    return now - entry.at > NOT_FOUND_RETRY_MS;
  }
  return false;
}

function needsFileLookup(entry: FileLookupEntry | undefined, now: number): boolean {
  if (!entry) return true;
  if (entry.state === "failed") return now - entry.at > FAILED_RETRY_MS;
  if (entry.state === "done" && !entry.result.ok) {
    return now - entry.at > NOT_FOUND_RETRY_MS;
  }
  return false;
}

export function describeEntityTooltip(
  candidate: PlainTextEntityCandidate,
  notionRes: EntityRefResolution | null,
  fileRes: ResolveMarkdownLinkOutput | null,
  zh: boolean,
): string {
  if (candidate.kind === "file-path") {
    const label = fileRes?.workspaceRelativePath || fileRes?.resolvedPath || candidate.token;
    return zh
      ? `本地文件：${label}\n点击在 Paseo 中打开（⌘+点击系统默认打开）`
      : `Local file: ${label}\nClick to open in Paseo (Cmd+Click for system default)`;
  }
  if (candidate.kind === "cadence-id") {
    return zh
      ? `定时调度卡：${candidate.token}\n点击查看 Paseo 调度记录（⌥+点击打开 Webhook Hub）`
      : `Cadence card: ${candidate.token}\nClick to open Paseo schedule runs (Option+Click for Webhook Hub)`;
  }
  if (candidate.kind === "github-repo") {
    if (isVerifiedGitHubRepoResolution(notionRes)) {
      const canonical = notionRes.canonicalId!;
      const meta = notionRes.parentLabel ? (zh ? `（${notionRes.parentLabel}）` : ` (${notionRes.parentLabel})`) : "";
      const desc =
        notionRes.title && notionRes.title.toLowerCase() !== canonical.toLowerCase()
          ? `\n${truncateText(notionRes.title, 84)}`
          : "";
      return zh
        ? `GitHub 仓库：${canonical}${meta}${desc}\n点击在浏览器中打开`
        : `GitHub repository: ${canonical}${meta}${desc}\nClick to open in browser`;
    }
    const repoUrl = buildGitHubRepoUrl(candidate.token);
    return zh
      ? `GitHub 仓库：${repoUrl}\n点击在浏览器中打开`
      : `GitHub repository: ${repoUrl}\nClick to open in browser`;
  }
  if (candidate.kind === "app-uri") {
    if (/^conversation:\/\//i.test(candidate.token)) {
      return zh ? `点击跳转至对话：${candidate.token}` : `Click to open conversation: ${candidate.token}`;
    }
    return zh ? `应用链接：${candidate.token}\n点击打开` : `App link: ${candidate.token}\nClick to open`;
  }
  if (candidate.kind === "bare-web-url") {
    return zh ? `网页链接：https://${candidate.token}\n点击打开` : `Web link: https://${candidate.token}\nClick to open`;
  }
  if (notionRes && (notionRes.kind === "notion_page" || notionRes.kind === "notion_database")) {
    const baseTypeLabel =
      notionRes.kind === "notion_database"
        ? zh
          ? "Notion 数据库"
          : "Notion Database"
        : zh
          ? "Notion 页面"
          : "Notion Page";
    const dbName =
      notionRes.parentLabel &&
      notionRes.parentLabel !== "Database" &&
      notionRes.parentLabel !== "Page" &&
      notionRes.parentLabel !== "Workspace"
        ? notionRes.parentLabel
        : null;
    const typeLabel = dbName
      ? zh
        ? `${baseTypeLabel}（${dbName}）`
        : `${baseTypeLabel} (${dbName})`
      : baseTypeLabel;
    const rawTitle = notionRes.title ? truncateText(notionRes.title, 72) : notionRes.canonicalId ?? candidate.token;
    const codeTag = notionRes.matchedCode ?? (candidate.kind === "notion-code" ? candidate.token : null);
    const title =
      codeTag && !rawTitle.toUpperCase().startsWith(codeTag.toUpperCase())
        ? `${codeTag} · ${rawTitle}`
        : rawTitle;
    const altHint = zh
      ? "点击在 Notion 中打开 · ⌥+点击切换网页/桌面端 · 右键更多选项"
      : "Click to open in Notion · Option+Click alternates Web/App · Right-click for menu";
    return `${typeLabel}：${title}\n${altHint}`;
  }
  const shortId = (notionRes?.compactId ?? candidate.compactNotionId ?? candidate.token).slice(0, 8);
  return zh
    ? `Notion 链接 / ID（#${shortId}）\n点击在 Notion 中打开 · 右键更多选项`
    : `Notion link / ID (#${shortId})\nClick to open in Notion · Right-click for menu`;
}

interface LiveEntityRef {
  range: Range;
  root: Element;
  candidate: PlainTextEntityCandidate;
  notionRes: EntityRefResolution | null;
  fileRes: ResolveMarkdownLinkOutput | null;
}

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function hitTestRects(entries: Array<{ rects: RectLike[] }>, x: number, y: number): number {
  return entries.findIndex(({ rects }) =>
    rects.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom),
  );
}

function messageTextSignature(text: string): string {
  return `${text.length}:${text.slice(0, 48)}:${text.slice(-48)}`;
}

export async function openExternalBrowserUrl(
  win: unknown,
  url: string,
): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return false;
  const w = win as {
    paseoDesktop?: { opener?: { openUrl?: (target: string) => Promise<unknown> } };
    open?: (target: string, windowName?: string, features?: string) => unknown;
  } | null;
  const desktopOpenUrl = w?.paseoDesktop?.opener?.openUrl;
  if (typeof desktopOpenUrl === "function") {
    try {
      await desktopOpenUrl(url);
      return true;
    } catch {
      // Fall through to window.open
    }
  }
  if (typeof w?.open === "function") {
    try {
      w.open(url, "_blank", "noopener");
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function installEntityLinkEnhancer(client: EntityLinkWebClient): () => void {
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) {
    return () => {};
  }

  const doc = document;
  const win = window;
  activeClient = client;
  currentPrefs = readEntityLinkPreferences(win.localStorage);

  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    (doc.head ?? doc.documentElement)?.appendChild(style);
  }

  const highlights = (win as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightCtor = (win as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  const canHighlight = Boolean(highlights && typeof HighlightCtor === "function");

  let disposed = false;
  let refs: LiveEntityRef[] = [];
  let highlightSig = "";
  let epoch = 0;
  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  let lookupTimer: ReturnType<typeof setTimeout> | null = null;
  let moveFrame = 0;
  let inFlightNotion = false;
  let inFlightGitHub = false;
  let inFlightFiles = false;
  let hoveredRef: LiveEntityRef | null = null;

  const queuedNotionTokens = new Set<string>();
  const queuedGitHubQueries = new Map<string, { slug: string; workspaceId?: string }>();
  const queuedFileQueries = new Map<string, { rawLink: string; workspaceId?: string; sourceFilePath?: string }>();
  const rootCache = new WeakMap<Element, { sig: string; refs: LiveEntityRef[] }>();
  const pillTargets = new Map<string, { resolution: EntityRefResolution; rawToken: string }>();
  const githubPillTargets = new Map<string, string>();
  const instanceId = `nel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const zh = () => isChineseLocale(client.getLocale?.() ?? win.navigator?.language);

  const copyTextSafe = async (text: string) => {
    try {
      if (win.navigator?.clipboard?.writeText) {
        await win.navigator.clipboard.writeText(text);
        return;
      }
    } catch {
      // Fall through to execCommand fallback
    }
    try {
      const ta = doc.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      doc.body.appendChild(ta);
      ta.select();
      doc.execCommand("copy");
      ta.remove();
    } catch {
      // Ignore clipboard failure
    }
  };

  const openCadenceTarget = async (cadenceId: string, openDashboard: boolean): Promise<void> => {
    if (!openDashboard && client.openCadenceId) {
      try {
        const res = await client.openCadenceId(cadenceId);
        if (res.matched) {
          recordReceipt({
            kind: "cadence-schedule",
            token: cadenceId,
            target: res.scheduleName ?? res.scheduleId ?? cadenceId,
            ok: true,
          });
          return;
        }
      } catch {
        // Fall through to Webhook Hub fallback
      }
    }
    const hubUrl = `http://127.0.0.1:9423/dashboard?cadence=${encodeURIComponent(cadenceId)}`;
    const opened = await client.openEntityLink({ url: hubUrl });
    let ok = opened.ok;
    if (!ok) {
      ok = await openExternalBrowserUrl(win, hubUrl);
    }
    recordReceipt({
      kind: "cadence-hub",
      token: cadenceId,
      target: hubUrl,
      ok,
    });
  };

  const openGitHubRepoTarget = async (slug: string, verifiedUrl?: string | null): Promise<void> => {
    const repoUrl = verifiedUrl && /^https:\/\/github\.com\//i.test(verifiedUrl)
      ? verifiedUrl
      : buildGitHubRepoUrl(slug);
    let ok = false;
    try {
      const opened = await client.openEntityLink({ url: repoUrl });
      ok = opened.ok;
    } catch {
      ok = false;
    }
    if (!ok) {
      ok = await openExternalBrowserUrl(win, repoUrl);
    }
    recordReceipt({
      kind: "github-repo",
      token: slug,
      target: repoUrl,
      ok,
    });
  };

  const openNotionTarget = async (
    rawOrUrl: string,
    compactId: string | null,
    resolution: EntityRefResolution | null,
    alternateSurface: boolean,
    explicitTargetOverride?: NotionOpenTarget,
  ): Promise<void> => {
    let target: NotionOpenTarget = explicitTargetOverride ?? currentPrefs.notionOpenTarget;
    if (!explicitTargetOverride && alternateSurface) {
      target =
        target === "notion-web-app" || target === "notion-web-so"
          ? "notion-app"
          : "notion-web-app";
    }
    const preferredInputUrl =
      resolution?.webUrl ??
      (/^https?:\/\//i.test(rawOrUrl) ? rawOrUrl : null) ??
      rawOrUrl;
    const fallbackUrl = selectNotionTargetUrl({
      rawUrl: preferredInputUrl,
      compactId,
      canonicalUrl: resolution?.webUrl ?? (/^https?:\/\//i.test(rawOrUrl) ? rawOrUrl : null),
      preferredTarget: target,
      notionAppInstalled: serverNotionAppInstalled,
    });
    const webFallbackUrl = resolveNotionWebFallbackUrl({
      rawUrl: rawOrUrl,
      compactId,
      canonicalUrl: resolution?.webUrl ?? null,
    });
    const isZh = zh();
    const tokenLabel = resolution?.matchedCode
      ? `${resolution.matchedCode} · ${resolution.title ?? compactId?.slice(0, 8) ?? rawOrUrl.slice(0, 24)}`
      : resolution?.title ?? compactId?.slice(0, 8) ?? rawOrUrl.slice(0, 32);
    try {
      const res = await client.openEntityLink({
        url: preferredInputUrl,
        target,
        entityId: compactId ?? undefined,
      });
      serverNotionAppInstalled = res.notionAppInstalled;
      if (res.ok) {
        const receiptKind =
          res.openedVia === "server-web-fallback"
            ? `${target} -> web`
            : res.openedVia === "server-open-app-direct" ||
                res.openedVia === "server-open-after-lsregister"
              ? `${target} (direct)`
              : target;
        recordReceipt({
          kind: receiptKind,
          token: tokenLabel,
          target: res.openUrl,
          ok: true,
        });
        if (res.openedVia === "server-web-fallback") {
          showFinderNoticeToast(
            doc as never,
            win as never,
            isZh
              ? "Notion 桌面端协议未响应，已改用网页端打开"
              : "Notion desktop handler unavailable; opened in browser",
          );
        }
        return;
      }
      const browserUrl =
        res.openUrl && /^https?:\/\//i.test(res.openUrl)
          ? res.openUrl
          : webFallbackUrl;
      if (browserUrl) {
        const openedInClient = await openExternalBrowserUrl(win, browserUrl);
        recordReceipt({
          kind: res.fallbackFrom ? `${target} -> browser` : `${target} (desktop-opener)`,
          token: tokenLabel,
          target: browserUrl,
          ok: openedInClient,
        });
        if (openedInClient) {
          if (res.fallbackFrom) {
            showFinderNoticeToast(
              doc as never,
              win as never,
              isZh
                ? "Notion 桌面端协议未响应，已改用网页端打开"
                : "Notion desktop handler unavailable; opened in browser",
            );
          }
          return;
        }
      }
      recordReceipt({
        kind: target,
        token: tokenLabel,
        target: res.openUrl,
        ok: false,
      });
      showFinderNoticeToast(doc as never, win as never, res.message, true);
    } catch {
      const browserUrl =
        webFallbackUrl ?? (/^https?:\/\//i.test(fallbackUrl) ? fallbackUrl : null);
      const openedInClient = browserUrl ? await openExternalBrowserUrl(win, browserUrl) : false;
      recordReceipt({
        kind: `${target} -> browser`,
        token: tokenLabel,
        target: browserUrl ?? fallbackUrl,
        ok: openedInClient,
      });
    }
  };

  const openEntityCandidate = async (
    candidate: PlainTextEntityCandidate,
    notionRes: EntityRefResolution | null,
    fileRes: ResolveMarkdownLinkOutput | null,
    ev: { altKey?: boolean; metaKey?: boolean; ctrlKey?: boolean },
  ): Promise<void> => {
    const activeWsId = resolveCurrentActiveWorkspaceId(doc as never, win as never) ?? undefined;

    if (candidate.kind === "file-path") {
      const resolvedPath = fileRes?.resolvedPath;
      if (!resolvedPath) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) {
        const targetMode = ev.altKey ? "finder-reveal" : "system-default";
        if (client.openFileTarget) {
          await client.openFileTarget({
            workspaceId: activeWsId,
            path: resolvedPath,
            target: targetMode,
          });
        }
        recordReceipt({
          kind: `file:${targetMode}`,
          token: candidate.token,
          target: resolvedPath,
          ok: true,
        });
        return;
      }
      if (fileRes.kind === "directory" && client.openFileTarget) {
        await client.openFileTarget({
          workspaceId: activeWsId,
          path: resolvedPath,
          target: "finder-folder",
        });
        return;
      }
      const parsed = parseMarkdownLinkTarget(candidate.token);
      const opened = openResolvedFileInPaseoWorkspace(resolvedPath, {
        workspaceId: activeWsId,
        workspaceRelativePath: fileRes.workspaceRelativePath,
        lineStart: parsed.lineStart,
        lineEnd: parsed.lineEnd,
        lineAnchor: fileRes.lineAnchor ?? null,
        headingAnchor: fileRes.headingAnchor,
      });
      recordReceipt({
        kind: "file:paseo-tab",
        token: candidate.token,
        target: resolvedPath,
        ok: opened,
      });
      return;
    }

    if (candidate.kind === "app-uri") {
      const convMatch = candidate.token.match(/^conversation:\/\/([A-Za-z0-9-]+)/i);
      if (convMatch?.[1]) {
        const refNode = resolveSessionReference(convMatch[1]);
        if (refNode) {
          openLineageTarget(refNode, doc, win);
          recordReceipt({
            kind: "conversation-uri",
            token: candidate.token,
            target: refNode.agentId,
            ok: true,
          });
          return;
        }
        const shortId = convMatch[1].slice(0, 8);
        showFinderNoticeToast(
          doc as never,
          win as never,
          zh()
            ? `未在当前 Paseo 会话目录中找到对话 #${shortId}`
            : `Conversation #${shortId} not found in active Paseo sessions`,
          true,
        );
        recordReceipt({
          kind: "conversation-uri",
          token: candidate.token,
          target: "not-found",
          ok: false,
        });
        return;
      }
      const res = await client.openEntityLink({ url: candidate.token });
      recordReceipt({
        kind: "app-uri",
        token: candidate.token,
        target: res.openUrl,
        ok: res.ok,
      });
      return;
    }

    if (candidate.kind === "cadence-id") {
      await openCadenceTarget(candidate.token, Boolean(ev.altKey));
      return;
    }

    if (candidate.kind === "github-repo") {
      await openGitHubRepoTarget(candidate.token, notionRes?.webUrl ?? null);
      return;
    }

    if (candidate.kind === "bare-web-url") {
      const fullUrl = `https://${candidate.token}`;
      const res = await client.openEntityLink({ url: fullUrl });
      const ok = res.ok || (await openExternalBrowserUrl(win, fullUrl));
      recordReceipt({
        kind: "bare-web-url",
        token: candidate.token,
        target: fullUrl,
        ok,
      });
      return;
    }

    // Notion URL or Notion ID
    await openNotionTarget(
      candidate.token,
      notionRes?.compactId ?? candidate.compactNotionId,
      notionRes,
      Boolean(ev.altKey),
    );
  };

  const closeContextMenu = () => {
    doc.getElementById(CONTEXT_MENU_ID)?.remove();
  };

  const showNotionContextMenu = (
    x: number,
    y: number,
    rawToken: string,
    compactId: string | null,
    resolution: EntityRefResolution | null,
  ) => {
    clearHover();
    closeContextMenu();
    syncPaseoThemeCssVariables(doc as never, win as never);
    const urls = compactId ? buildNotionUrls(compactId, resolution?.webUrl) : null;
    const webUrl = resolution?.webUrl ?? urls?.appWebUrl ?? (/^https?:\/\//i.test(rawToken) ? rawToken : `https://${rawToken}`);
    const desktopUrl = resolution?.desktopUrl ?? urls?.desktopUrl ?? null;
    const isZh = zh();

    const menu = doc.createElement("div");
    menu.id = CONTEXT_MENU_ID;
    menu.setAttribute("data-paseo-finder-injected", "true");
    menu.style.left = `${Math.max(8, Math.min(x, win.innerWidth - 210))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, win.innerHeight - 160))}px`;

    const addItem = (label: string, onClick: () => void) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        closeContextMenu();
        onClick();
      });
      menu.appendChild(btn);
    };

    if (desktopUrl) {
      addItem(isZh ? "在 Notion 桌面端打开" : "Open in Notion App", () => {
        void openNotionTarget(rawToken, compactId, resolution, false, "notion-app");
      });
    }
    addItem(isZh ? "在浏览器打开 (app.notion.com)" : "Open in Browser (app.notion.com)", () => {
      void openNotionTarget(rawToken, compactId, resolution, false, "notion-web-app");
    });
    addItem(isZh ? "复制 Notion 链接" : "Copy Notion URL", () => {
      void copyTextSafe(webUrl);
      showFinderNoticeToast(
        doc as never,
        win as never,
        isZh ? "已复制 Notion 链接" : "Copied Notion URL",
      );
    });
    if (compactId) {
      addItem(isZh ? "复制 Notion ID" : "Copy Notion ID", () => {
        void copyTextSafe(resolution?.canonicalId ?? compactId);
        showFinderNoticeToast(
          doc as never,
          win as never,
          isZh ? "已复制 Notion ID" : "Copied Notion ID",
        );
      });
    }

    doc.body.appendChild(menu);
  };

  const runNotionBatch = async () => {
    if (inFlightNotion || disposed || queuedNotionTokens.size === 0) return;
    const batch = Array.from(queuedNotionTokens).slice(0, BATCH_MAX);
    for (const tok of batch) {
      queuedNotionTokens.delete(tok);
      const key = notionLookupCacheKey(tok);
      if (key) notionCache.set(key, { state: "pending" });
    }
    inFlightNotion = true;
    try {
      const res = await client.resolveEntities({ tokens: batch, source: "timeline-scan" });
      serverNotionTokenConfigured = res.notionTokenConfigured;
      serverNotionAppInstalled = res.notionAppInstalled;
      serverCacheCount = res.cacheCount;
      if (Array.isArray(res.knownCodePrefixes) && res.knownCodePrefixes.length > 0) {
        serverKnownCodePrefixes = normalizePrefixList(res.knownCodePrefixes);
        prefixesVersion += 1;
      }
      const now = Date.now();
      for (const r of res.results) {
        const entry: NotionLookupEntry = { state: "done", result: r, at: now };
        const compact = r.compactId ?? extractNotionCompactId(r.token);
        if (compact) {
          notionCache.set(compact, entry);
        }
        const codeKey = notionLookupCacheKey(r.token, r.matchedCode);
        if (codeKey && codeKey !== compact) {
          notionCache.set(codeKey, entry);
        }
      }
      emitStatusChanged();
    } catch {
      const now = Date.now();
      for (const tok of batch) {
        const key = notionLookupCacheKey(tok);
        if (key) notionCache.set(key, { state: "failed", at: now });
      }
    } finally {
      inFlightNotion = false;
    }
    if (!disposed) {
      epoch += 1;
      scan();
      if (queuedNotionTokens.size > 0 && !lookupTimer) {
        lookupTimer = setTimeout(() => {
          lookupTimer = null;
          void runLookups();
        }, LOOKUP_DEBOUNCE_MS);
      }
    }
  };

  const runGitHubBatch = async () => {
    if (inFlightGitHub || disposed || queuedGitHubQueries.size === 0) return;
    const entries = Array.from(queuedGitHubQueries.entries()).slice(0, BATCH_MAX);
    const byWs = new Map<string, Array<{ key: string; slug: string }>>();
    for (const [key, q] of entries) {
      queuedGitHubQueries.delete(key);
      githubCache.set(key, { state: "pending" });
      const wsBucketKey = q.workspaceId ?? "";
      const bucket = byWs.get(wsBucketKey) ?? [];
      bucket.push({ key, slug: q.slug });
      byWs.set(wsBucketKey, bucket);
    }
    inFlightGitHub = true;
    try {
      await Promise.all(
        Array.from(byWs.entries()).map(async ([wsBucketKey, items]) => {
          const tokens = Array.from(new Set(items.map((it) => it.slug)));
          try {
            const res = await client.resolveEntities({
              tokens,
              workspaceId: wsBucketKey || undefined,
              source: "github-scan",
            });
            if (typeof res.githubTokenConfigured === "boolean") {
              serverGitHubTokenConfigured = res.githubTokenConfigured;
            }
            if (typeof res.githubCacheCount === "number") {
              serverGitHubCacheCount = res.githubCacheCount;
            }
            serverCacheCount = res.cacheCount;
            const now = Date.now();
            const byRepoKey = new Map<string, EntityRefResolution>();
            for (const r of res.results) {
              const parsed = extractGitHubRepoSlug(r.token);
              if (parsed) {
                byRepoKey.set(`${wsBucketKey}::${githubRepoCacheKey(parsed.owner, parsed.repo)}`, r);
              }
            }
            for (const it of items) {
              const matched = byRepoKey.get(it.key);
              if (matched) {
                githubCache.set(it.key, { state: "done", result: matched, at: now });
              } else {
                githubCache.set(it.key, { state: "failed", at: now });
              }
            }
          } catch {
            const now = Date.now();
            for (const it of items) {
              githubCache.set(it.key, { state: "failed", at: now });
            }
          }
        }),
      );
      emitStatusChanged();
    } finally {
      inFlightGitHub = false;
    }
    if (!disposed) {
      epoch += 1;
      scan();
      if (queuedGitHubQueries.size > 0 && !lookupTimer) {
        lookupTimer = setTimeout(() => {
          lookupTimer = null;
          void runLookups();
        }, LOOKUP_DEBOUNCE_MS);
      }
    }
  };

  const runFileBatch = async () => {
    if (inFlightFiles || disposed || queuedFileQueries.size === 0 || !client.resolveMarkdownLink) return;
    const entries = Array.from(queuedFileQueries.entries()).slice(0, 12);
    for (const [k] of entries) {
      queuedFileQueries.delete(k);
      fileCache.set(k, { state: "pending" });
    }
    inFlightFiles = true;
    try {
      await Promise.all(
        entries.map(async ([k, q]) => {
          try {
            const res = await client.resolveMarkdownLink!({
              rawLink: q.rawLink,
              workspaceId: q.workspaceId,
              sourceFilePath: q.sourceFilePath,
              allowExtensionlessMd: false,
            });
            fileCache.set(k, { state: "done", result: res, at: Date.now() });
          } catch {
            fileCache.set(k, { state: "failed", at: Date.now() });
          }
        }),
      );
      emitStatusChanged();
    } finally {
      inFlightFiles = false;
    }
    if (!disposed) {
      epoch += 1;
      scan();
      if (queuedFileQueries.size > 0 && !lookupTimer) {
        lookupTimer = setTimeout(() => {
          lookupTimer = null;
          void runLookups();
        }, LOOKUP_DEBOUNCE_MS);
      }
    }
  };

  const runLookups = async () => {
    await Promise.all([runNotionBatch(), runGitHubBatch(), runFileBatch()]);
  };

  const scheduleLookup = () => {
    if (
      !lookupTimer &&
      (queuedNotionTokens.size > 0 || queuedGitHubQueries.size > 0 || queuedFileQueries.size > 0)
    ) {
      lookupTimer = setTimeout(() => {
        lookupTimer = null;
        void runLookups();
      }, LOOKUP_DEBOUNCE_MS);
    }
  };

  const mountedEntityPills = new WeakMap<
    HTMLElement,
    { kind: "notion" | "cadence" | "github"; text: string }
  >();

  const checkEntityPillForeignRemoval = (
    code: HTMLElement,
    expectedKind: "notion" | "cadence" | "github",
    rawText: string,
    expectedAttr: string,
  ) => {
    const prev = mountedEntityPills.get(code);
    if (
      prev &&
      prev.kind === expectedKind &&
      prev.text === rawText &&
      code.isConnected !== false &&
      !code.hasAttribute(expectedAttr)
    ) {
      mountedEntityPills.delete(code);
      recordFlap(
        {
          module: ENTITY_LINK_FLAP_MODULE,
          surface: ENTITY_LINK_PILL_FLAP_SURFACE,
          kind: "remove",
          writer: "foreign",
          detail: LEGACY_COEXISTENCE_FOREIGN_REMOVE_DETAIL,
        },
        win,
      );
    }
  };

  const removeNotionPill = (code: HTMLElement) => {
    if (mountedEntityPills.get(code)?.kind === "notion") {
      mountedEntityPills.delete(code);
    }
    clearInlineEntityPill(code, "notion");
  };

  const removeCadencePill = (code: HTMLElement) => {
    if (mountedEntityPills.get(code)?.kind === "cadence") {
      mountedEntityPills.delete(code);
    }
    clearInlineEntityPill(code, "cadence");
  };

  const removeGitHubRepoPill = (code: HTMLElement) => {
    if (mountedEntityPills.get(code)?.kind === "github") {
      mountedEntityPills.delete(code);
    }
    clearInlineEntityPill(code, "github");
  };

  const applyVerifiedGitHubRepoPill = (
    code: HTMLElement,
    ghRepo: NonNullable<ReturnType<typeof extractGitHubRepoSlug>>,
    verified: EntityRefResolution,
    tokens: ReturnType<typeof syncPaseoThemeCssVariables>,
    isZh: boolean,
  ): boolean => {
    if (!isVerifiedGitHubRepoResolution(verified)) {
      removeGitHubRepoPill(code);
      return false;
    }
    const rawText = (code.textContent ?? "").trim();
    checkEntityPillForeignRemoval(code, "github", rawText, GITHUB_REPO_PILL_ATTR);
    const canonicalName = verified.canonicalId!;
    const canonicalSlug = ghRepo.issueNumber ? `${canonicalName}#${ghRepo.issueNumber}` : canonicalName;
    const verifiedUrl = buildGitHubRepoUrl(canonicalSlug);
    const meta = "· GitHub ↗";
    const sig = `gh:${canonicalSlug}:${verified.parentLabel ?? ""}:${tokens.name}:${isZh}:${instanceId}`;
    githubPillTargets.set(canonicalSlug, verifiedUrl);
    const expectedTitle = describeEntityTooltip(
      {
        start: 0,
        end: ghRepo.slug.length,
        token: canonicalSlug,
        kind: "github-repo",
        compactNotionId: null,
        surroundingText: canonicalSlug,
      },
      verified,
      null,
      isZh,
    );
    const expectedSharedAttrs = {
      testId: `${GITHUB_REPO_PILL_V2_TESTID_PREFIX}${canonicalSlug}`,
      role: "link",
      tabIndex: 0,
      title: expectedTitle,
    };
    const legacyPresent = hasAnyLegacyEntityPill(code);
    if (code.getAttribute(CHECKED_ATTR) !== sig || !code.hasAttribute(GITHUB_REPO_PILL_ATTR)) {
      code.setAttribute(CHECKED_ATTR, sig);
      code.setAttribute(GITHUB_REPO_PILL_ATTR, canonicalSlug);
      code.setAttribute(GITHUB_REPO_META_ATTR, meta);
      code.style.setProperty(ENTITY_PILL_V2_DOT_VAR, tokens.accent);
      ensureSharedChatPillAttributes(code, expectedSharedAttrs, legacyPresent);
      if (code.getAttribute(GITHUB_REPO_BOUND_ATTR) !== instanceId) {
        code.setAttribute(GITHUB_REPO_BOUND_ATTR, instanceId);
        const owner = instanceId;
        const onGitHubOpen = (ev: MouseEvent | KeyboardEvent) => {
          if (handledEntityPillEvents.has(ev)) return;
          if (code.getAttribute(GITHUB_REPO_BOUND_ATTR) !== owner) return;
          const targetSlug = code.getAttribute(GITHUB_REPO_PILL_ATTR);
          if (!targetSlug) return;
          handledEntityPillEvents.add(ev);
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation?.();
          void openGitHubRepoTarget(targetSlug, githubPillTargets.get(targetSlug) ?? null);
        };
        code.addEventListener("click", onGitHubOpen as EventListener, true);
        code.addEventListener(
          "keydown",
          (ke: KeyboardEvent) => {
            if (ke.key === "Enter" || ke.key === " ") onGitHubOpen(ke);
          },
          true,
        );
      }
    } else {
      // E15 (G2): Restore stripped shared attrs / heal overwritten title before skipping.
      ensureSharedChatPillAttributes(code, expectedSharedAttrs, legacyPresent);
    }
    mountedEntityPills.set(code, { kind: "github", text: rawText });
    return true;
  };

  const enhanceInlineCodeNotionPills = (
    currentId: string | null,
    activeWsId: string | undefined,
    tokens: ReturnType<typeof syncPaseoThemeCssVariables>,
  ): number => {
    if (!currentPrefs.enabled) return 0;
    const isZh = zh();
    const now = Date.now();
    let count = 0;
    const codes = Array.from(doc.querySelectorAll<HTMLElement>("code"));
    for (const code of codes) {
      if (
        code.closest(
          `pre, a, button, [data-testid="agent-composer"], [data-testid="message-input-root"], [data-testid="${SESSION_LINEAGE_BAR_TESTID}"], [data-testid="${LEGACY_SESSION_LINEAGE_BAR_TESTID}"]`,
        )
      ) {
        continue;
      }
      if (!code.closest(CONTAINER_SELECTOR)) continue;
      if (
        code.hasAttribute("data-vec-session-pill") ||
        code.hasAttribute(COMMIT_PILL_V2_ATTR) ||
        code.hasAttribute(LEGACY_COMMIT_PILL_ATTR)
      ) {
        continue;
      }

      const raw = (code.textContent ?? "").trim();
      const prevTracked = mountedEntityPills.get(code);
      if (prevTracked && prevTracked.text !== raw) {
        mountedEntityPills.delete(code);
      }
      const cadenceId = currentPrefs.enableCadenceLinks ? extractCadenceId(raw) : null;
      if (cadenceId) {
        removeNotionPill(code);
        checkEntityPillForeignRemoval(code, "cadence", raw, CADENCE_PILL_ATTR);
        const meta = isZh ? "· 调度 ↗" : "· Schedule ↗";
        const sig = `cad:${cadenceId}:${tokens.name}:${isZh}:${instanceId}`;
        count += 1;
        const expectedCadenceTitle = describeEntityTooltip(
          {
            start: 0,
            end: raw.length,
            token: cadenceId,
            kind: "cadence-id",
            compactNotionId: null,
            surroundingText: raw,
          },
          null,
          null,
          isZh,
        );
        const expectedCadenceAttrs = {
          testId: `${CADENCE_PILL_V2_TESTID_PREFIX}${cadenceId}`,
          role: "link",
          tabIndex: 0,
          title: expectedCadenceTitle,
        };
        const legacyCadencePresent = hasAnyLegacyEntityPill(code);
        if (code.getAttribute(CHECKED_ATTR) !== sig || !code.hasAttribute(CADENCE_PILL_ATTR)) {
          code.setAttribute(CHECKED_ATTR, sig);
          code.setAttribute(CADENCE_PILL_ATTR, cadenceId);
          code.setAttribute(CADENCE_META_ATTR, meta);
          code.style.setProperty(ENTITY_PILL_V2_DOT_VAR, tokens.accent);
          ensureSharedChatPillAttributes(code, expectedCadenceAttrs, legacyCadencePresent);
          if (code.getAttribute(CADENCE_BOUND_ATTR) !== instanceId) {
            code.setAttribute(CADENCE_BOUND_ATTR, instanceId);
            const owner = instanceId;
            const onCadenceOpen = (ev: MouseEvent | KeyboardEvent) => {
              if (handledEntityPillEvents.has(ev)) return;
              if (code.getAttribute(CADENCE_BOUND_ATTR) !== owner) return;
              const targetCadId = code.getAttribute(CADENCE_PILL_ATTR);
              if (!targetCadId) return;
              handledEntityPillEvents.add(ev);
              ev.preventDefault();
              ev.stopPropagation();
              ev.stopImmediatePropagation?.();
              void openCadenceTarget(targetCadId, Boolean(ev.altKey));
            };
            code.addEventListener("click", onCadenceOpen as EventListener, true);
            code.addEventListener(
              "keydown",
              (ke: KeyboardEvent) => {
                if (ke.key === "Enter" || ke.key === " ") onCadenceOpen(ke);
              },
              true,
            );
          }
        } else {
          // E15 (G2): Restore stripped shared attrs / heal overwritten title before skipping.
          ensureSharedChatPillAttributes(code, expectedCadenceAttrs, legacyCadencePresent);
        }
        mountedEntityPills.set(code, { kind: "cadence", text: raw });
        continue;
      }
      removeCadencePill(code);

      const ghRepo = currentPrefs.enableGitHubRepoLinks ? extractGitHubRepoSlug(raw) : null;
      if (ghRepo) {
        removeNotionPill(code);
        const ghCacheKey = `${activeWsId ?? ""}::${githubRepoCacheKey(ghRepo.owner, ghRepo.repo)}`;
        const ghEntry = githubCache.get(ghCacheKey);
        if (needsNotionLookup(ghEntry, now)) {
          queuedGitHubQueries.set(ghCacheKey, { slug: ghRepo.slug, workspaceId: activeWsId });
        }
        if (ghEntry?.state === "done" && isVerifiedGitHubRepoResolution(ghEntry.result)) {
          if (applyVerifiedGitHubRepoPill(code, ghRepo, ghEntry.result, tokens, isZh)) {
            count += 1;
          }
        } else {
          removeGitHubRepoPill(code);
        }
        continue;
      }
      removeGitHubRepoPill(code);

      if (!currentPrefs.enableNotionLinks || !raw || raw.length < 3 || raw.length > 256) {
        removeNotionPill(code);
        continue;
      }
      const compactId = raw.length >= 32 ? extractNotionCompactId(raw) : null;
      const shortCode =
        !compactId && currentPrefs.enableNotionShortCodes
          ? extractNotionShortCode(raw, getActiveCodePrefixes())
          : null;
      if (!compactId && !shortCode) {
        removeNotionPill(code);
        continue;
      }
      if (resolveSessionReference(raw, currentId)) {
        removeNotionPill(code);
        continue;
      }

      const cacheKey = compactId ?? `code:${shortCode}`;
      const lookupToken = shortCode ?? raw;
      const entry = notionCache.get(cacheKey);
      if (needsNotionLookup(entry, now)) {
        queuedNotionTokens.add(lookupToken);
      }
      if (entry?.state !== "done") continue;
      const res = entry.result;
      const isConfirmedNotion = res.kind === "notion_page" || res.kind === "notion_database";
      if (shortCode) {
        if (!isConfirmedNotion || !res.compactId) {
          removeNotionPill(code);
          continue;
        }
      } else if (!isConfirmedNotion && !isNotionUrlLike(raw)) {
        removeNotionPill(code);
        continue;
      }

      const resolvedCompactId = res.compactId ?? compactId;
      if (!resolvedCompactId) {
        removeNotionPill(code);
        continue;
      }

      checkEntityPillForeignRemoval(code, "notion", raw, NOTION_PILL_ATTR);
      const label = res.title ? truncateText(res.title, 24) : resolvedCompactId.slice(0, 8);
      const meta = `· ${res.icon ? `${res.icon} ` : ""}${label} ↗`;
      const testIdSuffix = shortCode ?? resolvedCompactId.slice(0, 8);
      const sig = `${resolvedCompactId}:${testIdSuffix}:${meta}:${tokens.name}:${isZh}:${instanceId}`;
      count += 1;
      const expectedNotionTitle = describeEntityTooltip(
        {
          start: 0,
          end: raw.length,
          token: shortCode ?? raw,
          kind: shortCode ? "notion-code" : "notion-id",
          compactNotionId: resolvedCompactId,
          notionCode: shortCode,
          surroundingText: raw,
        },
        res,
        null,
        isZh,
      );
      const expectedNotionAttrs = {
        testId: `${NOTION_PILL_V2_TESTID_PREFIX}${testIdSuffix}`,
        role: "link",
        tabIndex: 0,
        title: expectedNotionTitle,
      };
      const legacyNotionPresent = hasAnyLegacyEntityPill(code);
      if (code.getAttribute(CHECKED_ATTR) === sig && code.hasAttribute(NOTION_PILL_ATTR)) {
        // E15 (G2): Restore stripped shared attrs / heal overwritten title before skipping.
        ensureSharedChatPillAttributes(code, expectedNotionAttrs, legacyNotionPresent);
        mountedEntityPills.set(code, { kind: "notion", text: raw });
        continue;
      }

      code.setAttribute(CHECKED_ATTR, sig);
      code.setAttribute(NOTION_PILL_ATTR, resolvedCompactId);
      code.setAttribute(META_ATTR, meta);
      code.style.setProperty(ENTITY_PILL_V2_DOT_VAR, tokens.accent);
      ensureSharedChatPillAttributes(code, expectedNotionAttrs, legacyNotionPresent);

      pillTargets.set(resolvedCompactId, { resolution: res, rawToken: shortCode ?? raw });
      mountedEntityPills.set(code, { kind: "notion", text: raw });
      if (code.getAttribute(BOUND_ATTR) !== instanceId) {
        code.setAttribute(BOUND_ATTR, instanceId);
        const owner = instanceId;
        const onPillOpen = (ev: MouseEvent | KeyboardEvent) => {
          if (handledEntityPillEvents.has(ev)) return;
          if (code.getAttribute(BOUND_ATTR) !== owner) return;
          const cid = code.getAttribute(NOTION_PILL_ATTR);
          const stored = cid ? pillTargets.get(cid) : undefined;
          if (!stored || !cid) return;
          handledEntityPillEvents.add(ev);
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation?.();
          void openNotionTarget(stored.rawToken, cid, stored.resolution, Boolean(ev.altKey));
        };
        code.addEventListener("click", onPillOpen as EventListener, true);
        code.addEventListener(
          "keydown",
          (ke: KeyboardEvent) => {
            if (ke.key === "Enter" || ke.key === " ") onPillOpen(ke);
          },
          true,
        );
      }
    }
    return count;
  };

  const scanRoot = (
    root: Element,
    currentId: string | null,
    activeWsId: string | undefined,
    sourceFile: string | undefined,
  ): LiveEntityRef[] => {
    const found: LiveEntityRef[] = [];
    const now = Date.now();
    const activeCodePrefixes = getActiveCodePrefixes();
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP_ANCESTORS)) continue;
      const text = node.nodeValue ?? "";
      const candidates = findEntityCandidatesInText(text, {
        enableNotionLinks: currentPrefs.enableNotionLinks,
        enableNotionShortCodes: currentPrefs.enableNotionShortCodes,
        enableCadenceLinks: currentPrefs.enableCadenceLinks,
        enableGitHubRepoLinks: currentPrefs.enableGitHubRepoLinks,
        enablePlainTextCjkFiles: currentPrefs.enablePlainTextCjkFiles,
        enablePlainTextUriSchemes: currentPrefs.enablePlainTextUriSchemes,
        knownCodePrefixes: activeCodePrefixes,
        isSessionClaimed: (tok) => Boolean(resolveSessionReference(tok, currentId)),
      });
      for (const candidate of candidates) {
        if (candidate.kind === "notion-url" || candidate.kind === "notion-id") {
          const compact = candidate.compactNotionId;
          let notionRes: EntityRefResolution | null = null;
          if (compact) {
            const entry = notionCache.get(compact);
            if (needsNotionLookup(entry, now)) {
              queuedNotionTokens.add(candidate.token);
            }
            if (entry?.state === "done") {
              notionRes = entry.result;
            }
          }
          if (candidate.kind === "notion-id") {
            if (!shouldHighlightPlainTextNotionId(candidate, notionRes, serverNotionTokenConfigured)) {
              continue;
            }
          }
          const range = doc.createRange();
          range.setStart(node, candidate.start);
          range.setEnd(node, candidate.end);
          found.push({ range, root, candidate, notionRes, fileRes: null });
        } else if (candidate.kind === "notion-code") {
          const code = candidate.notionCode ?? candidate.token;
          const entry = notionCache.get(`code:${code}`);
          if (needsNotionLookup(entry, now)) {
            queuedNotionTokens.add(code);
          }
          if (
            entry?.state === "done" &&
            (entry.result.kind === "notion_page" || entry.result.kind === "notion_database") &&
            entry.result.compactId
          ) {
            const range = doc.createRange();
            range.setStart(node, candidate.start);
            range.setEnd(node, candidate.end);
            found.push({ range, root, candidate, notionRes: entry.result, fileRes: null });
          }
        } else if (candidate.kind === "github-repo") {
          const ghParsed = extractGitHubRepoSlug(candidate.token);
          if (!ghParsed) continue;
          const ghCacheKey = `${activeWsId ?? ""}::${githubRepoCacheKey(ghParsed.owner, ghParsed.repo)}`;
          const ghEntry = githubCache.get(ghCacheKey);
          if (needsNotionLookup(ghEntry, now)) {
            queuedGitHubQueries.set(ghCacheKey, { slug: ghParsed.slug, workspaceId: activeWsId });
          }
          if (ghEntry?.state === "done" && isVerifiedGitHubRepoResolution(ghEntry.result)) {
            const canonicalName = ghEntry.result.canonicalId!;
            const verifiedUrl = buildGitHubRepoUrl(
              ghParsed.issueNumber ? `${canonicalName}#${ghParsed.issueNumber}` : canonicalName,
            );
            const verifiedForToken: EntityRefResolution = {
              ...ghEntry.result,
              token: ghParsed.slug,
              webUrl: verifiedUrl,
            };
            const range = doc.createRange();
            range.setStart(node, candidate.start);
            range.setEnd(node, candidate.end);
            found.push({ range, root, candidate, notionRes: verifiedForToken, fileRes: null });
          }
        } else if (candidate.kind === "file-path") {
          if (!client.resolveMarkdownLink) continue;
          const fileKey = `${activeWsId ?? ""}::${sourceFile ?? ""}::${candidate.token}`;
          const fEntry = fileCache.get(fileKey);
          if (needsFileLookup(fEntry, now)) {
            queuedFileQueries.set(fileKey, {
              rawLink: candidate.token,
              workspaceId: activeWsId,
              sourceFilePath: sourceFile,
            });
          }
          if (fEntry?.state === "done" && fEntry.result.ok && fEntry.result.resolvedPath) {
            const range = doc.createRange();
            range.setStart(node, candidate.start);
            range.setEnd(node, candidate.end);
            found.push({ range, root, candidate, notionRes: null, fileRes: fEntry.result });
          }
        } else {
          const range = doc.createRange();
          range.setStart(node, candidate.start);
          range.setEnd(node, candidate.end);
          found.push({ range, root, candidate, notionRes: null, fileRes: null });
        }
      }
    }
    return found;
  };

  const scan = () => {
    scanTimer = null;
    if (disposed) return;

    if (!currentPrefs.enabled) {
      refs = [];
      activePlainTextHighlights = 0;
      activeNotionPills = 0;
      if (highlights) {
        highlights.delete(NOTION_REF_HIGHLIGHT);
        highlights.delete(ENTITY_REF_HIGHLIGHT);
      }
      for (const el of Array.from(doc.querySelectorAll<HTMLElement>(`[${NOTION_PILL_ATTR}], [${CADENCE_PILL_ATTR}], [${GITHUB_REPO_PILL_ATTR}]`))) {
        removeNotionPill(el);
        removeCadencePill(el);
        removeGitHubRepoPill(el);
      }
      return;
    }

    const tokens = syncPaseoThemeCssVariables(doc as never, win as never);
    const currentId = extractCurrentWorkspaceAndAgent(doc, win).agentId;
    const activeWsId = resolveCurrentActiveWorkspaceId(doc as never, win as never) ?? undefined;
    const next: LiveEntityRef[] = [];
    const sigs: string[] = [];

    for (const root of Array.from(doc.querySelectorAll(CONTAINER_SELECTOR))) {
      if (!root.getClientRects().length) continue;
      if (root.parentElement?.closest(CONTAINER_SELECTOR)) continue;
      const inPreview = root.matches('[data-testid="markdown-preview-frame"]');
      const sourceFile = inPreview
        ? resolveActivePreviewFilePath(doc, win, activeWsId, root as HTMLElement) ?? undefined
        : undefined;
      const sig = `${epoch}:${prefixesVersion}:${currentId}:${activeWsId ?? ""}:${sourceFile ?? ""}:${JSON.stringify(currentPrefs)}:${messageTextSignature(root.textContent ?? "")}`;
      let entry = rootCache.get(root);
      if (!entry || entry.sig !== sig) {
        entry = { sig, refs: scanRoot(root, currentId, activeWsId, sourceFile) };
        rootCache.set(root, entry);
      }
      next.push(...entry.refs);
      if (entry.refs.length) sigs.push(`${sig}#${entry.refs.length}`);
    }

    refs = next;
    activePlainTextHighlights = next.length;
    activeNotionPills = enhanceInlineCodeNotionPills(currentId, activeWsId, tokens);
    scheduleLookup();

    const sig = `${sigs.join("|")}:${tokens.name}:${activeNotionPills}`;
    if (sig !== highlightSig) {
      highlightSig = sig;
      if (canHighlight && highlights && HighlightCtor) {
        const isNotionKind = (k: PlainTextEntityCandidate["kind"]) =>
          k === "notion-id" || k === "notion-url" || k === "notion-code";
        const notionRanges = next.filter((r) => isNotionKind(r.candidate.kind)).map((r) => r.range);
        const entityRanges = next.filter((r) => !isNotionKind(r.candidate.kind)).map((r) => r.range);
        if (notionRanges.length) {
          highlights.set(NOTION_REF_HIGHLIGHT, new HighlightCtor(...notionRanges));
        } else {
          highlights.delete(NOTION_REF_HIGHLIGHT);
        }
        if (entityRanges.length) {
          highlights.set(ENTITY_REF_HIGHLIGHT, new HighlightCtor(...entityRanges));
        } else {
          highlights.delete(ENTITY_REF_HIGHLIGHT);
        }
      }
      emitStatusChanged();
    }
  };

  const scheduleScan = () => {
    if (!scanTimer) scanTimer = setTimeout(scan, 260);
  };

  const refAt = (x: number, y: number): LiveEntityRef | null => {
    if (!refs.length) return null;
    const top = doc.elementFromPoint(x, y);
    const root = top?.closest(CONTAINER_SELECTOR);
    if (!top || !root) return null;
    const candidates = refs.filter((r) => {
      if (r.root !== root || !r.range.startContainer.isConnected) return false;
      const parent = r.range.startContainer.parentElement;
      return Boolean(parent && (parent === top || parent.contains(top) || top.contains(parent)));
    });
    const index = hitTestRects(
      candidates.map((r) => ({ rects: Array.from(r.range.getClientRects()) })),
      x,
      y,
    );
    return index >= 0 ? candidates[index]! : null;
  };

  const tooltip = (): HTMLElement => {
    let el = doc.getElementById(TOOLTIP_ID);
    if (!el) {
      el = doc.createElement("div");
      el.id = TOOLTIP_ID;
      el.setAttribute("role", "tooltip");
      el.setAttribute("data-testid", "paseo-finder-entity-ref-tooltip");
      el.setAttribute("data-paseo-finder-injected", "true");
      doc.body.appendChild(el);
    }
    return el;
  };

  const clearHover = () => {
    if (moveFrame) {
      win.cancelAnimationFrame(moveFrame);
      moveFrame = 0;
    }
    hoveredRef = null;
    doc.documentElement.removeAttribute(HOVER_ATTR);
    doc.getElementById(TOOLTIP_ID)?.remove();
  };

  const onPointerMove = (ev: PointerEvent) => {
    if (doc.getElementById(CONTEXT_MENU_ID)) {
      if (hoveredRef) clearHover();
      return;
    }
    if (moveFrame) return;
    const { clientX, clientY } = ev;
    moveFrame = win.requestAnimationFrame(() => {
      moveFrame = 0;
      if (doc.getElementById(CONTEXT_MENU_ID)) {
        if (hoveredRef) clearHover();
        return;
      }
      const hit = refAt(clientX, clientY);
      if (!hit) {
        if (hoveredRef) clearHover();
        return;
      }
      hoveredRef = hit;
      doc.documentElement.setAttribute(
        HOVER_ATTR,
        hit.notionRes?.compactId ?? hit.candidate.token.slice(0, 24),
      );
      syncPaseoThemeCssVariables(doc as never, win as never);
      const tip = tooltip();
      tip.textContent = describeEntityTooltip(hit.candidate, hit.notionRes, hit.fileRes, zh());
      const rect = hit.range.getBoundingClientRect();
      tip.style.left = `${Math.max(8, Math.min(rect.left, win.innerWidth - 388))}px`;
      tip.style.top = `${rect.bottom + 6}px`;
    });
  };

  // E10: Document capture-phase handler for our Wave-5 inline entity pills so our copy always
  // handles activation first and blocks any legacy listener attached to the same `<code>`.
  const handleCapturedEntityPillActivation = (ev: MouseEvent | KeyboardEvent): boolean => {
    if (handledEntityPillEvents.has(ev) || !currentPrefs.enabled) return false;
    const targetEl = ev.target instanceof Element ? ev.target : null;
    if (!targetEl) return false;

    const ghPill = targetEl.closest<HTMLElement>(`code[${GITHUB_REPO_PILL_ATTR}]`);
    if (ghPill && ghPill.getAttribute(GITHUB_REPO_BOUND_ATTR) === instanceId) {
      const targetSlug = ghPill.getAttribute(GITHUB_REPO_PILL_ATTR);
      if (targetSlug) {
        handledEntityPillEvents.add(ev);
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation?.();
        void openGitHubRepoTarget(targetSlug, githubPillTargets.get(targetSlug) ?? null);
        return true;
      }
    }

    const notionPill = targetEl.closest<HTMLElement>(`code[${NOTION_PILL_ATTR}]`);
    if (notionPill && notionPill.getAttribute(BOUND_ATTR) === instanceId) {
      const cid = notionPill.getAttribute(NOTION_PILL_ATTR);
      const stored = cid ? pillTargets.get(cid) : undefined;
      if (cid && stored) {
        handledEntityPillEvents.add(ev);
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation?.();
        void openNotionTarget(stored.rawToken, cid, stored.resolution, Boolean(ev.altKey));
        return true;
      }
    }

    const cadencePill = targetEl.closest<HTMLElement>(`code[${CADENCE_PILL_ATTR}]`);
    if (cadencePill && cadencePill.getAttribute(CADENCE_BOUND_ATTR) === instanceId) {
      const targetCadId = cadencePill.getAttribute(CADENCE_PILL_ATTR);
      if (targetCadId) {
        handledEntityPillEvents.add(ev);
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation?.();
        void openCadenceTarget(targetCadId, Boolean(ev.altKey));
        return true;
      }
    }

    return false;
  };

  const onClickCapture = (ev: MouseEvent) => {
    const clickTargetEl = ev.target instanceof Element ? ev.target : null;
    if (clickTargetEl?.closest(`#${CONTEXT_MENU_ID}`)) {
      return;
    }
    closeContextMenu();
    if (!currentPrefs.enabled || ev.button !== 0) return;

    if (handleCapturedEntityPillActivation(ev)) {
      return;
    }

    // 1. Capture-phase handling for <a href="...notion..."> links when configured
    const anchorEl = ev.target instanceof Element ? ev.target.closest("a[href]") : null;
    if (anchorEl && anchorEl.closest(CONTAINER_SELECTOR)) {
      const href = (anchorEl.getAttribute("href") ?? "").trim();
      if (href && isNotionUrlLike(href) && (currentPrefs.interceptAnchorNotionLinks || /^notion:/i.test(href))) {
        const compact = extractNotionCompactId(href);
        const cachedEntry = compact ? notionCache.get(compact) : undefined;
        const cachedRes = cachedEntry?.state === "done" ? cachedEntry.result : null;
        if (currentPrefs.notionOpenTarget !== "auto" || serverNotionAppInstalled || /^notion:/i.test(href) || ev.altKey) {
          ev.preventDefault();
          ev.stopPropagation();
          void openNotionTarget(href, compact, cachedRes, Boolean(ev.altKey));
          return;
        }
      }
      return;
    }

    if (ev.shiftKey) return;
    const sel = win.getSelection?.();
    if (sel && !sel.isCollapsed) return;

    const hit = refAt(ev.clientX, ev.clientY);
    if (!hit) return;

    doc.documentElement.setAttribute(LAST_CLICK_ATTR, `hit:${hit.candidate.kind}:${hit.candidate.token.slice(0, 16)}`);
    ev.preventDefault();
    ev.stopPropagation();
    clearHover();
    void openEntityCandidate(hit.candidate, hit.notionRes, hit.fileRes, ev);
  };

  const onContextMenuCapture = (ev: MouseEvent) => {
    if (!currentPrefs.enabled || !currentPrefs.enableNotionLinks) return;

    // Check Notion pill
    const pillEl = ev.target instanceof Element ? ev.target.closest<HTMLElement>(`code[${NOTION_PILL_ATTR}]`) : null;
    if (pillEl) {
      const cid = pillEl.getAttribute(NOTION_PILL_ATTR);
      const stored = cid ? pillTargets.get(cid) : undefined;
      if (cid) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        showNotionContextMenu(ev.clientX, ev.clientY, stored?.rawToken ?? cid, cid, stored?.resolution ?? null);
        return;
      }
    }

    // Check Notion <a> link
    const anchorEl = ev.target instanceof Element ? ev.target.closest("a[href]") : null;
    if (anchorEl && anchorEl.closest(CONTAINER_SELECTOR)) {
      const href = (anchorEl.getAttribute("href") ?? "").trim();
      if (href && isNotionUrlLike(href)) {
        const cid = extractNotionCompactId(href);
        const cached = cid ? notionCache.get(cid) : undefined;
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        showNotionContextMenu(ev.clientX, ev.clientY, href, cid, cached?.state === "done" ? cached.result : null);
        return;
      }
    }

    // Check plain-text Notion highlight
    const hit = refAt(ev.clientX, ev.clientY);
    if (
      hit &&
      (hit.candidate.kind === "notion-id" ||
        hit.candidate.kind === "notion-url" ||
        hit.candidate.kind === "notion-code")
    ) {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      showNotionContextMenu(
        ev.clientX,
        ev.clientY,
        hit.candidate.token,
        hit.notionRes?.compactId ?? hit.candidate.compactNotionId,
        hit.notionRes,
      );
    }
  };

  const onKeyDown = (ke: KeyboardEvent) => {
    if (ke.key === "Escape") {
      closeContextMenu();
      return;
    }
    if (ke.key === "Enter" || ke.key === " ") {
      handleCapturedEntityPillActivation(ke);
    }
  };

  const domSub = subscribeDomMutations(
    "entity-link",
    () => {
      scheduleScan();
    },
    {
      doc,
      win,
      characterData: true,
      attributeFilter: ["aria-selected"],
      minIntervalMs: 180,
    },
  );

  const refreshInterval = createVisibilityAwareInterval(
    "entity-link:refresh",
    () => {
      epoch += 1;
      scan();
    },
    FULL_REFRESH_MS,
    { doc, win },
  );

  const onScroll = () => {
    clearHover();
    closeContextMenu();
  };

  doc.addEventListener("pointermove", onPointerMove, { passive: true });
  doc.addEventListener("click", onClickCapture, true);
  win.addEventListener("contextmenu", onContextMenuCapture, true);
  doc.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("scroll", onScroll, true);

  // Hydrate initial server capabilities silently
  if (client.manageEntityLinks) {
    void client
      .manageEntityLinks({ action: "status" })
      .then((res) => {
        applyEntityLinkManageResult(res);
        epoch += 1;
        scheduleScan();
      })
      .catch(() => {});
  }

  scheduleScan();

  (globalThis as Record<string, unknown>).__paseoFinderEntityLinks = {
    status: () => getEntityLinkStatus(),
    selfTest: (sample?: string) => runEntityLinkSelfTest(sample),
    discoverCodeSources: async () => {
      if (!client.manageEntityLinks) return null;
      const res = await client.manageEntityLinks({ action: "discover_code_sources" });
      applyEntityLinkManageResult(res);
      epoch += 1;
      scan();
      return res;
    },
    setPrefs: (next: Partial<EntityLinkPreferences>) => {
      const updated = syncEntityLinkPreferences(next);
      epoch += 1;
      scan();
      return updated;
    },
    resetPrefs: () => {
      const updated = resetEntityLinkPreferences();
      epoch += 1;
      scan();
      return updated;
    },
    scanNow: () => {
      epoch += 1;
      scan();
    },
  };

  return () => {
    disposed = true;
    domSub.unsubscribe();
    refreshInterval.stop();
    if (scanTimer) clearTimeout(scanTimer);
    if (lookupTimer) clearTimeout(lookupTimer);
    if (moveFrame) win.cancelAnimationFrame(moveFrame);
    doc.removeEventListener("pointermove", onPointerMove);
    doc.removeEventListener("click", onClickCapture, true);
    win.removeEventListener("contextmenu", onContextMenuCapture, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    win.removeEventListener("scroll", onScroll, true);
    highlights?.delete(NOTION_REF_HIGHLIGHT);
    highlights?.delete(ENTITY_REF_HIGHLIGHT);
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>(`[${BOUND_ATTR}="${instanceId}"], [${CADENCE_BOUND_ATTR}="${instanceId}"], [${GITHUB_REPO_BOUND_ATTR}="${instanceId}"], [${CHECKED_ATTR}]`))) {
      removeNotionPill(el);
      removeCadencePill(el);
      removeGitHubRepoPill(el);
      el.removeAttribute(BOUND_ATTR);
      el.removeAttribute(CADENCE_BOUND_ATTR);
      el.removeAttribute(GITHUB_REPO_BOUND_ATTR);
      el.removeAttribute(CHECKED_ATTR);
      if (!hasAnyLegacyEntityPill(el)) {
        el.removeAttribute("title");
      }
    }
    clearHover();
    closeContextMenu();
    if (activeClient === client) activeClient = null;
  };
}
