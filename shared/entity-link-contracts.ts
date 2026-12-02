import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const NotionOpenTargetSchema = z.enum([
  "auto",
  "notion-app",
  "notion-web-app",
  "notion-web-so",
]);

export type NotionOpenTarget = z.infer<typeof NotionOpenTargetSchema>;

export const EntityLinkPreferencesSchema = z.object({
  enabled: z.boolean().default(true),
  enableNotionLinks: z.boolean().default(true),
  enableNotionShortCodes: z.boolean().default(true),
  enableCadenceLinks: z.boolean().default(true),
  enableGitHubRepoLinks: z.boolean().default(true),
  enablePlainTextCjkFiles: z.boolean().default(true),
  enablePlainTextUriSchemes: z.boolean().default(true),
  interceptAnchorNotionLinks: z.boolean().default(true),
  notionOpenTarget: NotionOpenTargetSchema.default("auto"),
  customCodePrefixes: z.array(z.string()).default([]),
});

export type EntityLinkPreferences = z.infer<typeof EntityLinkPreferencesSchema>;

export const DEFAULT_ENTITY_LINK_PREFERENCES: EntityLinkPreferences = {
  enabled: true,
  enableNotionLinks: true,
  enableNotionShortCodes: true,
  enableCadenceLinks: true,
  enableGitHubRepoLinks: true,
  enablePlainTextCjkFiles: true,
  enablePlainTextUriSchemes: true,
  interceptAnchorNotionLinks: true,
  notionOpenTarget: "auto",
  customCodePrefixes: [],
};

export const DEFAULT_ENTITY_LINK_SAMPLE =
  "• Alice Lin：11111111-2222-4333-8444-555555555555；已落库 PAIN-007 与 PAIN-008；并更新 team_notes.md，补充核实记录。";
export const DEFAULT_ENTITY_LINK_SAMPLE_EN =
  "• Profile card: 11111111-2222-4333-8444-555555555555; tracked PAIN-007 & PAIN-008; updated team_notes.md (notes).";

export const EntityKindSchema = z.enum([
  "notion_page",
  "notion_database",
  "notion_unverified",
  "github_repo",
  "not_found",
]);

export type EntityKind = z.infer<typeof EntityKindSchema>;

export const EntityResolutionSourceSchema = z.enum([
  "memory_cache",
  "disk_cache",
  "intake_state",
  "notion_cache",
  "notion_api",
  "notion_code_query",
  "explicit_url",
  "local_git_remote",
  "github_api",
  "local_path_excluded",
  "not_found",
]);

export type EntityResolutionSource = z.infer<typeof EntityResolutionSourceSchema>;

export const NotionCodeSourceSchema = z.object({
  dataSourceId: z.string(),
  name: z.string(),
  codeProperty: z.string(),
  codePropertyType: z.enum(["rich_text", "title", "unique_id"]),
  uniqueIdPrefix: z.string().nullable(),
  prefixes: z.array(z.string()),
  rowCount: z.number().int().nonnegative().optional(),
});

export type NotionCodeSource = z.infer<typeof NotionCodeSourceSchema>;

export const EntityRefResolutionSchema = z.object({
  token: z.string(),
  canonicalId: z.string().nullable(),
  compactId: z.string().nullable(),
  matchedCode: z.string().nullable().optional(),
  kind: EntityKindSchema,
  title: z.string().nullable(),
  parentLabel: z.string().nullable(),
  icon: z.string().nullable(),
  webUrl: z.string().nullable(),
  notionSoUrl: z.string().nullable(),
  desktopUrl: z.string().nullable(),
  githubPrivate: z.boolean().nullable().optional(),
  githubStars: z.number().int().nonnegative().nullable().optional(),
  githubLanguage: z.string().nullable().optional(),
  source: EntityResolutionSourceSchema,
  checkedAt: z.string(),
});

export type EntityRefResolution = z.infer<typeof EntityRefResolutionSchema>;

export const ResolveEntityRefsInputSchema = z.object({
  tokens: z.array(z.string()).min(1).max(40),
  refresh: z.boolean().optional(),
  source: z.string().optional(),
  workspaceId: z.string().optional(),
  workspaceRoot: z.string().optional(),
});

export type ResolveEntityRefsInput = z.infer<typeof ResolveEntityRefsInputSchema>;

export const ResolveEntityRefsOutputSchema = z.object({
  ok: z.boolean(),
  results: z.array(EntityRefResolutionSchema),
  cacheCount: z.number().int().nonnegative(),
  notionTokenConfigured: z.boolean(),
  notionAppInstalled: z.boolean(),
  githubTokenConfigured: z.boolean().optional(),
  githubCacheCount: z.number().int().nonnegative().optional(),
  knownCodePrefixes: z.array(z.string()).optional(),
  codeSourceCount: z.number().int().nonnegative().optional(),
  durationMs: z.number().nonnegative(),
});

export type ResolveEntityRefsOutput = z.infer<typeof ResolveEntityRefsOutputSchema>;

export const resolveEntityRefsRpc = defineRpc({
  name: "finder.resolve_entity_refs",
  input: ResolveEntityRefsInputSchema,
  output: ResolveEntityRefsOutputSchema,
});

export const OpenEntityLinkInputSchema = z.object({
  url: z.string(),
  target: NotionOpenTargetSchema.optional(),
  entityId: z.string().optional(),
  dryRun: z.boolean().optional(),
});

export type OpenEntityLinkInput = z.infer<typeof OpenEntityLinkInputSchema>;

export const OpenEntityLinkOutputSchema = z.object({
  ok: z.boolean(),
  openUrl: z.string(),
  openedVia: z.enum([
    "server-open",
    "server-open-app-direct",
    "server-open-after-lsregister",
    "server-web-fallback",
    "client-fallback",
    "dry-run",
    "error",
  ]),
  notionAppInstalled: z.boolean(),
  fallbackFrom: z.string().optional(),
  fallbackReason: z.string().optional(),
  message: z.string(),
});

export type OpenEntityLinkOutput = z.infer<typeof OpenEntityLinkOutputSchema>;

export const openEntityLinkRpc = defineRpc({
  name: "finder.open_entity_link",
  input: OpenEntityLinkInputSchema,
  output: OpenEntityLinkOutputSchema,
});

export const ManageEntityLinksInputSchema = z.object({
  action: z.enum(["status", "clear_cache", "probe", "discover_code_sources"]),
  sampleText: z.string().optional(),
  workspaceId: z.string().optional(),
  workspaceRoot: z.string().optional(),
});

export type ManageEntityLinksInput = z.infer<typeof ManageEntityLinksInputSchema>;

export const ManageEntityLinksOutputSchema = z.object({
  ok: z.boolean(),
  action: z.enum(["status", "clear_cache", "probe", "discover_code_sources"]),
  cacheCount: z.number().int().nonnegative(),
  notionTokenConfigured: z.boolean(),
  notionAppInstalled: z.boolean(),
  githubTokenConfigured: z.boolean().optional(),
  githubCacheCount: z.number().int().nonnegative().optional(),
  cacheFilePath: z.string(),
  codeSourcesFilePath: z.string().optional(),
  codeSources: z.array(NotionCodeSourceSchema).optional(),
  knownCodePrefixes: z.array(z.string()).optional(),
  results: z.array(EntityRefResolutionSchema),
  message: z.string(),
});

export type ManageEntityLinksOutput = z.infer<typeof ManageEntityLinksOutputSchema>;

export const manageEntityLinksRpc = defineRpc({
  name: "finder.manage_entity_links",
  input: ManageEntityLinksInputSchema,
  output: ManageEntityLinksOutputSchema,
});

// ---------------------------------------------------------------------------
// Pure ID normalization & candidate extraction

const DASHED_UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPACT_32HEX_EXACT_RE = /^[0-9a-f]{32}$/i;
const NOTION_DOMAIN_HOST_RE = /^(?:(?:www\.)?notion\.so|app\.notion\.com|[a-z0-9-]+\.notion\.site)$/i;

export function formatDashedUuid(compact32: string): string {
  const c = compact32.toLowerCase();
  return `${c.slice(0, 8)}-${c.slice(8, 12)}-${c.slice(12, 16)}-${c.slice(16, 20)}-${c.slice(20, 32)}`;
}

/**
 * Extracts a canonical 32-char lowercase hex Notion ID from any UUID, 32-hex token,
 * `notion:<id>`, `notion://...`, or `https://(www.notion.so|app.notion.com|*.notion.site)/...` URL.
 */
export function extractNotionCompactId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "")
    .trim()
    .replace(/^[`'"(<[]+|[`"')>\],.;:!?]+$/g, "")
    .trim();
  if (!trimmed) return null;

  if (DASHED_UUID_EXACT_RE.test(trimmed)) {
    return trimmed.replace(/-/g, "").toLowerCase();
  }
  if (COMPACT_32HEX_EXACT_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  const prefixMatch = trimmed.match(/^notion:(?:\/\/)?(.+)$/i);
  if (prefixMatch?.[1]) {
    const inner = prefixMatch[1].trim();
    if (DASHED_UUID_EXACT_RE.test(inner)) {
      return inner.replace(/-/g, "").toLowerCase();
    }
    if (COMPACT_32HEX_EXACT_RE.test(inner)) {
      return inner.toLowerCase();
    }
  }

  const withScheme =
    /^https?:\/\//i.test(trimmed) || /^notion:\/\//i.test(trimmed)
      ? trimmed
      : /^(?:www\.)?notion\.so\/|^app\.notion\.com\/|^[a-z0-9-]+\.notion\.site\//i.test(trimmed)
        ? `https://${trimmed}`
        : null;
  if (!withScheme) return null;

  try {
    const url = new URL(withScheme.replace(/^notion:\/\//i, "https://"));
    if (!NOTION_DOMAIN_HOST_RE.test(url.hostname)) return null;

    // Prefer ?p=<32hex> (database side-peek) over path db id when present
    const pParam = url.searchParams.get("p");
    if (pParam) {
      const pClean = pParam.replace(/-/g, "");
      if (COMPACT_32HEX_EXACT_RE.test(pClean)) {
        return pClean.toLowerCase();
      }
    }

    const pathMatch = url.pathname.match(/([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})(?:$|[/?#])/i);
    if (pathMatch?.[1]) {
      const clean = pathMatch[1].replace(/-/g, "").toLowerCase();
      if (COMPACT_32HEX_EXACT_RE.test(clean)) return clean;
    }

    const tail32 = url.pathname.match(/([0-9a-f]{32})(?:$|[/?#])/i);
    if (tail32?.[1]) {
      return tail32[1].toLowerCase();
    }
  } catch {
    // Fall back to regex extraction for malformed URLs
    const m = withScheme.match(/([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})/i);
    if (m?.[1]) {
      const clean = m[1].replace(/-/g, "").toLowerCase();
      if (COMPACT_32HEX_EXACT_RE.test(clean)) return clean;
    }
  }
  return null;
}

export function isNotionUrlLike(raw: string | null | undefined): boolean {
  const t = (raw ?? "").trim();
  if (!t) return false;
  if (/^notion:/i.test(t)) return true;
  const normalized = /^https?:\/\//i.test(t) ? t : `https://${t}`;
  try {
    const u = new URL(normalized);
    return NOTION_DOMAIN_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

export interface NotionUrlBundle {
  compactId: string;
  dashedId: string;
  desktopUrl: string;
  appWebUrl: string;
  notionSoUrl: string;
}

export function buildNotionUrls(compact32: string, canonicalUrl?: string | null): NotionUrlBundle {
  const clean = compact32.replace(/-/g, "").toLowerCase();
  const dashedId = formatDashedUuid(clean);
  return {
    compactId: clean,
    dashedId,
    desktopUrl: `notion://www.notion.so/${clean}`,
    appWebUrl:
      canonicalUrl && /^https:\/\/app\.notion\.com\//i.test(canonicalUrl)
        ? canonicalUrl
        : `https://app.notion.com/p/${clean}`,
    notionSoUrl:
      canonicalUrl && /^https:\/\/(?:www\.)?notion\.so\//i.test(canonicalUrl)
        ? canonicalUrl
        : `https://www.notion.so/${clean}`,
  };
}

export function selectNotionTargetUrl(
  input: {
    rawUrl?: string | null;
    compactId?: string | null;
    canonicalUrl?: string | null;
    preferredTarget: NotionOpenTarget;
    notionAppInstalled: boolean;
  },
): string {
  const compact = input.compactId ?? extractNotionCompactId(input.rawUrl);
  if (!compact) {
    const raw = (input.rawUrl ?? "").trim();
    if (/^notion:\/\//i.test(raw) && input.preferredTarget === "notion-web-app") {
      return raw.replace(/^notion:\/\//i, "https://");
    }
    if (/^(?:app\.notion\.com|(?:www\.)?notion\.so|[a-z0-9-]+\.notion\.site)\//i.test(raw)) {
      return `https://${raw}`;
    }
    return raw;
  }

  const urls = buildNotionUrls(compact, input.canonicalUrl);
  switch (input.preferredTarget) {
    case "notion-app":
      return urls.desktopUrl;
    case "notion-web-app":
      return urls.appWebUrl;
    case "notion-web-so":
      return urls.notionSoUrl;
    case "auto":
    default:
      return input.notionAppInstalled ? urls.desktopUrl : urls.appWebUrl;
  }
}

export function resolveNotionWebFallbackUrl(input: {
  rawUrl?: string | null;
  compactId?: string | null;
  canonicalUrl?: string | null;
}): string | null {
  const canonical = (input.canonicalUrl ?? "").trim();
  if (/^https?:\/\//i.test(canonical) && isNotionUrlLike(canonical)) {
    return canonical;
  }
  const raw = (input.rawUrl ?? "").trim();
  if (/^https?:\/\//i.test(raw) && isNotionUrlLike(raw)) {
    return raw;
  }
  const compact = input.compactId ?? extractNotionCompactId(raw);
  if (compact) {
    return buildNotionUrls(compact, canonical || null).appWebUrl;
  }
  if (/^notion:\/\//i.test(raw)) {
    const converted = raw.replace(/^notion:\/\//i, "https://");
    if (isNotionUrlLike(converted)) return converted;
  }
  if (/^(?:app\.notion\.com|(?:www\.)?notion\.so|[a-z0-9-]+\.notion\.site)\//i.test(raw)) {
    return `https://${raw}`;
  }
  return null;
}

export function summarizeEntityOpenError(rawError: string): string {
  const text = (rawError ?? "").trim();
  if (!text) return "Unknown open error";
  if (/kLSExecutableIncorrectFormat|-10661/i.test(text)) {
    return "macOS LaunchServices handler invalid (kLSExecutableIncorrectFormat -10661)";
  }
  if (/kLSNoExecutableErr|-10827/i.test(text)) {
    return "macOS application executable missing (kLSNoExecutableErr -10827)";
  }
  if (/kLSApplicationNotFoundErr|-10814|No application knows how to open URL/i.test(text)) {
    return "No macOS application registered for URL scheme";
  }
  const compact = text.replace(/\s+/g, " ");
  return compact.length > 140 ? `${compact.slice(0, 137)}...` : compact;
}

// Strictly explicit Notion context only — generic prose words like 页面/笔记/数据库/复盘 appear
// next to MD5s, trace IDs, and session UUIDs and must never override an unverified or 404 lookup.
const NOTION_CONTEXT_RE =
  /\bnotion\b|notion\.so|app\.notion\.com|notion\.site|人物卡|人物档案|人物库/i;

export function hasNotionSurroundingContext(surroundingText: string): boolean {
  if (!surroundingText) return false;
  return NOTION_CONTEXT_RE.test(surroundingText);
}

export type PlainTextEntityCandidateKind =
  | "notion-url"
  | "notion-id"
  | "notion-code"
  | "cadence-id"
  | "github-repo"
  | "app-uri"
  | "bare-web-url"
  | "file-path";

export interface PlainTextEntityCandidate {
  start: number;
  end: number;
  token: string;
  kind: PlainTextEntityCandidateKind;
  compactNotionId: string | null;
  notionCode?: string | null;
  surroundingText: string;
}

const CADENCE_ID_EXACT_RE = /^CAD-\d{8}(?:-[a-z0-9-]+)?$/i;
const CADENCE_ID_TEXT_RE = /(?<![0-9A-Za-z_-])(CAD-\d{8}(?:-[a-z0-9-]+)?)(?![0-9A-Za-z_-])/gi;

export const DEFAULT_NOTION_CODE_PREFIXES: readonly string[] = [
  "PAIN",
  "Q",
  "AUD",
  "SCN",
  "CTX",
  "FUN",
  "BIZ",
  "SKU",
  "OFFER",
  "ACT",
  "VIEW",
  "ENQ",
  "CRC",
  "INC",
  "TASK",
  "ISS",
  "EPIC",
  "REQ",
  "OBJ",
  "KR",
];

const IGNORED_NON_NOTION_CODE_PREFIXES = new Set([
  "UTF", "ISO", "SHA", "AES", "RSA", "MD", "HTTP", "HTTPS", "TLS", "SSL",
  "TCP", "UDP", "DNS", "RFC", "CVE", "CWE", "ANSI", "ASCII", "POSIX", "JSON",
  "YAML", "HTML", "CSS", "DOM", "URL", "URI", "SDK", "CLI", "API", "MCP",
  "LLM", "GPT", "ARM", "X86", "AMD", "MAC", "IOS", "WIN", "CPU", "GPU",
  "RAM", "SSD", "USB", "HDMI", "CAD", "PR", "MR", "CI", "CD", "UI", "UX",
  "DB", "OS", "ID", "IP", "VPN", "SSH", "VPS", "AWS", "GCP", "JWT", "OTP",
  "KYC", "AML", "CRS", "USD", "CNY", "JPY", "VND", "HKD", "EUR", "GBP",
  "VUV", "RMB", "UTC", "GMT", "CST", "JST", "PST", "EST", "PDT", "EDT",
  "NO", "NON", "RE", "PRE", "POST", "AUTO", "SELF", "MULTI", "CROSS", "SUB",
  "HIGH", "LOW", "FULL", "ZERO", "ONE", "TWO", "ALL", "NEW", "OLD", "TOP",
  "END", "RUN", "DRY", "LIVE", "DEV", "PROD", "TEST", "MOCK", "JS", "TS",
  "PY", "GO", "RS", "MIME", "CORS", "S3", "EC2", "V1", "V2", "V3", "V4",
  "ES", "EC", "AI", "ML", "NLP", "OCR", "ASR", "TTS", "STT", "PDF", "PNG",
  "JPG", "SVG", "MP3", "MP4", "WAV", "MKV", "E2E", "SSR", "CSR", "RSC",
  "B2B", "B2C", "M2C", "DTC", "SEO", "SEM", "CRO", "ROAS", "LTV", "CAC",
  "GTM", "GA4", "CAPI", "DMA", "CTA", "FAQ", "SOP", "KPI", "OKR", "MVP",
  "PRD", "SLA", "EIN", "TIN", "POA", "IBAN", "SWIFT", "SEPA", "ACH",
]);

const NOTION_SHORT_CODE_EXACT_RE = /^([A-Z][A-Z0-9]{0,7})-([A-Z0-9]{1,16}(?:-[A-Z0-9]{1,16}){0,2})$/;
const NOTION_SHORT_CODE_TEXT_RE =
  /(?<![A-Za-z0-9_./:-])([A-Z][A-Z0-9]{0,7}-[A-Z0-9]{1,16}(?:-[A-Z0-9]{1,16}){0,2})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;

export function normalizeCodePrefixSet(extraPrefixes?: Iterable<string>): Set<string> {
  const out = new Set<string>(DEFAULT_NOTION_CODE_PREFIXES);
  if (extraPrefixes) {
    for (const raw of extraPrefixes) {
      const cleaned = String(raw ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (cleaned && cleaned.length <= 8 && !IGNORED_NON_NOTION_CODE_PREFIXES.has(cleaned)) {
        out.add(cleaned);
      }
    }
  }
  return out;
}

/**
 * Extracts a structured Notion short-code (e.g. `PAIN-007`, `Q-016`, `AUD-005`, `SKU-001`,
 * `OFFER-B2B-STOPBLEED`, `ACT-12`, `VIEW-3`) while filtering out common tech/currency tokens
 * and `CAD-YYYYMMDD-*` cadence IDs.
 */
export function extractNotionShortCode(
  raw: string | null | undefined,
  allowedPrefixes?: Iterable<string>,
): string | null {
  const trimmed = (raw ?? "")
    .trim()
    .replace(/^[`'"(<[（【「『《]+|[`"')>\].,;:!?）。，；：！？、】」』》]+$/g, "")
    .trim();
  if (!trimmed || trimmed.length < 3 || trimmed.length > 36) return null;
  if (CADENCE_ID_EXACT_RE.test(trimmed)) return null;
  if (DASHED_UUID_EXACT_RE.test(trimmed) || COMPACT_32HEX_EXACT_RE.test(trimmed)) return null;

  const m = NOTION_SHORT_CODE_EXACT_RE.exec(trimmed);
  if (!m) return null;
  const prefix = m[1]!;
  const suffix = m[2]!;
  if (IGNORED_NON_NOTION_CODE_PREFIXES.has(prefix)) return null;
  // Reject bare calendar dates or purely numeric prefix-like tokens (e.g. 2026-11)
  if (/^\d+$/.test(prefix)) return null;

  const allowSet = normalizeCodePrefixSet(allowedPrefixes);
  if (allowSet.has(prefix)) {
    return trimmed;
  }

  // Generic Notion unique_id / issue-code shape: 2-6 uppercase letters + numeric suffix (e.g. BUG-42, DOC-105)
  if (/^[A-Z]{2,6}$/.test(prefix) && /^\d{1,6}[A-Z]?$/.test(suffix)) {
    return trimmed;
  }
  return null;
}

export function extractCadenceId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "")
    .trim()
    .replace(/^[`'"(<[]+|[`"')>\],.;:!?]+$/g, "")
    .trim();
  if (!trimmed || !CADENCE_ID_EXACT_RE.test(trimmed)) return null;
  return trimmed;
}

const IGNORED_GITHUB_REPO_OWNERS = new Set([
  // Common local project / OS directories
  "src", "lib", "client", "server", "shared", "test", "tests", "spec", "specs",
  "scripts", "script", "docs", "doc", "app", "apps", "pages", "page", "components",
  "utils", "util", "hooks", "store", "stores", "types", "styles", "public", "assets",
  "dist", "build", "out", "config", "configs", "bin", "cmd", "pkg", "internal",
  "api", "web", "mobile", "ios", "android", "packages", "modules", "plugins",
  "skills", "skill", "references", "rules", "templates", "template", "examples",
  "fixtures", "mocks", "bench", "tools", "infra", "deploy", "migrations", "db",
  "data", "cache", "logs", "log", "tmp", "temp", "var", "etc", "usr", "opt",
  "home", "users", "applications", "library", "system", "volumes", "node_modules",
  "vendor", "target", "coverage", "reports", "output", "inputs", "outputs",
  "artifacts", "scratch", "vault", "memory", "notes", "sessions", "plans",
  "workflows", "actions", "prompts", "agents", "subagents", "schemas", "models",
  "views", "controllers", "services", "handlers", "routes", "middleware", "helpers",
  "common", "core", "base", "main", "index", "v1", "v2", "v3", "v4",
  "functions", "workers", "worker", "edge", "ops", "mailboxes", "mailbox",
  "inbox", "outbox", "drafts", "characters", "media", "images", "videos", "fonts",
  "icons", "layouts", "contexts", "providers", "adapters", "connectors", "extensions",
  "workspaces", "workspace", "projects", "project", "features", "domains", "entities",
  "repositories", "repo", "repos",
  // Git remotes and conventional branch prefixes
  "origin", "upstream", "remote", "remotes", "heads", "tags", "refs", "feat",
  "feature", "fix", "bugfix", "hotfix", "chore", "refactor", "perf", "style",
  "revert", "release", "releases", "wip", "pr", "mr", "branch", "branches",
  "worktree", "worktrees", "codex", "cursor", "claude", "copilot", "dependabot",
  "renovate",
  // Known AI model gateway / proxy / local runtime prefixes (never GitHub repo owners)
  "a6api", "antigravity", "openrouter", "siliconflow", "volcengine", "dashscope",
  "kie", "piapi", "302ai", "newapi", "ollama", "lmstudio", "together", "fireworks",
  "groq", "perplexity", "vertex", "bedrock", "azure",
  // MIME top-level types
  "application", "text", "image", "audio", "video", "font", "multipart", "message",
  "model", "example",
  // Common slash-pair words / protocols / abbreviations / prose concepts
  "http", "https", "tcp", "udp", "tls", "ssl", "ci", "cd", "ui", "ux", "qa", "qc",
  "b2b", "b2c", "os", "macos", "linux", "windows", "win", "read", "write", "yes",
  "no", "true", "false", "on", "off", "min", "max", "start", "end", "before",
  "after", "input", "frontend", "backend", "light", "dark", "desktop", "local",
  "cloud", "dev", "prod", "staging", "sync", "async", "push", "pull", "get", "set",
  "add", "remove", "create", "update", "open", "close", "pass", "fail", "hit",
  "miss", "allow", "deny", "enable", "disable", "show", "hide", "left", "right",
  "top", "bottom", "width", "height", "rows", "cols", "key", "value", "name",
  "host", "port", "user", "owner", "foo", "bar", "wave", "phase", "step", "part",
  "tier", "level", "month", "year", "day", "hour", "sec", "ms", "usd", "cny",
  "eur", "gbp", "jpy", "hkd", "vnd", "btc", "eth", "usdt", "usdc",
  "file", "files", "code", "command", "commands", "behavior", "workaround", "rung",
  "external", "access", "auth", "role", "roles", "group", "groups", "verify",
  "check", "checks", "status", "health", "metrics", "billing", "pricing",
  "shopping", "creator", "recurring", "sqlite", "gtm", "gsc", "tvc", "og",
]);

const GITHUB_REPO_NON_CODE_EXT_RE =
  /\.(?:tsx?|jsx|mjs|mts|cjs|py|mdx?|markdown|json|jsonl|ndjson|ya?ml|toml|sh|bash|zsh|s?css|less|html?|xml|svg|png|jpe?g|webp|gif|ico|heic|heif|avif|tiff?|bmp|pdf|sql|sqlite|db|go|rs|rb|java|kt|swift|c|cpp|cc|hpp|h|txt|csv|log|env|lock|map|wasm|zip|tar|gz|mp3|mp4|wav|mov|webm|mkv|flac|aac|m4a|ogg|opus|docx|xlsx|pptx|plist|dmg|pkg|ipa|apk|ini|cfg|conf|proto|graphql|gql|prisma|vue|svelte|astro|php|cs|ex|exs|lua|dart|scala|zig|sol)$/i;

const GITHUB_LOCAL_JS_FILE_RE =
  /^(?:_.*|.*(?:\.min|\.bundle|\.config|\.test|\.spec|\.d))\.js$/i;
const GITHUB_NUMBERED_PREFIX_RE = /^\d{1,4}[-_.]/;
const GITHUB_UNIT_OR_METRIC_RE =
  /^\d+(?:[kKmMgGtTbBsSxX]|ms|us|ns|ml|mg|kg|cm|mm|px|em|rem|vh|vw|hz|khz|mhz|ghz|kb|mb|gb|tb|xx|yr|mo|wk|hr|min|sec|pct|bps)$/i;
const GITHUB_STRUCTURED_CODE_SEGMENT_RE = /^[A-Z][A-Z0-9]{0,7}-\d{1,6}[A-Z]?$/;
const GITHUB_STAGE_OWNER_RE = /^(?:wave|phase|step|part|tier|level|stage|v|r|q|t|d|p)-?\d+$/i;

const GITHUB_REPO_SLUG_EXACT_RE =
  /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9]))\/([A-Za-z0-9._-]{2,100})(?:#(\d{1,7}))?$/;

const GITHUB_REPO_SLUG_TEXT_RE =
  /(?<![A-Za-z0-9_./:@-])([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])\/[A-Za-z0-9._-]{2,100}(?:#\d{1,7})?)(?![A-Za-z0-9_./-])/g;

export interface GitHubRepoSlugMatch {
  slug: string;
  owner: string;
  repo: string;
  issueNumber: string | null;
  url: string;
}

export function githubRepoCacheKey(owner: string, repo: string): string {
  return `gh:${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}`;
}

export function buildGitHubRepoUrl(slug: string): string {
  const m = GITHUB_REPO_SLUG_EXACT_RE.exec(slug.trim());
  if (!m) return `https://github.com/${slug.trim()}`;
  const owner = m[1]!;
  const repo = m[2]!;
  const issue = m[3];
  return issue
    ? `https://github.com/${owner}/${repo}/issues/${issue}`
    : `https://github.com/${owner}/${repo}`;
}

/**
 * Extracts a candidate GitHub `owner/repo` (or `owner/repo#123`) slug while rejecting local
 * paths, numbered asset folders (`01-characters/...`), git branch/remote refs (`origin/main`,
 * `feat/...`, `fix/...`), AI model gateway IDs (`openrouter/...`), Notion short-code pairs
 * (`Q-024/Q-025`), MIME types, numeric ratios/units (`30M/yr`, `4xx/5xx`, `5ml/6ml`),
 * medical/all-caps prose pairs (`L5/S1`, `RED/GREEN`, `EN/ZH`), and HTTP versions.
 *
 * Callers MUST still verify candidates against the server resolver (`finder.resolve_entity_refs`)
 * before rendering clickable GitHub pills or highlights.
 */
export function extractGitHubRepoSlug(raw: string | null | undefined): GitHubRepoSlugMatch | null {
  const trimmed = (raw ?? "")
    .trim()
    .replace(/^[`'"(<[（【「『《]+|[`"')>\].,;:!?）。，；：！？、】」』》]+$/g, "")
    .trim();
  if (!trimmed || trimmed.length < 5 || trimmed.length > 148) return null;

  const m = GITHUB_REPO_SLUG_EXACT_RE.exec(trimmed);
  if (!m) return null;
  const owner = m[1]!;
  const repo = m[2]!;
  const issueNumber = m[3] ?? null;

  if (owner.includes("--")) return null;
  if (/^\d+$/.test(owner) || /^\d+$/.test(repo)) return null;
  if (/^\d+\.\d+(?:\.\d+)?$/.test(repo)) return null;
  if (repo === ".." || repo.startsWith(".") || repo.endsWith(".")) return null;
  if (IGNORED_GITHUB_REPO_OWNERS.has(owner.toLowerCase())) return null;
  if (GITHUB_REPO_NON_CODE_EXT_RE.test(repo)) return null;
  if (GITHUB_LOCAL_JS_FILE_RE.test(repo)) return null;
  if (GITHUB_NUMBERED_PREFIX_RE.test(owner)) return null;
  if (GITHUB_UNIT_OR_METRIC_RE.test(owner) || GITHUB_UNIT_OR_METRIC_RE.test(repo)) return null;
  if (/^\d+[A-Za-z]{1,3}$/.test(owner) && repo.length <= 4) return null;
  if (
    GITHUB_STRUCTURED_CODE_SEGMENT_RE.test(owner) &&
    GITHUB_STRUCTURED_CODE_SEGMENT_RE.test(repo)
  ) {
    return null;
  }
  if (!issueNumber) {
    if (GITHUB_STAGE_OWNER_RE.test(owner)) return null;
    // Reject all-caps slash pairs like RED/GREEN, CLI/API, EN/ZH, L5/S1, PDF/PPTX, D1/R2
    const ownerAllCaps = /^[A-Z0-9_-]+$/.test(owner) && /[A-Z]/.test(owner);
    const repoAllCaps = /^[A-Z0-9_-]+$/.test(repo) && /[A-Z]/.test(repo);
    if (ownerAllCaps && repoAllCaps) return null;
    // Reject ultra-short 2-char/2-char pairs like `ab/cd` or `x1/y2` unless explicit #issue
    if (owner.length <= 2 && repo.length <= 2) return null;
  }

  const slug = issueNumber ? `${owner}/${repo}#${issueNumber}` : `${owner}/${repo}`;
  return {
    slug,
    owner,
    repo,
    issueNumber,
    url: buildGitHubRepoUrl(slug),
  };
}

const APP_URI_RE =
  /\b(?:notion|conversation|paseo|obsidian|beeper|slack|vscode|cursor):\/\/[^\s<>()'"`\]）。，；：！？、]+/gi;
const BARE_WEB_URL_RE =
  /(?<![A-Za-z0-9_.:/@-])(?:app\.notion\.com\/p\/[A-Za-z0-9_-]+|(?:www\.)?notion\.so\/[^\s<>()'"`\]）。，；：！？、]+|[a-z0-9-]+\.notion\.site\/[^\s<>()'"`\]）。，；：！？、]+|github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^\s<>()'"`\]）。，；：！？、]+)?|linear\.app\/[A-Za-z0-9_.-]+\/[^\s<>()'"`\]）。，；：！？、]+)(?![A-Za-z0-9_-])/gi;
const NOTION_PREFIX_ID_RE =
  /(?<![0-9A-Za-z_-])notion:(?:\/\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})(?![0-9A-Za-z_-])/gi;
const BARE_NOTION_ID_RE =
  /(?<![0-9A-Za-z_-])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})(?![0-9A-Za-z_-])/gi;

const IGNORED_BARE_PRODUCT_FILENAMES = new Set([
  "next.js",
  "node.js",
  "vue.js",
  "react.js",
  "nuxt.js",
  "three.js",
  "express.js",
  "electron.js",
  "d3.js",
  "chart.js",
  "anime.js",
  "alpine.js",
  "solid.js",
  "remix.js",
  "svelte.js",
  "ember.js",
  "backbone.js",
  "p5.js",
  "pixi.js",
  "babylon.js",
  "fabric.js",
  "leaflet.js",
  "moment.js",
  "day.js",
  "highlight.js",
  "prism.js",
  "reveal.js",
  "marked.js",
  "pdf.js",
  "video.js",
  "bun.sh",
]);

function isBareProductFrameworkName(fullMatch: string, filePart: string): boolean {
  if (fullMatch.includes("/") || fullMatch.includes(":")) return false;
  return IGNORED_BARE_PRODUCT_FILENAMES.has(filePart.toLowerCase());
}

const SUPPORTED_PLAIN_FILE_EXTENSIONS =
  "md|mdx|markdown|ts|tsx|js|jsx|mjs|mts|py|json|ya?ml|toml|sh|sql|css|html|pdf|png|jpg|jpeg|webp|svg|txt|csv|log|mp3|wav|m4a|aac|ogg|opus|flac|wma|aiff|aif|caf|m4b|m4r|amr|weba|mpga|mid|midi|mp4|m4v|mov|webm|mkv|avi|ogv|mpg|mpeg|m2ts|flv|wmv|3gp|3g2";
const ASCII_PLAIN_FILE_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.~/@\\-])((?:~\/|\.{1,2}\/|\/)?[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*\.(?:${SUPPORTED_PLAIN_FILE_EXTENSIONS}))(?::\d+(?:-\d+)?)?(?![A-Za-z0-9_-]|\.[A-Za-z0-9])`,
  "gi",
);
const CJK_PLAIN_FILE_RE = new RegExp(
  String.raw`(?:^|(?<=[\s"'` + "`" + String.raw`(\[<{（【「『《：，。、；！？]))((?:~\/|\.{1,2}\/|\/)?(?:[A-Za-z0-9\u4e00-\u9fff._@-]+(?:\/[A-Za-z0-9\u4e00-\u9fff._@-]+)*)\.(?:${SUPPORTED_PLAIN_FILE_EXTENSIONS}))(?::\d+(?:-\d+)?)?(?![A-Za-z0-9_-]|\.[A-Za-z0-9])`,
  "gi",
);

function trimTrailingSentencePunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)'"\]）。，；：！？、]+$/g, "");
}

function overlapsExisting(ranges: Array<{ start: number; end: number }>, start: number, end: number): boolean {
  return ranges.some((r) => start < r.end && end > r.start);
}

/**
 * Extracts clickable entity candidates from one plain-text node, preserving non-overlapping order.
 * Skips any token already claimed by `isAlreadyClaimed` (e.g. Paseo session IDs).
 */
export function findEntityCandidatesInText(
  text: string,
  options: {
    enableNotionLinks?: boolean;
    enableNotionShortCodes?: boolean;
    enableCadenceLinks?: boolean;
    enableGitHubRepoLinks?: boolean;
    enablePlainTextCjkFiles?: boolean;
    enablePlainTextUriSchemes?: boolean;
    knownCodePrefixes?: Iterable<string>;
    isSessionClaimed?: (token: string) => boolean;
  } = {},
): PlainTextEntityCandidate[] {
  if (!text || text.length < 3) return [];
  const enableNotion = options.enableNotionLinks !== false;
  const enableNotionCodes = enableNotion && options.enableNotionShortCodes !== false;
  const enableCadence = options.enableCadenceLinks !== false;
  const enableGitHubRepos = options.enableGitHubRepoLinks !== false;
  const enableFiles = options.enablePlainTextCjkFiles !== false;
  const enableUris = options.enablePlainTextUriSchemes !== false;
  const out: PlainTextEntityCandidate[] = [];

  const getContext = (start: number, end: number): string => {
    const left = Math.max(0, start - 64);
    const right = Math.min(text.length, end + 64);
    return text.slice(left, right);
  };

  // 1. Explicit app URIs (notion://, conversation://, obsidian://, etc.)
  if (enableUris || enableNotion) {
    APP_URI_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = APP_URI_RE.exec(text)) !== null) {
      const cleaned = trimTrailingSentencePunctuation(m[0]);
      if (!cleaned) continue;
      const start = m.index;
      const end = start + cleaned.length;
      const isNotion = /^notion:\/\//i.test(cleaned);
      if (isNotion && !enableNotion) continue;
      if (!isNotion && !enableUris) continue;
      if (overlapsExisting(out, start, end)) continue;
      out.push({
        start,
        end,
        token: cleaned,
        kind: isNotion ? "notion-url" : "app-uri",
        compactNotionId: isNotion ? extractNotionCompactId(cleaned) : null,
        surroundingText: getContext(start, end),
      });
    }
  }

  // 2. Bare well-known web URLs without scheme (app.notion.com/p/..., notion.so/..., github.com/...)
  if (enableUris || enableNotion) {
    BARE_WEB_URL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BARE_WEB_URL_RE.exec(text)) !== null) {
      const cleaned = trimTrailingSentencePunctuation(m[0]);
      if (!cleaned) continue;
      const start = m.index;
      const end = start + cleaned.length;
      if (start > 0 && (text[start - 1] === "/" || text[start - 1] === "@")) continue;
      const isNotion = isNotionUrlLike(cleaned);
      if (isNotion && !enableNotion) continue;
      if (!isNotion && !enableUris) continue;
      if (overlapsExisting(out, start, end)) continue;
      out.push({
        start,
        end,
        token: cleaned,
        kind: isNotion ? "notion-url" : "bare-web-url",
        compactNotionId: isNotion ? extractNotionCompactId(cleaned) : null,
        surroundingText: getContext(start, end),
      });
    }
  }

  // 3. Prefixed `notion:<id>`
  if (enableNotion) {
    NOTION_PREFIX_ID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = NOTION_PREFIX_ID_RE.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (overlapsExisting(out, start, end)) continue;
      const compact = extractNotionCompactId(m[1]);
      if (!compact) continue;
      out.push({
        start,
        end,
        token: m[0],
        kind: "notion-url",
        compactNotionId: compact,
        surroundingText: getContext(start, end),
      });
    }
  }

  // 4. Bare UUIDs (`8-4-4-4-12`) & 32-hex IDs (`[0-9a-f]{32}`)
  if (enableNotion) {
    BARE_NOTION_ID_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BARE_NOTION_ID_RE.exec(text)) !== null) {
      const token = m[1]!;
      const start = m.index;
      const end = start + token.length;
      if (overlapsExisting(out, start, end)) continue;
      if (options.isSessionClaimed?.(token)) continue;
      const compact = extractNotionCompactId(token);
      if (!compact) continue;
      out.push({
        start,
        end,
        token,
        kind: "notion-id",
        compactNotionId: compact,
        surroundingText: getContext(start, end),
      });
    }
  }

  // 4b. Cadence IDs (`CAD-YYYYMMDD-slug`)
  if (enableCadence) {
    CADENCE_ID_TEXT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CADENCE_ID_TEXT_RE.exec(text)) !== null) {
      const token = m[1]!;
      const start = m.index;
      const end = start + token.length;
      if (overlapsExisting(out, start, end)) continue;
      out.push({
        start,
        end,
        token,
        kind: "cadence-id",
        compactNotionId: null,
        surroundingText: getContext(start, end),
      });
    }
  }

  // 4c. Structured Notion short-codes (`PAIN-007`, `Q-016`, `AUD-005`, `SKU-001`, `OFFER-*`, `unique_id`)
  if (enableNotionCodes) {
    NOTION_SHORT_CODE_TEXT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = NOTION_SHORT_CODE_TEXT_RE.exec(text)) !== null) {
      const rawToken = m[1]!;
      const start = m.index;
      const end = start + rawToken.length;
      if (overlapsExisting(out, start, end)) continue;
      if (options.isSessionClaimed?.(rawToken)) continue;
      const normalized = extractNotionShortCode(rawToken, options.knownCodePrefixes);
      if (!normalized) continue;
      out.push({
        start,
        end,
        token: normalized,
        kind: "notion-code",
        compactNotionId: null,
        notionCode: normalized,
        surroundingText: getContext(start, end),
      });
    }
  }

  // 5. Plain-text file paths (ASCII adjacent to CJK like `更新team_notes.md`, or CJK filenames like `至 会议纪要.md`)
  if (enableFiles) {
    for (const fileRe of [ASCII_PLAIN_FILE_RE, CJK_PLAIN_FILE_RE]) {
      fileRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = fileRe.exec(text)) !== null) {
        const fullMatch = m[0];
        const filePart = m[1]!;
        const start = m.index;
        const end = start + fullMatch.length;
        if (overlapsExisting(out, start, end)) continue;
        if (start >= 3 && text.slice(start - 3, start) === "://") continue;
        if (/^\d+\.\d+\.(?:md|ts|js|py|json)$/i.test(filePart)) continue;
        if (isBareProductFrameworkName(fullMatch, filePart)) continue;
        out.push({
          start,
          end,
          token: fullMatch,
          kind: "file-path",
          compactNotionId: null,
          surroundingText: getContext(start, end),
        });
      }
    }
  }

  // 6. GitHub `owner/repo` (and optional `#issue`) slugs
  if (enableGitHubRepos) {
    GITHUB_REPO_SLUG_TEXT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = GITHUB_REPO_SLUG_TEXT_RE.exec(text)) !== null) {
      const rawToken = m[1]!;
      const start = m.index;
      const end = start + rawToken.length;
      if (overlapsExisting(out, start, end)) continue;
      if (options.isSessionClaimed?.(rawToken)) continue;
      const parsed = extractGitHubRepoSlug(rawToken);
      if (!parsed) continue;
      out.push({
        start,
        end,
        token: parsed.slug,
        kind: "github-repo",
        compactNotionId: null,
        surroundingText: getContext(start, end),
      });
    }
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}
