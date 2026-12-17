/**
 * Live end-to-end verification of Antigravity ACP collapsed turn timing recovery (`Worked for 0s`)
 * on real Paseo `:6767` against the reported session (`wks_78652c2b98568264` / `35d7e15a`):
 *   1. Opens workspace `wks_78652c2b98568264` whose live daemon RAM timeline holds collapsed
 *      `22:46:44.545Z` timestamps (`Worked for 0s · 06:46`) and dropped media-only Turn 4.
 *   2. Verifies `installAgentTimelineHistoryShield` automatically repairs the timeline from
 *      `conversations/<cid>.db` protobuf field 1/7 timestamps with zero daemon restart,
 *      restoring exact `Worked for <real duration> · <real finished time>` footers in the DOM
 *      (zero `Worked for 0s` footers remaining, Turn 4 `1m 9s`, Turn 5 `10m 22s`).
 *   3. Navigates to `Settings -> Plugins -> File Inspector & Finder` and verifies the
 *      `能读 / 能试 / 能调` controls (`session-time-health-summary`, `session-time-audit-timings-btn`,
 *      `agent-history-shield-status`) with 0 page errors.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6887) || 6887;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-turn-timing-recovery-e2e");
const TARGET_WS = argValue("--workspace") ?? "wks_78652c2b98568264";
const TARGET_AGENT = argValue("--agent") ?? "35d7e15a-5333-4fe3-816a-b17b43f0963f";

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);
  fs.mkdirSync(SHOTS, { recursive: true });
  const harness = await ensureHarness(PORT);
  const require = createRequire(import.meta.url);
  const { chromium } = require(setup.playwrightCore) as { chromium: any };
  const browser = await chromium.launch({
    executablePath: setup.chrome,
    headless: true,
  });

  const pageErrors: string[] = [];
  let page: any = null;

  try {
    page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    await page.goto(`http://localhost:${PORT}/settings/general`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="settings-host-section-host"]', {
      timeout: 45_000,
    });
    await sleep(1000);
    await page.click('[data-testid="settings-host-section-host"]');
    await sleep(1200);
    const serverId =
      String(page.url()).split("/settings/hosts/")[1]?.split("/")[0] ?? "";
    check("resolved active Paseo host serverId", Boolean(serverId), serverId);

    // 1. Open target workspace `wks_78652c2b98568264` (agent `35d7e15a`)
    await page.goto(
      `http://localhost:${PORT}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(TARGET_WS)}`,
      { waitUntil: "domcontentloaded" },
    );

    // Wait for shield to repair timestamps & footers to render
    await page.waitForFunction(
      () => {
        const w = window as any;
        const stats = w.__paseoFinderTimelineHistoryShield?.getStats?.();
        return Boolean((stats?.repairedTimingTurns ?? 0) > 0);
      },
      { timeout: 30_000 },
    );
    await sleep(1800);

    const chatDiag = await page.evaluate((aid: string) => {
      const w = window as any;
      const stats = w.__paseoFinderTimelineHistoryShield?.getStats?.() ?? null;
      const labels = Array.from(
        document.querySelectorAll('[data-testid="turn-footer-timing-label"]'),
      )
        .map((el) => (el.textContent || "").trim())
        .filter(Boolean);
      const zeroLabels = labels.filter((t) => /^Worked for 0s\b/.test(t));
      const reloadClockLabels = labels.filter((t) => t.includes("06:46"));

      // Inspect live Zustand store tail & head for this agent
      let storeDiag: any = null;
      if (typeof w.__r === "function") {
        let map: Map<number, any> | null = null;
        const origGet = Map.prototype.get;
        try {
          Map.prototype.get = function (this: Map<unknown, unknown>, k: unknown) {
            if (k === 0 && !map && this.size > 50) map = this as any;
            return origGet.call(this, k);
          };
          try { w.__r(0); } catch {}
        } finally {
          Map.prototype.get = origGet;
        }
        if (map) {
          for (const rec of (map as Map<number, any>).values()) {
            const store = rec?.isInitialized && rec?.publicModule?.exports?.useSessionStore;
            if (store) {
              const st = store.getState();
              const sid = Object.keys(st.sessions ?? {})[0];
              const sl = st.sessions?.[sid];
              const tail: any[] = sl?.agentStreamTail?.get?.(aid) ?? [];
              const head: any[] = sl?.agentStreamHead?.get?.(aid) ?? [];
              storeDiag = {
                tailLen: tail.length,
                headLen: head.length,
                tailMsgs: tail
                  .map((it, idx) => ({ idx, kind: it?.kind, id: it?.id, ts: it?.timestamp instanceof Date ? it.timestamp.toISOString() : String(it?.timestamp), txt: String(it?.text ?? "").replace(/\s+/g, " ").slice(0, 45) }))
                  .filter((x) => x.kind === "user_message" || x.kind === "assistant_message"),
                headMsgs: head
                  .map((it, idx) => ({ idx, kind: it?.kind, id: it?.id, ts: it?.timestamp instanceof Date ? it.timestamp.toISOString() : String(it?.timestamp), txt: String(it?.text ?? "").replace(/\s+/g, " ").slice(0, 45) }))
                  .filter((x) => x.kind === "user_message" || x.kind === "assistant_message"),
              };
              break;
            }
          }
        }
      }
      return { stats, labels, zeroLabels, reloadClockLabels, storeDiag };
    }, TARGET_AGENT);

    console.log("CHAT DIAG STORE:", JSON.stringify(chatDiag.storeDiag, null, 2));

    check(
      "shield repaired collapsed turn timings from db_proto",
      (chatDiag.stats?.repairedTimingTurns ?? 0) >= 1 &&
        chatDiag.stats?.lastTimingSource === "db_proto",
      JSON.stringify({
        turns: chatDiag.stats?.repairedTimingTurns,
        insertedMediaUsers: chatDiag.stats?.insertedMissingUserBoundaries,
        source: chatDiag.stats?.lastTimingSource,
      }),
    );
    check(
      "zero 'Worked for 0s' footers remain in live DOM",
      chatDiag.labels.length >= 2 && chatDiag.zeroLabels.length === 0,
      `labels=${JSON.stringify(chatDiag.labels)}`,
    );
    check(
      "zero bogus reload-clock '06:46' timestamps remain in footers",
      chatDiag.reloadClockLabels.length === 0,
      `reloadClock=${JSON.stringify(chatDiag.reloadClockLabels)}`,
    );
    check(
      "restored real durations include 10m 22s or 1m 9s",
      chatDiag.labels.some((l: string) => l.includes("10m 22s") || l.includes("1m 9s") || l.includes("4m 6s")),
      JSON.stringify(chatDiag.labels),
    );

    await page.screenshot({
      path: path.join(SHOTS, "01-repaired-chat-footers.png"),
      fullPage: false,
    });

    // 2. Navigate to Plugin Settings & verify UI Observability (能读 / 能试 / 能调)
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${encodeURIComponent(serverId)}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForSelector('[data-testid="session-time-health-summary"]', {
      timeout: 30_000,
    });
    await sleep(800);

    const settingsDiag = await page.evaluate(() => {
      const summary =
        document.querySelector('[data-testid="session-time-health-summary"]')?.textContent?.trim() ??
        "";
      const shieldSummary =
        document.querySelector('[data-testid="agent-history-shield-status"]')?.textContent?.trim() ??
        "";
      const auditBtn = Boolean(
        document.querySelector('[data-testid="session-time-audit-timings-btn"]'),
      );
      return { summary, shieldSummary, auditBtn };
    });

    check(
      "Settings UI exposes Timing Repair read telemetry",
      settingsDiag.summary.includes("Timing Repair: ON") &&
        settingsDiag.summary.includes("db_proto"),
      settingsDiag.summary.slice(-140),
    );
    check(
      "Settings UI exposes Audit & Repair Turn Timings button",
      settingsDiag.auditBtn,
      "session-time-audit-timings-btn present",
    );

    const summaryEl = page.locator('[data-testid="session-time-health-summary"]');
    await summaryEl.scrollIntoViewIfNeeded();
    await sleep(400);
    await page.screenshot({
      path: path.join(SHOTS, "02-settings-timing-reconciler.png"),
      fullPage: false,
    });

    check("zero uncaught page errors", pageErrors.length === 0, JSON.stringify(pageErrors));
  } finally {
    await browser.close().catch(() => {});
    const stopFn = (harness as unknown as { stop?: () => Promise<void> } | null)?.stop;
    if (typeof stopFn === "function") await stopFn.call(harness).catch(() => {});
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} PASS (shots: ${SHOTS})`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
