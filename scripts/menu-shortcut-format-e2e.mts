/**
 * End-to-end verification of Paseo 0.16.2 sidebar context menu shortcut formatting
 * (Pin to top / Labels / Archive / Rename alignment) and instant `⌘L` label shortcut
 * with Paseo 0.16.2 MenuOverlay dismissal & cross-row target preservation:
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/menu-shortcut-format-e2e.mts [--port 6897]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6897) || 6897;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-menu-shortcut-format-e2e");

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok), detail });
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

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    // Pre-approve client plugin execution on Paseo 0.21+ fresh headless profiles
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true");
      } catch {
        // Ignore storage restrictions
      }
    });
    const consoleErrors: string[] = [];
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid^="sidebar-workspace-row-"]', { timeout: 20_000 });
    await sleep(1000);

    const visibleRows = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid^="sidebar-workspace-row-"]'))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 10;
        })
        .slice(0, 3)
        .map((el) => ({
          testId: el.getAttribute("data-testid") ?? "",
          text: (el.textContent ?? "").trim().slice(0, 60),
        })),
    );
    if (visibleRows.length < 2) {
      throw new Error(`Expected >= 2 visible sidebar rows, got ${visibleRows.length}`);
    }

    // 1. Activate Row 0
    const row0 = page.locator(`[data-testid="${visibleRows[0].testId}"]:visible`).first();
    await row0.click();
    await page.waitForSelector('textarea[data-composer-input]', { timeout: 15_000 });
    await sleep(600);

    // 2. Hover Row 0 and open ⋮ context menu
    const r0Box = await row0.boundingBox();
    if (!r0Box) throw new Error("Row 0 bounding box unavailable");
    await page.mouse.move(r0Box.x + r0Box.width / 2, r0Box.y + r0Box.height / 2);
    await sleep(250);
    await page.mouse.click(r0Box.x + r0Box.width - 14, r0Box.y + r0Box.height / 2);
    await page.waitForSelector('[data-testid^="sidebar-workspace-menu-rename-"]', { timeout: 4_000 });
    await sleep(350);

    // Capture menu screenshot for visual inspection
    const menuClip = await page.evaluate(() => {
      const el = document.querySelector('[data-testid^="sidebar-workspace-menu-rename-"]');
      const surface = el?.closest('[data-menu-surface="true"]') ?? el?.parentElement?.parentElement;
      const r = surface?.getBoundingClientRect();
      return r
        ? {
            x: Math.max(0, r.x - 10),
            y: Math.max(0, r.y - 10),
            width: Math.min(460, r.width + 20),
            height: Math.min(500, r.height + 20),
          }
        : null;
    });
    const menuShotPath = path.join(SHOTS, "menu-after.png");
    if (menuClip) {
      await page.screenshot({ path: menuShotPath, clip: menuClip });
    } else {
      await page.screenshot({ path: menuShotPath });
    }
    console.log(`Saved menu screenshot: ${menuShotPath}`);

    // Measure exact geometry of Rename, Pin, Labels, Archive
    const geom = await page.evaluate(() => {
      const inspectRow = (prefix: string) => {
        const rows = Array.from(document.querySelectorAll(`[data-testid^="${prefix}"]`)).filter(
          (el) => el.getAttribute("data-paseo-finder-shortcut-hint") !== "true",
        );
        const row = rows[0] as HTMLElement | undefined;
        if (!row) return null;
        const rr = row.getBoundingClientRect();
        const children = Array.from(row.children).map((c) => {
          const r = c.getBoundingClientRect();
          return {
            tag: c.tagName,
            testId: c.getAttribute("data-testid"),
            isHint: c.getAttribute("data-paseo-finder-shortcut-hint") === "true",
            text: (c.textContent ?? "").trim(),
            left: Math.round(r.left * 10) / 10,
            right: Math.round(r.right * 10) / 10,
            width: Math.round(r.width * 10) / 10,
            height: Math.round(r.height * 10) / 10,
            marginLeft: getComputedStyle(c).marginLeft,
          };
        });
        return {
          rowLeft: Math.round(rr.left * 10) / 10,
          rowRight: Math.round(rr.right * 10) / 10,
          children,
        };
      };
      return {
        rename: inspectRow("sidebar-workspace-menu-rename-"),
        pin: inspectRow("sidebar-workspace-menu-pin-"),
        labels: inspectRow("sidebar-workspace-menu-labels-"),
        archive: inspectRow("sidebar-workspace-menu-archive-"),
      };
    });
    console.log("GEOMETRY:", JSON.stringify(geom, null, 2));

    const renameText = geom.rename?.children[1];
    const renameBadge = geom.rename?.children.find((c: any) => c.isHint);
    const pinText = geom.pin?.children[1];
    const pinBadge = geom.pin?.children.find((c: any) => c.isHint);
    const labelsText = geom.labels?.children[1];
    const labelsBadge = geom.labels?.children.find((c: any) => c.isHint);
    const labelsChevron = geom.labels?.children[geom.labels.children.length - 1];
    const archiveBadge = geom.archive?.children.find((c: any) => c.isHint);
    const archiveNative = geom.archive?.children[geom.archive.children.length - 1];

    check(
      "Pin to top/Unpin text stays left-aligned with Rename (never pushed after badge)",
      Boolean(
        pinText &&
          renameText &&
          pinBadge &&
          !pinText.isHint &&
          Math.abs(pinText.left - renameText.left) <= 2 &&
          pinBadge.left > pinText.right,
      ),
      `pinText.left=${pinText?.left}, renameText.left=${renameText?.left}, pinBadge.left=${pinBadge?.left}`,
    );

    check(
      "Pin badge (⌘⌥P) right-aligns flush with Rename badge (⌥R)",
      Boolean(pinBadge && renameBadge && Math.abs(pinBadge.right - renameBadge.right) <= 2),
      `pinBadge.right=${pinBadge?.right}, renameBadge.right=${renameBadge?.right}`,
    );

    check(
      "Labels badge (⌘L) sits right-aligned directly beside '>' chevron (no 50/50 mid-row float)",
      Boolean(
        labelsText &&
          labelsBadge &&
          labelsChevron &&
          labelsBadge.left > labelsText.right &&
          labelsChevron.left - labelsBadge.right >= 2 &&
          labelsChevron.left - labelsBadge.right <= 12,
      ),
      `gap(badge->chevron)=${labelsChevron && labelsBadge ? (labelsChevron.left - labelsBadge.right).toFixed(1) : "n/a"}px`,
    );

    check(
      "Archive badge (⌫) sits right-aligned directly beside native '⇧⌘⌫' pill with compact gap",
      Boolean(
        archiveBadge &&
          archiveNative &&
          archiveNative.left - archiveBadge.right >= 1 &&
          archiveNative.left - archiveBadge.right <= 8 &&
          renameBadge &&
          Math.abs(archiveNative.right - renameBadge.right) <= 2,
      ),
      `gap(⌫->⇧⌘⌫)=${archiveNative && archiveBadge ? (archiveNative.left - archiveBadge.right).toFixed(1) : "n/a"}px, archiveNative.right=${archiveNative?.right}, renameBadge.right=${renameBadge?.right}`,
    );

    // Close menu before next check
    await page.keyboard.press("Escape");
    await sleep(250);

    // 3. Open context menu on Row 1 (DIFFERENT from active Row 0!) and press Meta+l
    const row1 = page.locator(`[data-testid="${visibleRows[1].testId}"]:visible`).first();
    const r1Box = await row1.boundingBox();
    if (!r1Box) throw new Error("Row 1 bounding box unavailable");
    await row1.click({ button: "right" });
    try {
      await page.waitForSelector('[data-testid^="sidebar-workspace-menu-labels-"]', { timeout: 2_000 });
    } catch {
      await page.mouse.move(r1Box.x + r1Box.width / 2, r1Box.y + r1Box.height / 2);
      await sleep(300);
      await page.mouse.click(r1Box.x + r1Box.width - 14, r1Box.y + r1Box.height / 2);
      await page.waitForSelector('[data-testid^="sidebar-workspace-menu-labels-"]', { timeout: 4_000 });
    }
    await sleep(250);

    const openMenuTargetTid = await page.evaluate(
      () => document.querySelector('[data-testid^="sidebar-workspace-menu-labels-"]')?.getAttribute("data-testid") ?? "",
    );

    // Instrument composer focus to confirm Paseo native Cmd+L does not steal focus
    await page.evaluate(() => {
      (window as any).__composerFocusCount = 0;
      const ta = document.querySelector("textarea[data-composer-input]");
      ta?.addEventListener("focus", () => {
        (window as any).__composerFocusCount += 1;
      });
    });

    const t0 = Date.now();
    await page.keyboard.press("Meta+l");
    await page.waitForSelector('[data-testid="paseo-finder-quick-thread-bar"]', { timeout: 3_000 });
    const openMs = Date.now() - t0;
    await sleep(150);

    const barState = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="paseo-finder-quick-thread-bar"]');
      const inputs = bar ? Array.from(bar.querySelectorAll("input")) : [];
      const header = bar?.firstElementChild?.firstElementChild?.textContent ?? "";
      return {
        barExists: Boolean(bar),
        menuStillOpen: Boolean(document.querySelector('[data-menu-surface="true"]')),
        header,
        titleInputVal: inputs[0]?.value ?? "",
        activeTag: document.activeElement?.tagName ?? "",
        activePlaceholder: document.activeElement?.getAttribute?.("placeholder") ?? "",
        composerFocusCount: (window as any).__composerFocusCount ?? 0,
      };
    });

    const barClip = await page.evaluate(() => {
      const r = document.querySelector('[data-testid="paseo-finder-quick-thread-bar"]')?.getBoundingClientRect();
      return r
        ? {
            x: Math.max(0, r.x - 10),
            y: Math.max(0, r.y - 10),
            width: r.width + 20,
            height: r.height + 20,
          }
        : null;
    });
    const barShotPath = path.join(SHOTS, "labels-bar-after.png");
    if (barClip) await page.screenshot({ path: barShotPath, clip: barClip });
    console.log(`Saved labels bar screenshot: ${barShotPath}`);

    check(
      "Cmd+L dismisses Paseo 0.16.2 native context menu cleanly (zero overlap)",
      barState.barExists && !barState.menuStillOpen,
      `barExists=${barState.barExists}, menuStillOpen=${barState.menuStillOpen}`,
    );

    check(
      "Cmd+L opens Quick Labels Bar instantly via Metro store (< 350ms incl. Playwright IPC)",
      openMs < 350,
      `openMs=${openMs}ms`,
    );

    // Check Row 1 title match (strip leading project monogram character from sidebar row text)
    const row1Snippet = visibleRows[1].text.slice(1, 22).trim();
    check(
      "Cmd+L with Row 1 menu open targets Row 1 (not active Row 0)",
      Boolean(
        openMenuTargetTid.includes(visibleRows[1].testId.replace("sidebar-workspace-row-", "")) &&
          barState.titleInputVal.includes(row1Snippet),
      ),
      `titleVal=${JSON.stringify(barState.titleInputVal)}, row1Snippet=${JSON.stringify(row1Snippet)}`,
    );

    check(
      "Quick Labels Bar header shows active shortcuts (⌥R · ⌘L) and focuses label input without composer focus theft",
      barState.header.includes("⌥R · ⌘L") &&
        barState.activeTag === "INPUT" &&
        barState.composerFocusCount === 0,
      `header=${JSON.stringify(barState.header)}, activeTag=${barState.activeTag}, composerFocusCount=${barState.composerFocusCount}`,
    );

    // 4. Pressing Meta+l a second time toggles the bar closed
    await page.keyboard.press("Meta+l");
    await sleep(200);
    const barAfterToggle = await page.evaluate(() =>
      Boolean(document.querySelector('[data-testid="paseo-finder-quick-thread-bar"]')),
    );
    check("2nd Cmd+L toggles Quick Labels Bar closed cleanly", !barAfterToggle);

    // 5. Cold-reload straight onto the active workspace URL (same listener order as Paseo.app Electron
    //    and post-reload, where Paseo's attachDomKeyboardSource registers BEFORE plugins) and verify
    //    keyBelongsToDomPopover yields Cmd+L so Paseo does NOT steal it via stopImmediatePropagation!
    const activeWorkspaceUrl = page.url();
    await page.goto(activeWorkspaceUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("textarea[data-composer-input]", { timeout: 20_000 });
    await sleep(1000);

    const coldCmdL = await page.evaluate(() => {
      const ta = document.querySelector("textarea[data-composer-input]");
      let composerFocused = 0;
      ta?.addEventListener("focus", () => {
        composerFocused += 1;
      });
      (document.activeElement as HTMLElement | null)?.blur?.();

      // Dispatch genuine DOM Meta+l (exact event Electron delivers to window capture)
      const ev = new KeyboardEvent("keydown", {
        key: "l",
        code: "KeyL",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);
      return {
        composerFocused,
        defaultPrevented: ev.defaultPrevented,
        barExists: Boolean(document.querySelector('[data-testid="paseo-finder-quick-thread-bar"]')),
      };
    });
    check(
      "Direct workspace load (Paseo root listener ahead of plugin): DOM Cmd+L yields to Quick Labels Bar without focusing composer",
      coldCmdL.barExists && coldCmdL.defaultPrevented && coldCmdL.composerFocused === 0,
      `barExists=${coldCmdL.barExists}, defaultPrevented=${coldCmdL.defaultPrevented}, composerFocused=${coldCmdL.composerFocused}`,
    );

    // Close Quick Labels Bar, then verify Cmd+I natively focuses the message composer!
    await page.keyboard.press("Escape");
    await sleep(150);
    const cmdIFocus = await page.evaluate(() => {
      const overridesRaw = localStorage.getItem("@paseo:keyboard-shortcut-overrides");
      (document.activeElement as HTMLElement | null)?.blur?.();
      const ev = new KeyboardEvent("keydown", {
        key: "i",
        code: "KeyI",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);
      return {
        overridesRaw,
        defaultPrevented: ev.defaultPrevented,
        activeComposer: Boolean(document.activeElement?.hasAttribute?.("data-composer-input")),
        activeTag: document.activeElement?.tagName ?? "",
      };
    });
    check(
      "Rebound native Cmd+I focuses message composer input and persists in @paseo:keyboard-shortcut-overrides",
      cmdIFocus.activeComposer &&
        Boolean(cmdIFocus.overridesRaw?.includes('"message-input-focus-cmd-l-mac":"Cmd+I"')),
      `activeComposer=${cmdIFocus.activeComposer}, activeTag=${cmdIFocus.activeTag}, overrides=${cmdIFocus.overridesRaw}`,
    );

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
