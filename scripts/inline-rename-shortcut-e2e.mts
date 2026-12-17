/**
 * End-to-end check of configurable Inline Rename Shortcut (default Option+R / Alt+R + F2)
 * in the real Paseo web app:
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/inline-rename-shortcut-e2e.mts [--port 6799]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6799) || 6799;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-inline-rename-shortcut-e2e");
const PASEO_HOME = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);
  const serverId =
    argValue("--server") ?? fs.readFileSync(path.join(PASEO_HOME, "server-id"), "utf8").trim();

  fs.mkdirSync(SHOTS, { recursive: true });
  const harness = await ensureHarness(PORT);

  const require = createRequire(import.meta.url);
  const { chromium } = require(setup.playwrightCore) as { chromium: any };
  const browser = await chromium.launch({
    executablePath: setup.chrome,
    headless: true,
  });

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const consoleErrors: string[] = [];
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid^="sidebar-workspace-row-"]', { timeout: 20_000 });
    await sleep(800);

    // 1. Pick a visible workspace row in sidebar so an active workspace is open
    const rowTestId = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('[data-testid^="sidebar-workspace-row-"]'));
      const vis = rows.find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      });
      return vis?.getAttribute("data-testid") ?? null;
    });
    if (!rowTestId) throw new Error("No visible sidebar workspace row found");
    const firstRow = page.locator(`[data-testid="${rowTestId}"]:visible`).first();
    await firstRow.click();
    await page.waitForSelector('textarea[data-composer-input]', { timeout: 15_000 });
    await sleep(500);

    // 2. Focus composer textarea, type sample text, press Alt+R
    const composer = page.locator('textarea[data-composer-input]').first();
    await composer.click();
    await composer.fill("draft message ");
    await page.keyboard.press("Alt+r");
    await sleep(350);

    const inlineInput = page.locator('[data-testid="paseo-finder-inline-rename-input"]').first();
    const inlineVisible = await inlineInput.isVisible().catch(() => false);
    const composerVal = await composer.inputValue().catch(() => "");
    check(
      "Alt+R opens inline rename input from focused composer without leaking ®",
      inlineVisible && !composerVal.includes("®") && composerVal === "draft message ",
      `inlineVisible=${inlineVisible}, composerVal=${JSON.stringify(composerVal)}`,
    );

    // 3. Escape cancels inline rename cleanly
    if (inlineVisible) {
      await page.keyboard.press("Escape");
      await sleep(250);
    }
    const stillVisibleAfterEsc = await inlineInput.isVisible().catch(() => false);
    check("Escape closes inline rename input cleanly", !stillVisibleAfterEsc);

    // Clear draft text in composer
    await composer.fill("");

    // 4. Meta+Shift+E (Cmd+Shift+E) must NOT trigger inline rename under default alt_r
    await page.keyboard.press("Meta+Shift+e");
    await sleep(300);
    const openedOnLegacy = await inlineInput.isVisible().catch(() => false);
    check(
      "Cmd+Shift+E does not hijack Paseo native Files tab under default Option+R",
      !openedOnLegacy,
      `openedOnLegacy=${openedOnLegacy}`,
    );

    // 5. Open sidebar workspace menu (hover -> click trailing ⋮ trigger, or right-click) to inspect Rename shortcut badge
    const firstVisibleRow = page.locator(`[data-testid="${rowTestId}"]:visible`).first();
    await firstVisibleRow.scrollIntoViewIfNeeded();
    const rowBox = await firstVisibleRow.boundingBox();
    if (rowBox) {
      await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);
      await sleep(250);
      // Click trailing ⋮ action button on the right edge of the hovered workspace row
      const triggerClicked = await page.evaluate((tid: string) => {
        const rows = Array.from(document.querySelectorAll(`[data-testid="${tid}"]`));
        const row = rows.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 10;
        });
        if (!row) return false;
        const btns = Array.from(row.querySelectorAll('[role="button"], button')).filter(
          (el) => el !== row,
        ) as HTMLElement[];
        const last = btns.at(-1);
        if (last) {
          last.click();
          return true;
        }
        return false;
      }, rowTestId);
      if (!triggerClicked) {
        await page.mouse.click(rowBox.x + rowBox.width - 14, rowBox.y + rowBox.height / 2);
      }
    }
    let menuFound = await page
      .waitForSelector('[data-testid^="sidebar-workspace-menu-rename-"]', { timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    if (!menuFound) {
      await firstVisibleRow.click({ button: "right", force: true });
      menuFound = await page
        .waitForSelector('[data-testid^="sidebar-workspace-menu-rename-"]', { timeout: 2_500 })
        .then(() => true)
        .catch(() => false);
    }
    await sleep(300);
    const menuDebug = await page.evaluate(() => ({
      menus: Array.from(document.querySelectorAll('[data-testid^="sidebar-workspace-menu-"]')).map((el) =>
        el.getAttribute("data-testid"),
      ),
      badge:
        document.querySelector('[data-testid="sidebar-workspace-menu-rename-shortcut-hint"]')
          ?.textContent ?? null,
    }));
    const renameHintText = menuDebug.badge;
    check(
      "Native workspace context menu Rename item shows ⌥R shortcut badge",
      renameHintText === "⌥R" || renameHintText === "Alt+R",
      `badge=${JSON.stringify(renameHintText)}, menus=${JSON.stringify(menuDebug.menus.slice(0, 6))}`,
    );
    await page.keyboard.press("Escape");
    await sleep(200);

    // 6. Verify Settings screen renders configurable rename shortcut controls
    await page.goto(
      `http://127.0.0.1:${PORT}/settings/hosts/${encodeURIComponent(serverId)}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .waitForFunction(
        () => {
          const text = document.body.innerText || "";
          return (
            text.includes("Inline rename keyboard shortcut") ||
            text.includes("原位重命名快捷键")
          );
        },
        null,
        { timeout: 15_000 },
      )
      .catch(() => null);
    await page.evaluate(() => {
      const el = Array.from(document.querySelectorAll("*")).find(
        (n) =>
          n.children.length === 0 &&
          ((n.textContent ?? "").includes("Inline rename keyboard shortcut") ||
            (n.textContent ?? "").includes("原位重命名快捷键")),
      );
      el?.scrollIntoView({ block: "center" });
    });
    await sleep(300);
    const hasPresetSetting = await page.evaluate(() => {
      const text = document.body.innerText || "";
      return (
        text.includes("Inline rename keyboard shortcut") ||
        text.includes("原位重命名快捷键")
      );
    });
    const hasKeepF2Setting = await page.evaluate(() => {
      const text = document.body.innerText || "";
      return (
        text.includes("Also keep F2 as secondary rename key") ||
        text.includes("同时保留 F2 作为备用重命名键")
      );
    });
    check(
      "Plugin Settings screen renders Inline rename shortcut preset & Keep F2 controls",
      hasPresetSetting && hasKeepF2Setting,
      `preset=${hasPresetSetting}, keepF2=${hasKeepF2Setting}`,
    );

    await page.screenshot({ path: path.join(SHOTS, "settings-rename-shortcut.png") });
    check("Zero console errors", consoleErrors.length === 0, consoleErrors.join("; "));
  } finally {
    await browser.close();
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
