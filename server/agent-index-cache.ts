/**
 * Shared two-level incremental agent index cache (`~/.paseo/agents/`),
 * mtime+size JSON file cache, and peer outbox cache for all server RPC handlers.
 *
 * Level 1: bucket directory `mtimeMs` — Paseo writes agent records atomically
 * (temp file + rename), bumping the parent bucket directory's `mtimeMs`.
 * Unchanged non-tiny buckets skip both `readdir` and per-file `stat` calls
 * (<1ms across ~80 buckets instead of ~700ms of per-file stats).
 *
 * Level 2: per-file `mtimeMs:size` — inside changed (or small `<= 16`-file)
 * buckets, only files whose `mtimeMs` or `size` changed are read and parsed.
 *
 * Concurrency: single-flight promise coalescing per `agentsRoot` ensures
 * concurrent RPCs share one incremental scan instead of stampeding libuv's
 * threadpool.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_AGENT_INDEX_HOT_MEMO_TTL_MS = 3_000;
const SMALL_BUCKET_DEEP_STAT_THRESHOLD = 16;
const FILE_SCAN_CONCURRENCY = 32;
const MAX_AGENT_JSON_BYTES = 512 * 1024;
const VALID_CONV_ID_RE = /^[A-Za-z0-9-]+$/;

export interface RawAgentDiskJson {
  id?: string;
  workspaceId?: string | null;
  provider?: string;
  model?: string | null;
  title?: string | null;
  name?: string | null;
  cwd?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastActivityAt?: string | null;
  archivedAt?: string | null;
  lastStatus?: string | null;
  internal?: boolean;
  labels?: Record<string, string>;
  config?: {
    model?: string | null;
    systemPrompt?: string | null;
  };
  runtimeInfo?: {
    provider?: string | null;
    sessionId?: string | null;
  };
  persistence?: {
    provider?: string | null;
    sessionId?: string | null;
    data?: {
      conversationId?: string | null;
      sessionId?: string | null;
    };
    metadata?: {
      pluginProviderPersistence?: {
        data?: {
          conversationId?: string | null;
          sessionId?: string | null;
        };
      };
    };
  } | null;
}

export interface CachedAgentRecord {
  id: string;
  shortId: string;
  filePath: string;
  bucket: string;
  archived: boolean;
  mtimeMs: number;
  size: number;
  workspaceId: string | null;
  normalizedWorkspaceId: string;
  provider: string;
  model: string | null;
  title: string | null;
  cwd: string | null;
  createdAt: string | null;
  createdAtMs: number | null;
  updatedAt: string | null;
  lastActivityAt: string | null;
  updatedAtMs: number;
  archivedAt: string | null;
  lastStatus: string | null;
  internal: boolean;
  isTitleGenerator: boolean;
  labels: Record<string, string> | undefined;
  /** Non-plugin persistence/runtime sessionId (e.g. Claude UUID). */
  sessionId: string | null;
  /** Extracted Antigravity conversationId (from persistence metadata or `plugin:` JSON). */
  conversationId: string | null;
  /** Preferred external provider session id (conversationId ?? sessionId). */
  providerSessionId: string | null;
}

export interface AgentIndexTelemetry {
  totalCalls: number;
  hotMemoHits: number;
  incrementalRefreshes: number;
  coalescedWaiters: number;
  lastRefreshDurationMs: number;
  lastFilesRead: number;
  lastFileCacheHits: number;
  lastBucketSkips: number;
  cachedFilesCount: number;
}

export interface AgentIndexSnapshot {
  agentsRoot: string;
  builtAtMs: number;
  hasReadErrors: boolean;
  records: CachedAgentRecord[];
  activeRecords: CachedAgentRecord[];
  byId: Map<string, CachedAgentRecord>;
  byShortId: Map<string, CachedAgentRecord[]>;
  byWorkspaceId: Map<string, CachedAgentRecord[]>;
  byNormalizedWorkspaceId: Map<string, CachedAgentRecord[]>;
  byConversationId: Map<string, CachedAgentRecord>;
  byProviderSessionId: Map<string, CachedAgentRecord>;
  antigravityRecords: CachedAgentRecord[];
}

interface CachedFileEntry {
  mtimeMs: number;
  size: number;
  record: CachedAgentRecord | null;
  readFailed: boolean;
}

interface CachedBucketEntry {
  dirMtimeMs: number;
  fileNames: string[];
  records: CachedAgentRecord[];
  hasReadErrors: boolean;
}

interface RootCacheState {
  snapshot: AgentIndexSnapshot | null;
  inFlight: Promise<AgentIndexSnapshot> | null;
  buckets: Map<string, CachedBucketEntry>;
  files: Map<string, CachedFileEntry>;
  telemetry: AgentIndexTelemetry;
}

const rootCaches = new Map<string, RootCacheState>();

export function normalizeAgentWorkspaceKey(raw?: string | null): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  const colon = s.indexOf(":");
  return colon > 0 ? s.slice(colon + 1).trim() : s;
}

function parseTimestampMs(raw?: string | null): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function extractPersistenceIds(doc: RawAgentDiskJson): {
  sessionId: string | null;
  conversationId: string | null;
  providerSessionId: string | null;
} {
  let conversationId: string | null = null;
  let sessionId: string | null = null;

  const persistedData = doc.persistence?.metadata?.pluginProviderPersistence?.data;
  const directData = doc.persistence?.data;
  const metaCid =
    persistedData?.conversationId ??
    persistedData?.sessionId ??
    directData?.conversationId ??
    directData?.sessionId ??
    null;
  if (typeof metaCid === "string" && metaCid.trim()) {
    conversationId = metaCid.trim();
  }

  const rawSidCandidates = [doc.persistence?.sessionId, doc.runtimeInfo?.sessionId];
  for (const rawCandidate of rawSidCandidates) {
    if (typeof rawCandidate !== "string") continue;
    const trimmed = rawCandidate.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("plugin:")) {
      if (!conversationId) {
        try {
          const parsed = JSON.parse(trimmed.slice("plugin:".length)) as {
            data?: { conversationId?: string | null; sessionId?: string | null };
          };
          const pcid = parsed?.data?.conversationId ?? parsed?.data?.sessionId ?? null;
          if (typeof pcid === "string" && pcid.trim()) {
            conversationId = pcid.trim();
          }
        } catch {
          // Malformed plugin persistence payload
        }
      }
    } else if (!sessionId) {
      sessionId = trimmed;
    }
  }

  if (conversationId && !VALID_CONV_ID_RE.test(conversationId)) {
    // Keep providerSessionId fallback even if non-standard format, but sanitize conversationId.
    const rawProv = conversationId;
    conversationId = null;
    return { sessionId, conversationId, providerSessionId: rawProv || sessionId };
  }

  return {
    sessionId,
    conversationId,
    providerSessionId: conversationId ?? sessionId,
  };
}

function parseAgentRecord(
  rawText: string,
  filePath: string,
  bucket: string,
  mtimeMs: number,
  size: number,
): CachedAgentRecord | null {
  let doc: RawAgentDiskJson;
  try {
    doc = JSON.parse(rawText) as RawAgentDiskJson;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  const id = (typeof doc.id === "string" ? doc.id.trim() : "") || path.basename(filePath, ".json");
  if (!id) return null;

  const isArchivedBucket = bucket === "archived";
  const archivedAt =
    typeof doc.archivedAt === "string" && doc.archivedAt.trim()
      ? doc.archivedAt.trim()
      : isArchivedBucket
        ? (typeof doc.updatedAt === "string" && doc.updatedAt.trim() ? doc.updatedAt.trim() : "archived")
        : null;
  const archived = Boolean(archivedAt || isArchivedBucket);
  const internal = Boolean(doc.internal || doc.labels?.["paseo.internal"] === "true");
  const sysPrompt = typeof doc.config?.systemPrompt === "string" ? doc.config.systemPrompt : "";
  const isTitleGenerator = sysPrompt.includes("Generates a short title for a coding workspace");

  const workspaceId = typeof doc.workspaceId === "string" && doc.workspaceId.trim() ? doc.workspaceId.trim() : null;
  const provider =
    typeof doc.provider === "string" && doc.provider.trim()
      ? doc.provider.trim()
      : typeof doc.runtimeInfo?.provider === "string" && doc.runtimeInfo.provider.trim()
        ? doc.runtimeInfo.provider.trim()
        : typeof doc.persistence?.provider === "string" && doc.persistence.provider.trim()
          ? doc.persistence.provider.trim()
          : "";
  const model =
    (typeof doc.model === "string" && doc.model.trim() ? doc.model.trim() : null) ??
    (typeof doc.config?.model === "string" && doc.config.model.trim() ? doc.config.model.trim() : null);
  const titleRaw =
    typeof doc.title === "string"
      ? doc.title.trim()
      : typeof doc.name === "string"
        ? doc.name.trim()
        : "";
  const cwd = typeof doc.cwd === "string" && doc.cwd.trim() ? doc.cwd.trim() : null;
  const createdAt = typeof doc.createdAt === "string" && doc.createdAt.trim() ? doc.createdAt.trim() : null;
  const updatedAt = typeof doc.updatedAt === "string" && doc.updatedAt.trim() ? doc.updatedAt.trim() : null;
  const lastActivityAt =
    typeof doc.lastActivityAt === "string" && doc.lastActivityAt.trim() ? doc.lastActivityAt.trim() : null;
  const createdAtMs = parseTimestampMs(createdAt);
  const updatedAtMs =
    parseTimestampMs(updatedAt) ?? parseTimestampMs(lastActivityAt) ?? createdAtMs ?? mtimeMs;
  const ids = extractPersistenceIds(doc);

  return {
    id,
    shortId: id.slice(0, 8),
    filePath,
    bucket,
    archived,
    mtimeMs,
    size,
    workspaceId,
    normalizedWorkspaceId: normalizeAgentWorkspaceKey(workspaceId),
    provider,
    model,
    title: titleRaw || null,
    cwd,
    createdAt,
    createdAtMs,
    updatedAt,
    lastActivityAt,
    updatedAtMs,
    archivedAt,
    lastStatus: typeof doc.lastStatus === "string" ? doc.lastStatus : null,
    internal,
    isTitleGenerator,
    labels: doc.labels && typeof doc.labels === "object" ? doc.labels : undefined,
    sessionId: ids.sessionId,
    conversationId: ids.conversationId,
    providerSessionId: ids.providerSessionId,
  };
}

function getOrCreateRootState(agentsRoot: string): RootCacheState {
  const key = path.resolve(agentsRoot);
  let state = rootCaches.get(key);
  if (!state) {
    state = {
      snapshot: null,
      inFlight: null,
      buckets: new Map(),
      files: new Map(),
      telemetry: {
        totalCalls: 0,
        hotMemoHits: 0,
        incrementalRefreshes: 0,
        coalescedWaiters: 0,
        lastRefreshDurationMs: 0,
        lastFilesRead: 0,
        lastFileCacheHits: 0,
        lastBucketSkips: 0,
        cachedFilesCount: 0,
      },
    };
    rootCaches.set(key, state);
  }
  return state;
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function buildSnapshotFromRecords(
  agentsRoot: string,
  records: CachedAgentRecord[],
  builtAtMs: number,
  hasReadErrors: boolean,
): AgentIndexSnapshot {
  const activeRecords: CachedAgentRecord[] = [];
  const byId = new Map<string, CachedAgentRecord>();
  const byShortId = new Map<string, CachedAgentRecord[]>();
  const byWorkspaceId = new Map<string, CachedAgentRecord[]>();
  const byNormalizedWorkspaceId = new Map<string, CachedAgentRecord[]>();
  const byConversationId = new Map<string, CachedAgentRecord>();
  const byProviderSessionId = new Map<string, CachedAgentRecord>();
  const antigravityRecords: CachedAgentRecord[] = [];

  for (const rec of records) {
    const prevById = byId.get(rec.id);
    if (!prevById || rec.updatedAtMs >= prevById.updatedAtMs) {
      byId.set(rec.id, rec);
    }

    const sList = byShortId.get(rec.shortId);
    if (sList) sList.push(rec);
    else byShortId.set(rec.shortId, [rec]);

    if (rec.workspaceId) {
      const wList = byWorkspaceId.get(rec.workspaceId);
      if (wList) wList.push(rec);
      else byWorkspaceId.set(rec.workspaceId, [rec]);
    }
    if (rec.normalizedWorkspaceId) {
      const nwList = byNormalizedWorkspaceId.get(rec.normalizedWorkspaceId);
      if (nwList) nwList.push(rec);
      else byNormalizedWorkspaceId.set(rec.normalizedWorkspaceId, [rec]);
    }

    if (rec.conversationId) {
      const prevCid = byConversationId.get(rec.conversationId);
      if (!prevCid || rec.updatedAtMs >= prevCid.updatedAtMs) {
        byConversationId.set(rec.conversationId, rec);
      }
    }
    if (rec.providerSessionId) {
      const prevPs = byProviderSessionId.get(rec.providerSessionId);
      if (!prevPs || rec.updatedAtMs >= prevPs.updatedAtMs) {
        byProviderSessionId.set(rec.providerSessionId, rec);
      }
    }

    if (!rec.archived && !rec.internal && !rec.isTitleGenerator) {
      activeRecords.push(rec);
    }
    if (rec.provider === "antigravity" && !rec.internal && !rec.isTitleGenerator) {
      antigravityRecords.push(rec);
    }
  }

  antigravityRecords.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  return {
    agentsRoot,
    builtAtMs,
    hasReadErrors,
    records,
    activeRecords,
    byId,
    byShortId,
    byWorkspaceId,
    byNormalizedWorkspaceId,
    byConversationId,
    byProviderSessionId,
    antigravityRecords,
  };
}

export interface GetAgentIndexOptions {
  homeDir?: string;
  agentsRoot?: string;
  hotMemoTtlMs?: number;
  forceRefresh?: boolean;
  deepStat?: boolean;
}

export function resolveAgentsRoot(options?: { homeDir?: string; agentsRoot?: string }): string {
  if (options?.agentsRoot) return path.resolve(options.agentsRoot);
  const home = options?.homeDir ?? os.homedir();
  return path.resolve(path.join(home, ".paseo", "agents"));
}

/**
 * Load the shared incremental index of all Paseo agent JSON records.
 * Coalesces concurrent refreshes via single-flight promise deduplication.
 */
export async function getAgentIndex(options?: GetAgentIndexOptions): Promise<AgentIndexSnapshot> {
  const agentsRoot = resolveAgentsRoot(options);
  const state = getOrCreateRootState(agentsRoot);
  state.telemetry.totalCalls += 1;

  const hotTtlMs = options?.hotMemoTtlMs ?? DEFAULT_AGENT_INDEX_HOT_MEMO_TTL_MS;
  const now = Date.now();
  if (
    !options?.forceRefresh &&
    !options?.deepStat &&
    state.snapshot &&
    !state.snapshot.hasReadErrors &&
    state.snapshot.records.length > 0 &&
    now - state.snapshot.builtAtMs < hotTtlMs
  ) {
    state.telemetry.hotMemoHits += 1;
    return state.snapshot;
  }

  if (state.inFlight && !options?.forceRefresh && !options?.deepStat) {
    state.telemetry.coalescedWaiters += 1;
    return state.inFlight;
  }

  const refreshPromise = (async (): Promise<AgentIndexSnapshot> => {
    const t0 = Date.now();
    let filesRead = 0;
    let fileCacheHits = 0;
    let bucketSkips = 0;
    let hasReadErrors = false;
    const allRecords: CachedAgentRecord[] = [];
    const seenBuckets = new Set<string>();
    const seenFiles = new Set<string>();

    try {
      const rootEntries = await fs.readdir(agentsRoot, { withFileTypes: true });
      const dirBuckets: Array<{ name: string; fullPath: string }> = [];
      const rootJsonFiles: Array<{ name: string; fullPath: string }> = [];

      for (const ent of rootEntries) {
        if (ent.name.startsWith(".")) continue;
        const fullPath = path.join(agentsRoot, ent.name);
        if (ent.isDirectory()) {
          dirBuckets.push({ name: ent.name, fullPath });
        } else if (ent.isFile() && ent.name.endsWith(".json")) {
          rootJsonFiles.push({ name: ent.name, fullPath });
        }
      }

      // Direct root-level `.json` files (rare, supported for test compatibility)
      if (rootJsonFiles.length > 0) {
        const rootRecs = await runWithConcurrency(rootJsonFiles, FILE_SCAN_CONCURRENCY, async ({ fullPath }) => {
          seenFiles.add(fullPath);
          try {
            const st = await fs.stat(fullPath);
            if (!st.isFile() || st.size > MAX_AGENT_JSON_BYTES) {
              hasReadErrors = true;
              state.files.delete(fullPath);
              return null;
            }
            const prev = state.files.get(fullPath);
            if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
              fileCacheHits += 1;
              if (prev.readFailed) hasReadErrors = true;
              return prev.record;
            }
            filesRead += 1;
            const rawText = await fs.readFile(fullPath, "utf8");
            const rec = parseAgentRecord(rawText, fullPath, "", st.mtimeMs, st.size);
            const readFailed = rec === null;
            if (readFailed) hasReadErrors = true;
            state.files.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, record: rec, readFailed });
            return rec;
          } catch {
            hasReadErrors = true;
            state.files.delete(fullPath);
            return null;
          }
        });
        for (const r of rootRecs) {
          if (r) allRecords.push(r);
        }
      }

      // Level 1: Stat all bucket dirs in parallel (~0.8ms for 80 buckets)
      const bucketPlan = await runWithConcurrency(dirBuckets, FILE_SCAN_CONCURRENCY, async ({ name, fullPath }) => {
        seenBuckets.add(fullPath);
        try {
          const bStat = await fs.stat(fullPath);
          const prevBucket = state.buckets.get(fullPath);
          const canSkipBucket =
            !options?.deepStat &&
            prevBucket !== undefined &&
            !prevBucket.hasReadErrors &&
            prevBucket.dirMtimeMs === bStat.mtimeMs &&
            prevBucket.fileNames.length > SMALL_BUCKET_DEEP_STAT_THRESHOLD;

          if (canSkipBucket) {
            bucketSkips += 1;
            for (const fn of prevBucket.fileNames) {
              seenFiles.add(path.join(fullPath, fn));
            }
            fileCacheHits += prevBucket.fileNames.length;
            return {
              name,
              fullPath,
              dirMtimeMs: bStat.mtimeMs,
              skipped: true as const,
              records: prevBucket.records,
              fileNames: prevBucket.fileNames,
              hasReadErrors: prevBucket.hasReadErrors,
            };
          }

          let fileNames: string[];
          if (prevBucket && prevBucket.dirMtimeMs === bStat.mtimeMs) {
            fileNames = prevBucket.fileNames;
          } else {
            const entries = await fs.readdir(fullPath);
            fileNames = entries.filter((f) => f.endsWith(".json"));
          }

          return {
            name,
            fullPath,
            dirMtimeMs: bStat.mtimeMs,
            skipped: false as const,
            records: null,
            fileNames,
            hasReadErrors: false,
          };
        } catch {
          hasReadErrors = true;
          state.buckets.delete(fullPath);
          return null;
        }
      });

      // Level 2: Stat & incrementally read changed files in dirty / tiny buckets
      const dirtyWork: Array<{ bucketName: string; bucketPath: string; filePath: string }> = [];
      const dirtyBucketsByPath = new Map<
        string,
        { dirMtimeMs: number; fileNames: string[]; records: CachedAgentRecord[]; hasReadErrors: boolean }
      >();

      for (const bp of bucketPlan) {
        if (!bp) continue;
        if (bp.skipped) {
          if (bp.hasReadErrors) hasReadErrors = true;
          for (const rec of bp.records) allRecords.push(rec);
          continue;
        }
        dirtyBucketsByPath.set(bp.fullPath, {
          dirMtimeMs: bp.dirMtimeMs,
          fileNames: bp.fileNames,
          records: [],
          hasReadErrors: false,
        });
        for (const fn of bp.fileNames) {
          const filePath = path.join(bp.fullPath, fn);
          seenFiles.add(filePath);
          dirtyWork.push({ bucketName: bp.name, bucketPath: bp.fullPath, filePath });
        }
      }

      await runWithConcurrency(dirtyWork, FILE_SCAN_CONCURRENCY, async ({ bucketName, bucketPath, filePath }) => {
        const bucketInfo = dirtyBucketsByPath.get(bucketPath);
        try {
          const st = await fs.stat(filePath);
          if (!st.isFile() || st.size > MAX_AGENT_JSON_BYTES) {
            hasReadErrors = true;
            if (bucketInfo) bucketInfo.hasReadErrors = true;
            state.files.delete(filePath);
            return;
          }
          const prev = state.files.get(filePath);
          let rec: CachedAgentRecord | null;
          let readFailed = false;
          if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
            fileCacheHits += 1;
            rec = prev.record;
            readFailed = prev.readFailed;
          } else {
            filesRead += 1;
            const rawText = await fs.readFile(filePath, "utf8");
            rec = parseAgentRecord(rawText, filePath, bucketName, st.mtimeMs, st.size);
            readFailed = rec === null;
            state.files.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, record: rec, readFailed });
          }
          if (readFailed) {
            hasReadErrors = true;
            if (bucketInfo) bucketInfo.hasReadErrors = true;
          }
          if (rec) {
            bucketInfo?.records.push(rec);
          }
        } catch {
          hasReadErrors = true;
          if (bucketInfo) bucketInfo.hasReadErrors = true;
          state.files.delete(filePath);
        }
      });

      for (const [bPath, info] of dirtyBucketsByPath.entries()) {
        state.buckets.set(bPath, {
          dirMtimeMs: info.dirMtimeMs,
          fileNames: info.fileNames,
          records: info.records,
          hasReadErrors: info.hasReadErrors,
        });
        for (const rec of info.records) allRecords.push(rec);
      }

      // Prune vanished buckets and files
      for (const bPath of state.buckets.keys()) {
        if (!seenBuckets.has(bPath)) state.buckets.delete(bPath);
      }
      for (const fPath of state.files.keys()) {
        if (!seenFiles.has(fPath)) state.files.delete(fPath);
      }
    } catch {
      // Missing or unreadable ~/.paseo/agents directory
      hasReadErrors = true;
    }

    const finishedAt = Date.now();
    const snapshot = buildSnapshotFromRecords(agentsRoot, allRecords, finishedAt, hasReadErrors);
    state.snapshot = snapshot;
    state.telemetry.incrementalRefreshes += 1;
    state.telemetry.lastRefreshDurationMs = finishedAt - t0;
    state.telemetry.lastFilesRead = filesRead;
    state.telemetry.lastFileCacheHits = fileCacheHits;
    state.telemetry.lastBucketSkips = bucketSkips;
    state.telemetry.cachedFilesCount = state.files.size;
    return snapshot;
  })().finally(() => {
    if (state.inFlight === refreshPromise) {
      state.inFlight = null;
    }
  });

  state.inFlight = refreshPromise;
  return refreshPromise;
}

/**
 * Synchronous read-only peek into the warm in-memory snapshot for legacy sync callers
 * (e.g. `claude-workflow-reader.ts`). Performs zero disk I/O.
 */
export function peekCachedAgentByIdSync(
  agentsRoot: string,
  agentId: string,
  maxAgeMs = 30_000,
): CachedAgentRecord | null {
  const state = rootCaches.get(path.resolve(agentsRoot));
  if (!state?.snapshot) return null;
  if (Date.now() - state.snapshot.builtAtMs > maxAgeMs) return null;
  return state.snapshot.byId.get(agentId) ?? null;
}

/**
 * Lookup a single agent by ID, optionally verifying its single JSON file's `mtimeMs:size`
 * so even in-place edits are immediately reflected at O(1) cost (~0.05ms).
 */
export async function getAgentRecordById(
  agentId: string,
  options?: GetAgentIndexOptions & { verifyFresh?: boolean },
): Promise<CachedAgentRecord | null> {
  const id = agentId.trim();
  if (!id) return null;
  const snap = await getAgentIndex(options);
  let hit = snap.byId.get(id) ?? null;
  if (!hit && !options?.forceRefresh) {
    const refreshed = await getAgentIndex({ ...options, forceRefresh: true });
    hit = refreshed.byId.get(id) ?? null;
  }
  if (!hit || !options?.verifyFresh) return hit;

  try {
    const st = await fs.stat(hit.filePath);
    if (st.mtimeMs === hit.mtimeMs && st.size === hit.size) {
      return hit;
    }
    const rawText = await fs.readFile(hit.filePath, "utf8");
    const updated = parseAgentRecord(rawText, hit.filePath, hit.bucket, st.mtimeMs, st.size);
    const state = getOrCreateRootState(snap.agentsRoot);
    state.files.set(hit.filePath, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      record: updated,
      readFailed: updated === null,
    });
    if (updated) {
      snap.byId.set(updated.id, updated);
    }
    return updated;
  } catch {
    return hit;
  }
}

export function getAgentIndexTelemetry(options?: { homeDir?: string; agentsRoot?: string }): AgentIndexTelemetry {
  const agentsRoot = resolveAgentsRoot(options);
  const state = rootCaches.get(agentsRoot);
  if (!state) {
    return {
      totalCalls: 0,
      hotMemoHits: 0,
      incrementalRefreshes: 0,
      coalescedWaiters: 0,
      lastRefreshDurationMs: 0,
      lastFilesRead: 0,
      lastFileCacheHits: 0,
      lastBucketSkips: 0,
      cachedFilesCount: 0,
    };
  }
  return { ...state.telemetry };
}

export function invalidateAgentIndexCache(options?: { homeDir?: string; agentsRoot?: string }): void {
  if (!options?.homeDir && !options?.agentsRoot) {
    rootCaches.clear();
    jsonFileCache.clear();
    jsonFileInFlight.clear();
    outboxCache.clear();
    return;
  }
  const key = resolveAgentsRoot(options);
  rootCaches.delete(key);
}

// ---------------------------------------------------------------------------
// Generic mtimeMs:size JSON file cache (for workspaces.json, projects.json,
// vec-intake/state.json, context_limits.json, etc.)

interface CachedJsonEntry {
  mtimeMs: number;
  size: number;
  checkedAtMs: number;
  value: unknown;
}

const jsonFileCache = new Map<string, CachedJsonEntry>();
const jsonFileInFlight = new Map<string, Promise<unknown>>();
const MAX_JSON_FILE_CACHE_ENTRIES = 256;

export async function readJsonFileCached<T>(
  filePath: string,
  options?: { statTtlMs?: number; maxBytes?: number },
): Promise<T | null> {
  const resolved = path.resolve(filePath);
  const statTtlMs = options?.statTtlMs ?? 1_000;
  const maxBytes = options?.maxBytes ?? 16 * 1024 * 1024;
  const now = Date.now();

  const existing = jsonFileCache.get(resolved);
  if (existing && now - existing.checkedAtMs < statTtlMs) {
    return existing.value as T | null;
  }

  const inflight = jsonFileInFlight.get(resolved);
  if (inflight) {
    return (await inflight) as T | null;
  }

  const loadPromise = (async (): Promise<unknown> => {
    try {
      const st = await fs.stat(resolved);
      if (!st.isFile() || st.size > maxBytes) {
        jsonFileCache.delete(resolved);
        return null;
      }
      const prev = jsonFileCache.get(resolved);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
        prev.checkedAtMs = Date.now();
        return prev.value;
      }
      const raw = await fs.readFile(resolved, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (jsonFileCache.size >= MAX_JSON_FILE_CACHE_ENTRIES) {
        const oldestKey = jsonFileCache.keys().next().value;
        if (oldestKey) jsonFileCache.delete(oldestKey);
      }
      jsonFileCache.set(resolved, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        checkedAtMs: Date.now(),
        value: parsed,
      });
      return parsed;
    } catch {
      jsonFileCache.delete(resolved);
      return null;
    }
  })().finally(() => {
    if (jsonFileInFlight.get(resolved) === loadPromise) {
      jsonFileInFlight.delete(resolved);
    }
  });

  jsonFileInFlight.set(resolved, loadPromise);
  return (await loadPromise) as T | null;
}

// ---------------------------------------------------------------------------
// Cached peer outbox directory reader (`com.vec.paseo-peers/outbox/*.json`)

export interface CachedOutboxPair {
  from: string;
  to: string;
}

interface OutboxCacheState {
  dirMtimeMs: number;
  checkedAtMs: number;
  pairs: CachedOutboxPair[];
  files: Map<string, { mtimeMs: number; size: number; pair: CachedOutboxPair | null }>;
}

const outboxCache = new Map<string, OutboxCacheState>();

export async function readPeerOutboxPairsCached(
  outboxDir: string,
  statTtlMs = 2_000,
): Promise<CachedOutboxPair[]> {
  const resolved = path.resolve(outboxDir);
  const now = Date.now();
  const prev = outboxCache.get(resolved);
  if (prev && now - prev.checkedAtMs < statTtlMs) {
    return prev.pairs;
  }

  try {
    const dirStat = await fs.stat(resolved);
    if (!dirStat.isDirectory()) return [];
    if (prev && prev.dirMtimeMs === dirStat.mtimeMs) {
      prev.checkedAtMs = now;
      return prev.pairs;
    }

    const fileNames = (await fs.readdir(resolved)).filter((f) => f.endsWith(".json"));
    const prevFiles = prev?.files ?? new Map();
    const nextFiles = new Map<string, { mtimeMs: number; size: number; pair: CachedOutboxPair | null }>();
    const pairs: CachedOutboxPair[] = [];

    await runWithConcurrency(fileNames, 16, async (fn) => {
      const fullPath = path.join(resolved, fn);
      try {
        const st = await fs.stat(fullPath);
        const cached = prevFiles.get(fullPath);
        let pair: CachedOutboxPair | null;
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          pair = cached.pair;
        } else {
          const doc = JSON.parse(await fs.readFile(fullPath, "utf8")) as {
            from?: string | null;
            to?: string | null;
          };
          const from = typeof doc?.from === "string" ? doc.from.trim() : "";
          const to = typeof doc?.to === "string" ? doc.to.trim() : "";
          pair = from && to && from !== to ? { from, to } : null;
        }
        nextFiles.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, pair });
        if (pair) pairs.push(pair);
      } catch {
        // Ignore malformed outbox json
      }
    });

    outboxCache.set(resolved, {
      dirMtimeMs: dirStat.mtimeMs,
      checkedAtMs: Date.now(),
      pairs,
      files: nextFiles,
    });
    return pairs;
  } catch {
    outboxCache.delete(resolved);
    return [];
  }
}
