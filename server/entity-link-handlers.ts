import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  type EntityRefResolution,
  type NotionCodeSource,
  buildGitHubRepoUrl,
  buildNotionUrls,
  extractGitHubRepoSlug,
  extractNotionCompactId,
  extractNotionShortCode,
  findEntityCandidatesInText,
  formatDashedUuid,
  githubRepoCacheKey,
  isNotionUrlLike,
  manageEntityLinksRpc,
  normalizeCodePrefixSet,
  openEntityLinkRpc,
  resolveEntityRefsRpc,
  resolveNotionWebFallbackUrl,
  selectNotionTargetUrl,
  summarizeEntityOpenError,
} from "../shared/entity-link-contracts";
import { listAllWorkspaceDirectories, resolveWorkspaceDirectory } from "./handlers";

const FOUND_TTL_MS = 24 * 60 * 60_000;
const NOT_FOUND_TTL_MS = 5 * 60_000;
const GITHUB_NOT_FOUND_AUTHED_TTL_MS = 12 * 60 * 60_000;
const GITHUB_NOT_FOUND_UNAUTHED_TTL_MS = 15 * 60_000;
const GITHUB_TOKEN_CACHE_HIT_MS = 10 * 60_000;
const GITHUB_TOKEN_CACHE_MISS_MS = 2 * 60_000;
const GITHUB_FETCH_TIMEOUT_MS = 2_500;
const GIT_REMOTES_TTL_MS = 60_000;
const CODE_DISCOVERY_COOLDOWN_MS = 10 * 60_000;
const LSREGISTER_REPAIR_COOLDOWN_MS = 10 * 60_000;
const LSREGISTER_BIN =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const FETCH_TIMEOUT_MS = 3_000;
const QUERY_TIMEOUT_MS = 6_000;
const DISCOVERY_TIMEOUT_MS = 12_000;
const MAX_CONCURRENCY = 4;
const MAX_CACHE_ENTRIES = 2_000;

const ALLOWED_EXTERNAL_PROTOCOLS = new Set([
  "http:",
  "https:",
  "notion:",
  "obsidian:",
  "beeper:",
  "slack:",
  "vscode:",
  "cursor:",
  "paseo:",
  "conversation:",
]);

interface CachedEntityRecord {
  compactId: string | null;
  canonicalId: string | null;
  matchedCode?: string | null;
  kind: EntityRefResolution["kind"];
  title: string | null;
  parentLabel: string | null;
  icon: string | null;
  webUrl: string | null;
  notionSoUrl: string | null;
  desktopUrl: string | null;
  githubPrivate?: boolean | null;
  githubStars?: number | null;
  githubLanguage?: string | null;
  githubAuthedCheck?: boolean;
  source: EntityRefResolution["source"];
  checkedAtMs: number;
}

export interface GitHubRepoLookupHit {
  fullName: string;
  htmlUrl: string;
  description: string | null;
  isPrivate: boolean;
  stars: number | null;
  language: string | null;
  transientError?: boolean;
  rateLimitedUntilMs?: number;
}

export interface NotionCodeQueryHit {
  compactId: string;
  canonicalId: string;
  matchedCode: string;
  kind: "notion_page" | "notion_database";
  title: string | null;
  icon: string | null;
  url: string | null;
  parentLabel: string | null;
  transientError?: boolean;
}

export interface NotionCodeSourcesDiskFile {
  version: 1;
  discoveredAt: string;
  sources: NotionCodeSource[];
}

export interface EntityLinkEnv {
  cacheFilePath: string;
  codeSourcesFilePath?: string;
  notionEnvPaths: string[];
  intakeStatePath: string;
  notionSkillCacheDir: string;
  isNotionAppInstalled: () => boolean;
  notionAppPath?: () => string | null;
  fetchNotionObject: (
    dashedUuid: string,
    token: string,
  ) => Promise<{
    kind: "notion_page" | "notion_database";
    title: string | null;
    icon: string | null;
    url: string | null;
    parentLabel: string | null;
    transientError?: boolean;
  } | null>;
  discoverNotionCodeSources?: (
    token: string,
  ) => Promise<{
    sources: NotionCodeSource[];
    seededHits: NotionCodeQueryHit[];
    transientError?: boolean;
  }>;
  queryNotionDataSourceByCode?: (
    source: NotionCodeSource,
    code: string,
    token: string,
  ) => Promise<NotionCodeQueryHit | null>;
  resolveGitHubToken?: () => Promise<string | null>;
  fetchGitHubRepo?: (
    owner: string,
    repo: string,
    token: string | null,
  ) => Promise<GitHubRepoLookupHit | null>;
  listWorkspaceDirs?: () => Promise<string[]>;
  openUrlCommand: (url: string) => Promise<void>;
  openUrlWithAppCommand?: (appPath: string, url: string) => Promise<void>;
  repairLaunchServicesApp?: (appPath: string) => Promise<boolean>;
  now: () => number;
}

function extractNotionTitleFromPayload(obj: Record<string, any>): string | null {
  if (obj.object === "database" || obj.object === "data_source") {
    const titleArr = Array.isArray(obj.title) ? obj.title : [];
    const txt = titleArr.map((t: any) => String(t?.plain_text ?? "")).join("").trim();
    return txt || null;
  }
  const props = obj.properties;
  if (props && typeof props === "object") {
    for (const val of Object.values(props) as Array<Record<string, any>>) {
      if (val?.type === "title" && Array.isArray(val.title)) {
        const txt = val.title.map((t: any) => String(t?.plain_text ?? "")).join("").trim();
        if (txt) return txt;
      }
    }
  }
  return null;
}

function extractNotionIcon(obj: Record<string, any>): string | null {
  const icon = obj.icon;
  if (!icon || typeof icon !== "object") return null;
  if (icon.type === "emoji" && typeof icon.emoji === "string") {
    return icon.emoji;
  }
  return null;
}

function extractParentLabel(obj: Record<string, any>): string | null {
  const p = obj.parent;
  if (!p || typeof p !== "object") return null;
  if (p.type === "database_id" || p.type === "data_source_id") return "Database";
  if (p.type === "page_id") return "Page";
  if (p.type === "workspace") return "Workspace";
  return null;
}

async function defaultFetchNotionObject(
  dashedUuid: string,
  token: string,
): Promise<{
  kind: "notion_page" | "notion_database";
  title: string | null;
  icon: string | null;
  url: string | null;
  parentLabel: string | null;
  transientError?: boolean;
} | null> {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Notion-Version": "2026-03-11",
    Accept: "application/json",
  };
  let sawTransientError = false;
  const fetchOne = async (
    endpoint: string,
    kind: "notion_page" | "notion_database",
  ) => {
    try {
      const res = await fetch(endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) {
          sawTransientError = true;
        }
        return null;
      }
      const data = (await res.json()) as Record<string, any>;
      if (!data || typeof data !== "object") return null;
      return {
        kind,
        title: extractNotionTitleFromPayload(data),
        icon: extractNotionIcon(data),
        url: typeof data.url === "string" ? data.url : null,
        parentLabel: extractParentLabel(data),
      };
    } catch {
      sawTransientError = true;
      return null;
    }
  };

  const pageHit = await fetchOne(`https://api.notion.com/v1/pages/${dashedUuid}`, "notion_page");
  if (pageHit) return pageHit;

  const [dbHit, dsHit] = await Promise.all([
    fetchOne(`https://api.notion.com/v1/databases/${dashedUuid}`, "notion_database"),
    fetchOne(`https://api.notion.com/v1/data_sources/${dashedUuid}`, "notion_database"),
  ]);
  if (dbHit) return dbHit;
  if (dsHit) return dsHit;

  if (sawTransientError) {
    return {
      kind: "notion_page",
      title: null,
      icon: null,
      url: null,
      parentLabel: null,
      transientError: true,
    };
  }
  return null;
}

const CODE_PROP_NAME_RE =
  /^(?:context id|sku code|item code|issue code|task code|short id|code|ref(?:erence)?(?: id| code| number)?)$|(?:^|\s)(?:code|id)$/i;
const EXCLUDED_CODE_PROP_NAME_RE =
  /^(?:provider\b|parent\b|student\b|contract\b|client\b|user\b|account\b|channel\b|session\b|idempotency\b|notion\b)/i;
const STRUCTURED_CODE_VALUE_RE = /^([A-Z][A-Z0-9]{0,7})-([A-Z0-9]{1,16}(?:-[A-Z0-9]{1,16}){0,2})$/;

function extractPropertyPlainText(page: Record<string, any>, propName: string): string {
  const prop = page?.properties?.[propName];
  if (!prop || typeof prop !== "object") return "";
  if (prop.type === "rich_text" && Array.isArray(prop.rich_text)) {
    return prop.rich_text.map((t: any) => String(t?.plain_text ?? "")).join("").trim();
  }
  if (prop.type === "title" && Array.isArray(prop.title)) {
    return prop.title.map((t: any) => String(t?.plain_text ?? "")).join("").trim();
  }
  if (prop.type === "unique_id" && prop.unique_id && typeof prop.unique_id === "object") {
    const num = prop.unique_id.number;
    const pref = typeof prop.unique_id.prefix === "string" ? prop.unique_id.prefix.trim() : "";
    if (typeof num === "number" && pref) return `${pref.toUpperCase()}-${num}`;
  }
  return "";
}

function extractLeadingCodeFromTitle(rawTitle: string): string | null {
  const trimmed = rawTitle.trim();
  if (!trimmed) return null;
  const bracketed = trimmed.match(/^\[([A-Z][A-Z0-9]{0,7}-[A-Z0-9]{1,16}(?:-[A-Z0-9]{1,16}){0,2})\]/);
  if (bracketed?.[1]) return bracketed[1].toUpperCase();
  const bare = trimmed.match(/^([A-Z][A-Z0-9]{0,7}-[A-Z0-9]{1,16}(?:-[A-Z0-9]{1,16}){0,2})(?:$|[\s:·—–\-|])/);
  if (bare?.[1]) return bare[1].toUpperCase();
  return null;
}

function pageToCodeHit(
  page: Record<string, any>,
  matchedCode: string,
  sourceName: string,
): NotionCodeQueryHit | null {
  const rawId = typeof page?.id === "string" ? page.id : "";
  const compact = rawId.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(compact)) return null;
  return {
    compactId: compact,
    canonicalId: formatDashedUuid(compact),
    matchedCode: matchedCode.toUpperCase(),
    kind: "notion_page",
    title: extractNotionTitleFromPayload(page),
    icon: extractNotionIcon(page),
    url: typeof page.url === "string" ? page.url : null,
    parentLabel: sourceName || extractParentLabel(page),
  };
}

async function defaultQueryNotionDataSourceByCode(
  source: NotionCodeSource,
  code: string,
  token: string,
): Promise<NotionCodeQueryHit | null> {
  const normalizedCode = code.trim().toUpperCase();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Notion-Version": "2026-03-11",
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  let filter: Record<string, unknown> | null = null;
  if (source.codePropertyType === "rich_text") {
    filter = { property: source.codeProperty, rich_text: { equals: normalizedCode } };
  } else if (source.codePropertyType === "title") {
    filter = { property: source.codeProperty, title: { contains: normalizedCode } };
  } else if (source.codePropertyType === "unique_id") {
    const m = normalizedCode.match(/^([A-Z][A-Z0-9]{0,7})-(\d+)$/);
    if (!m) return null;
    if (source.uniqueIdPrefix && m[1] !== source.uniqueIdPrefix.toUpperCase()) return null;
    const num = Number.parseInt(m[2]!, 10);
    if (!Number.isFinite(num)) return null;
    filter = { property: source.codeProperty, unique_id: { equals: num } };
  }
  if (!filter) return null;

  try {
    const res = await fetch(`https://api.notion.com/v1/data_sources/${source.dataSourceId}/query`, {
      method: "POST",
      headers,
      body: JSON.stringify({ filter, page_size: 10 }),
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
    if (!res.ok) {
      if (res.status === 429 || res.status >= 500) {
        return {
          compactId: "",
          canonicalId: "",
          matchedCode: normalizedCode,
          kind: "notion_page",
          title: null,
          icon: null,
          url: null,
          parentLabel: source.name,
          transientError: true,
        };
      }
      return null;
    }
    const body = (await res.json()) as { results?: Array<Record<string, any>> };
    const rows = Array.isArray(body?.results) ? body.results : [];
    for (const row of rows) {
      if (row?.in_trash || row?.archived) continue;
      const val = extractPropertyPlainText(row, source.codeProperty);
      if (source.codePropertyType === "rich_text") {
        if (val.toUpperCase() === normalizedCode) {
          return pageToCodeHit(row, normalizedCode, source.name);
        }
      } else if (source.codePropertyType === "unique_id") {
        if (val.toUpperCase() === normalizedCode) {
          return pageToCodeHit(row, normalizedCode, source.name);
        }
      } else if (source.codePropertyType === "title") {
        const leading = extractLeadingCodeFromTitle(val);
        if (leading === normalizedCode) {
          return pageToCodeHit(row, normalizedCode, source.name);
        }
      }
    }
    return null;
  } catch {
    return {
      compactId: "",
      canonicalId: "",
      matchedCode: normalizedCode,
      kind: "notion_page",
      title: null,
      icon: null,
      url: null,
      parentLabel: source.name,
      transientError: true,
    };
  }
}

async function defaultDiscoverNotionCodeSources(token: string): Promise<{
  sources: NotionCodeSource[];
  seededHits: NotionCodeQueryHit[];
  transientError?: boolean;
}> {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Notion-Version": "2026-03-11",
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const rawSources: Array<{
    dataSourceId: string;
    name: string;
    codeProperty: string;
    codePropertyType: "rich_text" | "title" | "unique_id";
    uniqueIdPrefix: string | null;
  }> = [];

  let cursor: string | undefined;
  let sawTransientError = false;
  for (let pageIdx = 0; pageIdx < 3; pageIdx += 1) {
    try {
      const payload: Record<string, unknown> = {
        filter: { value: "data_source", property: "object" },
        page_size: 100,
      };
      if (cursor) payload.start_cursor = cursor;
      const res = await fetch("https://api.notion.com/v1/search", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) sawTransientError = true;
        break;
      }
      const data = (await res.json()) as {
        results?: Array<Record<string, any>>;
        has_more?: boolean;
        next_cursor?: string | null;
      };
      for (const ds of data?.results ?? []) {
        if (!ds || typeof ds !== "object" || ds.in_trash || ds.archived) continue;
        const dsId = typeof ds.id === "string" ? ds.id : "";
        if (!dsId) continue;
        const dsName = extractNotionTitleFromPayload(ds) ?? dsId.slice(0, 8);
        const props = ds.properties && typeof ds.properties === "object" ? ds.properties : {};
        for (const [propName, propDef] of Object.entries(props) as Array<[string, Record<string, any>]>) {
          const ptype = propDef?.type;
          if (ptype === "unique_id") {
            const pref =
              typeof propDef.unique_id?.prefix === "string" && propDef.unique_id.prefix.trim()
                ? propDef.unique_id.prefix.trim().toUpperCase()
                : null;
            if (pref) {
              rawSources.push({
                dataSourceId: dsId,
                name: dsName,
                codeProperty: propName,
                codePropertyType: "unique_id",
                uniqueIdPrefix: pref,
              });
            }
          } else if (
            (ptype === "rich_text" || ptype === "title") &&
            CODE_PROP_NAME_RE.test(propName.trim()) &&
            !EXCLUDED_CODE_PROP_NAME_RE.test(propName.trim())
          ) {
            rawSources.push({
              dataSourceId: dsId,
              name: dsName,
              codeProperty: propName,
              codePropertyType: ptype,
              uniqueIdPrefix: null,
            });
          }
        }
      }
      if (!data?.has_more || !data.next_cursor) break;
      cursor = data.next_cursor;
    } catch {
      sawTransientError = true;
      break;
    }
  }

  const verifiedSources: NotionCodeSource[] = [];
  const seededHits: NotionCodeQueryHit[] = [];

  // Sample page 1 of rich_text/title candidates with concurrency 3 (matching Notion's 3 req/s limit)
  // to auto-extract real prefixes and warm the cache without triggering 429 throttling.
  const textCandidates = rawSources
    .filter((s) => s.codePropertyType !== "unique_id")
    .sort((a, b) => {
      const rank = (prop: string) =>
        /^(?:context id|sku code|item code|sku id|issue code|task code|short id)$/i.test(prop.trim())
          ? 0
          : 1;
      return rank(a.codeProperty) - rank(b.codeProperty) || a.name.localeCompare(b.name);
    })
    .slice(0, 12);
  const uniqueSources = rawSources.filter((s) => s.codePropertyType === "unique_id");

  const MAX_DISCOVERY_CONCURRENCY = 3;
  let candidateCursor = 0;
  const runDiscoveryWorker = async () => {
    while (candidateCursor < textCandidates.length) {
      const cand = textCandidates[candidateCursor++]!;
      try {
        const res = await fetch(`https://api.notion.com/v1/data_sources/${cand.dataSourceId}/query`, {
          method: "POST",
          headers,
          body: JSON.stringify({ page_size: 100 }),
          signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
        });
        if (!res.ok) continue;
        const body = (await res.json()) as { results?: Array<Record<string, any>> };
        const rows = Array.isArray(body?.results) ? body.results : [];
        const prefixSet = new Set<string>();
        let matchedRows = 0;

        for (const row of rows) {
          if (row?.in_trash || row?.archived) continue;
          const rawVal = extractPropertyPlainText(row, cand.codeProperty);
          if (!rawVal) continue;
          const code =
            cand.codePropertyType === "rich_text"
              ? STRUCTURED_CODE_VALUE_RE.test(rawVal.toUpperCase())
                ? rawVal.toUpperCase()
                : null
              : extractLeadingCodeFromTitle(rawVal);
          if (!code) continue;
          const pm = STRUCTURED_CODE_VALUE_RE.exec(code);
          if (!pm?.[1]) continue;
          prefixSet.add(pm[1]);
          matchedRows += 1;
          const hit = pageToCodeHit(row, code, cand.name);
          if (hit) seededHits.push(hit);
        }

        if (matchedRows > 0) {
          verifiedSources.push({
            ...cand,
            prefixes: Array.from(prefixSet).sort(),
            rowCount: rows.length,
          });
        }
      } catch {
        // Ignore single source warm failure
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(MAX_DISCOVERY_CONCURRENCY, textCandidates.length) }, runDiscoveryWorker),
  );

  for (const us of uniqueSources) {
    verifiedSources.push({
      ...us,
      prefixes: us.uniqueIdPrefix ? [us.uniqueIdPrefix] : [],
    });
  }

  verifiedSources.sort(
    (a, b) =>
      (b.rowCount ?? 0) - (a.rowCount ?? 0) ||
      b.prefixes.length - a.prefixes.length ||
      a.name.localeCompare(b.name),
  );
  return {
    sources: verifiedSources,
    seededHits,
    transientError: sawTransientError && verifiedSources.length === 0,
  };
}

const lsregisterLastAttemptByApp = new Map<string, number>();

export function findInstalledNotionAppPath(): string | null {
  if (process.platform !== "darwin") return null;
  const candidates = [
    "/Applications/Notion.app",
    path.join(os.homedir(), "Applications", "Notion.app"),
  ];
  for (const appPath of candidates) {
    if (
      fsSync.existsSync(appPath) &&
      fsSync.existsSync(path.join(appPath, "Contents", "MacOS", "Notion"))
    ) {
      return appPath;
    }
  }
  return null;
}

async function defaultRepairLaunchServicesApp(appPath: string, nowMs: number): Promise<boolean> {
  if (process.platform !== "darwin" || !appPath) return false;
  if (!fsSync.existsSync(LSREGISTER_BIN) || !fsSync.existsSync(appPath)) return false;
  const lastAttempt = lsregisterLastAttemptByApp.get(appPath) ?? 0;
  if (lastAttempt > 0 && nowMs >= lastAttempt && nowMs - lastAttempt < LSREGISTER_REPAIR_COOLDOWN_MS) {
    return false;
  }
  lsregisterLastAttemptByApp.set(appPath, nowMs);
  try {
    await execCommand(LSREGISTER_BIN, ["-f", appPath], { timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

let cachedGitHubToken: { token: string | null; fetchedAtMs: number } | null = null;
let githubTokenInFlight: Promise<string | null> | null = null;
let githubRateLimitedUntilMs = 0;

export function resetGitHubResolverState(): void {
  cachedGitHubToken = null;
  githubTokenInFlight = null;
  githubRateLimitedUntilMs = 0;
  localGitRemotesCache.clear();
  localGitRemotesInFlight.clear();
}

async function defaultResolveGitHubToken(nowMs: number = Date.now()): Promise<string | null> {
  const direct = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  if (direct) return direct;

  if (cachedGitHubToken) {
    const ttl = cachedGitHubToken.token ? GITHUB_TOKEN_CACHE_HIT_MS : GITHUB_TOKEN_CACHE_MISS_MS;
    if (nowMs >= cachedGitHubToken.fetchedAtMs && nowMs - cachedGitHubToken.fetchedAtMs < ttl) {
      return cachedGitHubToken.token;
    }
  }
  if (githubTokenInFlight) {
    return githubTokenInFlight;
  }

  const run = (async (): Promise<string | null> => {
    const candidates = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "gh"];
    for (const bin of candidates) {
      if (bin.startsWith("/") && !fsSync.existsSync(bin)) continue;
      try {
        const res = await execCommand(bin, ["auth", "token"], { timeout: 2_500 });
        const tok = String(res?.stdout ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
        if (tok && tok.length >= 16 && !/\s/.test(tok)) {
          cachedGitHubToken = { token: tok, fetchedAtMs: Date.now() };
          return tok;
        }
      } catch {
        // Try next gh binary candidate
      }
    }
    cachedGitHubToken = { token: null, fetchedAtMs: Date.now() };
    return null;
  })().finally(() => {
    if (githubTokenInFlight === run) {
      githubTokenInFlight = null;
    }
  });

  githubTokenInFlight = run;
  return run;
}

async function defaultFetchGitHubRepo(
  owner: string,
  repo: string,
  token: string | null,
): Promise<GitHubRepoLookupHit | null> {
  const nowMs = Date.now();
  if (githubRateLimitedUntilMs > nowMs) {
    return {
      fullName: "",
      htmlUrl: "",
      description: null,
      isPrivate: false,
      stars: null,
      language: null,
      transientError: true,
      rateLimitedUntilMs: githubRateLimitedUntilMs,
    };
  }

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "paseo-powerpack-entity-link",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const res = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      },
    );
    if (res.status === 404 || res.status === 451) {
      return null;
    }
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get("x-ratelimit-remaining");
      const resetRaw = res.headers.get("x-ratelimit-reset");
      const retryAfterRaw = res.headers.get("retry-after");
      if (res.status === 429 || remaining === "0" || retryAfterRaw) {
        let waitMs = 60_000;
        if (retryAfterRaw && /^\d+$/.test(retryAfterRaw.trim())) {
          waitMs = Math.max(15_000, Math.min(10 * 60_000, Number.parseInt(retryAfterRaw.trim(), 10) * 1000));
        } else if (resetRaw && /^\d+$/.test(resetRaw.trim())) {
          const resetMs = Number.parseInt(resetRaw.trim(), 10) * 1000;
          if (resetMs > nowMs) {
            waitMs = Math.max(15_000, Math.min(10 * 60_000, resetMs - nowMs));
          }
        }
        githubRateLimitedUntilMs = nowMs + waitMs;
      }
      return {
        fullName: "",
        htmlUrl: "",
        description: null,
        isPrivate: false,
        stars: null,
        language: null,
        transientError: true,
        rateLimitedUntilMs: githubRateLimitedUntilMs > nowMs ? githubRateLimitedUntilMs : undefined,
      };
    }
    if (!res.ok) {
      return {
        fullName: "",
        htmlUrl: "",
        description: null,
        isPrivate: false,
        stars: null,
        language: null,
        transientError: true,
      };
    }
    const data = (await res.json()) as Record<string, any>;
    if (!data || typeof data !== "object" || typeof data.full_name !== "string") {
      return null;
    }
    const fullName = data.full_name.trim();
    const htmlUrl =
      typeof data.html_url === "string" && /^https:\/\/github\.com\//i.test(data.html_url)
        ? data.html_url
        : `https://github.com/${fullName}`;
    return {
      fullName,
      htmlUrl,
      description: typeof data.description === "string" && data.description.trim() ? data.description.trim() : null,
      isPrivate: Boolean(data.private),
      stars: typeof data.stargazers_count === "number" && Number.isFinite(data.stargazers_count) ? data.stargazers_count : null,
      language: typeof data.language === "string" && data.language.trim() ? data.language.trim() : null,
    };
  } catch {
    return {
      fullName: "",
      htmlUrl: "",
      description: null,
      isPrivate: false,
      stars: null,
      language: null,
      transientError: true,
    };
  }
}

const GITHUB_REMOTE_URL_RE =
  /github\.com[:/]([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9]))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:[\s"'/]|$)/gi;

const localGitRemotesCache = new Map<string, { builtAtMs: number; index: Map<string, string> }>();
const localGitRemotesInFlight = new Map<string, Promise<Map<string, string>>>();

async function readGitConfigForDir(dir: string): Promise<string | null> {
  const dotGit = path.join(dir, ".git");
  try {
    const st = await fs.stat(dotGit);
    if (st.isDirectory()) {
      return await fs.readFile(path.join(dotGit, "config"), "utf8");
    }
    if (st.isFile()) {
      const pointer = await fs.readFile(dotGit, "utf8");
      const m = pointer.match(/^gitdir:\s*(.+)$/im);
      if (m?.[1]) {
        const gitDir = path.resolve(dir, m[1].trim());
        try {
          const commonRaw = await fs.readFile(path.join(gitDir, "commondir"), "utf8");
          if (commonRaw.trim()) {
            const commonDir = path.resolve(gitDir, commonRaw.trim());
            return await fs.readFile(path.join(commonDir, "config"), "utf8");
          }
        } catch {
          // Fall back to gitDir/config
        }
        return await fs.readFile(path.join(gitDir, "config"), "utf8");
      }
    }
  } catch {
    // Not a git repository
  }
  return null;
}

export function extractGitHubRemotesFromGitConfig(gitConfigText: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  GITHUB_REMOTE_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GITHUB_REMOTE_URL_RE.exec(gitConfigText)) !== null) {
    const owner = m[1]!;
    const repo = m[2]!.replace(/\.git$/i, "");
    if (!owner || !repo) continue;
    const full = `${owner}/${repo}`;
    const key = full.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(full);
    }
  }
  return out;
}

async function getLocalGitRemotesIndex(
  dirs: string[],
  nowMs: number,
): Promise<Map<string, string>> {
  const normalizedDirs = Array.from(
    new Set(dirs.map((d) => path.normalize(d).replace(/[\\/]+$/, "")).filter(Boolean)),
  ).sort();
  if (normalizedDirs.length === 0) return new Map();

  const cacheKey = normalizedDirs.join("|");
  const cached = localGitRemotesCache.get(cacheKey);
  if (cached && nowMs >= cached.builtAtMs && nowMs - cached.builtAtMs < GIT_REMOTES_TTL_MS) {
    return cached.index;
  }
  const inflight = localGitRemotesInFlight.get(cacheKey);
  if (inflight) return inflight;

  const buildPromise = (async (): Promise<Map<string, string>> => {
    const index = new Map<string, string>();
    await Promise.all(
      normalizedDirs.slice(0, 64).map(async (dir) => {
        const cfg = await readGitConfigForDir(dir);
        if (!cfg) return;
        for (const fullName of extractGitHubRemotesFromGitConfig(cfg)) {
          const key = fullName.toLowerCase();
          if (!index.has(key)) {
            index.set(key, fullName);
          }
        }
      }),
    );
    localGitRemotesCache.set(cacheKey, { builtAtMs: nowMs, index });
    return index;
  })().finally(() => {
    if (localGitRemotesInFlight.get(cacheKey) === buildPromise) {
      localGitRemotesInFlight.delete(cacheKey);
    }
  });

  localGitRemotesInFlight.set(cacheKey, buildPromise);
  return buildPromise;
}

async function existsAsLocalWorkspacePath(
  owner: string,
  repo: string,
  workspaceRoot: string | null,
): Promise<boolean> {
  if (!workspaceRoot) return false;
  const homeNorm = path.normalize(os.homedir()).replace(/[\\/]+$/, "");
  const normRoot = path.normalize(workspaceRoot).replace(/[\\/]+$/, "");
  if (!normRoot || normRoot === "/" || normRoot === homeNorm) return false;

  const candidates = [
    path.join(normRoot, owner, repo),
    path.join(normRoot, owner, `${repo}.md`),
    path.join(normRoot, "packages", owner, repo),
    path.join(normRoot, "apps", owner, repo),
    path.join(normRoot, "skills", owner, repo),
  ];
  const results = await Promise.all(
    candidates.map(async (cand) => {
      try {
        await fs.stat(cand);
        return true;
      } catch {
        return false;
      }
    }),
  );
  return results.some(Boolean);
}

function formatGitHubParentLabel(hit: {
  isPrivate?: boolean | null;
  stars?: number | null;
  language?: string | null;
  fromLocalRemote?: boolean;
}): string | null {
  const parts: string[] = [];
  if (hit.isPrivate) parts.push("private");
  if (hit.language) parts.push(hit.language);
  if (typeof hit.stars === "number" && hit.stars > 0) {
    parts.push(`${hit.stars.toLocaleString("en-US")} stars`);
  }
  if (parts.length === 0 && hit.fromLocalRemote) {
    return "local git remote";
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function defaultEntityLinkEnv(): EntityLinkEnv {
  const home = os.homedir();
  return {
    cacheFilePath: path.join(home, ".paseo", "file-inspector-finder", "notion-entity-cache.json"),
    codeSourcesFilePath: path.join(home, ".paseo", "file-inspector-finder", "notion-code-sources.json"),
    notionEnvPaths: [
      path.join(home, ".agents", "skills", "notion-mcp-connector", ".env"),
      path.join(home, ".gemini", "antigravity", "skills", "notion-mcp-connector", ".env"),
    ],
    intakeStatePath: path.join(home, ".paseo", "vec-intake", "state.json"),
    notionSkillCacheDir: path.join(home, ".agents", "skills", "notion-mcp-connector", "cache"),
    isNotionAppInstalled: () => Boolean(findInstalledNotionAppPath()),
    notionAppPath: () => findInstalledNotionAppPath(),
    fetchNotionObject: defaultFetchNotionObject,
    discoverNotionCodeSources: defaultDiscoverNotionCodeSources,
    queryNotionDataSourceByCode: defaultQueryNotionDataSourceByCode,
    resolveGitHubToken: () => defaultResolveGitHubToken(),
    fetchGitHubRepo: defaultFetchGitHubRepo,
    openUrlCommand: async (url: string) => {
      if (process.platform === "darwin") {
        await execCommand("/usr/bin/open", [url], { timeout: 5000 });
      } else if (process.platform === "win32") {
        await execCommand("cmd", ["/c", "start", "", url], { timeout: 5000 });
      } else {
        await execCommand("xdg-open", [url], { timeout: 5000 });
      }
    },
    openUrlWithAppCommand: async (appPath: string, url: string) => {
      if (process.platform === "darwin") {
        await execCommand("/usr/bin/open", ["-a", appPath, url], { timeout: 5000 });
      } else {
        throw new Error("Direct app bundle launch is only supported on macOS");
      }
    },
    repairLaunchServicesApp: (appPath: string) => defaultRepairLaunchServicesApp(appPath, Date.now()),
    now: () => Date.now(),
  };
}

const memoryCacheByFile = new Map<string, Map<string, CachedEntityRecord>>();
const diskLoadedFiles = new Set<string>();
const inFlightByCompactKey = new Map<string, Promise<EntityRefResolution>>();
const codeSourcesByFile = new Map<string, NotionCodeSource[]>();
const codeSourcesDiskLoaded = new Set<string>();
const codeDiscoveryInFlight = new Map<string, Promise<NotionCodeSource[]>>();
const codeDiscoveryAttemptedAt = new Map<string, number>();

function resolveCodeSourcesPath(env: EntityLinkEnv): string {
  return (
    env.codeSourcesFilePath ??
    path.join(path.dirname(env.cacheFilePath), "notion-code-sources.json")
  );
}

async function ensureCodeSourcesLoaded(env: EntityLinkEnv): Promise<NotionCodeSource[]> {
  const filePath = resolveCodeSourcesPath(env);
  if (codeSourcesDiskLoaded.has(filePath)) {
    return codeSourcesByFile.get(filePath) ?? [];
  }
  codeSourcesDiskLoaded.add(filePath);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<NotionCodeSourcesDiskFile>;
    const list = Array.isArray(parsed?.sources)
      ? parsed.sources.filter(
          (s): s is NotionCodeSource =>
            Boolean(s && typeof s === "object" && typeof s.dataSourceId === "string" && typeof s.codeProperty === "string"),
        )
      : [];
    codeSourcesByFile.set(filePath, list);
    return list;
  } catch {
    codeSourcesByFile.set(filePath, []);
    return [];
  }
}

async function persistCodeSources(env: EntityLinkEnv, sources: NotionCodeSource[]): Promise<void> {
  const filePath = resolveCodeSourcesPath(env);
  codeSourcesByFile.set(filePath, sources);
  codeSourcesDiskLoaded.add(filePath);
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const doc: NotionCodeSourcesDiskFile = {
      version: 1,
      discoveredAt: new Date(env.now()).toISOString(),
      sources,
    };
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(doc, null, 2), "utf8");
    await fs.rename(tmp, filePath);
  } catch {
    // Non-fatal persistence error
  }
}

function collectKnownPrefixesFromSources(sources: NotionCodeSource[]): string[] {
  const set = normalizeCodePrefixSet();
  for (const s of sources) {
    if (s.uniqueIdPrefix) set.add(s.uniqueIdPrefix.toUpperCase());
    for (const p of s.prefixes ?? []) {
      const cleaned = p.trim().toUpperCase();
      if (cleaned) set.add(cleaned);
    }
  }
  return Array.from(set).sort();
}

async function discoverAndWarmCodeSources(
  token: string,
  env: EntityLinkEnv,
  force = false,
): Promise<{ sources: NotionCodeSource[]; seededCount: number }> {
  const filePath = resolveCodeSourcesPath(env);
  const existing = codeDiscoveryInFlight.get(filePath);
  if (existing) {
    const sources = await existing;
    return { sources, seededCount: 0 };
  }

  const nowMs = env.now();
  const lastAttempt = codeDiscoveryAttemptedAt.get(filePath) ?? 0;
  if (
    !force &&
    lastAttempt > 0 &&
    nowMs - lastAttempt >= 0 &&
    nowMs - lastAttempt < CODE_DISCOVERY_COOLDOWN_MS
  ) {
    return { sources: await ensureCodeSourcesLoaded(env), seededCount: 0 };
  }

  let seededCount = 0;
  const discoverFn = env.discoverNotionCodeSources ?? defaultDiscoverNotionCodeSources;
  const run = (async (): Promise<NotionCodeSource[]> => {
    codeDiscoveryAttemptedAt.set(filePath, nowMs);
    const out = await discoverFn(token);
    if (out.transientError && out.sources.length === 0) {
      // Allow retry sooner if transient failure occurred
      codeDiscoveryAttemptedAt.delete(filePath);
      return await ensureCodeSourcesLoaded(env);
    }
    await persistCodeSources(env, out.sources);

    if (out.seededHits.length > 0) {
      const mem = await ensureDiskCacheLoaded(env);
      for (const hit of out.seededHits) {
        const urls = buildNotionUrls(hit.compactId, hit.url);
        const rec: CachedEntityRecord = {
          compactId: hit.compactId,
          canonicalId: hit.canonicalId,
          matchedCode: hit.matchedCode,
          kind: hit.kind,
          title: hit.title,
          parentLabel: hit.parentLabel,
          icon: hit.icon,
          webUrl: urls.appWebUrl,
          notionSoUrl: urls.notionSoUrl,
          desktopUrl: urls.desktopUrl,
          source: "notion_code_query",
          checkedAtMs: nowMs,
        };
        mem.set(`code:${hit.matchedCode}`, rec);
        mem.set(hit.compactId, rec);
        seededCount += 1;
      }
      await persistDiskCache(env);
    }
    return out.sources;
  })().finally(() => {
    if (codeDiscoveryInFlight.get(filePath) === run) {
      codeDiscoveryInFlight.delete(filePath);
    }
  });

  codeDiscoveryInFlight.set(filePath, run);
  const sources = await run;
  return { sources, seededCount };
}

function getMemoryMap(cacheFilePath: string): Map<string, CachedEntityRecord> {
  let m = memoryCacheByFile.get(cacheFilePath);
  if (!m) {
    m = new Map();
    memoryCacheByFile.set(cacheFilePath, m);
  }
  return m;
}

async function ensureDiskCacheLoaded(env: EntityLinkEnv): Promise<Map<string, CachedEntityRecord>> {
  const mem = getMemoryMap(env.cacheFilePath);
  if (diskLoadedFiles.has(env.cacheFilePath)) return mem;
  diskLoadedFiles.add(env.cacheFilePath);
  try {
    const raw = await fs.readFile(env.cacheFilePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, CachedEntityRecord>;
    if (parsed && typeof parsed === "object") {
      for (const [k, rec] of Object.entries(parsed)) {
        if (
          rec &&
          typeof rec === "object" &&
          (rec.compactId || k.startsWith("code:") || k.startsWith("gh:")) &&
          !mem.has(k)
        ) {
          mem.set(k, rec);
        }
      }
    }
  } catch {
    // Missing or unreadable cache is normal on first run
  }
  return mem;
}

async function persistDiskCache(env: EntityLinkEnv): Promise<void> {
  const mem = getMemoryMap(env.cacheFilePath);
  if (mem.size > MAX_CACHE_ENTRIES) {
    const entries = Array.from(mem.entries()).sort((a, b) => b[1].checkedAtMs - a[1].checkedAtMs);
    mem.clear();
    for (const [k, v] of entries.slice(0, MAX_CACHE_ENTRIES)) {
      mem.set(k, v);
    }
  }
  try {
    await fs.mkdir(path.dirname(env.cacheFilePath), { recursive: true });
    const obj: Record<string, CachedEntityRecord> = {};
    for (const [k, v] of mem.entries()) {
      obj[k] = v;
    }
    const tmp = `${env.cacheFilePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(obj, null, 2), "utf8");
    await fs.rename(tmp, env.cacheFilePath);
  } catch {
    // Non-fatal persistence error
  }
}

export async function clearEntityLinkCache(env: EntityLinkEnv = defaultEntityLinkEnv()): Promise<number> {
  const mem = getMemoryMap(env.cacheFilePath);
  const prev = mem.size;
  mem.clear();
  diskLoadedFiles.add(env.cacheFilePath);
  localEstateCache.delete(localEstateKey(env));
  localGitRemotesCache.clear();
  try {
    await fs.unlink(env.cacheFilePath);
  } catch {
    // Ignore missing cache file
  }
  return prev;
}

async function resolveNotionToken(env: EntityLinkEnv): Promise<string | null> {
  const direct = (process.env.NOTION_API_KEY || process.env.NOTION_TOKEN || "").trim();
  if (direct) return direct;
  for (const envPath of env.notionEnvPaths) {
    try {
      const content = await fs.readFile(envPath, "utf8");
      let apiKey = "";
      let legacy = "";
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (k === "NOTION_API_KEY" && v) apiKey = v;
        if (k === "NOTION_TOKEN" && v) legacy = v;
      }
      if (apiKey || legacy) return apiKey || legacy;
    } catch {
      // Try next env path
    }
  }
  return null;
}

type LocalEstateHit = {
  title: string | null;
  url: string | null;
  kind: "notion_page" | "notion_database";
  source: "intake_state" | "notion_cache";
};

const LOCAL_ESTATE_TTL_MS = 15_000;
const localEstateCache = new Map<
  string,
  { builtAtMs: number; sig: string; index: Map<string, LocalEstateHit> }
>();
const localEstateInFlight = new Map<string, Promise<Map<string, LocalEstateHit>>>();
let localEstateIndexBuildCount = 0;

export function getLocalEstateIndexBuildCount(): number {
  return localEstateIndexBuildCount;
}

export function resetLocalEstateIndexStats(): void {
  localEstateIndexBuildCount = 0;
  localEstateCache.clear();
  localEstateInFlight.clear();
}

function localEstateKey(env: EntityLinkEnv): string {
  return `${env.intakeStatePath}::${env.notionSkillCacheDir}`;
}

async function computeLocalEstateSig(env: EntityLinkEnv): Promise<string> {
  const stats = await Promise.all(
    [
      env.intakeStatePath,
      env.notionSkillCacheDir,
      path.join(env.notionSkillCacheDir, "task_triage_cache.json"),
    ].map(async (p) => {
      try {
        const st = await fs.stat(p);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "0";
      }
    }),
  );
  return stats.join("|");
}

function addEstateHit(
  index: Map<string, LocalEstateHit>,
  rawId: string | null | undefined,
  hit: LocalEstateHit,
): void {
  const compact = String(rawId ?? "").replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(compact)) return;
  const prev = index.get(compact);
  if (!prev || (!prev.title && hit.title)) {
    index.set(compact, hit);
  }
}

async function getLocalEstateIndex(env: EntityLinkEnv): Promise<Map<string, LocalEstateHit>> {
  const key = localEstateKey(env);
  const nowMs = env.now();
  const cached = localEstateCache.get(key);
  if (cached && nowMs - cached.builtAtMs >= 0 && nowMs - cached.builtAtMs < LOCAL_ESTATE_TTL_MS) {
    return cached.index;
  }

  const inflight = localEstateInFlight.get(key);
  if (inflight) {
    return inflight;
  }

  const buildPromise = (async (): Promise<Map<string, LocalEstateHit>> => {
    const sig = await computeLocalEstateSig(env);
    if (cached && cached.sig === sig && nowMs >= cached.builtAtMs) {
      cached.builtAtMs = nowMs;
      return cached.index;
    }

    localEstateIndexBuildCount += 1;
    const index = new Map<string, LocalEstateHit>();

    // 1. Index ~/.paseo/vec-intake/state.json (supports both canonical `tasks` and legacy `items`)
    try {
      const raw = await fs.readFile(env.intakeStatePath, "utf8");
      const state = JSON.parse(raw) as {
        tasks?: Record<string, any>;
        items?: Record<string, any>;
      };
      for (const bucket of [state?.tasks, state?.items]) {
        if (!bucket || typeof bucket !== "object") continue;
        for (const [entryKey, item] of Object.entries(bucket)) {
          const candId = String(item?.task_id ?? item?.task?.id ?? entryKey ?? "");
          const title = String(item?.task?.title ?? item?.title ?? "").trim() || null;
          const url = String(item?.task?.url ?? item?.url ?? "").trim() || null;
          addEstateHit(index, candId, {
            title,
            url,
            kind: "notion_page",
            source: "intake_state",
          });
        }
      }
    } catch {
      // Ignore missing or unreadable intake state
    }

    // 2. Index notion-mcp-connector/cache/*.json once
    try {
      const files = await fs.readdir(env.notionSkillCacheDir);
      for (const name of files) {
        if (!name.endsWith(".json")) continue;
        const filePath = path.join(env.notionSkillCacheDir, name);
        try {
          const rawFile = await fs.readFile(filePath, "utf8");
          const parsed = JSON.parse(rawFile) as Record<string, any>;
          if (!parsed || typeof parsed !== "object") continue;

          if (name === "task_triage_cache.json") {
            for (const [k, entry] of Object.entries(parsed)) {
              if (!entry || typeof entry !== "object") continue;
              addEstateHit(index, String((entry as any).id ?? (entry as any).page_id ?? k), {
                title: String((entry as any).title ?? "").trim() || null,
                url: typeof (entry as any).url === "string" ? (entry as any).url : null,
                kind: "notion_page",
                source: "notion_cache",
              });
            }
            continue;
          }

          if (name.endsWith(".dbid.json") || name.endsWith(".dsid.json")) {
            const data = parsed.data;
            if (data && typeof data === "object") {
              addEstateHit(index, data.database_id, {
                title: String(data.title ?? name.split(".")[0] ?? "").trim() || null,
                url: null,
                kind: "notion_database",
                source: "notion_cache",
              });
            }
          }

          for (const [k, v] of Object.entries(parsed)) {
            if (v && typeof v === "object") {
              addEstateHit(index, k, {
                title: String((v as any).title ?? (v as any).name ?? "").trim() || null,
                url: typeof (v as any).url === "string" ? (v as any).url : null,
                kind: "notion_page",
                source: "notion_cache",
              });
              const vid = (v as any).id ?? (v as any).page_id ?? (v as any).database_id;
              addEstateHit(index, vid, {
                title: String((v as any).title ?? (v as any).name ?? k).trim() || null,
                url: typeof (v as any).url === "string" ? (v as any).url : null,
                kind:
                  (v as any).database_id && !(v as any).page_id ? "notion_database" : "notion_page",
                source: "notion_cache",
              });
            } else if (typeof v === "string") {
              addEstateHit(index, v, {
                title: k.trim() || null,
                url: null,
                kind: "notion_page",
                source: "notion_cache",
              });
            }
          }
        } catch {
          // Ignore single cache file failure
        }
      }
    } catch {
      // Ignore missing cache dir
    }

    localEstateCache.set(key, { builtAtMs: nowMs, sig, index });
    return index;
  })().finally(() => {
    if (localEstateInFlight.get(key) === buildPromise) {
      localEstateInFlight.delete(key);
    }
  });

  localEstateInFlight.set(key, buildPromise);
  return buildPromise;
}

async function lookupLocalEstateSources(
  compactId: string,
  env: EntityLinkEnv,
): Promise<LocalEstateHit | null> {
  const index = await getLocalEstateIndex(env);
  return index.get(compactId) ?? null;
}

function countGitHubCacheEntries(mem: Map<string, CachedEntityRecord>): number {
  let count = 0;
  for (const key of mem.keys()) {
    if (key.startsWith("gh:")) count += 1;
  }
  return count;
}

function recordToResult(
  token: string,
  rec: CachedEntityRecord,
  overrideSource?: EntityRefResolution["source"],
): EntityRefResolution {
  let webUrl = rec.webUrl;
  if (rec.kind === "github_repo") {
    const parsed = extractGitHubRepoSlug(token);
    const canonicalSlug = rec.canonicalId || (parsed ? `${parsed.owner}/${parsed.repo}` : null);
    if (canonicalSlug && parsed?.issueNumber) {
      webUrl = buildGitHubRepoUrl(`${canonicalSlug}#${parsed.issueNumber}`);
    } else if (canonicalSlug && !webUrl) {
      webUrl = buildGitHubRepoUrl(canonicalSlug);
    }
  }
  return {
    token,
    canonicalId: rec.canonicalId,
    compactId: rec.compactId,
    matchedCode: rec.matchedCode ?? null,
    kind: rec.kind,
    title: rec.title,
    parentLabel: rec.parentLabel,
    icon: rec.icon,
    webUrl,
    notionSoUrl: rec.notionSoUrl,
    desktopUrl: rec.desktopUrl,
    ...(rec.githubPrivate !== undefined ? { githubPrivate: rec.githubPrivate } : {}),
    ...(rec.githubStars !== undefined ? { githubStars: rec.githubStars } : {}),
    ...(rec.githubLanguage !== undefined ? { githubLanguage: rec.githubLanguage } : {}),
    source: overrideSource ?? rec.source,
    checkedAt: new Date(rec.checkedAtMs).toISOString(),
  };
}

interface GitHubResolveContext {
  ghToken: string | null;
  workspaceRoot: string | null;
  localGitRemotes: Map<string, string>;
}

async function resolveGitHubRepoToken(
  rawToken: string,
  parsedSlug: NonNullable<ReturnType<typeof extractGitHubRepoSlug>>,
  refresh: boolean,
  ghCtx: GitHubResolveContext,
  env: EntityLinkEnv,
): Promise<{ result: EntityRefResolution; cacheMutated: boolean }> {
  const nowMs = env.now();
  const cacheKey = githubRepoCacheKey(parsedSlug.owner, parsedSlug.repo);

  // 1. Local workspace path always takes precedence over GitHub repo linkification (never cached cross-workspace).
  if (await existsAsLocalWorkspacePath(parsedSlug.owner, parsedSlug.repo, ghCtx.workspaceRoot)) {
    return {
      result: {
        token: rawToken,
        canonicalId: null,
        compactId: null,
        matchedCode: null,
        kind: "not_found",
        title: null,
        parentLabel: "Local workspace path",
        icon: null,
        webUrl: null,
        notionSoUrl: null,
        desktopUrl: null,
        source: "local_path_excluded",
        checkedAt: new Date(nowMs).toISOString(),
      },
      cacheMutated: false,
    };
  }

  const mem = await ensureDiskCacheLoaded(env);
  if (!refresh) {
    const cached = mem.get(cacheKey);
    if (cached) {
      const ttl =
        cached.kind === "github_repo"
          ? FOUND_TTL_MS
          : cached.githubAuthedCheck
            ? GITHUB_NOT_FOUND_AUTHED_TTL_MS
            : GITHUB_NOT_FOUND_UNAUTHED_TTL_MS;
      // If a previous negative cache entry was recorded without a token and we now have a token,
      // re-verify immediately so private repositories recover without waiting for TTL expiry.
      const upgradedToAuthed =
        cached.kind === "not_found" && !cached.githubAuthedCheck && Boolean(ghCtx.ghToken);
      if (!upgradedToAuthed && nowMs - cached.checkedAtMs < ttl) {
        return {
          result: recordToResult(rawToken, cached, "memory_cache"),
          cacheMutated: false,
        };
      }
    }
  }

  const flightKey = `${env.cacheFilePath}::${cacheKey}`;
  const existingFlight = !refresh ? inFlightByCompactKey.get(flightKey) : undefined;
  if (existingFlight) {
    const res = await existingFlight;
    const adjustedUrl =
      res.kind === "github_repo" && res.canonicalId && parsedSlug.issueNumber
        ? buildGitHubRepoUrl(`${res.canonicalId}#${parsedSlug.issueNumber}`)
        : res.webUrl;
    return {
      result: { ...res, token: rawToken, webUrl: adjustedUrl },
      cacheMutated: false,
    };
  }

  let cacheMutated = false;
  const promise = (async (): Promise<EntityRefResolution> => {
    const lowerPair = `${parsedSlug.owner.toLowerCase()}/${parsedSlug.repo.toLowerCase()}`;

    // 2. Local git remotes index across active Paseo workspaces (0 network, works offline & for private repos)
    if (!refresh) {
      const localRemoteFullName = ghCtx.localGitRemotes.get(lowerPair);
      if (localRemoteFullName) {
        const rec: CachedEntityRecord = {
          compactId: null,
          canonicalId: localRemoteFullName,
          matchedCode: null,
          kind: "github_repo",
          title: localRemoteFullName,
          parentLabel: formatGitHubParentLabel({ fromLocalRemote: true }),
          icon: null,
          webUrl: buildGitHubRepoUrl(localRemoteFullName),
          notionSoUrl: null,
          desktopUrl: null,
          githubPrivate: null,
          githubStars: null,
          githubLanguage: null,
          githubAuthedCheck: true,
          source: "local_git_remote",
          checkedAtMs: nowMs,
        };
        mem.set(cacheKey, rec);
        cacheMutated = true;
        return recordToResult(rawToken, rec);
      }
    }

    // 3. Authoritative GitHub REST API check (`GET /repos/<owner>/<repo>`)
    const fetchFn = env.fetchGitHubRepo ?? defaultFetchGitHubRepo;
    const hit = await fetchFn(parsedSlug.owner, parsedSlug.repo, ghCtx.ghToken);
    if (hit?.transientError) {
      return {
        token: rawToken,
        canonicalId: null,
        compactId: null,
        matchedCode: null,
        kind: "not_found",
        title: null,
        parentLabel: null,
        icon: null,
        webUrl: null,
        notionSoUrl: null,
        desktopUrl: null,
        source: "not_found",
        checkedAt: new Date(nowMs).toISOString(),
      };
    }

    if (hit && hit.fullName) {
      const rec: CachedEntityRecord = {
        compactId: null,
        canonicalId: hit.fullName,
        matchedCode: null,
        kind: "github_repo",
        title: hit.description ?? hit.fullName,
        parentLabel: formatGitHubParentLabel({
          isPrivate: hit.isPrivate,
          stars: hit.stars,
          language: hit.language,
        }),
        icon: null,
        webUrl: hit.htmlUrl || buildGitHubRepoUrl(hit.fullName),
        notionSoUrl: null,
        desktopUrl: null,
        githubPrivate: hit.isPrivate,
        githubStars: hit.stars,
        githubLanguage: hit.language,
        githubAuthedCheck: Boolean(ghCtx.ghToken),
        source: "github_api",
        checkedAtMs: nowMs,
      };
      mem.set(cacheKey, rec);
      cacheMutated = true;
      return recordToResult(rawToken, rec);
    }

    // Also allow refresh fallback to local git remote if API returned 404 (e.g. unauthed private repo)
    if (refresh) {
      const localRemoteFullName = ghCtx.localGitRemotes.get(lowerPair);
      if (localRemoteFullName) {
        const rec: CachedEntityRecord = {
          compactId: null,
          canonicalId: localRemoteFullName,
          matchedCode: null,
          kind: "github_repo",
          title: localRemoteFullName,
          parentLabel: formatGitHubParentLabel({ fromLocalRemote: true }),
          icon: null,
          webUrl: buildGitHubRepoUrl(localRemoteFullName),
          notionSoUrl: null,
          desktopUrl: null,
          githubPrivate: null,
          githubStars: null,
          githubLanguage: null,
          githubAuthedCheck: true,
          source: "local_git_remote",
          checkedAtMs: nowMs,
        };
        mem.set(cacheKey, rec);
        cacheMutated = true;
        return recordToResult(rawToken, rec);
      }
    }

    const missRec: CachedEntityRecord = {
      compactId: null,
      canonicalId: null,
      matchedCode: null,
      kind: "not_found",
      title: null,
      parentLabel: null,
      icon: null,
      webUrl: null,
      notionSoUrl: null,
      desktopUrl: null,
      githubAuthedCheck: Boolean(ghCtx.ghToken),
      source: "not_found",
      checkedAtMs: nowMs,
    };
    mem.set(cacheKey, missRec);
    cacheMutated = true;
    return recordToResult(rawToken, missRec);
  })();

  inFlightByCompactKey.set(flightKey, promise);
  try {
    const result = await promise;
    return { result, cacheMutated };
  } finally {
    inFlightByCompactKey.delete(flightKey);
  }
}

async function resolveShortCodeToken(
  rawToken: string,
  shortCode: string,
  refresh: boolean,
  token: string | null,
  env: EntityLinkEnv,
): Promise<{ result: EntityRefResolution; cacheMutated: boolean }> {
  const nowMs = env.now();
  const cacheKey = `code:${shortCode}`;
  const mem = await ensureDiskCacheLoaded(env);

  if (!refresh) {
    const cached = mem.get(cacheKey);
    if (cached) {
      const ttl = cached.kind === "not_found" ? NOT_FOUND_TTL_MS : FOUND_TTL_MS;
      if (nowMs - cached.checkedAtMs < ttl) {
        return {
          result: recordToResult(rawToken, cached, "memory_cache"),
          cacheMutated: false,
        };
      }
    }
  }

  const flightKey = `${env.cacheFilePath}::${cacheKey}`;
  const existingFlight = !refresh ? inFlightByCompactKey.get(flightKey) : undefined;
  if (existingFlight) {
    const res = await existingFlight;
    return { result: { ...res, token: rawToken }, cacheMutated: false };
  }

  let cacheMutated = false;
  const promise = (async (): Promise<EntityRefResolution> => {
    let sources = await ensureCodeSourcesLoaded(env);
    if (sources.length === 0 && token) {
      const discovered = await discoverAndWarmCodeSources(token, env, false);
      sources = discovered.sources;
      const warmed = mem.get(cacheKey);
      if (warmed && warmed.kind !== "not_found") {
        return recordToResult(rawToken, warmed);
      }
    }

    let skipNegativeCache = !token;
    if (token && sources.length > 0) {
      const prefix = shortCode.split("-")[0]?.toUpperCase() ?? "";
      const prefixMatched = sources.filter(
        (s) =>
          (s.uniqueIdPrefix && s.uniqueIdPrefix.toUpperCase() === prefix) ||
          (s.prefixes ?? []).some((p) => p.toUpperCase() === prefix),
      );
      const candidatesToQuery =
        prefixMatched.length > 0
          ? prefixMatched
          : sources.filter((s) => s.codePropertyType !== "unique_id").slice(0, 3);

      const queryFn = env.queryNotionDataSourceByCode ?? defaultQueryNotionDataSourceByCode;
      for (const src of candidatesToQuery) {
        const hit = await queryFn(src, shortCode, token);
        if (hit?.transientError) {
          skipNegativeCache = true;
          continue;
        }
        if (hit && hit.compactId) {
          const urls = buildNotionUrls(hit.compactId, hit.url);
          const rec: CachedEntityRecord = {
            compactId: hit.compactId,
            canonicalId: hit.canonicalId,
            matchedCode: hit.matchedCode,
            kind: hit.kind,
            title: hit.title,
            parentLabel: hit.parentLabel ?? src.name,
            icon: hit.icon,
            webUrl: urls.appWebUrl,
            notionSoUrl: urls.notionSoUrl,
            desktopUrl: urls.desktopUrl,
            source: "notion_code_query",
            checkedAtMs: nowMs,
          };
          mem.set(cacheKey, rec);
          mem.set(hit.compactId, rec);
          cacheMutated = true;
          // Persist newly seen prefix onto source so future lookups target it first
          if (prefix && !(src.prefixes ?? []).includes(prefix) && src.codePropertyType !== "unique_id") {
            src.prefixes = Array.from(new Set([...(src.prefixes ?? []), prefix])).sort();
            await persistCodeSources(env, sources);
          }
          return recordToResult(rawToken, rec);
        }
      }
    }

    const missRec: CachedEntityRecord = {
      compactId: null,
      canonicalId: null,
      matchedCode: shortCode,
      kind: "not_found",
      title: null,
      parentLabel: null,
      icon: null,
      webUrl: null,
      notionSoUrl: null,
      desktopUrl: null,
      source: "not_found",
      checkedAtMs: nowMs,
    };
    if (!skipNegativeCache && sources.length > 0) {
      mem.set(cacheKey, missRec);
      cacheMutated = true;
    }
    return recordToResult(rawToken, missRec);
  })();

  inFlightByCompactKey.set(flightKey, promise);
  try {
    const result = await promise;
    return { result, cacheMutated };
  } finally {
    inFlightByCompactKey.delete(flightKey);
  }
}

async function resolveSingleToken(
  rawToken: string,
  refresh: boolean,
  token: string | null,
  env: EntityLinkEnv,
  knownPrefixes?: Iterable<string>,
  ghCtx?: GitHubResolveContext,
): Promise<{ result: EntityRefResolution; cacheMutated: boolean }> {
  const compactId = extractNotionCompactId(rawToken);
  const nowMs = env.now();

  if (!compactId) {
    const shortCode = extractNotionShortCode(rawToken, knownPrefixes);
    if (shortCode) {
      return resolveShortCodeToken(rawToken, shortCode, refresh, token, env);
    }
    const ghSlug = extractGitHubRepoSlug(rawToken);
    if (ghSlug && ghCtx) {
      return resolveGitHubRepoToken(rawToken, ghSlug, refresh, ghCtx, env);
    }
    return {
      result: {
        token: rawToken,
        canonicalId: null,
        compactId: null,
        matchedCode: null,
        kind: "not_found",
        title: null,
        parentLabel: null,
        icon: null,
        webUrl: null,
        notionSoUrl: null,
        desktopUrl: null,
        source: "not_found",
        checkedAt: new Date(nowMs).toISOString(),
      },
      cacheMutated: false,
    };
  }

  const mem = await ensureDiskCacheLoaded(env);
  if (!refresh) {
    const cached = mem.get(compactId);
    if (cached) {
      const ttl = cached.kind === "not_found" ? NOT_FOUND_TTL_MS : FOUND_TTL_MS;
      if (nowMs - cached.checkedAtMs < ttl) {
        return {
          result: recordToResult(rawToken, cached, "memory_cache"),
          cacheMutated: false,
        };
      }
    }
  }

  const flightKey = `${env.cacheFilePath}::${compactId}`;
  const existingFlight = !refresh ? inFlightByCompactKey.get(flightKey) : undefined;
  if (existingFlight) {
    const res = await existingFlight;
    return { result: { ...res, token: rawToken }, cacheMutated: false };
  }

  let cacheMutated = false;
  const promise = (async (): Promise<EntityRefResolution> => {
    const dashed = formatDashedUuid(compactId);
    const urls = buildNotionUrls(compactId);

    // 1. Local estate caches (0 network)
    if (!refresh) {
      const localHit = await lookupLocalEstateSources(compactId, env);
      if (localHit) {
        const localUrls = buildNotionUrls(compactId, localHit.url);
        const rec: CachedEntityRecord = {
          compactId,
          canonicalId: dashed,
          kind: localHit.kind,
          title: localHit.title,
          parentLabel: null,
          icon: null,
          webUrl: localUrls.appWebUrl,
          notionSoUrl: localUrls.notionSoUrl,
          desktopUrl: localUrls.desktopUrl,
          source: localHit.source,
          checkedAtMs: nowMs,
        };
        mem.set(compactId, rec);
        cacheMutated = true;
        return recordToResult(rawToken, rec);
      }
    }

    // 2. Live Notion API
    let skipNegativeCache = !token;
    if (token) {
      const remote = await env.fetchNotionObject(dashed, token);
      if (remote?.transientError) {
        skipNegativeCache = true;
      } else if (remote) {
        const remoteUrls = buildNotionUrls(compactId, remote.url);
        const rec: CachedEntityRecord = {
          compactId,
          canonicalId: dashed,
          kind: remote.kind,
          title: remote.title,
          parentLabel: remote.parentLabel,
          icon: remote.icon,
          webUrl: remoteUrls.appWebUrl,
          notionSoUrl: remoteUrls.notionSoUrl,
          desktopUrl: remoteUrls.desktopUrl,
          source: "notion_api",
          checkedAtMs: nowMs,
        };
        mem.set(compactId, rec);
        cacheMutated = true;
        return recordToResult(rawToken, rec);
      }
    }

    // 3. Explicit Notion URL/scheme fallback even without API hit (unshared or offline)
    if (isNotionUrlLike(rawToken)) {
      const explicitWeb = /^https?:\/\//i.test(rawToken)
        ? rawToken
        : /^notion:\/\//i.test(rawToken)
          ? urls.appWebUrl
          : `https://${rawToken}`;
      const rec: CachedEntityRecord = {
        compactId,
        canonicalId: dashed,
        kind: "notion_unverified",
        title: null,
        parentLabel: null,
        icon: null,
        webUrl: explicitWeb,
        notionSoUrl: urls.notionSoUrl,
        desktopUrl: urls.desktopUrl,
        source: "explicit_url",
        checkedAtMs: nowMs,
      };
      // Don't permanently overwrite a valid cached record with unverified
      if (!mem.has(compactId)) {
        mem.set(compactId, rec);
        cacheMutated = true;
      }
      return recordToResult(rawToken, rec);
    }

    // 4. Negative cache (short TTL; never poison cache on missing token or transient 429/5xx)
    const missRec: CachedEntityRecord = {
      compactId,
      canonicalId: dashed,
      kind: "not_found",
      title: null,
      parentLabel: null,
      icon: null,
      webUrl: urls.appWebUrl,
      notionSoUrl: urls.notionSoUrl,
      desktopUrl: urls.desktopUrl,
      source: "not_found",
      checkedAtMs: nowMs,
    };
    if (!skipNegativeCache) {
      mem.set(compactId, missRec);
      cacheMutated = true;
    }
    return recordToResult(rawToken, missRec);
  })();

  inFlightByCompactKey.set(flightKey, promise);
  try {
    const result = await promise;
    return { result, cacheMutated };
  } finally {
    inFlightByCompactKey.delete(flightKey);
  }
}

async function resolveWorkspaceRootSafe(
  input: { workspaceId?: string; workspaceRoot?: string },
  context?: PluginHandlerContext,
): Promise<string | null> {
  if (input.workspaceRoot && input.workspaceRoot.trim()) {
    return path.normalize(input.workspaceRoot.trim());
  }
  if (input.workspaceId && context) {
    try {
      const resolved = await resolveWorkspaceDirectory(context, input.workspaceId, input.workspaceRoot);
      if (resolved) return path.normalize(resolved);
    } catch {
      // Ignore workspace lookup failures
    }
  }
  return null;
}

async function resolveWorkspaceDirsForGitRemotes(
  workspaceRoot: string | null,
  env: EntityLinkEnv,
  context?: PluginHandlerContext,
): Promise<string[]> {
  if (env.listWorkspaceDirs) {
    try {
      const customDirs = await env.listWorkspaceDirs();
      return Array.from(new Set([...(workspaceRoot ? [workspaceRoot] : []), ...customDirs].filter(Boolean)));
    } catch {
      return workspaceRoot ? [workspaceRoot] : [];
    }
  }
  const dirs: string[] = [];
  if (workspaceRoot) dirs.push(workspaceRoot);
  if (context) {
    try {
      const listed = await listAllWorkspaceDirectories(context, workspaceRoot ?? undefined);
      dirs.push(...listed);
    } catch {
      // Ignore workspace listing failures
    }
  }
  return Array.from(new Set(dirs.filter(Boolean)));
}

export async function handleResolveEntityRefs(
  input: RpcInput<typeof resolveEntityRefsRpc>,
  env: EntityLinkEnv = defaultEntityLinkEnv(),
  context?: PluginHandlerContext,
): Promise<RpcOutput<typeof resolveEntityRefsRpc>> {
  const startMs = env.now();
  const refresh = input.refresh === true;
  const uniqueTokens = Array.from(new Set(input.tokens.map((t) => t.trim()).filter(Boolean))).slice(
    0,
    40,
  );

  // Classify tokens up front so GitHub-only batches never stall behind Notion code-source IO,
  // and Notion-only batches never spawn `gh auth token` or scan git remotes.
  const hasGitHubCandidates = uniqueTokens.some(
    (tok) => !extractNotionCompactId(tok) && Boolean(extractGitHubRepoSlug(tok)),
  );
  const hasNonGitHubCandidates = uniqueTokens.some(
    (tok) => Boolean(extractNotionCompactId(tok)) || !extractGitHubRepoSlug(tok),
  );

  const [token, loadedSources, ghToken, workspaceRoot] = await Promise.all([
    resolveNotionToken(env),
    hasNonGitHubCandidates ? ensureCodeSourcesLoaded(env) : Promise.resolve<NotionCodeSource[]>([]),
    hasGitHubCandidates
      ? (env.resolveGitHubToken ? env.resolveGitHubToken() : defaultResolveGitHubToken(startMs))
      : Promise.resolve<string | null>(null),
    hasGitHubCandidates ? resolveWorkspaceRootSafe(input, context) : Promise.resolve<string | null>(null),
  ]);
  const knownPrefixes = collectKnownPrefixesFromSources(loadedSources);

  let ghCtx: GitHubResolveContext | undefined;
  if (hasGitHubCandidates) {
    const dirs = await resolveWorkspaceDirsForGitRemotes(workspaceRoot, env, context);
    const localGitRemotes = await getLocalGitRemotesIndex(dirs, startMs);
    ghCtx = { ghToken, workspaceRoot, localGitRemotes };
  }

  const results: EntityRefResolution[] = new Array(uniqueTokens.length);
  let anyMutated = false;
  let cursor = 0;

  const worker = async () => {
    while (cursor < uniqueTokens.length) {
      const idx = cursor++;
      const rawToken = uniqueTokens[idx]!;
      const { result, cacheMutated } = await resolveSingleToken(
        rawToken,
        refresh,
        token,
        env,
        knownPrefixes,
        ghCtx,
      );
      results[idx] = result;
      if (cacheMutated) anyMutated = true;
    }
  };

  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, uniqueTokens.length) }, worker));
  if (anyMutated) {
    await persistDiskCache(env);
  }

  const mem = await ensureDiskCacheLoaded(env);
  const finalSources = hasNonGitHubCandidates ? await ensureCodeSourcesLoaded(env) : loadedSources;
  return {
    ok: true,
    results,
    cacheCount: mem.size,
    notionTokenConfigured: Boolean(token),
    notionAppInstalled: env.isNotionAppInstalled(),
    ...(hasGitHubCandidates ? { githubTokenConfigured: Boolean(ghToken) } : {}),
    githubCacheCount: countGitHubCacheEntries(mem),
    ...(hasNonGitHubCandidates
      ? {
          knownCodePrefixes: collectKnownPrefixesFromSources(finalSources),
          codeSourceCount: finalSources.length,
        }
      : {}),
    durationMs: Math.max(0, env.now() - startMs),
  };
}

export async function handleOpenEntityLink(
  input: RpcInput<typeof openEntityLinkRpc>,
  env: EntityLinkEnv = defaultEntityLinkEnv(),
): Promise<RpcOutput<typeof openEntityLinkRpc>> {
  const raw = input.url.trim();
  const notionAppInstalled = env.isNotionAppInstalled();
  const compactId = input.entityId ? extractNotionCompactId(input.entityId) : extractNotionCompactId(raw);
  const isNotion = Boolean(compactId || isNotionUrlLike(raw));
  const openUrl = isNotion
    ? selectNotionTargetUrl({
        rawUrl: raw,
        compactId,
        canonicalUrl: /^https?:\/\//i.test(raw) ? raw : null,
        preferredTarget: input.target ?? "auto",
        notionAppInstalled,
      })
    : raw;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(openUrl);
  } catch {
    return {
      ok: false,
      openUrl,
      openedVia: "error",
      notionAppInstalled,
      message: `Invalid entity URL: ${openUrl}`,
    };
  }

  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsedUrl.protocol.toLowerCase())) {
    return {
      ok: false,
      openUrl,
      openedVia: "error",
      notionAppInstalled,
      message: `Blocked unsupported protocol: ${parsedUrl.protocol}`,
    };
  }

  const dryRun = input.dryRun === true || process.env.PASEO_FINDER_DRY_RUN === "1";
  if (dryRun) {
    return {
      ok: true,
      openUrl,
      openedVia: "dry-run",
      notionAppInstalled,
      message: `Dry run validated ${openUrl}`,
    };
  }

  // `conversation://` is an internal Antigravity/Paseo scheme never registered with macOS LaunchServices.
  if (parsedUrl.protocol.toLowerCase() === "conversation:") {
    return {
      ok: false,
      openUrl,
      openedVia: "error",
      notionAppInstalled,
      message: "conversation:// links are resolved inside Paseo sessions and have no external OS handler",
    };
  }

  try {
    await env.openUrlCommand(openUrl);
    return {
      ok: true,
      openUrl,
      openedVia: "server-open",
      notionAppInstalled,
      message: `Opened ${openUrl}`,
    };
  } catch (err) {
    const primaryErrorMsg = err instanceof Error ? err.message : String(err);

    // Self-healing macOS Notion desktop launch + automatic HTTPS web fallback
    if (isNotion && parsedUrl.protocol.toLowerCase() === "notion:") {
      const appPath = env.notionAppPath?.() ?? (notionAppInstalled ? "/Applications/Notion.app" : null);

      // 1. Bypass broken LaunchServices scheme table by addressing Notion.app directly (`open -a /Applications/Notion.app`)
      if (appPath && env.openUrlWithAppCommand) {
        try {
          await env.openUrlWithAppCommand(appPath, openUrl);
          // Background throttled lsregister heal so future bare `notion://` opens also recover
          if (env.repairLaunchServicesApp) {
            void env.repairLaunchServicesApp(appPath).catch(() => {});
          }
          return {
            ok: true,
            openUrl,
            openedVia: "server-open-app-direct",
            notionAppInstalled: true,
            message: `Opened ${openUrl} directly via ${path.basename(appPath)}`,
          };
        } catch {
          // Proceed to lsregister repair + retry
        }
      }

      // 2. Force-re-register Notion.app in LaunchServices (`lsregister -f`) and retry desktop open
      if (appPath && env.repairLaunchServicesApp) {
        let repaired = false;
        try {
          repaired = await env.repairLaunchServicesApp(appPath);
        } catch {
          repaired = false;
        }
        if (repaired) {
          try {
            await env.openUrlCommand(openUrl);
            return {
              ok: true,
              openUrl,
              openedVia: "server-open-after-lsregister",
              notionAppInstalled: true,
              message: `Repaired Notion URL handler and opened ${openUrl}`,
            };
          } catch {
            if (env.openUrlWithAppCommand) {
              try {
                await env.openUrlWithAppCommand(appPath, openUrl);
                return {
                  ok: true,
                  openUrl,
                  openedVia: "server-open-after-lsregister",
                  notionAppInstalled: true,
                  message: `Repaired Notion URL handler and opened ${openUrl}`,
                };
              } catch {
                // Fall through to HTTPS web fallback
              }
            }
          }
        }
      }

      // 3. Automatic HTTPS web fallback so users never hit a dead-end LaunchServices crash toast
      const webFallbackUrl = resolveNotionWebFallbackUrl({
        rawUrl: raw,
        compactId,
        canonicalUrl: /^https?:\/\//i.test(raw) ? raw : null,
      });
      const conciseReason = summarizeEntityOpenError(primaryErrorMsg);
      if (webFallbackUrl && webFallbackUrl !== openUrl) {
        try {
          await env.openUrlCommand(webFallbackUrl);
          return {
            ok: true,
            openUrl: webFallbackUrl,
            openedVia: "server-web-fallback",
            notionAppInstalled,
            fallbackFrom: openUrl,
            fallbackReason: conciseReason,
            message: `Notion desktop scheme failed (${conciseReason}); opened ${webFallbackUrl}`,
          };
        } catch {
          return {
            ok: false,
            openUrl: webFallbackUrl,
            openedVia: "client-fallback",
            notionAppInstalled,
            fallbackFrom: openUrl,
            fallbackReason: conciseReason,
            message: `Notion desktop scheme failed (${conciseReason}); falling back to browser`,
          };
        }
      }
    }

    return {
      ok: false,
      openUrl,
      openedVia: "client-fallback",
      notionAppInstalled,
      message: summarizeEntityOpenError(primaryErrorMsg),
    };
  }
}

export async function handleManageEntityLinks(
  input: RpcInput<typeof manageEntityLinksRpc>,
  env: EntityLinkEnv = defaultEntityLinkEnv(),
  context?: PluginHandlerContext,
): Promise<RpcOutput<typeof manageEntityLinksRpc>> {
  const [token, ghToken] = await Promise.all([
    resolveNotionToken(env),
    env.resolveGitHubToken ? env.resolveGitHubToken() : defaultResolveGitHubToken(env.now()),
  ]);
  const notionAppInstalled = env.isNotionAppInstalled();
  const githubTokenConfigured = Boolean(ghToken);
  const codeSourcesFilePath = resolveCodeSourcesPath(env);

  if (input.action === "clear_cache") {
    const removed = await clearEntityLinkCache(env);
    const sources = await ensureCodeSourcesLoaded(env);
    return {
      ok: true,
      action: "clear_cache",
      cacheCount: 0,
      notionTokenConfigured: Boolean(token),
      notionAppInstalled,
      githubTokenConfigured,
      githubCacheCount: 0,
      cacheFilePath: env.cacheFilePath,
      codeSourcesFilePath,
      codeSources: sources,
      knownCodePrefixes: collectKnownPrefixesFromSources(sources),
      results: [],
      message: `Cleared ${removed} cached entity record(s).`,
    };
  }

  if (input.action === "discover_code_sources") {
    if (!token) {
      const sources = await ensureCodeSourcesLoaded(env);
      const mem = await ensureDiskCacheLoaded(env);
      return {
        ok: false,
        action: "discover_code_sources",
        cacheCount: mem.size,
        notionTokenConfigured: false,
        notionAppInstalled,
        githubTokenConfigured,
        githubCacheCount: countGitHubCacheEntries(mem),
        cacheFilePath: env.cacheFilePath,
        codeSourcesFilePath,
        codeSources: sources,
        knownCodePrefixes: collectKnownPrefixesFromSources(sources),
        results: [],
        message: "Notion API token is not configured; cannot discover code data sources.",
      };
    }
    const { sources, seededCount } = await discoverAndWarmCodeSources(token, env, true);
    const mem = await ensureDiskCacheLoaded(env);
    return {
      ok: true,
      action: "discover_code_sources",
      cacheCount: mem.size,
      notionTokenConfigured: true,
      notionAppInstalled,
      githubTokenConfigured,
      githubCacheCount: countGitHubCacheEntries(mem),
      cacheFilePath: env.cacheFilePath,
      codeSourcesFilePath,
      codeSources: sources,
      knownCodePrefixes: collectKnownPrefixesFromSources(sources),
      results: [],
      message: `Discovered ${sources.length} Notion code data source(s) and warmed ${seededCount} code mapping(s).`,
    };
  }

  if (input.action === "probe") {
    const sample = (input.sampleText ?? "").trim();
    const sources = await ensureCodeSourcesLoaded(env);
    const knownPrefixes = collectKnownPrefixesFromSources(sources);
    const candidates = findEntityCandidatesInText(sample, {
      enableNotionLinks: true,
      enableNotionShortCodes: true,
      enableCadenceLinks: false,
      enableGitHubRepoLinks: true,
      enablePlainTextCjkFiles: false,
      enablePlainTextUriSchemes: false,
      knownCodePrefixes: knownPrefixes,
    });
    const tokens = candidates.map((c) => c.token);
    if (tokens.length === 0) {
      const directId =
        extractNotionCompactId(sample) ??
        extractNotionShortCode(sample, knownPrefixes) ??
        extractGitHubRepoSlug(sample)?.slug ??
        null;
      if (directId) tokens.push(sample);
    }
    const resolved =
      tokens.length > 0
        ? await handleResolveEntityRefs(
            {
              tokens,
              refresh: true,
              source: "probe",
              workspaceId: input.workspaceId,
              workspaceRoot: input.workspaceRoot,
            },
            env,
            context,
          )
        : null;
    const mem = await ensureDiskCacheLoaded(env);
    const finalSources = await ensureCodeSourcesLoaded(env);
    return {
      ok: true,
      action: "probe",
      cacheCount: mem.size,
      notionTokenConfigured: Boolean(token),
      notionAppInstalled,
      githubTokenConfigured,
      githubCacheCount: countGitHubCacheEntries(mem),
      cacheFilePath: env.cacheFilePath,
      codeSourcesFilePath,
      codeSources: finalSources,
      knownCodePrefixes: collectKnownPrefixesFromSources(finalSources),
      results: resolved?.results ?? [],
      message:
        resolved && resolved.results.length > 0
          ? `Probed ${resolved.results.length} entity candidate(s).`
          : "No Notion IDs, codes, URLs, or GitHub slugs found in sample.",
    };
  }

  const mem = await ensureDiskCacheLoaded(env);
  const sources = await ensureCodeSourcesLoaded(env);
  const ghCount = countGitHubCacheEntries(mem);
  return {
    ok: true,
    action: "status",
    cacheCount: mem.size,
    notionTokenConfigured: Boolean(token),
    notionAppInstalled,
    githubTokenConfigured,
    githubCacheCount: ghCount,
    cacheFilePath: env.cacheFilePath,
    codeSourcesFilePath,
    codeSources: sources,
    knownCodePrefixes: collectKnownPrefixesFromSources(sources),
    results: [],
    message: `Entity link resolver ready (cache=${mem.size}, githubCache=${ghCount}, codeSources=${sources.length}, notionToken=${Boolean(token)}, githubToken=${githubTokenConfigured}, notionApp=${notionAppInstalled}).`,
  };
}
