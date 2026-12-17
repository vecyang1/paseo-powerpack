/**
 * Live headless E2E verification for Deferred-Tool Stuck Thread Guard & Unstick UI
 * inside `Settings -> Plugins -> File Inspector & Finder -> Startup Auto-Pull-Up & Interrupted Agent Reconciler (/pull-up)`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const PORT = Number(process.env.PASEO_PROBE_PORT ?? "6796");
const OUT_DIR =
  process.env.PASEO_E2E_SCREENSHOT_DIR ??
  path.join(os.tmpdir(), "paseo-powerpack-e2e", "deferred-tool-guard");

const setup = resolveHarnessSetup();
if (!setup) {
  process.exit(1);
}

const require = createRequire(import.meta.url);
const { chromium } = require(setup.playwrightCore) as {
  chromium: { launch: (opts: Record<string, unknown>) => Promise<any> };
};

fs.mkdirSync(OUT_DIR, { recursive: true });
const harness = await ensureHarness(PORT);
let browser: { newContext: (opts: Record<string, unknown>) => Promise<any>; close: () => Promise<void> } | null = null;

try {
  browser = await chromium.launch({
    executablePath: setup.chrome,
    headless: true,
    args: ["--no-sandbox", "--disable-gpu"],
  });

  const context = await browser!.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (err: Error) => pageErrors.push(err.message));

  await page.goto(`http://127.0.0.1:${PORT}/`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await page.waitForFunction(
    () => Boolean((window as any).__paseoFinderSendAckGuard?.getStatus?.()?.installed),
    undefined,
    { timeout: 30_000 },
  );
  await page.goto(`http://127.0.0.1:${PORT}/settings/general`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await page.waitForSelector('[data-testid="settings-host-section-host"]', { timeout: 25_000 });
  await page.click('[data-testid="settings-host-section-host"]');
  await sleep(600);
  const sid = String(page.url()).split("/settings/hosts/")[1]?.split("/")[0] ?? "";
  assert.ok(sid, `Failed to resolve host serverId from ${page.url()}`);

  await page.goto(
    `http://127.0.0.1:${PORT}/settings/hosts/${sid}/plugins/file-inspector-finder/finder-settings`,
    { waitUntil: "domcontentloaded", timeout: 30_000 },
  );

  // Wait for our Startup Auto-Pull-Up & Interrupted Agent Reconciler section to hydrate via live RPC
  await page.waitForFunction(
    () => {
      const txt = document.body?.innerText || "";
      return (
        (txt.includes("Deferred-tool guard:") || txt.includes("后台挂起工具守卫:")) &&
        (txt.includes("Unstick Stuck") || txt.includes("解除挂起会话")) &&
        (txt.includes("Reset Guard Defaults") || txt.includes("恢复守卫默认阈值"))
      );
    },
    undefined,
    { timeout: 65_000 },
  );

  // Scroll the Deferred-tool guard section into view and capture screenshot
  const sectionHandle = await page.evaluateHandle(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const t = node.textContent || "";
      if (t.includes("Deferred-tool guard:") || t.includes("后台挂起工具守卫:")) {
        let el = node.parentElement;
        for (let i = 0; i < 6 && el; i++) {
          if (
            (el.innerText || "").includes("Unstick Stuck") ||
            (el.innerText || "").includes("解除挂起会话")
          ) {
            el.scrollIntoView({ block: "center" });
            return el;
          }
          el = el.parentElement;
        }
      }
    }
    return document.body;
  });

  await sleep(400);
  const shotPath = path.join(OUT_DIR, "deferred-tool-guard-settings.png");
  const el = sectionHandle.asElement();
  if (el) {
    await el.screenshot({ path: shotPath });
  } else {
    await page.screenshot({ path: shotPath });
  }
  const snippet = await page.evaluate(() => {
    const txt = document.body?.innerText || "";
    const idx = txt.indexOf("Deferred-tool guard:");
    const zhIdx = txt.indexOf("后台挂起工具守卫:");
    const pos = idx >= 0 ? idx : zhIdx;
    return pos >= 0 ? txt.slice(Math.max(0, pos - 240), pos + 360) : "";
  });
  console.log("[e2e] section snippet:\n", snippet);
  console.log("[e2e] screenshot saved:", shotPath);

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
  assert.ok(
    snippet.includes("overlay=patched") || snippet.includes("Overlay=已生效"),
    `Expected patched overlay status in UI snippet, got: ${snippet}`,
  );
  console.log("[e2e] ALL DEFERRED-TOOL GUARD SETTINGS CHECKS PASSED");
} finally {
  if (browser) await browser.close();
  if (harness) harness.kill("SIGTERM");
}
