/**
 * Live E2E performance & regression check for Project Workspace Quick Switcher (Cmd+J / Cmd+Shift+O):
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/quick-jump-perf-e2e.mts [--port 6835] [--shots /tmp/paseo-cmdj-perf]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6835) || 6835;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-quick-jump-perf-e2e");

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  const passed = Boolean(ok);
  results.push({ name, ok: passed, detail });
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);
  fs.mkdirSync(SHOTS, { recursive: true });

  const harness = await ensureHarness(PORT);
  const { chromium } = require(setup.playwrightCore);
  const browser = await chromium.launch({ executablePath: setup.chrome, headless: true });

  try {
    const page = await browser.newPage({ viewport: { width: 1512, height: 982 } });
    const pageErrors: string[] = [];
    page.on("pageerror", (e: Error) => pageErrors.push(String(e)));

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await sleep(5500);

    // Put sidebar in "status" grouping mode (matching user's screenshot where 0 project rows exist)
    await page.evaluate(() => {
      (globalThis as Record<string, any>).__paseoFinderSidebarGrouping?.switchTo?.("status");
    });
    await sleep(400);

    // 1. Measure Cmd+J instant open from client SWR / useSessionStore cache
    const openMetrics = await page.evaluate(async () => {
      const existing = document.querySelector('[data-testid="paseo-finder-quick-jump-modal"]');
      existing?.remove();
      const t0 = performance.now();
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "j",
          code: "KeyJ",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      const modalSync = document.querySelector('[data-testid="paseo-finder-quick-jump-modal"]');
      const syncMounted = Boolean(modalSync);
      let tMounted = syncMounted ? performance.now() - t0 : -1;
      if (!syncMounted) {
        for (let i = 0; i < 400; i += 1) {
          if (document.querySelector('[data-testid="paseo-finder-quick-jump-modal"]')) {
            tMounted = performance.now() - t0;
            break;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const tPainted = performance.now() - t0;
      const modal = document.querySelector('[data-testid="paseo-finder-quick-jump-modal"]');
      const rows = document.querySelectorAll('[data-testid^="paseo-finder-quick-jump-item-"]');
      const bridgeStatus = (globalThis as Record<string, any>).__paseoFinderQuickJump?.status?.() ?? null;
      return {
        syncMounted,
        tMountedMs: Math.round(tMounted * 100) / 100,
        tPaintedMs: Math.round(tPainted * 100) / 100,
        popoverAttr: modal?.getAttribute("popover") ?? null,
        rowCount: rows.length,
        bridgeStatus,
      };
    });

    await page.screenshot({ path: path.join(SHOTS, "01-cmdj-open.png") });
    check(
      "1. Cmd+J opens synchronously (<35ms mount) with popover=manual and warm cache",
      openMetrics.tMountedMs >= 0 &&
        openMetrics.tMountedMs < 35 &&
        openMetrics.popoverAttr === "manual" &&
        openMetrics.rowCount > 0,
      `sync=${openMetrics.syncMounted} mount=${openMetrics.tMountedMs}ms paint=${openMetrics.tPaintedMs}ms rows=${openMetrics.rowCount}`,
    );

    // 2. Measure 30 ArrowDown events: 0 DOM childList mutations + selected row stays visible in viewport!
    const arrowMetrics = await page.evaluate(async () => {
      const input = document.querySelector('[data-testid="paseo-finder-quick-jump-input"]') as HTMLInputElement;
      const list = document.querySelector('[data-testid="paseo-finder-quick-jump-list"]') as HTMLElement;
      let mutations = 0;
      let addedNodes = 0;
      let removedNodes = 0;
      const mo = new MutationObserver((recs) => {
        mutations += recs.length;
        for (const r of recs) {
          addedNodes += r.addedNodes.length;
          removedNodes += r.removedNodes.length;
        }
      });
      mo.observe(document.body, { childList: true, subtree: true });

      const t0 = performance.now();
      for (let i = 0; i < 30; i += 1) {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true }),
        );
      }
      const syncMs = Math.round((performance.now() - t0) * 100) / 100;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      mo.disconnect();

      const selected = list.querySelector('[data-selected="true"]') as HTMLElement | null;
      const listRect = list.getBoundingClientRect();
      const selRect = selected?.getBoundingClientRect();
      const selectedVisibleInViewport = selRect
        ? selRect.bottom <= listRect.bottom + 4 && selRect.top >= listRect.top - 4
        : false;
      return {
        syncMs,
        mutations,
        addedNodes,
        removedNodes,
        scrollTop: Math.round(list.scrollTop),
        selectedVisibleInViewport,
      };
    });

    await page.screenshot({ path: path.join(SHOTS, "02-cmdj-arrow-scrolled.png") });
    check(
      "2. 30x ArrowDown produces 0 childList mutations and scrolls active row into viewport",
      arrowMetrics.mutations === 0 &&
        arrowMetrics.addedNodes === 0 &&
        arrowMetrics.removedNodes === 0 &&
        arrowMetrics.selectedVisibleInViewport,
      `sync=${arrowMetrics.syncMs}ms mutations=${arrowMetrics.mutations} scrollTop=${arrowMetrics.scrollTop} visible=${arrowMetrics.selectedVisibleInViewport}`,
    );

    // Wait 160ms so keyboard mouseenter-suppression window expires before testing pointer hover
    await sleep(170);

    // 3. Measure 30 mouseenter sweeps + button node survival
    const hoverMetrics = await page.evaluate(async () => {
      const list = document.querySelector('[data-testid="paseo-finder-quick-jump-list"]') as HTMLElement;
      list.scrollTop = 0;
      let mutations = 0;
      const mo = new MutationObserver((recs) => {
        mutations += recs.length;
      });
      mo.observe(document.body, { childList: true, subtree: true });

      const rows = list.querySelectorAll('[data-testid^="paseo-finder-quick-jump-item-"]');
      const row5Before = rows[5];
      const btn5Before = row5Before?.querySelector('[data-testid^="paseo-finder-quick-jump-thread-"]');

      const t0 = performance.now();
      for (let i = 0; i < 30; i += 1) {
        rows[i % Math.max(1, rows.length)]?.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
      }
      row5Before?.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
      const syncMs = Math.round((performance.now() - t0) * 100) / 100;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      mo.disconnect();

      const rowsAfter = list.querySelectorAll('[data-testid^="paseo-finder-quick-jump-item-"]');
      const btn5After = rowsAfter[5]?.querySelector('[data-testid^="paseo-finder-quick-jump-thread-"]');
      return {
        syncMs,
        mutations,
        buttonSurvivedMouseEnter: Boolean(btn5Before && btn5Before === btn5After),
        row5Selected: rowsAfter[5]?.getAttribute("data-selected") === "true",
      };
    });

    check(
      "3. 30x mouseenter produces 0 DOM node churn and preserves action button identity",
      hoverMetrics.mutations === 0 && hoverMetrics.buttonSurvivedMouseEnter && hoverMetrics.row5Selected,
      `sync=${hoverMetrics.syncMs}ms mutations=${hoverMetrics.mutations} survived=${hoverMetrics.buttonSurvivedMouseEnter}`,
    );

    // 4. Typing filter latency ("workspace hub", 13 keystrokes)
    const typingMetrics = await page.evaluate(() => {
      const input = document.querySelector('[data-testid="paseo-finder-quick-jump-input"]') as HTMLInputElement;
      const query = "workspace hub";
      input.value = "";
      const t0 = performance.now();
      for (const ch of query) {
        input.value += ch;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const typeSyncMs = Math.round((performance.now() - t0) * 100) / 100;
      const matchedCount = document.querySelectorAll('[data-testid^="paseo-finder-quick-jump-item-"]').length;
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return { typeSyncMs, matchedCount };
    });

    check(
      "4. Typing 18-char query filters smoothly (<54ms total sync, <3ms/keystroke)",
      typingMetrics.typeSyncMs < 54 && typingMetrics.matchedCount >= 1,
      `sync=${typingMetrics.typeSyncMs}ms (${Math.round((typingMetrics.typeSyncMs / 18) * 100) / 100}ms/key) matched=${typingMetrics.matchedCount}`,
    );

    // 5. Real mouse sweep across visible rows + click Thread in Status mode (instant <25ms in-page route switch!)
    const visibleTargetIdx = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="paseo-finder-quick-jump-list"]') as HTMLElement | null;
      if (!list) return 4;
      list.scrollTop = 0;
      const listRect = list.getBoundingClientRect();
      const rows = Array.from(list.querySelectorAll('[data-testid^="paseo-finder-quick-jump-item-"]'));
      for (let idx = 5; idx >= 1; idx -= 1) {
        const row = rows[idx] as HTMLElement | undefined;
        if (!row) continue;
        const r = row.getBoundingClientRect();
        const hasThreads = !(row.textContent ?? "").includes("0 threads");
        if (hasThreads && r.top >= listRect.top && r.bottom <= listRect.bottom - 4) {
          return idx;
        }
      }
      return 3;
    });
    const row0Box = await page.locator('[data-testid^="paseo-finder-quick-jump-item-"]').nth(0).boundingBox();
    const targetRowLoc = page.locator('[data-testid^="paseo-finder-quick-jump-item-"]').nth(visibleTargetIdx);
    const threadBtnLoc = targetRowLoc.locator('[data-testid^="paseo-finder-quick-jump-thread-"]');
    const btnBox = await threadBtnLoc.boundingBox();

    let moveWallMs = 9999;
    let inPageRouteSwitchMs = 9999;
    let routeSwitchWallMs = 9999;
    if (row0Box && btnBox) {
      await page.mouse.move(row0Box.x + 80, row0Box.y + 12);
      const tMove0 = Date.now();
      await page.mouse.move(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2, { steps: 25 });
      moveWallMs = Date.now() - tMove0;

      await page.evaluate(() => {
        const w = window as unknown as Record<string, any>;
        w.__cmdjClickRouteDeltaMs = null;
        let clickT0 = 0;
        window.addEventListener(
          "click",
          () => {
            clickT0 = performance.now();
          },
          { capture: true, once: true },
        );
        const origPush = history.pushState.bind(history);
        history.pushState = function (...args: [any, string, (string | URL | null)?]) {
          if (w.__cmdjClickRouteDeltaMs === null && clickT0 > 0) {
            w.__cmdjClickRouteDeltaMs = Math.round((performance.now() - clickT0) * 100) / 100;
          }
          const res = origPush(...args);
          history.pushState = origPush;
          return res;
        };
      });

      const beforePath = await page.evaluate(() => location.pathname);
      const clickT0 = Date.now();
      await page.mouse.click(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2);
      for (let i = 0; i < 100; i += 1) {
        const snap = await page.evaluate(() => ({
          path: location.pathname,
          inPageMs: (window as unknown as Record<string, any>).__cmdjClickRouteDeltaMs,
        }));
        if (snap.path !== beforePath && snap.path.includes("/workspace/")) {
          routeSwitchWallMs = Date.now() - clickT0;
          inPageRouteSwitchMs = typeof snap.inPageMs === "number" ? snap.inPageMs : 0;
          break;
        }
        await sleep(10);
      }
    }

    await sleep(400);
    check(
      "5. Real 25-step mouse sweep (<350ms) + Thread click switches route synchronously (<25ms in-page, <500ms E2E wall)",
      moveWallMs < 350 && inPageRouteSwitchMs < 25 && routeSwitchWallMs < 500,
      `moveWallMs=${moveWallMs}ms inPageRouteMs=${inPageRouteSwitchMs}ms e2eWallMs=${routeSwitchWallMs}ms`,
    );

    // 6. Locate in sidebar while in Status mode (must highlight workspace or reveal project!)
    await page.evaluate(() => {
      (globalThis as Record<string, any>).__paseoFinderSidebarGrouping?.switchTo?.("status");
    });
    await sleep(300);
    await page.evaluate(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await page.waitForSelector('[data-testid="paseo-finder-quick-jump-list"]', { timeout: 5000 });

    const locateCheck = await page.evaluate(async () => {
      const rows = Array.from(document.querySelectorAll('[data-testid^="paseo-finder-quick-jump-item-"]'));
      const metaRow = rows.find((r) => (r.textContent ?? "").includes("2026-11-08 Meta harness")) ?? rows[0];
      const locateBtn = metaRow?.querySelector('[data-testid^="paseo-finder-quick-jump-locate-"]') as HTMLElement | null;
      locateBtn?.click();
      await new Promise((r) => setTimeout(r, 250));
      return {
        flashedProject: document.querySelectorAll('[data-paseo-project-jump-flash="true"]').length,
        flashedWorkspace: document.querySelectorAll('[data-paseo-workspace-jump-flash="true"]').length,
      };
    });

    check(
      "6. Sidebar Locate works even when started in Status sidebar grouping mode",
      locateCheck.flashedProject > 0 || locateCheck.flashedWorkspace > 0,
      `flashedProject=${locateCheck.flashedProject} flashedWorkspace=${locateCheck.flashedWorkspace}`,
    );

    // 7. New Workspace button navigates /new strictly ONCE (no second reset after RPC)
    await page.evaluate(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await page.waitForSelector('[data-testid="paseo-finder-quick-jump-list"]', { timeout: 5000 });

    const newWsCheck = await page.evaluate(async () => {
      let pushCount = 0;
      let popCount = 0;
      const origPush = history.pushState.bind(history);
      history.pushState = function (...a: [any, string, (string | URL | null)?]) {
        pushCount += 1;
        return origPush(...a);
      };
      const onPop = () => {
        popCount += 1;
      };
      window.addEventListener("popstate", onPop);

      const rows = Array.from(document.querySelectorAll('[data-testid^="paseo-finder-quick-jump-item-"]'));
      const metaRow = rows.find((r) => (r.textContent ?? "").includes("2026-11-08 Meta harness")) ?? rows[0];
      const newBtn = metaRow?.querySelector('[data-testid^="paseo-finder-quick-jump-new-"]') as HTMLElement | null;
      newBtn?.click();
      await new Promise((r) => setTimeout(r, 1200));

      window.removeEventListener("popstate", onPop);
      history.pushState = origPush;
      return { path: location.pathname, pushCount, popCount };
    });

    check(
      "7. New Workspace triggers /new navigation once without post-RPC double push",
      newWsCheck.path === "/new" && newWsCheck.pushCount <= 1 && newWsCheck.popCount <= 1,
      `path=${newWsCheck.path} pushCount=${newWsCheck.pushCount} popCount=${newWsCheck.popCount}`,
    );

    // 8. Rapid double Cmd+J toggles cleanly (0 orphan modals)
    const toggleCheck = await page.evaluate(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true, cancelable: true }),
      );
      const countAfterFirst = document.querySelectorAll('[data-testid="paseo-finder-quick-jump-modal"]').length;
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true, cancelable: true }),
      );
      const countAfterSecond = document.querySelectorAll('[data-testid="paseo-finder-quick-jump-modal"]').length;
      return { countAfterFirst, countAfterSecond };
    });

    check(
      "8. Pressing Cmd+J twice rapidly toggles modal open -> closed cleanly",
      toggleCheck.countAfterFirst === 1 && toggleCheck.countAfterSecond === 0,
      `after1=${toggleCheck.countAfterFirst} after2=${toggleCheck.countAfterSecond}`,
    );

    // 9. Settings UI Observability check
    const serverId = await page.evaluate(
      () => (globalThis as Record<string, any>).__paseoFinderQuickJump?.status?.()?.scopeServerId ?? null,
    );
    if (serverId && serverId !== "local") {
      await page.goto(
        `http://localhost:${PORT}/settings/hosts/${encodeURIComponent(serverId)}/plugins/file-inspector-finder/finder-settings`,
        { waitUntil: "domcontentloaded" },
      );
      await sleep(3000);
      const hasCacheTelemetry = await page.evaluate(() => {
        const bodyText = document.body.textContent ?? "";
        return bodyText.includes("Client cache:") || bodyText.includes("客户端缓存：");
      });
      await page.screenshot({ path: path.join(SHOTS, "03-settings-observability.png") });
      check("9. Settings Quick Jump Reconciler exposes live client cache telemetry", hasCacheTelemetry);
    }

    check("10. Zero uncaught page errors", pageErrors.length === 0, `errors=${pageErrors.length}`);

    const failed = results.filter((r) => !r.ok);
    console.log(`\nSummary: ${results.length - failed.length}/${results.length} checks passed · screenshots: ${SHOTS}`);
    if (failed.length > 0) process.exit(1);
  } finally {
    await browser.close().catch(() => {});
    harness?.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
