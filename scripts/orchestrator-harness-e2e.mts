/**
 * Live end-to-end verification of `OrchestratorHarnessSettingsSection`
 * (Read / Test / Tune) against Paseo's real web bundle and live :6767 daemon.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6837) || 6837;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-orchestrator-harness-e2e");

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

    await page.waitForSelector('[data-testid="orchestrator-harness-settings-card"]', {
      timeout: 30_000,
    });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="orchestrator-harness-route-summary"]');
        const txt = (el?.textContent || "").trim();
        return txt.length > 0 && !txt.includes("loading") && !txt.includes("读取中");
      },
      null,
      { timeout: 20_000 },
    );

    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="orchestrator-harness-settings-card"]');
      el?.scrollIntoView({ behavior: "instant", block: "center" });
    });
    await sleep(400);

    const routeText: string = await page.$eval(
      '[data-testid="orchestrator-harness-route-summary"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "card displays active native route and enabled launcher passthrough",
      (routeText.includes("Native plan-execute") || routeText.includes("原生双模型编排")) &&
        (routeText.includes("enabled") || routeText.includes("已启用")),
      routeText,
    );

    const authText: string = await page.$eval(
      '[data-testid="orchestrator-harness-auth-summary"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "card displays native OAuth email and ULTRA tier",
      authText.includes("@") && authText.includes("ULTRA"),
      authText,
    );

    const auditText: string = await page.$eval(
      '[data-testid="orchestrator-harness-audit-summary"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "card displays recent orchestrator session audit counts",
      auditText.length > 0 && /\d/.test(auditText),
      auditText,
    );

    // Click live 0-token probe button ("Verify Native Route")
    await page.click('[data-testid="orchestrator-harness-probe-btn"]');
    await page.waitForSelector('[data-testid="orchestrator-harness-probe-result"]', {
      timeout: 35_000,
    });
    const probeText: string = await page.$eval(
      '[data-testid="orchestrator-harness-probe-result"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "live 0-token native route probe button passes in UI",
      probeText.includes("PASS") || probeText.includes("通过"),
      probeText,
    );

    await page.screenshot({
      path: path.join(SHOTS, "orchestrator-harness-settings.png"),
      fullPage: false,
    });

    check("zero uncaught page errors", consoleErrors.length === 0, consoleErrors.join("; "));
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close().catch(() => {});
    const stopFn = (harness as unknown as { stop?: () => Promise<void> } | null)?.stop;
    if (typeof stopFn === "function") {
      await stopFn.call(harness).catch(() => {});
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
