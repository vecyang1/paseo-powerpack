import { CJK_SAFE_HTTP_URL_PATTERN } from "./markdown-link-contracts";

/**
 * Agents often write a page as its site-relative path in inline code, e.g. `/p/DbYBm_xjv78/` for an
 * Instagram post. Paseo renders that as a file link, and the file lookup fails. When no local file
 * matches, these helpers map the path back to the web page it names:
 *   1. A URL already in the conversation that shares the path, or one of its distinctive segments.
 *   2. A known platform route (`SITE_PATH_ROUTES`), when the path shape belongs to one site.
 * Anything weaker (an unrelated origin seen earlier, a generic `/api/health`) returns null.
 */

export interface SitePathRoute {
  id: string;
  site: string;
  label: string;
  origin: string;
  /** Matched against the decoded pathname (no query, no fragment). */
  pattern: RegExp;
  /** Optional requirement on the query string, e.g. YouTube `watch` needs `v=`. */
  query?: RegExp;
  /** Optional structural guard rejecting generic site/API/numbered paths that share a surface shape. */
  guard?: (segments: readonly string[]) => boolean;
  example: string;
}

const GENERIC_INSTAGRAM_PREFIX_SEGMENTS = new Set([
  "docs", "doc", "blog", "app", "apps", "api", "v1", "v2", "v3", "pages", "posts",
  "content", "web", "site", "public", "static", "assets", "admin", "dashboard",
  "settings", "shop", "store", "product", "products", "en", "zh", "ja", "ko",
  "fr", "de", "es", "help", "support", "guide", "guides",
]);

const GENERIC_LINKEDIN_SLUGS = new Set([
  "about", "about-us", "careers", "jobs", "team", "contact", "contact-us", "press",
  "blog", "news", "legal", "privacy", "terms", "security", "pricing", "overview",
  "profile", "settings", "index", "home", "progress", "stock", "review", "draft",
  "flight", "transit", "details", "info", "list", "new", "edit", "create", "search",
  "dashboard", "billing", "support", "help", "login", "signup",
]);

const NON_GITHUB_SITE_ROUTE_FIRST_SEGMENTS = new Set([
  "api", "v1", "v2", "v3", "v4", "internal", "admin", "app", "apps", "docs", "doc",
  "src", "lib", "client", "server", "shared", "web", "mobile", "public", "assets",
  "static", "dashboard", "settings", "auth", "oauth", "webhook", "webhooks",
  "health", "status", "metrics", "origin", "upstream", "feat", "feature", "fix",
  "hotfix", "chore", "ops", "functions", "workers",
]);

const SITE_PATH_NUMBERED_PREFIX_RE = /^\d{1,4}[-_.]/;

export const SITE_PATH_ROUTES: readonly SitePathRoute[] = [
  {
    id: "instagram-post",
    site: "Instagram",
    label: "Instagram post / reel",
    origin: "https://www.instagram.com",
    pattern:
      /^\/(?:[A-Za-z0-9._]{1,30}\/)?(?:p|reels?|tv)\/(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*(?:[A-Z0-9_]))[A-Za-z0-9_-]{7,15}\/?$/,
    guard: (segments) => {
      // Reject generic app prefixes like `/docs/tv/guide` or `/blog/p/...`
      if (segments.length === 3 && GENERIC_INSTAGRAM_PREFIX_SEGMENTS.has(segments[0]!.toLowerCase())) {
        return false;
      }
      const code = segments[segments.length - 1] ?? "";
      // Reject 32-hex Notion IDs or pure lowercase hyphenated words
      if (/^[0-9a-f]{32}$/i.test(code) || /^[a-z]+(?:-[a-z]+)+$/.test(code)) {
        return false;
      }
      return true;
    },
    example: "/p/DbYBm_xjv78/",
  },
  {
    id: "instagram-story",
    site: "Instagram",
    label: "Instagram story",
    origin: "https://www.instagram.com",
    pattern: /^\/stories\/[A-Za-z0-9._]{1,30}\/\d{5,}\/?$/,
    example: "/stories/natgeo/3456789012345678901/",
  },
  {
    id: "facebook-reel",
    site: "Facebook",
    label: "Facebook reel",
    origin: "https://www.facebook.com",
    pattern: /^\/reel\/\d{10,}\/?$/,
    example: "/reel/1234567890123456",
  },
  {
    id: "tiktok-video",
    site: "TikTok",
    label: "TikTok video / photo",
    origin: "https://www.tiktok.com",
    pattern: /^\/@[A-Za-z0-9._]{2,24}\/(?:video|photo)\/\d{8,}\/?$/,
    example: "/@savie.bby/video/7312345678901234567",
  },
  {
    id: "youtube-watch",
    site: "YouTube",
    label: "YouTube video",
    origin: "https://www.youtube.com",
    pattern: /^\/watch\/?$/,
    query: /(?:^\?|&)v=[A-Za-z0-9_-]{11}(?:&|$)/,
    example: "/watch?v=dQw4w9WgXcQ",
  },
  {
    id: "youtube-shorts",
    site: "YouTube",
    label: "YouTube short / live",
    origin: "https://www.youtube.com",
    pattern: /^\/(?:shorts|live)\/[A-Za-z0-9_-]{11}\/?$/,
    example: "/shorts/dQw4w9WgXcQ",
  },
  {
    id: "x-status",
    site: "X",
    label: "X / Twitter post",
    origin: "https://x.com",
    pattern: /^\/[A-Za-z0-9_]{1,15}\/status\/\d{6,}\/?$/,
    example: "/vercel/status/1856123456789012345",
  },
  {
    id: "threads-post",
    site: "Threads",
    label: "Threads post",
    origin: "https://www.threads.com",
    pattern: /^\/@[A-Za-z0-9._]{1,30}\/post\/[A-Za-z0-9_-]{5,}\/?$/,
    example: "/@zuck/post/C8abcdefGhi",
  },
  {
    id: "reddit-thread",
    site: "Reddit",
    label: "Reddit thread",
    origin: "https://www.reddit.com",
    pattern: /^\/r\/[A-Za-z0-9_]{2,21}\/comments\/[a-z0-9]{4,10}(?:\/[^/]*)?\/?$/,
    example: "/r/LocalLLaMA/comments/1abc2de/some_title/",
  },
  {
    id: "linkedin",
    site: "LinkedIn",
    label: "LinkedIn profile / post",
    origin: "https://www.linkedin.com",
    pattern:
      /^\/(?:(?:in|company)\/[A-Za-z0-9_%-]{2,100}|posts\/[A-Za-z0-9_%-]+(?:activity|ugcPost|share)-\d{10,}[A-Za-z0-9_%-]*|feed\/update\/urn:li:(?:activity|share|ugcPost):\d{6,})\/?$/,
    guard: (segments) => {
      const head = segments[0]?.toLowerCase();
      const slug = segments[1]?.toLowerCase() ?? "";
      if ((head === "in" || head === "company") && GENERIC_LINKEDIN_SLUGS.has(slug)) {
        return false;
      }
      return true;
    },
    example: "/in/satyanadella/",
  },
  {
    id: "github",
    site: "GitHub",
    label: "GitHub repo page",
    origin: "https://github.com",
    pattern:
      /^\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/(?:pull|issues|blob|tree|commit|releases|actions|compare|discussions)(?:\/[^?#]*)?$/,
    guard: (segments) => {
      const owner = segments[0] ?? "";
      if (!owner) return false;
      if (NON_GITHUB_SITE_ROUTE_FIRST_SEGMENTS.has(owner.toLowerCase())) return false;
      if (SITE_PATH_NUMBERED_PREFIX_RE.test(owner)) return false;
      return true;
    },
    example: "/getpaseo/paseo/pull/7493",
  },
];

/** Distinct site names in registry order, for Settings copy. */
export const SITE_PATH_ROUTE_SITES: readonly string[] = [...new Set(SITE_PATH_ROUTES.map((r) => r.site))];

/** First path segments that name the local filesystem on macOS / Linux; a path under them is never a web page. */
const LOCAL_FILESYSTEM_ROOTS = new Set([
  "users",
  "applications",
  "library",
  "system",
  "volumes",
  "network",
  "private",
  "tmp",
  "var",
  "etc",
  "opt",
  "usr",
  "bin",
  "sbin",
  "dev",
  "cores",
  "home",
  "mnt",
  "media",
  "root",
  "srv",
  "proc",
  "sys",
  "run",
  "nix",
  "snap",
]);

export type SitePathWebStrategy = "context-url" | "platform-route";

export interface SitePathWebMatch {
  url: string;
  origin: string;
  strategy: SitePathWebStrategy;
  routeId: string | null;
  routeLabel: string | null;
  /** The conversation URL that tied the path to its site (context-url strategy only). */
  evidenceUrl: string | null;
}

export interface InferSitePathOptions {
  contextUrls?: readonly string[];
  /** URLs strictly in the same turn/message as the clicked link (guards generic routes from cross-turn bleed). */
  sameTurnContextUrls?: readonly string[];
  /** Server-side check that `/<segment>` exists on this machine; a hit means the token is a local path. */
  localRootExists?: (segment: string) => boolean;
}

interface SplitSitePath {
  pathname: string;
  search: string;
  hash: string;
  segments: string[];
}

function unwrapToken(raw: string): string {
  return raw
    .trim()
    .replace(/^<([\s\S]*)>$/, "$1")
    .replace(/^[`'"]+|[`'"]+$/g, "")
    .trim();
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function splitSitePath(raw: string, localRootExists?: (segment: string) => boolean): SplitSitePath | null {
  const token = unwrapToken(raw);
  if (!token.startsWith("/") || token.startsWith("//") || /\s/.test(token)) return null;
  const cut = token.search(/[?#]/);
  const pathname = cut >= 0 ? token.slice(0, cut) : token;
  const rest = cut >= 0 ? token.slice(cut) : "";
  const hashIdx = rest.indexOf("#");
  const search = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const hash = hashIdx >= 0 ? rest.slice(hashIdx) : "";
  const segments = pathname.split("/").filter(Boolean).map(safeDecode);
  const first = segments[0];
  if (!first) return null;
  if (LOCAL_FILESYSTEM_ROOTS.has(first.toLowerCase())) return null;
  if (localRootExists?.(first)) return null;
  return { pathname, search, hash, segments };
}

export function isSiteRelativePathToken(
  raw: string,
  localRootExists?: (segment: string) => boolean,
): boolean {
  return splitSitePath(raw, localRootExists) !== null;
}

/**
 * Generic multi-site paths that exist on almost every web app (`/api/health`, `/settings`, `/login`,
 * `/dashboard`, `/posts`, `/drafts`, `/calendar`, etc.). Never graft them onto an unrelated origin
 * from an earlier turn in a multi-topic thread.
 */
const GENERIC_MULTI_SITE_PATHS = new Set([
  "/api/health",
  "/api/status",
  "/api/metrics",
  "/api/v1/health",
  "/api/v2/health",
  "/health",
  "/healthz",
  "/ready",
  "/readyz",
  "/status",
  "/metrics",
  "/login",
  "/logout",
  "/signin",
  "/signup",
  "/register",
  "/auth",
  "/callback",
  "/settings",
  "/dashboard",
  "/admin",
  "/posts",
  "/drafts",
  "/calendar",
  "/profile",
  "/account",
  "/pricing",
  "/docs",
  "/blog",
  "/search",
  "/home",
  "/index",
  "/robots.txt",
  "/sitemap.xml",
  "/favicon.ico",
]);

function isGenericMultiSitePath(normalizedPathname: string): boolean {
  const lower = normalizedPathname.toLowerCase();
  return GENERIC_MULTI_SITE_PATHS.has(lower);
}

/**
 * An opaque resource identifier (e.g. `DbYBm_xjv78`, `1234567890123456`, `id6796377172`) specific
 * enough to link `/p/DbYBm_xjv78/` to `instagram.com/reel/DbYBm_xjv78/`. Plain lowercase hyphenated
 * product slugs like `merchant-glance` or `privacy-policy` are explicitly rejected because they
 * collide across unrelated origins (e.g. `apps.apple.com` vs `vectoryang.com`).
 */
function isOpaqueDistinctiveId(segment: string): boolean {
  if (segment.length < 6) return false;
  if (/^[a-z]+(?:-[a-z]+)*$/.test(segment)) return false;
  const hasDigit = /\d/.test(segment);
  const hasLower = /[a-z]/.test(segment);
  const hasUpper = /[A-Z]/.test(segment);
  if (hasDigit && (hasLower || hasUpper)) return true;
  if (hasUpper && hasLower && (segment.includes("_") || segment.includes("-") || segment.length >= 8)) {
    return true;
  }
  if (/^\d{8,}$/.test(segment)) return true;
  return false;
}

function sharesCompatibleOpaqueId(
  tokenSegments: readonly string[],
  candidateSegments: readonly string[],
): boolean {
  if (tokenSegments.length === 0 || candidateSegments.length === 0) return false;
  const tokenTail = tokenSegments[tokenSegments.length - 1]!;
  const candTail = candidateSegments[candidateSegments.length - 1]!;

  // Case 1: Parallel resource alias at the exact same depth & tail opaque ID (e.g. `/p/<id>` <-> `/reel/<id>`)
  if (
    tokenSegments.length === candidateSegments.length &&
    tokenTail === candTail &&
    isOpaqueDistinctiveId(tokenTail)
  ) {
    return true;
  }

  // Case 2: Same leading path namespace + shared opaque ID (e.g. `/r/sub/comments/<id>` vs `/r/sub/comments/<id>/title`)
  if (tokenSegments[0] === candidateSegments[0]) {
    const tokenOpaque = tokenSegments.filter(isOpaqueDistinctiveId);
    if (tokenOpaque.some((seg) => candidateSegments.includes(seg))) {
      return true;
    }
  }
  return false;
}

function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

function buildUrl(origin: string, split: SplitSitePath): string | null {
  try {
    return new URL(`${split.pathname}${split.search}${split.hash}`, origin).toString();
  } catch {
    return null;
  }
}

function firstValidHttpOrigin(urls: readonly string[]): string | null {
  for (const candidate of urls) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function matchContextUrl(
  split: SplitSitePath,
  contextUrls: readonly string[],
  sameTurnContextUrls?: readonly string[],
): SitePathWebMatch | null {
  const tokenPath = normalizePathname(split.pathname);
  const genericPath = isGenericMultiSitePath(tokenPath);
  const pool =
    genericPath && sameTurnContextUrls !== undefined ? sameTurnContextUrls : contextUrls;
  const nearestOrigin = genericPath ? firstValidHttpOrigin(pool) : null;

  for (const candidate of pool) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    const candidateSegments = parsed.pathname.split("/").filter(Boolean).map(safeDecode);
    const samePath = normalizePathname(parsed.pathname) === tokenPath;
    if (genericPath) {
      if (!samePath) continue;
      if (nearestOrigin && parsed.origin !== nearestOrigin) continue;
    } else {
      const compatibleOpaque = sharesCompatibleOpaqueId(split.segments, candidateSegments);
      if (!samePath && !compatibleOpaque) continue;
    }
    const url = buildUrl(parsed.origin, split);
    if (!url) continue;
    return {
      url,
      origin: parsed.origin,
      strategy: "context-url",
      routeId: null,
      routeLabel: null,
      evidenceUrl: candidate,
    };
  }
  return null;
}

function matchPlatformRoute(split: SplitSitePath): SitePathWebMatch | null {
  const decodedPath = `/${split.segments.join("/")}${split.pathname.endsWith("/") ? "/" : ""}`;
  for (const route of SITE_PATH_ROUTES) {
    if (!route.pattern.test(decodedPath)) continue;
    if (route.query && !route.query.test(split.search)) continue;
    if (route.guard && !route.guard(split.segments)) continue;
    const url = buildUrl(route.origin, split);
    if (!url) continue;
    return {
      url,
      origin: route.origin,
      strategy: "platform-route",
      routeId: route.id,
      routeLabel: route.label,
      evidenceUrl: null,
    };
  }
  return null;
}

export function inferWebUrlForSitePath(
  raw: string,
  options: InferSitePathOptions = {},
): SitePathWebMatch | null {
  const split = splitSitePath(raw, options.localRootExists);
  if (!split) return null;
  return (
    matchContextUrl(split, options.contextUrls ?? [], options.sameTurnContextUrls) ??
    matchPlatformRoute(split)
  );
}

/** One sentence saying where the link went and why, shared by the click toast and the RPC message. */
export function describeSitePathWebMatch(match: SitePathWebMatch): string {
  const reason =
    match.strategy === "context-url"
      ? `same site as ${match.evidenceUrl} in this chat`
      : `${match.routeLabel} path`;
  return `Web page: ${match.url} (${reason}; no local file matched)`;
}

/** HTTP(S) URLs in reading order, deduped, stopping before CJK punctuation like the link renderer does. */
export function extractHttpUrls(text: string, limit = 40): string[] {
  if (!text || !/https?:\/\//i.test(text)) return [];
  const re = new RegExp(CJK_SAFE_HTTP_URL_PATTERN, "gi");
  const seen = new Set<string>();
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && out.length < limit) {
    if (!seen.has(m[0])) {
      seen.add(m[0]);
      out.push(m[0]);
    }
  }
  return out;
}
