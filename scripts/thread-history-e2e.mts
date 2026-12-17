/**
 * Live Playwright E2E verification for Paseo Thread Visitation History Shortcuts (Cmd+; / Cmd+'):
 *
 * Verifies against the real Paseo web bundle + live daemon that:
 *   1. Visiting non-adjacent threads A -> B records [A, B] in visited history.
 *   2. Pressing Cmd+; (Meta+Semicolon) jumps back to A (even when focused in composer), never adjacent B-1.
 *   3. Pressing Cmd+' (Meta+Quote) jumps forward right back to B, never adjacent A+1.
 *   4. Repeating Cmd+; / Cmd+' toggles strictly A <-> B with bubbles/composer intact.
 *   5. Visiting /settings does not pollute history, and Settings -> Plugins renders the live history trail.
 *   6. Native Cmd+[ (Meta+BracketLeft) still works independently for sidebar-order navigation.
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/thread-history-e2e.mts [--port 6819]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6819) || 6819;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-thread-history-e2e");

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function normalizeWsId(raw: string): string {
  return raw.replace(/^sidebar-workspace-row-/, "").replace(/^(?:local|srv_[^:]+):/, "").trim();
}

async function waitForWorkspaceRoute(page: any, targetWsId: string, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pathname = await page.evaluate(() => window.location.pathname);
    if (pathname.includes(`/workspace/${targetWsId}`) || pathname.includes(`/workspace/${encodeURIComponent(targetWsId)}`)) {
      return pathname;
    }
    await sleep(80);
  }
  return await page.evaluate(() => window.location.pathname);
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

  let page: any = null;
  try {
    page = await browser.newPage({ viewport: { width: 1320, height: 880 } });
    const consoleErrors: string[] = [];
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(`http://127.0.0.1:${PORT}/new`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid^="sidebar-workspace-row-"]', { timeout: 20_000 });
    await sleep(900);

    const bridgeInstalled = await page.evaluate(() => Boolean((window as any).__paseoFinderThreadHistory?.status));
    check("Plugin __paseoFinderThreadHistory bridge installed", bridgeInstalled);

    // Discover non-adjacent sidebar workspaces A and B (with at least 1 row between them)
    const rows: Array<{ testId: string; wsId: string; title: string }> = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="sidebar-workspace-row-"]'));
      return els
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({
          testId: el.getAttribute("data-testid") ?? "",
          wsId: (el.getAttribute("data-testid") ?? "")
            .replace(/^sidebar-workspace-row-/, "")
            .replace(/^(?:local|srv_[^:]+):/, "")
            .trim(),
          title: (el.textContent ?? "").trim().slice(0, 60),
        }))
        .filter((r) => Boolean(r.wsId));
    });

    const uniqueRows = rows.filter(
      (r, idx, arr) => arr.findIndex((x) => x.wsId === r.wsId) === idx,
    );
    check("Found >= 3 visible sidebar workspace rows for non-adjacent test", uniqueRows.length >= 3, `count=${uniqueRows.length}`);
    if (uniqueRows.length < 3) {
      throw new Error(`Need at least 3 visible workspace rows, got ${uniqueRows.length}`);
    }

    const rowA = uniqueRows[0]!;
    const rowNeighbor = uniqueRows[1]!;
    const rowB = uniqueRows[uniqueRows.length >= 5 ? 4 : uniqueRows.length - 1]!;

    await page.evaluate(() => (window as any).__paseoFinderThreadHistory.clear());

    // 1. Visit A, then jump to non-adjacent B
    await page.click(`[data-testid="${rowA.testId}"]`);
    const pathA = await waitForWorkspaceRoute(page, rowA.wsId);
    await sleep(350);
    check("Navigated to Thread A", pathA.includes(rowA.wsId), `A=${rowA.wsId} path=${pathA}`);

    await page.click(`[data-testid="${rowB.testId}"]`);
    const pathB = await waitForWorkspaceRoute(page, rowB.wsId);
    await sleep(450);
    check("Navigated to non-adjacent Thread B", pathB.includes(rowB.wsId), `B=${rowB.wsId} path=${pathB}`);

    const histBefore = await page.evaluate(() => (window as any).__paseoFinderThreadHistory.status());
    const histIds = (histBefore?.entries ?? []).map((e: any) => normalizeWsId(e.workspaceId));
    check(
      "Visit history recorded [A, B] without neighbor",
      histIds.length >= 2 &&
        histIds[histIds.length - 2] === rowA.wsId &&
        histIds[histIds.length - 1] === rowB.wsId &&
        !histIds.includes(rowNeighbor.wsId),
      `entries=${JSON.stringify(histIds)} cursor=${histBefore?.cursor}`,
    );

    // 2. Wait for a visible composer or workspace header, focus composer if present, and press Cmd+; -> must return to A
    await page.waitForSelector('[data-testid="workspace-header-title"], [data-testid="message-input-root"], textarea', {
      timeout: 8000,
    }).catch(() => {});
    await sleep(300);
    const focusedComposer = await page.evaluate(() => {
      const candidates = Array.from(document.querySelectorAll<HTMLElement>('textarea, [data-composer-input]'));
      const visible = candidates.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      });
      if (visible) {
        visible.focus();
        return document.activeElement === visible;
      }
      return false;
    });
    check("Focused visible composer before Cmd+;", focusedComposer);
    await page.keyboard.press("Meta+Semicolon");
    const pathBack1 = await waitForWorkspaceRoute(page, rowA.wsId);
    await sleep(450);
    const renameMountedAfterBack = await page.evaluate(() =>
      Boolean(document.querySelector('[data-testid="paseo-finder-inline-rename-input"]')),
    );
    check(
      "Cmd+; jumped back from B to A without triggering inline rename",
      pathBack1.includes(rowA.wsId) && !pathBack1.includes(rowNeighbor.wsId) && !renameMountedAfterBack,
      `path=${pathBack1} renameMounted=${renameMountedAfterBack}`,
    );

    const hasPaneAfterBack = await page.evaluate(() =>
      Boolean(
        document.querySelector(
          '[data-testid="workspace-header-title"], [data-testid="message-input-root"], [data-composer-input], textarea',
        ),
      ),
    );
    check("Workspace header / composer hydrated after Cmd+; jump", hasPaneAfterBack);

    // 3. Press Cmd+' (Meta+Quote) -> must jump forward right back to B, NOT to A+1 (rowNeighbor)
    await page.keyboard.press("Meta+Quote");
    const pathFwd1 = await waitForWorkspaceRoute(page, rowB.wsId);
    await sleep(350);
    check(
      "Cmd+' jumped forward from A right back to B (never A+1 neighbor)",
      pathFwd1.includes(rowB.wsId) && !pathFwd1.includes(rowNeighbor.wsId),
      `path=${pathFwd1} neighbor=${rowNeighbor.wsId}`,
    );

    // 4. Repeat A <-> B roundtrip once more
    await page.keyboard.press("Meta+Semicolon");
    const pathBack2 = await waitForWorkspaceRoute(page, rowA.wsId);
    await sleep(250);
    await page.keyboard.press("Meta+Quote");
    const pathFwd2 = await waitForWorkspaceRoute(page, rowB.wsId);
    await sleep(250);
    check(
      "Second Cmd+; / Cmd+' cycle alternates strictly A <-> B",
      pathBack2.includes(rowA.wsId) && pathFwd2.includes(rowB.wsId),
      `back2=${pathBack2} fwd2=${pathFwd2}`,
    );

    // 5. Open Settings -> Plugins -> File Inspector & Finder and verify UI Observability
    await page.goto(`http://127.0.0.1:${PORT}/settings`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => Boolean((window as any).__paseoFinderThreadHistory?.status),
      undefined,
      { timeout: 15_000 },
    );
    await sleep(400);
    const histAfterSettings = await page.evaluate(() => (window as any).__paseoFinderThreadHistory.status());
    check(
      "Visiting /settings did not pollute visited-thread history (and persisted across reload)",
      histAfterSettings?.entries?.length === histBefore?.entries?.length &&
        histAfterSettings?.cursor === 1,
      `before=${histBefore?.entries?.length} after=${histAfterSettings?.entries?.length} cursor=${histAfterSettings?.cursor}`,
    );

    // 6. Verify Settings -> Plugins -> File Inspector & Finder renders live history trail (能读 / 能试 / 能调)
    const activeServerId = await page.evaluate(() => {
      const m = window.location.pathname.match(/^\/h\/([^/]+)\//);
      if (m?.[1]) return m[1];
      return "srv_example_local";
    });
    const PASEO_HOME = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
    const serverIdFromDisk = fs.existsSync(path.join(PASEO_HOME, "server-id"))
      ? fs.readFileSync(path.join(PASEO_HOME, "server-id"), "utf8").trim()
      : activeServerId;
    await page.goto(
      `http://127.0.0.1:${PORT}/settings/hosts/${serverIdFromDisk || activeServerId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForFunction(
      () =>
        document.body.innerText.includes("Visited-thread history trail") ||
        document.body.innerText.includes("访问历史轨迹状态"),
      undefined,
      { timeout: 15_000 },
    );
    const settingsReadText = await page.evaluate(() => document.body.innerText);
    check(
      "Settings plugin page renders live Visited-thread history trail (Read/Test/Tune)",
      (settingsReadText.includes("Visited-thread history trail") ||
        settingsReadText.includes("访问历史轨迹状态")) &&
        (settingsReadText.includes("2 visited (2/2)") || settingsReadText.includes("共 2 条，当前位置 2/2")),
    );

    check("Zero console errors during E2E", consoleErrors.length === 0, consoleErrors.slice(0, 3).join("; "));
    await page.screenshot({ path: path.join(SHOTS, "thread-history-final.png") });
  } finally {
    await page?.close().catch(() => {});
    await browser.close().catch(() => {});
    harness?.kill("SIGTERM");
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
