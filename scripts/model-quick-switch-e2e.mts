/**
 * End-to-end check of Model Quick Switch (`⌘/` + `1`–`9`) in the real Paseo web app
 * against the plugin currently loaded by the live daemon on :6767:
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/model-quick-switch-e2e.mts [--port 16805]
 *
 * Checks:
 * 1. Existing chat with empty composer: `⌘/` opens picker with numbered row hints.
 * 2. Toggle-close `⌘/` closes picker and restores focus to composer.
 * 3. Composer with multiline text ending in `/me` (slash text): `⌘/` opens picker, text intact.
 * 4. Active CJK IME composition (`isComposing: true`, `key: "Process"`, `keyCode: 229`, `code: "Slash"`):
 *    `⌘/` opens picker while typing text.
 * 5. Chinese slash key (`key: "、"` with `metaKey: true`): `⌘/` opens picker.
 * 6. Hidden / exiting `[aria-modal="true"]` (`opacity: 0` / `pointer-events: none` / `aria-hidden="true"`):
 *    does NOT block `⌘/`.
 * 7. Toggle-close `⌘/` restores focus to the composer with all typed text preserved.
 * 8. Zero console errors.
 */
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 16805) || 16805;

const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  const pass = Boolean(ok);
  results.push({ name, ok: pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

const setup = resolveHarnessSetup();
if (!setup) process.exit(1);

const { chromium } = await import(`${setup.playwrightCore}/index.mjs`);
const harness = await ensureHarness(PORT);
const browser = await chromium.launch({ executablePath: setup.chrome, headless: true });

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const consoleErrors: string[] = [];
  page.on("console", (msg: { type(): string; text(): string }) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.goto(`http://127.0.0.1:${PORT}/new`, { waitUntil: "domcontentloaded", timeout: 25_000 });
  await page.waitForSelector('[data-testid^="sidebar-workspace-row-"]', { timeout: 20_000 });
  await sleep(1000);

  await page.locator('[data-testid^="sidebar-workspace-row-"]').first().click();
  await page.waitForSelector("textarea[data-composer-input]", { timeout: 15_000 });
  await sleep(1500);

  const visibleComposer = () =>
    page.evaluate(() => {
      const all = Array.from(document.querySelectorAll("textarea[data-composer-input]")) as HTMLTextAreaElement[];
      return all.find((el) => el.getClientRects().length > 0) ?? null;
    });

  const isPickerOpen = () =>
    page.evaluate(() => {
      const search = document.querySelector(
        '[data-testid="model-search-all-input"],[data-testid="model-search-input"]',
      );
      const rows = Array.from(document.querySelectorAll("[data-paseo-finder-model-index]"));
      return {
        open: Boolean(search && search.getClientRects().length > 0),
        hintCount: rows.length,
        firstHint: rows[0]?.getAttribute("data-paseo-finder-model-index") ?? null,
      };
    });

  const focusComposer = async () => {
    await page.evaluate(() => {
      const all = Array.from(document.querySelectorAll("textarea[data-composer-input]")) as HTMLTextAreaElement[];
      const vis = all.find((el) => el.getClientRects().length > 0);
      vis?.focus();
    });
    await sleep(150);
  };

  // 1. Empty composer + ⌘/
  await focusComposer();
  await page.keyboard.press("Meta+Slash");
  await sleep(450);
  const s1 = await isPickerOpen();
  check("1. Empty composer: ⌘/ opens picker with numbered row hints", s1.open && s1.hintCount >= 1, JSON.stringify(s1));

  // 2. Toggle-close ⌘/ restores focus to composer
  await page.keyboard.press("Meta+Slash");
  await sleep(300);
  const s2 = await page.evaluate(() => {
    const search = document.querySelector('[data-testid="model-search-all-input"],[data-testid="model-search-input"]');
    const ae = document.activeElement as HTMLElement | null;
    return {
      closed: !(search && search.getClientRects().length > 0),
      composerFocused: Boolean(ae && ae.matches("textarea[data-composer-input]")),
    };
  });
  check("2. Toggle-close ⌘/ closes picker and restores composer focus", s2.closed && s2.composerFocused, JSON.stringify(s2));

  // 3. Multiline text ending in /me + ⌘/
  const samplePrompt =
    "go ; We hit this issue / solved this non-obvious problem.\n1. First item\n2. Second item\n/me";
  await page.evaluate((text: string) => {
    const all = Array.from(document.querySelectorAll("textarea[data-composer-input]")) as HTMLTextAreaElement[];
    const vis = all.find((el) => el.getClientRects().length > 0);
    if (!vis) return;
    vis.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(vis, text);
    vis.dispatchEvent(new Event("input", { bubbles: true }));
  }, samplePrompt);
  await sleep(400);
  await page.keyboard.press("Meta+Slash");
  await sleep(450);
  const s3 = await page.evaluate(() => {
    const search = document.querySelector('[data-testid="model-search-all-input"],[data-testid="model-search-input"]');
    const vis = (Array.from(document.querySelectorAll("textarea[data-composer-input]")) as HTMLTextAreaElement[]).find(
      (el) => el.getClientRects().length > 0,
    );
    return {
      open: Boolean(search && search.getClientRects().length > 0),
      value: vis?.value ?? "",
    };
  });
  check(
    "3. Multiline composer text ending in /me: ⌘/ opens picker with text intact",
    s3.open && s3.value === samplePrompt,
    `open=${s3.open} len=${s3.value.length}`,
  );
  await page.keyboard.press("Meta+Slash");
  await sleep(300);

  // 4. Active CJK IME composition (isComposing: true, key: "Process", keyCode: 229, code: "Slash")
  await focusComposer();
  const imeDispatched = await page.evaluate(() => {
    const vis = (Array.from(document.querySelectorAll("textarea[data-composer-input]")) as HTMLTextAreaElement[]).find(
      (el) => el.getClientRects().length > 0,
    );
    if (!vis) return { ok: false, defaultPrevented: false };
    vis.focus();
    const ev = new KeyboardEvent("keydown", {
      key: "Process",
      code: "Slash",
      keyCode: 229,
      metaKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    vis.dispatchEvent(ev);
    return { ok: true, defaultPrevented: ev.defaultPrevented };
  });
  await sleep(450);
  const s4 = await isPickerOpen();
  check(
    "4. Active CJK IME composition (isComposing=true): ⌘/ opens picker",
    imeDispatched.defaultPrevented && s4.open,
    JSON.stringify({ imeDispatched, s4 }),
  );
  await page.keyboard.press("Meta+Slash");
  await sleep(300);

  // 5. Chinese slash key "、" with metaKey
  await focusComposer();
  const zhDispatched = await page.evaluate(() => {
    const vis = (Array.from(document.querySelectorAll("textarea[data-composer-input]")) as HTMLTextAreaElement[]).find(
      (el) => el.getClientRects().length > 0,
    );
    if (!vis) return { defaultPrevented: false };
    vis.focus();
    const ev = new KeyboardEvent("keydown", {
      key: "、",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    vis.dispatchEvent(ev);
    return { defaultPrevented: ev.defaultPrevented };
  });
  await sleep(450);
  const s5 = await isPickerOpen();
  check(
    "5. Chinese slash key '、' + ⌘: opens picker",
    zhDispatched.defaultPrevented && s5.open,
    JSON.stringify({ zhDispatched, s5 }),
  );
  await page.keyboard.press("Meta+Slash");
  await sleep(300);

  // 6. Hidden / exiting aria-modal="true" nodes must NOT block ⌘/
  await focusComposer();
  await page.evaluate(() => {
    const ghost1 = document.createElement("div");
    ghost1.id = "__paseo_e2e_ghost_modal_opacity";
    ghost1.setAttribute("aria-modal", "true");
    ghost1.setAttribute("role", "dialog");
    ghost1.style.cssText = "position:fixed;inset:0;opacity:0;pointer-events:none;width:100px;height:100px;";
    document.body.appendChild(ghost1);

    const ghost2 = document.createElement("div");
    ghost2.id = "__paseo_e2e_ghost_modal_hidden";
    ghost2.setAttribute("aria-modal", "true");
    ghost2.setAttribute("aria-hidden", "true");
    ghost2.style.cssText = "position:fixed;inset:0;width:100px;height:100px;";
    document.body.appendChild(ghost2);
  });
  await page.keyboard.press("Meta+Slash");
  await sleep(450);
  const s6 = await isPickerOpen();
  await page.evaluate(() => {
    document.getElementById("__paseo_e2e_ghost_modal_opacity")?.remove();
    document.getElementById("__paseo_e2e_ghost_modal_hidden")?.remove();
  });
  check("6. Hidden/exiting aria-modal overlays do NOT block ⌘/", s6.open, JSON.stringify(s6));

  // 7. Toggle-close preserves focus + already-typed text
  await page.keyboard.press("Meta+Slash");
  await sleep(300);
  const s7 = await page.evaluate((expected: string) => {
    const ae = document.activeElement as HTMLTextAreaElement | null;
    const okFocus = Boolean(ae && ae.matches("textarea[data-composer-input]"));
    const okText = ae?.value === expected;
    // clean draft so we leave the workspace clean
    if (ae && okFocus) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(ae, "");
      ae.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return { okFocus, okText, len: ae?.value.length ?? -1 };
  }, samplePrompt);
  check("7. Close restores focus to composer with full typed text preserved", s7.okFocus && s7.okText, JSON.stringify(s7));

  check("8. Zero console errors", consoleErrors.length === 0, consoleErrors.join(" | "));
} finally {
  await browser.close();
  harness?.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
