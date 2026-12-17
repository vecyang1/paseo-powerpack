import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ReplayTimelineItem, ReplayTurnTiming } from "../shared/contracts";
import { sanitizeLeakedAntigravitySystemMessages } from "../shared/timeline-message-sanitizer";

export const AGY_STEP_USER_INPUT = 14;
export const AGY_STEP_PLANNER_RESPONSE = 15;
export const AGY_STEP_ERROR_MESSAGE = 17;
export const AGY_STEP_CHECKPOINT = 23;
export const AGY_STATUS_DONE = 3;
export const AGY_STATUS_CANCELLED = 5;
export const AGY_STATUS_ABORTED = 6;
export const AGY_STATUS_ERROR = 7;

export interface AntigravityDbTailStep {
  idx: number;
  stepType: number;
  status: number;
  isAborted: boolean;
  isError: boolean;
  isCompletedReply: boolean;
}

const MIN_VALID_UNIX_SEC = 1_700_000_000; // 2023-11-14
const MAX_VALID_UNIX_SEC = 2_200_000_000; // 2039-09-20
const MAX_CACHE_ENTRIES = 64;

export interface AntigravityDbStepTiming {
  idx: number;
  stepType: number;
  status: number;
  createdAtMs: number | null;
  completedAtMs: number | null;
  createdIso: string | null;
  completedIso: string | null;
}

export interface AntigravityDbTimingResult {
  dbPath: string | null;
  mtimeMs: number;
  size: number;
  steps: Map<number, AntigravityDbStepTiming>;
}

interface DecodedStepMetadataTimestamps {
  createdAtMs: number | null;
  completedAtMs: number | null;
}

interface SqliteDatabaseLike {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  close(): void;
}

type DatabaseSyncCtor = new (
  location: string,
  options?: { readOnly?: boolean; open?: boolean; timeout?: number },
) => SqliteDatabaseLike;

let cachedDatabaseSync: DatabaseSyncCtor | null | undefined;
const dbStepCache = new Map<
  string,
  { mtimeMs: number; size: number; steps: Map<number, AntigravityDbStepTiming> }
>();
const dbTailStepCache = new Map<
  string,
  { mtimeMs: number; size: number; tail: AntigravityDbTailStep | null }
>();

function loadDatabaseSync(): DatabaseSyncCtor | null {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    // Support both CJS plugin worker bundles (where import.meta.url is undefined)
    // and ESM Node test/CLI runners.
    const metaUrl =
      typeof import.meta !== "undefined" && typeof import.meta.url === "string" && import.meta.url
        ? import.meta.url
        : null;
    const req =
      metaUrl
        ? createRequire(metaUrl)
        : typeof require === "function"
          ? require
          : createRequire(pathToFileURL(path.join(process.cwd(), "index.js")).href);
    const mod = req("node:sqlite") as { DatabaseSync?: DatabaseSyncCtor };
    cachedDatabaseSync = typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

function readVarint(buf: Uint8Array, start: number): { value: number; next: number } | null {
  let result = 0;
  let multiplier = 1;
  let i = start;
  while (i < buf.length && i - start < 10) {
    const byte = buf[i]!;
    i += 1;
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return { value: result, next: i };
    }
    multiplier *= 128;
  }
  return null;
}

function tryDecodeProtobufTimestampMs(sub: Uint8Array): number | null {
  if (sub.length < 5 || sub.length > 16) return null;
  let i = 0;
  let seconds: number | null = null;
  let nanos = 0;
  while (i < sub.length) {
    const tag = readVarint(sub, i);
    if (!tag) return null;
    i = tag.next;
    const fieldNum = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (wireType !== 0 || (fieldNum !== 1 && fieldNum !== 2)) {
      return null;
    }
    const val = readVarint(sub, i);
    if (!val) return null;
    i = val.next;
    if (fieldNum === 1) seconds = val.value;
    else if (fieldNum === 2) nanos = val.value;
  }
  if (seconds === null || seconds < MIN_VALID_UNIX_SEC || seconds > MAX_VALID_UNIX_SEC) {
    return null;
  }
  if (nanos < 0 || nanos >= 1_000_000_000) return null;
  return Math.round(seconds * 1000 + nanos / 1_000_000);
}

/**
 * Decodes `google.protobuf.Timestamp` fields from an `agy_cli` `steps.metadata` blob.
 * Empirically verified against live Paseo timelines (`bad_order=0` across 212 steps):
 *   - field 1: step `created_at` (matches `USER_INPUT` send time and `transcript.jsonl` `created_at`)
 *   - field 7 (with fallback 8 -> 32 -> 6): step `completed_at` (matches live Paseo `assistant_message`
 *     completion timestamp within ~0.1s).
 */
export function decodeProtobufStepTimestamps(
  buf: Uint8Array | Buffer | null | undefined,
): DecodedStepMetadataTimestamps {
  if (!buf || buf.length < 7) {
    return { createdAtMs: null, completedAtMs: null };
  }
  const byField = new Map<number, number>();
  let i = 0;
  while (i < buf.length) {
    const tag = readVarint(buf, i);
    if (!tag || tag.value === 0) break;
    i = tag.next;
    const fieldNum = Math.floor(tag.value / 8);
    const wireType = tag.value & 7;
    if (wireType === 0) {
      const v = readVarint(buf, i);
      if (!v) break;
      i = v.next;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) break;
      i += 8;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) break;
      i += 4;
    } else if (wireType === 2) {
      const len = readVarint(buf, i);
      if (!len || len.value < 0 || i + len.value > buf.length) break;
      const start = len.next;
      const end = start + len.value;
      i = end;
      if (len.value >= 5 && len.value <= 16) {
        const tsMs = tryDecodeProtobufTimestampMs(buf.subarray(start, end));
        if (tsMs !== null && !byField.has(fieldNum)) {
          byField.set(fieldNum, tsMs);
        }
      }
    } else {
      break;
    }
  }

  const createdAtMs = byField.get(1) ?? null;
  let completedAtMs =
    byField.get(7) ?? byField.get(8) ?? byField.get(32) ?? byField.get(6) ?? null;
  if (createdAtMs !== null && completedAtMs !== null && completedAtMs < createdAtMs) {
    completedAtMs = createdAtMs;
  }
  return { createdAtMs, completedAtMs };
}

export function resolveBestAntigravityConversationDbPath(
  conversationId: string,
  homeDir = os.homedir(),
): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(conversationId)) return null;
  const gem = path.join(homeDir, ".gemini");
  const cli = path.join(gem, "antigravity-cli");
  const candidates = [
    path.join(cli, "conversations", `${conversationId}.db`),
    path.join(cli, "conversation_vault", "pinned_conversations", "conversations", `${conversationId}.db`),
    path.join(cli, "conversation_vault", "conversations", `${conversationId}.db`),
    path.join(gem, "antigravity", "conversations", `${conversationId}.db`),
  ];
  for (const p of candidates) {
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size > 0) return p;
    } catch {
      // ignore missing
    }
  }
  return null;
}

function getEffectiveDbStamp(dbPath: string): { mtimeMs: number; size: number } | null {
  try {
    const st = fs.statSync(dbPath);
    let mtimeMs = st.mtimeMs;
    let size = st.size;
    try {
      const walSt = fs.statSync(`${dbPath}-wal`);
      if (walSt.size > 0) {
        mtimeMs = Math.max(mtimeMs, walSt.mtimeMs);
        size += walSt.size;
      }
    } catch {
      // no wal
    }
    return { mtimeMs, size };
  } catch {
    return null;
  }
}

export function readAntigravityStepTimestampsFromDb(
  conversationId: string,
  homeDir = os.homedir(),
): AntigravityDbTimingResult {
  const empty: AntigravityDbTimingResult = {
    dbPath: null,
    mtimeMs: 0,
    size: 0,
    steps: new Map(),
  };
  const dbPath = resolveBestAntigravityConversationDbPath(conversationId, homeDir);
  if (!dbPath) return empty;
  const stamp = getEffectiveDbStamp(dbPath);
  if (!stamp) return empty;

  const cached = dbStepCache.get(dbPath);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    return { dbPath, mtimeMs: stamp.mtimeMs, size: stamp.size, steps: cached.steps };
  }

  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) {
    return { dbPath, mtimeMs: stamp.mtimeMs, size: stamp.size, steps: new Map() };
  }

  let db: SqliteDatabaseLike | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const rows = db
      .prepare(
        "SELECT idx, step_type, status, metadata FROM steps WHERE step_type IN (14, 15, 23) ORDER BY idx",
      )
      .all() as Array<{
      idx?: unknown;
      step_type?: unknown;
      status?: unknown;
      metadata?: unknown;
    }>;

    const steps = new Map<number, AntigravityDbStepTiming>();
    for (const row of rows) {
      if (typeof row.idx !== "number" || typeof row.step_type !== "number") continue;
      const meta =
        row.metadata instanceof Uint8Array
          ? row.metadata
          : Buffer.isBuffer(row.metadata)
            ? row.metadata
            : null;
      const decoded = decodeProtobufStepTimestamps(meta);
      steps.set(row.idx, {
        idx: row.idx,
        stepType: row.step_type,
        status: typeof row.status === "number" ? row.status : 0,
        createdAtMs: decoded.createdAtMs,
        completedAtMs: decoded.completedAtMs,
        createdIso:
          decoded.createdAtMs !== null ? new Date(decoded.createdAtMs).toISOString() : null,
        completedIso:
          decoded.completedAtMs !== null ? new Date(decoded.completedAtMs).toISOString() : null,
      });
    }

    if (dbStepCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = dbStepCache.keys().next().value;
      if (oldestKey !== undefined) dbStepCache.delete(oldestKey);
    }
    dbStepCache.set(dbPath, { mtimeMs: stamp.mtimeMs, size: stamp.size, steps });
    return { dbPath, mtimeMs: stamp.mtimeMs, size: stamp.size, steps };
  } catch {
    return { dbPath, mtimeMs: stamp.mtimeMs, size: stamp.size, steps: new Map() };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function readAntigravityConversationTailStep(
  conversationId: string,
  homeDir = os.homedir(),
): AntigravityDbTailStep | null {
  const dbPath = resolveBestAntigravityConversationDbPath(conversationId, homeDir);
  if (!dbPath) return null;
  const stamp = getEffectiveDbStamp(dbPath);
  if (!stamp) return null;

  const cached = dbTailStepCache.get(dbPath);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    return cached.tail;
  }

  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return null;

  let db: SqliteDatabaseLike | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const rows = db
      .prepare("SELECT idx, step_type, status FROM steps ORDER BY idx DESC LIMIT 1")
      .all() as Array<{ idx?: unknown; step_type?: unknown; status?: unknown }>;
    const row = rows[0];
    const tail: AntigravityDbTailStep | null =
      row && typeof row.idx === "number" && typeof row.step_type === "number"
        ? {
            idx: row.idx,
            stepType: row.step_type,
            status: typeof row.status === "number" ? row.status : 0,
            isAborted:
              row.status === AGY_STATUS_CANCELLED || row.status === AGY_STATUS_ABORTED,
            isError:
              row.status === AGY_STATUS_ERROR || row.step_type === AGY_STEP_ERROR_MESSAGE,
            isCompletedReply:
              row.step_type === AGY_STEP_PLANNER_RESPONSE && row.status === AGY_STATUS_DONE,
          }
        : null;
    if (dbTailStepCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = dbTailStepCache.keys().next().value;
      if (oldestKey !== undefined) dbTailStepCache.delete(oldestKey);
    }
    dbTailStepCache.set(dbPath, { mtimeMs: stamp.mtimeMs, size: stamp.size, tail });
    return tail;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function resetAntigravityDbStepCacheForTesting(): void {
  dbStepCache.clear();
  dbTailStepCache.clear();
}

export function normalizeTimingTextFingerprint(text: string | undefined): string {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/**
 * Extracts per-turn start/completion timestamps and exact durations from parsed replay items.
 * Each turn begins at a `user_message` and ends at the last `assistant_message` before the
 * next `user_message`.
 */
export function extractAntigravityTurnTimings(
  items: readonly ReplayTimelineItem[],
  hasDbProtoTimestamps: boolean,
): ReplayTurnTiming[] {
  const turns: ReplayTurnTiming[] = [];
  let curUser: ReplayTimelineItem | null = null;
  let curAssistants: ReplayTimelineItem[] = [];

  const flush = () => {
    if (!curUser || curAssistants.length === 0) return;
    const startMs = Date.parse(curUser.timestamp);
    const lastAssistant = curAssistants[curAssistants.length - 1]!;
    const endMs = Date.parse(lastAssistant.timestamp);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return;
    const durationMs = Math.max(0, endMs - startMs);
    const cleanedAssistantText = sanitizeLeakedAntigravitySystemMessages(
      String(lastAssistant.text ?? ""),
    ).text;
    turns.push({
      turnIndex: turns.length,
      userStepIndex: curUser.stepIndex,
      assistantStepIndex: lastAssistant.stepIndex,
      userTextFingerprint: normalizeTimingTextFingerprint(curUser.text),
      assistantTextFingerprint: normalizeTimingTextFingerprint(cleanedAssistantText),
      assistantTailFingerprint: cleanedAssistantText
        .replace(/\s+/g, " ")
        .trim()
        .slice(-180),
      isMediaOnlyUser: Boolean(curUser.isMediaOnly),
      userLabel: curUser.text ?? "",
      startedAt: new Date(startMs).toISOString(),
      completedAt: new Date(endMs).toISOString(),
      durationMs,
      source: hasDbProtoTimestamps ? "db_proto" : "transcript",
    });
  };

  for (const item of items) {
    if (item.kind === "user_message") {
      flush();
      curUser = item;
      curAssistants = [];
    } else if (item.kind === "assistant_message") {
      if (curUser) {
        curAssistants.push(item);
      }
    }
  }
  flush();
  return turns;
}
