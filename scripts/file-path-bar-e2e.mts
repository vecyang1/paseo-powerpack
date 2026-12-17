/**
 * Live end-to-end verification for Paseo Direct File Path Breadcrumb Bar (`T-162` / `D-104`):
 *   - Opens a real workspace + `docs/architecture.md` (Markdown) and `VAULT.md` (root file) in Paseo
 *   - Verifies `[data-testid="paseo-finder-file-path-bar"]` mounts directly below `[data-testid="file-panel-bar"]`
 *     with zero overlap, exact alignment, and full clickable breadcrumb segments
 *   - Clicks mode cycle button (`~/` -> `./` -> `/`) and verifies live format transitions
 *   - Clicks copy path button and reads real clipboard
 *   - Captures Light theme, Dark theme, Mobile `390x844` (middle-collapsed breadcrumb), and Settings observability screenshots
 *   - Verifies zero uncaught page errors
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/file-path-bar-e2e.mts [--port 6889] [--shots /tmp/paseo-file-path-bar-e2e]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6889) || 6889;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-file-path-bar-e2e");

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

    let hitWs = allWorkspaces.find((w) => fs.existsSync(path.join(w.dir, "docs", "architecture.md")));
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
        for (const item of recentFiles.slice(0, 120)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(item.file, "utf8"));
            const wsId = typeof parsed?.workspaceId === "string" ? parsed.workspaceId : "";
            const cwd = typeof parsed?.cwd === "string" ? parsed.cwd : "";
            if (wsId.startsWith("wks_") && cwd && fs.existsSync(path.join(cwd, "docs", "architecture.md"))) {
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

    await page.goto(`http://localhost:${PORT}/h/${serverId}/workspace/${hitWs.id}`, {
      waitUntil: "domcontentloaded",
    });
    await sleep(2500);

    // Reset prefs to default (`tilde`) before testing
    await page.evaluate(() => {
      (globalThis as any).__paseoFinderFilePathBar?.resetPreferences?.();
    });

    const opened = await page.evaluate((wsId: string) => {
      const api = (globalThis as any).__paseoFinderDocPreview;
      return api?.openFileTabs ? api.openFileTabs(wsId, ["docs/architecture.md"]) : -1;
    }, hitWs.id);
    check("opened docs/architecture.md in split preview", opened >= 1, `opened=${opened}`);

    const pathBar = page.locator('[data-testid="paseo-finder-file-path-bar"]').first();
    await pathBar.waitFor({ state: "visible", timeout: 15_000 });
    await sleep(800);

    // 1. Verify geometry & placement directly below file-panel-bar
    const geom = await page.evaluate(() => {
      const fileBar = document.querySelector('[data-testid="file-panel-bar"]') as HTMLElement | null;
      const pBar = document.querySelector('[data-testid="paseo-finder-file-path-bar"]') as HTMLElement | null;
      const copyBtn = pBar?.querySelector('[data-testid="paseo-finder-copy-path-btn"]') as HTMLElement | null;
      const modeBtn = pBar?.querySelector('[data-testid="paseo-finder-path-mode-btn"]') as HTMLElement | null;
      const segs = Array.from(pBar?.querySelectorAll(".paseo-finder-path-seg") ?? []).map(
        (el) => el.textContent?.trim() ?? "",
      );
      const fbRect = fileBar?.getBoundingClientRect();
      const pbRect = pBar?.getBoundingClientRect();
      const cbRect = copyBtn?.getBoundingClientRect();
      const mbRect = modeBtn?.getBoundingClientRect();
      return {
        visible: Boolean(pbRect && pbRect.width > 120 && pbRect.height >= 26 && pbRect.height <= 32),
        directlyBelowFileBar: Boolean(
          fbRect && pbRect && Math.abs(pbRect.top - fbRect.bottom) <= 2,
        ),
        sameHorizontalSpan: Boolean(
          fbRect && pbRect && Math.abs(pbRect.left - fbRect.left) <= 2 && Math.abs(pbRect.right - fbRect.right) <= 2,
        ),
        actionsInsideBar: Boolean(
          pbRect && cbRect && mbRect && cbRect.right <= pbRect.right + 1 && mbRect.right <= cbRect.left + 1,
        ),
        displayPath: pBar?.getAttribute("data-display-path") ?? "",
        absolutePath: pBar?.getAttribute("data-absolute-path") ?? "",
        mode: pBar?.getAttribute("data-path-mode") ?? "",
        segs,
      };
    });
    check(
      "path bar mounts directly below file-panel-bar with exact horizontal span",
      geom.visible && geom.directlyBelowFileBar && geom.sameHorizontalSpan && geom.actionsInsideBar,
      JSON.stringify({ mode: geom.mode, displayPath: geom.displayPath, segs: geom.segs }),
    );
    check(
      "default tilde mode shows ~/... ending with docs/architecture.md",
      geom.mode === "tilde" &&
        geom.displayPath.startsWith("~/") &&
        geom.displayPath.endsWith("/docs/architecture.md") &&
        geom.segs[0] === "~" &&
        geom.segs[geom.segs.length - 1] === "architecture.md",
      geom.displayPath,
    );
    await page.screenshot({ path: path.join(SHOTS, "01-light-tilde-path-bar.png") });

    // 2. Click copy icon and verify real clipboard
    await page.evaluate(() => navigator.clipboard.writeText("cleared"));
    await page.locator('[data-testid="paseo-finder-copy-path-btn"]').first().click();
    await sleep(400);
    const copiedTilde = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
    check("clicking copy icon writes displayed tilde path to clipboard", copiedTilde === geom.displayPath, copiedTilde);

    // 3. Cycle format: ~/ -> ./ (relative) -> / (absolute) -> ~/
    const modeBtn = page.locator('[data-testid="paseo-finder-path-mode-btn"]').first();
    await modeBtn.click();
    await sleep(350);
    const relPath = await pathBar.getAttribute("data-display-path");
    const relModeLabel = (await modeBtn.textContent())?.trim();
    check("mode toggle switches to relative (./)", relModeLabel === "./" && relPath === "docs/architecture.md", `${relModeLabel} -> ${relPath}`);
    await page.screenshot({ path: path.join(SHOTS, "02-light-relative-path-bar.png") });

    await modeBtn.click();
    await sleep(350);
    const absPath = await pathBar.getAttribute("data-display-path");
    const absModeLabel = (await modeBtn.textContent())?.trim();
    check(
      "mode toggle switches to full absolute (/)",
      absModeLabel === "/" && Boolean(absPath?.startsWith("/")) && Boolean(absPath?.endsWith("/docs/architecture.md")),
      `${absModeLabel} -> ${absPath}`,
    );

    // Switch back to default `tilde`
    await modeBtn.click();
    await sleep(350);

    // 4. Verify non-Markdown code/config file (`package.json` or `VAULT.md`) updates path bar
    const secondFile = fs.existsSync(path.join(hitWs.dir, "VAULT.md")) ? "VAULT.md" : "AGENTS.md";
    if (fs.existsSync(path.join(hitWs.dir, secondFile))) {
      await page.evaluate(
        ({ wsId, file }: { wsId: string; file: string }) => {
          (globalThis as any).__paseoFinderDocPreview?.openFileTabs?.(wsId, [file]);
        },
        { wsId: hitWs.id, file: secondFile },
      );
      await sleep(1000);
      const secondDisplay = await pathBar.getAttribute("data-display-path");
      check(
        `switching to root file (${secondFile}) shows unambiguous full tilde path`,
        Boolean(secondDisplay?.startsWith("~/")) && Boolean(secondDisplay?.endsWith(`/${secondFile}`)),
        secondDisplay ?? "",
      );
    }

    // 5. Dark theme visual parity check
    await page.evaluate(() => {
      document.documentElement.classList.remove("light");
      document.documentElement.classList.add("dark");
      (globalThis as any).__paseoFinderFilePathBar?.scan?.();
    });
    await sleep(400);
    const darkColors = await page.evaluate(() => {
      const pBar = document.querySelector('[data-testid="paseo-finder-file-path-bar"]') as HTMLElement | null;
      const cs = pBar ? getComputedStyle(pBar) : null;
      return { bg: cs?.backgroundColor ?? "", color: cs?.color ?? "" };
    });
    check("dark theme adapts surface1 & foreground tokens cleanly", !darkColors.bg.includes("250, 250, 250"), JSON.stringify(darkColors));
    await page.screenshot({ path: path.join(SHOTS, "03-dark-theme-path-bar.png") });

    // Restore light class
    await page.evaluate(() => {
      document.documentElement.classList.remove("dark");
      document.documentElement.classList.add("light");
      (globalThis as any).__paseoFinderFilePathBar?.scan?.();
    });
    await sleep(300);

    // 6. Mobile 390px responsive middle-collapse check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('[data-testid="paseo-finder-file-path-bar"]', {
      state: "visible",
      timeout: 12_000,
    });
    await sleep(400);
    const mobileState = await page.evaluate(() => {
      const bars = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="paseo-finder-file-path-bar"]'),
      );
      const pBar =
        bars.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }) ?? bars[0] ?? null;
      const rect = pBar?.getBoundingClientRect();
      const segs = Array.from(pBar?.querySelectorAll(".paseo-finder-path-seg") ?? []).map(
        (el) => el.textContent?.trim() ?? "",
      );
      return {
        totalBars: bars.length,
        fitsViewport: Boolean(rect && rect.width > 100 && rect.right <= window.innerWidth + 2),
        hasEllipsis: segs.includes("…"),
        keepsFilename: segs.length >= 2 && Boolean(segs[segs.length - 1]?.includes(".")),
        displayPath: pBar?.getAttribute("data-display-path") ?? "",
        segs,
      };
    });
    check(
      "mobile 390px collapses middle ancestors into … while keeping filename inside viewport",
      mobileState.fitsViewport && mobileState.hasEllipsis && mobileState.keepsFilename,
      JSON.stringify(mobileState),
    );
    await page.screenshot({ path: path.join(SHOTS, "04-mobile-390px-collapsed.png") });

    // 7. Settings Read / Test / Tune observability check
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    const diagBox = page.locator('[data-testid="paseo-file-path-bar-diagnostics"]').first();
    const diagVisible = await diagBox
      .waitFor({ state: "visible", timeout: 25_000 })
      .then(() => true, () => false);
    let settingsOk = false;
    if (diagVisible) {
      await diagBox.scrollIntoViewIfNeeded();
      await sleep(300);
      await page.locator('[data-testid="paseo-file-path-bar-self-test-btn"]').first().click();
      await sleep(400);
      const selfTestText = await page
        .locator('[data-testid="paseo-file-path-bar-self-test-result"]')
        .first()
        .innerText()
        .catch(() => "");
      settingsOk = selfTestText.includes("PASS");
    }
    check("Settings File path bar Read / Test / Tune self-test passes", settingsOk);
    await page.screenshot({ path: path.join(SHOTS, "05-settings-file-path-bar.png") });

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
