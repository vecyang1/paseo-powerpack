/**
 * Bounded tail-chunk transcript reader, mtime+size parsed result cache, and
 * chunked Buffer marker scanner for multi-MB JSONL transcripts.
 *
 * Avoids loading 10-60 MB `transcript_full.jsonl` files into V8 strings on
 * hot RPC polls while preserving exact full-file semantics for small files.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const DEFAULT_TAIL_CHUNK_BYTES = 512 * 1024;
export const DEFAULT_TAIL_MAX_BYTES = 4 * 1024 * 1024;
const SCAN_CHUNK_BYTES = 256 * 1024;

export interface TailChunkResult {
  text: string;
  bytesRead: number;
  fileSize: number;
  mtimeMs: number;
  ino: number;
  truncatedStart: boolean;
}

export interface ReadTailChunkOptions {
  /** Initial tail read window in bytes (default 512 KB). */
  initialBytes?: number;
  /** Maximum expanded tail window in bytes (default 4 MB). */
  maxBytes?: number;
  /**
   * Optional predicate evaluated on the decoded tail text.
   * When it returns `false` and bytes remain before the window, the window
   * doubles up to `maxBytes` (or the beginning of the file).
   */
  stopWhen?: (text: string, truncatedStart: boolean) => boolean;
}

/**
 * Reads the trailing bytes of a JSONL file using `fs.open` + `fh.read`.
 * Small files (`size <= initialBytes`) are read completely in a single syscall.
 * Larger files start at `initialBytes` from EOF and drop the partial leading
 * line, expanding geometrically only when `stopWhen` requests more history.
 */
export async function readTranscriptTailChunk(
  filePath: string,
  options?: ReadTailChunkOptions,
): Promise<TailChunkResult | null> {
  const initialBytes = Math.max(4096, options?.initialBytes ?? DEFAULT_TAIL_CHUNK_BYTES);
  const maxBytes = Math.max(initialBytes, options?.maxBytes ?? DEFAULT_TAIL_MAX_BYTES);

  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0) return null;

    const fileSize = st.size;
    let windowBytes = Math.min(fileSize, initialBytes);
    const hardCap = Math.min(fileSize, maxBytes);

    for (;;) {
      const start = Math.max(0, fileSize - windowBytes);
      const len = fileSize - start;
      const buf = Buffer.allocUnsafe(len);
      let totalRead = 0;
      while (totalRead < len) {
        const { bytesRead } = await fh.read(buf, totalRead, len - totalRead, start + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }

      let text = buf.subarray(0, totalRead).toString("utf8");
      const truncatedStart = start > 0;
      if (truncatedStart) {
        const firstNewline = text.indexOf("\n");
        text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
      }

      const satisfied = !options?.stopWhen || options.stopWhen(text, truncatedStart);
      if (satisfied || !truncatedStart || windowBytes >= hardCap) {
        return {
          text,
          bytesRead: totalRead,
          fileSize,
          mtimeMs: st.mtimeMs,
          ino: st.ino,
          truncatedStart,
        };
      }

      windowBytes = Math.min(hardCap, windowBytes * 2);
    }
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/**
 * Streams a file in 256 KB raw Buffers with boundary overlap and returns `true`
 * on the first native C++ `Buffer.indexOf` match of any ASCII needle.
 * Never allocates a full-file V8 string and short-circuits on the first hit.
 */
export async function fileContainsAnyAsciiNeedle(
  filePath: string,
  needles: readonly string[],
  maxBytes = 64 * 1024 * 1024,
): Promise<{ found: boolean; mtimeMs: number; size: number } | null> {
  const needleBufs = needles.filter(Boolean).map((n) => Buffer.from(n, "utf8"));
  if (needleBufs.length === 0) return null;
  const overlap = Math.max(...needleBufs.map((b) => b.length)) - 1;

  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      return { found: false, mtimeMs: st.mtimeMs, size: st.size };
    }

    const chunkSize = Math.min(SCAN_CHUNK_BYTES, st.size);
    const buf = Buffer.allocUnsafe(chunkSize + overlap);
    let filePos = 0;
    let carryLen = 0;

    while (filePos < st.size) {
      const toRead = Math.min(chunkSize, st.size - filePos);
      const { bytesRead } = await fh.read(buf, carryLen, toRead, filePos);
      if (bytesRead <= 0) break;
      const validLen = carryLen + bytesRead;
      const view = buf.subarray(0, validLen);
      for (const nb of needleBufs) {
        if (view.indexOf(nb) !== -1) {
          return { found: true, mtimeMs: st.mtimeMs, size: st.size };
        }
      }
      filePos += bytesRead;
      if (overlap > 0 && validLen >= overlap) {
        buf.copy(buf, 0, validLen - overlap, validLen);
        carryLen = overlap;
      } else {
        carryLen = 0;
      }
    }

    return { found: false, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

// ---------------------------------------------------------------------------
// Generic mtimeMs:size + single-flight cache for parsed transcript artifacts

export interface TranscriptParsedCacheEntry<T> {
  mtimeMs: number;
  size: number;
  value: T;
}

export class TranscriptMtimeCache<T> {
  private readonly entries = new Map<string, TranscriptParsedCacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly maxEntries: number;
  public hits = 0;
  public misses = 0;
  public coalesced = 0;

  constructor(maxEntries = 512) {
    this.maxEntries = maxEntries;
  }

  async getOrCompute(
    cacheKey: string,
    filePath: string,
    compute: (stat: { mtimeMs: number; size: number; ino: number }) => Promise<T>,
  ): Promise<T | null> {
    let st: { mtimeMs: number; size: number; ino: number };
    try {
      const rawSt = await fs.stat(filePath);
      if (!rawSt.isFile()) return null;
      st = { mtimeMs: rawSt.mtimeMs, size: rawSt.size, ino: rawSt.ino };
    } catch {
      this.entries.delete(cacheKey);
      return null;
    }

    const existing = this.entries.get(cacheKey);
    if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
      this.hits += 1;
      return existing.value;
    }

    const flightKey = `${cacheKey}@${st.mtimeMs}:${st.size}`;
    const active = this.inFlight.get(flightKey);
    if (active) {
      this.coalesced += 1;
      return active;
    }

    const work = (async () => {
      this.misses += 1;
      const value = await compute(st);
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      this.entries.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, value });
      return value;
    })().finally(() => {
      if (this.inFlight.get(flightKey) === work) {
        this.inFlight.delete(flightKey);
      }
    });

    this.inFlight.set(flightKey, work);
    return work;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.hits = 0;
    this.misses = 0;
    this.coalesced = 0;
  }

  get size(): number {
    return this.entries.size;
  }
}

const TRANSCRIPT_PATH_CACHE_TTL_MS = 30_000;
const TRANSCRIPT_PATH_CACHE_MAX_ENTRIES = 1024;
const transcriptPathCache = new Map<string, { resolvedAtMs: number; path: string | null }>();

export function resetTranscriptPathCacheForTesting(): void {
  transcriptPathCache.clear();
}

/**
 * Resolves the best Antigravity transcript path for a conversation ID.
 * When `preferCompact` is true (default for metrics/token inspection where
 * compact `transcript.jsonl` carries identical token & checkpoint rows at ~1/3
 * the file size), chooses `transcript.jsonl` if present and fresh within 2s of
 * `transcript_full.jsonl`, falling back seamlessly to `transcript_full.jsonl`.
 */
export async function resolveAntigravityTranscriptPathFast(
  conversationId: string,
  homeDir: string,
  options?: { preferCompact?: boolean; maxBytes?: number; bypassPathCache?: boolean },
): Promise<string | null> {
  const cid = conversationId.trim();
  if (!cid || !/^[A-Za-z0-9-]+$/.test(cid)) return null;
  const maxBytes = options?.maxBytes ?? 64 * 1024 * 1024;
  const preferCompact = options?.preferCompact === true;
  const pathCacheKey = `${homeDir}|${cid}|${preferCompact ? "c" : "f"}`;

  if (!options?.bypassPathCache) {
    const cached = transcriptPathCache.get(pathCacheKey);
    if (cached && Date.now() - cached.resolvedAtMs < TRANSCRIPT_PATH_CACHE_TTL_MS) {
      if (cached.path === null) {
        // Short negative cache (3s) so newly created transcripts appear promptly
        if (Date.now() - cached.resolvedAtMs < 3_000) return null;
      } else {
        return cached.path;
      }
    }
  }

  const remember = (resolved: string | null): string | null => {
    if (transcriptPathCache.size >= TRANSCRIPT_PATH_CACHE_MAX_ENTRIES) {
      const oldest = transcriptPathCache.keys().next().value;
      if (oldest !== undefined) transcriptPathCache.delete(oldest);
    }
    transcriptPathCache.set(pathCacheKey, { resolvedAtMs: Date.now(), path: resolved });
    return resolved;
  };

  const logDirs = [
    path.join(homeDir, ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs"),
    path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "conversation_vault",
      "transcript_shelf",
      cid,
      ".system_generated",
      "logs",
    ),
    path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "conversation_vault",
      "pinned_conversations",
      "brain",
      cid,
      ".system_generated",
      "logs",
    ),
    path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "conversation_vault",
      "brain",
      cid,
      ".system_generated",
      "logs",
    ),
    path.join(homeDir, ".gemini", "antigravity", "brain", cid, ".system_generated", "logs"),
    path.join(
      homeDir,
      ".gemini",
      "antigravity",
      "conversation_vault",
      "transcript_shelf",
      cid,
      ".system_generated",
      "logs",
    ),
  ];

  const order = preferCompact
    ? (["transcript.jsonl", "transcript_full.jsonl"] as const)
    : (["transcript_full.jsonl", "transcript.jsonl"] as const);

  for (const dir of logDirs) {
    if (preferCompact) {
      const compactPath = path.join(dir, "transcript.jsonl");
      const fullPath = path.join(dir, "transcript_full.jsonl");
      const [compactSt, fullSt] = await Promise.all([
        fs.stat(compactPath).catch(() => null),
        fs.stat(fullPath).catch(() => null),
      ]);
      const validCompact =
        compactSt && compactSt.isFile() && compactSt.size > 0 && compactSt.size <= maxBytes;
      const validFull = fullSt && fullSt.isFile() && fullSt.size > 0 && fullSt.size <= maxBytes;
      if (validCompact && (!validFull || compactSt.mtimeMs + 2_000 >= fullSt.mtimeMs)) {
        return remember(compactPath);
      }
      if (validFull) return remember(fullPath);
      if (validCompact) return remember(compactPath);
      continue;
    }

    for (const fileName of order) {
      const candidate = path.join(dir, fileName);
      try {
        const st = await fs.stat(candidate);
        if (st.isFile() && st.size > 0 && st.size <= maxBytes) {
          return remember(candidate);
        }
      } catch {
        continue;
      }
    }
  }
  return remember(null);
}
