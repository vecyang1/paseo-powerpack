import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type ActionLogEntry,
  type FileMetadata,
  type ImportedWorkspaceItem,
  type OpenerTarget,
  type ProjectJumpCandidate,
  type QuickJumpAction,
  type SidebarDropBehavior,
  SUPPORTED_IMAGE_EXTENSIONS,
  WORKSPACE_LABEL_COLORS,
  type WorkspaceLabelColor,
  type WorkspaceLabelEntry,
  type archiveWorkspaceRpc,
  type toggleWorkspacePinRpc,
  type managePinPrefixRpc,
  type diagnosePathRpc,
  type importFolderWorkspaceRpc,
  type inspectFileRpc,
  type listWorkspaceMediaRpc,
  type manageWorkspaceLabelsRpc,
  type openFileTargetRpc,
  type quickJumpWorkspaceRpc,
  type readMarkdownSourceRpc,
  type recordActionLogRpc,
  type renameWorkspaceOrAgentRpc,
  type reorderMarkdownTableRpc,
  scoreProjectJumpQuery,
} from "../shared/contracts";
import {
  ARCHIVE_UNSUPPORTED_ERROR,
  classifyArchiveWorkspaceResponse,
  isWorkspaceNotFoundError,
} from "../shared/shortcut-ownership";
import {
  locateTargetMarkdownTable,
  parseMarkdownTables,
  reorderMarkdownTableInDocument,
} from "../shared/table-ast-utils";
import {
  applyPinPrefix,
  assertPinTitleBasePreserved,
  computePinSyncedTitle,
  detectPinTitleMismatches,
  hasPinPrefix,
  normalizePinPrefix,
  type PinTitleMismatchWorkspaceInput,
} from "../shared/pin-prefix";
import {
  AUDIO_EXTENSION_SET,
  MEDIA_EXTENSION_SET,
  VIDEO_EXTENSION_SET,
} from "../shared/media-player-contracts";
import {
  getAgentIndex,
  getAgentIndexTelemetry,
  invalidateAgentIndexCache,
  normalizeAgentWorkspaceKey,
  readJsonFileCached,
} from "./agent-index-cache";

const IMAGE_EXT_SET = new Set<string>(SUPPORTED_IMAGE_EXTENSIONS);
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".turbo",
  ".expo",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".DS_Store",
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

const WORKSPACE_LIST_CACHE_TTL_MS = 15_000;
const PROJECT_LIST_CACHE_TTL_MS = 15_000;

type WorkspaceListCacheEntry = {
  atMs: number;
  value: { entries: Array<{ id: string; workspaceDirectory?: string | null; [k: string]: unknown }> };
};

const workspaceListCacheByApi = new WeakMap<object, WorkspaceListCacheEntry>();
const workspaceListInFlightByApi = new WeakMap<
  object,
  Promise<{ entries: Array<{ id: string; workspaceDirectory?: string | null; [k: string]: unknown }> }>
>();

type ProjectListCacheEntry = {
  atMs: number;
  value: { projects?: Array<Record<string, unknown>> };
};

const projectListCacheByApi = new WeakMap<object, ProjectListCacheEntry>();
const projectListInFlightByApi = new WeakMap<object, Promise<{ projects?: Array<Record<string, unknown>> }>>();

export function invalidateWorkspaceListCache(context?: PluginHandlerContext): void {
  const wsApi = context?.paseo?.workspaces as unknown as object | undefined;
  if (wsApi) {
    workspaceListCacheByApi.delete(wsApi);
  }
  const projApi = context?.paseo?.projects as unknown as object | undefined;
  if (projApi) {
    projectListCacheByApi.delete(projApi);
  }
  cachedQuickJumpAgentsByWorkspace = null;
  invalidateAgentIndexCache();
}

export async function cachedListWorkspaces(
  context: PluginHandlerContext,
  options?: { forceRefresh?: boolean },
): Promise<{ entries: Array<{ id: string; workspaceDirectory?: string | null; [k: string]: unknown }> }> {
  const wsApi = context?.paseo?.workspaces as unknown as
    | { list?: () => Promise<{ entries?: Array<Record<string, unknown>> }> }
    | undefined;
  if (!wsApi || typeof wsApi.list !== "function") {
    return { entries: [] };
  }
  const forceRefresh = options?.forceRefresh === true;
  if (!forceRefresh) {
    const cached = workspaceListCacheByApi.get(wsApi);
    if (cached && Date.now() - cached.atMs < WORKSPACE_LIST_CACHE_TTL_MS) {
      return cached.value;
    }
    const inflight = workspaceListInFlightByApi.get(wsApi);
    if (inflight) {
      return inflight;
    }
  }
  const promise = wsApi
    .list()
    .then((res) => {
      const normalized = {
        entries: Array.isArray(res?.entries) ? (res.entries as Array<{ id: string; workspaceDirectory?: string | null; [k: string]: unknown }>) : [],
      };
      workspaceListCacheByApi.set(wsApi, { atMs: Date.now(), value: normalized });
      return normalized;
    })
    .finally(() => {
      if (workspaceListInFlightByApi.get(wsApi) === promise) {
        workspaceListInFlightByApi.delete(wsApi);
      }
    });
  workspaceListInFlightByApi.set(wsApi, promise);
  return promise;
}

async function cachedListProjects(
  context: PluginHandlerContext,
): Promise<{ projects?: Array<Record<string, unknown>> }> {
  const projApi = context?.paseo?.projects as unknown as
    | { list?: () => Promise<{ projects?: Array<Record<string, unknown>> }> }
    | undefined;
  if (!projApi || typeof projApi.list !== "function") {
    return { projects: [] };
  }
  const cached = projectListCacheByApi.get(projApi);
  if (cached && Date.now() - cached.atMs < PROJECT_LIST_CACHE_TTL_MS) {
    return cached.value;
  }
  const inflight = projectListInFlightByApi.get(projApi);
  if (inflight) {
    return inflight;
  }
  const promise = projApi
    .list()
    .then((res) => {
      const normalized = { projects: Array.isArray(res?.projects) ? res.projects : [] };
      projectListCacheByApi.set(projApi, { atMs: Date.now(), value: normalized });
      return normalized;
    })
    .finally(() => {
      if (projectListInFlightByApi.get(projApi) === promise) {
        projectListInFlightByApi.delete(projApi);
      }
    });
  projectListInFlightByApi.set(projApi, promise);
  return promise;
}

const recentActionLogs: ActionLogEntry[] = [];

function recordActionLog(entry: Omit<ActionLogEntry, "id" | "timestampIso">) {
  const full: ActionLogEntry = {
    id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestampIso: new Date().toISOString(),
    ...entry,
  };
  recentActionLogs.unshift(full);
  if (recentActionLogs.length > 30) {
    recentActionLogs.length = 30;
  }
  return full;
}

export function getRecentActionLogs(): ActionLogEntry[] {
  return [...recentActionLogs];
}

export async function handleRecordActionLog(
  input: RpcInput<typeof recordActionLogRpc>,
): Promise<RpcOutput<typeof recordActionLogRpc>> {
  const entry = recordActionLog({
    target: input.target,
    resolvedPath: input.resolvedPath,
    ok: input.ok,
    durationMs: input.durationMs ?? 0,
    message: input.message,
  });
  return {
    ok: true,
    entry,
    recentActions: getRecentActionLogs().slice(0, 8),
  };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

function formatRelativeTime(mtimeMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function decodeUriIfEncoded(raw: string): string {
  if (!raw || !raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%20/g, " ");
  }
}

function unwrapWikiLinkTarget(raw: string): string {
  const trimmed = raw.trim();
  const wiki = trimmed.match(/^\[\[([^[\]\r\n]+)\]\]$/);
  if (!wiki) return trimmed;
  const inner = wiki[1]!;
  const pipeIdx = inner.search(/\\?\|/);
  return (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
}

function expandHome(rawPath: string): string {
  const unwrapped = unwrapWikiLinkTarget(rawPath)
    .replace(/^<([\s\S]*)>$/, "$1")
    .replace(/^['"`]+|['"`]+$/g, "")
    .trim();
  if (unwrapped.startsWith("file://")) {
    try {
      const encoded = unwrapped.replace(/\s/g, "%20");
      return decodeUriIfEncoded(new URL(encoded).pathname);
    } catch {
      return decodeUriIfEncoded(unwrapped.slice("file://".length));
    }
  }
  const decoded = decodeUriIfEncoded(unwrapped);
  if (decoded === "~") return os.homedir();
  if (decoded.startsWith("~/")) return path.join(os.homedir(), decoded.slice(2));
  return decoded;
}

function stripLineSuffix(rawPath: string): string {
  const hashIdx = rawPath.indexOf("#");
  const withoutHash = decodeUriIfEncoded(hashIdx >= 0 ? rawPath.slice(0, hashIdx) : rawPath);
  const match = withoutHash.match(/^(.+?):(\d+)(?::\d+)?(?:-\d+)?$/);
  return match ? match[1] : withoutHash;
}

export async function resolveWorkspaceDirectory(
  context: PluginHandlerContext,
  workspaceId?: string,
  workspaceRoot?: string,
  projectName?: string,
): Promise<string> {
  if (workspaceRoot && workspaceRoot.trim().length > 0) {
    return expandHome(workspaceRoot);
  }
  const cleanWorkspaceId = workspaceId?.trim() || "";
  if (cleanWorkspaceId) {
    try {
      const handle = context.paseo.workspaces.ref(cleanWorkspaceId);
      if (handle?.directory) {
        return expandHome(handle.directory);
      }
      const current = handle?.current?.();
      if (current?.workspaceDirectory) {
        return expandHome(current.workspaceDirectory);
      }
    } catch {
      // Fallback to cached listing of workspaces
    }
  }
  try {
    const list = await cachedListWorkspaces(context);
    if (cleanWorkspaceId) {
      const matched = list.entries.find((w) => w.id === cleanWorkspaceId);
      if (matched?.workspaceDirectory) return expandHome(matched.workspaceDirectory);
    }
    if (projectName && projectName.trim()) {
      const cleanName = projectName.trim().toLowerCase();
      const matchedProj = list.entries.find((w) => {
        const rawProj = (w as { projectName?: string; name?: string }).projectName ?? w.name;
        return typeof rawProj === "string" && rawProj.toLowerCase() === cleanName && Boolean(w.workspaceDirectory);
      });
      if (matchedProj?.workspaceDirectory) return expandHome(matchedProj.workspaceDirectory);
    }
    if (!cleanWorkspaceId) {
      const firstWithDir = list.entries.find((w) => Boolean(w.workspaceDirectory));
      if (firstWithDir?.workspaceDirectory) return expandHome(firstWithDir.workspaceDirectory);
    }
  } catch {
    // Ignore
  }
  if (cleanWorkspaceId) {
    try {
      const handle = context.paseo.workspaces.ref(cleanWorkspaceId);
      const refreshed = await handle?.refresh?.();
      if (refreshed?.workspaceDirectory) {
        return expandHome(refreshed.workspaceDirectory);
      }
    } catch {
      // Ignore
    }
  }
  return os.homedir();
}

export async function listAllWorkspaceDirectories(
  context: PluginHandlerContext,
  primaryRoot?: string,
): Promise<string[]> {
  const roots: string[] = [];
  const pushRoot = (dir?: string | null) => {
    if (!dir || !dir.trim()) return;
    const normalized = path.normalize(expandHome(dir));
    if (!roots.includes(normalized)) roots.push(normalized);
  };
  if (primaryRoot) pushRoot(primaryRoot);
  try {
    const list = await cachedListWorkspaces(context);
    for (const entry of list.entries) {
      pushRoot(entry.workspaceDirectory);
    }
  } catch {
    // Ignore
  }
  return roots;
}

export function buildCandidatePaths(
  rawInput: string,
  workspaceRoot: string,
  extraRoots: string[] = [],
): string[] {
  const cleaned = stripLineSuffix(expandHome(rawInput));
  const candidates: string[] = [];
  const pushUnique = (p: string) => {
    const normalized = path.normalize(p);
    if (!candidates.includes(normalized)) candidates.push(normalized);
  };

  if (!cleaned || cleaned === ".") {
    pushUnique(workspaceRoot);
    return candidates;
  }

  const hasExplicitExt = path.extname(cleaned).length > 0;

  if (path.isAbsolute(cleaned)) {
    pushUnique(cleaned);
    if (!hasExplicitExt) {
      pushUnique(`${cleaned}.md`);
      pushUnique(`${cleaned}.mdx`);
    }
  } else {
    pushUnique(path.resolve(workspaceRoot, cleaned));
    if (!hasExplicitExt) {
      pushUnique(`${path.resolve(workspaceRoot, cleaned)}.md`);
      pushUnique(`${path.resolve(workspaceRoot, cleaned)}.mdx`);
    }
    for (const root of extraRoots) {
      pushUnique(path.resolve(root, cleaned));
      if (!hasExplicitExt) {
        pushUnique(`${path.resolve(root, cleaned)}.md`);
        pushUnique(`${path.resolve(root, cleaned)}.mdx`);
      }
    }
  }
  return candidates;
}

const BASENAME_CACHE_TTL_MS = 30_000;
const MAX_BASENAME_WALK_ENTRIES = 6_000;
const basenameMatchCache = new Map<string, { atMs: number; value: string | null }>();
const basenameMatchInFlight = new Map<string, Promise<string | null>>();

export function clearBasenameMatchCache(): void {
  basenameMatchCache.clear();
  basenameMatchInFlight.clear();
}

async function findMatchingFileByBasename(
  workspaceRoot: string,
  query: string,
  maxDepth = 5,
): Promise<string | null> {
  const normRoot = path.normalize(workspaceRoot).replace(/[\\/]+$/, "") || "/";
  const homeNorm = path.normalize(os.homedir()).replace(/[\\/]+$/, "");
  // Never recursively walk "/" or "$HOME" (causes 19s stalls + macOS TCC prompts on protected user folders).
  if (!workspaceRoot || normRoot === "/" || normRoot === homeNorm) {
    return null;
  }

  const targetLower = query.toLowerCase();
  const cacheKey = `${normRoot}::${maxDepth}::${targetLower}`;
  const now = Date.now();
  const cached = basenameMatchCache.get(cacheKey);
  if (cached && now - cached.atMs < BASENAME_CACHE_TTL_MS) {
    return cached.value;
  }
  const inflight = basenameMatchInFlight.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const walkPromise = (async (): Promise<string | null> => {
    const hasExt = path.extname(targetLower).length > 0;
    const targetMdLower = hasExt ? null : `${targetLower}.md`;
    const targetMdxLower = hasExt ? null : `${targetLower}.mdx`;
    let exactMatch: string | null = null;
    let exactMdMatch: string | null = null;
    let partialMatch: string | null = null;
    let visitedEntries = 0;

    async function walk(dir: string, depth: number): Promise<void> {
      if (depth > maxDepth || exactMatch || visitedEntries >= MAX_BASENAME_WALK_ENTRIES) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (exactMatch || visitedEntries >= MAX_BASENAME_WALK_ENTRIES) return;
        visitedEntries += 1;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        const nameLower = entry.name.toLowerCase();
        if (nameLower === targetLower) {
          exactMatch = fullPath;
          return;
        }
        if (!exactMdMatch && (nameLower === targetMdLower || nameLower === targetMdxLower)) {
          exactMdMatch = fullPath;
        }
        if (!partialMatch && nameLower.includes(targetLower)) {
          partialMatch = fullPath;
        }
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
        }
      }
    }

    await walk(normRoot, 0);
    const result = exactMatch ?? exactMdMatch ?? partialMatch;
    basenameMatchCache.set(cacheKey, { atMs: Date.now(), value: result });
    if (basenameMatchCache.size > 512) {
      const oldest = basenameMatchCache.keys().next().value;
      if (oldest) basenameMatchCache.delete(oldest);
    }
    return result;
  })().finally(() => {
    if (basenameMatchInFlight.get(cacheKey) === walkPromise) {
      basenameMatchInFlight.delete(cacheKey);
    }
  });

  basenameMatchInFlight.set(cacheKey, walkPromise);
  return walkPromise;
}

async function readImageDimensions(
  absPath: string,
  ext: string,
): Promise<{ width: number | null; height: number | null }> {
  if (!IMAGE_EXT_SET.has(ext) || ext === "svg") {
    return { width: null, height: null };
  }
  try {
    const { stdout } = await execCommand(
      "/usr/bin/sips",
      ["-g", "pixelWidth", "-g", "pixelHeight", absPath],
      { timeout: 2500 },
    );
    const wMatch = stdout.match(/pixelWidth:\s*(\d+)/);
    const hMatch = stdout.match(/pixelHeight:\s*(\d+)/);
    const width = wMatch ? parseInt(wMatch[1], 10) : null;
    const height = hMatch ? parseInt(hMatch[1], 10) : null;
    return {
      width: Number.isFinite(width) ? width : null,
      height: Number.isFinite(height) ? height : null,
    };
  } catch {
    return { width: null, height: null };
  }
}

export async function inspectSinglePath(
  absPath: string,
  workspaceRoot: string,
  includeDimensions = true,
): Promise<FileMetadata> {
  const normalized = path.normalize(absPath);
  const parentDir = path.dirname(normalized);
  const fileName = path.basename(normalized);
  const extRaw = path.extname(fileName).toLowerCase();
  const extension = extRaw.startsWith(".") ? extRaw.slice(1) : extRaw;
  const rel =
    workspaceRoot && normalized.startsWith(workspaceRoot)
      ? path.relative(workspaceRoot, normalized) || "."
      : normalized;

  try {
    const stat = await fs.stat(normalized);
    const isDirectory = stat.isDirectory();
    const dims =
      !isDirectory && includeDimensions
        ? await readImageDimensions(normalized, extension)
        : { width: null, height: null };

    return {
      exists: true,
      absolutePath: normalized,
      relativePath: rel,
      parentDir: isDirectory ? normalized : parentDir,
      fileName,
      extension,
      isDirectory,
      sizeBytes: stat.size,
      sizeFormatted: formatBytes(stat.size),
      modifiedIso: stat.mtime.toISOString(),
      modifiedRelative: formatRelativeTime(stat.mtimeMs),
      width: dims.width,
      height: dims.height,
      error: null,
    };
  } catch (err) {
    return {
      exists: false,
      absolutePath: normalized,
      relativePath: rel,
      parentDir,
      fileName,
      extension,
      isDirectory: false,
      sizeBytes: 0,
      sizeFormatted: "0 B",
      modifiedIso: "",
      modifiedRelative: "missing",
      width: null,
      height: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function resolveBestPath(
  rawInput: string,
  workspaceRoot: string,
  extraRoots: string[] = [],
): Promise<{ resolvedPath: string; candidates: string[]; metadata: FileMetadata }> {
  const allRoots = [workspaceRoot, ...extraRoots.filter((r) => r !== workspaceRoot)].filter(Boolean);
  const candidates = buildCandidatePaths(rawInput, workspaceRoot, extraRoots);
  for (const candidate of candidates) {
    const matchingRoot = allRoots.find((r) => candidate.startsWith(r)) ?? workspaceRoot;
    const meta = await inspectSinglePath(candidate, matchingRoot, true);
    if (meta.exists) {
      return { resolvedPath: candidate, candidates, metadata: meta };
    }
  }
  const cleaned = stripLineSuffix(expandHome(rawInput));
  const baseQuery = path.basename(cleaned);
  if (baseQuery && baseQuery !== ".") {
    for (const root of allRoots) {
      const found = await findMatchingFileByBasename(root, baseQuery);
      if (found) {
        candidates.push(found);
        const meta = await inspectSinglePath(found, root, true);
        if (meta.exists) {
          return { resolvedPath: found, candidates, metadata: meta };
        }
      }
    }
  }
  const fallback = candidates[0] ?? workspaceRoot;
  const fallbackMeta = await inspectSinglePath(fallback, workspaceRoot, false);
  return { resolvedPath: fallback, candidates, metadata: fallbackMeta };
}

export async function handleInspectFile(
  input: RpcInput<typeof inspectFileRpc>,
  context: PluginHandlerContext,
) {
  const workspaceRoot = await resolveWorkspaceDirectory(
    context,
    input.workspaceId,
    input.workspaceRoot,
  );
  const extraRoots = await listAllWorkspaceDirectories(context, workspaceRoot);
  const { metadata } = await resolveBestPath(input.path, workspaceRoot, extraRoots);
  return metadata;
}

async function openFolderCrossPlatform(folderPath: string): Promise<void> {
  if (process.platform === "darwin") {
    await execCommand("/usr/bin/open", [folderPath], { timeout: 5000 });
  } else if (process.platform === "win32") {
    await execCommand("explorer.exe", [folderPath], { timeout: 5000 });
  } else {
    await execCommand("xdg-open", [folderPath], { timeout: 5000 });
  }
}

async function openSystemDefaultCrossPlatform(targetPath: string): Promise<void> {
  if (process.platform === "darwin") {
    await execCommand("/usr/bin/open", [targetPath], { timeout: 5000 });
  } else if (process.platform === "win32") {
    await execCommand("cmd.exe", ["/c", "start", '""', targetPath], { timeout: 5000 }).catch(
      () => execCommand("explorer.exe", [targetPath], { timeout: 5000 }),
    );
  } else {
    await execCommand("xdg-open", [targetPath], { timeout: 5000 });
  }
}

async function revealPathCrossPlatform(targetPath: string, isDirectory: boolean, parentDir: string): Promise<void> {
  if (isDirectory) {
    await openFolderCrossPlatform(targetPath);
    return;
  }
  if (process.platform === "darwin") {
    await execCommand("/usr/bin/open", ["-R", targetPath], { timeout: 5000 });
  } else if (process.platform === "win32") {
    await execCommand("explorer.exe", [`/select,${targetPath}`], { timeout: 5000 });
  } else {
    await openFolderCrossPlatform(parentDir);
  }
}

export async function handleOpenFileTarget(
  input: RpcInput<typeof openFileTargetRpc>,
  context: PluginHandlerContext,
  options?: { dryRun?: boolean },
) {
  const startMs = Date.now();
  const workspaceRoot = await resolveWorkspaceDirectory(
    context,
    input.workspaceId,
    input.workspaceRoot,
    input.projectName,
  );
  const extraRoots = await listAllWorkspaceDirectories(context, workspaceRoot);
  const { resolvedPath, metadata } = await resolveBestPath(input.path, workspaceRoot, extraRoots);
  const target: OpenerTarget = input.target;
  const dryRun = options?.dryRun === true || process.env.PASEO_FINDER_DRY_RUN === "1";

  if (!metadata.exists) {
    // If file does not exist but parentDir exists, reveal parentDir on finder-folder or system-default
    const parentMeta = await inspectSinglePath(metadata.parentDir, workspaceRoot, false);
    if (
      parentMeta.exists &&
      (target === "finder-folder" || target === "finder-reveal" || target === "system-default")
    ) {
      if (!dryRun) {
        await openFolderCrossPlatform(metadata.parentDir);
      }
      const durationMs = Date.now() - startMs;
      const msg = `Target file missing; opened existing parent folder: ${metadata.parentDir}`;
      recordActionLog({
        target,
        resolvedPath: metadata.parentDir,
        ok: true,
        durationMs,
        message: msg,
      });
      return {
        ok: true,
        resolvedPath: metadata.parentDir,
        parentDir: metadata.parentDir,
        target,
        message: msg,
        durationMs,
      };
    }
    const durationMs = Date.now() - startMs;
    const msg = `Path does not exist: ${resolvedPath}`;
    recordActionLog({ target, resolvedPath, ok: false, durationMs, message: msg });
    return {
      ok: false,
      resolvedPath,
      parentDir: metadata.parentDir,
      target,
      message: msg,
      durationMs,
    };
  }

  try {
    if (!dryRun) {
      if (target === "finder-reveal") {
        await revealPathCrossPlatform(resolvedPath, metadata.isDirectory, metadata.parentDir);
      } else if (target === "finder-folder") {
        const folder = metadata.isDirectory ? resolvedPath : metadata.parentDir;
        await openFolderCrossPlatform(folder);
      } else if (target === "system-default") {
        if (metadata.isDirectory) {
          await openFolderCrossPlatform(resolvedPath);
        } else {
          await openSystemDefaultCrossPlatform(resolvedPath);
        }
      } else if (target === "system-preview") {
        if (process.platform === "darwin" && IMAGE_EXT_SET.has(metadata.extension)) {
          await execCommand("/usr/bin/open", ["-a", "Preview", resolvedPath], { timeout: 5000 }).catch(
            () => execCommand("/usr/bin/open", [resolvedPath], { timeout: 5000 }),
          );
        } else {
          await openFolderCrossPlatform(resolvedPath);
        }
      } else if (target === "quicklook") {
        if (process.platform === "darwin") {
          await execCommand("/usr/bin/qlmanage", ["-p", resolvedPath], { timeout: 2500 }).catch(() =>
            execCommand("/usr/bin/open", [resolvedPath], { timeout: 5000 }),
          );
        } else {
          await openFolderCrossPlatform(resolvedPath);
        }
      } else if (target === "antigravity") {
        await execCommand("/usr/bin/open", ["-a", "Antigravity", resolvedPath], {
          timeout: 5000,
        });
      } else if (target === "cursor") {
        await execCommand("/usr/bin/open", ["-a", "Cursor", resolvedPath], { timeout: 5000 });
      } else if (target === "vscode") {
        await execCommand("/usr/bin/open", ["-a", "Visual Studio Code", resolvedPath], {
          timeout: 5000,
        });
      } else if (target === "terminal") {
        const folder = metadata.isDirectory ? resolvedPath : metadata.parentDir;
        await execCommand("/usr/bin/open", ["-a", "Terminal", folder], { timeout: 5000 });
      }
    }

    const durationMs = Date.now() - startMs;
    const actionLabel =
      target === "finder-reveal"
        ? `Revealed in Finder: ${metadata.fileName}`
        : target === "finder-folder"
          ? `Opened folder in Finder: ${metadata.parentDir}`
          : target === "system-preview"
            ? `Opened in Preview: ${metadata.fileName}`
            : `Opened with ${target}: ${metadata.fileName}`;

    recordActionLog({
      target,
      resolvedPath,
      ok: true,
      durationMs,
      message: actionLabel,
    });

    return {
      ok: true,
      resolvedPath,
      parentDir: metadata.parentDir,
      target,
      message: actionLabel,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const msg = err instanceof Error ? err.message : String(err);
    recordActionLog({ target, resolvedPath, ok: false, durationMs, message: msg });
    return {
      ok: false,
      resolvedPath,
      parentDir: metadata.parentDir,
      target,
      message: msg,
      durationMs,
    };
  }
}

export async function handleListWorkspaceMedia(
  input: RpcInput<typeof listWorkspaceMediaRpc>,
  context: PluginHandlerContext,
) {
  const workspaceRoot = await resolveWorkspaceDirectory(
    context,
    input.workspaceId,
    input.workspaceRoot,
  );
  const onlyImages = input.onlyImages ?? true;
  const mediaFilter =
    input.mediaFilter ?? (onlyImages ? "images" : "all");
  const limit = input.limit ?? 24;
  const queryLower = (input.query ?? "").trim().toLowerCase();

  const rawEntries: { absPath: string; mtimeMs: number; size: number }[] = [];

  async function scanDir(dir: string, depth: number): Promise<void> {
    if (depth > 5 || rawEntries.length > 400) return;
    let list;
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of list) {
      if (d.name.startsWith(".") && d.name !== ".well-known") continue;
      if (IGNORED_DIRS.has(d.name)) continue;
      const fullPath = path.join(dir, d.name);
      if (d.isDirectory()) {
        await scanDir(fullPath, depth + 1);
      } else if (d.isFile()) {
        const ext = path.extname(d.name).toLowerCase().replace(/^\./, "");
        if (mediaFilter === "images" && !IMAGE_EXT_SET.has(ext)) continue;
        if (mediaFilter === "audio" && !AUDIO_EXTENSION_SET.has(ext)) continue;
        if (mediaFilter === "video" && !VIDEO_EXTENSION_SET.has(ext)) continue;
        if (mediaFilter === "media" && !MEDIA_EXTENSION_SET.has(ext)) continue;
        const relPath = path.relative(workspaceRoot, fullPath);
        if (queryLower && !relPath.toLowerCase().includes(queryLower)) continue;
        try {
          const st = await fs.stat(fullPath);
          rawEntries.push({ absPath: fullPath, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // Ignore unreadable file
        }
      }
    }
  }

  await scanDir(workspaceRoot, 0);
  rawEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sliced = rawEntries.slice(0, limit);

  const items: FileMetadata[] = await Promise.all(
    sliced.map((item, idx) => inspectSinglePath(item.absPath, workspaceRoot, idx < 8)),
  );

  return {
    workspaceRoot,
    scannedAtIso: new Date().toISOString(),
    totalFound: rawEntries.length,
    items,
    recentActions: getRecentActionLogs().slice(0, 8),
  };
}

export async function handleDiagnosePath(
  input: RpcInput<typeof diagnosePathRpc>,
  context: PluginHandlerContext,
) {
  const workspaceRoot = await resolveWorkspaceDirectory(
    context,
    input.workspaceId,
    input.workspaceRoot,
  );
  const extraRoots = await listAllWorkspaceDirectories(context, workspaceRoot);
  const { resolvedPath, candidates, metadata } = await resolveBestPath(
    input.rawInput,
    workspaceRoot,
    extraRoots,
  );

  const availableTargets: {
    target: OpenerTarget;
    label: string;
    available: boolean;
    commandPreview: string;
  }[] = [
    {
      target: "system-default",
      label: "System default application",
      available: true,
      commandPreview: `open "${resolvedPath}"`,
    },
    {
      target: "finder-reveal",
      label: "Reveal in Finder",
      available: true,
      commandPreview: `open -R "${resolvedPath}"`,
    },
    {
      target: "finder-folder",
      label: "Open containing folder",
      available: true,
      commandPreview: `open "${metadata.parentDir}"`,
    },
    {
      target: "system-preview",
      label: "Open in Preview",
      available: true,
      commandPreview: `open -a Preview "${resolvedPath}"`,
    },
    {
      target: "antigravity",
      label: "Antigravity IDE",
      available: true,
      commandPreview: `open -a Antigravity "${resolvedPath}"`,
    },
    {
      target: "cursor",
      label: "Cursor IDE",
      available: true,
      commandPreview: `open -a Cursor "${resolvedPath}"`,
    },
    {
      target: "terminal",
      label: "macOS Terminal",
      available: true,
      commandPreview: `open -a Terminal "${metadata.parentDir}"`,
    },
  ];

  return {
    rawInput: input.rawInput,
    workspaceRoot,
    candidatePaths: candidates,
    resolvedMetadata: metadata,
    availableTargets,
    recentActions: getRecentActionLogs(),
  };
}

export interface DaemonLabelBridge {
  listWorkspaceLabels(): Promise<{
    labels: Array<{ name: string; color: WorkspaceLabelColor }>;
  }>;
  fetchWorkspaces(options?: {
    limit?: number;
    page?: { limit?: number; cursor?: string };
  }): Promise<{
    entries: Array<{
      id: string;
      name: string;
      title?: string | null;
      labels?: string[];
      workspaceDirectory?: string | null;
    }>;
    pageInfo?: {
      nextCursor?: string | null;
      hasMore?: boolean;
    };
  }>;
  setWorkspaceLabel(options: {
    workspaceId: string;
    label: { name: string; color?: WorkspaceLabelColor };
    assigned: boolean;
  }): Promise<unknown>;
  updateWorkspaceLabel(options: {
    name: string;
    newName?: string;
    color?: WorkspaceLabelColor;
  }): Promise<unknown>;
  deleteWorkspaceLabel(options: { name: string }): Promise<unknown>;
  updateAgent(
    agentId: string,
    updates: { name?: string; labels?: Record<string, string> },
  ): Promise<void>;
}

const VALID_LABEL_COLORS = new Set<string>(WORKSPACE_LABEL_COLORS);

function normalizeLabelColor(color?: string | null): WorkspaceLabelColor {
  if (color && VALID_LABEL_COLORS.has(color)) {
    return color as WorkspaceLabelColor;
  }
  return "violet";
}

export function normalizeDaemonListenAddress(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "127.0.0.1:6767";
  const withoutProto = trimmed
    .replace(/^ws(s)?:\/\//i, "")
    .replace(/^http(s)?:\/\//i, "")
    .replace(/\/.*$/, "");
  if (!withoutProto) return "127.0.0.1:6767";
  if (withoutProto.startsWith(":")) {
    return `127.0.0.1${withoutProto}`;
  }
  if (withoutProto.startsWith("0.0.0.0:")) {
    return `127.0.0.1:${withoutProto.slice("0.0.0.0:".length)}`;
  }
  if (withoutProto.startsWith("[::]:")) {
    return `127.0.0.1:${withoutProto.slice("[::]:".length)}`;
  }
  return withoutProto;
}

export async function resolveDaemonClientModuleHref(
  metaUrl?: string,
  paseoHomeDir: string = path.join(os.homedir(), ".paseo"),
): Promise<string> {
  const relModule = path.join(
    "node_modules",
    "@getpaseo",
    "client",
    "dist",
    "node",
    "index.js",
  );
  const candidates: string[] = [];

  if (typeof metaUrl === "string" && metaUrl.startsWith("file:")) {
    try {
      const baseDir = path.dirname(fileURLToPath(metaUrl));
      candidates.push(path.resolve(baseDir, "..", relModule));
      candidates.push(path.resolve(baseDir, relModule));
    } catch {
      // Ignore malformed file URL in bundled worker environments
    }
  }

  candidates.push(
    path.join(paseoHomeDir, "plugins", "file-inspector-finder", relModule),
  );
  candidates.push(path.resolve(process.cwd(), relModule));

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return pathToFileURL(candidate).href;
    } catch {
      // Try next candidate
    }
  }

  return pathToFileURL(
    path.join(paseoHomeDir, "plugins", "file-inspector-finder", relModule),
  ).href;
}

async function withLocalDaemonBridge<T>(
  fn: (bridge: DaemonLabelBridge) => Promise<T>,
  overrideBridge?: DaemonLabelBridge,
): Promise<T> {
  if (overrideBridge) {
    return fn(overrideBridge);
  }
  const paseoDir = path.join(os.homedir(), ".paseo");
  const credRaw = await fs.readFile(path.join(paseoDir, "local-credential"), "utf-8");
  const password = credRaw.trim();
  let listen = "127.0.0.1:6767";
  try {
    const cfgRaw = await fs.readFile(path.join(paseoDir, "config.json"), "utf-8");
    const cfg = JSON.parse(cfgRaw) as { daemon?: { listen?: string } };
    if (cfg.daemon?.listen) {
      listen = normalizeDaemonListenAddress(cfg.daemon.listen);
    }
  } catch {
    // Default loopback listen
  }
  const modPath = await resolveDaemonClientModuleHref(
    typeof import.meta !== "undefined" ? import.meta.url : undefined,
    paseoDir,
  );
  const { createHostClient } = (await import(modPath)) as {
    createHostClient: (
      url: string,
      opts: { clientId: string; password?: string },
    ) => DaemonLabelBridge & { connect(): Promise<void>; close(): Promise<void> };
  };
  const client = createHostClient(`ws://${listen}/ws`, {
    clientId: `plugin-finder-bridge-${Date.now()}`,
    password,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function stripWorkspaceServerPrefix(raw?: string | null): string {
  return (raw ?? "")
    .trim()
    .replace(/^sidebar-workspace-row-/, "")
    .replace(/^(?:local|srv_[^:]+):/, "")
    .trim();
}

async function resolveActiveWorkspaceId(
  context: PluginHandlerContext,
  explicitWorkspaceId?: string,
): Promise<string> {
  const cleanedExplicit = stripWorkspaceServerPrefix(explicitWorkspaceId);
  if (cleanedExplicit) {
    return cleanedExplicit;
  }
  try {
    const list = await context.paseo.workspaces.list();
    if (list.entries[0]?.id) {
      return stripWorkspaceServerPrefix(list.entries[0].id);
    }
  } catch {
    // Fallback
  }
  return "";
}

export async function handleRenameThread(
  input: RpcInput<typeof renameWorkspaceOrAgentRpc>,
  context: PluginHandlerContext,
  options?: { bridge?: DaemonLabelBridge },
) {
  const startMs = Date.now();
  const workspaceId = await resolveActiveWorkspaceId(context, input.workspaceId);
  const rawTitle = input.title === null ? null : input.title.trim();
  const normalizedTitle =
    rawTitle === null || rawTitle === "" || rawTitle.toLowerCase() === "clear" || rawTitle.toLowerCase() === "reset"
      ? null
      : rawTitle;

  if (!workspaceId && !input.agentId) {
    return {
      ok: false,
      workspaceId: "",
      title: normalizedTitle,
      message: "No active workspaceId or agentId found to rename",
      durationMs: Date.now() - startMs,
    };
  }

  try {
    if (workspaceId) {
      const ref = context.paseo.workspaces.ref(workspaceId);
      await ref.setTitle(normalizedTitle);
    }
    if (input.agentId && normalizedTitle) {
      await withLocalDaemonBridge(
        (bridge) => bridge.updateAgent(input.agentId!, { name: normalizedTitle }),
        options?.bridge,
      );
    }
    const durationMs = Date.now() - startMs;
    const sourceTag = input.source ? ` [${input.source}]` : "";
    const msg = normalizedTitle
      ? `Renamed ${input.agentId && !workspaceId ? `agent (${input.agentId})` : `workspace (${workspaceId})`} to "${normalizedTitle}"${sourceTag}`
      : `Cleared custom title for workspace (${workspaceId})${sourceTag}`;
    recordActionLog({
      target: "workspace-meta",
      resolvedPath: workspaceId || input.agentId || "",
      ok: true,
      durationMs,
      message: msg,
    });
    return {
      ok: true,
      workspaceId,
      title: normalizedTitle,
      message: msg,
      durationMs,
      recentActions: getRecentActionLogs().slice(0, 8),
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const msg = err instanceof Error ? err.message : String(err);
    const sourceTag = input.source ? ` [${input.source}]` : "";
    const subject =
      input.agentId && !workspaceId
        ? `agent (${input.agentId})`
        : `workspace (${workspaceId})`;
    const failMsg = normalizedTitle
      ? `Failed to rename ${subject} to "${normalizedTitle}"${sourceTag}: ${msg}`
      : `Failed to clear custom title for ${subject}${sourceTag}: ${msg}`;
    recordActionLog({
      target: "workspace-meta",
      resolvedPath: workspaceId || input.agentId || "",
      ok: false,
      durationMs,
      message: failMsg,
    });
    return {
      ok: false,
      workspaceId,
      title: normalizedTitle,
      message: msg,
      durationMs,
      recentActions: getRecentActionLogs().slice(0, 8),
    };
  }
}

export async function handleArchiveWorkspace(
  input: RpcInput<typeof archiveWorkspaceRpc>,
  context: PluginHandlerContext,
  options?: { bridge?: DaemonLabelBridge },
): Promise<RpcOutput<typeof archiveWorkspaceRpc>> {
  const workspaceId = await resolveActiveWorkspaceId(context, input.workspaceId);
  if (!workspaceId) {
    return {
      ok: false,
      workspaceId: "",
      archivedAt: null,
      error: "No active workspaceId found to archive",
    };
  }

  if (input.dryRun) {
    let workspaceExists = false;
    try {
      const list = await context.paseo.workspaces?.list?.();
      if (list?.entries && Array.isArray(list.entries)) {
        workspaceExists = list.entries.some((entry: { id?: string }) => entry.id === workspaceId);
      } else {
        const ref = context.paseo.workspaces?.ref?.(workspaceId);
        const desc = ref?.current?.();
        workspaceExists = Boolean(desc?.id);
      }
    } catch {
      workspaceExists = true;
    }
    if (!workspaceExists) {
      return {
        ok: false,
        workspaceId,
        archivedAt: null,
        error: `Workspace ${workspaceId} not found`,
      };
    }
    return {
      ok: true,
      workspaceId,
      archivedAt: null,
      message: `Simulated archive for workspace ${workspaceId}`,
    };
  }

  try {
    const paseo = context.paseo as {
      daemonClient?: {
        archiveWorkspace?: (id: string) => Promise<{
          archivedAt?: string | null;
          error?: string | null;
          canceled?: boolean;
        }>;
      };
      workspaces?: {
        list?: () => Promise<{ entries?: Array<{ id?: string }> }>;
        ref?: (id: string) => {
          current?: () => { id?: string } | null | undefined;
          archive?: () => Promise<{
            archivingAt?: string | null;
            archivedAt?: string | null;
            error?: string | null;
            canceled?: boolean;
          }>;
        };
        archive?: (id: string) => Promise<{
          archivedAt?: string | null;
          error?: string | null;
          canceled?: boolean;
        }>;
      };
    };

    let hasArchiveApi = false;
    let rawRes: unknown = null;
    if (paseo.daemonClient?.archiveWorkspace) {
      hasArchiveApi = true;
      rawRes = await paseo.daemonClient.archiveWorkspace(workspaceId);
    } else if (paseo.workspaces?.ref) {
      const handle = paseo.workspaces.ref(workspaceId);
      if (handle?.archive) {
        hasArchiveApi = true;
        rawRes = await handle.archive();
      }
    } else if (paseo.workspaces?.archive) {
      hasArchiveApi = true;
      rawRes = await paseo.workspaces.archive(workspaceId);
    }

    if (!hasArchiveApi) {
      recordActionLog({
        target: "workspace-meta",
        resolvedPath: workspaceId,
        ok: false,
        durationMs: 0,
        message: `Failed to archive workspace ${workspaceId}: ${ARCHIVE_UNSUPPORTED_ERROR}`,
      });
      return {
        ok: false,
        workspaceId,
        archivedAt: null,
        error: ARCHIVE_UNSUPPORTED_ERROR,
      };
    }

    // R2 + S1 + S4: Shared classifier handles `{ error, canceled }`, empty responses, and
    // `"Workspace not found"` prefix without ever consulting partial `workspaces.list()`.
    const outcome = classifyArchiveWorkspaceResponse(rawRes);
    if (outcome.status === "canceled") {
      recordActionLog({
        target: "workspace-meta",
        resolvedPath: workspaceId,
        ok: true,
        durationMs: 0,
        message: `Archive canceled for workspace ${workspaceId}`,
      });
      return {
        ok: true,
        workspaceId,
        archivedAt: null,
        canceled: true,
        message: outcome.message ?? `Archive canceled for workspace ${workspaceId}`,
      };
    }

    if (outcome.status === "failed") {
      recordActionLog({
        target: "workspace-meta",
        resolvedPath: workspaceId,
        ok: false,
        durationMs: 0,
        message: `Failed to archive workspace ${workspaceId}: ${outcome.error}`,
      });
      return {
        ok: false,
        workspaceId,
        archivedAt: null,
        error: outcome.error,
      };
    }

    const okMsg = outcome.alreadyGone
      ? `Workspace ${workspaceId} already archived`
      : `Archived workspace ${workspaceId}`;
    recordActionLog({
      target: "workspace-meta",
      resolvedPath: workspaceId,
      ok: true,
      durationMs: 0,
      message: okMsg,
    });

    return {
      ok: true,
      workspaceId,
      archivedAt: outcome.archivedAt,
      message: okMsg,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    // S1 + S4: Only errors starting with "Workspace not found" count as already gone.
    if (isWorkspaceNotFoundError(errorMsg)) {
      recordActionLog({
        target: "workspace-meta",
        resolvedPath: workspaceId,
        ok: true,
        durationMs: 0,
        message: `Workspace ${workspaceId} already archived`,
      });
      return {
        ok: true,
        workspaceId,
        archivedAt: null,
        message: `Workspace ${workspaceId} already archived`,
      };
    }
    recordActionLog({
      target: "workspace-meta",
      resolvedPath: workspaceId,
      ok: false,
      durationMs: 0,
      message: `Failed to archive workspace ${workspaceId}: ${errorMsg}`,
    });
    return {
      ok: false,
      workspaceId,
      archivedAt: null,
      error: errorMsg,
    };
  }
}

export async function handleToggleWorkspacePin(
  input: RpcInput<typeof toggleWorkspacePinRpc>,
  context: PluginHandlerContext,
  options?: {
    bridge?: {
      setWorkspacePinned?: (
        id: string,
        pinned: boolean,
      ) => Promise<{ pinnedAt?: string | number | null }>;
      fetchWorkspaces?: (params?: {
        limit?: number;
        page?: { limit?: number; cursor?: string };
      }) => Promise<{
        entries: Array<{ id: string; name?: string; title?: string | null; pinnedAt?: unknown }>;
        pageInfo?: { nextCursor?: string | null };
      }>;
    };
  },
): Promise<RpcOutput<typeof toggleWorkspacePinRpc>> {
  const startMs = Date.now();
  const workspaceId = await resolveActiveWorkspaceId(context, input.workspaceId);
  if (!workspaceId) {
    return {
      ok: false,
      workspaceId: "",
      pinned: false,
      pinnedAt: null,
      message: "No active workspaceId found to toggle pin",
    };
  }

  let currentlyPinned = false;
  let currentPinnedAt: string | number | null = null;
  let workspaceTitle = workspaceId;
  let foundEntry = false;
  const cleanTargetId = stripWorkspaceServerPrefix(workspaceId);
  try {
    const list = await context.paseo.workspaces?.list?.();
    if (list?.entries && Array.isArray(list.entries)) {
      const entry = list.entries.find(
        (e: { id?: string; name?: string; title?: string | null; pinnedAt?: unknown }) =>
          stripWorkspaceServerPrefix(e.id) === cleanTargetId,
      );
      if (entry) {
        foundEntry = true;
        const rawPinnedAt = (entry as { pinnedAt?: unknown }).pinnedAt;
        currentlyPinned =
          typeof rawPinnedAt === "string"
            ? rawPinnedAt.trim().length > 0
            : typeof rawPinnedAt === "number" && Number.isFinite(rawPinnedAt) && rawPinnedAt > 0;
        currentPinnedAt =
          currentlyPinned && (typeof rawPinnedAt === "string" || typeof rawPinnedAt === "number")
            ? rawPinnedAt
            : null;
        workspaceTitle =
          (entry as { title?: string; name?: string }).title ||
          (entry as { name?: string }).name ||
          workspaceId;
      }
    }
  } catch {
    // ignore SDK list error; fall back to bridge lookup below when needed
  }

  if (!foundEntry && (options?.bridge?.fetchWorkspaces || input.pinned === undefined || input.dryRun)) {
    try {
      await withLocalDaemonBridge(
        async (bridge) => {
          let cursor: string | null = null;
          let guard = 0;
          while (guard < 25) {
            guard += 1;
            const page = await bridge.fetchWorkspaces(
              cursor ? { page: { limit: 200, cursor } } : { limit: 200, page: { limit: 200 } },
            );
            const entry = page.entries.find(
              (w) => stripWorkspaceServerPrefix(w.id) === cleanTargetId,
            );
            if (entry) {
              foundEntry = true;
              const rawPinnedAt = (entry as { pinnedAt?: unknown }).pinnedAt;
              currentlyPinned =
                typeof rawPinnedAt === "string"
                  ? rawPinnedAt.trim().length > 0
                  : typeof rawPinnedAt === "number" && Number.isFinite(rawPinnedAt) && rawPinnedAt > 0;
              currentPinnedAt =
                currentlyPinned && (typeof rawPinnedAt === "string" || typeof rawPinnedAt === "number")
                  ? rawPinnedAt
                  : null;
              workspaceTitle = entry.title || entry.name || workspaceId;
              break;
            }
            cursor = page.pageInfo?.nextCursor ?? null;
            if (!cursor) break;
          }
        },
        options?.bridge as DaemonLabelBridge | undefined,
      );
    } catch {
      // ignore fallback lookup error
    }
  }

  const nextPinned = input.pinned !== undefined ? input.pinned : !currentlyPinned;

  if (input.dryRun) {
    return {
      ok: true,
      workspaceId,
      pinned: currentlyPinned,
      pinnedAt: currentPinnedAt,
      message: `[dryRun] Workspace ${workspaceTitle} is currently ${currentlyPinned ? "pinned" : "unpinned"}; next toggle would ${nextPinned ? "pin" : "unpin"}`,
    };
  }

  try {
    const paseo = context.paseo as {
      workspaces?: {
        ref?: (id: string) => {
          setPinned?: (pinned: boolean) => Promise<{ pinnedAt?: string | number | null } | void>;
        };
      };
      daemonClient?: {
        setWorkspacePinned?: (
          id: string,
          pinned: boolean,
        ) => Promise<{ pinnedAt?: string | number | null }>;
      };
    };

    let pinnedAt: string | number | null = null;
    let applied = false;
    const wsRef = paseo.workspaces?.ref?.(workspaceId);
    if (typeof wsRef?.setPinned === "function") {
      const res = await wsRef.setPinned(nextPinned);
      pinnedAt =
        res && typeof res === "object" && "pinnedAt" in res && res.pinnedAt !== undefined
          ? (res.pinnedAt ?? null)
          : nextPinned
            ? new Date().toISOString()
            : null;
      applied = true;
    } else if (typeof paseo.daemonClient?.setWorkspacePinned === "function") {
      const res = await paseo.daemonClient.setWorkspacePinned(workspaceId, nextPinned);
      pinnedAt = res?.pinnedAt ?? (nextPinned ? new Date().toISOString() : null);
      applied = true;
    } else {
      const res = await withLocalDaemonBridge(
        async (bridge) => {
          const pinBridge = bridge as unknown as {
            setWorkspacePinned?: (
              id: string,
              pinned: boolean,
            ) => Promise<{ pinnedAt?: string | number | null }>;
          };
          if (typeof pinBridge.setWorkspacePinned !== "function") {
            throw new Error("Local daemon bridge does not expose setWorkspacePinned");
          }
          return await pinBridge.setWorkspacePinned(workspaceId, nextPinned);
        },
        options?.bridge as DaemonLabelBridge | undefined,
      );
      pinnedAt = res?.pinnedAt ?? (nextPinned ? new Date().toISOString() : null);
      applied = true;
    }

    if (!applied) {
      throw new Error("No supported workspace pin transport is available on this host");
    }

    recordActionLog({
      target: "workspace-meta",
      resolvedPath: workspaceId,
      ok: true,
      durationMs: Math.max(0, Date.now() - startMs),
      message: `${nextPinned ? "Pinned" : "Unpinned"} workspace ${workspaceTitle}`,
    });

    return {
      ok: true,
      workspaceId,
      pinned: nextPinned,
      pinnedAt,
      message: nextPinned
        ? `Pinned workspace: ${workspaceTitle}`
        : `Unpinned workspace: ${workspaceTitle}`,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    recordActionLog({
      target: "workspace-meta",
      resolvedPath: workspaceId,
      ok: false,
      durationMs: Math.max(0, Date.now() - startMs),
      message: `Failed to ${nextPinned ? "pin" : "unpin"} workspace ${workspaceTitle}: ${errorMsg}`,
    });
    return {
      ok: false,
      workspaceId,
      pinned: currentlyPinned,
      pinnedAt: currentPinnedAt,
      message: `Failed to toggle pin for workspace ${workspaceId}: ${errorMsg}`,
    };
  }
}

export async function handleManageWorkspaceLabels(
  input: RpcInput<typeof manageWorkspaceLabelsRpc>,
  context: PluginHandlerContext,
  options?: { bridge?: DaemonLabelBridge },
) {
  const startMs = Date.now();
  const workspaceId = await resolveActiveWorkspaceId(context, input.workspaceId);
  const action = input.action ?? "inspect";
  const labelName = (input.labelName ?? "").trim();

  try {
    return await withLocalDaemonBridge(async (bridge) => {
      const readState = async () => {
        const [labelList, firstWsPage, sdkList] = await Promise.all([
          bridge.listWorkspaceLabels(),
          bridge.fetchWorkspaces({ limit: 200, page: { limit: 200 } }),
          context.paseo.workspaces.list().catch(() => ({ entries: [] })),
        ]);
        const catalog: WorkspaceLabelEntry[] = (labelList.labels ?? []).map((item) => ({
          name: item.name,
          color: normalizeLabelColor(item.color),
        }));
        const explicitClean = stripWorkspaceServerPrefix(input.workspaceId);
        const searchTarget = explicitClean || stripWorkspaceServerPrefix(workspaceId);
        let matchedWs = searchTarget
          ? firstWsPage.entries.find((w) => stripWorkspaceServerPrefix(w.id) === searchTarget)
          : firstWsPage.entries[0];

        // Paseo daemon paginates fetchWorkspaces at 200 entries per page (`page.cursor` / `pageInfo.nextCursor`).
        // Walk remaining pages when looking up a specific workspaceId beyond the first 200 workspaces!
        let nextCursor = firstWsPage.pageInfo?.nextCursor ?? null;
        let pageGuard = 0;
        while (!matchedWs && searchTarget && nextCursor && pageGuard < 25) {
          pageGuard += 1;
          const nextPage = await bridge.fetchWorkspaces({
            page: { limit: 200, cursor: nextCursor },
          });
          matchedWs = nextPage.entries.find(
            (w) => stripWorkspaceServerPrefix(w.id) === searchTarget,
          );
          nextCursor = nextPage.pageInfo?.nextCursor ?? null;
        }

        // Never fall back to `firstWsPage.entries[0]` (another session!) when an explicit workspaceId was requested
        if (!matchedWs && !explicitClean) {
          matchedWs = firstWsPage.entries[0];
        }
        const resolvedWsId = matchedWs?.id ?? (explicitClean || workspaceId);
        const matchedSdkWs = sdkList.entries.find(
          (w) => stripWorkspaceServerPrefix(w.id) === stripWorkspaceServerPrefix(resolvedWsId),
        );
        const workspaceTitle =
          matchedWs?.title ??
          (matchedSdkWs as { title?: string | null } | undefined)?.title ??
          (matchedWs?.name && matchedWs.name !== "main" ? matchedWs.name : undefined) ??
          (matchedSdkWs?.name && matchedSdkWs.name !== "main" ? matchedSdkWs.name : undefined) ??
          resolvedWsId;
        const assignedLabels = Array.isArray(matchedWs?.labels)
          ? [...matchedWs.labels]
          : [];
        return { catalog, resolvedWsId, workspaceTitle, assignedLabels };
      };

      const initial = await readState();
      const targetWsId = initial.resolvedWsId;

      if (action === "inspect" || !labelName) {
        return {
          ok: true,
          workspaceId: targetWsId,
          workspaceTitle: initial.workspaceTitle,
          assignedLabels: initial.assignedLabels,
          catalog: initial.catalog,
          message: `Loaded ${initial.assignedLabels.length} assigned labels (${initial.catalog.length} in catalog)`,
          durationMs: Date.now() - startMs,
          recentActions: getRecentActionLogs().slice(0, 8),
        };
      }

      if (action === "toggle" || action === "assign" || action === "unassign") {
        const currentlyAssigned = initial.assignedLabels.includes(labelName);
        const nextAssigned =
          action === "toggle" ? !currentlyAssigned : action === "assign";
        const existingInCatalog = initial.catalog.find((c) => c.name === labelName);
        const color = normalizeLabelColor(input.color ?? existingInCatalog?.color ?? "violet");

        await bridge.setWorkspaceLabel({
          workspaceId: targetWsId,
          label: { name: labelName, color },
          assigned: nextAssigned,
        });

        const updated = await readState();
        const durationMs = Date.now() - startMs;
        const msg = nextAssigned
          ? `Assigned label "${labelName}" (${color}) to workspace ${targetWsId}`
          : `Removed label "${labelName}" from workspace ${targetWsId}`;
        recordActionLog({
          target: "workspace-meta",
          resolvedPath: `${targetWsId}#label:${labelName}`,
          ok: true,
          durationMs,
          message: msg,
        });
        return {
          ok: true,
          workspaceId: targetWsId,
          workspaceTitle: updated.workspaceTitle,
          assignedLabels: updated.assignedLabels,
          catalog: updated.catalog,
          message: msg,
          durationMs,
        };
      }

      if (action === "update") {
        const nextName = input.newName?.trim();
        await bridge.updateWorkspaceLabel({
          name: labelName,
          ...(nextName ? { newName: nextName } : {}),
          ...(input.color ? { color: normalizeLabelColor(input.color) } : {}),
        });
        const updated = await readState();
        const durationMs = Date.now() - startMs;
        const msg = `Updated label "${labelName}"${nextName ? ` -> "${nextName}"` : ""}${input.color ? ` (${input.color})` : ""}`;
        return {
          ok: true,
          workspaceId: targetWsId,
          workspaceTitle: updated.workspaceTitle,
          assignedLabels: updated.assignedLabels,
          catalog: updated.catalog,
          message: msg,
          durationMs,
        };
      }

      if (action === "delete") {
        await bridge.deleteWorkspaceLabel({ name: labelName });
        const updated = await readState();
        const durationMs = Date.now() - startMs;
        const msg = `Deleted label "${labelName}" from catalog`;
        recordActionLog({
          target: "workspace-meta",
          resolvedPath: `${targetWsId}#label:${labelName}:deleted`,
          ok: true,
          durationMs,
          message: msg,
        });
        return {
          ok: true,
          workspaceId: targetWsId,
          workspaceTitle: updated.workspaceTitle,
          assignedLabels: updated.assignedLabels,
          catalog: updated.catalog,
          message: msg,
          durationMs,
        };
      }

      return {
        ok: true,
        workspaceId: targetWsId,
        workspaceTitle: initial.workspaceTitle,
        assignedLabels: initial.assignedLabels,
        catalog: initial.catalog,
        message: "No-op",
        durationMs: Date.now() - startMs,
      };
    }, options?.bridge);
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      workspaceId,
      workspaceTitle: workspaceId,
      assignedLabels: [],
      catalog: [],
      message: msg,
      durationMs,
    };
  }
}

export interface ImportFolderWorkspaceOptions {
  readSettings?: () => Promise<
    | {
        status: "ready";
        values: {
          enableSidebarFolderDrop?: boolean;
          sidebarDropDefaultBehavior?: SidebarDropBehavior;
        };
      }
    | { status: "invalid"; error: string }
  >;
}

export async function handleImportFolderWorkspace(
  input: RpcInput<typeof importFolderWorkspaceRpc>,
  context: PluginHandlerContext,
  options?: ImportFolderWorkspaceOptions,
) {
  const startMs = Date.now();
  const dryRun = Boolean(input.dryRun);
  let defaultMode: SidebarDropBehavior = "open-or-create";

  if (options?.readSettings) {
    try {
      const settingsState = await options.readSettings();
      if (settingsState.status === "ready") {
        if (settingsState.values.sidebarDropDefaultBehavior) {
          defaultMode = settingsState.values.sidebarDropDefaultBehavior;
        }
        if (
          input.source === "sidebar-drop" &&
          settingsState.values.enableSidebarFolderDrop === false
        ) {
          const durationMs = Date.now() - startMs;
          const msg = "Sidebar folder drag & drop is disabled in plugin settings";
          return {
            ok: false,
            disabled: true,
            mode: input.mode ?? defaultMode,
            dryRun,
            primaryWorkspaceId: "",
            primaryProjectId: null,
            primaryDirectory: "",
            primaryWorkspaceName: "",
            createdCount: 0,
            reusedCount: 0,
            items: [] as ImportedWorkspaceItem[],
            message: msg,
            durationMs,
            recentActions: getRecentActionLogs(),
          };
        }
      }
    } catch {
      // Fallback to defaults if settings state is unavailable
    }
  }

  const mode: SidebarDropBehavior = input.mode ?? defaultMode;
  const customTitle = input.title?.trim() || undefined;
  const fallbackRoot = await resolveWorkspaceDirectory(context);

  const existingByDir = new Map<
    string,
    {
      id: string;
      name: string;
      title?: string | null;
      projectId?: string | null;
    }
  >();

  try {
    const existingList = await context.paseo.workspaces.list();
    for (const entry of existingList.entries) {
      if (!entry.workspaceDirectory) continue;
      const normDir = path.resolve(expandHome(entry.workspaceDirectory));
      if (!existingByDir.has(normDir)) {
        existingByDir.set(normDir, {
          id: entry.id,
          name: entry.name,
          title: (entry as { title?: string | null }).title ?? null,
          projectId: (entry as { projectId?: string | null }).projectId ?? null,
        });
      }
    }
  } catch {
    // Non-fatal if workspace listing fails
  }

  const items: ImportedWorkspaceItem[] = [];
  const seenDirectories = new Set<string>();
  let createdCount = 0;
  let reusedCount = 0;

  for (const rawInputPath of input.paths) {
    const cleaned = stripLineSuffix(expandHome(rawInputPath));
    if (!cleaned) continue;

    const absCandidate = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : path.resolve(fallbackRoot, cleaned);

    let targetDir = absCandidate;
    let fromFileParent = false;

    try {
      const stat = await fs.stat(absCandidate);
      if (!stat.isDirectory()) {
        targetDir = path.dirname(absCandidate);
        fromFileParent = true;
      }
    } catch (err) {
      items.push({
        inputPath: rawInputPath,
        resolvedDirectory: absCandidate,
        workspaceId: "",
        workspaceName: path.basename(absCandidate) || absCandidate,
        projectId: null,
        alreadyExisted: false,
        created: false,
        fromFileParent: false,
        error: err instanceof Error ? err.message : `Directory not found: ${absCandidate}`,
      });
      continue;
    }

    if (seenDirectories.has(targetDir)) {
      continue;
    }
    seenDirectories.add(targetDir);

    const existing = existingByDir.get(targetDir);
    const folderBaseName = path.basename(targetDir) || targetDir;

    if (dryRun) {
      const willReuse = Boolean(existing) && mode === "open-or-create";
      if (willReuse && existing) {
        reusedCount += 1;
        items.push({
          inputPath: rawInputPath,
          resolvedDirectory: targetDir,
          workspaceId: existing.id,
          workspaceName:
            existing.title ||
            (existing.name && existing.name !== "main" && existing.name !== "master"
              ? existing.name
              : folderBaseName),
          projectId: existing.projectId ?? null,
          alreadyExisted: true,
          created: false,
          fromFileParent,
          error: null,
        });
      } else {
        createdCount += 1;
        items.push({
          inputPath: rawInputPath,
          resolvedDirectory: targetDir,
          workspaceId: existing?.id ? `${existing.id} (will create new)` : "(will create)",
          workspaceName: customTitle || folderBaseName,
          projectId: existing?.projectId ?? null,
          alreadyExisted: Boolean(existing),
          created: true,
          fromFileParent,
          error: null,
        });
      }
      continue;
    }

    try {
      if (mode === "always-create") {
        const createdHandle = await context.paseo.workspaces.create({
          source: { kind: "directory", path: targetDir },
          ...(customTitle ? { title: customTitle } : {}),
        });
        createdCount += 1;
        const rawCreatedName = createdHandle.name ?? "";
        const resolvedName =
          customTitle ||
          (rawCreatedName && rawCreatedName !== "main" && rawCreatedName !== "master"
            ? rawCreatedName
            : folderBaseName);
        items.push({
          inputPath: rawInputPath,
          resolvedDirectory: targetDir,
          workspaceId: createdHandle.id,
          workspaceName: resolvedName,
          projectId: createdHandle.projectId ?? existing?.projectId ?? null,
          alreadyExisted: Boolean(existing),
          created: true,
          fromFileParent,
          error: null,
        });
        existingByDir.set(targetDir, {
          id: createdHandle.id,
          name: resolvedName,
          title: customTitle ?? null,
          projectId: createdHandle.projectId ?? null,
        });
      } else {
        const openedHandle = await context.paseo.workspaces.open(targetDir);
        const wasAlreadyActive = Boolean(existing && existing.id === openedHandle.id);
        if (!wasAlreadyActive && customTitle) {
          await openedHandle.setTitle(customTitle).catch(() => {});
        }
        if (wasAlreadyActive) {
          reusedCount += 1;
        } else {
          createdCount += 1;
        }
        const rawOpenedName = openedHandle.name || existing?.name || "";
        const resolvedName =
          (!wasAlreadyActive && customTitle) ||
          existing?.title ||
          (rawOpenedName && rawOpenedName !== "main" && rawOpenedName !== "master"
            ? rawOpenedName
            : folderBaseName);
        items.push({
          inputPath: rawInputPath,
          resolvedDirectory: targetDir,
          workspaceId: openedHandle.id,
          workspaceName: resolvedName,
          projectId: openedHandle.projectId ?? existing?.projectId ?? null,
          alreadyExisted: wasAlreadyActive,
          created: !wasAlreadyActive,
          fromFileParent,
          error: null,
        });
        existingByDir.set(targetDir, {
          id: openedHandle.id,
          name: resolvedName,
          title: customTitle ?? existing?.title ?? null,
          projectId: openedHandle.projectId ?? existing?.projectId ?? null,
        });
      }
    } catch (err) {
      items.push({
        inputPath: rawInputPath,
        resolvedDirectory: targetDir,
        workspaceId: "",
        workspaceName: folderBaseName,
        projectId: null,
        alreadyExisted: Boolean(existing),
        created: false,
        fromFileParent,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const succeededItems = items.filter((item) => !item.error && Boolean(item.workspaceId));
  const primary = succeededItems[succeededItems.length - 1] ?? items[0];
  const ok = succeededItems.length > 0;
  const durationMs = Date.now() - startMs;

  let message: string;
  if (!ok) {
    message = items[0]?.error ?? "No valid directories provided to import";
  } else if (dryRun) {
    if (primary.alreadyExisted && mode === "open-or-create") {
      message = `Dry-run: workspace already exists for "${primary.workspaceName}" (${primary.workspaceId}) — will switch without duplicating`;
    } else {
      message = `Dry-run: will create new workspace for "${primary.workspaceName}" (${primary.resolvedDirectory})`;
    }
  } else if (succeededItems.length === 1) {
    message = primary.created
      ? `Created workspace "${primary.workspaceName}" (${primary.workspaceId})`
      : `Switched to existing workspace "${primary.workspaceName}" (${primary.workspaceId})`;
  } else {
    message = `Imported ${succeededItems.length} workspaces (${createdCount} created, ${reusedCount} existing)`;
  }

  recordActionLog({
    target: "workspace-import",
    resolvedPath: primary?.resolvedDirectory ?? input.paths[0] ?? "",
    ok,
    durationMs,
    message,
  });

  return {
    ok,
    mode,
    dryRun,
    primaryWorkspaceId: primary?.workspaceId ?? "",
    primaryProjectId: primary?.projectId ?? null,
    primaryDirectory: primary?.resolvedDirectory ?? "",
    primaryWorkspaceName: primary?.workspaceName ?? "",
    createdCount,
    reusedCount,
    items,
    message,
    durationMs,
    recentActions: getRecentActionLogs(),
  };
}

function shortenHomePath(absPath: string): string {
  const home = os.homedir();
  const normalized = path.normalize(absPath);
  if (normalized === home) return "~";
  if (normalized.startsWith(`${home}${path.sep}`)) {
    return `~/${normalized.slice(home.length + 1)}`;
  }
  return normalized;
}

function pickWorkspaceTimestampMs(ws: {
  lastUserMessageAt?: string | null;
  activityAt?: string | null;
  updatedAt?: string | null;
  statusEnteredAt?: string | null;
  createdAt?: string | null;
}): number {
  for (const raw of [
    ws.lastUserMessageAt,
    ws.activityAt,
    ws.updatedAt,
    ws.statusEnteredAt,
    ws.createdAt,
  ]) {
    if (raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return 0;
}

export interface QuickJumpWorkspaceOptions {
  readSettings?: () => Promise<
    | {
        status: "ready";
        values: {
          enableWorkspaceQuickJump?: boolean;
          quickJumpDefaultAction?: QuickJumpAction;
        };
      }
    | { status: string }
  >;
}

interface QuickJumpAgentSummary {
  agentId: string;
  shortId: string;
  workspaceId: string;
  title: string;
  providerSessionId: string | null;
}

const QUICK_JUMP_AGENT_HOT_MEMO_TTL_MS = 15_000;
const MAX_SEARCH_TOKENS_PER_PROJECT = 180;

let cachedQuickJumpAgentsByWorkspace: {
  atMs: number;
  byWorkspaceId: Map<string, QuickJumpAgentSummary[]>;
} | null = null;

let inflightQuickJumpAgentsLoad: Promise<Map<string, QuickJumpAgentSummary[]>> | null = null;

let quickJumpServerCacheStats = {
  totalCalls: 0,
  hotMemoHits: 0,
  lastRefreshDurationMs: 0,
  lastFilesRead: 0,
  lastFileCacheHits: 0,
  lastBucketSkips: 0,
  cachedFilesCount: 0,
};

export function getQuickJumpServerCacheTelemetry() {
  return { ...quickJumpServerCacheStats };
}

export function resetQuickJumpServerCacheForTests(): void {
  cachedQuickJumpAgentsByWorkspace = null;
  inflightQuickJumpAgentsLoad = null;
  invalidateAgentIndexCache();
  quickJumpServerCacheStats = {
    totalCalls: 0,
    hotMemoHits: 0,
    lastRefreshDurationMs: 0,
    lastFilesRead: 0,
    lastFileCacheHits: 0,
    lastBucketSkips: 0,
    cachedFilesCount: 0,
  };
}

async function loadQuickJumpAgentsByWorkspace(): Promise<Map<string, QuickJumpAgentSummary[]>> {
  quickJumpServerCacheStats.totalCalls += 1;
  const now = Date.now();
  if (
    cachedQuickJumpAgentsByWorkspace &&
    now - cachedQuickJumpAgentsByWorkspace.atMs < QUICK_JUMP_AGENT_HOT_MEMO_TTL_MS
  ) {
    quickJumpServerCacheStats.hotMemoHits += 1;
    return cachedQuickJumpAgentsByWorkspace.byWorkspaceId;
  }
  if (inflightQuickJumpAgentsLoad) {
    return inflightQuickJumpAgentsLoad;
  }

  const refreshPromise = (async (): Promise<Map<string, QuickJumpAgentSummary[]>> => {
    const t0 = Date.now();
    const byWorkspaceId = new Map<string, QuickJumpAgentSummary[]>();
    const snap = await getAgentIndex({ hotMemoTtlMs: QUICK_JUMP_AGENT_HOT_MEMO_TTL_MS });

    for (const rec of snap.activeRecords) {
      if (!rec.workspaceId) continue;
      const summary: QuickJumpAgentSummary = {
        agentId: rec.id,
        shortId: rec.shortId,
        workspaceId: rec.workspaceId,
        title: rec.title || rec.shortId,
        providerSessionId: rec.conversationId,
      };
      const list = byWorkspaceId.get(rec.workspaceId);
      if (list) {
        list.push(summary);
      } else {
        byWorkspaceId.set(rec.workspaceId, [summary]);
      }
    }

    const finishedAt = Date.now();
    const idxStats = getAgentIndexTelemetry();
    quickJumpServerCacheStats = {
      ...quickJumpServerCacheStats,
      lastRefreshDurationMs: finishedAt - t0,
      lastFilesRead: idxStats.lastFilesRead,
      lastFileCacheHits: idxStats.lastFileCacheHits,
      lastBucketSkips: idxStats.lastBucketSkips,
      cachedFilesCount: idxStats.cachedFilesCount,
    };
    cachedQuickJumpAgentsByWorkspace = { atMs: finishedAt, byWorkspaceId };
    return byWorkspaceId;
  })().finally(() => {
    inflightQuickJumpAgentsLoad = null;
  });

  inflightQuickJumpAgentsLoad = refreshPromise;
  return refreshPromise;
}

export async function handleQuickJumpWorkspace(
  input: RpcInput<typeof quickJumpWorkspaceRpc>,
  context: PluginHandlerContext,
  options?: QuickJumpWorkspaceOptions,
) {
  const startMs = Date.now();
  const action = input.action ?? "list";
  const query = (input.query ?? "").trim();
  const dryRun = Boolean(input.dryRun);
  const limit = input.limit ?? 50;

  let defaultJumpMode: QuickJumpAction = "new-workspace";
  if (options?.readSettings) {
    try {
      const st = await options.readSettings();
      if (st.status === "ready" && "values" in st && st.values.quickJumpDefaultAction) {
        defaultJumpMode = st.values.quickJumpDefaultAction;
      }
    } catch {
      // Fallback to default
    }
  }
  const jumpMode: QuickJumpAction = input.jumpMode ?? defaultJumpMode;

  type RawProjectItem = {
    projectId: string;
    projectKey?: string | null;
    projectDisplayName?: string;
    projectCustomName?: string | null;
    projectRootPath?: string;
    projectKind?: "directory" | "git" | "non_git";
  };

  type RawWorkspaceItem = {
    id: string;
    projectId?: string | null;
    projectDisplayName?: string;
    projectCustomName?: string | null;
    projectRootPath?: string;
    workspaceDirectory?: string;
    projectKind?: "directory" | "git" | "non_git";
    workspaceKind?: string;
    name?: string;
    title?: string | null;
    pinnedAt?: string | null;
    internal?: boolean;
    background?: boolean;
    archivingAt?: string | null;
    status?: string;
    statusEnteredAt?: string | null;
    activityAt?: string | null;
    updatedAt?: string | null;
    createdAt?: string | null;
    lastUserMessageAt?: string | null;
  };

  let rawProjects: RawProjectItem[] = [];
  let rawWorkspaces: RawWorkspaceItem[] = [];

  const [projSettled, wsSettled, agentsByWorkspaceId] = await Promise.all([
    cachedListProjects(context).catch(() => null),
    cachedListWorkspaces(context).catch(() => null),
    loadQuickJumpAgentsByWorkspace(),
  ]);
  if (Array.isArray(projSettled?.projects)) {
    rawProjects = projSettled.projects as RawProjectItem[];
  }
  if (Array.isArray(wsSettled?.entries)) {
    rawWorkspaces = wsSettled.entries as RawWorkspaceItem[];
  }

  const activeWorkspaces = rawWorkspaces.filter(
    (w) => !w.archivingAt && !w.internal && !w.background,
  );

  const projectMap = new Map<
    string,
    {
      projectId: string;
      projectKey: string | null;
      projectName: string;
      projectRootPath: string;
      projectKind: "directory" | "git" | "non_git";
      workspaces: RawWorkspaceItem[];
    }
  >();

  const projectByPath = new Map<string, string>();

  for (const p of rawProjects) {
    if (!p?.projectId) continue;
    const rootPath = path.normalize(expandHome(p.projectRootPath || os.homedir()));
    const name =
      (p.projectCustomName ?? "").trim() ||
      (p.projectDisplayName ?? "").trim() ||
      path.basename(rootPath) ||
      p.projectId;
    projectMap.set(p.projectId, {
      projectId: p.projectId,
      projectKey: p.projectKey ?? null,
      projectName: name,
      projectRootPath: rootPath,
      projectKind: p.projectKind ?? "directory",
      workspaces: [],
    });
    projectByPath.set(rootPath, p.projectId);
  }

  for (const ws of activeWorkspaces) {
    const wsRoot = path.normalize(
      expandHome(ws.projectRootPath || ws.workspaceDirectory || os.homedir()),
    );
    const resolvedProjectId =
      (ws.projectId && projectMap.has(ws.projectId) ? ws.projectId : null) ??
      projectByPath.get(wsRoot) ??
      ws.projectId ??
      `prj_dir_${path.basename(wsRoot)}`;

    let group = projectMap.get(resolvedProjectId);
    if (!group) {
      const fallbackName =
        (ws.projectCustomName ?? "").trim() ||
        (ws.projectDisplayName ?? "").trim() ||
        path.basename(wsRoot) ||
        resolvedProjectId;
      group = {
        projectId: resolvedProjectId,
        projectKey: null,
        projectName: fallbackName,
        projectRootPath: wsRoot,
        projectKind: ws.projectKind ?? "directory",
        workspaces: [],
      };
      projectMap.set(resolvedProjectId, group);
      projectByPath.set(wsRoot, resolvedProjectId);
    }
    group.workspaces.push(ws);
  }

  const allCandidates: ProjectJumpCandidate[] = [];
  let emptyProjects = 0;
  const cleanQueryNeedle = query.trim().replace(/^#/, "").toLowerCase();

  for (const group of projectMap.values()) {
    const sortedWs = [...group.workspaces].sort((a, b) => {
      // 1. Pinned workspaces first
      const aPinned = Boolean(a.pinnedAt);
      const bPinned = Boolean(b.pinnedAt);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      // 2. Non-worktree (root directory) before isolated worktrees when timestamps are close
      const aIsRoot = a.workspaceKind !== "worktree";
      const bIsRoot = b.workspaceKind !== "worktree";
      const aTime = pickWorkspaceTimestampMs(a);
      const bTime = pickWorkspaceTimestampMs(b);
      if (Math.abs(aTime - bTime) > 60_000 && aTime !== bTime) {
        return bTime - aTime;
      }
      if (aIsRoot !== bIsRoot) return aIsRoot ? -1 : 1;
      return bTime - aTime;
    });

    const primaryWs = sortedWs[0] ?? null;
    const latestMs = sortedWs.reduce(
      (max, w) => Math.max(max, pickWorkspaceTimestampMs(w)),
      0,
    );
    const lastActivityIso = latestMs > 0 ? new Date(latestMs).toISOString() : null;
    const lastActivityRelative = latestMs > 0 ? formatRelativeTime(latestMs) : "idle";
    const hasRunningAgent = sortedWs.some(
      (w) =>
        w.status === "running" ||
        w.status === "needs_input" ||
        w.status === "attention",
    );
    if (sortedWs.length === 0) {
      emptyProjects += 1;
    }

    const shortPath = shortenHomePath(group.projectRootPath);
    const primaryTitle =
      (primaryWs?.title ?? "").trim() || (primaryWs?.name ?? "").trim() || null;

    const searchTokenSet = new Set<string>();
    const addSearchToken = (tok: string | null | undefined) => {
      const cleaned = (tok ?? "").trim();
      if (!cleaned) return;
      if (searchTokenSet.size < MAX_SEARCH_TOKENS_PER_PROJECT) {
        searchTokenSet.add(cleaned);
      }
    };
    let matchedWorkspaceId: string | null = null;
    let matchedAgentId: string | null = null;
    let matchedAgentShortId: string | null = null;
    let matchedAgentTitle: string | null = null;

    for (const w of sortedWs) {
      if (w.id) {
        const wTitle = (w.title ?? w.name ?? "").trim();
        if (wTitle) addSearchToken(wTitle);
        if (
          cleanQueryNeedle.length >= 4 &&
          !matchedWorkspaceId &&
          (w.id.toLowerCase() === cleanQueryNeedle ||
            w.id.toLowerCase().replace(/^wks_/, "").startsWith(cleanQueryNeedle))
        ) {
          matchedWorkspaceId = w.id;
        }
        const wsAgents = agentsByWorkspaceId.get(w.id) ?? [];
        for (const ag of wsAgents) {
          addSearchToken(ag.agentId);
          addSearchToken(ag.title);
          if (ag.providerSessionId) {
            addSearchToken(ag.providerSessionId);
          }
          if (
            cleanQueryNeedle.length >= 4 &&
            !matchedAgentId &&
            (ag.agentId.toLowerCase().startsWith(cleanQueryNeedle) ||
              (ag.providerSessionId &&
                ag.providerSessionId.toLowerCase().startsWith(cleanQueryNeedle)))
          ) {
            matchedWorkspaceId = w.id;
            matchedAgentId = ag.agentId;
            matchedAgentShortId = ag.agentId.slice(0, 7);
            matchedAgentTitle = ag.title;
          }
        }
      }
    }

    const searchTokens = Array.from(searchTokenSet);
    const workspaceIds = sortedWs.map((w) => w.id);

    const baseScore = scoreProjectJumpQuery(
      {
        projectName: group.projectName,
        projectRootPath: group.projectRootPath,
        shortPath,
        primaryWorkspaceTitle: primaryTitle,
        workspaceIds,
        searchTokens,
      },
      query,
    );

    allCandidates.push({
      projectId: group.projectId,
      projectKey: group.projectKey,
      projectName: group.projectName,
      projectRootPath: group.projectRootPath,
      shortPath,
      projectKind: group.projectKind,
      activeWorkspaceCount: sortedWs.length,
      primaryWorkspaceId: primaryWs?.id ?? null,
      primaryWorkspaceTitle: primaryTitle,
      workspaceIds,
      searchTokens,
      matchedWorkspaceId,
      matchedAgentId,
      matchedAgentShortId,
      matchedAgentTitle,
      hasRunningAgent,
      lastActivityIso,
      lastActivityRelative,
      score: baseScore,
    });
  }

  const matchedCandidates = allCandidates
    .filter((c) => c.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aMs = a.lastActivityIso ? Date.parse(a.lastActivityIso) : 0;
      const bMs = b.lastActivityIso ? Date.parse(b.lastActivityIso) : 0;
      if (bMs !== aMs) return bMs - aMs;
      if (b.activeWorkspaceCount !== a.activeWorkspaceCount) {
        return b.activeWorkspaceCount - a.activeWorkspaceCount;
      }
      return a.projectName.localeCompare(b.projectName);
    })
    .slice(0, limit);

  if (action === "list") {
    return {
      ok: true,
      action: "list" as const,
      jumpMode,
      dryRun,
      query,
      totalProjects: allCandidates.length,
      totalActiveWorkspaces: activeWorkspaces.length,
      emptyProjects,
      candidates: matchedCandidates,
      selectedCandidate: matchedCandidates[0] ?? null,
      targetWorkspaceId:
        matchedCandidates[0]?.matchedWorkspaceId ??
        matchedCandidates[0]?.primaryWorkspaceId ??
        null,
      targetAgentId: matchedCandidates[0]?.matchedAgentId ?? null,
      targetProjectId: matchedCandidates[0]?.projectId ?? null,
      targetProjectKey: matchedCandidates[0]?.projectKey ?? null,
      targetProjectName: matchedCandidates[0]?.projectName ?? null,
      targetDirectory: matchedCandidates[0]?.projectRootPath ?? null,
      createdWorkspace: false,
      message: `Indexed ${allCandidates.length} project workspaces (${matchedCandidates.length} matched${query ? ` for "${query}"` : ""})`,
      durationMs: Date.now() - startMs,
      recentActions: getRecentActionLogs().slice(0, 8),
    };
  }

  // action === "jump"
  const explicitProjectId = (input.projectId ?? "").trim();
  const targetCandidate = explicitProjectId
    ? allCandidates.find(
        (c) =>
          c.projectId === explicitProjectId ||
          c.projectKey === explicitProjectId ||
          c.primaryWorkspaceId === explicitProjectId ||
          Boolean(c.workspaceIds?.includes(explicitProjectId)) ||
          Boolean(c.searchTokens?.some((t) => t.toLowerCase() === explicitProjectId.toLowerCase())) ||
          c.projectName.toLowerCase() === explicitProjectId.toLowerCase(),
      ) ?? matchedCandidates[0] ?? null
    : matchedCandidates[0] ?? null;

  if (!targetCandidate) {
    const durationMs = Date.now() - startMs;
    const msg = query
      ? `No project workspace matched "${query}"`
      : "No project workspace found to jump to";
    return {
      ok: false,
      action: "jump" as const,
      jumpMode,
      dryRun,
      query,
      totalProjects: allCandidates.length,
      totalActiveWorkspaces: activeWorkspaces.length,
      emptyProjects,
      candidates: matchedCandidates,
      selectedCandidate: null,
      targetWorkspaceId: null,
      targetAgentId: null,
      targetProjectId: null,
      targetProjectKey: null,
      targetProjectName: null,
      targetDirectory: null,
      createdWorkspace: false,
      message: msg,
      durationMs,
      recentActions: getRecentActionLogs().slice(0, 8),
    };
  }

  const hasSpecificSessionMatch = Boolean(
    targetCandidate.matchedWorkspaceId || targetCandidate.matchedAgentId,
  );
  const effectiveJumpMode: QuickJumpAction =
    hasSpecificSessionMatch && !input.jumpMode && jumpMode === "new-workspace"
      ? "open-latest"
      : jumpMode;

  let targetWorkspaceId: string | null =
    targetCandidate.matchedWorkspaceId ?? targetCandidate.primaryWorkspaceId;
  const targetAgentId: string | null = targetCandidate.matchedAgentId ?? null;
  let createdWorkspace = false;
  let message = "";

  try {
    if (effectiveJumpMode === "locate-sidebar") {
      targetWorkspaceId = null;
      message = dryRun
        ? `Dry-run: will expand and scroll sidebar to "${targetCandidate.projectName}" (${targetCandidate.activeWorkspaceCount} threads)`
        : `Located "${targetCandidate.projectName}" in sidebar (${targetCandidate.activeWorkspaceCount} threads)`;
    } else if (effectiveJumpMode === "new-workspace") {
      targetWorkspaceId = null;
      message = dryRun
        ? `Dry-run: will open New Workspace composer for "${targetCandidate.projectName}" (${targetCandidate.shortPath})`
        : `Opened New Workspace in "${targetCandidate.projectName}"`;
    } else if (effectiveJumpMode === "create-new") {
      if (dryRun) {
        message = `Dry-run: will create a fresh workspace inside "${targetCandidate.projectName}" (${targetCandidate.shortPath})`;
      } else {
        const importRes = await handleImportFolderWorkspace(
          {
            paths: [targetCandidate.projectRootPath],
            mode: "always-create",
            source: "ui",
          },
          context,
        );
        if (importRes.ok && importRes.primaryWorkspaceId) {
          targetWorkspaceId = importRes.primaryWorkspaceId;
          createdWorkspace = true;
          message = `Created fresh workspace in "${targetCandidate.projectName}" (${targetWorkspaceId})`;
        } else {
          message = importRes.message;
        }
      }
    } else {
      // effectiveJumpMode === "open-latest"
      if (targetWorkspaceId) {
        const agentSuffix = targetCandidate.matchedAgentShortId
          ? ` · agent #${targetCandidate.matchedAgentShortId}`
          : "";
        message = dryRun
          ? `Dry-run: will jump to "${targetCandidate.projectName}" (${targetWorkspaceId}${agentSuffix}, ${targetCandidate.activeWorkspaceCount} threads)`
          : `Jumped to "${targetCandidate.projectName}" (${targetWorkspaceId}${agentSuffix})`;
      } else if (dryRun) {
        message = `Dry-run: "${targetCandidate.projectName}" has 0 active threads — will open clean workspace in ${targetCandidate.shortPath}`;
      } else {
        const importRes = await handleImportFolderWorkspace(
          {
            paths: [targetCandidate.projectRootPath],
            mode: "open-or-create",
            source: "ui",
          },
          context,
        );
        if (importRes.ok && importRes.primaryWorkspaceId) {
          targetWorkspaceId = importRes.primaryWorkspaceId;
          createdWorkspace = importRes.createdCount > 0;
          message = `Opened workspace "${targetCandidate.projectName}" (${targetWorkspaceId})`;
        } else {
          message = importRes.message;
        }
      }
    }
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }

  const durationMs = Date.now() - startMs;
  const ok =
    effectiveJumpMode === "locate-sidebar" || effectiveJumpMode === "new-workspace"
      ? true
      : Boolean(targetWorkspaceId) || dryRun;

  recordActionLog({
    target: "workspace-jump",
    resolvedPath: `${targetCandidate.projectName}${targetWorkspaceId ? `#${targetWorkspaceId}` : "#sidebar"}`,
    ok,
    durationMs,
    message,
  });

  return {
    ok,
    action: "jump" as const,
    jumpMode: effectiveJumpMode,
    dryRun,
    query,
    totalProjects: allCandidates.length,
    totalActiveWorkspaces: activeWorkspaces.length,
    emptyProjects,
    candidates: matchedCandidates,
    selectedCandidate: targetCandidate,
    targetWorkspaceId,
    targetAgentId,
    targetProjectId: targetCandidate.projectId,
    targetProjectKey: targetCandidate.projectKey,
    targetProjectName: targetCandidate.projectName,
    targetDirectory: targetCandidate.projectRootPath,
    createdWorkspace,
    message,
    durationMs,
    recentActions: getRecentActionLogs().slice(0, 8),
  };
}

interface RawWorkspaceDiskEntry {
  workspaceId?: string;
  id?: string;
  title?: string | null;
  displayName?: string | null;
  name?: string | null;
  pinnedAt?: string | number | null;
  archivedAt?: string | number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

async function loadActiveWorkspacesForPinAudit(
  context: PluginHandlerContext,
  options?: {
    paseoDir?: string;
    auditWorkspaces?: PinTitleMismatchWorkspaceInput[];
  },
): Promise<PinTitleMismatchWorkspaceInput[]> {
  if (options?.auditWorkspaces) {
    return options.auditWorkspaces;
  }

  const paseoDir = options?.paseoDir ?? path.join(os.homedir(), ".paseo");
  const wsPath = path.join(paseoDir, "projects", "workspaces.json");
  const agentsRoot = path.join(paseoDir, "agents");

  const [diskRaw, agentIdx] = await Promise.all([
    readJsonFileCached<RawWorkspaceDiskEntry[]>(wsPath, { statTtlMs: 0 }).catch(() => null),
    getAgentIndex({ agentsRoot }).catch(() => null),
  ]);

  const primaryTitleForWorkspace = (wsId: string): string | null => {
    if (!agentIdx) return null;
    const normKey = normalizeAgentWorkspaceKey(wsId);
    const records = agentIdx.byNormalizedWorkspaceId.get(normKey) ?? [];
    const usable = records
      .filter((r) => !r.internal && !r.isTitleGenerator && typeof r.title === "string" && r.title.trim())
      .sort((a, b) => (a.createdAtMs ?? Number.MAX_SAFE_INTEGER) - (b.createdAtMs ?? Number.MAX_SAFE_INTEGER));
    return usable[0]?.title?.trim() ?? null;
  };

  if (Array.isArray(diskRaw) && diskRaw.length > 0) {
    const active: PinTitleMismatchWorkspaceInput[] = [];
    for (const row of diskRaw) {
      if (!row || typeof row !== "object" || row.archivedAt) continue;
      const wsId = stripWorkspaceServerPrefix(row.workspaceId ?? row.id);
      if (!wsId) continue;
      const rawTitle =
        (typeof row.title === "string" && row.title.trim()) ||
        (typeof row.displayName === "string" && row.displayName.trim() && row.displayName.trim() !== "main"
          ? row.displayName.trim()
          : typeof row.name === "string" && row.name.trim() && row.name.trim() !== "main"
            ? row.name.trim()
            : "");
      active.push({
        workspaceId: wsId,
        title: rawTitle,
        pinned: Boolean(row.pinnedAt),
        createdAt: row.createdAt ?? null,
        updatedAt: row.updatedAt ?? null,
        primaryAgentTitle: primaryTitleForWorkspace(wsId),
      });
    }
    return active;
  }

  const list = await context.paseo.workspaces?.list?.();
  const entries = Array.isArray(list?.entries) ? list.entries : [];
  return entries
    .map((entry) => {
      const wsId = stripWorkspaceServerPrefix(entry.id);
      if (!wsId) return null;
      const rawTitle =
        (typeof entry.title === "string" && entry.title.trim()) ||
        (typeof entry.name === "string" && entry.name.trim() && entry.name.trim() !== "main"
          ? entry.name.trim()
          : "");
      return {
        workspaceId: wsId,
        title: rawTitle,
        pinned: Boolean((entry as { pinnedAt?: unknown }).pinnedAt),
        createdAt: (entry as { createdAt?: string | null }).createdAt ?? null,
        updatedAt: (entry as { updatedAt?: string | null }).updatedAt ?? null,
        primaryAgentTitle: primaryTitleForWorkspace(wsId),
      } satisfies PinTitleMismatchWorkspaceInput;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
}

export async function handleManagePinPrefix(
  input: RpcInput<typeof managePinPrefixRpc>,
  context: PluginHandlerContext,
  options?: {
    readSettings?: () => Promise<{
      status: string;
      values?: { enablePinTitlePrefix?: boolean; pinTitlePrefix?: string };
    }>;
    paseoDir?: string;
    auditWorkspaces?: PinTitleMismatchWorkspaceInput[];
  },
): Promise<RpcOutput<typeof managePinPrefixRpc>> {
  const startMs = Date.now();
  const action = input.action ?? "status";
  let configuredPrefix = "[pin] ";
  if (options?.readSettings) {
    try {
      const s = await options.readSettings();
      if (s.status === "ready" && s.values?.pinTitlePrefix) {
        configuredPrefix = s.values.pinTitlePrefix;
      }
    } catch {
      // Fallback to default
    }
  }
  const prefix = normalizePinPrefix(input.prefix ?? configuredPrefix);
  const targetWsId = stripWorkspaceServerPrefix(input.workspaceId);

  try {
    if (action === "audit_mismatches" || action === "repair_mismatch") {
      const activeWorkspaces = await loadActiveWorkspacesForPinAudit(context, options);
      const allMismatches = detectPinTitleMismatches(activeWorkspaces, prefix);
      const scopedMismatches = targetWsId
        ? allMismatches.filter((m) => m.workspaceId === targetWsId)
        : allMismatches;

      const pinnedActive = activeWorkspaces.filter((w) => w.pinned);
      const withPrefixCount = pinnedActive.filter((w) => hasPinPrefix(w.title, prefix)).length;
      const missingPrefixCount = pinnedActive.length - withPrefixCount;

      if (action === "audit_mismatches") {
        const message =
          scopedMismatches.length === 0
            ? `Audit clean: 0 mismatched or duplicated "${prefix.trim()}" workspace titles across ${activeWorkspaces.length} active workspaces`
            : `Audit found ${scopedMismatches.length} suspect workspace title mismatch(es) across ${activeWorkspaces.length} active workspaces`;
        return {
          ok: true,
          action,
          prefix,
          pinnedCount: pinnedActive.length,
          withPrefixCount,
          missingPrefixCount,
          updatedCount: 0,
          blockedCount: 0,
          mismatchCount: scopedMismatches.length,
          repairedCount: 0,
          items: [],
          mismatches: scopedMismatches,
          message,
          durationMs: Date.now() - startMs,
        };
      }

      if (!targetWsId) {
        return {
          ok: false,
          action,
          prefix,
          pinnedCount: pinnedActive.length,
          withPrefixCount,
          missingPrefixCount,
          updatedCount: 0,
          blockedCount: 0,
          mismatchCount: allMismatches.length,
          repairedCount: 0,
          items: [],
          mismatches: allMismatches,
          message: "repair_mismatch requires workspaceId",
          durationMs: Date.now() - startMs,
        };
      }

      const targetWs = activeWorkspaces.find((w) => w.workspaceId === targetWsId);
      const matchedIssue = allMismatches.find((m) => m.workspaceId === targetWsId);
      if (!targetWs) {
        return {
          ok: false,
          action,
          prefix,
          pinnedCount: pinnedActive.length,
          withPrefixCount,
          missingPrefixCount,
          updatedCount: 0,
          blockedCount: 0,
          mismatchCount: allMismatches.length,
          repairedCount: 0,
          items: [],
          mismatches: allMismatches,
          message: `Workspace ${targetWsId} not found in active workspaces`,
          durationMs: Date.now() - startMs,
        };
      }

      const resolvedNextTitle =
        input.targetTitle !== undefined
          ? input.targetTitle
          : matchedIssue
            ? matchedIssue.suggestedTitle
            : targetWs.primaryAgentTitle
              ? targetWs.pinned
                ? applyPinPrefix(targetWs.primaryAgentTitle, prefix)
                : targetWs.primaryAgentTitle
              : null;

      if (input.dryRun) {
        return {
          ok: true,
          action,
          prefix,
          pinnedCount: pinnedActive.length,
          withPrefixCount,
          missingPrefixCount,
          updatedCount: 0,
          blockedCount: 0,
          mismatchCount: scopedMismatches.length,
          repairedCount: 0,
          items: [
            {
              workspaceId: targetWsId,
              title: (targetWs.title ?? "").trim(),
              pinned: targetWs.pinned,
              hasPrefix: hasPinPrefix(targetWs.title, prefix),
              proposedTitle: resolvedNextTitle,
              updated: false,
            },
          ],
          mismatches: scopedMismatches,
          message: `Dry-run: would restore ${targetWsId} from "${(targetWs.title ?? "").trim()}" to "${resolvedNextTitle ?? ""}"`,
          durationMs: Date.now() - startMs,
        };
      }

      const ref = context.paseo.workspaces.ref(targetWsId);
      await ref.setTitle(resolvedNextTitle);
      recordActionLog({
        target: "workspace-meta",
        resolvedPath: targetWsId,
        ok: true,
        durationMs: Date.now() - startMs,
        message: `Repaired mismatched workspace title on ${targetWsId}: "${(targetWs.title ?? "").trim()}" -> "${resolvedNextTitle ?? ""}"`,
      });

      return {
        ok: true,
        action,
        prefix,
        pinnedCount: pinnedActive.length,
        withPrefixCount,
        missingPrefixCount,
        updatedCount: 1,
        blockedCount: 0,
        mismatchCount: Math.max(0, allMismatches.length - (matchedIssue ? 1 : 0)),
        repairedCount: 1,
        items: [
          {
            workspaceId: targetWsId,
            title: (targetWs.title ?? "").trim(),
            pinned: targetWs.pinned,
            hasPrefix: hasPinPrefix(resolvedNextTitle, prefix),
            proposedTitle: resolvedNextTitle,
            updated: true,
          },
        ],
        mismatches: allMismatches.filter((m) => m.workspaceId !== targetWsId),
        message: `Restored ${targetWsId} title to "${resolvedNextTitle ?? "(default)"}"`,
        durationMs: Date.now() - startMs,
      };
    }

    const list = await context.paseo.workspaces?.list?.();
    const entries = Array.isArray(list?.entries) ? list.entries : [];
    const items: RpcOutput<typeof managePinPrefixRpc>["items"] = [];
    let withPrefixCount = 0;
    let missingPrefixCount = 0;
    let updatedCount = 0;
    let blockedCount = 0;

    for (const entry of entries) {
      const wsId = stripWorkspaceServerPrefix(entry.id);
      if (!wsId) continue;
      if (targetWsId && wsId !== targetWsId) continue;
      const pinned = Boolean((entry as { pinnedAt?: unknown }).pinnedAt);
      if (!pinned && !targetWsId) continue;

      const rawTitle =
        (typeof entry.title === "string" && entry.title.trim()) ||
        (typeof entry.name === "string" && entry.name.trim() && entry.name.trim() !== "main"
          ? entry.name.trim()
          : "");
      const has = hasPinPrefix(rawTitle, prefix);
      if (pinned) {
        if (has) withPrefixCount += 1;
        else missingPrefixCount += 1;
      }

      const sync = computePinSyncedTitle(rawTitle, pinned, prefix);
      let updated = false;
      if (action === "sync" && !input.dryRun && sync.changed) {
        const invariant = assertPinTitleBasePreserved(rawTitle, sync.nextTitle, pinned, prefix);
        if (!invariant.ok) {
          blockedCount += 1;
          recordActionLog({
            target: "workspace-meta",
            resolvedPath: wsId,
            ok: false,
            durationMs: Date.now() - startMs,
            message: `Blocked pin prefix sync on ${wsId} (${invariant.reason}): "${rawTitle}" -> "${sync.nextTitle ?? ""}"`,
          });
        } else {
          const ref = context.paseo.workspaces.ref(wsId);
          await ref.setTitle(sync.nextTitle);
          updated = true;
          updatedCount += 1;
          recordActionLog({
            target: "workspace-meta",
            resolvedPath: wsId,
            ok: true,
            durationMs: Date.now() - startMs,
            message: `Synced pin prefix on ${wsId}: "${rawTitle}" -> "${sync.nextTitle ?? ""}"`,
          });
        }
      }

      items.push({
        workspaceId: wsId,
        title: rawTitle,
        pinned,
        hasPrefix: has,
        proposedTitle: sync.changed ? sync.nextTitle : rawTitle || null,
        updated,
      });
    }

    const pinnedCount = items.filter((i) => i.pinned).length;
    const message =
      action === "sync"
        ? input.dryRun
          ? `Dry-run: ${missingPrefixCount} pinned session(s) would receive "${prefix.trim()}"`
          : `Synced "${prefix.trim()}" prefix on ${updatedCount} pinned session(s) (${pinnedCount} pinned total${blockedCount > 0 ? `, ${blockedCount} blocked` : ""})`
        : `Pinned sessions: ${pinnedCount} (${withPrefixCount} with prefix, ${missingPrefixCount} missing)`;

    return {
      ok: true,
      action,
      prefix,
      pinnedCount,
      withPrefixCount,
      missingPrefixCount,
      updatedCount,
      blockedCount,
      items,
      message,
      durationMs: Date.now() - startMs,
    };
  } catch (err) {
    return {
      ok: false,
      action,
      prefix,
      pinnedCount: 0,
      withPrefixCount: 0,
      missingPrefixCount: 0,
      updatedCount: 0,
      blockedCount: 0,
      items: [],
      message: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startMs,
    };
  }
}

export * from "./schedule-runs-handlers";
export * from "./voice-stt-handlers";
export * from "./agent-history-handlers";






const tableReorderWriteLocks = new Map<string, Promise<unknown>>();

async function withTableFileWriteLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const prev = tableReorderWriteLocks.get(filePath) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  tableReorderWriteLocks.set(
    filePath,
    next.finally(() => {
      if (tableReorderWriteLocks.get(filePath) === next) {
        tableReorderWriteLocks.delete(filePath);
      }
    }),
  );
  return next;
}

export async function handleReorderMarkdownTable(
  input: RpcInput<typeof reorderMarkdownTableRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof reorderMarkdownTableRpc>> {
  const start = Date.now();
  const workspaceRoot = await resolveWorkspaceDirectory(
    context,
    input.workspaceId,
    input.workspaceRoot,
  );

  // Fast-path direct candidate before falling back to full filesystem scan
  const cleaned = stripLineSuffix(expandHome(input.filePath));
  const directCandidate = path.isAbsolute(cleaned)
    ? path.normalize(cleaned)
    : path.resolve(workspaceRoot, cleaned);
  let resolvedPath = directCandidate;
  try {
    const st = await fs.stat(directCandidate);
    if (!st.isFile()) {
      resolvedPath = (await resolveBestPath(input.filePath, workspaceRoot, [])).resolvedPath;
    }
  } catch {
    resolvedPath = (await resolveBestPath(input.filePath, workspaceRoot, [])).resolvedPath;
  }

  return withTableFileWriteLock(resolvedPath, async () => {
    let content: string;
    try {
      content = await fs.readFile(resolvedPath, "utf-8");
    } catch (err) {
      return {
        ok: false,
        changed: false,
        dryRun: !!input.dryRun,
        resolvedPath,
        tableIndex: -1,
        startLine: -1,
        endLine: -1,
        previousHeaders: [],
        nextHeaders: [],
        message: `Failed to read Markdown file (${err instanceof Error ? err.message : String(err)})`,
        durationMs: Date.now() - start,
      };
    }

    const result = reorderMarkdownTableInDocument(content, {
      tableIndex: input.tableIndex,
      expectedHeaders: input.expectedHeaders,
      firstRowCells: input.firstRowCells,
      columnOrder: input.columnOrder,
    });

    if (result.ok && result.changed && !input.dryRun) {
      const tmpPath = `${resolvedPath}.paseo-tbl-${process.pid}-${Date.now()}.tmp`;
      await fs.writeFile(tmpPath, result.updatedMarkdown, "utf-8");
      await fs.rename(tmpPath, resolvedPath);
    }

    return {
      ok: result.ok,
      changed: result.ok ? result.changed : false,
      dryRun: !!input.dryRun,
      resolvedPath,
      tableIndex: result.ok ? result.tableIndex : -1,
      startLine: result.ok ? result.startLine : -1,
      endLine: result.ok ? result.endLine : -1,
      previousHeaders: result.ok ? result.previousHeaders : [],
      nextHeaders: result.ok ? result.nextHeaders : [],
      previewTableMarkdown: result.ok ? result.previewTableMarkdown : undefined,
      message: result.ok
        ? result.changed
          ? "Table reordered"
          : "No change needed"
        : result.error,
      durationMs: Date.now() - start,
    };
  });
}

const MAX_READ_MARKDOWN_BYTES = 5 * 1024 * 1024;

export async function handleReadMarkdownSource(
  input: RpcInput<typeof readMarkdownSourceRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof readMarkdownSourceRpc>> {
  const start = Date.now();
  const cleaned = stripLineSuffix(expandHome(input.filePath));
  let resolvedPath = path.isAbsolute(cleaned) ? path.normalize(cleaned) : "";
  let foundAbsoluteDirectly = false;
  if (resolvedPath) {
    try {
      const st = await fs.stat(resolvedPath);
      if (st.isFile()) {
        foundAbsoluteDirectly = true;
      }
    } catch {
      // Fall through to workspace resolution
    }
  }
  if (!foundAbsoluteDirectly) {
    const workspaceRoot = await resolveWorkspaceDirectory(
      context,
      input.workspaceId,
      input.workspaceRoot,
    );
    const directCandidate = path.isAbsolute(cleaned)
      ? path.normalize(cleaned)
      : path.resolve(workspaceRoot, cleaned);
    resolvedPath = directCandidate;
    try {
      const st = await fs.stat(directCandidate);
      if (!st.isFile()) {
        resolvedPath = (await resolveBestPath(input.filePath, workspaceRoot, [])).resolvedPath;
      }
    } catch {
      resolvedPath = (await resolveBestPath(input.filePath, workspaceRoot, [])).resolvedPath;
    }
  }

  try {
    const stat = await fs.stat(resolvedPath);
    if (!stat.isFile()) {
      return {
        ok: false,
        resolvedPath,
        content: "",
        lineCount: 0,
        sizeBytes: 0,
        message: "Target is not a file",
        durationMs: Date.now() - start,
      };
    }
    if (stat.size > MAX_READ_MARKDOWN_BYTES) {
      return {
        ok: false,
        resolvedPath,
        content: "",
        lineCount: 0,
        sizeBytes: stat.size,
        message: `File exceeds ${MAX_READ_MARKDOWN_BYTES} bytes limit`,
        durationMs: Date.now() - start,
      };
    }

    const content = await fs.readFile(resolvedPath, "utf-8");
    const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;

    let matchedTableMarkdown: string | undefined;
    if (
      typeof input.columnCount === "number" ||
      typeof input.tableIndex === "number" ||
      (input.expectedHeaders && input.expectedHeaders.length > 0)
    ) {
      const tables = parseMarkdownTables(content);
      const colCount =
        typeof input.columnCount === "number"
          ? input.columnCount
          : input.expectedHeaders?.length ?? 0;
      if (colCount > 0) {
        const hit = locateTargetMarkdownTable(tables, {
          tableIndex: input.tableIndex,
          expectedHeaders: input.expectedHeaders,
          firstRowCells: input.firstRowCells,
          columnCount: colCount,
        });
        if (hit) {
          matchedTableMarkdown = hit.rawMarkdown;
        }
      } else if (typeof input.tableIndex === "number" && tables[input.tableIndex]) {
        matchedTableMarkdown = tables[input.tableIndex]!.rawMarkdown;
      }
    }

    return {
      ok: true,
      resolvedPath,
      content,
      lineCount,
      sizeBytes: stat.size,
      matchedTableMarkdown,
      message: "Read Markdown source",
      durationMs: Date.now() - start,
    };
  } catch (err) {
    return {
      ok: false,
      resolvedPath,
      content: "",
      lineCount: 0,
      sizeBytes: 0,
      message: `Failed to read Markdown file (${err instanceof Error ? err.message : String(err)})`,
      durationMs: Date.now() - start,
    };
  }
}
