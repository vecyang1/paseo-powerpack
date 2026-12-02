import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const MarkdownLinkPreferencesSchema = z.object({
  enabled: z.boolean().default(true),
  enableWikiLinks: z.boolean().default(true),
  enableSpacePathLinks: z.boolean().default(true),
  enableHeadingAnchors: z.boolean().default(true),
  enableExtensionlessMdFallback: z.boolean().default(true),
  enableCjkUrlPunctuationBoundary: z.boolean().default(true),
  enableSitePathWebLinks: z.boolean().default(true),
  openMarkdownLineLinksInPreview: z.boolean().default(true),
});

export type MarkdownLinkPreferences = z.infer<typeof MarkdownLinkPreferencesSchema>;

export const DEFAULT_MARKDOWN_LINK_PREFERENCES: MarkdownLinkPreferences = {
  enabled: true,
  enableWikiLinks: true,
  enableSpacePathLinks: true,
  enableHeadingAnchors: true,
  enableExtensionlessMdFallback: true,
  enableCjkUrlPunctuationBoundary: true,
  enableSitePathWebLinks: true,
  openMarkdownLineLinksInPreview: true,
};

export const MarkdownLineKindSchema = z.enum([
  "heading",
  "table-row",
  "list-item",
  "code-block",
  "frontmatter",
  "paragraph",
  "empty",
]);

export type MarkdownLineKind = z.infer<typeof MarkdownLineKindSchema>;

export const MarkdownLineAnchorSchema = z.object({
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive().optional(),
  resolvedLine: z.number().int().positive(),
  lineKind: MarkdownLineKindSchema,
  sectionHeading: z.string().nullable(),
  sectionHeadingOccurrence: z.number().int().nonnegative(),
  snippet: z.string().nullable(),
  searchFragments: z.array(z.string()),
  frontMatterKey: z.string().nullable().optional(),
  bodyLineRatio: z.number().min(0).max(1),
  totalLines: z.number().int().positive(),
});

export type MarkdownLineAnchor = z.infer<typeof MarkdownLineAnchorSchema>;

export const ResolveMarkdownLinkInputSchema = z.object({
  rawLink: z.string(),
  workspaceId: z.string().optional(),
  workspaceRoot: z.string().optional(),
  relativePathBase: z.string().optional(),
  sourceFilePath: z.string().optional(),
  allowExtensionlessMd: z.boolean().optional(),
  /** URLs seen near the link (same chat turn first); ties a site path like `/p/<code>/` to its site. */
  contextUrls: z.array(z.string()).max(60).optional(),
  /** URLs strictly in the clicked message/turn; prevents generic routes (`/api/health`) from bleeding across turns. */
  sameTurnContextUrls: z.array(z.string()).max(60).optional(),
  /** When no local file matches, answer site-relative paths with `kind: "web"` (default true). */
  allowSitePathWeb: z.boolean().optional(),
});

export type ResolveMarkdownLinkInput = z.infer<typeof ResolveMarkdownLinkInputSchema>;

export const ResolveMarkdownLinkOutputSchema = z.object({
  ok: z.boolean(),
  kind: z.enum(["file", "directory", "anchor", "external", "web", "not-found"]),
  rawLink: z.string(),
  resolvedPath: z.string().nullable(),
  webUrl: z.string().nullable().optional(),
  workspaceRelativePath: z.string().nullable(),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
  lineAnchor: MarkdownLineAnchorSchema.nullable().optional(),
  headingLine: z.number().int().positive().optional(),
  headingAnchor: z.string().nullable(),
  headingSlug: z.string().nullable(),
  matchedStrategy: z.string(),
  homeDir: z.string(),
  checkedCandidates: z.array(z.string()),
  message: z.string(),
});

export type ResolveMarkdownLinkOutput = z.infer<typeof ResolveMarkdownLinkOutputSchema>;

export const resolveMarkdownLinkRpc = defineRpc({
  name: "finder.resolve_markdown_link",
  input: ResolveMarkdownLinkInputSchema,
  output: ResolveMarkdownLinkOutputSchema,
});

export interface ParsedMarkdownLinkTarget {
  kind: "external" | "anchor" | "path";
  raw: string;
  cleanPath: string;
  lineStart?: number;
  lineEnd?: number;
  headingAnchor: string | null;
  headingSlug: string | null;
  isExplicitRelative: boolean;
  isTildePath: boolean;
  isFileProtocol: boolean;
}

export interface MarkdownLinkNormalizationResult {
  text: string;
  wikiLinksConverted: number;
  spaceLinksEncoded: number;
  cjkUrlBoundariesFixed: number;
}

/**
 * CJK, fullwidth, and typographic punctuation/brackets that never belong inside a bare HTTP(S) URL boundary.
 * Intentionally excludes U+00B7 (·), U+3005 (々), and U+3007 (〇) which can appear inside Wikipedia/CJK paths.
 */
export const CJK_URL_BOUNDARY_PUNCTUATION =
  "、。，．；：？！（）【】〔〕〖〗「」『』《》〈〉［］｛｝“”‘’〝〞〟＇＂｀～〜…—";

const CJK_URL_BOUNDARY_CHAR_RE = new RegExp(`[${CJK_URL_BOUNDARY_PUNCTUATION}]`);
const CJK_URL_BODY_CHAR = `[^\\s<>()"'\`${CJK_URL_BOUNDARY_PUNCTUATION}]`;
const CJK_URL_PAREN_GROUP = `\\(${CJK_URL_BODY_CHAR}*\\)`;
export const CJK_SAFE_HTTP_URL_PATTERN = `https?://(?:${CJK_URL_BODY_CHAR}|${CJK_URL_PAREN_GROUP})*(?:[^\\s<>()"'\`.,;:!?*~\\]\\}${CJK_URL_BOUNDARY_PUNCTUATION}]|${CJK_URL_PAREN_GROUP})`;

const patchedRegexCache = new Map<string, RegExp>();

/**
 * Replaces Paseo's unguarded `https?://...` branch inside `linkRecognition.text` (Module 4116)
 * so `recognizeTextLinks` stops before CJK/fullwidth punctuation as well.
 */
export function patchPaseoLinkRecognitionRegex(origRegex: RegExp): RegExp {
  const src = origRegex.source;
  if (src.includes(CJK_URL_BOUNDARY_PUNCTUATION)) return origRegex;
  const prefix = "(?:https?:\\/\\/";
  const splitToken = "|(?<![a-zA-Z0-9";
  if (!src.startsWith(prefix)) return origRegex;
  const splitIdx = src.indexOf(splitToken);
  if (splitIdx <= prefix.length) return origRegex;

  const cacheKey = `${src}\0${origRegex.flags}`;
  const cached = patchedRegexCache.get(cacheKey);
  if (cached) return cached;

  const patchedSrc = `(?:${CJK_SAFE_HTTP_URL_PATTERN.replace(/\//g, "\\/")}${src.slice(splitIdx)}`;
  try {
    const compiled = new RegExp(patchedSrc, origRegex.flags);
    patchedRegexCache.set(cacheKey, compiled);
    return compiled;
  } catch {
    return origRegex;
  }
}

export interface AutolinkSegment {
  kind: "link" | "text";
  value: string;
}

/**
 * Splits a corrupted autolink string (e.g. `"https://a.com/x。"` or `"https://a.com、https://b.com！"`)
 * into clean HTTP(S) URLs and plain-text punctuation segments.
 */
export function splitAutolinkWithCjkPunctuation(rawAutolink: string): AutolinkSegment[] {
  if (!rawAutolink || !/^https?:\/\//i.test(rawAutolink)) {
    return rawAutolink ? [{ kind: "text", value: rawAutolink }] : [];
  }
  if (!CJK_URL_BOUNDARY_CHAR_RE.test(rawAutolink)) {
    return [{ kind: "link", value: rawAutolink }];
  }
  const urlRe = new RegExp(CJK_SAFE_HTTP_URL_PATTERN, "gi");
  const segments: AutolinkSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(rawAutolink)) !== null) {
    const start = match.index;
    const prevChar = start > 0 ? rawAutolink[start - 1]! : "";
    if (prevChar && /[=:/?&%]/.test(prevChar)) {
      continue;
    }
    if (start > cursor) {
      segments.push({ kind: "text", value: rawAutolink.slice(cursor, start) });
    }
    segments.push({ kind: "link", value: match[0] });
    cursor = start + match[0].length;
  }
  if (cursor < rawAutolink.length) {
    segments.push({ kind: "text", value: rawAutolink.slice(cursor) });
  }
  return segments.length > 0 ? segments : [{ kind: "link", value: rawAutolink }];
}

/**
 * Strips trailing CJK/fullwidth punctuation from a single HTTP(S) URL if present.
 */
export function stripTrailingCjkPunctuationFromUrl(rawUrl: string): string {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return rawUrl;
  if (!CJK_URL_BOUNDARY_CHAR_RE.test(rawUrl)) return rawUrl;
  const segs = splitAutolinkWithCjkPunctuation(rawUrl);
  if (segs.length > 0 && segs[0]!.kind === "link") {
    return segs[0]!.value;
  }
  return rawUrl;
}

export interface MarkdownAstNodeLike {
  type: string;
  content?: string;
  text?: string;
  attributes?: Record<string, string>;
  children?: MarkdownAstNodeLike[];
  [key: string]: unknown;
}

function extractAstNodePlainText(node: MarkdownAstNodeLike): string {
  if (typeof node.content === "string") return node.content;
  if (typeof node.text === "string" && !node.children) return node.text;
  if (Array.isArray(node.children)) {
    return node.children.map(extractAstNodePlainText).join("");
  }
  return "";
}

/**
 * Post-processes Paseo's `md4c` AST (`Document`) so autolinked `Link` nodes that swallowed
 * trailing or embedded CJK punctuation (e.g. `https://docs.example.com/intake。` or
 * `https://a.com、https://b.com！`) are cleanly split into `Link` + `Text` nodes.
 */
export function repairMarkdownAstCjkLinks(ast: unknown): {
  ast: unknown;
  linksRepaired: number;
} {
  if (!ast || typeof ast !== "object") return { ast, linksRepaired: 0 };
  let linksRepaired = 0;

  const visit = (node: MarkdownAstNodeLike): MarkdownAstNodeLike => {
    if (!node || typeof node !== "object") return node;
    if (!Array.isArray(node.children) || node.children.length === 0) {
      return node;
    }

    let changed = false;
    const nextChildren: MarkdownAstNodeLike[] = [];

    for (const child of node.children) {
      if (
        child &&
        child.type === "Link" &&
        typeof child.attributes?.url === "string" &&
        /^https?:\/\//i.test(child.attributes.url) &&
        CJK_URL_BOUNDARY_CHAR_RE.test(child.attributes.url)
      ) {
        const rawUrl = child.attributes.url;
        const plainText = extractAstNodePlainText(child);
        if (plainText === rawUrl) {
          const segs = splitAutolinkWithCjkPunctuation(rawUrl);
          if (segs.length > 1 || (segs.length === 1 && segs[0]!.value !== rawUrl)) {
            changed = true;
            linksRepaired += 1;
            for (const seg of segs) {
              if (seg.kind === "link") {
                nextChildren.push({
                  type: "Link",
                  attributes: { url: seg.value },
                  children: [{ type: "Text", content: seg.value }],
                });
              } else {
                nextChildren.push({
                  type: "Text",
                  content: seg.value,
                });
              }
            }
            continue;
          }
        } else {
          const cleanedUrl = stripTrailingCjkPunctuationFromUrl(rawUrl);
          if (cleanedUrl !== rawUrl) {
            changed = true;
            linksRepaired += 1;
            nextChildren.push({
              ...child,
              attributes: {
                ...child.attributes,
                url: cleanedUrl,
              },
            });
            continue;
          }
        }
      }

      const visitedChild = visit(child);
      if (visitedChild !== child) changed = true;
      nextChildren.push(visitedChild);
    }

    return changed ? { ...node, children: nextChildren } : node;
  };

  const nextAst = visit(ast as MarkdownAstNodeLike);
  return { ast: nextAst, linksRepaired };
}

export function decodeMarkdownUriSafe(raw: string): string {
  if (!raw || !raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%20/g, " ");
  }
}

/**
 * Computes a GFM / Obsidian compatible heading slug preserving Unicode letters & CJK characters.
 */
export function slugifyMarkdownHeading(headingText: string): string {
  if (!headingText) return "";
  let clean = decodeMarkdownUriSafe(headingText).trim();
  if (clean.startsWith("#")) {
    clean = clean.replace(/^#+/, "").trim();
  }
  // Unwrap markdown links [label](url) -> label and wikilinks [[target|alias]] -> alias/target
  clean = clean.replace(/\[\[([^[\]|]+?)(?:\\?\|([^[\]]+?))?\]\]/g, (_m, target: string, alias?: string) =>
    (alias ?? target).trim(),
  );
  clean = clean.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Strip inline formatting markers (` * _ ~)
  clean = clean.replace(/[`*_~]+/g, "");
  clean = clean.toLowerCase().trim();
  // Keep Unicode letters, numbers, spaces, hyphens, and `_`; drop punctuation (including CJK quotes/colons)
  clean = clean.replace(/[^\p{L}\p{N}\s\-_]/gu, "");
  clean = clean.replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return clean;
}

/**
 * Encodes whitespace and unsafe delimiter characters inside a Markdown link destination
 * without double-encoding existing `%XX` sequences or breaking URI schemes / `#` fragments.
 */
export function encodeMarkdownLinkDestination(rawDest: string): string {
  const trimmed = rawDest.trim();
  if (!trimmed) return trimmed;

  const encodeSegment = (seg: string): string =>
    seg
      .replace(/\s/g, (ch) => encodeURIComponent(ch))
      .replace(/</g, "%3C")
      .replace(/>/g, "%3E")
      .replace(/\[/g, "%5B")
      .replace(/\]/g, "%5D")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29");

  const hashIdx = trimmed.indexOf("#");
  if (hashIdx < 0) {
    return encodeSegment(trimmed);
  }
  const pathPart = trimmed.slice(0, hashIdx);
  const hashPart = trimmed.slice(hashIdx + 1);
  return `${encodeSegment(pathPart)}#${encodeSegment(hashPart)}`;
}

const LINE_HASH_RE = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
const COLON_LINE_SUFFIX_RE = /^(.+?):(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/;
const AUTHORITY_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const OPAQUE_EXTERNAL_SCHEME_RE =
  /^(?:https?|wss?|ftp|sftp|ssh|mailto|tel|sms|javascript|data|blob|about|vbscript|conversation|paseo|obsidian|notion|vscode|cursor|slack):/i;
const NON_FILE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+-]*:/;
const EXTENSIONLESS_CODE_FILE_RE =
  /^(?:Makefile|Dockerfile|Procfile|Gemfile|Rakefile|Justfile|Brewfile|Vagrantfile|CMakeLists):(\d+)/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

function parseHashFragment(rawHash: string): {
  lineStart?: number;
  lineEnd?: number;
  headingAnchor: string | null;
  headingSlug: string | null;
} {
  const withoutHash = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  const trimmed = withoutHash.trim();
  if (!trimmed) {
    return { headingAnchor: null, headingSlug: null };
  }
  const lineMatch = trimmed.match(LINE_HASH_RE);
  if (lineMatch) {
    const start = Number.parseInt(lineMatch[1]!, 10);
    const end = lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : undefined;
    if (Number.isFinite(start) && start > 0 && (end === undefined || (Number.isFinite(end) && end >= start))) {
      return {
        lineStart: start,
        lineEnd: end,
        headingAnchor: null,
        headingSlug: null,
      };
    }
  }
  const decoded = decodeMarkdownUriSafe(trimmed).trim();
  return {
    headingAnchor: decoded || null,
    headingSlug: decoded ? slugifyMarkdownHeading(decoded) : null,
  };
}

function unwrapWikiLinkIfPresent(raw: string): string {
  const trimmed = raw.trim();
  const wikiMatch = trimmed.match(/^\[\[([^[\]\r\n]+)\]\]$/);
  if (!wikiMatch) return trimmed;
  const inner = wikiMatch[1]!;
  const pipeIdx = inner.search(/\\?\|/);
  const target = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
  return target.trim();
}

/**
 * Parses any Markdown link destination (`file:///...`, `[[path|alias]]`, `path%20with%20spaces.md#heading`,
 * `~/notes.md:42`, `#section`, or `https://...`) into a structured target descriptor.
 */
export function parseMarkdownLinkTarget(rawLink: string): ParsedMarkdownLinkTarget {
  const unwrapped = unwrapWikiLinkIfPresent(rawLink)
    .replace(/^<([\s\S]*)>$/, "$1")
    .replace(/^['"`]+|['"`]+$/g, "")
    .trim();

  if (!unwrapped) {
    return {
      kind: "path",
      raw: rawLink,
      cleanPath: "",
      headingAnchor: null,
      headingSlug: null,
      isExplicitRelative: false,
      isTildePath: false,
      isFileProtocol: false,
    };
  }

  // Pure in-document heading anchor (#heading)
  if (unwrapped.startsWith("#")) {
    const hashInfo = parseHashFragment(unwrapped);
    return {
      kind: "anchor",
      raw: rawLink,
      cleanPath: "",
      lineStart: hashInfo.lineStart,
      lineEnd: hashInfo.lineEnd,
      headingAnchor: hashInfo.headingAnchor,
      headingSlug: hashInfo.headingSlug,
      isExplicitRelative: false,
      isTildePath: false,
      isFileProtocol: false,
    };
  }

  // file:// URL
  if (/^file:\/\//i.test(unwrapped)) {
    let pathname = "";
    let hash = "";
    try {
      const parsedUrl = new URL(encodeMarkdownLinkDestination(unwrapped));
      pathname = decodeMarkdownUriSafe(parsedUrl.pathname);
      hash = parsedUrl.hash;
    } catch {
      const hashIdx = unwrapped.indexOf("#");
      const rawPathPart = hashIdx >= 0 ? unwrapped.slice(0, hashIdx) : unwrapped;
      hash = hashIdx >= 0 ? unwrapped.slice(hashIdx) : "";
      pathname = decodeMarkdownUriSafe(rawPathPart.replace(/^file:\/\/(?:localhost)?/i, ""));
    }
    if (/^\/[a-zA-Z]:\//.test(pathname)) {
      pathname = pathname.slice(1);
    }
    const hashInfo = parseHashFragment(hash);
    const colonMatch = !hashInfo.lineStart ? pathname.match(COLON_LINE_SUFFIX_RE) : null;
    const finalPath = (colonMatch ? colonMatch[1]! : pathname).replace(/\\/g, "/").trim();
    const colonStart = colonMatch?.[2] ? Number.parseInt(colonMatch[2], 10) : undefined;
    const colonEnd = colonMatch?.[3] ? Number.parseInt(colonMatch[3], 10) : undefined;
    return {
      kind: "path",
      raw: rawLink,
      cleanPath: finalPath,
      lineStart: hashInfo.lineStart ?? colonStart,
      lineEnd: hashInfo.lineEnd ?? colonEnd,
      headingAnchor: hashInfo.headingAnchor,
      headingSlug: hashInfo.headingSlug,
      isExplicitRelative: false,
      isTildePath: false,
      isFileProtocol: true,
    };
  }

  // External URI schemes (https://, ws://127.0.0.1:6767, postgres://localhost:5432, mailto:, javascript:, conversation://, etc.)
  if (
    !WINDOWS_DRIVE_RE.test(unwrapped) &&
    (AUTHORITY_URI_SCHEME_RE.test(unwrapped) ||
      OPAQUE_EXTERNAL_SCHEME_RE.test(unwrapped) ||
      (!EXTENSIONLESS_CODE_FILE_RE.test(unwrapped) &&
        !COLON_LINE_SUFFIX_RE.test(unwrapped.split("#")[0] ?? "") &&
        NON_FILE_SCHEME_RE.test(unwrapped)))
  ) {
    return {
      kind: "external",
      raw: rawLink,
      cleanPath: unwrapped,
      headingAnchor: null,
      headingSlug: null,
      isExplicitRelative: false,
      isTildePath: false,
      isFileProtocol: false,
    };
  }

  // Local / relative / tilde / vault path with optional #fragment or :line
  const hashIdx = unwrapped.indexOf("#");
  const rawBeforeHash = hashIdx >= 0 ? unwrapped.slice(0, hashIdx) : unwrapped;
  const rawHash = hashIdx >= 0 ? unwrapped.slice(hashIdx) : "";
  const hashInfo = parseHashFragment(rawHash);

  const decodedBeforeHash = decodeMarkdownUriSafe(rawBeforeHash).replace(/\\/g, "/").trim();
  const colonMatch = !hashInfo.lineStart ? decodedBeforeHash.match(COLON_LINE_SUFFIX_RE) : null;
  const cleanPath = (colonMatch ? colonMatch[1]! : decodedBeforeHash).trim();
  const colonStart = colonMatch?.[2] ? Number.parseInt(colonMatch[2], 10) : undefined;
  const colonEnd = colonMatch?.[3] ? Number.parseInt(colonMatch[3], 10) : undefined;

  return {
    kind: "path",
    raw: rawLink,
    cleanPath,
    lineStart: hashInfo.lineStart ?? colonStart,
    lineEnd: hashInfo.lineEnd ?? colonEnd,
    headingAnchor: hashInfo.headingAnchor,
    headingSlug: hashInfo.headingSlug,
    isExplicitRelative: cleanPath.startsWith("./") || cleanPath.startsWith("../"),
    isTildePath: cleanPath === "~" || cleanPath.startsWith("~/"),
    isFileProtocol: false,
  };
}

function isPlausibleWikiLinkTarget(rawTarget: string): boolean {
  const t = rawTarget.trim();
  if (!t || t.length > 320) return false;
  if (t.startsWith("#")) return t.length > 1 && /[\p{L}\p{N}]/u.test(t);
  // Skip numeric/array literals like [[1, 2]] or [[0]]
  return /[\p{L}]/u.test(t) || t.startsWith("./") || t.startsWith("../") || t.startsWith("/") || t.startsWith("~/");
}

function hasStandardLinkTitleSuffix(rawDest: string): boolean {
  // Matches `https://example.com "Title"` or `./foo.md 'Title'` where URL part itself has no whitespace
  return /^\S+\s+(?:"[^"]*"|'[^']*')$/.test(rawDest.trim());
}

function looksLikeSpaceFileOrAnchorDestination(rawDest: string): boolean {
  const t = rawDest.trim();
  if (!t || (!/\s/.test(t) && !/[()]/.test(t))) return false;
  if (hasStandardLinkTitleSuffix(t)) return false;
  if (/^(?:javascript|data|vbscript|mailto):/i.test(t)) return false;
  if (t.startsWith("#")) return t.length > 1;
  if (/^file:\/\//i.test(t)) return true;
  if (/^(?:\/|~\/|\.\.?\/)/.test(t)) return true;
  if (/^(?:https?:\/\/)/i.test(t)) return false;
  // Relative vault / project path containing `/` or ending in a file extension (+ optional #hash / :line)
  const withoutHash = (t.split("#")[0] ?? t).trim();
  if (withoutHash.includes("/")) return true;
  return /\.[a-zA-Z0-9]{1,8}(?::\d+(?:-\d+)?)?$/.test(withoutHash);
}

const KNOWN_INLINE_CODE_FILE_EXTS = new Set([
  "md",
  "mdx",
  "markdown",
  "txt",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "csv",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "go",
  "sh",
  "zsh",
  "sql",
  "html",
  "css",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "canvas",
]);

/**
 * Checks whether an inline-code span containing spaces looks like a genuine local file path
 * (e.g. `04 - Wiki/concepts/Pathless Path.md` or `Pathless Path.md`) rather than a shell command,
 * code snippet, or YAML `key: value` token (`review_stance: unreviewed`).
 */
export function isPlausibleSpaceInlineCodeFileToken(rawToken: string): boolean {
  const t = rawToken.trim();
  if (!t || t.length > 260 || !/\s/.test(t)) return false;
  if (/[\r\n`$={};|&<>!^*?]/.test(t)) return false;
  if (/(?:^|\s)--?[a-zA-Z0-9]/.test(t)) return false;
  if (/:\s/.test(t)) return false;
  if (/^(?:npm|pnpm|yarn|bun|npx|node|python3?|git|cd|ls|rm|cp|mv|cat|echo|curl|paseo|antigravity-ops|graphify)\s/i.test(t)) {
    return false;
  }
  const withoutHash = (t.split("#")[0] ?? t).trim();
  const withoutLine = withoutHash.replace(/:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/, "");
  const lastDot = withoutLine.lastIndexOf(".");
  if (lastDot <= 0) return false;
  const ext = withoutLine.slice(lastDot + 1).toLowerCase();
  if (!KNOWN_INLINE_CODE_FILE_EXTS.has(ext)) return false;
  return true;
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/([[\]])/g, "\\$1");
}

/**
 * Pre-normalizes Markdown links before Paseo's CommonMark / `md4c` parser runs:
 * 1. Converts Obsidian WikiLinks (`[[path]]`, `[[path|alias]]`, `[[path\|alias]]`, `[[path#heading|alias]]`, `[[#heading]]`)
 *    into CommonMark `[label](encoded-dest)` links while leaving fenced code blocks, inline code spans,
 *    math blocks, and `![[image]]` embeds untouched.
 * 2. Percent-encodes raw whitespace inside `[label](<path with spaces.md>)` and `[label](path with spaces.md)` /
 *    `[label](file:///path with spaces/foo.md)` so both `md4c` and Paseo's `classifyAssistantFileLink` accept them.
 */
export function normalizeMarkdownLinksForPaseo(
  input: string,
  prefs: Partial<MarkdownLinkPreferences> = DEFAULT_MARKDOWN_LINK_PREFERENCES,
): MarkdownLinkNormalizationResult {
  const effective: MarkdownLinkPreferences = {
    ...DEFAULT_MARKDOWN_LINK_PREFERENCES,
    ...prefs,
  };
  const hasHttpUrl = /https?:\/\//i.test(input);
  if (
    !effective.enabled ||
    typeof input !== "string" ||
    !input ||
    (!input.includes("[[") && !input.includes("](") && !hasHttpUrl)
  ) {
    return { text: input, wikiLinksConverted: 0, spaceLinksEncoded: 0, cjkUrlBoundariesFixed: 0 };
  }

  // The tag is one the input does not already contain, so text pasted from an earlier broken render
  // (which can carry a literal sentinel token) is never swapped for one of this call's masks.
  let maskTag = "MDLINKMASK";
  while (input.includes(`\uE000${maskTag}`)) maskTag += "X";
  const masks: string[] = [];
  const maskToken = (raw: string): string => {
    const idx = masks.length;
    masks.push(raw);
    return `\uE000${maskTag}${idx}\uE001`;
  };

  // 1. Protect fenced code blocks (```...``` or ~~~...~~~)
  let working = input.replace(
    /(^|\r?\n)([ \t>]*)(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:\r?\n[ \t>]*\3[ \t]*(?=\r?\n|$)|$)/g,
    (full, lead: string) => `${lead}${maskToken(full.slice(lead.length))}`,
  );

  // 2. Protect inline code spans (`...`, ``...``)
  working = working.replace(/(`+)([^\r\n]*?)\1/g, (full) => maskToken(full));

  // 3. Protect display math blocks ($$...$$)
  working = working.replace(/\$\$[\s\S]*?\$\$/g, (full) => maskToken(full));

  // 4. Protect Obsidian embeds ![[...]] and standard Markdown images ![alt](...)
  working = working.replace(/!\[\[[^[\]\r\n]+?\]\]/g, (full) => maskToken(full));
  working = working.replace(/!\[[^[\]\r\n]*\]\([^)\r\n]*\)/g, (full) => maskToken(full));

  let wikiLinksConverted = 0;
  let spaceLinksEncoded = 0;
  let cjkUrlBoundariesFixed = 0;

  // 5. Convert Obsidian WikiLinks [[target]], [[target|alias]], [[target\|alias]], [[#heading]]
  if (effective.enableWikiLinks && working.includes("[[")) {
    working = working.replace(/(?<![!\\])\[\[([^[\]\r\n]+?)\]\]/g, (full, inner: string) => {
      const pipeMatch = inner.match(/^([\s\S]+?)(?:\\?\|)([\s\S]*)$/);
      const rawTarget = (pipeMatch ? pipeMatch[1]! : inner).trim();
      const rawAlias = pipeMatch ? pipeMatch[2]!.trim() : "";

      if (!isPlausibleWikiLinkTarget(rawTarget)) {
        return full;
      }

      let label = rawAlias;
      if (!label) {
        if (rawTarget.startsWith("#")) {
          label = rawTarget.slice(1).trim() || rawTarget;
        } else if (rawTarget.includes("#")) {
          const [p, h] = rawTarget.split("#", 2);
          label = h ? `${p!.trim()} › ${h.trim()}` : rawTarget;
        } else {
          label = rawTarget;
        }
      }

      const encodedDest = encodeMarkdownLinkDestination(rawTarget);
      if (!encodedDest) return full;

      wikiLinksConverted += 1;
      return `[${escapeMarkdownLinkLabel(label)}](${encodedDest})`;
    });
  }

  // 6. Normalize standard Markdown links containing spaces:
  //    6a: [label](<dest with spaces>) -> [label](dest%20with%20spaces)
  if (effective.enableSpacePathLinks && working.includes("](")) {
    working = working.replace(
      /(?<!!)\[([^\r\n[\]]*(?:\[[^\r\n[\]]*\][^\r\n[\]]*)*)\]\(<([^<>\r\n]+)>\)/g,
      (full, label: string, dest: string) => {
        const trimmedDest = dest.trim();
        if (!trimmedDest || /^(?:javascript|data|vbscript):/i.test(trimmedDest)) {
          return full;
        }
        const encoded = encodeMarkdownLinkDestination(trimmedDest);
        if (encoded === `<${dest}>` || !encoded) return full;
        if (/\s/.test(trimmedDest)) {
          spaceLinksEncoded += 1;
        }
        return `[${label}](${encoded})`;
      },
    );

    // 6b: [label](dest with raw spaces or parens) -> [label](dest%20with%20raw%20spaces)
    working = working.replace(
      /(?<!!)\[([^\r\n[\]]*(?:\[[^\r\n[\]]*\][^\r\n[\]]*)*)\]\(((?:[^()\r\n]|\([^()\r\n]*\))+)\)/g,
      (full, label: string, dest: string) => {
        if (!looksLikeSpaceFileOrAnchorDestination(dest)) {
          return full;
        }
        const encoded = encodeMarkdownLinkDestination(dest);
        if (!encoded || encoded === dest) return full;
        spaceLinksEncoded += 1;
        return `[${label}](${encoded})`;
      },
    );
  }

  // 7. Protect bare http(s):// URLs adjacent to CJK/fullwidth punctuation or non-ASCII prefixes
  //    by wrapping them as standard CommonMark `<https://...>` autolinks before md4c parses them.
  if (effective.enableCjkUrlPunctuationBoundary && /https?:\/\//i.test(working)) {
    // Mask existing Markdown links [label](dest), existing <https?://...> autolinks, HTML comments/tags, and ref defs
    working = working.replace(
      /(?<!!)\[[^\r\n[\]]*(?:\[[^\r\n[\]]*\][^\r\n[\]]*)*\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g,
      (full) => maskToken(full),
    );
    working = working.replace(/<https?:\/\/[^\s<>]+>/gi, (full) => maskToken(full));
    working = working.replace(/<!--[\s\S]*?-->/g, (full) => maskToken(full));
    working = working.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?>/g, (full) =>
      maskToken(full),
    );
    working = working.replace(/^[ \t]{0,3}\[[^\r\n\]]+\]:[ \t]*\S+.*$/gm, (full) =>
      maskToken(full),
    );

    const bareHttpRe = new RegExp(CJK_SAFE_HTTP_URL_PATTERN, "gi");
    working = working.replace(bareHttpRe, (url: string, offset: number, whole: string) => {
      const prevChar = offset > 0 ? whole[offset - 1]! : "";
      if (prevChar && /[=:/?&%]/.test(prevChar)) {
        return url;
      }
      const nextChar = whole[offset + url.length] ?? "";
      const isMaskBoundary = prevChar === "\uE001";
      const hasCjkPrefix = !isMaskBoundary && prevChar !== "" && /[^\x00-\x7f]/.test(prevChar);
      const hasCjkSuffix = nextChar !== "" && CJK_URL_BOUNDARY_CHAR_RE.test(nextChar);
      if (!hasCjkPrefix && !hasCjkSuffix) {
        return url;
      }
      cjkUrlBoundariesFixed += 1;
      return `<${url}>`;
    });
  }

  // Restore masked regions. A mask can contain earlier masks (step 7 masks a whole link whose label
  // step 2 already masked as inline code; a badge image masked in step 4 sits inside a link), and
  // String.replace never rescans its own output, so restore recursively. An inner token always has a
  // smaller index than the mask holding it, so the depth cannot exceed masks.length.
  if (masks.length > 0) {
    const tokenPattern = `\uE000${maskTag}(\\d+)\uE001`;
    const restore = (text: string, depth: number): string =>
      text.replace(new RegExp(tokenPattern, "g"), (m, idxStr: string) => {
        const raw = masks[Number.parseInt(idxStr, 10)];
        return raw === undefined || depth >= masks.length ? m : restore(raw, depth + 1);
      });
    working = restore(working, 0);
  }

  return {
    text: working,
    wikiLinksConverted,
    spaceLinksEncoded,
    cjkUrlBoundariesFixed,
  };
}

export const DEFAULT_MARKDOWN_LINK_SAMPLE = [
  "- 原始转写留存：[[01 - Input/notes/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B]]",
  "- 概念互证：[[04 - Wiki/concepts/Pathless Path|Pathless Path]]",
  "- 章节锚点：[相关页面](#相关页面)",
].join("\n");

export const DEFAULT_MARKDOWN_LINK_SAMPLE_EN = [
  "- Concept WikiLink: [[04 - Wiki/concepts/Pathless Path|Pathless Path]]",
  "- Space path link: [Pathless Path.md](04 - Wiki/concepts/Pathless Path.md)",
  "- Section anchor: [Core Logic](#core-logic)",
].join("\n");

const MARKDOWN_DOC_PATH_RE = /\.(?:md|mdx|markdown)$/i;

export function isMarkdownDocumentPath(pathStr: string | null | undefined): boolean {
  if (!pathStr) return false;
  return MARKDOWN_DOC_PATH_RE.test(pathStr.trim());
}

/**
 * Decides whether a link with a `#L<n>` / `:<n>` line reference should open in Paseo's rendered
 * Markdown Preview (scrolling to the matching section/block) rather than forcing raw CodeMirror Source.
 * Code files and explicit `forceSourceMode` (e.g. Shift+Click) always jump straight to Source.
 */
export function shouldOpenMarkdownLineInPreview(
  pathStr: string | null | undefined,
  options?: {
    lineStart?: number;
    openMarkdownLineLinksInPreview?: boolean;
    forceSourceMode?: boolean;
  },
): boolean {
  if (!isMarkdownDocumentPath(pathStr)) return false;
  if (!options?.lineStart || options.lineStart < 1) return false;
  if (options.forceSourceMode) return false;
  return options.openMarkdownLineLinksInPreview !== false;
}

/**
 * Strips common Markdown inline syntax (WikiLinks, links, images, emphasis, code ticks, HTML tags)
 * into clean visible text for matching a source line against Paseo's rendered Markdown Preview DOM.
 */
export function stripMarkdownInlineSyntax(raw: string): string {
  if (!raw) return "";
  let s = raw;
  // Obsidian WikiLinks: [[path|alias]] -> alias, [[path#sec]] -> path / sec
  s = s.replace(/!?\[\[([^[\]\r\n]+)\]\]/g, (_m, inner: string) => {
    const pipeIdx = inner.search(/\\?\|/);
    if (pipeIdx >= 0) {
      return inner.slice(pipeIdx + (inner[pipeIdx] === "\\" ? 2 : 1)).trim();
    }
    const hashIdx = inner.indexOf("#");
    const target = hashIdx >= 0 ? inner.slice(0, hashIdx) : inner;
    const base = target.split(/[\\/]/).pop() ?? target;
    return base.replace(/\.(?:md|mdx|markdown)$/i, "").trim();
  });
  // Markdown images ![alt](url) -> alt
  s = s.replace(/!\[([^\]]*)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g, "$1");
  // Markdown links [label](url) -> label
  s = s.replace(/\[([^\]]+)\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)/g, "$1");
  // Angle-bracket autolinks <https://...> -> https://...
  s = s.replace(/<(https?:\/\/[^>\s]+)>/gi, "$1");
  // HTML tags (<br>, <span>, etc.) -> space
  s = s.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?>/g, " ");
  // Inline code backticks
  s = s.replace(/`+([^`]+)`+/g, "$1");
  // Bold / italic / strikethrough wrappers
  s = s.replace(/(\*\*|__|~~)([\s\S]*?)\1/g, "$2");
  s = s.replace(/(^|[\s(（【「『])(?:\*|_)([^*\r\n_]+)(?:\*|_)(?=$|[\s.,;:!?()）】」』])/g, "$1$2");
  // Unescape markdown punctuation escapes (\|, \*, \_)
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1");
  return s.replace(/\s+/g, " ").trim();
}

function splitMarkdownTableCells(rawLine: string): string[] {
  const trimmed = rawLine.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Extracts concise plain-text probes from a single Markdown source line for DOM matching in Preview.
 */
export function extractMarkdownLineSearchFragments(
  rawLine: string,
  lineKind: MarkdownLineKind,
): { snippet: string | null; searchFragments: string[] } {
  if (!rawLine || !rawLine.trim()) {
    return { snippet: null, searchFragments: [] };
  }
  if (lineKind === "code-block") {
    const clean = rawLine.trim().replace(/\s+/g, " ");
    const frag = clean.slice(0, 96);
    return { snippet: frag || null, searchFragments: frag ? [frag] : [] };
  }
  if (lineKind === "table-row") {
    const cells = splitMarkdownTableCells(rawLine)
      .map((cell) => stripMarkdownInlineSyntax(cell))
      .filter((c) => c.length > 0);
    if (cells.length === 0) return { snippet: null, searchFragments: [] };
    const fragments: string[] = [];
    const seen = new Set<string>();
    const pushFrag = (val: string) => {
      const clipped = val.trim().slice(0, 88).trim();
      if (!clipped || seen.has(clipped)) return;
      seen.add(clipped);
      fragments.push(clipped);
    };
    // First cell (e.g. `F-003`, `E-009`, `T-001`) is usually the primary row key
    pushFrag(cells[0]!);
    // Longest descriptive cell gives unique disambiguation
    const sortedByLen = cells.slice().sort((a, b) => b.length - a.length);
    for (const c of sortedByLen.slice(0, 2)) {
      pushFrag(c);
      if (c.length > 44) {
        pushFrag(c.slice(0, 44));
      }
    }
    const snippet = cells.slice(0, 2).join(" · ").slice(0, 110);
    return { snippet: snippet || null, searchFragments: fragments };
  }
  if (lineKind === "frontmatter") {
    const m = rawLine.match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    const cleanVal = m?.[2] ? stripMarkdownInlineSyntax(m[2].replace(/^['"]|['"]$/g, "")) : stripMarkdownInlineSyntax(rawLine);
    const fragments = [m?.[1]?.trim(), cleanVal.slice(0, 80)].filter((x): x is string => Boolean(x));
    return {
      snippet: (m?.[1] ? `${m[1]}: ${cleanVal}` : cleanVal).slice(0, 110) || null,
      searchFragments: Array.from(new Set(fragments)),
    };
  }

  let body = rawLine.trim();
  if (lineKind === "heading") {
    body = body.replace(/^#{1,6}\s+/, "").replace(/\s+#+\s*$/, "");
  } else if (lineKind === "list-item") {
    body = body.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
  } else {
    body = body.replace(/^(?:>\s*)+/, "");
  }
  const clean = stripMarkdownInlineSyntax(body);
  if (!clean) return { snippet: null, searchFragments: [] };

  const fragments: string[] = [];
  const push = (v: string) => {
    const clipped = v.trim();
    if (clipped.length >= 2 && !fragments.includes(clipped)) {
      fragments.push(clipped);
    }
  };
  push(clean.slice(0, 96));
  if (clean.length > 48) {
    push(clean.slice(0, 48));
  }
  // If line starts with a bold label like `Role: 佛山酒店...`, also add the body after `:`
  const colonIdx = clean.search(/[:：]/);
  if (colonIdx > 0 && colonIdx < 32 && clean.length - colonIdx > 8) {
    push(clean.slice(colonIdx + 1).trim().slice(0, 72));
  }
  return {
    snippet: clean.slice(0, 110),
    searchFragments: fragments,
  };
}
