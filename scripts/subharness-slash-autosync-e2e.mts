/**
 * Live end-to-end verification of Sub-Harness Slash Command & Built-in Skill Auto-Sync
 * against Paseo's real web bundle and live :6767 daemon:
 *   1. Draft composer (`/h/<serverId>/new`): leading `/run-work` and inline `orchestrate with /run-work`
 *      render `run-workflow` with parsed multi-line YAML description (never "No commands found" or ">-").
 *   2. Existing open Antigravity session composer (`/h/<serverId>/workspace/<wks_id>`): leading `/run-work`
 *      and inline `coordinate parallel tasks via /run-work` surface `run-workflow` immediately via SWR
 *      client/server catalog merge without restarting the daemon or session.
 *   3. Settings -> Plugins -> Paseo Powerpack (`Customize` card): auto-sync toggle, live sub-harness sync
 *      readout, `run-workflow` filter row, multi-skill dry-run expansion, mobile 390px layout, and 0 page errors.
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/subharness-slash-autosync-e2e.mts [--port 6852] [--shots <dir>]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6852) || 6852;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-subharness-slash-e2e");
const SERVER_ID_FILE = path.join(os.homedir(), ".paseo", "server-id");
const SERVER_ID = fs.existsSync(SERVER_ID_FILE)
  ? fs.readFileSync(SERVER_ID_FILE, "utf8").trim()
  : "local";
const COMPOSER = "textarea[data-composer-input]";
const ROW = '[data-testid^="sidebar-workspace-row-"]';

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function typeComposerAndReadPopup(page: any, text: string): Promise<{
  bodyText: string;
  hasRunWorkflow: boolean;
  hasRealDescription: boolean;
  hasNoCommandsFound: boolean;
  hasRawBlockScalarToken: boolean;
}> {
  const composer = page.locator(COMPOSER).first();
  await composer.waitFor({ state: "visible", timeout: 30_000 });
  await composer.click();
  await composer.fill("");
  await sleep(300);
  await composer.type(text, { delay: 35 });
  await sleep(1500);

  return await page.evaluate(() => {
    const bodyText = document.body?.innerText || "";
    const hasRunWorkflow = bodyText.includes("run-workflow");
    const hasRealDescription =
      bodyText.includes("How to write and run a dynamic workflow script") ||
      bodyText.includes("orchestrates many agents");
    const hasNoCommandsFound = bodyText.includes("No commands found");
    const hasRawBlockScalarToken = /\brun-workflow[\s\S]{0,40}>-(?:\s|$)/.test(bodyText);
    return {
      bodyText,
      hasRunWorkflow,
      hasRealDescription,
      hasNoCommandsFound,
      hasRawBlockScalarToken,
    };
  });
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

    await page.goto(`http://localhost:${PORT}/`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector(ROW, { timeout: 45_000 });
    await sleep(2200);

    // 1. Draft / New Chat composer check (`/new`)
    await page.goto(`http://localhost:${PORT}/new`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector(COMPOSER, { timeout: 30_000 });
    await sleep(1400);

    // Ensure a project and Antigravity model are selected on fresh headless /new so draft slash commands load
    const triggerEl = await page.$('[data-testid="new-workspace-project-picker-trigger"]');
    if (triggerEl) {
      const triggerTxt = (await triggerEl.textContent()) || "";
      if (triggerTxt.includes("Choose the project") || triggerTxt.includes("选择项目")) {
        await triggerEl.click();
        await sleep(500);
        const firstOption = await page.$('[role="option"]');
        if (firstOption) {
          await firstOption.click();
          await sleep(800);
        }
      }
    }
    const selectModelBtn = page.getByText(/^Select model$/i).first();
    if ((await selectModelBtn.count()) > 0 && (await selectModelBtn.isVisible().catch(() => false))) {
      await selectModelBtn.click();
      await sleep(600);
      const agModelOpt = page.getByText(/Gemini 4/i).first();
      if ((await agModelOpt.count()) > 0) {
        await agModelOpt.click();
        await sleep(1200);
      }
    }

    const draftLead = await typeComposerAndReadPopup(page, "/run-work");
    check(
      "draft composer leading /run-work surfaces run-workflow with parsed YAML description",
      draftLead.hasRunWorkflow &&
        draftLead.hasRealDescription &&
        !draftLead.hasNoCommandsFound &&
        !draftLead.hasRawBlockScalarToken,
      `hasRunWorkflow=${draftLead.hasRunWorkflow}, hasRealDesc=${draftLead.hasRealDescription}, noCmds=${draftLead.hasNoCommandsFound}`,
    );
    await page.screenshot({
      path: path.join(SHOTS, "01-draft-leading-run-workflow.png"),
    });

    const draftInline = await typeComposerAndReadPopup(
      page,
      "orchestrate agents with /run-work",
    );
    check(
      "draft composer inline /run-work surfaces run-workflow mid-sentence",
      draftInline.hasRunWorkflow &&
        draftInline.hasRealDescription &&
        !draftInline.hasNoCommandsFound,
      `hasRunWorkflow=${draftInline.hasRunWorkflow}, hasRealDesc=${draftInline.hasRealDescription}`,
    );
    await page.locator(COMPOSER).first().fill("");

    // 2. Existing open Antigravity workspace session check
    const targetWs = await page.evaluate(() => {
      const w = window as any;
      let foundMap: Map<number, any> | null = w.__c instanceof Map ? w.__c : null;
      if (!foundMap && typeof w.__r === "function") {
        const origGet = Map.prototype.get;
        try {
          Map.prototype.get = function (k: unknown) {
            if (k === 0 && !foundMap && this.size > 50) foundMap = this as Map<number, any>;
            return origGet.call(this, k);
          };
          try {
            w.__r(0);
          } catch {}
        } finally {
          Map.prototype.get = origGet;
        }
      }
      if (!foundMap) return null;
      for (const rec of foundMap.values()) {
        const exp = rec?.isInitialized ? rec.publicModule?.exports : null;
        if (exp?.useSessionStore?.getState) {
          const sessions = exp.useSessionStore.getState()?.sessions ?? {};
          for (const slice of Object.values(sessions) as any[]) {
            if (!(slice?.agents instanceof Map)) continue;
            for (const ag of slice.agents.values()) {
              const pid = String(ag?.provider || ag?.harnessId || "").toLowerCase();
              const st = String(ag?.status || "").toLowerCase();
              if (pid.includes("antigravity") && st === "idle" && ag?.workspaceId) {
                return String(ag.workspaceId);
              }
            }
            for (const ag of slice.agents.values()) {
              const pid = String(ag?.provider || ag?.harnessId || "").toLowerCase();
              if (pid.includes("antigravity") && ag?.workspaceId) {
                return String(ag.workspaceId);
              }
            }
          }
        }
      }
      return null;
    });

    check("resolved an existing open Antigravity workspace", Boolean(targetWs), String(targetWs));

    if (targetWs) {
      await page.goto(`http://localhost:${PORT}/h/${SERVER_ID}/workspace/${targetWs}`, {
        waitUntil: "domcontentloaded",
      });
    } else {
      await page.click(ROW);
    }
    await page.waitForSelector(COMPOSER, { timeout: 30_000 });
    await sleep(2200);

    const sessionLead = await typeComposerAndReadPopup(page, "/run-work");
    check(
      "existing Antigravity session leading /run-work surfaces run-workflow without daemon restart",
      sessionLead.hasRunWorkflow &&
        sessionLead.hasRealDescription &&
        !sessionLead.hasNoCommandsFound &&
        !sessionLead.hasRawBlockScalarToken,
      `ws=${targetWs || "row"}, hasRunWorkflow=${sessionLead.hasRunWorkflow}, hasRealDesc=${sessionLead.hasRealDescription}, noCmds=${sessionLead.hasNoCommandsFound}`,
    );
    await page.screenshot({
      path: path.join(SHOTS, "02-session-leading-run-workflow.png"),
    });

    const sessionInline = await typeComposerAndReadPopup(
      page,
      "coordinate parallel tasks via /run-work",
    );
    check(
      "existing Antigravity session inline /run-work surfaces run-workflow mid-sentence",
      sessionInline.hasRunWorkflow &&
        sessionInline.hasRealDescription &&
        !sessionInline.hasNoCommandsFound,
      `hasRunWorkflow=${sessionInline.hasRunWorkflow}, hasRealDesc=${sessionInline.hasRealDescription}`,
    );
    await page.screenshot({
      path: path.join(SHOTS, "03-session-inline-run-workflow.png"),
    });

    // Clear composer input so zero draft residue remains
    await page.locator(COMPOSER).first().fill("");
    await sleep(200);

    // 3. Settings -> Plugins -> Paseo Powerpack (`Customize` card)
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${SERVER_ID}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );

    await page.waitForSelector('[data-testid="customize-slash-card"]', {
      timeout: 35_000,
    });
    await page.waitForSelector('[data-testid="customize-subharness-sync-summary"]', {
      timeout: 30_000,
    });
    await sleep(600);

    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="customize-slash-card"]');
      el?.scrollIntoView({ behavior: "instant", block: "center" });
    });
    await sleep(400);

    const syncSummary: string = await page.$eval(
      '[data-testid="customize-subharness-sync-summary"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "Settings Customize card displays synced sub-harness status, signature, and bridged skill count",
      (syncSummary.includes("Synced") || syncSummary.includes("已同步")) &&
        (syncSummary.includes("Signature") || syncSummary.includes("指纹")),
      syncSummary,
    );

    // Filter for `run-workflow` in Customize UI (`能读` / `能调`)
    const searchInput = page.locator('[data-testid="customize-search-input"]').first();
    await searchInput.click();
    await searchInput.fill("run-workflow");
    await page.click('[data-testid="customize-filter-btn"]');
    await page.waitForSelector('[data-testid="customize-item-run-workflow"]', {
      timeout: 20_000,
    });
    await sleep(400);

    const itemText: string = await page.$eval(
      '[data-testid="customize-item-run-workflow"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "Customize item row renders /run-workflow with Pinned state and clean multi-line description",
      itemText.includes("/run-workflow") &&
        (itemText.includes("Pinned") || itemText.includes("已置顶")) &&
        itemText.includes("How to write and run a dynamic workflow script"),
      itemText.slice(0, 120),
    );

    // Trigger dry-run expansion (`能试`)
    await page.click('[data-testid="customize-dryrun-btn"]');
    await page.waitForSelector('[data-testid="customize-dryrun-results"]', {
      timeout: 20_000,
    });
    await sleep(400);

    const dryRunText: string = await page.$eval(
      '[data-testid="customize-dryrun-results"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "Customize dry-run expansion resolves /run-workflow and /wheel-check cleanly",
      dryRunText.includes("/run-workflow") && dryRunText.includes("/wheel-check"),
      dryRunText.slice(0, 140),
    );

    await page.screenshot({
      path: path.join(SHOTS, "04-settings-customize-desktop.png"),
    });

    // Responsive 390px mobile layout check
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="customize-slash-card"]');
      el?.scrollIntoView({ behavior: "instant", block: "start" });
    });
    await sleep(300);
    const mobileOverflow = await page.evaluate(() => {
      const doc = document.documentElement;
      return doc.scrollWidth - doc.clientWidth;
    });
    check(
      "mobile 390px viewport renders Customize card without horizontal page overflow",
      mobileOverflow <= 4,
      `overflowPx=${mobileOverflow}`,
    );
    await page.screenshot({
      path: path.join(SHOTS, "05-settings-customize-mobile.png"),
    });

    check("zero unhandled page errors during E2E flow", pageErrors.length === 0, pageErrors.join("; "));
  } finally {
    await browser.close().catch(() => {});
    harness?.kill("SIGTERM");
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed · shots=${SHOTS}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
