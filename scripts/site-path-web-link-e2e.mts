/**
 * Live end-to-end check for site-relative web paths in chat (`/p/DbYBm_xjv78/` written as inline code):
 *   1. REAL link: opens an agent whose own reply has `/p/DbYBm_xjv78/` as inline code, clicks the link Paseo
 *      rendered, and expects the Instagram post to open with a neutral toast instead of "No matching file found".
 *      Agent: --agent, else $PASEO_AGENT_ID (run it from the session that just printed the token), else the
 *      session from Vec's 2026-11-18 screenshot (5fb2c3e3). The web harness loads only the newest ~8 replies,
 *      so the token must be recent in that agent.
 *   2. Context URL: an injected assistant bubble (marked data-e2e-fixture) holding a URL and the matching
 *      site path; the click must open that site, proving the chat is read for evidence.
 *   3. Says no: a missing local path still shows the not-found toast and opens nothing.
 *   4. Opt-out: with `enableSitePathWebLinks: false` the real link falls back to not-found.
 *   5. Settings 能读 / 能试: switch present, probe `/p/DbYBm_xjv78/` shows the web URL and strategy; 390px no overflow.
 * External sites are stubbed with context.route, so no request leaves the machine. Clicks send nothing to the agent.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6893) || 6893;
const AGENT =
  argValue("--agent") ?? process.env.PASEO_AGENT_ID ?? "5fb2c3e3-d593-4fb9-a26f-c7e29b0971cb";
const REAL_HREF_PART = "DbYBm_xjv78";
const EXPECTED_REAL_URL = "https://www.instagram.com/p/DbYBm_xjv78/";
const SHOTS =
  argValue("--shots") ??
  process.env.PASEO_E2E_SCREENSHOT_DIR ??
  path.join(os.tmpdir(), "paseo-powerpack-e2e", "site-path-web-link-e2e");

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function readServerId(): string | null {
  const file = path.join(os.homedir(), ".paseo", "server-id");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null;
}

/** Clicks `locator` and returns the URL of the popup it opens, or null when none opens within `ms`. */
async function clickAndCatchPopup(context: any, locator: any, ms = 4000): Promise<string | null> {
  const popupPromise = context.waitForEvent("page", { timeout: ms }).catch(() => null);
  await locator.click();
  const popup = await popupPromise;
  if (!popup) return null;
  await popup.waitForLoadState("domcontentloaded").catch(() => {});
  const url = popup.url();
  await popup.close().catch(() => {});
  return url;
}

async function toastText(page: any): Promise<{ text: string; isError: boolean } | null> {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="paseo-finder-notice-toast"]') as HTMLElement | null;
    if (!el) return null;
    const border = el.style.border || "";
    const color = el.style.color || "";
    return { text: el.textContent ?? "", isError: border !== "" && color !== "" && border.includes(color) };
  });
}

async function waitForToast(page: any, needle: string, ms = 5000): Promise<{ text: string; isError: boolean } | null> {
  for (let waited = 0; waited < ms; waited += 150) {
    const t = await toastText(page);
    if (t && t.text.includes(needle)) return t;
    await sleep(150);
  }
  return toastText(page);
}

/** Scrolls the chat up until the reported link renders (the timeline is virtualized). */
async function findRealLink(page: any): Promise<boolean> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const found = await page.evaluate((part: string) => {
      const a = Array.from(document.querySelectorAll('[data-testid="assistant-message"] a[href]')).find(
        (el) => (el.getAttribute("href") ?? "").includes(part) && !(el.getAttribute("href") ?? "").startsWith("http"),
      );
      if (a) {
        a.setAttribute("data-e2e-real-link", "true");
        (a as HTMLElement).scrollIntoView({ block: "center" });
        return true;
      }
      const msg = document.querySelector('[data-testid="assistant-message"]');
      let scroller: HTMLElement | null = msg as HTMLElement | null;
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 20 && getComputedStyle(scroller).overflowY !== "visible")) {
        scroller = scroller.parentElement;
      }
      if (scroller) scroller.scrollTop = Math.max(0, scroller.scrollTop - 1400);
      return false;
    }, REAL_HREF_PART);
    if (found) return true;
    await sleep(350);
  }
  return false;
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);
  fs.mkdirSync(SHOTS, { recursive: true });
  const serverId = readServerId();
  if (!serverId) {
    console.log("FAIL  no ~/.paseo/server-id");
    process.exit(1);
  }
  const harness = await ensureHarness(PORT);
  const req = createRequire(path.join(setup.playwrightCore, "package.json"));
  const { chromium } = req("playwright-core") as any;
  let browser: any = null;
  try {
    browser = await chromium.launch({ executablePath: setup.chrome, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, deviceScaleFactor: 2 });
    const stubbedHosts: string[] = [];
    for (const host of ["https://www.instagram.com/**", "https://example.org/**"]) {
      await context.route(host, (route: any) => {
        stubbedHosts.push(route.request().url());
        return route.fulfill({ status: 200, contentType: "text/html", body: "<title>stub</title>" });
      });
    }
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 60_000 });
    await sleep(1500);
    await page.goto(`http://localhost:${PORT}/h/${serverId}/agent/${AGENT}`, { waitUntil: "domcontentloaded" });
    const rendered = await page
      .waitForSelector('[data-testid="assistant-message"]', { timeout: 60_000 })
      .then(() => true, () => false);
    if (!rendered) {
      await page.screenshot({ path: path.join(SHOTS, "00-agent-not-rendered.png") });
      const ids = await page.evaluate(() =>
        [...new Set(Array.from(document.querySelectorAll("[data-testid]")).map((e) => e.getAttribute("data-testid")))].slice(0, 40),
      );
      check("agent timeline rendered", false, `url=${page.url()} testids=${ids.join(",")}`);
      throw new Error("agent timeline did not render");
    }
    await sleep(2500);
    const hooked = await page.evaluate(() => Boolean((globalThis as any).__paseoFinderMarkdownLinks));
    check("plugin markdown-link enhancer is live in the page", hooked);

    // 1. The real reported link
    const realFound = await findRealLink(page);
    check(`reported link containing ${REAL_HREF_PART} rendered in agent ${AGENT.slice(0, 8)}`, realFound);
    if (realFound) {
      const real = page.locator('a[data-e2e-real-link="true"]').first();
      const href = await real.getAttribute("href");
      await sleep(300);
      const popupUrl = await clickAndCatchPopup(context, real);
      check("real click opens the Instagram post", popupUrl === EXPECTED_REAL_URL, `href=${href} popup=${popupUrl}`);
      const t = await waitForToast(page, "Web page:");
      check(
        "toast names the web page and why, not 'No matching file'",
        t && t.text.includes(EXPECTED_REAL_URL) && !t.text.includes("No matching file") && !t.isError,
        t?.text ?? "no toast",
      );
      await page.screenshot({ path: path.join(SHOTS, "01-real-link-opened.png") });
    }

    // 2. Context URL fixture: unknown site, evidence in the same bubble
    await page.evaluate(() => {
      const host = document.querySelector('[data-testid="assistant-message"]')?.parentElement ?? document.body;
      const bubble = document.createElement("div");
      bubble.setAttribute("data-testid", "assistant-message");
      bubble.setAttribute("data-e2e-fixture", "site-path-context");
      bubble.innerHTML =
        '<p>Live at <a href="https://example.org/blog/2026-11-17-launch-notes">launch notes</a>; ' +
        'the comment form is on <a href="/blog/2026-11-17-launch-notes" data-e2e-context-link="true"><code>/blog/2026-11-17-launch-notes</code></a>.</p>' +
        '<p>Missing local: <a href="/tmp/paseo-e2e-definitely-missing-dir" data-e2e-missing-link="true"><code>/tmp/paseo-e2e-definitely-missing-dir</code></a></p>';
      host.appendChild(bubble);
      bubble.scrollIntoView({ block: "center" });
    });
    await sleep(400);
    const ctxUrl = await clickAndCatchPopup(context, page.locator('a[data-e2e-context-link="true"]').first());
    check(
      "context URL in the chat ties /blog/<slug> to its site",
      ctxUrl === "https://example.org/blog/2026-11-17-launch-notes",
      `popup=${ctxUrl}`,
    );
    const ctxToast = await waitForToast(page, "example.org");
    check("context toast cites the evidence URL", ctxToast?.text.includes("in this chat"), ctxToast?.text ?? "no toast");

    // 3. Can it say no: a missing local path stays a not-found, opens nothing
    await sleep(3400);
    const missingPopup = await clickAndCatchPopup(context, page.locator('a[data-e2e-missing-link="true"]').first(), 2500);
    const missingToast = await waitForToast(page, "No matching file");
    check("missing local path opens no web page", missingPopup === null, `popup=${missingPopup}`);
    check(
      "missing local path still reports not-found",
      missingToast?.text.includes('No matching file found for "/tmp/paseo-e2e-definitely-missing-dir"'),
      missingToast?.text ?? "no toast",
    );

    // 4. Opt-out falls back to the old answer
    if (realFound) {
      await sleep(3400);
      await page.evaluate(() => (globalThis as any).__paseoFinderMarkdownLinks.setPrefs({ enableSitePathWebLinks: false }));
      const offPopup = await clickAndCatchPopup(context, page.locator('a[data-e2e-real-link="true"]').first(), 2500);
      const offToast = await waitForToast(page, "No matching file");
      check(
        "switch off: real link is not-found again, no popup",
        offPopup === null && offToast?.text.includes("No matching file"),
        `popup=${offPopup} toast=${offToast?.text}`,
      );
      await page.evaluate(() => (globalThis as any).__paseoFinderMarkdownLinks.resetPrefs());
    }

    const status = await page.evaluate(() => (globalThis as any).__paseoFinderMarkdownLinks.status());
    const webReceipts = (status.receipts as any[]).filter((r) => r.trigger === "site-path-web");
    check(
      "receipts record each web open with its strategy",
      status.sitePathWebOpenedTotal >= 2 && webReceipts.some((r) => r.strategy === "web-context-url"),
      `opened=${status.sitePathWebOpenedTotal} strategies=${webReceipts.map((r) => r.strategy).join(",")}`,
    );
    check("no request left the machine (stubbed hosts only)", stubbedHosts.length >= 2, `${stubbedHosts.length} stubbed`);

    // 5. Settings 能读 / 能试
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    const section = page.locator('[data-testid="markdown-link-settings-section"]');
    await section.waitFor({ timeout: 30_000 });
    const switchLabel = page.getByText("Open site paths as web pages", { exact: true });
    check("Settings shows the site-path switch", (await switchLabel.count()) > 0);
    await page.locator('[data-testid="markdown-link-probe-input"]').fill("/p/DbYBm_xjv78/");
    await page.locator('[data-testid="markdown-link-probe-btn"]').click();
    const result = page.locator('[data-testid="markdown-link-probe-result"]');
    await result.waitFor({ timeout: 15_000 });
    await sleep(400);
    const resultText = (await result.textContent()) ?? "";
    check(
      "probe shows the web URL and strategy",
      resultText.includes(EXPECTED_REAL_URL) && resultText.includes("web-platform-route:instagram-post"),
      resultText.slice(-160),
    );
    check("probe offers 'Open web page'", (await page.getByText("Open web page", { exact: true }).count()) > 0);
    await switchLabel.first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, "02-settings-probe.png") });

    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(800);
    const widths = await page.evaluate(() => ({
      client: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    check(
      "390px settings: viewport honoured and no horizontal overflow",
      widths.client === 390 && widths.scroll <= 390,
      `client=${widths.client} scroll=${widths.scroll}`,
    );
    await page.screenshot({ path: path.join(SHOTS, "03-settings-390.png") });

    check("no uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  } finally {
    await browser?.close().catch(() => {});
    harness?.kill();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed === 0 ? 0 : 1);
}

void main();
