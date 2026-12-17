/**
 * Server side of `finder.report_sidebar_lights`: keep the latest sidebar-lights report per window
 * and a change ledger, so an agent can read what Vec's sidebar shows.
 *
 *   Read:  ~/.paseo/file-inspector-finder/sidebar-lights.json   (latest per window, 24 h)
 *          ~/.paseo/file-inspector-finder/sidebar-lights.jsonl  (every change, trimmed at 2 MB)
 *
 * Async I/O only: `test/server-perf-cache.test.ts` budgets blocking *Sync calls across server/.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SidebarLightsReport } from "../shared/sidebar-lights-report";

const KEEP_MS = 24 * 60 * 60 * 1000;
const LEDGER_MAX_BYTES = 2 * 1024 * 1024;
const LEDGER_KEEP_LINES = 1000;

export function sidebarLightsDir(): string {
  return process.env.PASEO_FINDER_DATA_DIR || path.join(os.homedir(), ".paseo", "file-inspector-finder");
}

interface StoredWindow extends SidebarLightsReport {
  reportedAt: string;
}

async function readLatest(file: string): Promise<StoredWindow[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as { windows?: StoredWindow[] };
    return Array.isArray(parsed.windows) ? parsed.windows : [];
  } catch {
    return [];
  }
}

async function trimLedger(file: string): Promise<void> {
  try {
    if ((await fs.stat(file)).size <= LEDGER_MAX_BYTES) return;
    const lines = (await fs.readFile(file, "utf8")).trimEnd().split("\n");
    await fs.writeFile(file, `${lines.slice(-LEDGER_KEEP_LINES).join("\n")}\n`);
  } catch {
    // A missing ledger has nothing to trim.
  }
}

/** Reports from one daemon process are applied one at a time, so two windows cannot interleave. */
let queue: Promise<unknown> = Promise.resolve();

export function recordSidebarLightsReport(
  report: SidebarLightsReport,
  now: Date = new Date(),
  dir: string = sidebarLightsDir(),
): Promise<{ ok: boolean }> {
  const run = queue.then(async () => {
    await fs.mkdir(dir, { recursive: true });
    const latestFile = path.join(dir, "sidebar-lights.json");
    const ledgerFile = path.join(dir, "sidebar-lights.jsonl");
    const stored: StoredWindow = { ...report, reportedAt: now.toISOString() };
    const cutoff = now.getTime() - KEEP_MS;
    const windows = [
      stored,
      ...(await readLatest(latestFile)).filter(
        (w) => w.instanceId !== report.instanceId && Date.parse(w.reportedAt) >= cutoff,
      ),
    ];
    const tmp = `${latestFile}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify({ updatedAt: stored.reportedAt, windows }, null, 1)}\n`);
    await fs.rename(tmp, latestFile);
    await fs.appendFile(ledgerFile, `${JSON.stringify(stored)}\n`);
    await trimLedger(ledgerFile);
    return { ok: true };
  });
  queue = run.catch(() => undefined);
  return run;
}
