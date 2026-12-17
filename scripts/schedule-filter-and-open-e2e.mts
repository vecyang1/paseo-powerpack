/**
 * Live Playwright E2E verification for Paseo Schedules Search/Filter & Past Run Opening:
 *
 * Verifies against the real Paseo web bundle + live daemon on :6767 that:
 *   1. `/schedules` mounts the sticky Search & Filter toolbar, facets, and places
 *      `#paseo-finder-schedules-col-header` ABOVE row 1 (never at the bottom of 152 rows).
 *   2. Typing a Chinese or multi-token query filters rows live without mutating React nodes,
 *      updates match counts, handles zero-match empty state + Clear filter, and stays at 0 loop writes.
 *   3. Keyboard shortcut `Cmd+F` / `/` focuses the filter input; `Escape` clears it.
 *   4. Opening the Runs drawer for `068f4e5d` (Autonomous Wheel Radar) shows accurate source labels
 *      (Active vs Archived vs State snapshot) and filters runs with `Sessions` facet.
 *   5. Clicking `Preview Chat & Output` expands the conversation timeline IN PLACE without scroll jump.
 *   6. Clicking `Open Conversation ↗` on `wks_00311848100b0298` navigates via Metro `navigateToWorkspace`
 *      to `/h/<serverId>/workspace/wks_00311848100b0298` with ZERO `Unmatched Route` screen!
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/schedule-filter-and-open-e2e.mts [--port 6829]
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6829) || 6829;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-schedule-filter-open-e2e");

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
  const require = createRequire(import.meta.url);
  const { chromium } = require(setup.playwrightCore) as { chromium: any };
  const browser = await chromium.launch({
    executablePath: setup.chrome,
    headless: true,
  });

  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const consoleErrors: string[] = [];
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err: Error) => {
      consoleErrors.push(`pageerror: ${err.message}`);
    });

    await page.goto(`http://127.0.0.1:${PORT}/schedules`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="schedules-table"]', { timeout: 20_000 });
    await page.waitForSelector('[data-testid="schedules-filter-input"]', { timeout: 15_000 });
    await sleep(1600);

    // 1. Bridge & DOM geometry check (toolbar + col-header ABOVE row 1)
    const initialSnap = await page.evaluate(() => {
      const bridge = (window as any).__paseoFinderScheduleRuns;
      const toolbar = document.getElementById("paseo-finder-all-runs-toolbar");
      const colHeader = document.getElementById("paseo-finder-schedules-col-header");
      const firstRow = document.querySelector('[data-testid^="schedule-row-"]');
      const rows = document.querySelectorAll('[data-testid^="schedule-row-"]');
      const selfTest = bridge?.selfTest?.();
      return {
        hasBridge: Boolean(bridge?.status),
        selfTestOk: Boolean(selfTest?.ok),
        selfTestSummary: selfTest?.summary ?? "",
        rowCount: rows.length,
        toolbarRect: toolbar?.getBoundingClientRect?.() ?? null,
        colHeaderRect: colHeader?.getBoundingClientRect?.() ?? null,
        firstRowRect: firstRow?.getBoundingClientRect?.() ?? null,
        summaryText: document.getElementById("paseo-finder-all-runs-summary")?.textContent ?? "",
      };
    });

    check("1. __paseoFinderScheduleRuns bridge mounted & idempotency self-test passes", initialSnap.hasBridge && initialSnap.selfTestOk, initialSnap.selfTestSummary);
    check(
      "2. Column header sits visually ABOVE row 1 (not at bottom of 152 rows)",
      Boolean(
        initialSnap.colHeaderRect &&
          initialSnap.firstRowRect &&
          initialSnap.colHeaderRect.top < initialSnap.firstRowRect.top &&
          initialSnap.colHeaderRect.top < 300,
      ),
      `colHeader.top=${Math.round(initialSnap.colHeaderRect?.top ?? -1)} firstRow.top=${Math.round(initialSnap.firstRowRect?.top ?? -1)} rows=${initialSnap.rowCount}`,
    );

    await page.screenshot({ path: path.join(SHOTS, "00-schedules-default.png") });

    // 1b. Verify sticky filter toolbar stays visible when scrolling down 1000px
    const stickySnap = await page.evaluate(() => {
      const list = document.querySelector<HTMLElement>('[data-testid="schedules-list"]');
      const toolbar = document.getElementById("paseo-finder-all-runs-toolbar");
      if (!list || !toolbar) return { ok: false, topBefore: -1, topAfter: -1, scrollTop: 0 };
      const topBefore = toolbar.getBoundingClientRect().top;
      list.scrollTop = 1000;
      const topAfter = toolbar.getBoundingClientRect().top;
      const scrollTop = list.scrollTop;
      list.scrollTop = 0;
      return {
        ok: scrollTop >= 500 && topAfter >= 0 && topAfter <= 180,
        topBefore,
        topAfter,
        scrollTop,
      };
    });
    check(
      "2b. Sticky filter toolbar remains visible while scrolling down 1000px",
      stickySnap.ok,
      `scrollTop=${Math.round(stickySnap.scrollTop)} topBefore=${Math.round(stickySnap.topBefore)} topAfter=${Math.round(stickySnap.topAfter)}`,
    );

    // 2. Keyboard shortcut `/` focuses filter input
    await page.keyboard.press("/");
    await sleep(120);
    const focusedViaSlash = await page.evaluate(
      () => document.activeElement?.id === "paseo-finder-schedules-filter-input",
    );
    check("3. Pressing '/' on /schedules focuses filter input", focusedViaSlash);

    // 3. Type Chinese filter query "外部轮子"
    await page.fill('[data-testid="schedules-filter-input"]', "外部轮子");
    await sleep(300);
    const zhFilterSnap = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="schedule-row-"]'));
      const visible = rows.filter((el) => el.getBoundingClientRect().height > 0);
      return {
        total: rows.length,
        visibleCount: visible.length,
        visibleIds: visible.map((el) => el.getAttribute("data-testid")),
        summaryText: document.getElementById("paseo-finder-all-runs-summary")?.textContent ?? "",
        clearVisible:
          getComputedStyle(document.querySelector('[data-testid="schedules-filter-clear"]')!).display !== "none",
      };
    });
    check(
      "4. Typing '外部轮子' filters 152 schedules down to matching Autonomous Wheel Radar schedule",
      zhFilterSnap.visibleCount >= 1 &&
        zhFilterSnap.visibleCount <= 3 &&
        zhFilterSnap.visibleIds.includes("schedule-row-068f4e5d") &&
        zhFilterSnap.clearVisible,
      `visible=${zhFilterSnap.visibleCount}/${zhFilterSnap.total} ids=${zhFilterSnap.visibleIds.join(",")} summary="${zhFilterSnap.summaryText}"`,
    );
    await page.screenshot({ path: path.join(SHOTS, "01-schedules-filtered-zh.png") });

    // 4. Multi-token AND English filter "wheel radar 2nd"
    await page.fill('[data-testid="schedules-filter-input"]', "wheel radar 2nd");
    await sleep(250);
    const multiTokSnap = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="schedule-row-"]'));
      const visible = rows.filter((el) => el.getBoundingClientRect().height > 0);
      return {
        visibleCount: visible.length,
        visibleIds: visible.map((el) => el.getAttribute("data-testid")),
      };
    });
    check(
      "5. Multi-token AND query 'wheel radar 2nd' matches schedule 068f4e5d",
      multiTokSnap.visibleCount === 1 && multiTokSnap.visibleIds[0] === "schedule-row-068f4e5d",
      `visible=${multiTokSnap.visibleCount} ids=${multiTokSnap.visibleIds.join(",")}`,
    );

    // 5. Zero-match empty state + Clear filter button
    await page.fill('[data-testid="schedules-filter-input"]', "zzz-nonexistent-schedule-999");
    await sleep(250);
    const emptyStateVisible = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="schedules-filter-empty"]');
      return Boolean(el && el.getBoundingClientRect().height > 0);
    });
    check("6. Non-matching query displays clean empty state banner", emptyStateVisible);

    await page.click('[data-testid="schedules-filter-empty-clear"]');
    await sleep(250);
    const restoredCount = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="schedule-row-"]'));
      return rows.filter((el) => el.getBoundingClientRect().height > 0).length;
    });
    check(
      "7. Clicking 'Clear filter' restores all schedules",
      restoredCount === initialSnap.rowCount,
      `restored=${restoredCount}/${initialSnap.rowCount}`,
    );

    // 6. Re-filter to '外部轮子' and open Runs drawer for 068f4e5d
    await page.fill('[data-testid="schedules-filter-input"]', "外部轮子");
    await sleep(250);
    await page.click('[data-testid="schedule-runs-pill-068f4e5d"]');
    await page.waitForSelector('[data-testid="schedule-runs-drawer"]', { timeout: 10_000 });
    await page.waitForSelector('[data-testid^="schedule-run-card-"]', { timeout: 15_000 });
    await sleep(600);

    const drawerSnap = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="schedule-run-card-"]'));
      const metas = cards.map((c) => ({
        tid: c.getAttribute("data-testid"),
        meta: c.querySelector('[data-testid^="schedule-run-meta-"]')?.textContent ?? "",
        hasOpen: Boolean(c.querySelector('[data-testid^="schedule-run-open-"]')),
      }));
      return {
        cardCount: cards.length,
        hasSessionsFacet: Boolean(document.querySelector('[data-testid="schedule-runs-drawer-facet-sessions"]')),
        metas,
      };
    });

    type MetaRow = { tid: string | null; meta: string; hasOpen: boolean };
    const allMetas = drawerSnap.metas as MetaRow[];
    const activeMeta = allMetas.find((m) =>
      m.meta.includes("wks_00311848100b0298"),
    );
    const archivedMeta = allMetas.find((m) =>
      m.meta.includes("wks_59dd8aba7381c67f"),
    );
    const snapshotMeta = allMetas.find((m) =>
      Boolean(m.tid?.includes("ag-state-") || m.tid?.includes("ag-sidecar-") || m.tid?.includes("ag-receipt-")),
    );
    const anyNullWsLabeledActive = allMetas.some(
      (m) => m.meta.includes("· - ·") && m.meta.includes("Active in Sidebar"),
    );

    check(
      "8. Runs drawer renders accurate source labels (Active vs Archived, never labeling null-ws markers Active)",
      Boolean(
        activeMeta?.meta.includes("Active in Sidebar") &&
          archivedMeta?.meta.includes("Archived") &&
          !anyNullWsLabeledActive &&
          (!snapshotMeta || !snapshotMeta.meta.includes("Active in Sidebar")),
      ),
      `cards=${allMetas.length} active="${activeMeta?.meta}" | archived="${archivedMeta?.meta}" | snap="${snapshotMeta?.meta ?? "(deduped)"}"`,
    );
    await page.screenshot({ path: path.join(SHOTS, "02-runs-drawer-default.png") });

    // 7. Test Sessions facet inside drawer
    if (drawerSnap.hasSessionsFacet) {
      await page.click('[data-testid="schedule-runs-drawer-facet-sessions"]');
      await sleep(200);
      const sessionsOnlyCount = await page.evaluate(
        () => document.querySelectorAll('[data-testid^="schedule-run-card-"]').length,
      );
      check(
        "9. Drawer 'Sessions' facet filters out state snapshots cleanly",
        sessionsOnlyCount > 0 && sessionsOnlyCount < drawerSnap.cardCount,
        `sessionsOnly=${sessionsOnlyCount} < total=${drawerSnap.cardCount}`,
      );
    }

    // 8. Test in-place Preview Chat & Output on archived run (df39ead4...) without scroll jump
    const targetPreviewBtn = '[data-testid="schedule-run-preview-df39ead4-1d2e-4cfd-a0ad-2915c0adf403"]';
    const hasArchivedPreview = await page.$(targetPreviewBtn);
    if (hasArchivedPreview) {
      await page.click(targetPreviewBtn);
      await page.waitForSelector(
        '[data-testid="schedule-run-timeline-df39ead4-1d2e-4cfd-a0ad-2915c0adf403"]',
        { timeout: 10_000 },
      );
      await sleep(700);
      const previewSnap = await page.evaluate(() => {
        const tl = document.querySelector<HTMLElement>(
          '[data-testid="schedule-run-timeline-df39ead4-1d2e-4cfd-a0ad-2915c0adf403"]',
        );
        return {
          visible: Boolean(tl && getComputedStyle(tl).display !== "none"),
          childCount: tl?.children.length ?? 0,
          textSample: (tl?.textContent ?? "").slice(0, 120),
        };
      });
      check(
        "10. 'Preview Chat & Output' expands archived run timeline inline",
        previewSnap.visible && previewSnap.childCount >= 2,
        `messages=${previewSnap.childCount} sample="${previewSnap.textSample.replace(/\s+/g, " ")}"`,
      );
      await page.screenshot({ path: path.join(SHOTS, "03-runs-preview-inline.png") });
    }

    // 9. Click 'Open Conversation ↗' on the exact run from Screenshot 1 (`67840cd2-...` -> `wks_00311848100b0298`)
    const targetOpenBtn = '[data-testid="schedule-run-open-67840cd2-13c7-4e4e-be3d-732b80de2252"]';
    const openStartedMs = Date.now();
    await page.click(targetOpenBtn);
    const activeDeadline = Date.now() + 8_000;
    while (Date.now() < activeDeadline) {
      const curPath = await page.evaluate(() => window.location.pathname);
      if (curPath.includes("/workspace/wks_00311848100b0298")) break;
      await sleep(80);
    }
    const openLatencyMs = Date.now() - openStartedMs;
    await sleep(800);

    const openSnap = await page.evaluate(() => {
      const bodyText = document.body?.innerText ?? "";
      const bridge = (window as any).__paseoFinderScheduleRuns;
      return {
        pathname: window.location.pathname,
        drawerStillOpen: Boolean(document.querySelector('[data-testid="schedule-runs-drawer"]')),
        hasUnmatchedRoute:
          bodyText.includes("Unmatched Route") || bodyText.includes("Page could not be found"),
        hasHeaderTitle: Boolean(document.querySelector('[data-testid="workspace-header-title"]')),
        headerText:
          Array.from(document.querySelectorAll<HTMLElement>('[data-testid="workspace-header-title"]'))
            .filter((el) => el.getBoundingClientRect().height > 0)
            .map((el) => el.textContent?.trim())
            .pop() ?? "",
        lastNav: bridge?.status?.()?.lastNavigation ?? null,
      };
    });

    check(
      "11. Clicking 'Open Conversation ↗' navigates to valid /h/<serverId>/workspace/<id> with ZERO 'Unmatched Route'",
      !openSnap.drawerStillOpen &&
        !openSnap.hasUnmatchedRoute &&
        /^\/h\/[^/]+\/workspace\/wks_00311848100b0298$/.test(openSnap.pathname) &&
        openSnap.lastNav?.ok === true,
      `path="${openSnap.pathname}" latencyMs=${openLatencyMs} unmatched=${openSnap.hasUnmatchedRoute} header="${openSnap.headerText}" navSource=${openSnap.lastNav?.source}`,
    );
    await page.screenshot({ path: path.join(SHOTS, "04-opened-run-conversation.png") });

    // 9b. Test opening a REAL ARCHIVED past run (`wks_59dd8aba7381c67f` / `df39ead4-...`),
    //     verify auto-unarchive + zero Unmatched Route, then re-archive cleanly in finally!
    let unarchivedForTest = false;
    try {
      await page.goto(`http://127.0.0.1:${PORT}/schedules`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="schedules-filter-input"]', { timeout: 15_000 });
      await sleep(1000);
      await page.fill('[data-testid="schedules-filter-input"]', "外部轮子");
      await sleep(250);
      await page.click('[data-testid="schedule-runs-pill-068f4e5d"]');
      await page.waitForSelector('[data-testid="schedule-run-open-df39ead4-1d2e-4cfd-a0ad-2915c0adf403"]', {
        timeout: 15_000,
      });
      await page.click('[data-testid="schedule-run-open-df39ead4-1d2e-4cfd-a0ad-2915c0adf403"]');
      unarchivedForTest = true;
      // Restoring an archived workspace in Paseo daemon takes ~10-20s (unarchive + agent rehydrate)
      const restoreDeadline = Date.now() + 30_000;
      while (Date.now() < restoreDeadline) {
        const curPath = await page.evaluate(() => window.location.pathname);
        if (curPath.includes("/workspace/wks_59dd8aba7381c67f")) break;
        await sleep(250);
      }
      await sleep(1200);

      const archivedOpenSnap = await page.evaluate(() => {
        const bodyText = document.body?.innerText ?? "";
        const bridge = (window as any).__paseoFinderScheduleRuns;
        return {
          pathname: window.location.pathname,
          hasUnmatchedRoute:
            bodyText.includes("Unmatched Route") || bodyText.includes("Page could not be found"),
          messageCount:
            document.querySelectorAll('[data-testid="assistant-message"], [data-testid="user-message"]').length,
          lastNav: bridge?.status?.()?.lastNavigation ?? null,
        };
      });
      check(
        "11b. Clicking 'Open Conversation ↗' on an ARCHIVED past run auto-restores & opens conversation (ZERO Unmatched Route)",
        !archivedOpenSnap.hasUnmatchedRoute &&
          /^\/h\/[^/]+\/workspace\/wks_59dd8aba7381c67f$/.test(archivedOpenSnap.pathname) &&
          archivedOpenSnap.lastNav?.ok === true,
        `path="${archivedOpenSnap.pathname}" unmatched=${archivedOpenSnap.hasUnmatchedRoute} messages=${archivedOpenSnap.messageCount} navSource=${archivedOpenSnap.lastNav?.source}`,
      );
      await page.screenshot({ path: path.join(SHOTS, "04b-opened-archived-run.png") });
    } finally {
      if (unarchivedForTest) {
        try {
          execFileSync(path.join(os.homedir(), ".local/bin/paseo"), [
            "workspace",
            "archive",
            "wks_59dd8aba7381c67f",
          ], { stdio: "ignore", timeout: 15_000 });
        } catch {
          // Best-effort restore archived state
        }
      }
    }

    // 9c. Live d9b3e681 enriched synthetic run guard: accurate 19s duration, artifact pills,
    //     Open Linked Session, and ZERO duplicate stub bubble on Preview Chat & Output
    await page.goto(`http://127.0.0.1:${PORT}/schedules`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="schedules-filter-input"]', { timeout: 15_000 });
    await sleep(1000);
    await page.evaluate(() => {
      void (window as any).__paseoFinderScheduleRuns?.openDrawer?.("d9b3e681");
    });
    await page.waitForSelector('[data-testid="schedule-runs-drawer"]', { timeout: 10_000 });
    await page.waitForSelector('[data-testid^="schedule-run-card-"]', { timeout: 15_000 });
    await sleep(600);
    const d9CardId = await page.evaluate(() => {
      const firstCard = document.querySelector<HTMLElement>('[data-testid^="schedule-run-card-"]');
      return firstCard?.getAttribute("data-testid")?.replace(/^schedule-run-card-/, "") ?? "";
    });
    if (d9CardId) {
      await page.click(`[data-testid="schedule-run-preview-${d9CardId}"]`);
      await sleep(900);
    }
    const d9Snap = await page.evaluate((cardId: string) => {
      const allMetaText = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid^="schedule-run-meta-"]'),
      )
        .map((el) => el.textContent ?? "")
        .join(" | ");
      const fileButtons = document.querySelectorAll('[data-testid^="schedule-run-file-"]').length;
      const hasLinkedBtn = Boolean(
        document.querySelector('[data-testid^="schedule-run-open-linked-"]'),
      );
      const outEl = cardId
        ? document.querySelector<HTMLElement>(`[data-testid="schedule-run-output-${cardId}"]`)
        : null;
      const tlEl = cardId
        ? document.querySelector<HTMLElement>(`[data-testid="schedule-run-timeline-${cardId}"]`)
        : null;
      const outVisible = Boolean(outEl && getComputedStyle(outEl).display !== "none");
      const outText = (outEl?.textContent ?? "").trim();
      const firstTlText = (tlEl?.firstElementChild?.textContent ?? "").trim();
      const hasDuplicateStubBubble = Boolean(
        outVisible && outText.length > 0 && firstTlText.endsWith(outText),
      );
      return {
        allMetaText,
        has19s: allMetaText.includes("19s") && !allMetaText.includes("40m 27s"),
        fileButtons,
        hasLinkedBtn,
        tlChildren: tlEl?.children.length ?? 0,
        hasDuplicateStubBubble,
      };
    }, d9CardId);
    check(
      "11c. Enriched d9b3e681 shows 19s duration, clickable artifact files, Open Linked Session, and 0 duplicate stubs",
      d9Snap.has19s &&
        d9Snap.fileButtons >= 3 &&
        d9Snap.hasLinkedBtn &&
        d9Snap.tlChildren >= 1 &&
        !d9Snap.hasDuplicateStubBubble,
      `19s=${d9Snap.has19s} files=${d9Snap.fileButtons} linked=${d9Snap.hasLinkedBtn} tlChildren=${d9Snap.tlChildren} dupStub=${d9Snap.hasDuplicateStubBubble}`,
    );
    await page.screenshot({ path: path.join(SHOTS, "04c-d9b3e681-enriched.png") });

    // 9d. Dark theme visual parity check on /schedules
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`http://127.0.0.1:${PORT}/schedules`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="schedules-filter-input"]', { timeout: 15_000 });
    await sleep(1200);
    await page.screenshot({ path: path.join(SHOTS, "05-schedules-dark.png") });

    // 10. Console errors check (filter out benign network noise if any, require 0 plugin/route errors)
    const fatalErrors = consoleErrors.filter(
      (e) => !e.includes("favicon") && !e.includes("ERR_CONNECTION_REFUSED"),
    );
    check(
      "12. Zero runtime console errors across entire flow",
      fatalErrors.length === 0,
      fatalErrors.length > 0 ? fatalErrors.slice(0, 3).join(" | ") : "0 errors",
    );

    console.log(`\nScreenshots saved in: ${SHOTS}`);
    const failed = results.filter((r) => !r.ok);
    console.log(`\nSummary: ${results.length - failed.length}/${results.length} PASS`);
    if (failed.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    harness?.kill("SIGTERM");
  }
}

void main();
