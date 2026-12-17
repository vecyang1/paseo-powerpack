/**
 * Live E2E check for referenced sessions (`conversation://` links, older Paseo sessions past the 260 cap,
 * and external Antigravity IDE/CLI conversations) in the real Paseo web app via `paseo_web_harness.mjs`.
 *
 * Read-only: loads a session containing `conversation://` references, verifies:
 *   1. Referenced links upgrade into inline session pills (`[● <id> · <title> ↗]`)
 *   2. Bottom Session Lineage Bar renders with the `Referenced` toggle/pill
 *   3. Clicking an external Antigravity IDE conversation pill opens the Right-Docked Drawer with its real timeline
 *   4. Clicking an older Paseo conversation pill (e.g. `88c629a0` -> `baaeaa7a`) navigates to that session & mounts `↩ 返回`
 *   5. 0 console errors / uncaught page errors
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";
import { SESSION_LINEAGE_BAR_TESTID } from "../shared/legacy-coexistence-dom";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6851) || 6851;
const AGENT = argValue("--agent") ?? "7f2cef4c-f283-4f16-bad2-6910e5ffd0c1";
const SERVER = argValue("--server");
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-referenced-sessions-e2e");

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function resolveServerId(page: any): Promise<string | null> {
  if (SERVER) return SERVER;
  const fromLocal = await page.evaluate(() => {
    try {
      const raw = localStorage.getItem("@paseo:daemon-registry");
      if (raw) {
        const parsed = JSON.parse(raw);
        const entries = parsed?.daemons || parsed?.hosts || parsed?.entries || [];
        for (const item of Array.isArray(entries) ? entries : Object.values(entries)) {
          const sid = (item as any)?.serverId || (item as any)?.id;
          if (typeof sid === "string" && sid.startsWith("srv_")) return sid;
        }
      }
    } catch {
      // ignore
    }
    return null;
  });
  if (fromLocal) return fromLocal;
  const serverIdFile = path.join(os.homedir(), ".paseo", "server-id");
  if (fs.existsSync(serverIdFile)) return fs.readFileSync(serverIdFile, "utf8").trim();
  return null;
}

async function run(): Promise<void> {
  const setup = resolveHarnessSetup();
  if (!setup) {
    console.log("SETUP_MISSING: paseo_web_harness.mjs / playwright-core / Chromium not found.");
    process.exit(3);
  }
  fs.mkdirSync(SHOTS, { recursive: true });

  const req = createRequire(import.meta.url);
  const pw = req(path.join(setup.playwrightCore, "index.js"));
  const harness = await ensureHarness(PORT);
  const browser = await pw.chromium.launch({ executablePath: setup.chrome, headless: true });

  const consoleErrors: string[] = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 920 } });
    const page = await context.newPage();
    page.on("pageerror", (err: Error) => consoleErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(`console.error: ${msg.text()}`);
    });

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 60_000 });
    const server = await resolveServerId(page);
    check("server id resolved", server, server ?? "");
    if (!server) return;

    await page.goto(`http://localhost:${PORT}/h/${server}/agent/${AGENT}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="assistant-message"]', { timeout: 60_000 });
    await sleep(800);

    // If the target message is inside a collapsed intermediate tool-run group, expand it
    const existingPills = await page.locator("a[data-vec-session-pill]").count();
    if (existingPills === 0) {
      const expandLoc = page.getByText(/Ran \d+ commands/i).first();
      if ((await expandLoc.count()) > 0) {
        await expandLoc.click();
      }
    }

    // Wait for session-lineage-web to resolve referenced conversation:// links and upgrade pills
    const pillsReady = await page
      .waitForFunction(
        () => document.querySelectorAll('a[data-vec-session-pill]').length >= 2,
        null,
        { timeout: 25_000 },
      )
      .then(() => true, () => false);
    await sleep(600);

    const domSnapshot = await page.evaluate((lineageBarTestId: string) => {
      const pills = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[data-vec-session-pill]")).map(
        (el) => ({
          testid: el.getAttribute("data-testid"),
          href: el.getAttribute("href"),
          pillId: el.getAttribute("data-vec-session-pill"),
          text: (el.textContent ?? "").trim(),
          title: el.title,
          hasDot: Boolean(el.querySelector("[data-vec-session-pill-dot]")),
          hasMeta: Boolean(el.querySelector("[data-vec-session-pill-meta]")),
          badgeCount: el.querySelectorAll('[data-testid="paseo-finder-conv-link-badge"]').length,
        }),
      );
      const bar = document.querySelector<HTMLElement>(`[data-testid="${lineageBarTestId}"]`);
      const refsToggle = document.querySelector<HTMLElement>(
        '[data-testid="paseo-finder-lineage-refs-toggle"], [data-testid^="paseo-finder-lineage-ref-peer-"]',
      );
      return {
        pills,
        hasBar: Boolean(bar),
        barText: bar?.innerText ?? "",
        refsToggleText: refsToggle?.innerText ?? "",
      };
    }, SESSION_LINEAGE_BAR_TESTID);

    console.log("Pills:", JSON.stringify(domSnapshot.pills, null, 2));
    console.log("Lineage bar:", domSnapshot.barText);

    check("inline conversation:// links upgraded to session pills", pillsReady && domSnapshot.pills.length >= 2, `count=${domSnapshot.pills.length}`);
    check(
      "pills show dot + title metadata without duplicate arrows",
      domSnapshot.pills.every((p: any) => p.hasDot && p.hasMeta && p.badgeCount === 0),
    );
    check(
      "bottom session lineage bar renders with Referenced pill",
      domSnapshot.hasBar && Boolean(domSnapshot.refsToggleText),
      domSnapshot.refsToggleText,
    );

    const idePill = domSnapshot.pills.find((p: any) => String(p.href).includes("9b8286d3"));
    if (idePill) {
      await page.locator(`[data-testid="${idePill.testid}"]`).first().scrollIntoViewIfNeeded();
    }
    await sleep(300);
    await page.screenshot({ path: path.join(SHOTS, "1-inline-pills-and-lineage-bar.png") });

    // Click the Referenced toggle in the bottom lineage bar to verify popover lists them
    if (domSnapshot.hasBar) {
      const toggleLoc = page.locator('[data-testid="paseo-finder-lineage-refs-toggle"]').first();
      if ((await toggleLoc.count()) > 0) {
        await toggleLoc.click();
        await sleep(300);
        const popRows = await page
          .locator('[data-testid="paseo-finder-lineage-popover"] button')
          .count();
        check("lineage bar Referenced popover opens with rows", popRows >= 2, `rows=${popRows}`);
        await page.screenshot({ path: path.join(SHOTS, "2-referenced-popover.png") });
        await toggleLoc.click();
        await sleep(200);
      }
    }

    // Click the external Antigravity IDE pill (9b8286d3) -> should open Right-Docked Drawer with timeline (NOT empty)
    if (idePill) {
      await page.locator(`[data-testid="${idePill.testid}"]`).first().click();
      const drawerLoaded = await page
        .waitForFunction(
          () => {
            const drawer = document.querySelector('[data-testid="paseo-finder-subagents-drawer"]');
            if (!drawer) return false;
            const txt = drawer.textContent ?? "";
            return txt.includes("9b8286d3") && !txt.includes("暂无子智能体") && !txt.includes("No subagents or background");
          },
          null,
          { timeout: 15_000 },
        )
        .then(() => true, () => false);
      await sleep(500);
      const drawerText = await page
        .locator('[data-testid="paseo-finder-subagents-drawer"]')
        .innerText()
        .catch(() => "");
      check("clicking external Antigravity IDE pill opens drawer with real timeline", drawerLoaded, drawerText.slice(0, 140).replace(/\n/g, " | "));
      await page.screenshot({ path: path.join(SHOTS, "3-external-ide-drawer.png") });
      await page.locator('[data-testid="paseo-finder-subagents-close"]').click().catch(() => {});
      await sleep(300);
    }

    // Click the Paseo older-session pill (88c629a0 -> baaeaa7a) -> should jump to baaeaa7a & show Return Breadcrumb
    const paseoPill = domSnapshot.pills.find((p: any) => String(p.href).includes("88c629a0"));
    if (paseoPill) {
      await page.locator(`[data-testid="${paseoPill.testid}"]`).first().scrollIntoViewIfNeeded();
      await page.locator(`[data-testid="${paseoPill.testid}"]`).first().click();
      const jumped = await page
        .waitForFunction(
          (targetId: string) =>
            location.pathname.includes(targetId) ||
            Boolean(document.querySelector(`[data-testid="workspace-tab-agent_${targetId}"][aria-selected="true"]`)) ||
            (document.body.innerText ?? "").includes("build solution work with docs"),
          paseoPill.pillId,
          { timeout: 15_000 },
        )
        .then(() => true, () => false);
      await sleep(800);
      const hasReturnBtn = (await page.locator('[data-testid="paseo-finder-lineage-return-btn"]').count()) > 0;
      check("clicking older Paseo pill 88c629a0 jumps to baaeaa7a", jumped, page.url());
      check("return breadcrumb appears after cross-session jump", hasReturnBtn);
      await page.screenshot({ path: path.join(SHOTS, "4-jumped-to-paseo-session.png") });
    }

    check("0 console/page errors", consoleErrors.length === 0, consoleErrors.join("; "));
  } finally {
    await browser.close();
    harness?.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed. Screenshots: ${SHOTS}`);
  if (failed.length > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
