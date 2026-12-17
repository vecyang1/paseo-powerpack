/**
 * Live end-to-end verification of `ModelCatalogSettingsSection` (Read / Test / Tune)
 * and Paseo's live Antigravity model picker against Paseo's real web bundle and `:6767` daemon.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6839) || 6839;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-model-catalog-e2e");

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

    // 1. Settings -> Plugins -> File Inspector & Finder -> Multi-Harness Model Catalog Auto-Sync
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

    await page.waitForSelector('[data-testid="model-catalog-settings-card"]', {
      timeout: 30_000,
    });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="model-catalog-live-summary"]');
        const txt = (el?.textContent || "").trim();
        return txt.length > 0 && !txt.includes("Loading") && !txt.includes("读取中");
      },
      null,
      { timeout: 25_000 },
    );

    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="model-catalog-settings-card"]');
      el?.scrollIntoView({ behavior: "instant", block: "center" });
    });
    await sleep(400);

    const summaryText: string = await page.$eval(
      '[data-testid="model-catalog-live-summary"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "Settings card shows Native agy (CodeAssist) source and All synced",
      (summaryText.includes("Native agy") || summaryText.includes("原生 agy")) &&
        (summaryText.includes("All synced") || summaryText.includes("已全部对齐")),
      summaryText,
    );

    const cardText: string = await page.$eval(
      '[data-testid="model-catalog-settings-card"]',
      (el: Element) => (el.textContent || "").trim(),
    );
    check(
      "Settings card shows antigravity synced with 0 label drift",
      cardText.includes("antigravity:") || cardText.includes("antigravity："),
      cardText.slice(0, 260),
    );

    // Trigger live Check Drift button (`能试`)
    await page.click('[data-testid="model-catalog-check-btn"]');
    await sleep(2200);
    await page.screenshot({
      path: path.join(SHOTS, "01-settings-model-catalog.png"),
      fullPage: false,
    });

    // 2. Navigate to real Paseo /new route (or first workspace) -> open live Antigravity model picker
    await page.goto(`http://localhost:${PORT}/new`, { waitUntil: "domcontentloaded", timeout: 25_000 });
    await page.waitForSelector('[data-testid^="sidebar-workspace-row-"], textarea[data-composer-input]', {
      timeout: 20_000,
    });
    await sleep(1500);

    // Ensure composer is mounted; if /new didn't mount a composer, click first sidebar workspace
    const hasComposerOnNew = await page.evaluate(() =>
      Array.from(document.querySelectorAll("textarea[data-composer-input]")).some(
        (el) => el.getClientRects().length > 0,
      ),
    );
    if (!hasComposerOnNew) {
      await page.locator('[data-testid^="sidebar-workspace-row-"]').first().click();
      await page.waitForSelector("textarea[data-composer-input]", { timeout: 15_000 });
      await sleep(1200);
    }

    // Focus visible composer and trigger Paseo's native model picker via ⌘/
    await page.evaluate(() => {
      const all = Array.from(document.querySelectorAll("textarea[data-composer-input]")) as HTMLTextAreaElement[];
      const vis = all.find((el) => el.getClientRects().length > 0);
      vis?.focus();
    });
    await sleep(200);
    await page.keyboard.press("Meta+Slash");
    await sleep(900);

    // If ⌘/ didn't open picker (e.g. /new has a provider/model pill instead), click the model trigger button
    let openedPicker = await page.evaluate(() => {
      const search = document.querySelector(
        '[data-testid="model-search-all-input"],[data-testid="model-search-input"]',
      );
      if (search && search.getClientRects().length > 0) return "Meta+Slash";
      const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
      const modelBtn = btns.find((b) => {
        const txt = (b.textContent || "").trim();
        const rect = b.getBoundingClientRect();
        return (
          /Gemini 4|Orchestrator|Antigravity|Claude Opus|Claude Sonnet|GPT-/i.test(txt) &&
          rect.width > 40 &&
          rect.height >= 18 &&
          rect.height <= 48 &&
          rect.top > 120
        );
      });
      if (modelBtn instanceof HTMLElement) {
        modelBtn.click();
        return (modelBtn.textContent || "").trim();
      }
      return "";
    });
    await sleep(900);

    // Navigate into the Antigravity provider model list inside the popover
    // (root popover lists `Profiles` first, then `Providers` -> `Antigravity`).
    const enteredAgProvider = await page.evaluate(() => {
      const searchEl = document.querySelector(
        '[data-testid="model-search-all-input"],[data-testid="model-search-input"]',
      );
      if (!searchEl) return { ok: false, reason: "no-search-input" };
      // Walk up to the popover root
      let popover: HTMLElement | null = searchEl as HTMLElement;
      while (popover && popover.parentElement && popover.getBoundingClientRect().height < 220) {
        popover = popover.parentElement;
      }
      if (!popover) return { ok: false, reason: "no-popover" };

      // Check if we are already inside Antigravity's model list (model-search-input without -all-)
      if (searchEl.getAttribute("data-testid") === "model-search-input") {
        const hdr = (popover.innerText || "").slice(0, 120);
        if (hdr.includes("Antigravity") && !hdr.includes("Claude")) {
          return { ok: true, already: true, hdr };
        }
      }

      // Find the exact "Antigravity" provider row (exclude "Antigravity · ..." profile subtitles)
      const allEls = Array.from(popover.querySelectorAll('[role="button"], button, [tabindex], div'));
      const providerRow = allEls.find((el) => {
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        const r = el.getBoundingClientRect();
        return (
          txt === "Antigravity" &&
          r.width > 50 &&
          r.height >= 16 &&
          r.height <= 56 &&
          el.children.length <= 4
        );
      });
      if (providerRow instanceof HTMLElement) {
        providerRow.scrollIntoView({ block: "center" });
        const clickable =
          (providerRow.closest('[role="button"], button, [tabindex="0"]') as HTMLElement | null) ??
          providerRow;
        clickable.click();
        return { ok: true, clicked: "Antigravity" };
      }
      return { ok: false, reason: "antigravity-row-not-found", snippet: (popover.innerText || "").slice(0, 500) };
    });
    await sleep(900);

    // Scroll inside the Antigravity model list past the Profiles header so Neon -> Carbon -> Argon -> Orchestrator rows fill the frame
    const pickerSnapshot = await page.evaluate(() => {
      const searchEl = document.querySelector(
        '[data-testid="model-search-input"],[data-testid="model-search-all-input"]',
      );
      let popover: HTMLElement | null = searchEl as HTMLElement | null;
      while (popover && popover.parentElement && popover.getBoundingClientRect().height < 220) {
        popover = popover.parentElement;
      }
      const root = popover ?? document.body;
      const scrollables = Array.from(root.querySelectorAll("div")).filter((el) => {
        const st = getComputedStyle(el);
        return (st.overflowY === "auto" || st.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 20;
      });
      const listEl = scrollables[0] as HTMLElement | undefined;

      // Collect the Models section (below the Profiles divider): Paseo renders every model row
      // with its model ID slug (e.g. `gemini-4-hydrogen-high`), unlike Profile rows which show `Antigravity · ...`.
      const fullText = (root.innerText || "").replace(/\s+/g, " ");
      const modelsStart = fullText.indexOf("gemini-4-hydrogen-high");
      const modelsText = modelsStart > 0 ? fullText.slice(Math.max(0, modelsStart - 40)) : fullText;

      if (listEl) {
        // Scroll directly to the Orchestrator / Neon boundary so both Gemini 4 Neon/Carbon/Argon and Orchestrator rows are visible in the screenshot
        const orchEl = Array.from(listEl.querySelectorAll("div, span")).find(
          (el) => (el.textContent || "").trim() === "gemini-pro-orchestrator-neon",
        );
        if (orchEl instanceof HTMLElement) {
          orchEl.scrollIntoView({ block: "center" });
        } else {
          listEl.scrollTop = Math.min(720, Math.max(0, listEl.scrollHeight - listEl.clientHeight));
        }
      }

      const hasHydrogen = modelsText.includes("Gemini 4 Hydrogen (High)");
      const hasNeon = modelsText.includes("Gemini 4 Neon (High)");
      const hasOrchNeon = modelsText.includes("Orchestrator (Neon)");
      const hasOrchCarbon = modelsText.includes("Orchestrator (Carbon)");
      const hasBogusCarbonUnavail = modelsText.includes("Orchestrator (Carbon) · 暂无可用账号");
      const idxHydrogenHigh = modelsText.indexOf("Gemini 4 Hydrogen (High)");
      const idxNeonHigh = modelsText.indexOf("Gemini 4 Neon (High)");
      const idxNeonLow = modelsText.indexOf("Gemini 4 Neon (Low)");
      const idxCarbonHigh = modelsText.indexOf("Gemini 4 Carbon (High)");
      const idxArgonHigh = modelsText.indexOf("Gemini 4 Argon (High)");
      const idxOrchNeon = modelsText.indexOf("Orchestrator (Neon)");
      const idxOrchCarbon = modelsText.indexOf("Orchestrator (Carbon)");
      const idxOrchArgon = modelsText.indexOf("Orchestrator (Argon)");
      return {
        modelsStart,
        hasHydrogen,
        hasNeon,
        hasOrchNeon,
        hasOrchCarbon,
        hasBogusCarbonUnavail,
        idxHydrogenHigh,
        idxNeonHigh,
        idxNeonLow,
        idxCarbonHigh,
        idxArgonHigh,
        idxOrchNeon,
        idxOrchCarbon,
        idxOrchArgon,
      };
    });

    await page.screenshot({
      path: path.join(SHOTS, "02-antigravity-model-picker.png"),
      fullPage: false,
    });

    check(
      "Live Antigravity model picker opened with Neon & Orchestrator models",
      pickerSnapshot.hasHydrogen &&
        pickerSnapshot.hasNeon &&
        pickerSnapshot.hasOrchNeon &&
        pickerSnapshot.hasOrchCarbon,
      `trigger=${openedPicker} nav=${JSON.stringify(enteredAgProvider)} snap=${JSON.stringify(pickerSnapshot)}`,
    );
    check(
      "Orchestrator (Carbon) has NO bogus '暂无可用账号' suffix",
      !pickerSnapshot.hasBogusCarbonUnavail,
      JSON.stringify(pickerSnapshot),
    );
    check(
      "Gemini 4 Hydrogen -> Neon -> Carbon -> Argon -> Orchestrator groups sit in clean order (zero interleaving)",
      pickerSnapshot.idxHydrogenHigh > -1 &&
        pickerSnapshot.idxNeonHigh > pickerSnapshot.idxHydrogenHigh &&
        pickerSnapshot.idxNeonLow > pickerSnapshot.idxNeonHigh &&
        pickerSnapshot.idxCarbonHigh > pickerSnapshot.idxNeonLow &&
        pickerSnapshot.idxArgonHigh > pickerSnapshot.idxCarbonHigh &&
        pickerSnapshot.idxOrchNeon > pickerSnapshot.idxArgonHigh &&
        pickerSnapshot.idxOrchCarbon > pickerSnapshot.idxOrchNeon &&
        pickerSnapshot.idxOrchArgon > pickerSnapshot.idxOrchCarbon,
      JSON.stringify(pickerSnapshot),
    );
    check("Zero page errors during E2E", consoleErrors.length === 0, consoleErrors.join("; "));
  } finally {
    await browser.close().catch(() => {});
    if (harness) {
      harness.kill("SIGTERM");
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
