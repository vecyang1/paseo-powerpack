/**
 * Live end-to-end verification of Daemon Log Retention & Archive Reconciler
 * (`LogRetentionSettingsSection` + `finder.manage_log_retention` RPC) against Paseo's
 * real web bundle and live :6767 daemon across Desktop and Mobile viewports.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6841) || 6841;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-log-retention-e2e");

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

  const consoleErrors: string[] = [];
  let page: any = null;

  try {
    page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    page.on("pageerror", (err: Error) => consoleErrors.push(err.message));

    await page.goto(`http://localhost:${PORT}/settings/general`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="settings-host-section-host"]', {
      timeout: 45_000,
    });
    await sleep(1200);
    await page.click('[data-testid="settings-host-section-host"]');
    await sleep(1400);
    const serverId =
      String(page.url()).split("/settings/hosts/")[1]?.split("/")[0] ?? "";
    check("resolved active Paseo host serverId", Boolean(serverId), serverId);

    await page.evaluate((sid: string) => {
      history.pushState(
        {},
        "",
        `/settings/hosts/${sid}/plugins/file-inspector-finder/finder-settings`,
      );
      dispatchEvent(new PopStateEvent("popstate"));
    }, serverId);

    await page.waitForSelector('[data-testid="log-retention-settings-card"]', {
      timeout: 30_000,
    });
    await page.waitForSelector('[data-testid="log-retention-hygiene-summary"]', {
      timeout: 15_000,
    });
    await sleep(1000);

    await page.evaluate(() => {
      const el = document.querySelector(
        '[data-testid="log-retention-settings-card"]',
      );
      el?.scrollIntoView({ behavior: "instant", block: "center" });
    });
    await sleep(400);

    const summaryText: string = await page.$eval(
      '[data-testid="log-retention-live-summary"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "settings card displays live 10m x 16 native ring and 512 MB cap",
      summaryText.includes("10m") &&
        summaryText.includes("16") &&
        summaryText.includes("512 MB"),
      summaryText,
    );

    const hygieneText: string = await page.$eval(
      '[data-testid="log-retention-hygiene-summary"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "hygiene summary confirms legacy destructive script is clean",
      hygieneText.includes("clean") || hygieneText.includes("无残留"),
      hygieneText,
    );

    // Click Dry-Run Check button (`能试`)
    await page.click('[data-testid="log-retention-dry-run-btn"]');
    await sleep(1500);

    const desktopShot = path.join(SHOTS, "01-desktop-log-retention-card.png");
    await page.screenshot({ path: desktopShot });

    // Check mobile 390x844 viewport zero horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('[data-testid="log-retention-hygiene-summary"]', {
      timeout: 15_000,
    });
    await sleep(400);
    await page.evaluate(() => {
      const el = document.querySelector(
        '[data-testid="log-retention-settings-card"]',
      );
      el?.scrollIntoView({ behavior: "instant", block: "center" });
    });
    await sleep(400);
    const overflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }));
    check(
      "mobile 390px viewport has zero horizontal overflow",
      overflow.scrollW <= overflow.innerW + 1,
      `scrollW=${overflow.scrollW} innerW=${overflow.innerW}`,
    );
    const mobileShot = path.join(SHOTS, "02-mobile-log-retention-card.png");
    await page.screenshot({ path: mobileShot });

    check(
      "zero browser page errors",
      consoleErrors.length === 0,
      consoleErrors.join("; "),
    );
    console.log(`Screenshots saved to: ${SHOTS}`);
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close().catch(() => {});
    harness?.kill();
  }

  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    process.exit(1);
  }
}

void main();
