import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import {
  BRIDGE_INACTIVE_GUIDANCE,
  DEFAULT_MOVE_THREAD_CONFIG,
  MoveThreadBridgeStatusSchema,
  MoveThreadDaemonDryRunPayloadSchema,
  MoveThreadIssueSchema,
  MoveThreadRollbackSnapshotSchema,
  type MoveThreadBridgeStatus,
  type MoveThreadConfig,
  type MoveThreadDryRunResult,
  type MoveThreadIssue,
  type MoveThreadLedgerEntry,
  type MoveThreadMode,
  type MoveThreadMoveResult,
  type MoveThreadRollbackSnapshot,
  type MoveThreadRpcOutput,
  type MoveThreadUndoResult,
  type manageMoveThreadRpc,
  normalizeMoveThreadConfig,
  normalizeMoveThreadWorkspaceId,
  scrubCredentialFromMessage,
} from "../shared/move-thread-contracts";

const LEDGER_FILE_NAME = "move-thread-ledger.jsonl";
const CONFIG_FILE_NAME = "move-thread-config.json";
const MAX_LEDGER_BYTES = 2 * 1024 * 1024;
const MAX_RECENT_ENTRIES = 25;
const BRIDGE_TIMEOUT_MS = 10_000;

interface StoredLedgerRecord extends MoveThreadLedgerEntry {
  rollbackSnapshot?: MoveThreadRollbackSnapshot | null;
}

export interface MoveThreadHandlerOptions {
  paseoHome?: string;
  dataDir?: string;
  daemonBaseUrl?: string;
  ownerSocketPath?: string | null;
  credentialToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const OWNER_SOCKET_MAX_BYTES = 103;

export function resolveOwnerSocketPath(paseoHome: string): string | null {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    return null;
  }
  const absHome = path.resolve(paseoHome);
  const homeVariants: string[] = [absHome];
  try {
    const realHome = fsSync.realpathSync(paseoHome);
    if (realHome !== absHome) {
      homeVariants.push(realHome);
    }
  } catch {
    // Keep resolved path when dir does not exist yet
  }
  const uid = process.getuid();
  const dirs: string[] = [];
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdg && path.isAbsolute(xdg)) {
    dirs.push(path.join(xdg, "paseo"));
  }
  dirs.push(path.join(os.tmpdir(), `paseo-${uid}`));
  const shortDir = path.join("/tmp", `paseo-${uid}`);
  if (!dirs.includes(shortDir)) {
    dirs.push(shortDir);
  }
  for (const hv of homeVariants) {
    const homeHash = crypto.createHash("sha256").update(hv).digest("hex").slice(0, 16);
    const fileName = `owner-${homeHash}.sock`;
    for (const dir of dirs) {
      const cand = path.join(dir, fileName);
      if (Buffer.byteLength(cand) > OWNER_SOCKET_MAX_BYTES) continue;
      try {
        const st = fsSync.statSync(cand);
        if (st.isSocket() && st.uid === uid) {
          return cand;
        }
      } catch {
        // Try next candidate
      }
    }
  }
  return null;
}

function resolveEffectiveOwnerSocket(
  paseoHome: string,
  opts?: MoveThreadHandlerOptions,
): string | null {
  if (opts?.ownerSocketPath !== undefined) {
    return opts.ownerSocketPath ? opts.ownerSocketPath.trim() || null : null;
  }
  // Keep explicit mock fetch / URL override tests on HTTP unless a socket is passed.
  if (opts?.fetchImpl || opts?.daemonBaseUrl?.trim()) {
    return null;
  }
  return resolveOwnerSocketPath(paseoHome);
}

function callUnixSocketHttp(
  socketPath: string,
  endpointPath: string,
  method: "GET" | "POST",
  body: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = method === "POST" ? JSON.stringify(body ?? {}) : undefined;
    const headers: Record<string, string> = {
      Accept: "application/json",
      Host: "localhost",
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        socketPath,
        path: endpointPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Owner socket request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function resolvePaseoHome(opts?: MoveThreadHandlerOptions): string {
  const fromOpts = opts?.paseoHome?.trim();
  if (fromOpts) return fromOpts;
  const fromEnv = process.env.PASEO_HOME?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".paseo");
}

function resolveDataDir(paseoHome: string, opts?: MoveThreadHandlerOptions): string {
  const fromOpts = opts?.dataDir?.trim();
  if (fromOpts) return fromOpts;
  const fromEnv = process.env.PASEO_DATA_DIR?.trim();
  if (fromEnv) return fromEnv;
  return path.join(paseoHome, "file-inspector-finder");
}

function normalizeLoopbackUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "http://127.0.0.1:6767";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed.replace(/^ws/i, "http").replace(/\/ws$/i, "");
  }
  const hostPort = trimmed.startsWith(":")
    ? `127.0.0.1${trimmed}`
    : trimmed.replace(/^0\.0\.0\.0:/, "127.0.0.1:");
  return `http://${hostPort}`;
}

async function resolveDaemonBaseUrl(
  paseoHome: string,
  opts?: MoveThreadHandlerOptions,
): Promise<string> {
  if (opts?.daemonBaseUrl?.trim()) {
    return normalizeLoopbackUrl(opts.daemonBaseUrl);
  }
  const envUrl = process.env.PASEO_DAEMON_URL?.trim();
  if (envUrl) {
    return normalizeLoopbackUrl(envUrl);
  }
  // Check $PASEO_HOME/paseo.pid (Paseo 0.21+ live daemon listen address) then daemon.json
  for (const fname of ["paseo.pid", "daemon.json"] as const) {
    try {
      const raw = await fs.readFile(path.join(paseoHome, fname), "utf8");
      const parsed = JSON.parse(raw) as {
        url?: string;
        baseUrl?: string;
        listen?: string;
        host?: string;
        port?: number | string;
      };
      if (typeof parsed.url === "string" && parsed.url.trim()) {
        return normalizeLoopbackUrl(parsed.url);
      }
      if (typeof parsed.baseUrl === "string" && parsed.baseUrl.trim()) {
        return normalizeLoopbackUrl(parsed.baseUrl);
      }
      if (typeof parsed.listen === "string" && parsed.listen.trim()) {
        return normalizeLoopbackUrl(parsed.listen);
      }
      if (parsed.port !== undefined && Number(parsed.port) > 0) {
        const host =
          typeof parsed.host === "string" && parsed.host.trim() && parsed.host !== "0.0.0.0"
            ? parsed.host.trim()
            : "127.0.0.1";
        return `http://${host}:${Number(parsed.port)}`;
      }
    } catch {
      // Fall through to next file
    }
  }
  // Check $PASEO_HOME/config.json -> daemon.listen
  try {
    const raw = await fs.readFile(path.join(paseoHome, "config.json"), "utf8");
    const parsed = JSON.parse(raw) as { daemon?: { listen?: string } };
    if (typeof parsed.daemon?.listen === "string" && parsed.daemon.listen.trim()) {
      return normalizeLoopbackUrl(parsed.daemon.listen);
    }
  } catch {
    // Fallback to default loopback
  }
  return "http://127.0.0.1:6767";
}

async function readLocalCredential(
  paseoHome: string,
  opts?: MoveThreadHandlerOptions,
): Promise<string> {
  if (opts?.credentialToken !== undefined) {
    return opts.credentialToken.trim();
  }
  try {
    const raw = await fs.readFile(path.join(paseoHome, "local-credential"), "utf8");
    return raw.trim();
  } catch {
    return "";
  }
}

async function loadMoveThreadConfig(dataDir: string): Promise<MoveThreadConfig> {
  try {
    const raw = await fs.readFile(path.join(dataDir, CONFIG_FILE_NAME), "utf8");
    return normalizeMoveThreadConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_MOVE_THREAD_CONFIG };
  }
}

async function saveMoveThreadConfig(
  dataDir: string,
  config: MoveThreadConfig,
): Promise<MoveThreadConfig> {
  const normalized = normalizeMoveThreadConfig(config);
  await fs.mkdir(dataDir, { recursive: true });
  const targetPath = path.join(dataDir, CONFIG_FILE_NAME);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, targetPath);
  return normalized;
}

async function readLedgerRecords(ledgerPath: string): Promise<StoredLedgerRecord[]> {
  try {
    const raw = await fs.readFile(ledgerPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const records: StoredLedgerRecord[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as StoredLedgerRecord;
        if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
          records.push(parsed);
        }
      } catch {
        // Ignore corrupt ledger line
      }
    }
    return records;
  } catch {
    return [];
  }
}

async function appendLedgerRecord(
  ledgerPath: string,
  record: StoredLedgerRecord,
): Promise<void> {
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
  // Trim oversized ledger safely by keeping the most recent half
  try {
    const st = await fs.stat(ledgerPath);
    if (st.size > MAX_LEDGER_BYTES) {
      const existing = await readLedgerRecords(ledgerPath);
      const kept = existing.slice(-200);
      const content = kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : "");
      const tmpPath = `${ledgerPath}.trim-${process.pid}-${Date.now()}`;
      await fs.writeFile(tmpPath, content, "utf8");
      await fs.rename(tmpPath, ledgerPath);
    }
  } catch {
    // Ledger does not exist yet
  }
  await fs.appendFile(ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
}

function summarizeLedger(records: StoredLedgerRecord[]): {
  totalMoves: number;
  recentEntries: MoveThreadLedgerEntry[];
  latestUndoable: StoredLedgerRecord | null;
  byId: Map<string, StoredLedgerRecord>;
  undoneIds: Set<string>;
} {
  const undoneIds = new Set<string>();
  const byId = new Map<string, StoredLedgerRecord>();
  let totalMoves = 0;

  for (const rec of records) {
    byId.set(rec.id, rec);
    if (rec.kind === "move") {
      totalMoves += 1;
    } else if (rec.kind === "undo" && rec.undoneEntryId) {
      undoneIds.add(rec.undoneEntryId);
    }
  }

  let latestUndoable: StoredLedgerRecord | null = null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec && rec.kind === "move" && rec.rollbackSnapshot && !undoneIds.has(rec.id)) {
      latestUndoable = rec;
      break;
    }
  }

  // Strip rollbackSnapshot payloads from RPC summaries to keep responses compact & clean
  const recentEntries: MoveThreadLedgerEntry[] = records
    .slice(-MAX_RECENT_ENTRIES)
    .reverse()
    .map((rec) => {
      const isUndone = rec.kind === "move" && undoneIds.has(rec.id);
      const canUndo =
        rec.kind === "move" && !isUndone && Boolean(rec.rollbackSnapshot);
      return {
        id: rec.id,
        timestampIso: rec.timestampIso,
        kind: rec.kind,
        workspaceId: rec.workspaceId,
        workspaceTitle: rec.workspaceTitle ?? "",
        mode: rec.mode,
        fromProjectId: rec.fromProjectId ?? null,
        fromProjectName: rec.fromProjectName ?? "",
        toProjectId: rec.toProjectId ?? null,
        toProjectName: rec.toProjectName ?? "",
        fromCwd: rec.fromCwd ?? null,
        toCwd: rec.toCwd ?? null,
        movedChildWorkspaceIds: Array.isArray(rec.movedChildWorkspaceIds)
          ? rec.movedChildWorkspaceIds
          : [],
        updatedAgentIds: Array.isArray(rec.updatedAgentIds) ? rec.updatedAgentIds : [],
        warnings: Array.isArray(rec.warnings) ? rec.warnings : [],
        source: rec.source ?? "ui",
        undoneEntryId: rec.undoneEntryId ?? null,
        undone: isUndone,
        canUndo,
      };
    });

  return { totalMoves, recentEntries, latestUndoable, byId, undoneIds };
}

interface BridgeHttpResponse {
  ok: boolean;
  httpStatus: number;
  inactive: boolean;
  json: Record<string, unknown> | null;
  error: string | null;
}

async function callDaemonBridge(
  baseUrl: string,
  endpointPath: string,
  method: "GET" | "POST",
  token: string,
  body?: Record<string, unknown>,
  opts?: MoveThreadHandlerOptions,
  ownerSocketPath?: string | null,
): Promise<BridgeHttpResponse> {
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts?.timeoutMs ?? BRIDGE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as { unref?: () => void }).unref?.();

  try {
    let status = 0;
    let text = "";
    if (ownerSocketPath) {
      const sockRes = await callUnixSocketHttp(
        ownerSocketPath,
        endpointPath,
        method,
        body,
        timeoutMs,
      );
      status = sockRes.status;
      text = sockRes.text;
    } else {
      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      if (method === "POST") {
        headers["Content-Type"] = "application/json";
      }
      const res = await fetchFn(`${baseUrl}${endpointPath}`, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
        signal: controller.signal,
      });
      status = res.status;
      text = await res.text();
    }
    let json: Record<string, unknown> | null = null;
    try {
      if (text.trim()) {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      }
    } catch {
      json = null;
    }

    // 404/501 means bridge is inactive UNLESS the endpoint returned a structured
    // domain error payload (`{ ok: false, code: "workspace_not_found" | ... }`).
    const isStructuredBridgeError = Boolean(
      method === "POST" && json && json.ok === false && typeof json.code === "string",
    );
    if ((status === 404 || status === 501) && !isStructuredBridgeError) {
      return {
        ok: false,
        httpStatus: status,
        inactive: true,
        json,
        error: BRIDGE_INACTIVE_GUIDANCE,
      };
    }

    const ok = status >= 200 && status < 300;
    return {
      ok,
      httpStatus: status,
      inactive: false,
      json,
      error: ok
        ? null
        : scrubCredentialFromMessage(
            typeof json?.error === "string" ? json.error : `Daemon bridge returned HTTP ${status}`,
            token,
          ),
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      httpStatus: 0,
      inactive: true,
      json: null,
      error: scrubCredentialFromMessage(
        `${BRIDGE_INACTIVE_GUIDANCE} (${rawMsg})`,
        token,
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function probeBridgeStatus(
  baseUrl: string,
  token: string,
  opts?: MoveThreadHandlerOptions,
  ownerSocketPath?: string | null,
): Promise<{ active: boolean; status: MoveThreadBridgeStatus | null; error: string | null }> {
  const res = await callDaemonBridge(
    baseUrl,
    "/api/vec/workspace-move/status",
    "GET",
    token,
    undefined,
    opts,
    ownerSocketPath,
  );
  if (res.inactive || !res.json) {
    return { active: false, status: null, error: res.error ?? BRIDGE_INACTIVE_GUIDANCE };
  }
  const parsed = MoveThreadBridgeStatusSchema.safeParse(res.json);
  if (!parsed.success) {
    return {
      active: false,
      status: null,
      error: res.error ?? "Unexpected daemon bridge status payload",
    };
  }
  const active = Boolean(res.ok && parsed.data.ok && parsed.data.active);
  return { active, status: parsed.data, error: active ? null : res.error };
}

function parseIssues(raw: unknown): MoveThreadIssue[] {
  if (!Array.isArray(raw)) return [];
  const out: MoveThreadIssue[] = [];
  for (const item of raw) {
    const parsed = MoveThreadIssueSchema.safeParse(item);
    if (parsed.success) {
      out.push(parsed.data);
    }
  }
  return out;
}

function makeBaseOutput(params: {
  ok: boolean;
  action: MoveThreadRpcOutput["action"];
  bridgeActive: boolean;
  bridgeStatus: MoveThreadBridgeStatus | null;
  daemonBaseUrl: string;
  ledgerPath: string;
  config: MoveThreadConfig;
  ledgerSummary: ReturnType<typeof summarizeLedger>;
  dryRun?: MoveThreadDryRunResult | null;
  moveResult?: MoveThreadMoveResult | null;
  undoResult?: MoveThreadUndoResult | null;
  blockers?: MoveThreadIssue[];
  warnings?: MoveThreadIssue[];
  code?: string | null;
  message: string;
  error?: string | null;
}): MoveThreadRpcOutput {
  return {
    ok: params.ok,
    action: params.action,
    bridgeActive: params.bridgeActive,
    bridgeStatus: params.bridgeStatus,
    daemonBaseUrl: params.daemonBaseUrl,
    ledgerPath: params.ledgerPath,
    totalMoves: params.ledgerSummary.totalMoves,
    config: params.config,
    recentEntries: params.ledgerSummary.recentEntries,
    latestUndoableEntryId: params.ledgerSummary.latestUndoable?.id ?? null,
    dryRun: params.dryRun ?? null,
    moveResult: params.moveResult ?? null,
    undoResult: params.undoResult ?? null,
    blockers: params.blockers ?? [],
    warnings: params.warnings ?? [],
    code: params.code ?? null,
    message: params.message,
    error: params.error ?? null,
  };
}

export async function handleManageMoveThread(
  input: RpcInput<typeof manageMoveThreadRpc>,
  _context?: unknown,
  opts?: MoveThreadHandlerOptions,
): Promise<MoveThreadRpcOutput> {
  const action = input.action ?? "status";
  const paseoHome = resolvePaseoHome(opts);
  const dataDir = resolveDataDir(paseoHome, opts);
  const ledgerPath = path.join(dataDir, LEDGER_FILE_NAME);
  const ownerSocketPath = resolveEffectiveOwnerSocket(paseoHome, opts);
  const [daemonBaseUrl, token, loadedConfig, rawRecords] = await Promise.all([
    resolveDaemonBaseUrl(paseoHome, opts),
    ownerSocketPath ? Promise.resolve("") : readLocalCredential(paseoHome, opts),
    loadMoveThreadConfig(dataDir),
    readLedgerRecords(ledgerPath),
  ]);

  let config = loadedConfig;
  let ledgerSummary = summarizeLedger(rawRecords);

  if (action === "config") {
    config = await saveMoveThreadConfig(dataDir, {
      ...config,
      enabled: input.enabled ?? config.enabled,
      shortcutPreset: input.shortcutPreset ?? config.shortcutPreset,
      customShortcut: input.customShortcut ?? config.customShortcut,
      defaultMode: input.defaultMode ?? config.defaultMode,
      includeChildWorkspacesByDefault:
        input.includeChildWorkspacesByDefault ?? config.includeChildWorkspacesByDefault,
    });
    const probe = await probeBridgeStatus(daemonBaseUrl, token, opts, ownerSocketPath);
    return makeBaseOutput({
      ok: true,
      action,
      bridgeActive: probe.active,
      bridgeStatus: probe.status,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      message: "Updated Move Thread preferences.",
    });
  }

  if (action === "reset") {
    config = await saveMoveThreadConfig(dataDir, { ...DEFAULT_MOVE_THREAD_CONFIG });
    const probe = await probeBridgeStatus(daemonBaseUrl, token, opts, ownerSocketPath);
    return makeBaseOutput({
      ok: true,
      action,
      bridgeActive: probe.active,
      bridgeStatus: probe.status,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      message: "Restored Move Thread defaults.",
    });
  }

  const probe = await probeBridgeStatus(daemonBaseUrl, token, opts, ownerSocketPath);

  if (action === "status") {
    return makeBaseOutput({
      ok: true,
      action,
      bridgeActive: probe.active,
      bridgeStatus: probe.status,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      code: probe.active ? null : "BRIDGE_INACTIVE",
      message: probe.active
        ? `Workspace-move bridge active (v${probe.status?.version ?? "1.0.0"}).`
        : BRIDGE_INACTIVE_GUIDANCE,
      error: probe.active ? null : probe.error,
    });
  }

  // All mutating/probing operations require an active daemon bridge — never touch workspaces.json directly
  if (!probe.active) {
    return makeBaseOutput({
      ok: false,
      action,
      bridgeActive: false,
      bridgeStatus: probe.status,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      code: "BRIDGE_INACTIVE",
      message: BRIDGE_INACTIVE_GUIDANCE,
      error: probe.error ?? BRIDGE_INACTIVE_GUIDANCE,
    });
  }

  if (action === "dry_run") {
    const workspaceId = normalizeMoveThreadWorkspaceId(input.workspaceId);
    const targetProjectId = (input.targetProjectId ?? "").trim();
    if (!workspaceId || !targetProjectId) {
      return makeBaseOutput({
        ok: false,
        action,
        bridgeActive: true,
        bridgeStatus: probe.status,
        daemonBaseUrl,
        ledgerPath,
        config,
        ledgerSummary,
        code: "INVALID_INPUT",
        message: "Both workspaceId and targetProjectId are required for dry_run.",
        error: "Both workspaceId and targetProjectId are required for dry_run.",
      });
    }
    const mode: MoveThreadMode = input.mode ?? config.defaultMode;
    const includeChildWorkspaces =
      input.includeChildWorkspaces ?? config.includeChildWorkspacesByDefault;

    const res = await callDaemonBridge(
      daemonBaseUrl,
      "/api/vec/workspace-move",
      "POST",
      token,
      {
        action: "dry_run",
        workspaceId,
        targetProjectId,
        mode,
        includeChildWorkspaces,
      },
      opts,
      ownerSocketPath,
    );

    if (res.inactive) {
      return makeBaseOutput({
        ok: false,
        action,
        bridgeActive: false,
        bridgeStatus: null,
        daemonBaseUrl,
        ledgerPath,
        config,
        ledgerSummary,
        code: "BRIDGE_INACTIVE",
        message: BRIDGE_INACTIVE_GUIDANCE,
        error: res.error ?? BRIDGE_INACTIVE_GUIDANCE,
      });
    }

    const parsedDryRun = res.json
      ? MoveThreadDaemonDryRunPayloadSchema.safeParse(res.json)
      : null;
    if (!res.ok || !parsedDryRun?.success) {
      const blockers = parseIssues(res.json?.blockers);
      const errMsg = scrubCredentialFromMessage(
        (typeof res.json?.error === "string" && res.json.error) ||
          res.error ||
          "Dry-run failed.",
        token,
      );
      return makeBaseOutput({
        ok: false,
        action,
        bridgeActive: true,
        bridgeStatus: probe.status,
        daemonBaseUrl,
        ledgerPath,
        config,
        ledgerSummary,
        blockers,
        code: typeof res.json?.code === "string" ? res.json.code : "DRY_RUN_FAILED",
        message: errMsg,
        error: errMsg,
      });
    }

    const dryRun = parsedDryRun.data;
    return makeBaseOutput({
      ok: true,
      action,
      bridgeActive: true,
      bridgeStatus: probe.status,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      dryRun,
      blockers: dryRun.blockers,
      warnings: dryRun.warnings,
      code: dryRun.canMove ? null : "MOVE_BLOCKED",
      message: dryRun.canMove
        ? `Ready to move (${dryRun.requestedMode}).`
        : dryRun.blockers[0]?.message ?? "Move is blocked for the selected mode.",
    });
  }

  if (action === "move") {
    const workspaceId = normalizeMoveThreadWorkspaceId(input.workspaceId);
    const targetProjectId = (input.targetProjectId ?? "").trim();
    if (!workspaceId || !targetProjectId) {
      return makeBaseOutput({
        ok: false,
        action,
        bridgeActive: true,
        bridgeStatus: probe.status,
        daemonBaseUrl,
        ledgerPath,
        config,
        ledgerSummary,
        code: "INVALID_INPUT",
        message: "Both workspaceId and targetProjectId are required for move.",
        error: "Both workspaceId and targetProjectId are required for move.",
      });
    }
    const mode: MoveThreadMode = input.mode ?? config.defaultMode;
    const includeChildWorkspaces =
      input.includeChildWorkspaces ?? config.includeChildWorkspacesByDefault;

    const res = await callDaemonBridge(
      daemonBaseUrl,
      "/api/vec/workspace-move",
      "POST",
      token,
      {
        action: "move",
        workspaceId,
        targetProjectId,
        mode,
        includeChildWorkspaces,
      },
      opts,
      ownerSocketPath,
    );

    if (res.inactive) {
      return makeBaseOutput({
        ok: false,
        action,
        bridgeActive: false,
        bridgeStatus: null,
        daemonBaseUrl,
        ledgerPath,
        config,
        ledgerSummary,
        code: "BRIDGE_INACTIVE",
        message: BRIDGE_INACTIVE_GUIDANCE,
        error: res.error ?? BRIDGE_INACTIVE_GUIDANCE,
      });
    }

    if (!res.ok || !res.json || res.json.ok !== true) {
      const blockers = parseIssues(res.json?.blockers);
      const errMsg = scrubCredentialFromMessage(
        (typeof res.json?.error === "string" && res.json.error) ||
          blockers[0]?.message ||
          res.error ||
          "Workspace move rejected by daemon bridge.",
        token,
      );
      return makeBaseOutput({
        ok: false,
        action,
        bridgeActive: true,
        bridgeStatus: probe.status,
        daemonBaseUrl,
        ledgerPath,
        config,
        ledgerSummary,
        blockers,
        code: typeof res.json?.code === "string" ? res.json.code : "MOVE_FAILED",
        message: errMsg,
        error: errMsg,
      });
    }

    const payload = res.json;
    const warnings = parseIssues(payload.warnings);
    const parsedSnap = MoveThreadRollbackSnapshotSchema.safeParse(payload.rollbackSnapshot);
    const rollbackSnapshot = parsedSnap.success ? parsedSnap.data : null;
    const entryId = `mv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const beforeWs = (rollbackSnapshot?.beforeWorkspace ?? {}) as Record<string, unknown>;
    const workspaceTitle =
      (typeof payload.workspaceTitle === "string" && payload.workspaceTitle) ||
      (typeof beforeWs.title === "string" && beforeWs.title) ||
      (typeof beforeWs.displayName === "string" && beforeWs.displayName) ||
      workspaceId;
    const fromProjectId =
      typeof payload.fromProjectId === "string" ? payload.fromProjectId : null;
    const toProjectId =
      typeof payload.toProjectId === "string" ? payload.toProjectId : targetProjectId;
    const fromProjectName =
      typeof payload.fromProjectName === "string"
        ? payload.fromProjectName
        : fromProjectId ?? "";
    const toProjectName =
      typeof payload.toProjectName === "string" ? payload.toProjectName : toProjectId;
    const fromCwd = typeof payload.fromCwd === "string" ? payload.fromCwd : null;
    const toCwd = typeof payload.toCwd === "string" ? payload.toCwd : null;
    const movedChildWorkspaceIds = Array.isArray(payload.movedChildWorkspaceIds)
      ? payload.movedChildWorkspaceIds.filter((x): x is string => typeof x === "string")
      : [];
    const updatedAgentIds = Array.isArray(payload.updatedAgentIds)
      ? payload.updatedAgentIds.filter((x): x is string => typeof x === "string")
      : [];
    const resolvedMode: MoveThreadMode =
      payload.mode === "move_cwd" ? "move_cwd" : "project_only";

    const record: StoredLedgerRecord = {
      id: entryId,
      timestampIso: new Date().toISOString(),
      kind: "move",
      workspaceId: typeof payload.workspaceId === "string" ? payload.workspaceId : workspaceId,
      workspaceTitle,
      mode: resolvedMode,
      fromProjectId,
      fromProjectName,
      toProjectId,
      toProjectName,
      fromCwd,
      toCwd,
      movedChildWorkspaceIds,
      updatedAgentIds,
      warnings,
      source: input.source ?? "ui",
      undoneEntryId: null,
      undone: false,
      canUndo: Boolean(rollbackSnapshot),
      rollbackSnapshot,
    };
    await appendLedgerRecord(ledgerPath, record);
    const updatedRecords = [...rawRecords, record];
    ledgerSummary = summarizeLedger(updatedRecords);

    const moveResult: MoveThreadMoveResult = {
      ok: true,
      action: "move",
      entryId,
      mode: resolvedMode,
      workspaceId: record.workspaceId,
      workspaceTitle,
      fromProjectId,
      fromProjectName,
      toProjectId,
      toProjectName,
      fromCwd,
      toCwd,
      movedChildWorkspaceIds,
      updatedAgentIds,
      warnings,
      canUndo: Boolean(rollbackSnapshot),
    };

    return makeBaseOutput({
      ok: true,
      action,
      bridgeActive: true,
      bridgeStatus: probe.status,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      moveResult,
      warnings,
      message: `Moved "${workspaceTitle}" to ${toProjectName} (${resolvedMode}).`,
    });
  }

  // action === "undo"
  let targetEntry: StoredLedgerRecord | null = null;
  let snapshotToReplay: MoveThreadRollbackSnapshot | null = input.rollbackSnapshot ?? null;

  if (!snapshotToReplay) {
    if (input.entryId?.trim()) {
      const hit = ledgerSummary.byId.get(input.entryId.trim()) ?? null;
      if (!hit || hit.kind !== "move") {
        return makeBaseOutput({
          ok: false,
          action,
          bridgeActive: true,
          bridgeStatus: probe.status,
          daemonBaseUrl,
          ledgerPath,
          config,
          ledgerSummary,
          code: "UNDO_ENTRY_NOT_FOUND",
          message: `Move entry ${input.entryId} was not found in the ledger.`,
          error: `Move entry ${input.entryId} was not found in the ledger.`,
        });
      }
      if (ledgerSummary.undoneIds.has(hit.id)) {
        return makeBaseOutput({
          ok: false,
          action,
          bridgeActive: true,
          bridgeStatus: probe.status,
          daemonBaseUrl,
          ledgerPath,
          config,
          ledgerSummary,
          code: "ALREADY_UNDONE",
          message: `Move entry ${hit.id} has already been undone.`,
          error: `Move entry ${hit.id} has already been undone.`,
        });
      }
      targetEntry = hit;
      snapshotToReplay = hit.rollbackSnapshot ?? null;
    } else {
      targetEntry = ledgerSummary.latestUndoable;
      snapshotToReplay = targetEntry?.rollbackSnapshot ?? null;
    }
  }

  if (!snapshotToReplay) {
    return makeBaseOutput({
      ok: false,
      action,
      bridgeActive: true,
      bridgeStatus: probe.status,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      code: "NOTHING_TO_UNDO",
      message: "No undoable workspace move found in the ledger.",
      error: "No undoable workspace move found in the ledger.",
    });
  }

  const undoRes = await callDaemonBridge(
    daemonBaseUrl,
    "/api/vec/workspace-move",
    "POST",
    token,
    {
      action: "undo",
      rollbackSnapshot: snapshotToReplay,
    },
    opts,
    ownerSocketPath,
  );

  if (undoRes.inactive) {
    return makeBaseOutput({
      ok: false,
      action,
      bridgeActive: false,
      bridgeStatus: null,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      code: "BRIDGE_INACTIVE",
      message: BRIDGE_INACTIVE_GUIDANCE,
      error: undoRes.error ?? BRIDGE_INACTIVE_GUIDANCE,
    });
  }

  if (!undoRes.ok || !undoRes.json || undoRes.json.ok !== true) {
    const blockers = parseIssues(undoRes.json?.blockers);
    const errMsg = scrubCredentialFromMessage(
      (typeof undoRes.json?.error === "string" && undoRes.json.error) ||
        blockers[0]?.message ||
        undoRes.error ||
        "Undo failed.",
      token,
    );
    return makeBaseOutput({
      ok: false,
      action,
      bridgeActive: true,
      bridgeStatus: probe.status,
      daemonBaseUrl,
      ledgerPath,
      config,
      ledgerSummary,
      blockers,
      code: typeof undoRes.json?.code === "string" ? undoRes.json.code : "UNDO_FAILED",
      message: errMsg,
      error: errMsg,
    });
  }

  const up = undoRes.json;
  const restoredWsId =
    (typeof up.workspaceId === "string" && up.workspaceId) ||
    targetEntry?.workspaceId ||
    "";
  const restoredProjectId =
    typeof up.restoredProjectId === "string"
      ? up.restoredProjectId
      : targetEntry?.fromProjectId ?? null;
  const restoredCwd =
    typeof up.restoredCwd === "string" ? up.restoredCwd : targetEntry?.fromCwd ?? null;
  const restoredChildWorkspaceIds = Array.isArray(up.restoredChildWorkspaceIds)
    ? up.restoredChildWorkspaceIds.filter((x): x is string => typeof x === "string")
    : [];
  const restoredAgentIds = Array.isArray(up.restoredAgentIds)
    ? up.restoredAgentIds.filter((x): x is string => typeof x === "string")
    : [];

  const undoEntryId = `un_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const undoRecord: StoredLedgerRecord = {
    id: undoEntryId,
    timestampIso: new Date().toISOString(),
    kind: "undo",
    workspaceId: restoredWsId,
    workspaceTitle: targetEntry?.workspaceTitle ?? restoredWsId,
    mode: snapshotToReplay.mode,
    fromProjectId: targetEntry?.toProjectId ?? null,
    fromProjectName: targetEntry?.toProjectName ?? "",
    toProjectId: restoredProjectId,
    toProjectName: targetEntry?.fromProjectName ?? restoredProjectId ?? "",
    fromCwd: targetEntry?.toCwd ?? null,
    toCwd: restoredCwd,
    movedChildWorkspaceIds: restoredChildWorkspaceIds,
    updatedAgentIds: restoredAgentIds,
    warnings: [],
    source: input.source ?? "ui",
    undoneEntryId: targetEntry?.id ?? null,
    undone: false,
    canUndo: false,
  };
  await appendLedgerRecord(ledgerPath, undoRecord);
  ledgerSummary = summarizeLedger([...rawRecords, undoRecord]);

  const undoResult: MoveThreadUndoResult = {
    ok: true,
    action: "undo",
    entryId: undoEntryId,
    workspaceId: restoredWsId,
    restoredProjectId,
    restoredCwd,
    restoredChildWorkspaceIds,
    restoredAgentIds,
  };

  return makeBaseOutput({
    ok: true,
    action,
    bridgeActive: true,
    bridgeStatus: probe.status,
    daemonBaseUrl,
    ledgerPath,
    config,
    ledgerSummary,
    undoResult,
    message: `Restored "${undoRecord.workspaceTitle}" back to ${undoRecord.toProjectName || restoredProjectId || "original project"}.`,
  });
}
