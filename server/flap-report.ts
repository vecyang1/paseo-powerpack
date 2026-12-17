/**
 * Server side of `finder.report_flaps`: keep the latest flap summary per window
 * and an append-only ledger so agents and Settings can audit UI stability.
 *
 *   ~/.paseo/file-inspector-finder/flaps.json   (latest per window, 24 h, capped at 32 windows)
 *   ~/.paseo/file-inspector-finder/flaps.jsonl  (trimmed atomically at 2 MB)
 *
 * Async I/O only: `test/server-perf-cache.test.ts` budgets blocking *Sync calls across server/.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  FLAP_REPORT_LATEST_FILENAME,
  FLAP_REPORT_LEDGER_FILENAME,
  MAX_FLAP_REPORT_FAILED_INSTALLERS,
  MAX_FLAP_REPORT_KEYS,
  MAX_FLAP_REPORT_WINDOWS,
  sanitizeFlapEvidenceToken,
  sanitizeRegistrationErrorFirstLine,
  type FlapReport,
} from "../shared/flap-report";

const KEEP_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LEDGER_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_LEDGER_KEEP_LINES = 1000;

export function flapReportDir(): string {
  return (
    process.env.PASEO_FINDER_DATA_DIR ||
    path.join(os.homedir(), ".paseo", "file-inspector-finder")
  );
}

export interface RecordFlapReportOptions {
  now?: Date;
  dir?: string;
  maxBytes?: number;
  keepLines?: number;
}

interface StoredFlapWindow extends FlapReport {
  reportedAt: string;
}

async function readLatest(file: string): Promise<StoredFlapWindow[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as {
      windows?: StoredFlapWindow[];
    };
    return Array.isArray(parsed.windows) ? parsed.windows : [];
  } catch {
    return [];
  }
}

async function trimLedger(file: string, maxBytes: number, keepLines: number): Promise<void> {
  try {
    if ((await fs.stat(file)).size <= maxBytes) return;
    const lines = (await fs.readFile(file, "utf8")).trimEnd().split("\n");
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, `${lines.slice(-keepLines).join("\n")}\n`);
    await fs.rename(tmp, file);
  } catch {
    // Missing ledger has nothing to trim.
  }
}

function sanitizeRecordMap(input: Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!input) return out;
  let count = 0;
  for (const [k, v] of Object.entries(input)) {
    if (count >= MAX_FLAP_REPORT_KEYS) break;
    const safeKey = sanitizeFlapEvidenceToken(k);
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      out[safeKey] = Math.trunc(v);
      count += 1;
    }
  }
  return out;
}

function sanitizeIsoDatetime(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 40) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** Reports from one daemon process are applied sequentially so concurrent windows never interleave. */
let queue: Promise<unknown> = Promise.resolve();

export function recordFlapReport(
  report: FlapReport,
  options: RecordFlapReportOptions = {},
): Promise<{ ok: boolean }> {
  const now = options.now ?? new Date();
  const dir = options.dir ?? flapReportDir();
  const maxBytes = options.maxBytes ?? DEFAULT_LEDGER_MAX_BYTES;
  const keepLines = options.keepLines ?? DEFAULT_LEDGER_KEEP_LINES;

  const run = queue.then(async () => {
    await fs.mkdir(dir, { recursive: true });
    const latestFile = path.join(dir, FLAP_REPORT_LATEST_FILENAME);
    const ledgerFile = path.join(dir, FLAP_REPORT_LEDGER_FILENAME);

    const sanitized: FlapReport = {
      instanceId: sanitizeFlapEvidenceToken(report.instanceId).slice(0, 64),
      role: report.role,
      protocol: report.protocol,
      version: sanitizeFlapEvidenceToken(report.version).slice(0, 32),
      buildId: report.buildId ? sanitizeFlapEvidenceToken(report.buildId).slice(0, 32) : undefined,
      clientKind: report.clientKind ?? "unknown",
      sidebarConflictMode: report.sidebarConflictMode ?? null,
      registeredCount: report.registeredCount,
      legacyPeerDetected: Boolean(report.legacyPeerDetected),
      evidence: report.evidence.slice(0, 32).map((e) => sanitizeFlapEvidenceToken(e)),
      failedInstallers: Array.isArray(report.failedInstallers)
        ? report.failedInstallers
            .slice(0, MAX_FLAP_REPORT_FAILED_INSTALLERS)
            .map((id) => sanitizeFlapEvidenceToken(id))
        : undefined,
      ...(report.registrationMode === "fallback-single" ||
      report.registrationMode === "fallback-passive"
        ? {
            registrationMode: report.registrationMode,
            ...(report.registrationError !== undefined
              ? { registrationError: sanitizeRegistrationErrorFirstLine(report.registrationError) }
              : {}),
          }
        : {}),
      bucketWindowMs: report.bucketWindowMs,
      totalFlaps: report.totalFlaps,
      last10mTotal: report.last10mTotal,
      counts: sanitizeRecordMap(report.counts),
      last10mCounts: sanitizeRecordMap(report.last10mCounts),
      eventCounts: sanitizeRecordMap(report.eventCounts),
      last10mEventCounts: sanitizeRecordMap(report.last10mEventCounts),
      lastFlapAt: sanitizeIsoDatetime(report.lastFlapAt),
    };

    const stored: StoredFlapWindow = { ...sanitized, reportedAt: now.toISOString() };
    const cutoff = now.getTime() - KEEP_MS;
    const windows = [
      stored,
      ...(await readLatest(latestFile)).filter(
        (w) => w.instanceId !== sanitized.instanceId && Date.parse(w.reportedAt) >= cutoff,
      ),
    ].slice(0, MAX_FLAP_REPORT_WINDOWS);

    const tmp = `${latestFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(
      tmp,
      `${JSON.stringify({ updatedAt: stored.reportedAt, windows }, null, 1)}\n`,
    );
    await fs.rename(tmp, latestFile);
    await fs.appendFile(ledgerFile, `${JSON.stringify(stored)}\n`);
    await trimLedger(ledgerFile, maxBytes, keepLines);
    return { ok: true };
  });

  queue = run.catch(() => undefined);
  return run;
}
