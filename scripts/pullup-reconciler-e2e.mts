/**
 * Live end-to-end verification of Paseo Startup Auto-Pull-Up & Cross-Sender Ledger Reconciler
 * (`/pull-up` in `Settings -> Plugins` + Webhook Hub `:9423/dashboard` Diagnostic Inspector)
 * across Desktop (1440x900) and Mobile (390x844) viewports.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6854) || 6854;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-pullup-reconciler-e2e");
const TARGET_CID =
  argValue("--target") ?? "687da43d-b3ca-4cd6-aac2-9954406f4b95";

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
    // 1. Webhook Hub Dashboard Diagnostic Inspector
    const hubPage = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    hubPage.on("pageerror", (err: Error) =>
      consoleErrors.push(`hub:${err.message}`),
    );
    await hubPage.goto("http://127.0.0.1:9423/dashboard", {
      waitUntil: "domcontentloaded",
      timeout: 25_000,
    });
    await sleep(1000);
    const navDiag = hubPage.locator("text=/Inspector\\s*&\\s*Diagnostic/i").first();
    if ((await navDiag.count()) > 0) {
      await navDiag.click();
      await sleep(500);
    }
    const diagInput = hubPage.locator("#diagInputTarget").first();
    if ((await diagInput.count()) > 0 && (await diagInput.isVisible())) {
      await diagInput.fill(TARGET_CID);
      await diagInput.press("Enter");
      await sleep(2200);
    }
    const diagJson = await hubPage.evaluate(async (cid: string) => {
      const r = await fetch(`/api/diagnose?target=${encodeURIComponent(cid)}`);
      return await r.json();
    }, TARGET_CID);
    const treeRows: Array<[string, string, string]> =
      diagJson?.resuscitation_eligibility?.decision_tree ?? [];
    const treeMap = new Map(treeRows.map((r) => [r[0], r[1]]));
    check(
      "Webhook Hub /api/diagnose exposes Compaction Checkpoint Check",
      treeMap.has("Compaction Checkpoint Check"),
      String(treeMap.get("Compaction Checkpoint Check") ?? ""),
    );
    check(
      "Webhook Hub /api/diagnose exposes MCP Error Attribution Check = PASS",
      treeMap.get("MCP Error Attribution Check") === "PASS",
      String(treeMap.get("MCP Error Attribution Check") ?? ""),
    );
    await hubPage.evaluate(() => {
      const el = document.querySelector("#diagInputTarget");
      el?.scrollIntoView({ behavior: "instant", block: "start" });
    });
    await sleep(300);
    await hubPage.screenshot({
      path: path.join(SHOTS, "01-webhook-hub-diagnose.png"),
    });
    await hubPage.close();

    // 2. Paseo Settings -> /pull-up Reconciler
    page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    page.on("pageerror", (err: Error) =>
      consoleErrors.push(`paseo:${err.message}`),
    );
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

    await page.evaluate((sid: string) => {
      history.pushState(
        {},
        "",
        `/settings/hosts/${sid}/plugins/file-inspector-finder/finder-settings`,
      );
      dispatchEvent(new PopStateEvent("popstate"));
    }, serverId);

    const simBtn = page.locator("text=/Simulate Scan|扫描与模拟/").first();
    await simBtn.waitFor({ state: "visible", timeout: 30_000 });
    await simBtn.scrollIntoViewIfNeeded();
    await simBtn.click();

    const ledgerLine = page
      .locator("text=/Pull-up precision ledger|拉起精度对账/")
      .first();
    await ledgerLine.waitFor({ state: "visible", timeout: 45_000 });
    await sleep(500);
    await ledgerLine.scrollIntoViewIfNeeded();
    const ledgerText = ((await ledgerLine.textContent()) || "").trim();
    check(
      "Paseo /pull-up Settings renders cross-sender pull-up precision ledger",
      ledgerText.length > 0 &&
        (ledgerText.includes("0 false") || ledgerText.includes("误拉起 0")),
      ledgerText,
    );
    await page.screenshot({
      path: path.join(SHOTS, "02-paseo-pullup-desktop.png"),
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    await ledgerLine.scrollIntoViewIfNeeded();
    const overflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }));
    check(
      "mobile 390px viewport has zero horizontal overflow",
      overflow.scrollW <= overflow.innerW + 1,
      `scrollW=${overflow.scrollW} innerW=${overflow.innerW}`,
    );
    await page.screenshot({
      path: path.join(SHOTS, "03-paseo-pullup-mobile.png"),
    });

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
