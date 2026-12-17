/**
 * Live end-to-end verification of `installAgentTimelineHistoryShield` + `finder.manage_agent_history`
 * (`action: "replay_timeline"`) against Paseo 0.16.0's real web bundle and live :6767 daemon:
 *   1. Opens workspace `wks_8be1284e936b05d7` (`Record newborn length 51 cm in memory` / agent `6dc53352`),
 *      verifying full past history renders with zero `"Antigravity is running with full access"` banner.
 *   2. Injects a real post-restart Electron-daemon timeline wipe (`applyAgentTimelineResponseState` with
 *      ONLY the full-access warning notification under a new epoch) and proves zero-frame history
 *      preservation + banner suppression in the live React DOM.
 *   3. Navigates to `Settings -> Plugins -> File Inspector & Finder` and exercises `Replay Timeline`
 *      (`能读 / 能试 / 能调`) across desktop (1440x900) and mobile (390x844) with 0 page errors.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6879) || 6879;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-timeline-history-shield-e2e");
const TARGET_WS = argValue("--workspace") ?? "wks_8be1284e936b05d7";
const TARGET_AGENT = argValue("--agent") ?? "6dc53352-1186-47e9-bcc8-989cd8369a8f";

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

    // 1. Open target workspace `wks_8be1284e936b05d7` (`Record newborn length 51 cm in memory`)
    await page.goto(
      `http://localhost:${PORT}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(TARGET_WS)}`,
      { waitUntil: "domcontentloaded" },
    );

    await page.waitForFunction(
      (aid: string) => {
        const w = window as any;
        if (typeof w.__r !== "function") return false;
        let map: Map<number, any> | null = null;
        const origGet = Map.prototype.get;
        try {
          Map.prototype.get = function (this: Map<unknown, unknown>, k: unknown) {
            if (k === 0 && !map && this.size > 50) map = this as any;
            return origGet.call(this, k);
          };
          try {
            w.__r(0);
          } catch {}
        } finally {
          Map.prototype.get = origGet;
        }
        if (!map) return false;
        for (const rec of (map as Map<number, any>).values()) {
          const store = rec?.isInitialized ? rec?.publicModule?.exports?.useSessionStore : null;
          if (!store) continue;
          const sessions = store.getState?.()?.sessions ?? {};
          for (const slice of Object.values(sessions) as any[]) {
            const tail: any[] = slice?.agentStreamTail?.get?.(aid) ?? [];
            if (tail.some((it: any) => it?.kind === "user_message" || it?.kind === "assistant_message")) {
              return true;
            }
          }
        }
        return false;
      },
      TARGET_AGENT,
      { timeout: 35_000 },
    );
    await sleep(600);

    const initialCheck = await page.evaluate(() => {
      const tlText =
        document.querySelector('[data-testid="agent-timeline"]')?.textContent ||
        document.body?.textContent ||
        "";
      const shield = (window as any).__paseoFinderTimelineHistoryShield;
      return {
        has51cm: tlText.includes("51 cm"),
        hasFullAccessBanner: tlText.includes("Antigravity is running with full access"),
        shieldInstalled: Boolean(shield?.installed),
      };
    });
    check(
      "workspace timeline renders past session history without full-access banner",
      initialCheck.has51cm && !initialCheck.hasFullAccessBanner && initialCheck.shieldInstalled,
      JSON.stringify(initialCheck),
    );

    // 2. Simulate post-restart unpatched Electron daemon sending 0-message full-access banner response
    const postWipeCheck = await page.evaluate(
      async ({ sid, aid }: { sid: string; aid: string }) => {
        const w = window as any;
        let useSessionStore: any = null;
        if (typeof w.__r === "function") {
          let map: Map<number, any> | null = null;
          const origGet = Map.prototype.get;
          try {
            Map.prototype.get = function (this: Map<unknown, unknown>, k: unknown) {
              if (k === 0 && !map && this.size > 50) map = this as any;
              return origGet.call(this, k);
            };
            try {
              w.__r(0);
            } catch {}
          } finally {
            Map.prototype.get = origGet;
          }
          if (map) {
            for (const rec of (map as Map<number, any>).values()) {
              if (rec?.isInitialized && rec?.publicModule?.exports?.useSessionStore) {
                useSessionStore = rec.publicModule.exports.useSessionStore;
                break;
              }
            }
          }
        }
        if (!useSessionStore) return { error: "useSessionStore not found" };

        const state = useSessionStore.getState();
        const activeSid = state.sessions[sid] ? sid : Object.keys(state.sessions)[0];
        state.applyAgentTimelineResponseState(activeSid, aid, {
          items: [
            {
              id: "simulated_restart_full_access_notice",
              kind: "notification",
              sourceType: "notification",
              level: "warning",
              message:
                "Antigravity is running with full access\nAntigravity's CLI cannot ask for permission when another app drives it, so Paseo starts it with --dangerously-skip-permissions. Every tool call, including shell commands, runs without asking.",
              timestamp: new Date(),
            },
          ],
          head: [],
          range: { epoch: "simulated_restart_epoch_1", startSeq: 1, endSeq: 1 },
          older: "none",
          newer: false,
          synchronized: true,
          acknowledgedClientMessageIds: [],
        });

        await new Promise((r) => setTimeout(r, 350));
        const tlText =
          document.querySelector('[data-testid="agent-timeline"]')?.textContent ||
          document.body?.textContent ||
          "";
        const stats = w.__paseoFinderTimelineHistoryShield?.getStats?.() ?? null;
        return {
          has51cmAfterWipeAttempt: tlText.includes("51 cm"),
          hasFullAccessBannerAfterWipeAttempt: tlText.includes(
            "Antigravity is running with full access",
          ),
          stats,
        };
      },
      { sid: serverId, aid: TARGET_AGENT },
    );

    check(
      "simulated post-restart banner-only timeline response is intercepted with zero history loss and banner stripped",
      postWipeCheck.has51cmAfterWipeAttempt === true &&
        postWipeCheck.hasFullAccessBannerAfterWipeAttempt === false &&
        Number(postWipeCheck.stats?.preventedWipes ?? 0) >= 1 &&
        Number(postWipeCheck.stats?.suppressedFullAccessBanners ?? 0) >= 1,
      JSON.stringify(postWipeCheck),
    );

    // 2b. Simulate incremental Paseo append onto an existing vec-replay prefix (the duplicate user-bubble race)
    const hybridDedupeCheck = await page.evaluate(
      async ({ sid, aid }: { sid: string; aid: string }) => {
        const w = window as any;
        let useSessionStore: any = null;
        if (typeof w.__r === "function") {
          let map: Map<number, any> | null = null;
          const origGet = Map.prototype.get;
          try {
            Map.prototype.get = function (this: Map<unknown, unknown>, k: unknown) {
              if (k === 0 && !map && this.size > 50) map = this as any;
              return origGet.call(this, k);
            };
            try {
              w.__r(0);
            } catch {}
          } finally {
            Map.prototype.get = origGet;
          }
          if (map) {
            for (const rec of (map as Map<number, any>).values()) {
              if (rec?.isInitialized && rec?.publicModule?.exports?.useSessionStore) {
                useSessionStore = rec.publicModule.exports.useSessionStore;
                break;
              }
            }
          }
        }
        if (!useSessionStore) return { error: "useSessionStore not found" };
        const state = useSessionStore.getState();
        const activeSid = state.sessions[sid] ? sid : Object.keys(state.sessions)[0];
        const promptText =
          "[ag-standby slug=high-level-warning-sentinel sha=a284e54d86a4] e2e duplicate-bubble check 51 cm";
        const replyText = "CAD-20261110-high-level-warning-sentinel 巡检完成（NO_CHANGE / 51 cm）。";

        state.applyAgentTimelineResponseState(activeSid, aid, {
          items: [
            {
              id: "vec-replay:e5a9f05d:0",
              kind: "user_message",
              messageId: "vec-replay:e5a9f05d:0",
              text: promptText,
              timestamp: new Date("2026-11-20T09:45:02Z"),
            },
            {
              id: "vec-replay:e5a9f05d:42",
              kind: "assistant_message",
              messageId: "vec-replay:e5a9f05d:42",
              text: replyText,
              timestamp: new Date("2026-11-20T09:46:54Z"),
            },
            {
              id: "64fe6a3e-9679-4f13-9102-64971fb65f2b",
              kind: "user_message",
              clientMessageId: "64fe6a3e-9679-4f13-9102-64971fb65f2b",
              text: promptText,
              timestamp: new Date("2026-11-20T09:45:02Z"),
            },
            {
              id: "live_turn_1:42",
              kind: "assistant_message",
              messageId: "live_turn_1:42",
              text: replyText,
              timestamp: new Date("2026-11-20T09:46:54Z"),
            },
          ],
          head: [],
          range: { epoch: "simulated_hybrid_epoch_2", startSeq: 1, endSeq: 2 },
          older: "none",
          newer: false,
          synchronized: true,
          acknowledgedClientMessageIds: ["64fe6a3e-9679-4f13-9102-64971fb65f2b"],
        });

        await new Promise((r) => setTimeout(r, 250));
        const finalTail: any[] =
          useSessionStore.getState().sessions[activeSid]?.agentStreamTail?.get?.(aid) ?? [];
        const stats = w.__paseoFinderTimelineHistoryShield?.getStats?.() ?? null;
        return {
          tailLength: finalTail.length,
          userMsgCount: finalTail.filter((x: any) => x?.kind === "user_message").length,
          hasReplayLeftover: finalTail.some((x: any) => String(x?.id ?? "").startsWith("vec-replay:")),
          dedupedReplayItems: Number(stats?.dedupedReplayItems ?? 0),
        };
      },
      { sid: serverId, aid: TARGET_AGENT },
    );

    check(
      "hybrid [vec-replay, live] incremental append is auto-deduplicated to a single user bubble",
      hybridDedupeCheck.userMsgCount === 1 &&
        hybridDedupeCheck.tailLength === 2 &&
        hybridDedupeCheck.hasReplayLeftover === false &&
        hybridDedupeCheck.dedupedReplayItems >= 2,
      JSON.stringify(hybridDedupeCheck),
    );

    await page.screenshot({
      path: path.join(SHOTS, "01-workspace-history-preserved.png"),
    });

    // 3. Open Plugin Settings -> verify shield telemetry (`能读`) & trigger `Replay Timeline` (`能试 / 能调`)
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${encodeURIComponent(serverId)}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );

    await page.waitForSelector('[data-testid="agent-history-shield-status"]', {
      timeout: 30_000,
    });
    await sleep(1500);

    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="agent-history-shield-status"]');
      el?.scrollIntoView({ behavior: "instant", block: "center" });
    });
    await sleep(300);

    const shieldStatusText: string = await page.$eval(
      '[data-testid="agent-history-shield-status"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "Settings card displays live Client Timeline Shield telemetry with preventedWipes >= 1",
      (shieldStatusText.includes("wipes prevented=1") ||
        shieldStatusText.includes("拦截清空=1")) &&
        (shieldStatusText.includes("suppressed=") || shieldStatusText.includes("抑制全权限横幅=")),
      shieldStatusText,
    );

    await page.evaluate(
      ({ wsId }: { wsId: string }) => {
        const btn = document.querySelector('[data-testid="agent-history-replay-timeline-btn"]');
        const row = btn?.parentElement;
        const input = row?.querySelector("input") as HTMLInputElement | null;
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            "value",
          )?.set;
          setter?.call(input, wsId);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      },
      { wsId: TARGET_WS },
    );
    await sleep(200);
    await page.click('[data-testid="agent-history-replay-timeline-btn"]');

    await page.waitForSelector('[data-testid="agent-history-replay-receipt"]', {
      timeout: 20_000,
    });
    const replayReceiptText: string = await page.$eval(
      '[data-testid="agent-history-replay-receipt"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    await sleep(300);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="agent-history-replay-receipt"]') as HTMLElement | null;
      let cur = el?.parentElement ?? null;
      while (cur) {
        const oy = window.getComputedStyle(cur).overflowY;
        if ((oy === "auto" || oy === "scroll") && cur.scrollHeight > cur.clientHeight + 20) {
          const rect = el!.getBoundingClientRect();
          const cRect = cur.getBoundingClientRect();
          cur.scrollTop += rect.top - cRect.top - cRect.height / 2;
          break;
        }
        cur = cur.parentElement;
      }
    });
    await sleep(300);
    check(
      "Replay Timeline button executes live RPC and renders conversation receipt (e5a9f05d)",
      replayReceiptText.includes("e5a9f05d") &&
        (replayReceiptText.includes("persisted=yes") || replayReceiptText.includes("持久化=是")),
      replayReceiptText,
    );

    await page.screenshot({
      path: path.join(SHOTS, "02-settings-shield-desktop.png"),
    });

    // 4. Mobile viewport (390x844) layout check
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    check(
      "390px mobile viewport renders with zero horizontal overflow",
      mobileOverflow <= 2,
      `overflow=${mobileOverflow}px`,
    );
    await page.screenshot({
      path: path.join(SHOTS, "03-settings-shield-mobile.png"),
    });

    check(
      "zero page errors across workspace & settings E2E",
      pageErrors.length === 0,
      pageErrors.join("; "),
    );
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close().catch(() => {});
    harness?.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\nSummary: ${results.length - failed.length}/${results.length} PASS · Screenshots: ${SHOTS}`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
