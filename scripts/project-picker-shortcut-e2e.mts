/**
 * End-to-end check of Project Picker Shortcut in the real Paseo web app, against the plugin the daemon
 * has loaded right now:
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/project-picker-shortcut-e2e.mts [--port 6798] [--shots <dir>]
 *
 * Checks:
 * 1. Navigate to New Workspace (/new), verify trigger & aria-keyshortcuts="Shift+Meta+/".
 * 2. Focus composer textarea, type prompt text, press Cmd+Shift+/ (Meta+Shift+/):
 *    - Combobox opens, Search projects input focused, no '?' leaked into composer.
 * 3. Select a different project from the open Combobox:
 *    - Combobox closes, trigger label changes, composer prompt intact, focus returns to composer.
 * 4. Close picker via Escape & toggle re-press:
 *    - Combobox closes, focus returns cleanly to composer textarea.
 * 5. Navigate to real plugin Settings screen (/settings/hosts/<serverId>/plugins/file-inspector-finder/finder-settings):
 *    - Verify Settings controls & 'Choose the project shortcut' diagnostic panel.
 *    - Click 'Run self-test' and verify [OK] receipt renders.
 *    - Switch preset to Custom, click 'Record keys', press Control+Shift+Y, verify saved to finder-settings.json.
 *    - Return to /new, verify aria-keyshortcuts updated & Control+Shift+Y opens picker while typing.
 *    - Return to Settings, click 'Reset default' to restore Cmd+Shift+/ (cmd_shift_slash) cleanly.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6798) || 6798;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-project-picker-shortcut-e2e");
const PASEO_HOME = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
const SETTINGS_FILE = path.join(PASEO_HOME, "plugin-settings/file-inspector-finder/finder-settings.json");

const TRIGGER = '[data-testid="new-workspace-project-picker-trigger"]';
const OPTION_SELECTOR = '[data-testid^="new-workspace-project-picker-option-"]';
const COMBOBOX = '[data-testid="combobox-desktop-container"]';
const SEARCH_INPUT = 'input[placeholder="Search projects"]';
const COMPOSER = 'textarea[data-composer-input]';

type Page = any;
const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function readStoredSettings(): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    return raw?.values && typeof raw.values === "object" ? (raw.values as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function waitForStored(predicate: (v: Record<string, unknown> | null) => boolean): Promise<boolean> {
  for (let i = 0; i < 40; i += 1) {
    if (predicate(readStoredSettings())) return true;
    await sleep(150);
  }
  return false;
}

async function findByTexts(page: Page, texts: string[]) {
  for (const label of texts) {
    const loc = page.locator(`[aria-label="${label}"]`).first();
    if (await loc.isVisible().catch(() => false)) return loc;
  }
  for (const label of texts) {
    const loc = page.getByText(label, { exact: true }).first();
    if (await loc.isVisible().catch(() => false)) return loc;
  }
  return null;
}

async function clickButtonInSection(
  page: Page,
  sectionLabels: string[],
  buttonLabels: string[],
): Promise<boolean> {
  return page.evaluate(
    ({ sections, buttons }: { sections: string[]; buttons: string[] }) => {
      const anchor = Array.from(document.querySelectorAll("*")).find(
        (el) => el.children.length === 0 && sections.includes((el.textContent ?? "").trim()),
      );
      if (!anchor) return false;
      let box: Element | null = anchor;
      for (let d = 0; d < 8 && box; d += 1, box = box.parentElement) {
        const candidates = Array.from(box.querySelectorAll('[role="button"], button')) as HTMLElement[];
        const hit = candidates.find((el) => {
          const aria = (el.getAttribute("aria-label") ?? "").trim();
          const txt = (el.textContent ?? "").trim();
          return buttons.includes(aria) || buttons.includes(txt);
        });
        if (hit) {
          hit.scrollIntoView({ block: "center" });
          hit.click();
          return true;
        }
      }
      return false;
    },
    { sections: sectionLabels, buttons: buttonLabels },
  );
}

async function selectPresetOption(
  page: Page,
  nativeValue: string,
  optionLabels: string[],
): Promise<boolean> {
  // Paseo SettingsSelect renders a row whose label is "Project picker shortcut combination" / "快捷键组合"
  // with a clickable control (<select> or Combobox trigger) in the same container.
  const opened = await page.evaluate((targetVal: string) => {
    const labels = ["Project picker shortcut combination", "快捷键组合"];
    const labelEl = Array.from(document.querySelectorAll("*")).find(
      (el) => el.children.length === 0 && labels.includes((el.textContent ?? "").trim()),
    );
    if (!labelEl) return "no-label";
    let row: Element | null = labelEl;
    for (let d = 0; d < 6 && row; d += 1, row = row.parentElement) {
      const sel = row.querySelector("select") as HTMLSelectElement | null;
      if (sel) {
        sel.value = targetVal;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return "native-select";
      }
      const btn = row.querySelector('[role="button"], button') as HTMLElement | null;
      if (btn) {
        btn.scrollIntoView({ block: "center" });
        btn.click();
        return "clicked-trigger";
      }
    }
    return "no-control";
  }, nativeValue);
  if (opened === "native-select") return true;
  if (opened !== "clicked-trigger") return false;
  await sleep(300);
  const opt = await findByTexts(page, optionLabels);
  if (!opt) return false;
  await opt.click({ force: true });
  await sleep(300);
  return true;
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);
  const serverId = argValue("--server") ?? fs.readFileSync(path.join(PASEO_HOME, "server-id"), "utf8").trim();

  fs.mkdirSync(SHOTS, { recursive: true });
  const harness = await ensureHarness(PORT);

  const require = createRequire(import.meta.url);
  const { chromium } = require(setup.playwrightCore) as { chromium: any };
  const browser = await chromium.launch({
    executablePath: setup.chrome,
    headless: true,
  });

  let switchedCustom = false;
  let page: Page = null;

  try {
    page = await browser.newPage({
      viewport: { width: 1280, height: 860 },
    });

    const consoleErrors: string[] = [];
    page.on("console", (msg: any) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    console.log(`Navigating to http://127.0.0.1:${PORT}/new ...`);
    await page.goto(`http://127.0.0.1:${PORT}/new`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(TRIGGER, { timeout: 20_000 });
    await page.waitForSelector(COMPOSER, { timeout: 20_000 });
    await page.waitForSelector(`${TRIGGER}[aria-keyshortcuts]`, { timeout: 20_000 });
    await sleep(200);

    // 1. Initial trigger state
    const triggerInfo = await page.evaluate((sel: string) => {
      const el = document.querySelector(sel);
      return el
        ? {
            text: (el.textContent || "").trim(),
            ariaShortcuts: el.getAttribute("aria-keyshortcuts"),
          }
        : null;
    }, TRIGGER);

    check("1. Project picker trigger is visible on /new", Boolean(triggerInfo), `current="${triggerInfo?.text}"`);
    check(
      "2. aria-keyshortcuts attribute is annotated on trigger",
      Boolean(triggerInfo?.ariaShortcuts),
      `aria-keyshortcuts="${triggerInfo?.ariaShortcuts}"`,
    );

    // 2. Focus composer textarea and type sample text
    const composer = page.locator(COMPOSER).first();
    await composer.focus();
    await composer.fill("Draft prompt in composer");
    await sleep(200);

    const composerTextBefore = await composer.inputValue();
    check("3. Composer textarea focused with initial prompt", composerTextBefore === "Draft prompt in composer");

    // 3. Press Meta+Shift+/ (Cmd+Shift+/) while typing in composer
    console.log("Pressing Meta+Shift+Slash while focused in composer...");
    await page.keyboard.press("Meta+Shift+Slash");
    await page.waitForSelector(COMBOBOX, { timeout: 6_000 });
    await sleep(300);

    const afterShortcut = await page.evaluate(
      ({ comboboxSel, searchSel, composerSel, optSel }: { comboboxSel: string; searchSel: string; composerSel: string; optSel: string }) => {
        const combobox = document.querySelector(comboboxSel);
        const search = document.querySelector(searchSel);
        const comp = document.querySelector(composerSel) as HTMLTextAreaElement | null;
        const rows = Array.from(document.querySelectorAll(optSel));
        const hints = rows.slice(0, 9).map((el) => el.getAttribute("data-paseo-finder-project-index"));
        return {
          comboboxVisible: Boolean(combobox),
          searchPresent: Boolean(search),
          searchIsActive: document.activeElement === search,
          composerValue: comp?.value ?? "",
          hints,
        };
      },
      { comboboxSel: COMBOBOX, searchSel: SEARCH_INPUT, composerSel: COMPOSER, optSel: OPTION_SELECTOR },
    );

    check("4. Combobox desktop container opened via Cmd+Shift+/", afterShortcut.comboboxVisible);
    check("5. Search projects input is focused", afterShortcut.searchIsActive);
    check(
      "6. No '?' character leaked into composer text",
      afterShortcut.composerValue === "Draft prompt in composer",
      `got="${afterShortcut.composerValue}"`,
    );
    check(
      "6b. First 9 project options carry numbered 1-9 keycap badges",
      afterShortcut.hints.length >= 2 && afterShortcut.hints[0] === "1" && afterShortcut.hints[1] === "2",
      `hints=${JSON.stringify(afterShortcut.hints)}`,
    );

    const shot1 = path.join(SHOTS, "01-project-picker-open.png");
    await page.screenshot({ path: shot1 });

    // 4. Press '2' right after Cmd+Shift+/ to fast-select project #2 and return focus to composer
    const secondOptionLabel = await page.evaluate((optSel: string) => {
      const second = document.querySelectorAll(optSel)[1];
      if (!second) return "";
      const lines = (second.textContent ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      return lines.length >= 2 ? lines[1]! : lines[0] ?? "";
    }, OPTION_SELECTOR);
    await page.keyboard.press("2");
    await page.waitForSelector(COMBOBOX, { state: "detached", timeout: 6_000 });
    await sleep(300);

    const afterDigitPick = await page.evaluate(
      ({ triggerSel, comboboxSel, composerSel }: { triggerSel: string; comboboxSel: string; composerSel: string }) => {
        const trigger = document.querySelector(triggerSel);
        const combobox = document.querySelector(comboboxSel);
        const comp = document.querySelector(composerSel) as HTMLTextAreaElement | null;
        return {
          comboboxClosed: !combobox,
          newProject: (trigger?.textContent ?? "").trim(),
          composerValue: comp?.value ?? "",
          composerIsActive: document.activeElement === comp,
        };
      },
      { triggerSel: TRIGGER, comboboxSel: COMBOBOX, composerSel: COMPOSER },
    );
    check(
      "7. Pressing '2' after Cmd+Shift+/ picks project #2 & returns focus to composer",
      afterDigitPick.comboboxClosed &&
        afterDigitPick.composerValue === "Draft prompt in composer" &&
        afterDigitPick.composerIsActive &&
        (secondOptionLabel ? afterDigitPick.newProject.includes(secondOptionLabel) || afterDigitPick.newProject !== (triggerInfo?.text ?? "") : true),
      `target="${secondOptionLabel}" -> trigger="${afterDigitPick.newProject}" focused=${afterDigitPick.composerIsActive}`,
    );

    // 4b. Search + Cmd+1 fast-select: press Cmd+Shift+/, type query -> badges switch to ⌘1.. -> press Meta+1
    const projectBeforeSearchPick = afterDigitPick.newProject;
    await composer.focus();
    await composer.fill("Draft prompt keep keyboard flow");
    await sleep(100);

    await page.keyboard.press("Meta+Shift+Slash");
    await page.waitForSelector(COMBOBOX, { timeout: 6_000 });
    await sleep(250);

    const availableOptions = await page.locator(OPTION_SELECTOR).allInnerTexts();
    let keyboardTargetName = "";
    for (const optText of availableOptions) {
      const lines = optText.split(/\r?\n/).map((s: string) => s.trim()).filter(Boolean);
      const name = lines.length >= 2 ? lines[1]! : lines[0] ?? "";
      if (name && projectBeforeSearchPick !== name && !projectBeforeSearchPick.endsWith(name)) {
        keyboardTargetName = name;
        break;
      }
    }

    if (keyboardTargetName) {
      await page.keyboard.type(keyboardTargetName);
      await sleep(250);
      const searchHint = await page.evaluate(
        (optSel: string) => document.querySelector(optSel)?.getAttribute("data-paseo-finder-project-index") ?? null,
        OPTION_SELECTOR,
      );
      await page.keyboard.press("Meta+1");
      await page.waitForSelector(COMBOBOX, { state: "detached", timeout: 6_000 });
      await sleep(300);

      const afterKeyboardPick = await page.evaluate(
        ({ triggerSel, comboboxSel, composerSel }: { triggerSel: string; comboboxSel: string; composerSel: string }) => {
          const trigger = document.querySelector(triggerSel);
          const combobox = document.querySelector(comboboxSel);
          const comp = document.querySelector(composerSel) as HTMLTextAreaElement | null;
          return {
            comboboxClosed: !combobox,
            newProject: (trigger?.textContent ?? "").trim(),
            composerValue: comp?.value ?? "",
            composerIsActive: document.activeElement === comp,
          };
        },
        { triggerSel: TRIGGER, comboboxSel: COMBOBOX, composerSel: COMPOSER },
      );

      check(
        "7b. Filtered search shows ⌘1 hint and Meta+1 selects filtered #1 & restores composer focus",
        searchHint === "⌘1" &&
          afterKeyboardPick.comboboxClosed &&
          afterKeyboardPick.newProject !== projectBeforeSearchPick &&
          afterKeyboardPick.composerValue === "Draft prompt keep keyboard flow" &&
          afterKeyboardPick.composerIsActive,
        `hint="${searchHint}" target="${keyboardTargetName}" -> trigger="${afterKeyboardPick.newProject}" focused=${afterKeyboardPick.composerIsActive}`,
      );
    }

    // 5. Press Alt+P then Escape to close combobox and verify focus returns to composer
    await page.keyboard.press("Meta+Shift+Slash");
    await page.waitForSelector(COMBOBOX, { timeout: 6_000 });
    await sleep(250);
    await page.keyboard.press("Escape");
    await sleep(400);

    const afterClose = await page.evaluate(
      ({ comboboxSel, composerSel }: { comboboxSel: string; composerSel: string }) => {
        const combobox = document.querySelector(comboboxSel);
        const comp = document.querySelector(composerSel);
        return {
          comboboxClosed: !combobox,
          composerIsActive: document.activeElement === comp,
        };
      },
      { comboboxSel: COMBOBOX, composerSel: COMPOSER },
    );

    check("8. Picker closed via Escape and focus returned to composer", afterClose.comboboxClosed && afterClose.composerIsActive);

    // 6. Re-open via Alt+P and close via re-pressing Alt+P
    await page.keyboard.press("Meta+Shift+Slash");
    await page.waitForSelector(COMBOBOX, { timeout: 6_000 });
    await sleep(200);
    await page.keyboard.press("Meta+Shift+Slash");
    await sleep(400);

    const afterToggle = await page.evaluate(
      ({ comboboxSel, composerSel }: { comboboxSel: string; composerSel: string }) => {
        const combobox = document.querySelector(comboboxSel);
        const comp = document.querySelector(composerSel);
        return {
          comboboxClosed: !combobox,
          composerIsActive: document.activeElement === comp,
        };
      },
      { comboboxSel: COMBOBOX, composerSel: COMPOSER },
    );

    check("9. Picker closed via toggle re-press and focus returned to composer", afterToggle.comboboxClosed && afterToggle.composerIsActive);

    // 7. Navigate to REAL plugin Settings page
    const settingsUrl = `http://127.0.0.1:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`;
    console.log(`Navigating to real Settings page: ${settingsUrl}`);
    await page.goto(settingsUrl, { waitUntil: "domcontentloaded" });
    const diagHeading = await page
      .waitForFunction(
        (titles: string[]) =>
          Array.from(document.querySelectorAll("*")).some(
            (el) => el.children.length === 0 && titles.includes((el.textContent ?? "").trim()),
          ),
        ["Choose the project shortcut", "选择项目快捷键"],
        { timeout: 25_000 },
      )
      .then(() => true, () => false);
    check("10. Plugin Settings section 'Choose the project shortcut' rendered", diagHeading);

    if (diagHeading) {
      await sleep(500);
      await clickButtonInSection(
        page,
        ["Choose the project shortcut", "选择项目快捷键"],
        ["Run self-test", "运行自检"],
      );
      await sleep(300);
      const diagAfterSelfTest = await page.evaluate(() => document.body.innerText);
      const hasOkReceipt = diagAfterSelfTest.includes("[OK]") && diagAfterSelfTest.includes("[self-test]");
      check("11. Clicking Run self-test renders [OK] receipt", hasOkReceipt);

      await page.screenshot({ path: path.join(SHOTS, "02-settings-screen.png") });

      // 8. Test configurability: Custom TextInput typing & validation, Record keys, cmd_p preset, compact mode & reset
      const customSelected = await selectPresetOption(page, "custom", ["Custom shortcut", "自定义快捷键"]);
      check("12. Switched preset selector to Custom shortcut", customSelected);
      if (customSelected) {
        // 8a. Test manual TextInput entry: invalid shortcut error validation
        const customInput = page.locator('input[placeholder="Mod+Shift+/ / Alt+P"]').first();
        if (await customInput.isVisible().catch(() => false)) {
          await customInput.scrollIntoViewIfNeeded();
          await customInput.click();
          await customInput.fill("invalidchord");
          const clickedApply = await clickButtonInSection(
            page,
            ["Custom shortcut chord", "自定义按键组合"],
            ["Apply", "应用"],
          );
          if (clickedApply) {
            await sleep(250);
            const invalidCheck = await page.evaluate(() => {
              const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map((el) =>
                (el.textContent ?? "").trim(),
              );
              const body = document.body.innerText;
              return {
                alerts,
                hasText:
                  body.includes("Invalid shortcut: include at least Cmd, Ctrl, or Alt (or F1-F12).") ||
                  body.includes("无效快捷键：请至少包含 Cmd、Ctrl 或 Alt 修饰键（或 F1-F12）。"),
              };
            });
            check(
              "13a. Custom shortcut input rejects invalid chords with inline error",
              invalidCheck.hasText && invalidCheck.alerts.length > 0,
              JSON.stringify(invalidCheck),
            );
          }

          // 8b. Type valid shortcut and press Enter (onSubmitEditing)
          await customInput.click();
          await customInput.fill("Control+Shift+U");
          await customInput.press("Enter");
          await sleep(400);
          const storedFromInput = await waitForStored(
            (v) => v?.projectPickerShortcutPreset === "custom" && v?.projectPickerCustomShortcut === "Control+Shift+U",
          );
          check("13b. Pressing Enter in Custom shortcut input saves Control+Shift+U", storedFromInput);
        }

        const clickedRecord = await clickButtonInSection(
          page,
          ["Custom shortcut chord", "自定义按键组合"],
          ["Record keys", "录制按键"],
        );
        if (clickedRecord) {
          await sleep(150);
          await page.keyboard.press("Control+Shift+Y");
          await sleep(450);
          switchedCustom = true;
          const storedCustom = await waitForStored(
            (v) => v?.projectPickerShortcutPreset === "custom" && v?.projectPickerCustomShortcut === "Ctrl+Shift+Y",
          );
          check(
            "13c. Live Record keys captured Ctrl+Shift+Y and saved to finder-settings.json",
            storedCustom,
            JSON.stringify({
              preset: readStoredSettings()?.projectPickerShortcutPreset,
              custom: readStoredSettings()?.projectPickerCustomShortcut,
            }),
          );
          await page.screenshot({ path: path.join(SHOTS, "03-settings-custom-recorded.png") });

          // Verify configured shortcut works live on /new
          await page.goto(`http://127.0.0.1:${PORT}/new`, { waitUntil: "domcontentloaded" });
          await page.waitForSelector(TRIGGER, { timeout: 20_000 });
          await page.waitForSelector(COMPOSER, { timeout: 20_000 });
          await page.waitForSelector(`${TRIGGER}[aria-keyshortcuts="Control+Shift+Y"]`, { timeout: 20_000 });
          await sleep(150);

          const customAria = await page.evaluate((sel: string) => document.querySelector(sel)?.getAttribute("aria-keyshortcuts"), TRIGGER);
          await page.locator(COMPOSER).first().focus();
          await page.keyboard.press("Control+Shift+Y");
          const openedWithCustom = await page
            .waitForSelector(COMBOBOX, { timeout: 4_000 })
            .then(() => true, () => false);
          check(
            "14. Newly configured Ctrl+Shift+Y shortcut opens project picker on /new",
            customAria === "Control+Shift+Y" && openedWithCustom,
            `aria="${customAria}" opened=${openedWithCustom}`,
          );
          if (openedWithCustom) {
            await page.keyboard.press("Escape");
            await sleep(250);
          }

          // 8c. Switch to cmd_p preset via Settings UI dropdown, then test live on /new
          await page.goto(settingsUrl, { waitUntil: "domcontentloaded" });
          await page
            .waitForFunction(
              (titles: string[]) =>
                Array.from(document.querySelectorAll("*")).some(
                  (el) => el.children.length === 0 && titles.includes((el.textContent ?? "").trim()),
                ),
              ["Choose the project shortcut", "选择项目快捷键"],
              { timeout: 25_000 },
            )
            .catch(() => false);
          await sleep(400);
          const switchedCmdP = await selectPresetOption(page, "cmd_p", [
            "Cmd+P / Ctrl+P · New Workspace only",
            "Cmd+P · 仅新建工作区生效",
          ]);
          const storedCmdP = switchedCmdP && (await waitForStored((v) => v?.projectPickerShortcutPreset === "cmd_p"));

          await page.goto(`http://127.0.0.1:${PORT}/new`, { waitUntil: "domcontentloaded" });
          await page.waitForSelector(TRIGGER, { timeout: 20_000 });
          await page.waitForSelector(COMPOSER, { timeout: 20_000 });
          await page.waitForSelector(`${TRIGGER}[aria-keyshortcuts*="P"]`, { timeout: 20_000 });
          await sleep(150);

          const cmdPAria = await page.evaluate((sel: string) => document.querySelector(sel)?.getAttribute("aria-keyshortcuts"), TRIGGER);
          await page.locator(COMPOSER).first().focus();
          // Press Meta+P (Cmd+P) to open
          await page.keyboard.press("Meta+p");
          await sleep(350);
          const cmdPOpened = await page.$(COMBOBOX) !== null;
          // Press Meta+P a second time to toggle-close
          await page.keyboard.press("Meta+p");
          await sleep(400);
          const cmdPClosed = await page.$(COMBOBOX) === null;
          check(
            "15. Preset cmd_p (via Settings dropdown) opens and toggle-closes cleanly without race",
            storedCmdP && (cmdPAria === "Meta+P" || cmdPAria === "Control+P") && cmdPOpened && cmdPClosed,
            `saved=${storedCmdP} aria="${cmdPAria}" opened=${cmdPOpened} closed=${cmdPClosed}`,
          );

          // Restore default via Settings Reset default button
          await page.goto(settingsUrl, { waitUntil: "domcontentloaded" });
          await sleep(1200);
          const clickedReset = await clickButtonInSection(
            page,
            ["Choose the project shortcut", "选择项目快捷键"],
            ["Reset default", "恢复默认"],
          );
          if (clickedReset) {
            switchedCustom = false;
          }
          const restored = await waitForStored((v) => v?.projectPickerShortcutPreset === "cmd_shift_slash");
          check("16. Reset default restored cmd_shift_slash preset cleanly", restored);

          // 8d. Test compact mobile viewport (width: 500, height: 800)
          const compactPage = await browser.newPage({ viewport: { width: 500, height: 800 } });
          try {
            await compactPage.goto(`http://127.0.0.1:${PORT}/new`, { waitUntil: "domcontentloaded" });
            await compactPage.waitForSelector(TRIGGER, { timeout: 20_000 });
            await compactPage.waitForSelector(COMPOSER, { timeout: 20_000 });
            await compactPage.waitForSelector(`${TRIGGER}[aria-keyshortcuts]`, { timeout: 20_000 });
            await sleep(200);

            await compactPage.locator(COMPOSER).first().focus();
            await compactPage.keyboard.press("Meta+Shift+Slash");
            const compactSearchInput = await compactPage
              .waitForSelector(SEARCH_INPUT, { timeout: 5_000 })
              .then(() => true, () => false);
            // Wait past Paseo's 150ms useDismissKeyboardOnOpen Keyboard.dismiss() timer and our recovery check
            await sleep(400);

            const searchActiveInCompact = await compactPage.evaluate(
              (sel: string) => document.activeElement === document.querySelector(sel),
              SEARCH_INPUT,
            );

            // Toggle-close in compact mode
            await compactPage.keyboard.press("Meta+Shift+Slash");
            await sleep(500);
            const compactClosed = await compactPage.$(SEARCH_INPUT) === null;

            check(
              "17. Compact mobile mode (500x800) opens bottom sheet, focuses search, and toggle-closes",
              compactSearchInput && searchActiveInCompact && compactClosed,
              `searchInput=${compactSearchInput} focused=${searchActiveInCompact} closed=${compactClosed}`,
            );
          } finally {
            await compactPage.close();
          }

          // 8e. Command Center "Choose the project (New Workspace)" from an active workspace session
          await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
          await sleep(1200);
          const firstWsRow = page.locator('[data-testid^="sidebar-workspace-row-"]').first();
          if (await firstWsRow.isVisible().catch(() => false)) {
            await firstWsRow.click();
            await sleep(800);
          }
          await page.keyboard.press("Meta+k");
          await sleep(500);
          const ccInput = page
            .locator('input[placeholder*="Search"], input[placeholder*="Type a command"]')
            .first();
          await ccInput.fill("Choose the project");
          await sleep(400);
          const ccItem = page.getByText("Choose the project (New Workspace)").first();
          const ccVisible = await ccItem.isVisible().catch(() => false);
          if (ccVisible) {
            await ccItem.click();
            await sleep(1500);
          }
          const ccResult = await page.evaluate((sel: string) => ({
            onNew: location.pathname === "/new",
            trigger: Boolean(document.querySelector('[data-testid="new-workspace-project-picker-trigger"]')),
            combo: Boolean(document.querySelector('[data-testid="combobox-desktop-container"]')),
            search: Boolean(document.querySelector(sel)),
            focused: document.activeElement === document.querySelector(sel),
          }), SEARCH_INPUT);
          check(
            "18. Cmd+K Choose the project from workspace navigates to /new, opens picker, and focuses search",
            ccVisible && ccResult.onNew && ccResult.trigger && ccResult.combo && ccResult.search && ccResult.focused,
            JSON.stringify(ccResult),
          );
        }
      }
    }

    check("19. Zero fatal console errors during execution", consoleErrors.length === 0, `${consoleErrors.length} errors`);
  } finally {
    // Defensive reset if interrupted mid-test while on custom shortcut
    if (switchedCustom && page) {
      try {
        const settingsUrl = `http://127.0.0.1:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`;
        await page.goto(settingsUrl, { waitUntil: "domcontentloaded" });
        await sleep(800);
        const clickedCleanupReset = await clickButtonInSection(
          page,
          ["Choose the project shortcut", "选择项目快捷键"],
          ["Reset default", "恢复默认"],
        );
        if (clickedCleanupReset) {
          await waitForStored((v) => v?.projectPickerShortcutPreset === "cmd_shift_slash");
        }
      } catch {
        // Best-effort cleanup
      }
    }
    await browser.close();
    harness?.kill("SIGTERM");
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nResults: ${results.length - failed.length}/${results.length} passed · shots=${SHOTS}`);
  if (failed.length > 0) {
    console.error("Failures:", failed.map((f) => f.name).join(", "));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("E2E test error:", err);
  process.exit(1);
});
