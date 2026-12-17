import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  type MarkdownLineAnchor,
  type MarkdownLineKind,
  extractMarkdownLineSearchFragments,
  isMarkdownDocumentPath,
  parseMarkdownLinkTarget,
  type resolveMarkdownLinkRpc,
  slugifyMarkdownHeading,
  stripMarkdownInlineSyntax,
} from "../shared/markdown-link-contracts";
import { describeSitePathWebMatch, inferWebUrlForSitePath } from "../shared/site-path-web-link";
import {
  listAllWorkspaceDirectories,
  resolveWorkspaceDirectory,
} from "./handlers";

const SKIP_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".turbo",
  ".expo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "Pods",
  ".run",
  ".smart-env",
  ".vector-index",
  ".gitnexus",
  ".obsidian",
  ".claude",
  ".agents",
  ".claudian",
  "graphify-out",
  "Library",
]);

interface CachedWorkspaceFileIndex {
  atMs: number;
  files: string[];
  dirMtimes: Array<{ dir: string; mtimeMs: number }>;
}

const workspaceFileIndexCache = new Map<string, CachedWorkspaceFileIndex>();
const inFlightWorkspaceIndexes = new Map<
  string,
  Promise<{ files: string[]; fromCache: boolean }>
>();
const WORKSPACE_INDEX_TTL_MS = 60_000;
const MAX_INDEXED_FILES = 50_000;

let indexMetrics = {
  walksStarted: 0,
  inFlightCoalesced: 0,
  cacheHits: 0,
  dirMtimeSkips: 0,
  walksByRoot: {} as Record<string, number>,
};

export function getMarkdownLinkIndexMetrics() {
  return {
    ...indexMetrics,
    walksByRoot: { ...indexMetrics.walksByRoot },
  };
}

export function clearMarkdownLinkIndexCache(rootDir?: string): void {
  if (!rootDir) {
    workspaceFileIndexCache.clear();
    inFlightWorkspaceIndexes.clear();
    indexMetrics = {
      walksStarted: 0,
      inFlightCoalesced: 0,
      cacheHits: 0,
      dirMtimeSkips: 0,
      walksByRoot: {},
    };
    return;
  }
  const normalizedRoot = path.normalize(rootDir);
  for (const key of workspaceFileIndexCache.keys()) {
    if (key.startsWith(`${normalizedRoot}::`)) {
      workspaceFileIndexCache.delete(key);
    }
  }
  for (const key of inFlightWorkspaceIndexes.keys()) {
    if (key.startsWith(`${normalizedRoot}::`)) {
      inFlightWorkspaceIndexes.delete(key);
    }
  }
}

async function anyDirMtimeChanged(
  dirMtimes: Array<{ dir: string; mtimeMs: number }>,
): Promise<boolean> {
  const CHUNK = 64;
  for (let i = 0; i < dirMtimes.length; i += CHUNK) {
    const slice = dirMtimes.slice(i, i + CHUNK);
    const changed = await Promise.all(
      slice.map(async (item) => {
        try {
          const st = await fs.stat(item.dir);
          return Math.abs(st.mtimeMs - item.mtimeMs) > 0.5;
        } catch {
          return true;
        }
      }),
    );
    if (changed.some(Boolean)) return true;
  }
  return false;
}

async function statSafe(candidate: string): Promise<{ isFile: boolean; isDirectory: boolean } | null> {
  try {
    const st = await fs.stat(candidate);
    return { isFile: st.isFile(), isDirectory: st.isDirectory() };
  } catch {
    return null;
  }
}

async function listWorkspaceFilesRecursive(
  rootDir: string,
  maxDepth = 6,
  includeDotDirs = false,
  forceRefresh = false,
): Promise<{ files: string[]; fromCache: boolean }> {
  const normalizedRoot = path.normalize(rootDir).replace(/[\\/]+$/, "") || "/";
  const homeNorm = path.normalize(os.homedir()).replace(/[\\/]+$/, "");
  // Never recursively walk the entire user home or filesystem root (slow, hits MAX_INDEXED_FILES, risks macOS TCC).
  if (normalizedRoot === "/" || normalizedRoot === homeNorm) {
    return { files: [], fromCache: false };
  }
  const cacheKey = `${normalizedRoot}::dot=${includeDotDirs ? 1 : 0}`;
  const now = Date.now();
  const cached = workspaceFileIndexCache.get(cacheKey);
  if (cached) {
    const age = now - cached.atMs;
    if (!forceRefresh && age < WORKSPACE_INDEX_TTL_MS) {
      indexMetrics.cacheHits += 1;
      return { files: cached.files, fromCache: true };
    }
    if (forceRefresh && age < WORKSPACE_INDEX_TTL_MS) {
      const stale = await anyDirMtimeChanged(cached.dirMtimes);
      if (!stale) {
        indexMetrics.dirMtimeSkips += 1;
        cached.atMs = Date.now();
        return { files: cached.files, fromCache: false };
      }
    }
  }

  const inflight = inFlightWorkspaceIndexes.get(cacheKey);
  if (inflight) {
    indexMetrics.inFlightCoalesced += 1;
    const res = await inflight;
    return { files: res.files, fromCache: false };
  }

  const walkPromise = (async (): Promise<{ files: string[]; fromCache: boolean }> => {
    indexMetrics.walksStarted += 1;
    indexMetrics.walksByRoot[normalizedRoot] = (indexMetrics.walksByRoot[normalizedRoot] ?? 0) + 1;
    const files: string[] = [];
    const dirMtimes: Array<{ dir: string; mtimeMs: number }> = [];
    const visitedRealDirs = new Set<string>();
    const visitedRawDirs = new Set<string>([normalizedRoot]);
    try {
      visitedRealDirs.add(await fs.realpath(normalizedRoot));
    } catch {
      visitedRealDirs.add(normalizedRoot);
    }

    const queue: Array<{ dir: string; depth: number }> = [{ dir: normalizedRoot, depth: 0 }];
    while (queue.length > 0 && files.length < MAX_INDEXED_FILES) {
      const { dir, depth } = queue.shift()!;
      if (depth > maxDepth) continue;
      let entries;
      try {
        const stDir = await fs.stat(dir);
        dirMtimes.push({ dir, mtimeMs: stDir.mtimeMs });
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (files.length >= MAX_INDEXED_FILES) break;
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        if (!includeDotDirs && entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          visitedRawDirs.add(full);
          if (depth + 1 <= maxDepth) {
            queue.push({ dir: full, depth: depth + 1 });
          }
        } else if (entry.isSymbolicLink()) {
          const st = await statSafe(full);
          if (st?.isDirectory) {
            if (depth + 1 <= maxDepth) {
              try {
                const real = await fs.realpath(full);
                if (!visitedRealDirs.has(real) && !visitedRawDirs.has(real)) {
                  visitedRealDirs.add(real);
                  queue.push({ dir: full, depth: depth + 1 });
                }
              } catch {
                // ignore broken symlink
              }
            }
          } else if (st?.isFile) {
            files.push(full);
          }
        } else if (entry.isFile()) {
          files.push(full);
        }
      }
    }

    workspaceFileIndexCache.set(cacheKey, { atMs: Date.now(), files, dirMtimes });
    return { files, fromCache: false };
  })().finally(() => {
    if (inFlightWorkspaceIndexes.get(cacheKey) === walkPromise) {
      inFlightWorkspaceIndexes.delete(cacheKey);
    }
  });

  inFlightWorkspaceIndexes.set(cacheKey, walkPromise);
  return walkPromise;
}

export async function findMarkdownHeadingLine(
  filePath: string,
  headingAnchor: string,
): Promise<number | undefined> {
  const targetSlug = slugifyMarkdownHeading(headingAnchor);
  const rawTrimmed = headingAnchor.replace(/^#+/, "").trim().toLowerCase();
  if (!targetSlug && !rawTrimmed) return undefined;
  const hasExplicitDupSuffix = /-\d+$/.test(targetSlug);

  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size > 1_048_576) return undefined;
    const content = await fs.readFile(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    let inFence = false;
    let fenceMarker = "";
    let fuzzyLine: number | undefined;
    const seenSlugs = new Map<string, number>();

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceMatch) {
        const marker = fenceMatch[1]![0]!;
        if (!inFence) {
          inFence = true;
          fenceMarker = marker;
        } else if (marker === fenceMarker) {
          inFence = false;
          fenceMarker = "";
        }
        continue;
      }
      if (inFence) continue;

      const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/);
      if (!headingMatch) continue;
      const headingText = headingMatch[1]!.trim();
      const baseSlug = slugifyMarkdownHeading(headingText);
      const prevCount = baseSlug ? seenSlugs.get(baseSlug) : undefined;
      const nextCount = prevCount === undefined ? 0 : prevCount + 1;
      if (baseSlug) {
        seenSlugs.set(baseSlug, nextCount);
      }
      const effectiveSlug = baseSlug && nextCount > 0 ? `${baseSlug}-${nextCount}` : baseSlug;

      if (
        (!hasExplicitDupSuffix && headingText.toLowerCase() === rawTrimmed) ||
        (targetSlug && effectiveSlug === targetSlug)
      ) {
        return i + 1;
      }
      if (
        !hasExplicitDupSuffix &&
        fuzzyLine === undefined &&
        targetSlug &&
        baseSlug &&
        (baseSlug.includes(targetSlug) || targetSlug.includes(baseSlug))
      ) {
        fuzzyLine = i + 1;
      }
    }
    return fuzzyLine;
  } catch {
    return undefined;
  }
}

const TABLE_SEPARATOR_LINE_RE = /^\s*\|?[\s:-]+(?:\|[\s:-]+)+\|?\s*$/;
const HORIZONTAL_RULE_LINE_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;

function classifyMarkdownBodyLine(rawLine: string, inFence: boolean): MarkdownLineKind {
  const trimmed = rawLine.trim();
  if (!trimmed) return "empty";
  if (inFence) return "code-block";
  if (/^\s{0,3}#{1,6}\s+.+/.test(rawLine)) return "heading";
  if (/^\s*\|.+\|\s*$/.test(rawLine) || (trimmed.includes("|") && !trimmed.startsWith(">") && trimmed.split("|").length >= 3)) {
    return "table-row";
  }
  if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(rawLine)) return "list-item";
  return "paragraph";
}

function isSkippableAnchorLine(rawLine: string, inFence: boolean): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  if (/^\s*(`{3,}|~{3,})/.test(rawLine)) return true;
  if (!inFence && (TABLE_SEPARATOR_LINE_RE.test(rawLine) || HORIZONTAL_RULE_LINE_RE.test(rawLine))) {
    return true;
  }
  return false;
}

/**
 * Pure line-to-preview-anchor extractor for Markdown documents.
 * Maps a 1-based `#L<start>[-L<end>]` range to its rendered Preview target: YAML frontmatter key,
 * enclosing heading (with duplicate-heading occurrence index), line kind, plain-text search probes,
 * and normalized body ratio fallback.
 */
export function resolveMarkdownLineContextFromText(
  content: string,
  lineStart: number,
  lineEnd?: number,
): MarkdownLineAnchor | null {
  if (!Number.isFinite(lineStart) || lineStart < 1) return null;
  const lines = content.split(/\r?\n/);
  const totalLines = Math.max(1, lines.length);
  const clampedStart = Math.min(Math.max(1, Math.floor(lineStart)), totalLines);
  const clampedEnd =
    lineEnd !== undefined && Number.isFinite(lineEnd) && lineEnd >= clampedStart
      ? Math.min(Math.floor(lineEnd), totalLines)
      : undefined;

  // Detect optional leading YAML frontmatter (`---\n...\n---`)
  let frontMatterEndLine = 0;
  if (lines.length >= 3 && /^\uFEFF?---[ \t]*$/.test(lines[0] ?? "")) {
    for (let i = 1; i < lines.length; i += 1) {
      if (/^---[ \t]*$/.test(lines[i] ?? "")) {
        frontMatterEndLine = i + 1;
        break;
      }
    }
  }

  if (frontMatterEndLine > 0 && clampedStart <= frontMatterEndLine) {
    let frontMatterKey: string | null = null;
    for (let i = Math.min(clampedStart - 1, frontMatterEndLine - 2); i >= 1; i -= 1) {
      const m = (lines[i] ?? "").match(/^([A-Za-z0-9_.-]+)\s*:/);
      if (m?.[1]) {
        frontMatterKey = m[1].trim();
        break;
      }
    }
    const targetRaw = lines[clampedStart - 1] ?? "";
    const { snippet, searchFragments } = extractMarkdownLineSearchFragments(targetRaw, "frontmatter");
    return {
      lineStart: clampedStart,
      ...(clampedEnd !== undefined ? { lineEnd: clampedEnd } : {}),
      resolvedLine: clampedStart,
      lineKind: "frontmatter",
      sectionHeading: null,
      sectionHeadingOccurrence: 0,
      snippet: snippet ?? frontMatterKey,
      searchFragments:
        frontMatterKey && !searchFragments.includes(frontMatterKey)
          ? [frontMatterKey, ...searchFragments]
          : searchFragments,
      frontMatterKey,
      bodyLineRatio: 0,
      totalLines,
    };
  }

  // Track fenced state & enclosing heading for every line in the Markdown body
  const inFenceAt: boolean[] = new Array(totalLines).fill(false);
  const headingBefore: Array<{ text: string; occurrence: number } | null> = new Array(totalLines).fill(null);
  const seenSlugs = new Map<string, number>();
  let inFence = false;
  let fenceMarker = "";
  let currentHeading: { text: string; occurrence: number } | null = null;

  for (let i = frontMatterEndLine; i < totalLines; i += 1) {
    const raw = lines[i] ?? "";
    const fenceMatch = raw.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      inFenceAt[i] = true;
      headingBefore[i] = currentHeading;
      continue;
    }
    inFenceAt[i] = inFence;
    if (!inFence) {
      const hMatch = raw.match(/^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/);
      if (hMatch?.[1]) {
        const cleanHeading = stripMarkdownInlineSyntax(hMatch[1].trim()) || hMatch[1].trim();
        const slug = slugifyMarkdownHeading(cleanHeading);
        const prevCount = slug ? seenSlugs.get(slug) : undefined;
        const occurrence = prevCount === undefined ? 0 : prevCount + 1;
        if (slug) seenSlugs.set(slug, occurrence);
        currentHeading = { text: cleanHeading, occurrence };
      }
    }
    headingBefore[i] = currentHeading;
  }

  // Pick the best non-empty content line starting at clampedStart (handles blank-leading ranges like #L1021-L1028)
  let resolvedIdx = clampedStart - 1;
  if (isSkippableAnchorLine(lines[resolvedIdx] ?? "", inFenceAt[resolvedIdx] ?? false)) {
    const forwardMax = Math.min(totalLines - 1, Math.max((clampedEnd ?? clampedStart) - 1, resolvedIdx + 4));
    let foundIdx = -1;
    for (let i = resolvedIdx + 1; i <= forwardMax; i += 1) {
      if (!isSkippableAnchorLine(lines[i] ?? "", inFenceAt[i] ?? false)) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx < 0) {
      const backwardMin = Math.max(frontMatterEndLine, resolvedIdx - 3);
      for (let i = resolvedIdx - 1; i >= backwardMin; i -= 1) {
        if (!isSkippableAnchorLine(lines[i] ?? "", inFenceAt[i] ?? false)) {
          foundIdx = i;
          break;
        }
      }
    }
    if (foundIdx >= 0) {
      resolvedIdx = foundIdx;
    }
  }

  const rawResolved = lines[resolvedIdx] ?? "";
  const lineKind = classifyMarkdownBodyLine(rawResolved, inFenceAt[resolvedIdx] ?? false);
  const { snippet, searchFragments } = extractMarkdownLineSearchFragments(rawResolved, lineKind);
  const headingMeta = headingBefore[resolvedIdx] ?? null;
  const bodyLines = Math.max(1, totalLines - frontMatterEndLine);
  const bodyLineRatio = Math.max(
    0,
    Math.min(1, Number(((resolvedIdx - frontMatterEndLine) / bodyLines).toFixed(4))),
  );

  return {
    lineStart: clampedStart,
    ...(clampedEnd !== undefined ? { lineEnd: clampedEnd } : {}),
    resolvedLine: resolvedIdx + 1,
    lineKind,
    sectionHeading: headingMeta?.text ?? null,
    sectionHeadingOccurrence: headingMeta?.occurrence ?? 0,
    snippet,
    searchFragments,
    frontMatterKey: null,
    bodyLineRatio,
    totalLines,
  };
}

export async function resolveMarkdownLineContext(
  filePath: string,
  lineStart: number,
  lineEnd?: number,
): Promise<MarkdownLineAnchor | null> {
  if (!Number.isFinite(lineStart) || lineStart < 1) return null;
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size > 2_097_152) return null;
    const content = await fs.readFile(filePath, "utf8");
    return resolveMarkdownLineContextFromText(content, lineStart, lineEnd);
  } catch {
    return null;
  }
}

function scoreCandidateProximity(
  candidateAbs: string,
  referenceDir: string | null,
  rootDir: string,
  rawQueryClean: string,
): number {
  const normCand = candidateAbs.replace(/\\/g, "/");
  let score = 0;

  // Prefer exact case match on trailing path / basename
  const trimmedQuery = rawQueryClean.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    trimmedQuery &&
    (normCand.endsWith(`/${trimmedQuery}`) ||
      normCand.endsWith(`/${trimmedQuery}.md`) ||
      normCand.endsWith(`/${trimmedQuery}.mdx`))
  ) {
    score -= 200;
  }

  // Prefer longest shared directory prefix & shortest relative hop distance to source document
  if (referenceDir) {
    const candDirSegs = path.dirname(normCand).split("/").filter(Boolean);
    const refDirSegs = referenceDir.replace(/\\/g, "/").split("/").filter(Boolean);
    let shared = 0;
    const minLen = Math.min(candDirSegs.length, refDirSegs.length);
    while (shared < minLen && candDirSegs[shared] === refDirSegs[shared]) {
      shared += 1;
    }
    const hopDistance = (refDirSegs.length - shared) + (candDirSegs.length - shared);
    score += hopDistance * 25 - shared * 40;
  } else if (rootDir) {
    const rel = computeWorkspaceRelative(candidateAbs, rootDir);
    if (rel) {
      const depth = rel.split("/").length;
      score += depth * 15;
    }
  }

  return score;
}

function expandTildePath(p: string, homeDir: string): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

function computeWorkspaceRelative(resolvedPath: string, workspaceRoot: string): string | null {
  if (!workspaceRoot) return null;
  const normFile = path.normalize(resolvedPath);
  const normRoot = path.normalize(workspaceRoot).replace(/[\\/]+$/, "");
  if (normFile === normRoot) return ".";
  const prefix = `${normRoot}${path.sep}`;
  if (normFile.startsWith(prefix)) {
    return normFile.slice(prefix.length).replace(/\\/g, "/");
  }
  return null;
}

async function canonicalizeInsideWorkspace(
  absPath: string,
  workspaceRoot: string,
): Promise<string> {
  if (!workspaceRoot || computeWorkspaceRelative(absPath, workspaceRoot) !== null) {
    return absPath;
  }
  try {
    const [realTarget, realRoot] = await Promise.all([
      fs.realpath(absPath),
      fs.realpath(workspaceRoot),
    ]);
    const rel = computeWorkspaceRelative(realTarget, realRoot);
    if (rel && rel !== ".") {
      const mapped = path.join(workspaceRoot, rel);
      const st = await statSafe(mapped);
      if (st?.isFile || st?.isDirectory) {
        return path.normalize(mapped);
      }
    }
  } catch {
    // Keep original absPath
  }
  return absPath;
}

export async function handleResolveMarkdownLink(
  input: RpcInput<typeof resolveMarkdownLinkRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof resolveMarkdownLinkRpc>> {
  const homeDir = os.homedir();
  const allowExtensionlessMd = input.allowExtensionlessMd !== false;
  const parsed = parseMarkdownLinkTarget(input.rawLink);

  if (!input.rawLink.trim()) {
    return {
      ok: false,
      kind: "not-found",
      rawLink: input.rawLink,
      resolvedPath: null,
      workspaceRelativePath: null,
      headingAnchor: null,
      headingSlug: null,
      matchedStrategy: "empty",
      homeDir,
      checkedCandidates: [],
      message: "Empty Markdown link target",
    };
  }

  if (parsed.kind === "external") {
    return {
      ok: true,
      kind: "external",
      rawLink: input.rawLink,
      resolvedPath: null,
      workspaceRelativePath: null,
      headingAnchor: null,
      headingSlug: null,
      matchedStrategy: "external-scheme",
      homeDir,
      checkedCandidates: [],
      message: `External URI: ${parsed.cleanPath}`,
    };
  }

  const workspaceRoot =
    input.workspaceId || input.workspaceRoot || input.sourceFilePath
      ? await resolveWorkspaceDirectory(
          context,
          input.workspaceId,
          input.workspaceRoot,
        )
      : homeDir;

  // Resolve effective base directory of the Markdown document being viewed (if any)
  let effectiveRelativeBase: string | null = null;
  if (input.relativePathBase && input.relativePathBase.trim()) {
    const rawBase = expandTildePath(input.relativePathBase.trim(), homeDir);
    effectiveRelativeBase = path.isAbsolute(rawBase)
      ? path.normalize(rawBase)
      : path.resolve(workspaceRoot, rawBase);
  } else if (input.sourceFilePath && input.sourceFilePath.trim()) {
    const rawSrc = expandTildePath(input.sourceFilePath.trim(), homeDir);
    const absSrc = path.isAbsolute(rawSrc) ? rawSrc : path.resolve(workspaceRoot, rawSrc);
    effectiveRelativeBase = path.dirname(absSrc);
  }

  // Pure in-document #heading anchor
  if (parsed.kind === "anchor") {
    let sourceAbs: string | null = null;
    if (input.sourceFilePath && input.sourceFilePath.trim()) {
      const rawSrc = expandTildePath(input.sourceFilePath.trim(), homeDir);
      sourceAbs = path.isAbsolute(rawSrc) ? path.normalize(rawSrc) : path.resolve(workspaceRoot, rawSrc);
    }
    const headingLine =
      sourceAbs && parsed.headingAnchor
        ? await findMarkdownHeadingLine(sourceAbs, parsed.headingAnchor)
        : undefined;
    const lineAnchor =
      sourceAbs && isMarkdownDocumentPath(sourceAbs) && parsed.lineStart !== undefined
        ? await resolveMarkdownLineContext(sourceAbs, parsed.lineStart, parsed.lineEnd)
        : null;
    return {
      ok: true,
      kind: "anchor",
      rawLink: input.rawLink,
      resolvedPath: sourceAbs,
      workspaceRelativePath: sourceAbs ? computeWorkspaceRelative(sourceAbs, workspaceRoot) : null,
      lineStart: parsed.lineStart,
      lineEnd: parsed.lineEnd,
      lineAnchor,
      headingLine,
      headingAnchor: parsed.headingAnchor,
      headingSlug: parsed.headingSlug,
      matchedStrategy: "in-document-anchor",
      homeDir,
      checkedCandidates: sourceAbs ? [sourceAbs] : [],
      message: parsed.headingAnchor
        ? `In-document heading #${parsed.headingAnchor}${headingLine ? ` (line ${headingLine})` : ""}`
        : lineAnchor?.sectionHeading
          ? `In-document line L${parsed.lineStart} (${lineAnchor.sectionHeading})`
          : `In-document line anchor`,
    };
  }

  const checkedCandidates: string[] = [];
  let firstExistingDirectory: { absPath: string; strategy: string } | null = null;

  const probeCandidate = async (
    baseAbsPath: string,
    strategy: string,
  ): Promise<{ absPath: string; kind: "file" | "directory"; strategy: string } | null> => {
    const norm = path.normalize(baseAbsPath);
    if (!checkedCandidates.includes(norm)) {
      checkedCandidates.push(norm);
    }
    const st = await statSafe(norm);
    if (st?.isFile) {
      return { absPath: norm, kind: "file", strategy };
    }
    if (st?.isDirectory) {
      // Check markdown directory index files before falling back to directory open
      if (allowExtensionlessMd) {
        for (const indexName of ["index.md", "README.md"]) {
          const idxCandidate = path.join(norm, indexName);
          if (!checkedCandidates.includes(idxCandidate)) {
            checkedCandidates.push(idxCandidate);
          }
          const idxStat = await statSafe(idxCandidate);
          if (idxStat?.isFile) {
            return { absPath: idxCandidate, kind: "file", strategy: `${strategy}-index` };
          }
        }
      }
      if (!firstExistingDirectory) {
        firstExistingDirectory = { absPath: norm, strategy };
      }
    }

    const hasExt = path.extname(norm).length > 0;
    if (allowExtensionlessMd && !hasExt) {
      for (const ext of [".md", ".mdx", ".markdown"]) {
        const withExt = `${norm}${ext}`;
        if (!checkedCandidates.includes(withExt)) {
          checkedCandidates.push(withExt);
        }
        const extStat = await statSafe(withExt);
        if (extStat?.isFile) {
          return { absPath: withExt, kind: "file", strategy: `${strategy}-ext` };
        }
      }
    }
    return null;
  };

  const expandedTarget = expandTildePath(parsed.cleanPath, homeDir);
  let winner: { absPath: string; kind: "file" | "directory"; strategy: string } | null = null;
  const fallbackVaultRoots: string[] = [];

  // 1. Absolute / file:// / ~/ expanded path
  if (path.isAbsolute(expandedTarget)) {
    winner = await probeCandidate(expandedTarget, parsed.isTildePath ? "tilde-home" : "absolute");
    // If an LLM emitted an in-workspace absolute/file:// link with a wrong/omitted subfolder (e.g. root/Pathless Path.md),
    // fall back to the workspace suffix/basename index so moved or nested vault notes still resolve.
    if (!winner && workspaceRoot) {
      const relInsideWs = computeWorkspaceRelative(expandedTarget, workspaceRoot);
      const fallbackQuery = (relInsideWs && relInsideWs !== "." ? relInsideWs : path.basename(expandedTarget))
        .replace(/\\/g, "/")
        .toLowerCase();
      if (fallbackQuery) {
        const includeDotDirs = fallbackQuery.startsWith(".") || fallbackQuery.includes("/.");
        const hasExt = path.extname(fallbackQuery).length > 0;
        const baseLowerQuery = path.basename(fallbackQuery);
        const suffixTargets =
          allowExtensionlessMd && !hasExt
            ? [`/${fallbackQuery}`, `/${fallbackQuery}.md`, `/${fallbackQuery}.mdx`]
            : [`/${fallbackQuery}`];
        const baseTargets =
          allowExtensionlessMd && !hasExt
            ? [baseLowerQuery, `${baseLowerQuery}.md`, `${baseLowerQuery}.mdx`]
            : [baseLowerQuery];
        const findMovedCandidates = (allFiles: string[]): string[] => {
          const suffixHits = allFiles.filter((f) => {
            const lower = f.replace(/\\/g, "/").toLowerCase();
            return suffixTargets.some((suf) => lower.endsWith(suf));
          });
          return suffixHits.length > 0
            ? suffixHits
            : allFiles.filter((f) => baseTargets.includes(path.basename(f).toLowerCase()));
        };

        let idx = await listWorkspaceFilesRecursive(workspaceRoot, 6, includeDotDirs);
        let candidates = findMovedCandidates(idx.files);
        if (candidates.length === 0 && idx.fromCache) {
          idx = await listWorkspaceFilesRecursive(workspaceRoot, 6, includeDotDirs, true);
          candidates = findMovedCandidates(idx.files);
        }
        if (candidates.length > 0) {
          candidates.sort(
            (a, b) =>
              scoreCandidateProximity(a, effectiveRelativeBase, workspaceRoot, fallbackQuery) -
                scoreCandidateProximity(b, effectiveRelativeBase, workspaceRoot, fallbackQuery) ||
              a.localeCompare(b),
          );
          winner = {
            absPath: candidates[0]!,
            kind: "file",
            strategy: "workspace-moved-fallback",
          };
        }
      }
    }
  } else {
    // 2. Relative to current Markdown document's directory (handles ./sibling.md, ../concepts/foo, etc.)
    if (effectiveRelativeBase) {
      winner = await probeCandidate(
        path.resolve(effectiveRelativeBase, expandedTarget),
        parsed.isExplicitRelative ? "explicit-relative-doc" : "document-dir",
      );
    }

    // 3. Relative to workspaceRoot (handles Obsidian / Wiki root paths like `01 - Input/notes/...` from inside `04 - Wiki/sources/...`)
    if (!winner && workspaceRoot) {
      winner = await probeCandidate(path.resolve(workspaceRoot, expandedTarget), "workspace-root");
    }

    // 4. Sibling vault roots (sibling directories with VAULT.md or PASEO_MARKDOWN_EXTRA_ROOTS),
    // global memory-vault, and other active Paseo workspaces (when not explicit ./ or ../)
    if (!parsed.isExplicitRelative) {
      const siblingVaultRoots: string[] = [];
      const seenExtraRoots = new Set<string>();
      const addExtraVaultRoot = (candidateDir: string) => {
        const resolvedDir = path.resolve(candidateDir);
        if (!resolvedDir || resolvedDir === workspaceRoot || seenExtraRoots.has(resolvedDir)) return;
        seenExtraRoots.add(resolvedDir);
        siblingVaultRoots.push(resolvedDir);
      };

      if (workspaceRoot) {
        const parentRoot = path.dirname(workspaceRoot);
        if (parentRoot && parentRoot !== workspaceRoot && parentRoot !== "/") {
          if (!winner) {
            winner = await probeCandidate(path.resolve(parentRoot, expandedTarget), "parent-root");
          }
          try {
            const entries = await fs.readdir(parentRoot, { withFileTypes: true });
            const sortedNames = entries
              .map((ent) => ent.name)
              .filter((name) => name && !name.startsWith("."))
              .sort();
            for (const name of sortedNames) {
              const candidateDir = path.join(parentRoot, name);
              if (candidateDir === workspaceRoot) continue;
              const vaultMarker = await statSafe(path.join(candidateDir, "VAULT.md"));
              if (vaultMarker?.isFile) {
                addExtraVaultRoot(candidateDir);
              }
            }
          } catch {
            // Ignore unreadable parent directories
          }
        }
      }

      const envExtraRootsRaw = process.env.PASEO_MARKDOWN_EXTRA_ROOTS ?? "";
      if (envExtraRootsRaw.trim()) {
        for (const rawPart of envExtraRootsRaw.split(path.delimiter)) {
          const trimmed = rawPart.trim();
          if (!trimmed) continue;
          const expandedRoot =
            trimmed === "~"
              ? homeDir
              : trimmed.startsWith("~/")
                ? path.join(homeDir, trimmed.slice(2))
                : trimmed;
          const rootStat = await statSafe(expandedRoot);
          if (rootStat?.isDirectory) {
            addExtraVaultRoot(expandedRoot);
          }
        }
      }

      for (const extraRoot of siblingVaultRoots) {
        fallbackVaultRoots.push(extraRoot);
        if (!winner) {
          winner = await probeCandidate(
            path.resolve(extraRoot, expandedTarget),
            "sibling-vault",
          );
        }
      }

      const globalMemoryVault = path.join(homeDir, ".gemini", "memory-vault");
      if (globalMemoryVault !== workspaceRoot) {
        const mvStat = await statSafe(globalMemoryVault);
        if (mvStat?.isDirectory) {
          let coveredByWorkspace = false;
          const normHome = path.normalize(homeDir).replace(/[\\/]+$/, "");
          const normWs = workspaceRoot ? path.normalize(workspaceRoot).replace(/[\\/]+$/, "") : "";
          if (workspaceRoot && normWs !== normHome && normWs !== "/") {
            try {
              const [realMv, realWs] = await Promise.all([
                fs.realpath(globalMemoryVault),
                fs.realpath(workspaceRoot),
              ]);
              if (realMv === realWs || realMv.startsWith(`${realWs}${path.sep}`)) {
                coveredByWorkspace = true;
              }
            } catch {
              // Keep fallbackVaultRoots behavior on realpath errors
            }
          }
          if (!coveredByWorkspace) {
            fallbackVaultRoots.push(globalMemoryVault);
          }
          if (!winner) {
            winner = await probeCandidate(
              path.resolve(globalMemoryVault, expandedTarget),
              "memory-vault",
            );
          }
        }
      }

      if (!winner && workspaceRoot) {
        const extraRoots = await listAllWorkspaceDirectories(context, workspaceRoot);
        for (const extraRoot of extraRoots) {
          if (extraRoot === workspaceRoot) continue;
          winner = await probeCandidate(path.resolve(extraRoot, expandedTarget), "other-workspace");
          if (winner) break;
        }
      }
    }

    // 5. Workspace & vault recursive suffix / basename index ranked by proximity to sourceFilePath
    if (!winner && !parsed.isExplicitRelative) {
      const rawQueryClean = expandedTarget.replace(/\\/g, "/").replace(/^\/+/, "");
      const normQuery = rawQueryClean.toLowerCase();
      const isSubpathQuery = normQuery.includes("/");
      const includeDotDirs = normQuery.startsWith(".") || normQuery.includes("/.");
      const hasExt = path.extname(normQuery).length > 0;
      const suffixCandidates =
        allowExtensionlessMd && !hasExt
          ? [`/${normQuery}`, `/${normQuery}.md`, `/${normQuery}.mdx`]
          : [`/${normQuery}`];
      const baseTargets =
        allowExtensionlessMd && !hasExt
          ? [normQuery, `${normQuery}.md`, `${normQuery}.mdx`]
          : [normQuery];

      const searchRoots = [
        ...(workspaceRoot ? [{ root: workspaceRoot, prefix: "workspace" }] : []),
        ...fallbackVaultRoots.map((r) => ({ root: r, prefix: "vault" })),
      ];

      for (const { root, prefix } of searchRoots) {
        const findMatches = (allFiles: string[]): string[] => {
          if (isSubpathQuery) {
            return allFiles.filter((fileAbs) => {
              const normAbs = fileAbs.replace(/\\/g, "/").toLowerCase();
              return suffixCandidates.some((suf) => normAbs.endsWith(suf));
            });
          }
          return allFiles.filter((fileAbs) =>
            baseTargets.includes(path.basename(fileAbs).toLowerCase()),
          );
        };

        let idx = await listWorkspaceFilesRecursive(root, 6, includeDotDirs);
        let matches = findMatches(idx.files);
        if (matches.length === 0 && idx.fromCache) {
          idx = await listWorkspaceFilesRecursive(root, 6, includeDotDirs, true);
          matches = findMatches(idx.files);
        }
        if (matches.length > 0) {
          matches.sort(
            (a, b) =>
              scoreCandidateProximity(a, effectiveRelativeBase, root, rawQueryClean) -
                scoreCandidateProximity(b, effectiveRelativeBase, root, rawQueryClean) ||
              a.localeCompare(b),
          );
          winner = {
            absPath: matches[0]!,
            kind: "file",
            strategy: `${prefix}-${isSubpathQuery ? "suffix" : "basename"}`,
          };
          break;
        }
      }
    }
  }

  if (!winner && firstExistingDirectory) {
    const dirWinner = firstExistingDirectory as { absPath: string; strategy: string };
    winner = {
      absPath: dirWinner.absPath,
      kind: "directory",
      strategy: dirWinner.strategy,
    };
  }

  if (!winner && input.allowSitePathWeb !== false) {
    const web = inferWebUrlForSitePath(input.rawLink, {
      contextUrls: input.contextUrls,
      sameTurnContextUrls: input.sameTurnContextUrls,
      localRootExists: (segment) => existsSync(path.join(path.sep, segment)),
    });
    if (web) {
      return {
        ok: true,
        kind: "web",
        rawLink: input.rawLink,
        resolvedPath: null,
        webUrl: web.url,
        workspaceRelativePath: null,
        headingAnchor: null,
        headingSlug: null,
        matchedStrategy: `web-${web.strategy}${web.routeId ? `:${web.routeId}` : ""}`,
        homeDir,
        checkedCandidates: checkedCandidates.slice(0, 12),
        message: describeSitePathWebMatch(web),
      };
    }
  }

  if (!winner) {
    return {
      ok: false,
      kind: "not-found",
      rawLink: input.rawLink,
      resolvedPath: null,
      workspaceRelativePath: null,
      lineStart: parsed.lineStart,
      lineEnd: parsed.lineEnd,
      headingAnchor: parsed.headingAnchor,
      headingSlug: parsed.headingSlug,
      matchedStrategy: "not-found",
      homeDir,
      checkedCandidates: checkedCandidates.slice(0, 12),
      message: `No matching file found for "${parsed.cleanPath}"`,
    };
  }

  const canonicalAbsPath = await canonicalizeInsideWorkspace(winner.absPath, workspaceRoot);
  const isMarkdownFile = isMarkdownDocumentPath(canonicalAbsPath);
  const headingLine =
    winner.kind === "file" && isMarkdownFile && parsed.headingAnchor
      ? await findMarkdownHeadingLine(canonicalAbsPath, parsed.headingAnchor)
      : undefined;
  const lineAnchor =
    winner.kind === "file" && isMarkdownFile && parsed.lineStart !== undefined
      ? await resolveMarkdownLineContext(canonicalAbsPath, parsed.lineStart, parsed.lineEnd)
      : null;

  return {
    ok: true,
    kind: winner.kind,
    rawLink: input.rawLink,
    resolvedPath: canonicalAbsPath,
    workspaceRelativePath: computeWorkspaceRelative(canonicalAbsPath, workspaceRoot),
    lineStart: parsed.lineStart,
    lineEnd: parsed.lineEnd,
    lineAnchor,
    headingLine,
    headingAnchor: parsed.headingAnchor,
    headingSlug: parsed.headingSlug,
    matchedStrategy: winner.strategy,
    homeDir,
    checkedCandidates: checkedCandidates.slice(0, 12),
    message: `${canonicalAbsPath}${parsed.headingAnchor ? `#${parsed.headingAnchor}` : ""}${
      headingLine
        ? ` (line ${headingLine})`
        : parsed.lineStart
          ? `:L${parsed.lineStart}${lineAnchor?.sectionHeading ? ` (${lineAnchor.sectionHeading})` : ""}`
          : ""
    }`,
  };
}
