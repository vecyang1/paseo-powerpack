/**
 * What is being graded (loaded plugin build, window leader, flap recorder) and what the plugin
 * wrote about it: the recorder in the page, the flap ledger on disk, and the rows a real window sent.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PASEO_HOME, PLUGIN_ID, PLUGIN_ROOT, type Page } from "./config.mts";
import { sleep } from "../paseo-harness.mts";

const DATA_DIR = path.join(PASEO_HOME, "file-inspector-finder");

export function expectedBuild(tree = PLUGIN_ROOT): { version: string; protocol: number } {
  const version = JSON.parse(fs.readFileSync(path.join(tree, "package.json"), "utf8")).version;
  return { version, protocol: 2 };
}

/**
 * In page: reads recorder counts and the window registry every 250 ms and keeps the changes.
 * Serialized into the page, so self-contained.
 */
export function installLedgerPoller(): void {
  const w = window as any;
  const read = () => {
    const registry = w[Symbol.for("paseo.powerpack.window-instances.v2")];
    const flaps = w.__paseoFinderDomBus?.flaps?.();
    // Registry fields differ between builds: an absent one reads as null (unknown), never as empty.
    const known = registry?.instances instanceof Map;
    const instances: any[] = known ? Array.from(registry.instances.values()) : [];
    return {
      recorder: Boolean(flaps),
      total: (flaps?.totalFlaps ?? 0) as number,
      counts: { ...(flaps?.counts ?? {}) } as Record<string, number>,
      events: { ...(flaps?.eventCounts ?? {}) } as Record<string, number>,
      conflict: (w.__paseoFinderSidebarChildSessions?.status?.()?.conflict?.mode ?? null) as string | null,
      copies: registry && !known ? null : instances.length,
      leaderId: (registry?.currentLeaderId ?? null) as string | null,
      instances: instances.map((e) => ({ protocol: e.protocol, version: e.version, role: e.currentRole, buildId: e.buildId ?? null })),
      evidence: (registry?.legacyEvidence ? Array.from(registry.legacyEvidence) : registry ? null : []) as string[] | null,
      emittedEvidence: (registry?.emittedLegacyEvidence ? Array.from(registry.emittedLegacyEvidence) : null) as string[] | null,
    };
  };
  const state = { reads: 0, last: "", changes: [] as any[], read };
  w.__t196ledger = state;
  window.setInterval(() => {
    const now = read();
    state.reads += 1;
    const signature = JSON.stringify(now);
    if (signature !== state.last) {
      state.last = signature;
      state.changes.push({ t: performance.now(), ...now });
    }
  }, 250);
}

export interface LedgerRead {
  recorder: boolean;
  total: number;
  counts: Record<string, number>;
  events: Record<string, number>;
  conflict: string | null;
  copies: number | null;
  leaderId: string | null;
  instances: Array<{ protocol: number; version: string; role: string; buildId: string | null }>;
  evidence: string[] | null;
  emittedEvidence: string[] | null;
}

export const readLedger = (page: Page): Promise<LedgerRead> => page.evaluate(() => (window as any).__t196ledger.read());

export function countDelta(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(after)) if (n !== (before[key] ?? 0)) out[key] = n - (before[key] ?? 0);
  return out;
}

export const foreignOverwrites = (counts: Record<string, number>) =>
  Object.entries(counts).reduce((sum, [key, n]) => (key.includes("|foreign-overwrite|") ? sum + n : sum), 0);

/** `Loaded plugin` lines for this plugin in the daemon log between two times: a reload mid-run voids it. */
export function pluginLoadsBetween(fromMs: number, toMs: number): string[] {
  // The daemon rotates its log mid-day, so a run can straddle two files.
  const files = fs
    .readdirSync(PASEO_HOME)
    .filter((name) => name.endsWith("daemon.log"))
    .map((name) => path.join(PASEO_HOME, name))
    .filter((file) => fs.statSync(file).mtimeMs >= fromMs);
  const out: string[] = [];
  for (const file of files) {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - 40_000_000);
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(file, "r");
    fs.readSync(fd, buffer, 0, buffer.length, start);
    fs.closeSync(fd);
    for (const line of buffer.toString("utf8").split("\n")) {
      if (!line.includes(PLUGIN_ID) || !line.includes('"Loaded plugin"')) continue;
      try {
        const at = JSON.parse(line).time;
        if (at >= fromMs && at <= toMs) out.push(new Date(at).toISOString());
      } catch {
        // partial first line of the tail
      }
    }
  }
  return out.sort();
}

const jsonLines = (file: string): any[] => {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
};

/** Waits for this page's row in flaps.json, then looks for personal strings in both ledger files. */
export async function checkLedgerReport(page: Page, openedAtMs: number): Promise<Record<string, unknown>> {
  const { leaderId } = await readLedger(page);
  const ledger = path.join(DATA_DIR, "flaps.jsonl");
  const own = () => jsonLines(ledger).filter((r) => r.instanceId === leaderId);
  // Read at least once: after a long run the 75 s allowance is already spent.
  let mine = own();
  while (!mine.length && Date.now() - openedAtMs < 75_000) {
    await sleep(2000);
    mine = own();
  }
  const row: Record<string, unknown> | null = mine.at(-1) ?? null;
  // Titles, host labels and workspace paths this window knows: none of them belongs in the ledger.
  const known: { titles: string[]; labels: string[]; paths: string[] } = await page.evaluate(() => {
    const status = (window as any).__paseoFinderSidebarChildSessions?.status?.();
    const titles = [...(status?.tabRows ?? []), ...(status?.nested ?? []), ...(status?.skipped ?? [])].map((r: any) => r.title);
    const labels: string[] = [];
    const walk = (v: any) => {
      if (!v || typeof v !== "object") return;
      if (typeof v.label === "string") labels.push(v.label);
      Object.values(v).forEach(walk);
    };
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (!/daemon|host/i.test(key)) continue;
      try {
        walk(JSON.parse(localStorage.getItem(key)!));
      } catch {}
    }
    const paths = Array.from(document.querySelectorAll('[data-testid*=":/"]'), (e) => e.getAttribute("data-testid")!.split("/").pop()!);
    return { titles: titles.filter((t: string) => t && t.length >= 6), labels, paths: paths.filter((p) => p.length >= 6) };
  });
  const latest = path.join(DATA_DIR, "flaps.json");
  const rows = [...jsonLines(ledger), ...(fs.existsSync(latest) ? [JSON.parse(fs.readFileSync(latest, "utf8"))] : [])];
  const text = JSON.stringify(rows);
  const contains = (values: string[]) => values.filter((v) => v && text.includes(v)).length;
  return {
    instanceRowFound: Boolean(row),
    secondsFromOpenToFirstReport: mine.length ? Math.round((Date.parse(mine[0].reportedAt) - openedAtMs) / 100) / 10 : null,
    reportsSent: mine.length,
    lastReportedCounts: row?.counts ?? null,
    fields: row ? Object.keys(row).sort() : [],
    ledgerRowsSearched: rows.length,
    searched: { sessionTitles: known.titles.length, hostLabels: known.labels.length, workspaceFolderNames: known.paths.length },
    found: {
      sessionTitles: contains(known.titles),
      hostLabels: contains(known.labels),
      workspaceFolderNames: contains(known.paths),
      username: contains([os.userInfo().username]),
      hostname: contains([os.hostname(), os.hostname().replace(/\.local$/, "")]),
      absolutePaths: (text.match(/\/Users\/|\/home\//g) ?? []).length,
    },
  };
}

/**
 * Ledger rows grouped by the kind of window that sent them. The row has no user agent, so it is
 * joined to sidebar-lights.jsonl (which has one) by creation time: both come from one plugin start.
 */
export function ledgerByWindow(sinceMs: number): Record<string, unknown> {
  const lights = jsonLines(path.join(DATA_DIR, "sidebar-lights.jsonl"))
    .filter((l) => l.loadedAt && Date.parse(l.loadedAt) >= sinceMs - 5000)
    .map((l) => ({ at: Date.parse(l.loadedAt), agent: String(l.userAgent ?? "") }));
  const classOf = (instanceId: string) => {
    const created = parseInt(instanceId.split("-")[1] ?? "", 36);
    const near = lights.filter((l) => Math.abs(l.at - created) < 3000);
    const kinds = new Set(near.map((l) => (l.agent.includes("HeadlessChrome") ? "headless" : l.agent.includes("Electron") ? "electron" : "other")));
    return { created, kind: kinds.size === 1 ? [...kinds][0]! : "unknown" };
  };
  const windows: Record<string, { kind: string; createdAt: string; rows: any[] }> = {};
  for (const row of jsonLines(path.join(DATA_DIR, "flaps.jsonl"))) {
    if (Date.parse(row.reportedAt) < sinceMs) continue;
    const { created, kind } = classOf(row.instanceId);
    (windows[row.instanceId] ??= { kind, createdAt: new Date(created).toISOString(), rows: [] }).rows.push({
      at: row.reportedAt,
      role: row.role,
      copies: row.registeredCount,
      legacyPeerDetected: row.legacyPeerDetected,
      totalFlaps: row.totalFlaps,
      last10mTotal: row.last10mTotal,
      counts: row.counts,
      evidence: row.evidence,
    });
  }
  const summary: Record<string, number> = {};
  for (const w of Object.values(windows)) summary[w.kind] = (summary[w.kind] ?? 0) + 1;
  return { windowsByKind: summary, electron: Object.values(windows).filter((w) => w.kind === "electron") };
}
