/**
 * Live end-to-end verification for Whole-Markdown & Table Copy Buttons:
 *   - Opens a real workspace + `docs/architecture.md` in Paseo Markdown Preview
 *   - Verifies `[data-testid="paseo-finder-copy-markdown-btn"]` mounts cleanly inside `[data-testid="file-panel-bar"]`
 *   - Clicks Copy Markdown, reads real clipboard, and verifies 100% lossless match against `docs/architecture.md` on disk
 *   - Opens `...` split-pane menu (`workspace-split-pane-menu`), verifies `Copy Markdown` item (`workspace-split-pane-copy-markdown`) is injected, clicks it, verifies clipboard
 *   - Hovers rendered table, clicks `[data-testid="paseo-chart-copy-table-btn"]`, verifies GFM Markdown table in clipboard
 *   - Shift+Clicks table Copy button, verifies TSV in clipboard
 *   - Verifies mobile `390x844` layout + Settings (`能读 / 能试 / 能调`) + zero page errors
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/markdown-doc-copy-e2e.mts [--port 6865] [--shots /tmp/paseo-markdown-doc-copy-e2e]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6865) || 6865;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-markdown-doc-copy-e2e");

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function resolveServerId(page: any): Promise<string | null> {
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
  if (fs.existsSync(serverIdFile)) {
    return fs.readFileSync(serverIdFile, "utf8").trim();
  }
  return null;
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);
  fs.mkdirSync(SHOTS, { recursive: true });

  const require = createRequire(import.meta.url);
  const { chromium } = require(setup.playwrightCore);

  const harness = await ensureHarness(PORT);
  const browser = await chromium.launch({ executablePath: setup.chrome, headless: true });
  const pageErrors: string[] = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    page.on("pageerror", (e: Error) => pageErrors.push(e.message));

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid^="sidebar-workspace-row-"]', { timeout: 25_000 });
    await sleep(1500);

    const serverId = await resolveServerId(page);
    check("resolved serverId", Boolean(serverId), serverId ?? "missing");
    if (!serverId) process.exit(1);

    const allWorkspaces: Array<{ id: string; dir: string }> = await page.evaluate(() => {
      const out: Array<{ id: string; dir: string }> = [];
      const store = (globalThis as any).__paseoHostRuntimeStore;
      if (store?.workspacesByServer?.values) {
        for (const mapOrList of store.workspacesByServer.values() as any[]) {
          const items = Array.isArray(mapOrList)
            ? mapOrList
            : mapOrList instanceof Map
              ? Array.from(mapOrList.values())
              : Object.values(mapOrList ?? {});
          for (const ws of items) {
            if ((ws as any)?.archivedAt) continue;
            const dir = String((ws as any)?.directory ?? (ws as any)?.workspaceDirectory ?? "");
            const id = String((ws as any)?.id ?? "");
            if (dir && id) out.push({ id, dir });
          }
        }
      }
      if (store?.controllers?.values) {
        for (const ctrl of store.controllers.values() as any[]) {
          const snap = ctrl?.getSnapshot?.() ?? ctrl?.state ?? null;
          for (const ws of snap?.workspaces ?? []) {
            if (ws?.archivedAt) continue;
            const dir = String(ws?.directory ?? ws?.workspaceDirectory ?? "");
            const id = String(ws?.id ?? "");
            if (dir && id) out.push({ id, dir });
          }
        }
      }
      return out;
    });

    const hasArchDoc = (dir: string): boolean => {
      const p = path.join(dir, "docs", "architecture.md");
      if (!fs.existsSync(p)) return false;
      const raw = fs.readFileSync(p, "utf8");
      return /\n\|[^\n]+\|\r?\n\|[\s:-]+\|/.test(raw);
    };

    let hitWs = allWorkspaces.find((w) => hasArchDoc(w.dir));
    if (!hitWs) {
      const agentsRoot = path.join(os.homedir(), ".paseo", "agents");
      if (fs.existsSync(agentsRoot)) {
        const recentFiles: Array<{ file: string; mtimeMs: number }> = [];
        for (const bucket of fs.readdirSync(agentsRoot)) {
          const bucketDir = path.join(agentsRoot, bucket);
          try {
            for (const f of fs.readdirSync(bucketDir).filter((n) => n.endsWith(".json"))) {
              const full = path.join(bucketDir, f);
              recentFiles.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
            }
          } catch {
            continue;
          }
        }
        recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const item of recentFiles.slice(0, 80)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(item.file, "utf8"));
            const wsId = typeof parsed?.workspaceId === "string" ? parsed.workspaceId : "";
            const cwd = typeof parsed?.cwd === "string" ? parsed.cwd : "";
            if (wsId.startsWith("wks_") && cwd && hasArchDoc(cwd)) {
              hitWs = { id: wsId, dir: cwd };
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }
    check("resolved target workspace with docs/architecture.md", Boolean(hitWs), hitWs?.id ?? "missing");
    if (!hitWs) process.exit(1);

    const diskContent = fs.readFileSync(path.join(hitWs.dir, "docs", "architecture.md"), "utf8");

    await page.goto(`http://localhost:${PORT}/h/${serverId}/workspace/${hitWs.id}`, {
      waitUntil: "domcontentloaded",
    });
    await sleep(2500);

    const opened = await page.evaluate((wsId: string) => {
      const api = (globalThis as any).__paseoFinderDocPreview;
      return api?.openFileTabs ? api.openFileTabs(wsId, ["docs/architecture.md"]) : -1;
    }, hitWs.id);
    check("opened docs/architecture.md in split preview", opened >= 1, `opened=${opened}`);

    const modeBar = page.locator('[data-testid="file-preview-mode"]');
    if ((await modeBar.count()) > 0) {
      const previewBtn = modeBar.getByText(/Preview|预览/i).first();
      if ((await previewBtn.count()) > 0) {
        await previewBtn.click().catch(() => {});
      }
    }

    await page.waitForSelector('[data-testid="markdown-preview-frame"] table', { timeout: 25_000 });
    await sleep(1500);

    // 1. Verify Copy Markdown & Reveal in Finder buttons inside file-panel-bar
    const barBtn = page.locator('[data-testid="paseo-finder-copy-markdown-btn"]').first();
    await barBtn.waitFor({ state: "visible", timeout: 10_000 });
    const barLayout = await page.evaluate(() => {
      const bar = document.querySelector('[data-testid="file-panel-bar"]') as HTMLElement | null;
      const btn = document.querySelector('[data-testid="paseo-finder-copy-markdown-btn"]') as HTMLElement | null;
      const revealBtn = document.querySelector('[data-testid="paseo-finder-reveal-file-btn"]') as HTMLElement | null;
      const barRect = bar?.getBoundingClientRect();
      const btnRect = btn?.getBoundingClientRect();
      const revealRect = revealBtn?.getBoundingClientRect();
      return {
        btnVisible: Boolean(btnRect && btnRect.width > 40 && btnRect.height >= 20),
        fitsInsideBar: Boolean(barRect && btnRect && btnRect.right <= barRect.right + 2 && btnRect.left >= barRect.left),
        text: btn?.textContent?.trim() ?? "",
        revealVisible: Boolean(revealRect && revealRect.width >= 24 && revealRect.height >= 20),
        revealFitsInsideBar: Boolean(barRect && revealRect && revealRect.right <= barRect.right + 2 && revealRect.left >= barRect.left),
        revealNoOverlap: Boolean(btnRect && revealRect && btnRect.right <= revealRect.left + 1),
        revealText: revealBtn?.textContent?.trim() ?? "",
      };
    });
    check("Copy Markdown button mounted cleanly inside file-panel-bar", barLayout.btnVisible && barLayout.fitsInsideBar, JSON.stringify(barLayout));
    check(
      "Reveal in Finder button mounted cleanly inside file-panel-bar without overlap",
      barLayout.revealVisible && barLayout.revealFitsInsideBar && barLayout.revealNoOverlap,
      JSON.stringify({ revealText: barLayout.revealText, revealVisible: barLayout.revealVisible }),
    );

    // Shift+Click Reveal in Finder copies active file path without stealing desktop Finder focus
    const revealBarBtn = page.locator('[data-testid="paseo-finder-reveal-file-btn"]').first();
    await page.evaluate(() => navigator.clipboard.writeText("cleared"));
    await revealBarBtn.click({ modifiers: ["Shift"] });
    await sleep(400);
    const copiedPath = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
    check("Shift+Click Reveal in Finder copies active file path", copiedPath.endsWith("docs/architecture.md"), copiedPath);

    await barBtn.click();
    await sleep(500);
    const copiedDocText = await page.evaluate(async () => {
      try {
        return await navigator.clipboard.readText();
      } catch {
        return "";
      }
    });
    check(
      "clicking Copy Markdown copies exact lossless .md file from disk",
      copiedDocText === diskContent,
      `copied=${copiedDocText.length} disk=${diskContent.length}`,
    );

    await page.screenshot({ path: path.join(SHOTS, "01-markdown-preview-copy-bar.png") });

    // 2. Verify ... split-pane menu item on file pane (Copy Markdown + Reveal in Finder, zero '-' artifact)
    const menuTrigger = page.locator('[data-testid="workspace-split-pane-menu"]').last();
    await menuTrigger.click();
    await sleep(400);
    const menuCopyItem = page.locator('[data-testid="workspace-split-pane-copy-markdown"]').first();
    const menuRevealItem = page.locator('[data-testid="workspace-split-pane-reveal-in-finder"]').first();
    const menuItemVisible = await menuCopyItem.isVisible().catch(() => false);
    const menuRevealVisible = await menuRevealItem.isVisible().catch(() => false);
    const menuDomQuality = await page.evaluate(() => {
      const copyEl = document.querySelector('[data-testid="workspace-split-pane-copy-markdown"]');
      const revealEl = document.querySelector('[data-testid="workspace-split-pane-reveal-in-finder"]');
      const dividers = document.querySelectorAll('[data-testid="workspace-split-pane-menu-content"] .paseo-finder-pane-menu-divider');
      return {
        copyChildren: copyEl?.children.length ?? -1,
        revealChildren: revealEl?.children.length ?? -1,
        revealText: revealEl?.textContent?.trim() ?? "",
        dividerCount: dividers.length,
      };
    });
    check("Copy Markdown injected into split-pane ... menu", menuItemVisible);
    check(
      "Reveal in Finder injected into split-pane ... menu with zero stray shortcut badge",
      menuRevealVisible && menuDomQuality.copyChildren === 2 && menuDomQuality.revealChildren === 2 && menuDomQuality.dividerCount === 1,
      JSON.stringify(menuDomQuality),
    );
    await page.screenshot({ path: path.join(SHOTS, "02-split-pane-menu-copy-markdown.png") });

    if (menuItemVisible) {
      await page.evaluate(() => navigator.clipboard.writeText("cleared"));
      await menuCopyItem.click();
      await sleep(500);
      const menuCopied = await page.evaluate(() => navigator.clipboard.readText());
      check(
        "clicking split-pane menu Copy Markdown copies full .md source",
        menuCopied === diskContent,
        `len=${menuCopied.length}`,
      );
    }

    // 2b. Verify chat pane ... menu does NOT inherit file actions from sibling file pane
    if ((await page.locator('[data-testid="workspace-split-pane-menu"]').count()) > 1) {
      const chatMenuTrigger = page.locator('[data-testid="workspace-split-pane-menu"]').first();
      await chatMenuTrigger.click();
      await sleep(350);
      const leakedReveal = await page
        .locator('[data-testid="workspace-split-pane-reveal-in-finder"]')
        .isVisible()
        .catch(() => false);
      check("chat pane ... menu does not inherit Reveal in Finder from sibling file pane", !leakedReveal);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(200);
    }

    // 3. Verify Table hover toolbar Copy button (GFM Markdown + Shift+Click TSV)
    const firstTableWrapper = page
      .locator('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]')
      .first();
    const firstTable = firstTableWrapper.locator("table").first();
    await firstTableWrapper.scrollIntoViewIfNeeded();
    await firstTableWrapper.hover();
    await sleep(350);

    const tableCopyBtn = page.locator('[data-testid="paseo-chart-copy-table-btn"]').first();
    const tableCopyVisible = await tableCopyBtn.isVisible().catch(() => false);
    const tableToolbarOutside = await page.evaluate(() => {
      const w = document.querySelector('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]') as HTMLElement | null;
      const tbl = w?.querySelector(":scope > table") as HTMLElement | null;
      const tb = w?.querySelector('[data-testid="paseo-chart-toolbar-table"]') as HTMLElement | null;
      if (!w || !tbl || !tb) return { ok: false, detail: "missing" };
      const tr = tbl.getBoundingClientRect();
      const tbr = tb.getBoundingClientRect();
      return {
        ok: tbr.bottom <= tr.top + 0.5,
        detail: `toolbarBottom=${Math.round(tbr.bottom)} tableTop=${Math.round(tr.top)}`,
      };
    });
    check("Table hover toolbar Copy button visible", tableCopyVisible);
    check("Table hover toolbar sits outside and above table", tableToolbarOutside.ok, tableToolbarOutside.detail);
    await page.screenshot({ path: path.join(SHOTS, "03-table-toolbar-copy-btn.png") });

    await page.evaluate(() => navigator.clipboard.writeText("cleared"));
    await tableCopyBtn.click();
    await sleep(400);
    const copiedTableMd = await page.evaluate(() => navigator.clipboard.readText());
    const tableMdValid =
      copiedTableMd.startsWith("| ") &&
      copiedTableMd.includes("\n| ") &&
      copiedTableMd.includes("---") &&
      !copiedTableMd.includes("Fit") &&
      !copiedTableMd.includes("Wide");
    check("Table Copy writes clean GFM Markdown table", tableMdValid, copiedTableMd.slice(0, 80).replace(/\n/g, " ↵ "));

    await firstTable.hover();
    await sleep(250);
    await tableCopyBtn.click({ modifiers: ["Shift"] });
    await sleep(400);
    const copiedTableTsv = await page.evaluate(() => navigator.clipboard.readText());
    check(
      "Shift+Click on Table Copy writes TSV for spreadsheets",
      copiedTableTsv.includes("\t") && !copiedTableTsv.startsWith("| "),
      copiedTableTsv.slice(0, 60).replace(/\n/g, " ↵ "),
    );

    // 4. Mobile responsive check (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('[data-testid="paseo-finder-copy-markdown-btn"]', {
      state: "visible",
      timeout: 12_000,
    });
    await sleep(400);
    const mobileOk = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="paseo-finder-copy-markdown-btn"]') as HTMLElement | null;
      const revealBtn = document.querySelector('[data-testid="paseo-finder-reveal-file-btn"]') as HTMLElement | null;
      const rect = btn?.getBoundingClientRect();
      const revealRect = revealBtn?.getBoundingClientRect();
      return Boolean(
        rect &&
          rect.width > 20 &&
          rect.right <= window.innerWidth + 2 &&
          revealRect &&
          revealRect.width >= 20 &&
          revealRect.right <= window.innerWidth + 2,
      );
    });
    check("mobile 390px Copy Markdown & Reveal in Finder buttons fit cleanly inside viewport", mobileOk);
    await page.screenshot({ path: path.join(SHOTS, "04-mobile-390px.png") });

    // 5. Settings Read / Test / Tune check
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    const hasStatusLine = await page
      .waitForSelector('[data-testid="smart-copy-status-line"]', { timeout: 25_000 })
      .then(() => true, () => false);
    let settingsVerified = false;
    if (hasStatusLine) {
      const boxBefore = await page.locator('[data-testid="smart-copy-diag-box"]').innerText();
      const hasReceipts =
        boxBefore.includes("Doc/Table Copy:") &&
        boxBefore.includes("Pane Reveal:") &&
        boxBefore.includes("doc-copy-button") &&
        boxBefore.includes("pane-menu-copy") &&
        boxBefore.includes("table-copy-button");
      const selfTestBtn = page.locator('[data-testid="smart-copy-self-test-btn"]').first();
      await selfTestBtn.scrollIntoViewIfNeeded();
      await selfTestBtn.click();
      await sleep(600);
      const boxAfter = await page.locator('[data-testid="smart-copy-diag-box"]').innerText();
      settingsVerified = hasReceipts && boxAfter.includes("PASS");
    }
    check("Settings Read & Self-Test show Doc/Table Copy receipts and PASS", settingsVerified);
    await page.screenshot({ path: path.join(SHOTS, "05-settings-observability.png") });

    check("zero uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
  } finally {
    await browser.close();
    harness?.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
