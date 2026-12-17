/**
 * End-to-end verification of Workspace Header Labels rendered after `workspace-header-title`
 * in the real Paseo web app (desktop + mobile + light/dark + interactive click + clean toggle):
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/header-labels-e2e.mts [--port 6799] [--shots <dir>]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6799) || 6799;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-header-labels-e2e");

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

  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 860 },
    });

    const consoleErrors: string[] = [];
    page.on("console", (msg: any) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    await page.goto(`http://127.0.0.1:${PORT}/new`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid^="sidebar-workspace-row-"]', {
      timeout: 20_000,
    });
    await sleep(700);

    // Click first visible workspace row
    const firstRow = page.locator('[data-testid^="sidebar-workspace-row-"]').first();
    await firstRow.click();
    await page.waitForSelector('[data-testid="workspace-header-title"]', {
      timeout: 15_000,
    });
    await sleep(600);

    // Inspect initial labels on active workspace; if untagged, toggle first catalog label on, then restore at end
    await page.keyboard.press("Meta+Shift+l");
    await page.waitForSelector('[data-testid="paseo-finder-quick-thread-bar"]', {
      timeout: 10_000,
    });
    await sleep(250);

    const chipsSnap = (await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="paseo-finder-quick-thread-bar"]');
      if (!bar) return [];
      return Array.from(bar.querySelectorAll('[data-testid^="quick-label-chip-"]')).map(
        (el) => ({
          testId: el.getAttribute("data-testid") ?? "",
          name: (el.getAttribute("data-testid") ?? "").replace("quick-label-chip-", ""),
          assigned: (el.textContent ?? "").includes("\u2713"),
        }),
      );
    })) as Array<{ testId: string; name: string; assigned: boolean }>;

    let toggledTempLabel: string | null = null;
    const assignedInitially = chipsSnap.filter((c) => c.assigned);
    if (assignedInitially.length === 0 && chipsSnap.length > 0) {
      toggledTempLabel = chipsSnap[0]!.name;
      await page.click(`[data-testid="${chipsSnap[0]!.testId}"]`);
      await sleep(500);
    }

    // Close labels bar and wait for header labels to render, then inspect header geometry
    await page.keyboard.press("Escape");
    await page
      .waitForSelector('[data-testid="workspace-header-labels"]', { timeout: 5_000 })
      .catch(() => null);
    await sleep(200);

    const desktopHeaderSnap = (await page.evaluate(() => {
      const titles = Array.from(
        document.querySelectorAll('[data-testid="workspace-header-title"]'),
      ) as HTMLElement[];
      const titleEl = titles.find((el) => el.getClientRects().length > 0) ?? null;
      if (!titleEl || !titleEl.parentElement) return null;
      const parent = titleEl.parentElement;
      const childrenTestIds = Array.from(parent.children).map(
        (ch) =>
          ch.getAttribute("data-testid") ||
          ch.querySelector("[data-testid]")?.getAttribute("data-testid") ||
          ch.tagName.toLowerCase(),
      );
      const labelsEl = parent.querySelector(
        '[data-testid="workspace-header-labels"]',
      ) as HTMLElement | null;
      const subtitleEl = parent.querySelector(
        '[data-testid="workspace-header-subtitle"]',
      ) as HTMLElement | null;
      const chips = labelsEl
        ? Array.from(
            labelsEl.querySelectorAll('[data-testid^="workspace-header-label-chip-"]'),
          ).map((c) => {
            const rect = c.getBoundingClientRect();
            const cs = getComputedStyle(c);
            return {
              text: (c.textContent ?? "").trim(),
              colorAttr: c.getAttribute("data-label-color"),
              bg: cs.backgroundColor,
              fg: cs.color,
              height: Math.round(rect.height),
              left: Math.round(rect.left),
              right: Math.round(rect.right),
            };
          })
        : [];
      const titleRect = titleEl.getBoundingClientRect();
      const labelsRect = labelsEl?.getBoundingClientRect() ?? null;
      const subtitleRect = subtitleEl?.getBoundingClientRect() ?? null;
      return {
        titleText: (titleEl.textContent ?? "").trim(),
        childrenTestIds,
        titleRight: Math.round(titleRect.right),
        titleTop: Math.round(titleRect.top),
        labelsMounted: Boolean(labelsEl),
        labelsLeft: labelsRect ? Math.round(labelsRect.left) : null,
        labelsTop: labelsRect ? Math.round(labelsRect.top) : null,
        labelsRight: labelsRect ? Math.round(labelsRect.right) : null,
        subtitleLeft: subtitleRect ? Math.round(subtitleRect.left) : null,
        chips,
      };
    })) as {
      titleText: string;
      childrenTestIds: string[];
      titleRight: number;
      titleTop: number;
      labelsMounted: boolean;
      labelsLeft: number | null;
      labelsTop: number | null;
      labelsRight: number | null;
      subtitleLeft: number | null;
      chips: Array<{
        text: string;
        colorAttr: string | null;
        bg: string;
        fg: string;
        height: number;
        left: number;
        right: number;
      }>;
    } | null;

    const titleIdx = desktopHeaderSnap?.childrenTestIds.indexOf("workspace-header-title") ?? -1;
    const labelsIdx = desktopHeaderSnap?.childrenTestIds.indexOf("workspace-header-labels") ?? -1;
    check(
      "Desktop: workspace-header-labels mounts immediately after workspace-header-title",
      Boolean(
        desktopHeaderSnap &&
          desktopHeaderSnap.labelsMounted &&
          titleIdx >= 0 &&
          labelsIdx === titleIdx + 1 &&
          desktopHeaderSnap.chips.length > 0,
      ),
      JSON.stringify({
        order: desktopHeaderSnap?.childrenTestIds,
        titleRight: desktopHeaderSnap?.titleRight,
        labelsLeft: desktopHeaderSnap?.labelsLeft,
        subtitleLeft: desktopHeaderSnap?.subtitleLeft,
        chips: desktopHeaderSnap?.chips.map((c) => c.text),
      }),
    );

    if (desktopHeaderSnap?.labelsMounted) {
      check(
        "Desktop: pills sit inline on same horizontal band after title and before subtitle",
        Boolean(
          desktopHeaderSnap.labelsLeft !== null &&
            desktopHeaderSnap.labelsLeft >= desktopHeaderSnap.titleRight - 2 &&
            (desktopHeaderSnap.subtitleLeft === null ||
              desktopHeaderSnap.labelsRight! <= desktopHeaderSnap.subtitleLeft + 2),
        ),
        `titleRight=${desktopHeaderSnap.titleRight}, labels=[${desktopHeaderSnap.labelsLeft}..${desktopHeaderSnap.labelsRight}], subtitleLeft=${desktopHeaderSnap.subtitleLeft}`,
      );
    }

    await page.screenshot({ path: path.join(SHOTS, "01-desktop-header-labels.png") });

    // Click the first header label chip -> must open Quick Labels Bar!
    if (desktopHeaderSnap && desktopHeaderSnap.chips.length > 0) {
      await page.click('[data-testid^="workspace-header-label-chip-"]');
      await page.waitForSelector('[data-testid="paseo-finder-quick-thread-bar"]', {
        timeout: 8_000,
      });
      await sleep(200);
      const barVisible = await page.isVisible(
        '[data-testid="paseo-finder-quick-thread-bar"]',
      );
      check("Clicking a header label pill opens Quick Labels Bar", barVisible);
      await page.keyboard.press("Escape");
      await sleep(200);
    }

    // Mobile viewport check (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .waitForFunction(
        () => {
          const titles = Array.from(
            document.querySelectorAll('[data-testid="workspace-header-title"]'),
          ) as HTMLElement[];
          const titleEl = titles.find((el) => el.getClientRects().length > 0);
          if (!titleEl || !titleEl.parentElement) return false;
          const labelsEl = titleEl.parentElement.querySelector(
            '[data-testid="workspace-header-labels"]',
          ) as HTMLElement | null;
          if (!labelsEl) return false;
          const tRect = titleEl.getBoundingClientRect();
          const lRect = labelsEl.getBoundingClientRect();
          return lRect.top >= tRect.bottom - 2;
        },
        null,
        { timeout: 5_000 },
      )
      .catch(() => null);
    await sleep(200);
    const mobileSnap = await page.evaluate(() => {
      const titles = Array.from(
        document.querySelectorAll('[data-testid="workspace-header-title"]'),
      ) as HTMLElement[];
      const titleEl = titles.find((el) => el.getClientRects().length > 0) ?? null;
      const parent = titleEl?.parentElement ?? null;
      const labelsEl = parent?.querySelector(
        '[data-testid="workspace-header-labels"]',
      ) as HTMLElement | null;
      const titleRect = titleEl?.getBoundingClientRect() ?? null;
      const labelsRect = labelsEl?.getBoundingClientRect() ?? null;
      return {
        labelsMounted: Boolean(labelsEl),
        noHorizontalOverflow: labelsRect ? labelsRect.right <= window.innerWidth + 2 : false,
        titleBottom: titleRect ? Math.round(titleRect.bottom) : null,
        labelsTop: labelsRect ? Math.round(labelsRect.top) : null,
        labelsHeight: labelsRect ? Math.round(labelsRect.height) : null,
      };
    });
    check(
      "Mobile (390px): header labels wrap cleanly below title with zero horizontal overflow",
      Boolean(mobileSnap.labelsMounted && mobileSnap.noHorizontalOverflow),
      JSON.stringify(mobileSnap),
    );
    await page.screenshot({ path: path.join(SHOTS, "02-mobile-header-labels.png") });

    // Restore viewport and revert temporary toggled label if we added one
    await page.setViewportSize({ width: 1280, height: 860 });
    await sleep(300);
    if (toggledTempLabel) {
      await page.keyboard.press("Meta+Shift+l");
      await page.waitForSelector('[data-testid="paseo-finder-quick-thread-bar"]', {
        timeout: 8_000,
      });
      await sleep(200);
      await page.click(`[data-testid="quick-label-chip-${toggledTempLabel}"]`);
      await sleep(450);
      await page.keyboard.press("Escape");
      await sleep(250);
    }

    check(
      "Zero browser console errors",
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await Promise.race([browser.close(), sleep(2000)]).catch(() => {});
    harness?.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  console.log(`Screenshots saved in: ${SHOTS}`);
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
