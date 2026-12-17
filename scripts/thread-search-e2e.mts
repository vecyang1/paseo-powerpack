/**
 * Live Playwright E2E check for Paseo Command Center Deep Past, Archived & Cloud Thread Search
 * (`file-inspector-finder` / `paseo-powerpack`, T-173 / D-116).
 *
 * Verifies against the real Paseo web app & live reloaded plugin:
 * 1. Opening `⌘K` and typing `140w` surfaces body-matched active Paseo threads
 *    (`wks_a790a856342b4c32` "d 看一下咸鱼实惠的 这个颜色 cli" and
 *     `wks_ba53f1b017ebfb60` "今天摔了一下，摔坏了...") ABOVE scattered URL subsequence rows
 *    (`https://x.com/mingzi206/...`), plus external IDE/cloud hits under "Past & Cloud Threads".
 * 2. Opening the interactive Deep Thread Search Panel via `__paseoFinderThreadSearch.openDrawer("140w")`
 *    renders scope filters and matched rows with zero console pageerrors.
 * 3. Opening `Settings -> Plugins -> File Inspector & Finder` renders the
 *    `thread-search-settings-card` (`能读 / 能试 / 能调`), live index stats, and interactive
 *    `Test Search` results.
 *
 * Run:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/thread-search-e2e.mts --port 6831
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6831) || 6831;
const QUERY = argValue("--query") ?? "140w";
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-thread-search-e2e");
const PASEO_HOME = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");

type Page = any;
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function run(page: Page, shots: string): Promise<void> {
  const pageErrors: string[] = [];
  page.on("pageerror", (err: Error) => pageErrors.push(err.message));

  const server = argValue("--server") ?? fs.readFileSync(path.join(PASEO_HOME, "server-id"), "utf8").trim();
  check("server id resolved", /^srv_/.test(server), server);

  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 60_000 });
  await sleep(3000);

  // Verify hook installed
  const rtBefore = await page.evaluate(() => (globalThis as any).__paseoFinderThreadSearch?.status?.() ?? null);
  check("thread search hook installed on window", Boolean(rtBefore?.installed), JSON.stringify(rtBefore));

  // 1. Open Cmd+K and type "140w"
  await page.keyboard.press("Meta+k");
  await page.waitForSelector('[data-testid="command-center-panel"]', { timeout: 15_000 });
  await page.keyboard.type(QUERY, { delay: 30 });

  // Wait for deep search to resolve and render inside Command Center
  await page
    .waitForFunction(
      (q: string) => {
        const st = (globalThis as any).__paseoFinderThreadSearch?.status?.();
        return Boolean(st && st.lastQuery?.toLowerCase() === q.toLowerCase() && st.lastHitCount > 0);
      },
      QUERY,
      { timeout: 15_000 },
    )
    .catch(() => {});
  await sleep(800);

  await page.screenshot({ path: path.join(shots, "01-cmdk-140w-results.png") });

  const cmdkRead = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="command-center-panel"]');
    const rows = Array.from(panel?.querySelectorAll('[data-testid^="command-center-workspace-"]') ?? []);
    const items = rows.map((el) => ({
      testId: el.getAttribute("data-testid") ?? "",
      text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
    }));
    const fullText = (panel?.textContent ?? "").replace(/\s+/g, " ").trim();
    const status = (globalThis as any).__paseoFinderThreadSearch?.status?.() ?? null;
    return { items, fullText, status };
  });

  const idxCharger = cmdkRead.items.findIndex(
    (r: { text: string; testId: string }) =>
      r.testId.includes("wks_a790a856342b4c32") || r.text.includes("看一下咸鱼实惠的"),
  );
  const idxWarranty = cmdkRead.items.findIndex(
    (r: { text: string; testId: string }) =>
      r.testId.includes("wks_ba53f1b017ebfb60") || r.text.includes("今天摔了一下"),
  );
  const idxNoiseUrl = cmdkRead.items.findIndex((r: { text: string }) =>
    r.text.includes("https://x.com/mingzi206"),
  );
  const hasIdeOrCloudSection =
    cmdkRead.fullText.includes("Past & Cloud Threads") ||
    cmdkRead.fullText.includes("历史与云端会话") ||
    cmdkRead.fullText.includes("100w 或者140w");

  check(
    "Cmd+K `140w`: surfaces active body-matched Xianyu 140W thread",
    idxCharger >= 0,
    `idx=${idxCharger}, totalRows=${cmdkRead.items.length}`,
  );
  check(
    "Cmd+K `140w`: surfaces Turn-1 body-matched Warranty 140W thread",
    idxWarranty >= 0,
    `idx=${idxWarranty}`,
  );
  check(
    "Cmd+K `140w`: real body matches rank strictly above scattered URL noise",
    idxCharger >= 0 && (idxNoiseUrl === -1 || idxCharger < idxNoiseUrl),
    `chargerIdx=${idxCharger}, noiseUrlIdx=${idxNoiseUrl}, demoted=${cmdkRead.status?.lastDemotedUrlRows}`,
  );
  check(
    "Cmd+K `140w`: surfaces Past & Cloud Threads section (IDE / Cloud / Archive)",
    hasIdeOrCloudSection,
    `externalInjected=${cmdkRead.status?.lastExternalInjected}`,
  );
  check(
    "Cmd+K `140w`: runtime hook reports archivedSearchHooked=true and non-zero hits",
    Boolean(cmdkRead.status?.archivedSearchHooked && cmdkRead.status?.lastHitCount > 0),
    JSON.stringify({
      hooked: cmdkRead.status?.archivedSearchHooked,
      hits: cmdkRead.status?.lastHitCount,
      elapsedMs: cmdkRead.status?.lastElapsedMs,
    }),
  );

  await page.keyboard.press("Escape");
  await sleep(300);

  // 2. Open interactive Deep Thread Search Modal and verify scope pills & hits
  await page.evaluate((q: string) => (globalThis as any).__paseoFinderThreadSearch?.openDrawer?.(q), QUERY);
  await page.waitForSelector('[data-testid="paseo-finder-thread-search-modal"]', { timeout: 10_000 });
  await page.waitForSelector('[data-testid="paseo-finder-thread-hit-0"]', { timeout: 10_000 });
  await sleep(400);
  await page.screenshot({ path: path.join(shots, "02-deep-search-modal.png") });

  const modalHitCount = await page.evaluate(
    () => document.querySelectorAll('[data-testid^="paseo-finder-thread-hit-"]').length,
  );
  check("Deep Search Modal renders live hits for `140w`", modalHitCount >= 2, `hits=${modalHitCount}`);

  // Test Escape closes modal cleanly
  await page.keyboard.press("Escape");
  await sleep(250);
  const modalClosed = await page.evaluate(
    () => !document.querySelector('[data-testid="paseo-finder-thread-search-modal"]'),
  );
  check("Deep Search Modal closes cleanly on Escape", modalClosed);

  // 3. Navigate to Settings -> Plugins -> File Inspector & Finder -> Thread Search card
  await page.goto(
    `http://localhost:${PORT}/settings/hosts/${server}/plugins/file-inspector-finder/finder-settings`,
    { waitUntil: "domcontentloaded" },
  );
  const cardVisible = await page
    .waitForSelector('[data-testid="thread-search-settings-card"]', { timeout: 45_000 })
    .then(() => true, () => false);
  check("Settings renders Thread Search observability card", cardVisible);

  if (cardVisible) {
    await page.locator('[data-testid="thread-search-settings-card"]').scrollIntoViewIfNeeded();
    await sleep(600);
    await page.locator('[data-testid="thread-search-probe-btn"]').click();
    await page
      .waitForSelector('[data-testid="thread-search-probe-summary"]', { timeout: 12_000 })
      .catch(() => {});
    await sleep(500);
    await page.screenshot({ path: path.join(shots, "03-settings-thread-search-card.png") });

    const settingsInfo = await page.evaluate(() => ({
      summary: document.querySelector('[data-testid="thread-search-live-summary"]')?.textContent ?? "",
      probeSummary: document.querySelector('[data-testid="thread-search-probe-summary"]')?.textContent ?? "",
      probeHits: document.querySelectorAll('[data-testid^="thread-search-probe-hit-"]').length,
    }));
    check(
      "Settings card shows real active + archived counts and live probe hits",
      settingsInfo.probeHits >= 2 && /\d+/.test(settingsInfo.summary),
      JSON.stringify(settingsInfo),
    );
  }

  check("Zero unhandled page errors during E2E", pageErrors.length === 0, pageErrors.join("; "));
}

const setup = resolveHarnessSetup();
if (!setup) process.exit(3);
fs.mkdirSync(SHOTS, { recursive: true });
const harness = await ensureHarness(PORT);
const { chromium } = createRequire(import.meta.url)(setup.playwrightCore);
const browser = await chromium.launch({ executablePath: setup.chrome, headless: true });
try {
  await run(await browser.newPage({ viewport: { width: 1440, height: 900 } }), SHOTS);
} catch (error) {
  check("run without exception", false, String(error).slice(0, 300));
} finally {
  await browser.close();
  harness?.kill();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed · screenshots: ${SHOTS}`);
process.exit(failed ? 1 : 0);
