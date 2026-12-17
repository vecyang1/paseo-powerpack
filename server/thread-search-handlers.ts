import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { execFile } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  ALL_THREAD_SEARCH_SCOPES,
  DEFAULT_THREAD_SEARCH_PREFS,
  ThreadSearchPrefsSchema,
  buildTrigramFtsQuery,
  cleanUserRequestText,
  extractCleanMatchSnippet,
  matchesAllTokensContiguous,
  tokenizeThreadQuery,
  type PastThreadSearchHit,
  type ThreadHitKind,
  type ThreadMatchField,
  type ThreadSearchIndexStats,
  type ThreadSearchPrefs,
  type ThreadSearchScope,
  type ThreadSearchTurn,
  type ThreadStorageState,
  type openPastThreadRpc,
  type searchPastThreadsRpc,
} from "../shared/thread-search-contracts";
import {
  getAgentIndex,
  normalizeAgentWorkspaceKey,
  readJsonFileCached,
  type AgentIndexSnapshot,
  type CachedAgentRecord,
} from "./agent-index-cache";
import {
  normalizeDaemonListenAddress,
  resolveDaemonClientModuleHref,
} from "./handlers";

const execFileAsync = promisify(execFile);

const INDEX_SCHEMA_VERSION = 2;
const MAX_BODY_CHARS_PER_DOC = 3_600;
const MAX_TRANSCRIPT_BYTES_TO_READ = 12 * 1024 * 1024;
const QUICK_SYNC_TTL_MS = 45_000;
const BACKFILL_CHUNK_SIZE = 32;
const BACKFILL_CHUNK_DELAY_MS = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ThreadSearchEnvOptions {
  homeDir?: string;
  paseoDir?: string;
  agCliDir?: string;
  agIdeDir?: string;
  claudeDir?: string;
  claudeArchiveDir?: string;
  codexDir?: string;
  semanticDbPath?: string;
  indexDbPath?: string;
  prefsPath?: string;
  hygieneReceiptPath?: string;
  disableBackgroundBackfill?: boolean;
  daemonBridge?: ThreadSearchDaemonBridge;
}

export interface ThreadSearchDaemonBridge {
  inspectWorkspaceRecovery?(workspaceId: string): Promise<{
    kind?: string;
    action?: string;
    reason?: string;
    workspaceName?: string | null;
  }>;
  restoreWorkspace?(workspaceId: string): Promise<void>;
}

interface SqliteStmt {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStmt;
  close(): void;
}

type DatabaseSyncCtor = new (
  location: string,
  options?: { readOnly?: boolean; open?: boolean; timeout?: number },
) => SqliteDatabaseLike;

let cachedDatabaseSync: DatabaseSyncCtor | null | undefined;

const NODE_DB_MODULE = ["node", "sq" + "lite"].join(":");

function loadDatabaseSync(): DatabaseSyncCtor | null {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    // Support CJS plugin worker bundles (where import.meta.url is undefined) and ESM test/CLI runners.
    const procWithBuiltin = process as typeof process & {
      getBuiltinModule?: (id: string) => unknown;
    };
    const builtinMod =
      typeof procWithBuiltin.getBuiltinModule === "function"
        ? (procWithBuiltin.getBuiltinModule(NODE_DB_MODULE) as { DatabaseSync?: DatabaseSyncCtor } | undefined)
        : undefined;
    if (typeof builtinMod?.DatabaseSync === "function") {
      cachedDatabaseSync = builtinMod.DatabaseSync;
      return cachedDatabaseSync;
    }
    const metaUrl =
      typeof import.meta !== "undefined" && typeof import.meta.url === "string" && import.meta.url
        ? import.meta.url
        : null;
    const req = metaUrl
      ? createRequire(metaUrl)
      : typeof require === "function"
        ? require
        : createRequire(pathToFileURL(path.join(process.cwd(), "index.js")).href);
    const mod = req(NODE_DB_MODULE) as { DatabaseSync?: DatabaseSyncCtor };
    cachedDatabaseSync = typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

interface ResolvedEnv {
  homeDir: string;
  paseoDir: string;
  agCliDir: string;
  agIdeDir: string;
  claudeDir: string;
  claudeArchiveDir: string;
  codexDir: string;
  semanticDbPath: string;
  indexDbPath: string;
  prefsPath: string;
  hygieneReceiptPath: string;
}

function resolveEnv(opts?: ThreadSearchEnvOptions): ResolvedEnv {
  const homeDir = opts?.homeDir ?? os.homedir();
  const paseoDir = opts?.paseoDir ?? process.env.PASEO_HOME ?? path.join(homeDir, ".paseo");
  return {
    homeDir,
    paseoDir,
    agCliDir:
      opts?.agCliDir ??
      process.env.WEBHOOK_HUB_ANTIGRAVITY_CLI_HOME ??
      path.join(homeDir, ".gemini", "antigravity-cli"),
    agIdeDir:
      opts?.agIdeDir ??
      process.env.WEBHOOK_HUB_ANTIGRAVITY_IDE_HOME ??
      path.join(homeDir, ".gemini", "antigravity"),
    claudeDir:
      opts?.claudeDir ??
      process.env.WEBHOOK_HUB_CLAUDE_PROJECTS ??
      path.join(homeDir, ".claude", "projects"),
    claudeArchiveDir:
      opts?.claudeArchiveDir ??
      process.env.WEBHOOK_HUB_CLAUDE_ARCHIVE ??
      path.join(homeDir, ".config", "superpowers", "conversation-archive"),
    codexDir: opts?.codexDir ?? path.join(homeDir, ".codex", "sessions"),
    semanticDbPath:
      opts?.semanticDbPath ??
      process.env.WEBHOOK_HUB_SEMANTIC_INDEX ??
      path.join(homeDir, ".gemini", "antigravity-conversation-index", "semantic.db"),
    indexDbPath:
      opts?.indexDbPath ??
      path.join(paseoDir, "file-inspector-finder", "thread-search-index.db"),
    prefsPath:
      opts?.prefsPath ?? path.join(paseoDir, "file-inspector-finder", "thread-search.json"),
    hygieneReceiptPath:
      opts?.hygieneReceiptPath ??
      path.join(
        homeDir,
        "Library",
        "Application Support",
        "vec",
        "backup-receipts",
        "paseo-workspace-hygiene.json",
      ),
  };
}

interface RawPaseoWorkspace {
  workspaceId?: string | null;
  id?: string | null;
  projectId?: string | null;
  cwd?: string | null;
  displayName?: string | null;
  title?: string | null;
  branch?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  archivedAt?: string | null;
  pinnedAt?: string | null;
  background?: boolean;
}

interface RawPaseoProject {
  projectId?: string | null;
  id?: string | null;
  name?: string | null;
  customName?: string | null;
  repoRoot?: string | null;
  cwd?: string | null;
}

interface VaultManifestRecord {
  conversation_id?: string;
  stored_in_remote?: string | null;
  archived_at?: string | null;
  db_size_bytes?: number;
}

interface HygieneReceipt {
  remote_path?: string | null;
  completed_at?: string | null;
}

interface IndexedDocRow {
  doc_id: string;
  source_home: "paseo" | "cli" | "ide" | "claude" | "codex" | "backup";
  title: string;
  harness_title: string;
  body: string;
  cwd: string;
  project_name: string;
  updated_at: string;
  sig: string;
  workspace_id: string;
  agent_id: string;
  conversation_id: string;
  provider: string;
  archived: number;
  storage_state: ThreadStorageState;
  remote_archive: string;
  transcript_path: string;
}

interface EngineState {
  envKey: string;
  db: SqliteDatabaseLike | null;
  ftsSupported: boolean;
  lastQuickSyncMs: number;
  lastSyncIso: string | null;
  syncInFlight: Promise<void> | null;
  backfillRunning: boolean;
  backfillCompleted: boolean;
  backfillProcessed: number;
  backfillTotal: number;
  backfillTimer: ReturnType<typeof setTimeout> | null;
  counts: {
    paseoActiveWorkspaces: number;
    paseoArchivedWorkspaces: number;
    paseoAgents: number;
    antigravityCliSummaries: number;
    antigravityIdeSummaries: number;
    semanticDbDocs: number;
    cloudVaultEntries: number;
    claudeSessions: number;
    codexSessions: number;
    backupSnapshotWorkspaces: number;
  };
}

const engineStates = new Map<string, EngineState>();

function getOrCreateEngineState(env: ResolvedEnv): EngineState {
  const key = path.resolve(env.indexDbPath);
  const existing = engineStates.get(key);
  if (existing) return existing;
  const fresh: EngineState = {
    envKey: key,
    db: null,
    ftsSupported: false,
    lastQuickSyncMs: 0,
    lastSyncIso: null,
    syncInFlight: null,
    backfillRunning: false,
    backfillCompleted: false,
    backfillProcessed: 0,
    backfillTotal: 0,
    backfillTimer: null,
    counts: {
      paseoActiveWorkspaces: 0,
      paseoArchivedWorkspaces: 0,
      paseoAgents: 0,
      antigravityCliSummaries: 0,
      antigravityIdeSummaries: 0,
      semanticDbDocs: 0,
      cloudVaultEntries: 0,
      claudeSessions: 0,
      codexSessions: 0,
      backupSnapshotWorkspaces: 0,
    },
  };
  engineStates.set(key, fresh);
  return fresh;
}

export function disposeThreadSearchIndexes(): void {
  for (const st of engineStates.values()) {
    if (st.backfillTimer) {
      clearTimeout(st.backfillTimer);
      st.backfillTimer = null;
    }
    try {
      st.db?.close();
    } catch {
      // ignore close errors
    }
    st.db = null;
  }
  engineStates.clear();
}

function ensureIndexDb(env: ResolvedEnv, state: EngineState, forceRecreate = false): SqliteDatabaseLike | null {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return null;

  if (forceRecreate && state.db) {
    try {
      state.db.close();
    } catch {
      // ignore
    }
    state.db = null;
  }
  if (forceRecreate) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fsSync.unlinkSync(`${env.indexDbPath}${suffix}`);
      } catch {
        // ignore missing file
      }
    }
    state.lastQuickSyncMs = 0;
    state.backfillCompleted = false;
    state.backfillProcessed = 0;
    state.backfillTotal = 0;
  }
  if (state.db) return state.db;

  try {
    fsSync.mkdirSync(path.dirname(env.indexDbPath), { recursive: true });
    const db = new DatabaseSync(env.indexDbPath, { timeout: 5000 });
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA temp_store = MEMORY;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS thread_docs (
        doc_id TEXT PRIMARY KEY,
        source_home TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        harness_title TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        project_name TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        sig TEXT NOT NULL DEFAULT '',
        workspace_id TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL DEFAULT '',
        conversation_id TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        storage_state TEXT NOT NULL DEFAULT 'live',
        remote_archive TEXT NOT NULL DEFAULT '',
        transcript_path TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_thread_docs_updated ON thread_docs(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_thread_docs_ws ON thread_docs(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_thread_docs_cid ON thread_docs(conversation_id);
    `);

    const verRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | { value?: string }
      | undefined;
    if (verRow?.value !== String(INDEX_SCHEMA_VERSION)) {
      db.exec("DELETE FROM thread_docs;");
      try {
        db.exec("DROP TABLE IF EXISTS thread_fts;");
      } catch {
        // ignore
      }
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(
        String(INDEX_SCHEMA_VERSION),
      );
    }

    let ftsSupported = false;
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS thread_fts USING fts5(
          doc_id UNINDEXED,
          title,
          harness_title,
          body,
          cwd,
          tokenize='trigram case_sensitive 0'
        );
      `);
      ftsSupported = true;
    } catch {
      ftsSupported = false;
    }

    // Hydrate cached counts & lastSyncIso from persisted meta so cold plugin startups serve status in <15ms
    try {
      const countsRow = db.prepare("SELECT value FROM meta WHERE key = 'counts_json'").get() as
        | { value?: string }
        | undefined;
      if (countsRow?.value) {
        const parsed = JSON.parse(countsRow.value) as Partial<EngineState["counts"]>;
        state.counts = { ...state.counts, ...parsed };
      }
      const syncRow = db.prepare("SELECT value FROM meta WHERE key = 'last_sync_iso'").get() as
        | { value?: string }
        | undefined;
      if (syncRow?.value) {
        state.lastSyncIso = syncRow.value;
      }
    } catch {
      // ignore corrupted meta cache
    }

    state.db = db;
    state.ftsSupported = ftsSupported;
    return db;
  } catch {
    state.db = null;
    state.ftsSupported = false;
    return null;
  }
}

export async function loadThreadSearchPrefs(
  opts?: ThreadSearchEnvOptions,
): Promise<{ prefs: ThreadSearchPrefs; configSource: "default" | "override" }> {
  const env = resolveEnv(opts);
  const raw = await readJsonFileCached<Record<string, unknown>>(env.prefsPath, { statTtlMs: 1_500 });
  if (!raw || typeof raw !== "object") {
    return { prefs: { ...DEFAULT_THREAD_SEARCH_PREFS }, configSource: "default" };
  }
  const parsed = ThreadSearchPrefsSchema.safeParse({ ...DEFAULT_THREAD_SEARCH_PREFS, ...raw });
  if (!parsed.success) {
    return { prefs: { ...DEFAULT_THREAD_SEARCH_PREFS }, configSource: "default" };
  }
  return { prefs: parsed.data, configSource: "override" };
}

export async function saveThreadSearchPrefs(
  patch: Partial<ThreadSearchPrefs>,
  opts?: ThreadSearchEnvOptions,
): Promise<{ prefs: ThreadSearchPrefs; configSource: "default" | "override" }> {
  const env = resolveEnv(opts);
  const cur = await loadThreadSearchPrefs(opts);
  const next = ThreadSearchPrefsSchema.parse({ ...cur.prefs, ...patch });
  await fs.mkdir(path.dirname(env.prefsPath), { recursive: true });
  await fs.writeFile(env.prefsPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return { prefs: next, configSource: "override" };
}

export async function resetThreadSearchPrefs(
  opts?: ThreadSearchEnvOptions,
): Promise<{ prefs: ThreadSearchPrefs; configSource: "default" }> {
  const env = resolveEnv(opts);
  await fs.rm(env.prefsPath, { force: true }).catch(() => {});
  return { prefs: { ...DEFAULT_THREAD_SEARCH_PREFS }, configSource: "default" };
}

function upsertDocRows(db: SqliteDatabaseLike, ftsSupported: boolean, rows: IndexedDocRow[]): number {
  if (rows.length === 0) return 0;
  const selectSig = db.prepare("SELECT sig FROM thread_docs WHERE doc_id = ?");
  const upsertDoc = db.prepare(`
    INSERT OR REPLACE INTO thread_docs (
      doc_id, source_home, title, harness_title, body, cwd, project_name,
      updated_at, sig, workspace_id, agent_id, conversation_id, provider,
      archived, storage_state, remote_archive, transcript_path
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteFts = ftsSupported ? db.prepare("DELETE FROM thread_fts WHERE doc_id = ?") : null;
  const insertFts = ftsSupported
    ? db.prepare("INSERT INTO thread_fts (doc_id, title, harness_title, body, cwd) VALUES (?, ?, ?, ?, ?)")
    : null;

  let written = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const r of rows) {
      const existing = selectSig.get(r.doc_id) as { sig?: string } | undefined;
      if (existing?.sig === r.sig) continue;
      upsertDoc.run(
        r.doc_id,
        r.source_home,
        r.title,
        r.harness_title,
        r.body,
        r.cwd,
        r.project_name,
        r.updated_at,
        r.sig,
        r.workspace_id,
        r.agent_id,
        r.conversation_id,
        r.provider,
        r.archived,
        r.storage_state,
        r.remote_archive,
        r.transcript_path,
      );
      if (deleteFts && insertFts) {
        deleteFts.run(r.doc_id);
        insertFts.run(r.doc_id, r.title, r.harness_title, r.body, r.cwd);
      }
      written += 1;
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
  return written;
}

/**
 * Extract compact conversational text from an Antigravity `transcript.jsonl`.
 * Keeps user prompts (<= 900 chars) + first substantive reply (<= 1,400 chars) +
 * latest reply (<= 1,300 chars) so multi-turn follow-ups never erase Turn 1 facts
 * while keeping the FTS5 index small (< 4 MB) and sub-second on cold builds.
 */
export async function extractAntigravityTranscriptText(filePath: string): Promise<string> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_TRANSCRIPT_BYTES_TO_READ) return "";
    const raw = await fs.readFile(filePath, "utf8");
    const prompts: string[] = [];
    let promptChars = 0;
    let firstAnswer = "";
    let lastAnswer = "";
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.length > 400_000) continue;
      if (!trimmed.includes('"USER_INPUT"') && !trimmed.includes('"PLANNER_RESPONSE"')) continue;
      let parsed: { type?: unknown; content?: unknown } | null = null;
      try {
        parsed = JSON.parse(trimmed) as { type?: unknown; content?: unknown };
      } catch {
        continue;
      }
      const kind = typeof parsed?.type === "string" ? parsed.type : "";
      const content = typeof parsed?.content === "string" ? parsed.content : "";
      if (!content.trim()) continue;
      if (kind === "USER_INPUT" && promptChars < 900) {
        const cleaned = cleanUserRequestText(content);
        if (cleaned) {
          const slice = cleaned.slice(0, 900 - promptChars);
          prompts.push(slice);
          promptChars += slice.length + 1;
        }
      } else if (kind === "PLANNER_RESPONSE") {
        const cleaned = content.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
        if (cleaned) {
          if (!firstAnswer && cleaned.length >= 30) {
            firstAnswer = cleaned.slice(0, 1400);
          }
          lastAnswer = cleaned.slice(0, 1300);
        }
      }
    }
    const parts: string[] = [];
    if (prompts.length > 0) parts.push(prompts.join(" "));
    if (firstAnswer) parts.push(firstAnswer);
    if (lastAnswer && lastAnswer !== firstAnswer) parts.push(lastAnswer);
    return parts.join("\n").slice(0, MAX_BODY_CHARS_PER_DOC);
  } catch {
    return "";
  }
}

/**
 * Extract clean conversational text + metadata from a Claude Code `.jsonl` session file.
 */
export async function extractClaudeTranscriptInfo(filePath: string): Promise<{
  title: string;
  cwd: string;
  body: string;
}> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_TRANSCRIPT_BYTES_TO_READ) {
      return { title: "", cwd: "", body: "" };
    }
    const raw = await fs.readFile(filePath, "utf8");
    let summary = "";
    let cwd = "";
    let firstPrompt = "";
    const parts: string[] = [];
    let total = 0;

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.length > 400_000) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const kind = typeof obj.type === "string" ? obj.type : "";
      if (kind === "summary" && !summary && typeof obj.summary === "string") {
        summary = obj.summary.trim();
      }
      if (!cwd && typeof obj.cwd === "string" && obj.cwd.trim()) {
        cwd = obj.cwd.trim();
      }
      if (kind !== "user" && kind !== "assistant") continue;
      if (kind === "user" && obj.isMeta === true) continue;
      const msg = (obj.message && typeof obj.message === "object"
        ? (obj.message as Record<string, unknown>)
        : obj) as Record<string, unknown>;
      const content = msg.content;
      let text = "";
      if (typeof content === "string") {
        text = content;
      } else if (Array.isArray(content)) {
        const blocks: string[] = [];
        for (const b of content) {
          if (b && typeof b === "object" && (b as { type?: unknown }).type === "text") {
            const t = (b as { text?: unknown }).text;
            if (typeof t === "string" && t.trim()) blocks.push(t);
          }
        }
        text = blocks.join(" ");
      }
      const cleaned = cleanUserRequestText(text);
      if (!cleaned) continue;
      if (kind === "user" && !firstPrompt) {
        firstPrompt = cleaned.slice(0, 100);
      }
      const remaining = MAX_BODY_CHARS_PER_DOC - total;
      if (remaining > 0) {
        const slice = cleaned.length > remaining ? cleaned.slice(0, remaining) : cleaned;
        parts.push(slice);
        total += slice.length + 1;
      }
    }
    return {
      title: summary || firstPrompt,
      cwd,
      body: parts.join("\n"),
    };
  } catch {
    return { title: "", cwd: "", body: "" };
  }
}

/**
 * Extract clean conversational text + metadata from a Codex `.jsonl` session file.
 */
export async function extractCodexTranscriptInfo(filePath: string): Promise<{
  title: string;
  cwd: string;
  body: string;
}> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_TRANSCRIPT_BYTES_TO_READ) {
      return { title: "", cwd: "", body: "" };
    }
    const raw = await fs.readFile(filePath, "utf8");
    let cwd = "";
    let firstPrompt = "";
    const parts: string[] = [];
    let total = 0;

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.length > 400_000) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const payload = (obj.payload && typeof obj.payload === "object"
        ? (obj.payload as Record<string, unknown>)
        : obj) as Record<string, unknown>;
      if (!cwd && typeof payload.cwd === "string" && payload.cwd.trim()) {
        cwd = payload.cwd.trim();
      }
      const role = typeof payload.role === "string" ? payload.role : "";
      if (role !== "user" && role !== "assistant") continue;
      const content = payload.content;
      let text = "";
      if (typeof content === "string") {
        text = content;
      } else if (Array.isArray(content)) {
        text = content
          .map((item) => {
            if (!item || typeof item !== "object") return "";
            const t = (item as { text?: unknown }).text;
            return typeof t === "string" ? t : "";
          })
          .filter(Boolean)
          .join(" ");
      }
      const cleaned = cleanUserRequestText(text);
      if (!cleaned) continue;
      if (role === "user" && !firstPrompt) {
        firstPrompt = cleaned.slice(0, 100);
      }
      const remaining = MAX_BODY_CHARS_PER_DOC - total;
      if (remaining > 0) {
        const slice = cleaned.length > remaining ? cleaned.slice(0, remaining) : cleaned;
        parts.push(slice);
        total += slice.length + 1;
      }
    }
    return {
      title: firstPrompt,
      cwd,
      body: parts.join("\n"),
    };
  } catch {
    return { title: "", cwd: "", body: "" };
  }
}

interface SummaryDbRow {
  cid: string;
  title: string;
  preview: string;
  updatedAt: string;
  cwd: string;
}

function countRowsFast(dbPath: string, sql: string): number {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync || !fsSync.existsSync(dbPath)) return 0;
  let db: SqliteDatabaseLike | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const row = db.prepare(sql).get() as Record<string, unknown> | undefined;
    return row ? Number(Object.values(row)[0] ?? 0) : 0;
  } catch {
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function lookupConversationSummaryTitlesByIds(
  dbPath: string,
  cids: string[],
): Map<string, SummaryDbRow> {
  const map = new Map<string, SummaryDbRow>();
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync || !fsSync.existsSync(dbPath) || cids.length === 0) return map;
  let db: SqliteDatabaseLike | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const cols = new Set(
      (db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: string }>).map(
        (r) => String(r.name ?? ""),
      ),
    );
    const previewExpr = cols.has("preview") ? "COALESCE(preview, '')" : "''";
    const chunkSize = 400;
    for (let i = 0; i < cids.length; i += chunkSize) {
      const chunk = cids.slice(i, i + chunkSize);
      const ph = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT conversation_id, COALESCE(title, ''), ${previewExpr}, COALESCE(last_modified_time, ''), COALESCE(workspace_uris, '') FROM conversation_summaries WHERE conversation_id IN (${ph})`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const vals = Object.values(row);
        const cid = String(vals[0] ?? "").trim();
        if (!cid) continue;
        const urisRaw = String(vals[4] ?? "").trim();
        let cwd = "";
        if (urisRaw) {
          try {
            const parsed = JSON.parse(urisRaw) as unknown;
            if (Array.isArray(parsed) && typeof parsed[0] === "string") {
              cwd = decodeURIComponent(parsed[0].replace(/^file:\/\//i, ""));
            }
          } catch {
            // ignore
          }
        }
        map.set(cid, {
          cid,
          title: String(vals[1] ?? "").trim(),
          preview: String(vals[2] ?? "").trim(),
          updatedAt: String(vals[3] ?? "").trim(),
          cwd,
        });
      }
    }
    return map;
  } catch {
    return map;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function queryConversationSummariesDirect(
  dbPath: string,
  ownsCliRows: boolean,
  tokens: string[],
  limit: number,
): SummaryDbRow[] {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync || !fsSync.existsSync(dbPath) || tokens.length === 0) return [];
  let db: SqliteDatabaseLike | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const hasFtsTable = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversations_fts'")
        .get(),
    );
    const asciiPrefixSafe = tokens.every((t) => /^[a-z0-9_.-]{2,}$/i.test(t));

    // Fast path: Antigravity's built-in conversations_fts FTS5 index (~3-8ms, covers full multi-turn
    // user_body + agent_body across all archived/evicted sessions without scanning 380MB raw_summary blobs).
    if (hasFtsTable && asciiPrefixSafe) {
      const ftsExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" AND ");
      const ftsRows = db
        .prepare(
          `SELECT conversation_id, COALESCE(title, ''), COALESCE(snippet(conversations_fts, 13, '', '', '...', 20), '') || ' ' || COALESCE(snippet(conversations_fts, 14, '', '', '...', 20), ''), COALESCE(last_modified_time, ''), COALESCE(workspace, '') FROM conversations_fts WHERE conversations_fts MATCH ? ORDER BY last_modified_time DESC LIMIT ?`,
        )
        .all(ftsExpr, limit * 2) as Array<Record<string, unknown>>;
      const seen = new Set<string>();
      const out: SummaryDbRow[] = [];
      for (const row of ftsRows) {
        const vals = Object.values(row);
        const cid = String(vals[0] ?? "").trim();
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        out.push({
          cid,
          title: String(vals[1] ?? "").trim(),
          preview: String(vals[2] ?? "").trim(),
          updatedAt: String(vals[3] ?? "").trim(),
          cwd: String(vals[4] ?? "").trim(),
        });
        if (out.length >= limit) break;
      }
      return out;
    }

    const cols = new Set(
      (db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: string }>).map(
        (r) => String(r.name ?? ""),
      ),
    );
    const previewExpr = cols.has("preview") ? "COALESCE(preview, '')" : "''";
    const whereParts: string[] = [];
    const params: unknown[] = [];
    if (!ownsCliRows && cols.has("source")) {
      whereParts.push("(source IS NULL OR source != 'CORTEX_TRAJECTORY_SOURCE_CLI')");
    }
    for (const tok of tokens) {
      whereParts.push(
        `(lower(COALESCE(title,'') || ' ' || ${previewExpr} || ' ' || COALESCE(conversation_id,'')) LIKE ?)`,
      );
      params.push(`%${tok}%`);
    }
    const rows = db
      .prepare(
        `SELECT conversation_id, COALESCE(title, ''), ${previewExpr}, COALESCE(last_modified_time, ''), COALESCE(workspace_uris, '') FROM conversation_summaries WHERE ${whereParts.join(" AND ")} ORDER BY last_modified_time DESC LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    const out: SummaryDbRow[] = [];
    for (const row of rows) {
      const vals = Object.values(row);
      const cid = String(vals[0] ?? "").trim();
      if (!cid) continue;
      const urisRaw = String(vals[4] ?? "").trim();
      let cwd = "";
      if (urisRaw) {
        try {
          const parsed = JSON.parse(urisRaw) as unknown;
          if (Array.isArray(parsed) && typeof parsed[0] === "string") {
            cwd = decodeURIComponent(parsed[0].replace(/^file:\/\//i, ""));
          }
        } catch {
          // ignore
        }
      }
      out.push({
        cid,
        title: String(vals[1] ?? "").trim(),
        preview: String(vals[2] ?? "").trim(),
        updatedAt: String(vals[3] ?? "").trim(),
        cwd,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function querySemanticDbDirect(
  dbPath: string,
  tokens: string[],
  limit: number,
): SemanticDbRow[] {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync || !fsSync.existsSync(dbPath) || tokens.length === 0) return [];
  let db: SqliteDatabaseLike | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    const whereParts = tokens.map(
      () => "lower(COALESCE(title,'') || ' ' || COALESCE(text,'') || ' ' || COALESCE(cid,'')) LIKE ?",
    );
    const params = tokens.map((t) => `%${t}%`);
    const rows = db
      .prepare(
        `SELECT COALESCE(home,''), COALESCE(cid,''), COALESCE(title,''), COALESCE(text,''), COALESCE(embedded_at,''), COALESCE(path,'') FROM docs WHERE ${whereParts.join(" AND ")} ORDER BY embedded_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;
    const out: SemanticDbRow[] = [];
    for (const row of rows) {
      const vals = Object.values(row);
      const home = String(vals[0] ?? "").trim();
      const cid = String(vals[1] ?? "").trim();
      if (!home || !cid) continue;
      out.push({
        home,
        cid,
        title: String(vals[2] ?? "").trim(),
        text: String(vals[3] ?? "").trim(),
        embeddedAt: String(vals[4] ?? "").trim(),
        path: String(vals[5] ?? "").trim(),
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function readConversationSummariesDb(
  dbPath: string,
  ownsCliRows: boolean,
): SummaryDbRow[] {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync || !fsSync.existsSync(dbPath)) return [];
  let db: SqliteDatabaseLike | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const cols = new Set(
      (db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: string }>).map(
        (r) => String(r.name ?? ""),
      ),
    );
    const previewExpr = cols.has("preview") ? "COALESCE(preview, '')" : "''";
    const whereClause =
      !ownsCliRows && cols.has("source")
        ? "WHERE source IS NULL OR source != 'CORTEX_TRAJECTORY_SOURCE_CLI'"
        : "";
    const rows = db
      .prepare(
        `SELECT conversation_id, COALESCE(title, ''), ${previewExpr}, COALESCE(last_modified_time, ''), COALESCE(workspace_uris, '') FROM conversation_summaries ${whereClause}`,
      )
      .all() as Array<Record<string, unknown>>;

    const out: SummaryDbRow[] = [];
    for (const row of rows) {
      const vals = Object.values(row);
      const cid = String(vals[0] ?? "").trim();
      if (!cid) continue;
      const title = String(vals[1] ?? "").trim();
      const preview = String(vals[2] ?? "").trim();
      const updatedAt = String(vals[3] ?? "").trim();
      const urisRaw = String(vals[4] ?? "").trim();
      let cwd = "";
      if (urisRaw) {
        try {
          const parsed = JSON.parse(urisRaw) as unknown;
          if (Array.isArray(parsed) && typeof parsed[0] === "string") {
            cwd = decodeURIComponent(parsed[0].replace(/^file:\/\//i, ""));
          }
        } catch {
          // ignore malformed uri json
        }
      }
      out.push({ cid, title, preview, updatedAt, cwd });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

interface SemanticDbRow {
  home: string;
  cid: string;
  title: string;
  text: string;
  embeddedAt: string;
  path: string;
}

function readSemanticDbRows(dbPath: string): SemanticDbRow[] {
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync || !fsSync.existsSync(dbPath)) return [];
  let db: SqliteDatabaseLike | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    const rows = db
      .prepare(
        "SELECT COALESCE(home, ''), COALESCE(cid, ''), COALESCE(title, ''), COALESCE(text, ''), COALESCE(embedded_at, ''), COALESCE(path, '') FROM docs WHERE title != '' OR text != ''",
      )
      .all() as Array<Record<string, unknown>>;
    const out: SemanticDbRow[] = [];
    for (const row of rows) {
      const vals = Object.values(row);
      const home = String(vals[0] ?? "").trim();
      const cid = String(vals[1] ?? "").trim();
      if (!home || !cid) continue;
      out.push({
        home,
        cid,
        title: String(vals[2] ?? "").trim(),
        text: String(vals[3] ?? "").trim(),
        embeddedAt: String(vals[4] ?? "").trim(),
        path: String(vals[5] ?? "").trim(),
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function resolveTranscriptPathSync(baseDir: string, cid: string): string | null {
  const rel = path.join(cid, ".system_generated", "logs", "transcript.jsonl");
  for (const root of [
    path.join(baseDir, "brain"),
    path.join(baseDir, "conversation_vault", "brain"),
    path.join(baseDir, "conversation_vault", "transcript_shelf"),
  ]) {
    const candidate = path.join(root, rel);
    if (fsSync.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveAntigravityStorageState(
  baseDir: string,
  cid: string,
  manifestRec: VaultManifestRecord | undefined,
  transcriptPath: string | null,
): { storageState: ThreadStorageState; remoteArchive: string } {
  const liveDb = path.join(baseDir, "conversations", `${cid}.db`);
  if (fsSync.existsSync(liveDb)) {
    return { storageState: "live", remoteArchive: String(manifestRec?.stored_in_remote ?? "") };
  }
  const vaultDb = path.join(baseDir, "conversation_vault", "conversations", `${cid}.db`);
  const pinnedDb = path.join(
    baseDir,
    "conversation_vault",
    "pinned_conversations",
    "conversations",
    `${cid}.db`,
  );
  if (fsSync.existsSync(vaultDb) || fsSync.existsSync(pinnedDb)) {
    return { storageState: "local_vault", remoteArchive: String(manifestRec?.stored_in_remote ?? "") };
  }
  if (manifestRec?.stored_in_remote) {
    return { storageState: "cloud_gdrive", remoteArchive: String(manifestRec.stored_in_remote) };
  }
  if (transcriptPath) {
    return { storageState: "local_transcript", remoteArchive: "" };
  }
  return { storageState: "summary_only", remoteArchive: "" };
}

function buildProjectNameMap(projects: RawPaseoProject[] | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(projects)) return map;
  for (const p of projects) {
    const pid = String(p?.projectId ?? p?.id ?? "").trim();
    if (!pid) continue;
    const name = String(p?.customName ?? p?.name ?? "").trim() || path.basename(String(p?.repoRoot ?? p?.cwd ?? ""));
    if (name) map.set(pid, name);
  }
  return map;
}

function pickPrimaryAgentForWorkspace(agents: CachedAgentRecord[]): CachedAgentRecord | null {
  if (agents.length === 0) return null;
  const nonInternal = agents.filter((a) => !a.internal && !a.isTitleGenerator);
  const pool = nonInternal.length > 0 ? nonInternal : agents;
  const sorted = [...pool].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return sorted[0] ?? null;
}

async function listRecentLiveBrainTranscripts(
  baseDir: string,
  maxEntries: number,
): Promise<Array<{ cid: string; transcriptPath: string; mtimeMs: number; size: number }>> {
  const brainDir = path.join(baseDir, "brain");
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: Array<{ cid: string; transcriptPath: string; mtimeMs: number; size: number }> = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !UUID_RE.test(ent.name)) continue;
    const tp = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = await fs.stat(tp);
      if (st.isFile() && st.size > 0 && st.size <= MAX_TRANSCRIPT_BYTES_TO_READ) {
        found.push({ cid: ent.name, transcriptPath: tp, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch {
      // missing transcript
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxEntries);
}

async function readLatestBackupSnapshotWorkspaces(
  env: ResolvedEnv,
): Promise<{ workspaces: RawPaseoWorkspace[]; remotePath: string }> {
  const receipt = await readJsonFileCached<HygieneReceipt>(env.hygieneReceiptPath, { statTtlMs: 30_000 });
  const remotePath = typeof receipt?.remote_path === "string" ? receipt.remote_path.trim() : "";
  const backupDir = path.join(env.paseoDir, "vec-patches", "archive-backups");
  try {
    const names = (await fs.readdir(backupDir))
      .filter((n) => /^workspaces-\d{8}-\d{6}\.json$/i.test(n))
      .sort()
      .reverse();
    if (names.length === 0) return { workspaces: [], remotePath };
    const parsed = await readJsonFileCached<RawPaseoWorkspace[]>(path.join(backupDir, names[0]), {
      statTtlMs: 60_000,
      maxBytes: 32 * 1024 * 1024,
    });
    return { workspaces: Array.isArray(parsed) ? parsed : [], remotePath };
  } catch {
    return { workspaces: [], remotePath };
  }
}

async function performQuickSync(
  env: ResolvedEnv,
  state: EngineState,
  opts?: ThreadSearchEnvOptions,
  force = false,
): Promise<void> {
  const now = Date.now();
  if (!force && state.lastQuickSyncMs > 0 && now - state.lastQuickSyncMs < QUICK_SYNC_TTL_MS) {
    return;
  }
  const existingDb = ensureIndexDb(env, state, false);
  const hasPersistedDocs = Boolean(
    existingDb && existingDb.prepare("SELECT 1 FROM thread_docs LIMIT 1").get(),
  );
  if (state.syncInFlight) {
    if (!force && hasPersistedDocs) return;
    return state.syncInFlight;
  }

  const work = (async () => {
    const db = existingDb ?? ensureIndexDb(env, state, false);
    if (!db) return;

    const [
      agentSnap,
      workspacesRaw,
      projectsRaw,
      cliManifest,
      ideManifest,
      backupSnap,
      liveCliTranscripts,
      liveIdeTranscripts,
    ] = await Promise.all([
      getAgentIndex({ agentsRoot: path.join(env.paseoDir, "agents"), hotMemoTtlMs: 3_000 }),
      readJsonFileCached<RawPaseoWorkspace[]>(path.join(env.paseoDir, "projects", "workspaces.json"), {
        statTtlMs: 2_000,
        maxBytes: 32 * 1024 * 1024,
      }),
      readJsonFileCached<RawPaseoProject[]>(path.join(env.paseoDir, "projects", "projects.json"), {
        statTtlMs: 5_000,
      }),
      readJsonFileCached<Record<string, VaultManifestRecord>>(
        path.join(env.agCliDir, "conversation_vault", "vault_manifest.json"),
        { statTtlMs: 15_000, maxBytes: 32 * 1024 * 1024 },
      ),
      readJsonFileCached<Record<string, VaultManifestRecord>>(
        path.join(env.agIdeDir, "conversation_vault", "vault_manifest.json"),
        { statTtlMs: 15_000, maxBytes: 32 * 1024 * 1024 },
      ),
      readLatestBackupSnapshotWorkspaces(env),
      listRecentLiveBrainTranscripts(env.agCliDir, 260),
      listRecentLiveBrainTranscripts(env.agIdeDir, 120),
    ]);

    const projectNames = buildProjectNameMap(projectsRaw);
    const workspaces = Array.isArray(workspacesRaw) ? workspacesRaw : [];

    // Collect only the conversationIds referenced by Paseo workspaces for O(1) summary lookup,
    // avoiding mirroring 35,000+ external IDE/semantic rows into a huge duplicate index.
    const paseoReferencedCids: string[] = [];
    for (const ws of workspaces) {
      const wsId = String(ws?.workspaceId ?? ws?.id ?? "").trim();
      if (!wsId) continue;
      const wsAgents = agentSnap.byNormalizedWorkspaceId.get(normalizeAgentWorkspaceKey(wsId)) ?? [];
      const primary = pickPrimaryAgentForWorkspace(wsAgents);
      if (primary?.conversationId) paseoReferencedCids.push(primary.conversationId);
    }
    const cliSummaryByCid = lookupConversationSummaryTitlesByIds(
      path.join(env.agCliDir, "conversation_summaries.db"),
      paseoReferencedCids,
    );

    const liveCliByCid = new Map(liveCliTranscripts.map((t) => [t.cid, t]));

    // Check existing signatures so we only parse modified live transcripts
    const existingSigRows = db
      .prepare("SELECT doc_id, sig, body FROM thread_docs")
      .all() as Array<{ doc_id: string; sig: string; body: string }>;
    const existingById = new Map(existingSigRows.map((r) => [r.doc_id, r]));

    const batch: IndexedDocRow[] = [];
    const seenWorkspaceIds = new Set<string>();

    let activeWsCount = 0;
    let archivedWsCount = 0;

    // 1. Paseo workspaces (active + archived) enriched with agent, harness title, live transcript, and cloud state
    for (const ws of workspaces) {
      const wsId = String(ws?.workspaceId ?? ws?.id ?? "").trim();
      if (!wsId) continue;
      seenWorkspaceIds.add(wsId);
      const isArchived = Boolean(ws.archivedAt && !ws.pinnedAt);
      if (isArchived) archivedWsCount += 1;
      else activeWsCount += 1;

      const wsAgents = agentSnap.byNormalizedWorkspaceId.get(normalizeAgentWorkspaceKey(wsId)) ?? [];
      const primary = pickPrimaryAgentForWorkspace(wsAgents);
      if (primary?.isTitleGenerator) continue;

      const cid = primary?.conversationId ?? "";
      const claudeSid =
        primary?.provider === "claude" && primary.sessionId ? primary.sessionId : "";

      const cliSum = cid ? cliSummaryByCid.get(cid) : undefined;
      const liveCliT = cid ? liveCliByCid.get(cid) : undefined;
      const resolvedT =
        liveCliT?.transcriptPath ?? (cid ? resolveTranscriptPathSync(env.agCliDir, cid) : null);

      const wsTitle =
        String(ws.title ?? "").trim() ||
        String(primary?.title ?? "").trim() ||
        String(ws.displayName ?? "").trim() ||
        wsId;
      const harnessTitle = String(cliSum?.title ?? "").trim();
      const cwd = String(ws.cwd ?? primary?.cwd ?? cliSum?.cwd ?? "").trim();
      const projectName =
        (ws.projectId ? projectNames.get(ws.projectId) : undefined) ??
        (cwd ? path.basename(cwd) : "");
      const updatedAt =
        String(primary?.updatedAt ?? ws.updatedAt ?? cliSum?.updatedAt ?? ws.createdAt ?? "").trim();

      const manifestRec = cid ? cliManifest?.[cid] : undefined;
      const remoteArchive = String(manifestRec?.stored_in_remote ?? "");
      let storageState: ThreadStorageState = isArchived ? "archived_paseo" : "live";
      if (isArchived && remoteArchive && !resolvedT) {
        storageState = "cloud_gdrive";
      }

      const transcriptSig = liveCliT
        ? `${liveCliT.mtimeMs}:${liveCliT.size}`
        : resolvedT
          ? "shelf"
          : "none";
      const docId = `paseo:${wsId}`;
      const sig = `v2|${wsTitle}|${harnessTitle}|${updatedAt}|${isArchived ? 1 : 0}|${transcriptSig}`;

      const prev = existingById.get(docId);
      if (prev && prev.sig === sig) continue;

      let body = "";
      if (liveCliT) {
        body = await extractAntigravityTranscriptText(liveCliT.transcriptPath);
      }
      if (!body && cliSum?.preview) {
        body = cleanUserRequestText(cliSum.preview);
      } else if (!body && prev?.body) {
        body = prev.body;
      }

      const extraAgentTitles = wsAgents
        .filter((a) => !a.isTitleGenerator && a.title && a.title !== wsTitle)
        .map((a) => a.title as string)
        .slice(0, 6);
      if (extraAgentTitles.length > 0) {
        body = `${extraAgentTitles.join(" · ")}\n${body}`.trim();
      }

      batch.push({
        doc_id: docId,
        source_home: "paseo",
        title: wsTitle,
        harness_title: harnessTitle !== wsTitle ? harnessTitle : "",
        body: body.slice(0, MAX_BODY_CHARS_PER_DOC),
        cwd,
        project_name: projectName,
        updated_at: updatedAt,
        sig,
        workspace_id: wsId,
        agent_id: primary?.id ?? "",
        conversation_id: cid || claudeSid,
        provider: primary?.provider ?? "",
        archived: isArchived ? 1 : 0,
        storage_state: storageState,
        remote_archive: remoteArchive,
        transcript_path: resolvedT ?? "",
      });
    }

    // 2. Backup-only Paseo workspaces (absent from live workspaces.json)
    let backupOnlyCount = 0;
    for (const bw of backupSnap.workspaces) {
      const wsId = String(bw?.workspaceId ?? bw?.id ?? "").trim();
      if (!wsId || seenWorkspaceIds.has(wsId)) continue;
      backupOnlyCount += 1;
      const wsTitle = String(bw.title ?? bw.displayName ?? "").trim() || wsId;
      const cwd = String(bw.cwd ?? "").trim();
      const projectName =
        (bw.projectId ? projectNames.get(bw.projectId) : undefined) ??
        (cwd ? path.basename(cwd) : "");
      const updatedAt = String(bw.updatedAt ?? bw.archivedAt ?? bw.createdAt ?? "").trim();
      const docId = `backup:${wsId}`;
      const sig = `v2|${wsTitle}|${updatedAt}|${backupSnap.remotePath}`;
      if (existingById.get(docId)?.sig === sig) continue;
      batch.push({
        doc_id: docId,
        source_home: "backup",
        title: wsTitle,
        harness_title: "",
        body: "",
        cwd,
        project_name: projectName,
        updated_at: updatedAt,
        sig,
        workspace_id: wsId,
        agent_id: "",
        conversation_id: "",
        provider: "",
        archived: 1,
        storage_state: "backup_snapshot",
        remote_archive: backupSnap.remotePath,
        transcript_path: "",
      });
    }

    // 3. Also index recent live IDE transcripts not owned by Paseo (<= 40 most recent)
    for (const liveT of liveIdeTranscripts.slice(0, 40)) {
      const docId = `ide:${liveT.cid}`;
      const sig = `v2|${liveT.mtimeMs}:${liveT.size}`;
      if (existingById.get(docId)?.sig === sig) continue;
      const body = await extractAntigravityTranscriptText(liveT.transcriptPath);
      if (!body) continue;
      const manifestRec = ideManifest?.[liveT.cid];
      const { storageState, remoteArchive } = resolveAntigravityStorageState(
        env.agIdeDir,
        liveT.cid,
        manifestRec,
        liveT.transcriptPath,
      );
      batch.push({
        doc_id: docId,
        source_home: "ide",
        title: cleanUserRequestText(body).slice(0, 88) || liveT.cid.slice(0, 8),
        harness_title: "",
        body: body.slice(0, MAX_BODY_CHARS_PER_DOC),
        cwd: "",
        project_name: "Antigravity IDE",
        updated_at: new Date(liveT.mtimeMs).toISOString(),
        sig,
        workspace_id: "",
        agent_id: "",
        conversation_id: liveT.cid,
        provider: "antigravity",
        archived: storageState === "live" ? 0 : 1,
        storage_state: storageState,
        remote_archive: remoteArchive,
        transcript_path: liveT.transcriptPath,
      });
    }

    if (state.db !== db) return;
    upsertDocRows(db, state.ftsSupported, batch);

    const cliCloudCount = cliManifest
      ? Object.values(cliManifest).filter((r) => Boolean(r?.stored_in_remote)).length
      : 0;
    const ideCloudCount = ideManifest
      ? Object.values(ideManifest).filter((r) => Boolean(r?.stored_in_remote)).length
      : 0;

    state.counts = {
      paseoActiveWorkspaces: activeWsCount,
      paseoArchivedWorkspaces: archivedWsCount,
      paseoAgents: agentSnap.records.length,
      antigravityCliSummaries: countRowsFast(
        path.join(env.agCliDir, "conversation_summaries.db"),
        "SELECT COUNT(*) FROM conversation_summaries",
      ),
      antigravityIdeSummaries: countRowsFast(
        path.join(env.agIdeDir, "conversation_summaries.db"),
        "SELECT COUNT(*) FROM conversation_summaries",
      ),
      semanticDbDocs: countRowsFast(env.semanticDbPath, "SELECT COUNT(*) FROM docs"),
      cloudVaultEntries: cliCloudCount + ideCloudCount,
      claudeSessions: countRowsFast(env.semanticDbPath, "SELECT COUNT(*) FROM docs WHERE home = 'claude'"),
      codexSessions: state.counts.codexSessions,
      backupSnapshotWorkspaces: backupOnlyCount,
    };
    state.lastQuickSyncMs = Date.now();
    state.lastSyncIso = new Date().toISOString();
    try {
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('counts_json', ?)").run(
        JSON.stringify(state.counts),
      );
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('last_sync_iso', ?)").run(
        state.lastSyncIso,
      );
    } catch {
      // ignore meta cache write failure
    }
    // Direct read-through handles summaries DB + semantic.db without heavy background copying;
    // keep lightweight backfill disabled unless explicitly requested to keep SSD & CPU near 0.
    state.backfillCompleted = true;
    void opts;
  })().finally(() => {
    state.syncInFlight = null;
  });

  state.syncInFlight = work;
  // Stale-while-revalidate: when an indexed DB already exists on disk, never stall RPC callers
  // for a background incremental sync; only await synchronously on brand-new DBs or explicit rebuilds.
  if (!force && hasPersistedDocs) {
    void work.catch(() => {});
    return;
  }
  return work;
}

interface BackfillTask {
  kind: "ag_cli_shelf" | "ag_ide_shelf" | "claude_jsonl" | "codex_jsonl";
  cid: string;
  filePath: string;
  docIdHint?: string;
}

async function collectBackfillTasks(
  env: ResolvedEnv,
  agentSnap: AgentIndexSnapshot,
): Promise<BackfillTask[]> {
  const tasks: BackfillTask[] = [];
  const collectShelf = async (baseDir: string, kind: "ag_cli_shelf" | "ag_ide_shelf") => {
    const shelfDir = path.join(baseDir, "conversation_vault", "transcript_shelf");
    let dirs: fsSync.Dirent[];
    try {
      dirs = await fs.readdir(shelfDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirs) {
      if (!d.isDirectory() || !UUID_RE.test(d.name)) continue;
      const tp = path.join(shelfDir, d.name, ".system_generated", "logs", "transcript.jsonl");
      if (fsSync.existsSync(tp)) {
        const ag = kind === "ag_cli_shelf" ? agentSnap.byConversationId.get(d.name) : undefined;
        tasks.push({
          kind,
          cid: d.name,
          filePath: tp,
          docIdHint: ag?.workspaceId ? `paseo:${ag.workspaceId}` : `${kind === "ag_cli_shelf" ? "cli" : "ide"}:${d.name}`,
        });
      }
    }
  };

  await collectShelf(env.agCliDir, "ag_cli_shelf");
  await collectShelf(env.agIdeDir, "ag_ide_shelf");

  // Collect Codex sessions (<home>/.codex/sessions/YYYY/MM/DD/*.jsonl)
  const walkCodex = async (dir: string, depth: number) => {
    if (depth > 4) return;
    let ents: fsSync.Dirent[];
    try {
      ents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walkCodex(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        tasks.push({
          kind: "codex_jsonl",
          cid: ent.name.replace(/\.jsonl$/i, ""),
          filePath: full,
          docIdHint: `codex:${ent.name.replace(/\.jsonl$/i, "")}`,
        });
      }
    }
  };
  await walkCodex(env.codexDir, 0);

  // Collect recent live Claude Code project jsonl files not covered by semantic.db yet
  try {
    const projDirs = await fs.readdir(env.claudeDir, { withFileTypes: true });
    for (const pd of projDirs) {
      if (!pd.isDirectory()) continue;
      const pFull = path.join(env.claudeDir, pd.name);
      const files = await fs.readdir(pFull, { withFileTypes: true }).catch(() => []);
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const cid = f.name.replace(/\.jsonl$/i, "");
        const ag = agentSnap.byProviderSessionId.get(cid);
        tasks.push({
          kind: "claude_jsonl",
          cid,
          filePath: path.join(pFull, f.name),
          docIdHint: ag?.workspaceId ? `paseo:${ag.workspaceId}` : `claude:${cid}`,
        });
      }
    }
  } catch {
    // ignore missing claude dir
  }

  return tasks;
}

function scheduleBackgroundBackfill(
  env: ResolvedEnv,
  state: EngineState,
  agentSnap: AgentIndexSnapshot,
): void {
  if (state.backfillRunning || process.env.NODE_TEST_CONTEXT) return;
  state.backfillRunning = true;

  void (async () => {
    try {
      const tasks = await collectBackfillTasks(env, agentSnap);
      state.backfillTotal = tasks.length;
      state.backfillProcessed = 0;
      let codexCount = 0;
      let cursor = 0;

      const processChunk = async () => {
        const db = state.db;
        if (!db) {
          state.backfillRunning = false;
          return;
        }
        const slice = tasks.slice(cursor, cursor + BACKFILL_CHUNK_SIZE);
        cursor += slice.length;
        if (slice.length === 0) {
          state.counts.codexSessions = codexCount;
          state.backfillRunning = false;
          state.backfillCompleted = true;
          return;
        }

        const selectDoc = db.prepare(
          "SELECT doc_id, source_home, title, harness_title, body, cwd, project_name, updated_at, sig, workspace_id, agent_id, conversation_id, provider, archived, storage_state, remote_archive, transcript_path FROM thread_docs WHERE doc_id = ?",
        );
        const updates: IndexedDocRow[] = [];

        for (const task of slice) {
          state.backfillProcessed += 1;
          if (task.kind === "codex_jsonl") codexCount += 1;
          let st: fsSync.Stats;
          try {
            st = await fs.stat(task.filePath);
          } catch {
            continue;
          }
          if (!st.isFile() || st.size === 0 || st.size > MAX_TRANSCRIPT_BYTES_TO_READ) continue;
          const docId = task.docIdHint ?? `${task.kind}:${task.cid}`;
          const existing = selectDoc.get(docId) as IndexedDocRow | undefined;
          const fileSigTag = `bf:${st.mtimeMs}:${st.size}`;
          if (existing?.sig?.includes(fileSigTag)) continue;

          if (task.kind === "ag_cli_shelf" || task.kind === "ag_ide_shelf") {
            const body = await extractAntigravityTranscriptText(task.filePath);
            if (!body) continue;
            if (existing) {
              updates.push({
                ...existing,
                body: body.slice(0, MAX_BODY_CHARS_PER_DOC),
                transcript_path: existing.transcript_path || task.filePath,
                sig: `${existing.sig}|${fileSigTag}`,
              });
            } else {
              updates.push({
                doc_id: docId,
                source_home: task.kind === "ag_cli_shelf" ? "cli" : "ide",
                title: cleanUserRequestText(body).slice(0, 88) || task.cid.slice(0, 8),
                harness_title: "",
                body: body.slice(0, MAX_BODY_CHARS_PER_DOC),
                cwd: "",
                project_name: task.kind === "ag_cli_shelf" ? "Antigravity CLI" : "Antigravity IDE",
                updated_at: new Date(st.mtimeMs).toISOString(),
                sig: fileSigTag,
                workspace_id: "",
                agent_id: "",
                conversation_id: task.cid,
                provider: "antigravity",
                archived: 1,
                storage_state: "local_transcript",
                remote_archive: "",
                transcript_path: task.filePath,
              });
            }
          } else if (task.kind === "claude_jsonl") {
            const info = await extractClaudeTranscriptInfo(task.filePath);
            if (!info.body && !info.title) continue;
            if (existing) {
              updates.push({
                ...existing,
                harness_title: existing.harness_title || (info.title !== existing.title ? info.title : ""),
                body: info.body.slice(0, MAX_BODY_CHARS_PER_DOC) || existing.body,
                cwd: existing.cwd || info.cwd,
                transcript_path: existing.transcript_path || task.filePath,
                sig: `${existing.sig}|${fileSigTag}`,
              });
            } else {
              updates.push({
                doc_id: docId,
                source_home: "claude",
                title: info.title || task.cid.slice(0, 8),
                harness_title: "",
                body: info.body.slice(0, MAX_BODY_CHARS_PER_DOC),
                cwd: info.cwd,
                project_name: info.cwd ? path.basename(info.cwd) : "Claude Code",
                updated_at: new Date(st.mtimeMs).toISOString(),
                sig: fileSigTag,
                workspace_id: "",
                agent_id: "",
                conversation_id: task.cid,
                provider: "claude",
                archived: 1,
                storage_state: "local_transcript",
                remote_archive: "",
                transcript_path: task.filePath,
              });
            }
          } else if (task.kind === "codex_jsonl") {
            const info = await extractCodexTranscriptInfo(task.filePath);
            if (!info.body && !info.title) continue;
            updates.push({
              doc_id: docId,
              source_home: "codex",
              title: info.title || task.cid.slice(0, 12),
              harness_title: "",
              body: info.body.slice(0, MAX_BODY_CHARS_PER_DOC),
              cwd: info.cwd,
              project_name: info.cwd ? path.basename(info.cwd) : "Codex",
              updated_at: new Date(st.mtimeMs).toISOString(),
              sig: fileSigTag,
              workspace_id: "",
              agent_id: "",
              conversation_id: task.cid,
              provider: "codex",
              archived: 1,
              storage_state: "local_transcript",
              remote_archive: "",
              transcript_path: task.filePath,
            });
          }
        }

        if (updates.length > 0 && state.db) {
          try {
            upsertDocRows(state.db, state.ftsSupported, updates);
          } catch {
            // ignore transient db busy errors during background chunk
          }
        }

        state.backfillTimer = setTimeout(() => {
          void processChunk();
        }, BACKFILL_CHUNK_DELAY_MS);
        state.backfillTimer.unref?.();
      };

      state.backfillTimer = setTimeout(() => {
        void processChunk();
      }, 250);
      state.backfillTimer.unref?.();
    } catch {
      state.backfillRunning = false;
    }
  })();
}

function hitKindFromRow(row: IndexedDocRow): ThreadHitKind {
  if (row.source_home === "paseo") {
    return row.archived ? "paseo_archived" : "paseo_active";
  }
  if (row.source_home === "backup") return "cloud_vault";
  if (row.source_home === "claude") return "claude";
  if (row.source_home === "codex") return "codex";
  if (row.storage_state === "cloud_gdrive") return "cloud_vault";
  return row.source_home === "ide" ? "external_ide" : "external_cli";
}

function rowMatchesScopeSet(row: IndexedDocRow, scopes: Set<ThreadSearchScope>): boolean {
  if (row.source_home === "paseo") {
    if (row.archived) {
      return (
        scopes.has("paseo_archived") ||
        (row.storage_state === "cloud_gdrive" && scopes.has("cloud_vault"))
      );
    }
    return scopes.has("paseo_active");
  }
  if (row.source_home === "backup") {
    return scopes.has("cloud_vault") || scopes.has("paseo_archived");
  }
  if (row.source_home === "cli") {
    return (
      scopes.has("antigravity_cli") ||
      (row.storage_state === "cloud_gdrive" && scopes.has("cloud_vault"))
    );
  }
  if (row.source_home === "ide") {
    return (
      scopes.has("antigravity_ide") ||
      (row.storage_state === "cloud_gdrive" && scopes.has("cloud_vault"))
    );
  }
  if (row.source_home === "claude") return scopes.has("claude");
  if (row.source_home === "codex") return scopes.has("codex");
  return true;
}

function buildRestoreCommand(row: IndexedDocRow): string | null {
  if (row.source_home === "claude" && row.conversation_id) {
    return `claude --resume ${row.conversation_id}`;
  }
  if ((row.source_home === "cli" || row.source_home === "paseo") && row.conversation_id && row.storage_state === "cloud_gdrive") {
    return `webhook-hub antigravity restore ${row.conversation_id} --root cli`;
  }
  if (row.source_home === "ide" && row.conversation_id && (row.storage_state === "cloud_gdrive" || row.storage_state === "local_vault")) {
    return `webhook-hub antigravity restore ${row.conversation_id} --root ide`;
  }
  return null;
}

function scoreAndConvertRow(
  row: IndexedDocRow,
  tokens: string[],
  includeSnippets: boolean,
): PastThreadSearchHit | null {
  const combined = `${row.title}\n${row.harness_title}\n${row.body}\n${row.cwd}\n${row.workspace_id}\n${row.agent_id}\n${row.conversation_id}`;
  if (!matchesAllTokensContiguous(combined, tokens)) {
    return null;
  }

  const titleLow = row.title.toLowerCase();
  const harnessLow = row.harness_title.toLowerCase();
  const bodyLow = row.body.toLowerCase();
  const cwdLow = row.cwd.toLowerCase();
  const idBlob = `${row.workspace_id} ${row.agent_id} ${row.conversation_id}`.toLowerCase();

  let score = 0;
  let matchField: ThreadMatchField = "transcript";

  const idHit = tokens.some((t) => t.length >= 4 && idBlob.includes(t));
  const titleAll = tokens.every((t) => titleLow.includes(t));
  const harnessAll = Boolean(harnessLow && tokens.every((t) => harnessLow.includes(t)));
  const bodyAll = Boolean(bodyLow && tokens.every((t) => bodyLow.includes(t)));
  const cwdAll = Boolean(cwdLow && tokens.every((t) => cwdLow.includes(t)));

  if (idHit) {
    score += 120;
    matchField = "id";
  } else if (titleAll) {
    score += 96;
    matchField = "title";
  } else if (harnessAll) {
    score += 88;
    matchField = "harness_title";
  } else if (bodyAll) {
    score += 78;
    matchField = "assistant_reply";
  } else if (cwdAll) {
    score += 50;
    matchField = "cwd";
  } else {
    // Mixed match across title + harness + body
    score += 72;
    matchField = "transcript";
  }

  // Secondary bonuses
  if (titleAll && bodyAll) score += 10;
  if (harnessAll && bodyAll) score += 10;
  if (row.source_home === "paseo" && !row.archived) score += 8;
  else if (row.source_home === "paseo" && row.archived) score += 5;

  // Recency decay bonus (0..14)
  const tsMs = row.updated_at ? Date.parse(row.updated_at) : NaN;
  if (Number.isFinite(tsMs)) {
    const ageDays = Math.max(0, (Date.now() - tsMs) / (24 * 3600 * 1000));
    score += Math.max(0, 14 - Math.log2(1 + ageDays) * 2.2);
  }

  let matchSnippet = "";
  if (includeSnippets) {
    if (bodyLow && tokens.some((t) => bodyLow.includes(t))) {
      matchSnippet = extractCleanMatchSnippet(row.body, tokens, 140);
    } else if (row.harness_title) {
      matchSnippet = row.harness_title;
    } else if (row.body) {
      matchSnippet = extractCleanMatchSnippet(row.body, [], 120);
    }
  }

  const kind = hitKindFromRow(row);
  const subtitleParts: string[] = [];
  if (row.project_name) subtitleParts.push(row.project_name);
  if (row.harness_title && row.harness_title !== row.title) {
    subtitleParts.push(row.harness_title);
  }
  const subtitle = subtitleParts.join(" · ") || row.cwd || row.source_home;

  return {
    id: row.doc_id,
    kind,
    title: row.title || row.harness_title || row.workspace_id || row.conversation_id || row.doc_id,
    harnessTitle: row.harness_title || null,
    subtitle,
    matchSnippet,
    matchField,
    score: Math.round(score * 100) / 100,
    updatedAt: row.updated_at || null,
    workspaceId: row.workspace_id || null,
    agentId: row.agent_id || null,
    provider: row.provider || null,
    conversationId: row.conversation_id || null,
    archived: Boolean(row.archived),
    storageState: row.storage_state,
    remoteArchive: row.remote_archive || null,
    transcriptPath: row.transcript_path || null,
    restoreCommand: buildRestoreCommand(row),
    cwd: row.cwd || null,
    projectName: row.project_name || null,
    sourceHome: row.source_home,
  };
}

/**
 * Bounded targeted `rg --glob transcript.jsonl` fallback used ONLY when the background backfill
 * of historical `transcript_shelf` files has not yet completed and the FTS index returned fewer
 * than `limit` hits.
 */
async function runBoundedRipgrepSupplement(
  env: ResolvedEnv,
  tokens: string[],
  maxFiles = 20,
): Promise<Array<{ home: "cli" | "ide"; cid: string; filePath: string }>> {
  const primary = tokens.reduce((a, b) => (b.length > a.length ? b : a), "");
  if (primary.length < 2) return [];
  const candidateRoots: Array<{ dir: string; home: "cli" | "ide" }> = [
    { dir: path.join(env.agCliDir, "conversation_vault", "transcript_shelf"), home: "cli" },
    { dir: path.join(env.agIdeDir, "conversation_vault", "transcript_shelf"), home: "ide" },
  ];
  const roots = candidateRoots.filter((r) => fsSync.existsSync(r.dir));
  if (roots.length === 0) return [];

  try {
    const { stdout } = await execFileAsync(
      "rg",
      [
        "--hidden",
        "--no-ignore",
        "-a",
        "-F",
        "-i",
        "-l",
        "--max-filesize",
        "15M",
        "--glob",
        "transcript.jsonl",
        primary,
        ...roots.map((r) => r.dir),
      ],
      { timeout: 1800, maxBuffer: 2 * 1024 * 1024 },
    ).catch((err: { stdout?: string; code?: number }) => ({
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
    }));

    const out: Array<{ home: "cli" | "ide"; cid: string; filePath: string }> = [];
    const seen = new Set<string>();
    for (const line of stdout.split("\n")) {
      const fp = line.trim();
      if (!fp) continue;
      const parts = fp.split(path.sep);
      const cid = parts.find((p) => UUID_RE.test(p));
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      const home: "cli" | "ide" = fp.startsWith(env.agCliDir) ? "cli" : "ide";
      out.push({ home, cid, filePath: fp });
      if (out.length >= maxFiles) break;
    }
    return out;
  } catch {
    return [];
  }
}

function buildIndexStats(env: ResolvedEnv, state: EngineState): ThreadSearchIndexStats {
  let indexedDocs = 0;
  if (state.db) {
    try {
      const r = state.db.prepare("SELECT COUNT(*) AS cnt FROM thread_docs").get() as
        | { cnt?: number }
        | undefined;
      indexedDocs = Number(r?.cnt ?? 0);
    } catch {
      indexedDocs = 0;
    }
  }
  let indexBytes = 0;
  try {
    indexBytes = fsSync.statSync(env.indexDbPath).size;
  } catch {
    indexBytes = 0;
  }
  return {
    ...state.counts,
    indexedDocs,
    indexReady: Boolean(state.db && (state.lastQuickSyncMs > 0 || indexedDocs > 0)),
    backfillInProgress: state.backfillRunning,
    backfillProcessed: state.backfillProcessed,
    backfillTotal: state.backfillTotal,
    lastSyncAt: state.lastSyncIso,
    indexBytes,
  };
}

function effectiveScopesFromPrefs(
  requested: ThreadSearchScope[] | undefined,
  prefs: ThreadSearchPrefs,
): Set<ThreadSearchScope> {
  if (requested && requested.length > 0) {
    return new Set(requested);
  }
  const scopes = new Set<ThreadSearchScope>(["paseo_active"]);
  if (prefs.includeArchivedPaseo) scopes.add("paseo_archived");
  if (prefs.includeExternalHarnesses) {
    scopes.add("antigravity_cli");
    scopes.add("antigravity_ide");
  }
  if (prefs.includeCloudVault) scopes.add("cloud_vault");
  if (prefs.includeClaudeCodex) {
    scopes.add("claude");
    scopes.add("codex");
  }
  return scopes;
}

export async function handleSearchPastThreads(
  input: RpcInput<typeof searchPastThreadsRpc>,
  opts?: ThreadSearchEnvOptions,
): Promise<RpcOutput<typeof searchPastThreadsRpc>> {
  const startedAt = Date.now();
  const env = resolveEnv(opts);
  const state = getOrCreateEngineState(env);
  const { prefs, configSource } = await loadThreadSearchPrefs(opts);

  const query = (input.query ?? "").trim();
  const tokens = tokenizeThreadQuery(query);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 60);
  const includeSnippets = input.includeSnippets !== false;

  await performQuickSync(env, state, opts, false);
  const db = state.db;

  if (tokens.length === 0 || !db) {
    return {
      ok: Boolean(db),
      query,
      tokens,
      elapsedMs: Date.now() - startedAt,
      usedLiveFallback: false,
      hits: [],
      stats: buildIndexStats(env, state),
      prefs,
      configSource,
      message: !db
        ? "Local full-text index unavailable"
        : "Enter a keyword to search active, archived, and cloud threads",
    };
  }

  const scopes = effectiveScopesFromPrefs(input.scopes, prefs);
  const ftsQuery = state.ftsSupported ? buildTrigramFtsQuery(tokens) : null;
  let candidateRows: IndexedDocRow[] = [];

  if (ftsQuery) {
    try {
      candidateRows = db
        .prepare(
          `SELECT d.* FROM thread_fts f JOIN thread_docs d ON d.doc_id = f.doc_id WHERE thread_fts MATCH ? ORDER BY d.updated_at DESC LIMIT ?`,
        )
        .all(ftsQuery, Math.max(limit * 8, 160)) as IndexedDocRow[];
    } catch {
      candidateRows = [];
    }
  }

  // Fallback for short (<3 char) / CJK queries without trigram support, or indexed exact/prefix ID lookups
  if (!ftsQuery) {
    const likeClauses = tokens.map(
      () =>
        "lower(title || ' ' || harness_title || ' ' || body || ' ' || cwd || ' ' || workspace_id || ' ' || agent_id || ' ' || conversation_id) LIKE ?",
    );
    const params = tokens.map((t) => `%${t}%`);
    try {
      const extra = db
        .prepare(
          `SELECT * FROM thread_docs WHERE ${likeClauses.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(...params, Math.max(limit * 6, 120)) as IndexedDocRow[];
      const seen = new Set(candidateRows.map((r) => r.doc_id));
      for (const r of extra) {
        if (!seen.has(r.doc_id)) {
          seen.add(r.doc_id);
          candidateRows.push(r);
        }
      }
    } catch {
      // ignore fallback query error
    }
  } else if (tokens.length === 1 && /^[a-z0-9_-]{4,}$/i.test(tokens[0])) {
    // Fast B-tree indexed workspace_id / conversation_id prefix lookup (~1ms)
    const idPrefix = `${tokens[0]}%`;
    try {
      const extra = db
        .prepare(
          "SELECT * FROM thread_docs WHERE workspace_id LIKE ? OR conversation_id LIKE ? OR agent_id LIKE ? LIMIT 20",
        )
        .all(idPrefix, idPrefix, idPrefix) as IndexedDocRow[];
      const seen = new Set(candidateRows.map((r) => r.doc_id));
      for (const r of extra) {
        if (!seen.has(r.doc_id)) {
          seen.add(r.doc_id);
          candidateRows.push(r);
        }
      }
    } catch {
      // ignore id lookup error
    }
  }

  // Tier 2 direct read-through across authoritative external stores (zero duplicate 80MB index):
  // - Antigravity CLI & IDE conversation_summaries.db (~17ms)
  // - Shared semantic.db (27,543 docs across cli/ide/claude, ~150-240ms)
  // - Vault manifests (cloud_gdrive mapping) & Paseo agent cross-linking
  const wantExternalOrCloud =
    scopes.has("antigravity_cli") ||
    scopes.has("antigravity_ide") ||
    scopes.has("claude") ||
    scopes.has("cloud_vault") ||
    scopes.has("paseo_archived") ||
    scopes.has("paseo_active");

  if (wantExternalOrCloud) {
    const [agentSnap, cliManifest, ideManifest] = await Promise.all([
      getAgentIndex({ agentsRoot: path.join(env.paseoDir, "agents"), hotMemoTtlMs: 3_000 }),
      readJsonFileCached<Record<string, VaultManifestRecord>>(
        path.join(env.agCliDir, "conversation_vault", "vault_manifest.json"),
        { statTtlMs: 15_000, maxBytes: 32 * 1024 * 1024 },
      ),
      readJsonFileCached<Record<string, VaultManifestRecord>>(
        path.join(env.agIdeDir, "conversation_vault", "vault_manifest.json"),
        { statTtlMs: 15_000, maxBytes: 32 * 1024 * 1024 },
      ),
    ]);
    const existingDocIds = new Set(candidateRows.map((r) => r.doc_id));
    const selectByWs = db.prepare("SELECT * FROM thread_docs WHERE workspace_id = ? LIMIT 1");

    const addExternalSummaryRow = (home: "cli" | "ide", sum: SummaryDbRow) => {
      const ag = home === "cli" ? agentSnap.byConversationId.get(sum.cid) : undefined;
      if (ag?.workspaceId) {
        const wsDoc = selectByWs.get(ag.workspaceId) as IndexedDocRow | undefined;
        if (wsDoc && !existingDocIds.has(wsDoc.doc_id)) {
          existingDocIds.add(wsDoc.doc_id);
          candidateRows.push({
            ...wsDoc,
            harness_title: wsDoc.harness_title || (sum.title !== wsDoc.title ? sum.title : ""),
            body: wsDoc.body || cleanUserRequestText(sum.preview),
          });
          return;
        }
      }
      const docId = `${home}:${sum.cid}`;
      if (existingDocIds.has(docId)) return;
      existingDocIds.add(docId);
      const baseDir = home === "cli" ? env.agCliDir : env.agIdeDir;
      const manifestRec = home === "cli" ? cliManifest?.[sum.cid] : ideManifest?.[sum.cid];
      const tp = resolveTranscriptPathSync(baseDir, sum.cid);
      const { storageState, remoteArchive } = resolveAntigravityStorageState(
        baseDir,
        sum.cid,
        manifestRec,
        tp,
      );
      candidateRows.push({
        doc_id: docId,
        source_home: home,
        title: sum.title || cleanUserRequestText(sum.preview).slice(0, 88) || sum.cid.slice(0, 8),
        harness_title: "",
        body: cleanUserRequestText(sum.preview),
        cwd: sum.cwd,
        project_name: sum.cwd ? path.basename(sum.cwd) : home === "ide" ? "Antigravity IDE" : "Antigravity CLI",
        updated_at: sum.updatedAt,
        sig: "direct-summary",
        workspace_id: ag?.workspaceId ?? "",
        agent_id: ag?.id ?? "",
        conversation_id: sum.cid,
        provider: "antigravity",
        archived: storageState === "live" ? 0 : 1,
        storage_state: storageState,
        remote_archive: remoteArchive,
        transcript_path: tp ?? "",
      });
    };

    for (const s of queryConversationSummariesDirect(
      path.join(env.agCliDir, "conversation_summaries.db"),
      true,
      tokens,
      Math.max(limit * 2, 24),
    )) {
      addExternalSummaryRow("cli", s);
    }
    for (const s of queryConversationSummariesDirect(
      path.join(env.agIdeDir, "conversation_summaries.db"),
      false,
      tokens,
      Math.max(limit * 2, 24),
    )) {
      addExternalSummaryRow("ide", s);
    }

    for (const semRow of querySemanticDbDirect(env.semanticDbPath, tokens, Math.max(limit * 3, 36))) {
      const home =
        semRow.home === "ide" || semRow.home === "claude" || semRow.home === "cli"
          ? semRow.home
          : null;
      if (!home) continue;
      const ag =
        home === "cli"
          ? agentSnap.byConversationId.get(semRow.cid)
          : home === "claude"
            ? agentSnap.byProviderSessionId.get(semRow.cid)
            : undefined;
      if (ag?.workspaceId) {
        const wsDoc = selectByWs.get(ag.workspaceId) as IndexedDocRow | undefined;
        if (wsDoc) {
          const idx = candidateRows.findIndex((r) => r.doc_id === wsDoc.doc_id);
          const merged: IndexedDocRow = {
            ...wsDoc,
            harness_title: wsDoc.harness_title || (semRow.title !== wsDoc.title ? semRow.title : ""),
            body: wsDoc.body || cleanUserRequestText(semRow.text),
          };
          if (idx === -1) {
            existingDocIds.add(merged.doc_id);
            candidateRows.push(merged);
          } else if (!candidateRows[idx].body && merged.body) {
            candidateRows[idx] = merged;
          }
          continue;
        }
      }
      const docId = `${home}:${semRow.cid}`;
      if (existingDocIds.has(docId)) continue;
      existingDocIds.add(docId);
      if (home === "claude") {
        candidateRows.push({
          doc_id: docId,
          source_home: "claude",
          title: semRow.title || cleanUserRequestText(semRow.text).slice(0, 88) || semRow.cid.slice(0, 8),
          harness_title: "",
          body: cleanUserRequestText(semRow.text),
          cwd: "",
          project_name: "Claude Code",
          updated_at: semRow.embeddedAt,
          sig: "direct-semantic",
          workspace_id: "",
          agent_id: "",
          conversation_id: semRow.cid,
          provider: "claude",
          archived: 1,
          storage_state: semRow.path && fsSync.existsSync(semRow.path) ? "local_transcript" : "summary_only",
          remote_archive: "",
          transcript_path: semRow.path,
        });
      } else {
        const baseDir = home === "cli" ? env.agCliDir : env.agIdeDir;
        const manifestRec = home === "cli" ? cliManifest?.[semRow.cid] : ideManifest?.[semRow.cid];
        const tp = resolveTranscriptPathSync(baseDir, semRow.cid);
        const { storageState, remoteArchive } = resolveAntigravityStorageState(
          baseDir,
          semRow.cid,
          manifestRec,
          tp,
        );
        candidateRows.push({
          doc_id: docId,
          source_home: home,
          title: semRow.title || cleanUserRequestText(semRow.text).slice(0, 88) || semRow.cid.slice(0, 8),
          harness_title: "",
          body: cleanUserRequestText(semRow.text),
          cwd: "",
          project_name: home === "ide" ? "Antigravity IDE" : "Antigravity CLI",
          updated_at: semRow.embeddedAt,
          sig: "direct-semantic",
          workspace_id: "",
          agent_id: "",
          conversation_id: semRow.cid,
          provider: "antigravity",
          archived: storageState === "live" ? 0 : 1,
          storage_state: storageState,
          remote_archive: remoteArchive,
          transcript_path: tp ?? "",
        });
      }
    }
  }

  // Live bounded ripgrep supplement ONLY when fewer than 3 hits were found in indexed + direct stores
  let usedLiveFallback = false;
  if (candidateRows.length < 3 && !opts?.disableBackgroundBackfill) {
    const rgHits = await runBoundedRipgrepSupplement(env, tokens, 18);
    if (rgHits.length > 0) {
      usedLiveFallback = true;
      const agentSnap = await getAgentIndex({
        agentsRoot: path.join(env.paseoDir, "agents"),
        hotMemoTtlMs: 3_000,
      });
      const selectByCid = db.prepare("SELECT * FROM thread_docs WHERE conversation_id = ? LIMIT 1");
      const seenIds = new Set(candidateRows.map((r) => r.doc_id));
      const newRows: IndexedDocRow[] = [];

      for (const h of rgHits) {
        const body = await extractAntigravityTranscriptText(h.filePath);
        if (!body || !matchesAllTokensContiguous(body, tokens)) continue;
        const existing = selectByCid.get(h.cid) as IndexedDocRow | undefined;
        if (existing) {
          const updated: IndexedDocRow = {
            ...existing,
            body: body.slice(0, MAX_BODY_CHARS_PER_DOC),
            transcript_path: existing.transcript_path || h.filePath,
            sig: `${existing.sig}|rg`,
          };
          newRows.push(updated);
          if (!seenIds.has(updated.doc_id)) {
            seenIds.add(updated.doc_id);
            candidateRows.push(updated);
          }
        } else {
          const ag = h.home === "cli" ? agentSnap.byConversationId.get(h.cid) : undefined;
          const docId = ag?.workspaceId ? `paseo:${ag.workspaceId}` : `${h.home}:${h.cid}`;
          const row: IndexedDocRow = {
            doc_id: docId,
            source_home: ag?.workspaceId ? "paseo" : h.home,
            title: ag?.title || cleanUserRequestText(body).slice(0, 88) || h.cid.slice(0, 8),
            harness_title: "",
            body: body.slice(0, MAX_BODY_CHARS_PER_DOC),
            cwd: ag?.cwd ?? "",
            project_name: ag?.cwd ? path.basename(ag.cwd) : h.home === "ide" ? "Antigravity IDE" : "Antigravity CLI",
            updated_at: ag?.updatedAt ?? "",
            sig: `rg:${h.cid}`,
            workspace_id: ag?.workspaceId ?? "",
            agent_id: ag?.id ?? "",
            conversation_id: h.cid,
            provider: ag?.provider ?? "antigravity",
            archived: ag ? (ag.archived ? 1 : 0) : 1,
            storage_state: ag?.archived ? "archived_paseo" : "local_transcript",
            remote_archive: "",
            transcript_path: h.filePath,
          };
          newRows.push(row);
          if (!seenIds.has(row.doc_id)) {
            seenIds.add(row.doc_id);
            candidateRows.push(row);
          }
        }
      }
      if (newRows.length > 0) {
        try {
          upsertDocRows(db, state.ftsSupported, newRows);
        } catch {
          // ignore cache write failure
        }
      }
    }
  }

  const hits: PastThreadSearchHit[] = [];
  const seenKeys = new Set<string>();
  for (const row of candidateRows) {
    if (!rowMatchesScopeSet(row, scopes)) continue;
    const hit = scoreAndConvertRow(row, tokens, includeSnippets);
    if (!hit) continue;
    const dedupeKey = hit.workspaceId ? `ws:${hit.workspaceId}` : hit.conversationId ? `cid:${hit.conversationId}` : hit.id;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    hits.push(hit);
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));
  });

  const sliced = hits.slice(0, limit);
  const elapsedMs = Date.now() - startedAt;

  return {
    ok: true,
    query,
    tokens,
    elapsedMs,
    usedLiveFallback,
    hits: sliced,
    stats: buildIndexStats(env, state),
    prefs,
    configSource,
    message:
      sliced.length > 0
        ? `Matched ${sliced.length} thread(s) in ${elapsedMs}ms`
        : `No threads matched "${query}" (${elapsedMs}ms)`,
  };
}

async function withDaemonBridge<T>(
  env: ResolvedEnv,
  fn: (bridge: ThreadSearchDaemonBridge) => Promise<T>,
  overrideBridge?: ThreadSearchDaemonBridge,
): Promise<T> {
  if (overrideBridge) return fn(overrideBridge);
  const credRaw = await fs.readFile(path.join(env.paseoDir, "local-credential"), "utf8");
  const password = credRaw.trim();
  let listen = "127.0.0.1:6767";
  try {
    const cfg = JSON.parse(await fs.readFile(path.join(env.paseoDir, "config.json"), "utf8")) as {
      daemon?: { listen?: string };
    };
    if (typeof cfg?.daemon?.listen === "string" && cfg.daemon.listen.trim()) {
      listen = cfg.daemon.listen.trim();
    }
  } catch {
    // default listen
  }
  const clientHref = await resolveDaemonClientModuleHref(
    typeof import.meta !== "undefined" ? import.meta.url : undefined,
    env.paseoDir,
  );
  const { createHostClient } = (await import(clientHref)) as {
    createHostClient: (
      url: string,
      opts: { clientId: string; password?: string },
    ) => ThreadSearchDaemonBridge & { connect(): Promise<void>; close(): Promise<void> };
  };
  const wsUrl = `ws://${normalizeDaemonListenAddress(listen)}/ws`;
  const client = createHostClient(wsUrl, {
    clientId: `plugin-thread-search-${Date.now()}`,
    password,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

async function readPreviewTurnsFromDisk(
  filePath: string,
  sourceHome: string,
  maxTurns: number,
): Promise<ThreadSearchTurn[]> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_TRANSCRIPT_BYTES_TO_READ) return [];
    const raw = await fs.readFile(filePath, "utf8");
    const turns: ThreadSearchTurn[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.length > 400_000) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (sourceHome === "claude") {
        const kind = typeof obj.type === "string" ? obj.type : "";
        if (kind !== "user" && kind !== "assistant") continue;
        if (kind === "user" && obj.isMeta === true) continue;
        const msg = (obj.message && typeof obj.message === "object"
          ? (obj.message as Record<string, unknown>)
          : obj) as Record<string, unknown>;
        const content = msg.content;
        let text = "";
        if (typeof content === "string") text = content;
        else if (Array.isArray(content)) {
          text = content
            .filter((b) => b && typeof b === "object" && (b as { type?: unknown }).type === "text")
            .map((b) => String((b as { text?: unknown }).text ?? ""))
            .join("\n");
        }
        const cleaned = kind === "user" ? cleanUserRequestText(text) : text.trim();
        if (cleaned) {
          turns.push({
            role: kind === "user" ? "user" : "assistant",
            text: cleaned.slice(0, 3000),
            timestamp: typeof obj.timestamp === "string" ? obj.timestamp : null,
          });
        }
      } else if (sourceHome === "codex") {
        const payload = (obj.payload && typeof obj.payload === "object"
          ? (obj.payload as Record<string, unknown>)
          : obj) as Record<string, unknown>;
        const role = typeof payload.role === "string" ? payload.role : "";
        if (role !== "user" && role !== "assistant") continue;
        const content = payload.content;
        let text = "";
        if (typeof content === "string") text = content;
        else if (Array.isArray(content)) {
          text = content
            .map((i) => (i && typeof i === "object" ? String((i as { text?: unknown }).text ?? "") : ""))
            .filter(Boolean)
            .join("\n");
        }
        const cleaned = role === "user" ? cleanUserRequestText(text) : text.trim();
        if (cleaned) {
          turns.push({
            role: role === "user" ? "user" : "assistant",
            text: cleaned.slice(0, 3000),
            timestamp: typeof obj.timestamp === "string" ? obj.timestamp : null,
          });
        }
      } else {
        const kind = typeof obj.type === "string" ? obj.type : "";
        if (kind !== "USER_INPUT" && kind !== "PLANNER_RESPONSE") continue;
        const content = typeof obj.content === "string" ? obj.content : "";
        const cleaned = kind === "USER_INPUT" ? cleanUserRequestText(content) : content.trim();
        if (cleaned) {
          turns.push({
            role: kind === "USER_INPUT" ? "user" : "assistant",
            text: cleaned.slice(0, 3000),
            timestamp: typeof obj.created_at === "string" ? obj.created_at : null,
          });
        }
      }
    }
    return turns.length <= maxTurns ? turns : turns.slice(-maxTurns);
  } catch {
    return [];
  }
}

async function restoreLocalAntigravityDbIfMissing(baseDir: string, cid: string): Promise<boolean> {
  if (!cid || !UUID_RE.test(cid)) return false;
  const liveDb = path.join(baseDir, "conversations", `${cid}.db`);
  if (fsSync.existsSync(liveDb)) return false;
  const candidates = [
    path.join(baseDir, "conversation_vault", "pinned_conversations", "conversations", `${cid}.db`),
    path.join(baseDir, "conversation_vault", "conversations", `${cid}.db`),
  ];
  for (const src of candidates) {
    if (!fsSync.existsSync(src)) continue;
    try {
      await fs.mkdir(path.dirname(liveDb), { recursive: true });
      await fs.copyFile(src, liveDb);
      const now = new Date();
      await fs.utimes(liveDb, now, now).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function handleOpenPastThread(
  input: RpcInput<typeof openPastThreadRpc>,
  opts?: ThreadSearchEnvOptions,
): Promise<RpcOutput<typeof openPastThreadRpc>> {
  const startedAt = Date.now();
  const env = resolveEnv(opts);
  const state = getOrCreateEngineState(env);
  const action = input.action ?? "status";

  if (action === "status") {
    await performQuickSync(env, state, opts, false);
    const { prefs, configSource } = await loadThreadSearchPrefs(opts);
    return {
      ok: true,
      action,
      message: "Thread search index ready",
      elapsedMs: Date.now() - startedAt,
      stats: buildIndexStats(env, state),
      prefs,
      configSource,
    };
  }

  if (action === "config") {
    const { prefs, configSource } = await saveThreadSearchPrefs(input.prefs ?? {}, opts);
    await performQuickSync(env, state, opts, false);
    return {
      ok: true,
      action,
      message: "Updated thread search preferences",
      elapsedMs: Date.now() - startedAt,
      stats: buildIndexStats(env, state),
      prefs,
      configSource,
    };
  }

  if (action === "reset") {
    const { prefs, configSource } = await resetThreadSearchPrefs(opts);
    await performQuickSync(env, state, opts, false);
    return {
      ok: true,
      action,
      message: "Restored default thread search preferences",
      elapsedMs: Date.now() - startedAt,
      stats: buildIndexStats(env, state),
      prefs,
      configSource,
    };
  }

  if (action === "rebuild_index") {
    ensureIndexDb(env, state, true);
    await performQuickSync(env, state, opts, true);
    const { prefs, configSource } = await loadThreadSearchPrefs(opts);
    return {
      ok: true,
      action,
      message: "Rebuilt local thread search index",
      elapsedMs: Date.now() - startedAt,
      stats: buildIndexStats(env, state),
      prefs,
      configSource,
    };
  }

  if (action === "open") {
    const workspaceId = (input.workspaceId ?? "").trim() || null;
    const agentId = (input.agentId ?? "").trim() || null;
    const conversationId = (input.conversationId ?? "").trim() || null;
    let unarchived = false;
    let restoredLocalDb = false;

    if (conversationId) {
      restoredLocalDb = await restoreLocalAntigravityDbIfMissing(env.agCliDir, conversationId);
    }

    if (workspaceId) {
      // Check if archived on disk before invoking restoreWorkspace
      const workspaces = await readJsonFileCached<RawPaseoWorkspace[]>(
        path.join(env.paseoDir, "projects", "workspaces.json"),
        { statTtlMs: 500, maxBytes: 32 * 1024 * 1024 },
      );
      const matchWs = Array.isArray(workspaces)
        ? workspaces.find((w) => (w.workspaceId ?? w.id) === workspaceId)
        : undefined;
      if (matchWs?.archivedAt && !matchWs.pinnedAt) {
        try {
          await withDaemonBridge(
            env,
            async (bridge) => {
              if (bridge.inspectWorkspaceRecovery) {
                const rec = await bridge.inspectWorkspaceRecovery(workspaceId);
                if (rec.action === "unarchive" || rec.kind === "recoverable") {
                  await bridge.restoreWorkspace?.(workspaceId);
                  unarchived = true;
                }
              } else if (bridge.restoreWorkspace) {
                await bridge.restoreWorkspace(workspaceId);
                unarchived = true;
              }
            },
            opts?.daemonBridge,
          );
          if (unarchived) {
            state.lastQuickSyncMs = 0;
          }
        } catch (err) {
          return {
            ok: false,
            action,
            message: `Failed to unarchive workspace: ${err instanceof Error ? err.message : String(err)}`,
            elapsedMs: Date.now() - startedAt,
            unarchived: false,
            restoredLocalDb,
            workspaceId,
            agentId,
            conversationId,
          };
        }
      }
    }

    return {
      ok: true,
      action,
      message: unarchived
        ? `Restored archived workspace ${workspaceId}`
        : `Ready to open workspace ${workspaceId ?? conversationId ?? ""}`,
      elapsedMs: Date.now() - startedAt,
      unarchived,
      restoredLocalDb,
      workspaceId,
      agentId,
      conversationId,
    };
  }

  if (action === "preview_transcript") {
    const cid = (input.conversationId ?? "").trim() || null;
    const sourceHome = input.sourceHome ?? "cli";
    const maxTurns = input.maxTurns ?? 30;
    let transcriptPath = (input.transcriptPath ?? "").trim() || null;

    if (!transcriptPath && cid) {
      if (sourceHome === "ide") {
        transcriptPath = resolveTranscriptPathSync(env.agIdeDir, cid);
      } else if (sourceHome === "cli" || sourceHome === "paseo") {
        transcriptPath = resolveTranscriptPathSync(env.agCliDir, cid);
      }
    }

    await performQuickSync(env, state, opts, false);
    const db = state.db;
    let docRow: IndexedDocRow | undefined;
    if (db) {
      if (input.workspaceId) {
        docRow = db
          .prepare("SELECT * FROM thread_docs WHERE workspace_id = ? LIMIT 1")
          .get(input.workspaceId) as IndexedDocRow | undefined;
      }
      if (!docRow && cid) {
        docRow = db
          .prepare("SELECT * FROM thread_docs WHERE conversation_id = ? LIMIT 1")
          .get(cid) as IndexedDocRow | undefined;
      }
    }

    let turns: ThreadSearchTurn[] = [];
    if (transcriptPath && fsSync.existsSync(transcriptPath)) {
      turns = await readPreviewTurnsFromDisk(transcriptPath, sourceHome, maxTurns);
    }
    if (turns.length === 0 && docRow?.body) {
      turns = [
        {
          role: "system",
          text: docRow.body.slice(0, 3000),
          timestamp: docRow.updated_at || null,
        },
      ];
    }

    return {
      ok: true,
      action,
      message:
        turns.length > 0
          ? `Loaded ${turns.length} turn(s)`
          : "Only metadata survives for this archived conversation",
      elapsedMs: Date.now() - startedAt,
      workspaceId: docRow?.workspace_id || input.workspaceId || null,
      agentId: docRow?.agent_id || input.agentId || null,
      conversationId: cid || docRow?.conversation_id || null,
      transcriptPath: transcriptPath || docRow?.transcript_path || null,
      title: docRow?.title || docRow?.harness_title || cid || null,
      storageState: docRow?.storage_state ?? (transcriptPath ? "local_transcript" : "summary_only"),
      remoteArchive: docRow?.remote_archive || null,
      restoreCommand: docRow ? buildRestoreCommand(docRow) : null,
      turns,
    };
  }

  if (action === "restore_cloud") {
    const cid = (input.conversationId ?? "").trim();
    if (!cid || !UUID_RE.test(cid)) {
      return {
        ok: false,
        action,
        message: "Valid conversation UUID required for cloud restore",
        elapsedMs: Date.now() - startedAt,
      };
    }
    const rootArg = input.sourceHome === "ide" ? "ide" : "cli";
    const hubBin = path.join(env.homeDir, ".local", "bin", "webhook-hub");
    if (!fsSync.existsSync(hubBin)) {
      return {
        ok: false,
        action,
        message: "webhook-hub CLI not found on PATH",
        elapsedMs: Date.now() - startedAt,
        conversationId: cid,
      };
    }
    try {
      const { stdout } = await execFileAsync(
        hubBin,
        ["antigravity", "restore", cid, "--root", rootArg, "--json"],
        { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
      );
      const parsed = JSON.parse(stdout) as { success?: boolean; error?: string; target_path?: string };
      if (!parsed.success) {
        return {
          ok: false,
          action,
          message: parsed.error || "Cloud restore failed",
          elapsedMs: Date.now() - startedAt,
          restoredFromCloud: false,
          conversationId: cid,
        };
      }
      state.lastQuickSyncMs = 0;
      return {
        ok: true,
        action,
        message: `Restored ${cid.slice(0, 8)} from cloud archive`,
        elapsedMs: Date.now() - startedAt,
        restoredFromCloud: true,
        conversationId: cid,
      };
    } catch (err) {
      return {
        ok: false,
        action,
        message: `Cloud restore failed: ${err instanceof Error ? err.message : String(err)}`,
        elapsedMs: Date.now() - startedAt,
        restoredFromCloud: false,
        conversationId: cid,
      };
    }
  }

  return {
    ok: false,
    action,
    message: `Unsupported action: ${action}`,
    elapsedMs: Date.now() - startedAt,
  };
}

export function warmupThreadSearchIndex(opts?: ThreadSearchEnvOptions): void {
  if (process.env.NODE_TEST_CONTEXT) return;
  const env = resolveEnv(opts);
  const state = getOrCreateEngineState(env);
  void performQuickSync(env, state, opts, false).catch(() => {});
}

export { ALL_THREAD_SEARCH_SCOPES };
