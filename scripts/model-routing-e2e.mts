/**
 * Live end-to-end verification of Default Model & Autonomous Task Routing
 * (`ModelRoutingSettingsSection` + `openModelRoutingDrawer`) against Paseo's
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
const PORT = Number(argValue("--port") || 6829) || 6829;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-model-routing-e2e");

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

    await page.waitForSelector('[data-testid="model-routing-settings-card"]', {
      timeout: 30_000,
    });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="model-routing-live-summary"]');
        const txt = (el?.textContent || "").trim();
        return txt.length > 0 && !txt.includes("loading") && !txt.includes("读取中");
      },
      null,
      { timeout: 15_000 },
    );

    await page.evaluate(() => {
      const el = document.querySelector(
        '[data-testid="model-routing-settings-card"]',
      );
      el?.scrollIntoView({ behavior: "instant", block: "center" });
    });
    await sleep(400);

    const summaryText: string = await page.$eval(
      '[data-testid="model-routing-live-summary"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "settings card displays live Gemini 4 Hydrogen (High) route",
      summaryText.includes("Gemini 4 Hydrogen (High)"),
      summaryText,
    );

    const desktopSettingsShot = path.join(SHOTS, "01-desktop-settings-card.png");
    await page.screenshot({ path: desktopSettingsShot });

    // Trigger live simulation button
    await page.click('[data-testid="model-routing-sim-bugfix-btn"]');
    await page.waitForSelector('[data-testid="model-routing-sim-output"]', {
      timeout: 15_000,
    });
    const simText: string = await page.$eval(
      '[data-testid="model-routing-sim-output"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "live route simulation resolves antigravity/gemini-4-hydrogen-high + workspace dedup",
      simText.includes("antigravity/gemini-4-hydrogen-high") &&
        simText.includes("30m"),
      simText,
    );

    // Open interactive Model Routing Drawer on Desktop
    await page.click('[data-testid="model-routing-open-drawer-btn"]');
    await page.waitForSelector('[data-testid="model-routing-drawer"]', {
      timeout: 10_000,
    });
    await page.waitForSelector('[data-testid="model-routing-resolved-bug_fix"]', {
      timeout: 15_000,
    });
    await sleep(500);

    const drawerCheck = await page.evaluate(() => {
      const bugBadge =
        document.querySelector('[data-testid="model-routing-resolved-bug_fix"]')
          ?.textContent || "";
      const cadBadge =
        document.querySelector('[data-testid="model-routing-resolved-cadence"]')
          ?.textContent || "";
      const syncBtn = document.querySelector(
        '[data-testid="model-routing-sync-btn"]',
      ) as HTMLElement | null;
      const syncHeight = syncBtn ? syncBtn.getBoundingClientRect().height : 0;
      return { bugBadge, cadBadge, syncHeight };
    });
    check(
      "desktop routing drawer renders all lanes with >=44px touch targets",
      drawerCheck.bugBadge.includes("Gemini 4 Hydrogen") &&
        drawerCheck.cadBadge.includes("Gemini 4 Hydrogen") &&
        drawerCheck.syncHeight >= 44,
      JSON.stringify(drawerCheck),
    );

    const desktopDrawerShot = path.join(SHOTS, "02-desktop-routing-drawer.png");
    await page.screenshot({ path: desktopDrawerShot });

    // Resize to Mobile viewport (390x844) and verify responsive layout & zero overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    const mobileMetrics = await page.evaluate(() => {
      const dialog = document.querySelector(".pf-mr-dialog") as HTMLElement | null;
      const sel = document.querySelector(
        '[data-testid="model-routing-select-bug_fix"]',
      ) as HTMLElement | null;
      if (!dialog || !sel) return null;
      const dRect = dialog.getBoundingClientRect();
      const sRect = sel.getBoundingClientRect();
      return {
        dialogWidth: Math.round(dRect.width),
        viewportWidth: window.innerWidth,
        fitsViewport: dRect.right <= window.innerWidth + 1 && dRect.left >= -1,
        selectHeight: Math.round(sRect.height),
      };
    });
    check(
      "mobile 390x844 drawer fits viewport cleanly with >=44px select controls",
      Boolean(
        mobileMetrics &&
          mobileMetrics.fitsViewport &&
          mobileMetrics.selectHeight >= 44,
      ),
      JSON.stringify(mobileMetrics),
    );

    const mobileDrawerShot = path.join(SHOTS, "03-mobile-routing-drawer.png");
    await page.screenshot({ path: mobileDrawerShot });

    check("zero unhandled page runtime errors", consoleErrors.length === 0, consoleErrors.join("; "));
  } finally {
    await browser.close().catch(() => {});
    harness?.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nScreenshots saved to: ${SHOTS}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
