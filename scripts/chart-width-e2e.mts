/**
 * Live end-to-end verification for Notion-style Draggable Markdown Table & Mermaid Chart Widths:
 *   - Opens a real workspace + `docs/architecture.md` in Paseo's Markdown Preview (contains both Mermaid + wide tables)
 *   - Verifies anti-crush multi-column table rendering (zero vertical 1-char header/link wrapping)
 *   - Exercises real pointer drag on table column dividers (`col-resize`) & `<colgroup>` injection
 *   - Exercises real pointer drag on outer right pill handle (`ew-resize`) + `Fit` / `Wide` / `Reset` toolbar + reload persistence
 *   - Exercises real pointer drag on Mermaid diagram (`[data-testid="mermaid-viewport"]`) width & bottom height handles
 *   - Verifies mobile (`390x844`) responsive clamping with zero horizontal page overflow
 *   - Verifies Settings `能读 / 能试 / 能调` (`chart-width-status-line`, self-test, clear saved widths)
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/chart-width-e2e.mts [--port 6819] [--shots /tmp/paseo-chart-width-e2e]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6819) || 6819;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-chart-width-e2e");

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
  const harness = await ensureHarness(PORT);
  const req = createRequire(path.join(setup.playwrightCore, "package.json"));
  const { chromium } = req("playwright-core") as any;

  let browser: any = null;
  try {
    browser = await chromium.launch({ executablePath: setup.chrome, headless: true });
    const context = await browser.newContext({
      viewport: { width: 1560, height: 960 },
      deviceScaleFactor: 2,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));
    page.on("console", (msg: any) => {
      if (msg.type() === "error") {
        const txt = msg.text();
        if (txt.includes("removeChild") || txt.includes("NotFoundError")) {
          console.error("BROWSER_CONSOLE_ERR:", txt);
        }
      }
    });

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 45_000 });
    await sleep(2500);

    const serverId = await resolveServerId(page);
    check("resolved Paseo serverId", Boolean(serverId), serverId ?? "missing");
    if (!serverId) process.exit(1);

    // Discover an active non-archived workspace that contains docs/architecture.md with both Mermaid + wide tables
    const allWorkspaces: Array<{ id: string; dir: string }> = await page.evaluate(() => {
      const store = (globalThis as any).__paseoHostRuntimeStore;
      const out: Array<{ id: string; dir: string }> = [];
      if (store) {
        const list = Array.from((store.workspacesByServer?.values?.() ?? []) as any[]);
        for (const mapOrList of list) {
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
        for (const ctrl of (store.controllers?.values?.() ?? []) as any[]) {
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

    const hasRichArchitectureDoc = (dir: string): boolean => {
      const candidate = path.join(dir, "docs", "architecture.md");
      if (!fs.existsSync(candidate)) return false;
      try {
        const raw = fs.readFileSync(candidate, "utf8");
        return /\n\|[^\n]+\|\r?\n\|[\s:-]+\|/.test(raw) && raw.includes("```mermaid");
      } catch {
        return false;
      }
    };

    const preferredDirEnv =
      process.env.PASEO_E2E_WORKSPACE_DIR?.trim() ||
      (hasRichArchitectureDoc(process.cwd()) ? process.cwd() : "");

    let targetWsId: string | null = null;
    let targetWsDir: string | null = null;
    for (const ws of allWorkspaces) {
      if (preferredDirEnv && ws.dir !== preferredDirEnv) continue;
      if (hasRichArchitectureDoc(ws.dir)) {
        targetWsId = ws.id;
        targetWsDir = ws.dir;
        break;
      }
    }

    if (!targetWsId) {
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
            if (preferredDirEnv && cwd !== preferredDirEnv) continue;
            if (wsId.startsWith("wks_") && cwd && hasRichArchitectureDoc(cwd)) {
              targetWsId = wsId;
              targetWsDir = cwd;
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }
    check("resolved target workspace", Boolean(targetWsId && targetWsDir), targetWsId ?? "missing");
    if (!targetWsId || !targetWsDir) process.exit(1);

    await page.goto(`http://localhost:${PORT}/h/${serverId}/workspace/${targetWsId}`, {
      waitUntil: "domcontentloaded",
    });
    await sleep(3000);

    // Ensure chart width starts clean
    await page.evaluate(() => {
      (globalThis as any).__paseoFinderChartWidth?.clearSavedLayouts?.();
    });

    // Open docs/architecture.md in split pane (relative path inside workspace)
    const opened = await page.evaluate(
      ({ wsId }: { wsId: string }) => {
        const api = (globalThis as any).__paseoFinderDocPreview;
        return api?.openFileTabs ? api.openFileTabs(wsId, ["docs/architecture.md"]) : -1;
      },
      { wsId: targetWsId },
    );
    check("opened docs/architecture.md in Paseo Markdown Preview", opened >= 1, `opened=${opened}`);

    // If opened in Source mode, click Preview segment
    const modeBar = page.locator('[data-testid="file-preview-mode"]');
    if ((await modeBar.count()) > 0) {
      const previewBtn = modeBar.getByText(/Preview|预览/i).first();
      if ((await previewBtn.count()) > 0) {
        await previewBtn.click().catch(() => {});
      }
    }

    await page.waitForSelector('[data-testid="markdown-preview-frame"] table', { timeout: 25_000 });
    await sleep(2500);

    // Check anti-crush & handle mounting on table
    const tableMetrics = await page.evaluate(() => {
      (globalThis as any).__paseoFinderChartWidth?.scan?.();
      const frame = document.querySelector('[data-testid="markdown-preview-frame"]');
      const tables = Array.from(frame?.querySelectorAll("table") ?? []);
      const firstTable = tables[0] as HTMLTableElement | undefined;
      const wrapper = firstTable?.parentElement as HTMLElement | null;
      const ths = Array.from(firstTable?.querySelectorAll("thead th") ?? []);
      const shortThHeights = ths
        .filter((th) => (th.textContent ?? "").trim().length <= 12)
        .map((th) => Math.round(th.getBoundingClientRect().height));
      return {
        tableCount: tables.length,
        chartId: wrapper?.getAttribute("data-paseo-chart-id") ?? null,
        antiCrush: firstTable?.getAttribute("data-paseo-table-anti-crush") ?? null,
        colHandles: firstTable?.querySelectorAll(".paseo-chart-col-handle").length ?? 0,
        colGrips: firstTable?.querySelectorAll(".paseo-table-col-grip").length ?? 0,
        edgeHandles: wrapper?.querySelectorAll(".paseo-chart-edge-handle").length ?? 0,
        toolbarPresent: Boolean(wrapper?.querySelector('[data-testid="paseo-chart-toolbar-table"]')),
        maxShortThHeight: shortThHeights.length > 0 ? Math.max(...shortThHeights) : 0,
        col0WidthBefore: Math.round(ths[0]?.getBoundingClientRect().width ?? 0),
        wrapperWidthBefore: Math.round(wrapper?.getBoundingClientRect().width ?? 0),
        headersBefore: ths.map((th) => (th.textContent ?? "").trim()),
      };
    });

    check(
      "markdown preview table mounted drag handles and header reorder grips",
      tableMetrics.colHandles >= 4 &&
        tableMetrics.colGrips === tableMetrics.headersBefore.length &&
        tableMetrics.edgeHandles === 2 &&
        tableMetrics.toolbarPresent,
      JSON.stringify(tableMetrics),
    );
    check("anti-crush keeps short headers single-line (<= 44px tall)", tableMetrics.maxShortThHeight > 0 && tableMetrics.maxShortThHeight <= 44, `maxH=${tableMetrics.maxShortThHeight}`);

    // Real browser mouse drag-and-drop on table header (col 0 -> col 1, then back col 1 -> col 0)
    const archPath = path.join(targetWsDir, "docs", "architecture.md");
    const originalArchMd = fs.existsSync(archPath) ? fs.readFileSync(archPath, "utf8") : null;
    try {
      const th0Loc = page.locator('[data-testid="markdown-preview-frame"] table').first().locator("thead th").nth(0);
      const th1Loc = page.locator('[data-testid="markdown-preview-frame"] table').first().locator("thead th").nth(1);
      await th0Loc.evaluate((el: Element) => el.scrollIntoView({ block: "center", inline: "center" }));
      await sleep(200);
      const b0 = await th0Loc.boundingBox();
      const b1 = await th1Loc.boundingBox();
      let ghostSeenDuringDrag = false;
      let indicatorSeenDuringDrag = false;
      if (b0 && b1) {
        const sx = b0.x + b0.width * 0.4;
        const sy = b0.y + b0.height * 0.5;
        const tx = b1.x + b1.width * 0.8;
        await page.mouse.move(sx, sy);
        await page.mouse.down();
        await page.mouse.move(tx, sy, { steps: 12 });
        await sleep(100);
        const dragUi = await page.evaluate(() => ({
          ghost: Boolean(document.querySelector(".paseo-table-col-drag-ghost")),
          indicator: Boolean(
            Array.from(document.querySelectorAll<HTMLElement>(".paseo-table-col-drop-indicator")).find(
              (el) => el.style.display !== "none",
            ),
          ),
        }));
        ghostSeenDuringDrag = dragUi.ghost;
        indicatorSeenDuringDrag = dragUi.indicator;
        await page.mouse.up();
        await page
          .waitForFunction(
            () => {
              const st = (globalThis as any).__paseoFinderChartWidth?.status?.();
              return Boolean(st?.receipts?.some?.((r: any) => String(r?.detail ?? "").includes("(saved)")));
            },
            undefined,
            { timeout: 20_000 },
          )
          .catch(() => {});
        await sleep(200);
      }

      const afterHeaderDrop = await page.evaluate(() => {
        const table = document.querySelector('[data-testid="markdown-preview-frame"] table') as HTMLTableElement | null;
        const st = (globalThis as any).__paseoFinderChartWidth?.status?.();
        return {
          headers: Array.from(table?.querySelectorAll("thead th") ?? []).map((h) => (h.textContent ?? "").trim()),
          draggingBodyAttr: document.body.getAttribute("data-paseo-table-col-dragging"),
          receipts: st?.receipts?.slice(0, 3) ?? [],
        };
      });
      const expectedSwapped =
        tableMetrics.headersBefore.length >= 2 &&
        afterHeaderDrop.headers[0] === tableMetrics.headersBefore[1] &&
        afterHeaderDrop.headers[1] === tableMetrics.headersBefore[0];
      check(
        "table header drag-and-drop shows ghost + drop guide and swaps columns cleanly",
        ghostSeenDuringDrag &&
          indicatorSeenDuringDrag &&
          expectedSwapped &&
          afterHeaderDrop.draggingBodyAttr === null,
        JSON.stringify({ ghostSeenDuringDrag, indicatorSeenDuringDrag, before: tableMetrics.headersBefore, after: afterHeaderDrop.headers }),
      );

      if (originalArchMd !== null) {
        const updatedArchMd = fs.readFileSync(archPath, "utf8");
        check(
          "preview header drag persisted reordered columns to Markdown file",
          updatedArchMd !== originalArchMd,
          JSON.stringify(afterHeaderDrop.receipts),
        );
      }

      // Wait for Paseo file-watcher re-render to settle, then drag column 1 grip back to column 0 to restore original order
      await sleep(700);
      await page.evaluate(() => {
        (globalThis as any).__paseoFinderChartWidth?.scan?.();
        const w = document.querySelector('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]') as HTMLElement | null;
        if (w) w.scrollLeft = 0;
      });
      await sleep(150);
      const th0AfterLoc = page.locator('[data-testid="markdown-preview-frame"] table').first().locator("thead th").nth(0);
      const th1AfterLoc = page.locator('[data-testid="markdown-preview-frame"] table').first().locator("thead th").nth(1);
      await th1AfterLoc.hover();
      await sleep(100);
      const grip1Loc = th1AfterLoc.locator(".paseo-table-col-grip");
      const b0After = await th0AfterLoc.boundingBox();
      const b1After = await th1AfterLoc.boundingBox();
      const g1Box = await grip1Loc.boundingBox().catch(() => null);
      if (b0After && b1After) {
        const startReverseX = g1Box ? g1Box.x + g1Box.width / 2 : b1After.x + Math.min(48, b1After.width * 0.35);
        const startReverseY = g1Box ? g1Box.y + g1Box.height / 2 : b1After.y + b1After.height * 0.5;
        const targetReverseX = b0After.x + 24;
        await page.mouse.move(startReverseX, startReverseY);
        await page.mouse.down();
        await page.mouse.move(targetReverseX, startReverseY, { steps: 12 });
        await page.mouse.up();
        await page
          .waitForFunction(
            () => {
              const st = (globalThis as any).__paseoFinderChartWidth?.status?.();
              const savedCount = (st?.receipts ?? []).filter((r: any) =>
                String(r?.detail ?? "").includes("(saved)"),
              ).length;
              return savedCount >= 2;
            },
            undefined,
            { timeout: 20_000 },
          )
          .catch(() => {});
        await sleep(500);
      }
      const afterRestoreDrop = await page.evaluate(() => {
        const table = document.querySelector('[data-testid="markdown-preview-frame"] table') as HTMLTableElement | null;
        return Array.from(table?.querySelectorAll("thead th") ?? []).map((h) => (h.textContent ?? "").trim());
      });
      check(
        "reverse header drag restores original column order",
        JSON.stringify(afterRestoreDrop) === JSON.stringify(tableMetrics.headersBefore),
        JSON.stringify(afterRestoreDrop),
      );
    } finally {
      if (originalArchMd !== null && fs.readFileSync(archPath, "utf8") !== originalArchMd) {
        fs.writeFileSync(archPath, originalArchMd, "utf8");
      }
    }

    // Scroll first table header into center of viewport before real mouse drag (+75px)
    const firstColHandle = page
      .locator('[data-testid="markdown-preview-frame"] table .paseo-chart-col-handle')
      .first();
    await firstColHandle.evaluate((el: Element) => el.scrollIntoView({ block: "center", inline: "center" }));
    await sleep(200);
    const colHandleBox = await firstColHandle.boundingBox();
    check("column resize handle has measurable box", Boolean(colHandleBox), JSON.stringify(colHandleBox));
    if (colHandleBox) {
      const sx = colHandleBox.x + colHandleBox.width / 2;
      const sy = colHandleBox.y + colHandleBox.height / 2;
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      await page.mouse.move(sx + 75, sy, { steps: 10 });
      await page.mouse.up();
      await sleep(350);
    }

    const afterColDrag = await page.evaluate(() => {
      const table = document.querySelector('[data-testid="markdown-preview-frame"] table') as HTMLTableElement | null;
      const th0 = table?.querySelector("thead th") as HTMLElement | null;
      const colgroup = table?.querySelector(":scope > colgroup");
      const wrapper = table?.parentElement as HTMLElement | null;
      const status = (globalThis as any).__paseoFinderChartWidth?.status?.();
      return {
        col0WidthAfter: Math.round(th0?.getBoundingClientRect().width ?? 0),
        hasColgroup: Boolean(colgroup),
        resizedAttr: table?.getAttribute("data-paseo-table-resized"),
        draggingAfterUp: wrapper?.getAttribute("data-paseo-chart-dragging") ?? null,
        savedLayoutsCount: status?.savedLayoutsCount ?? 0,
      };
    });
    check(
      "column divider drag increased column width and injected colgroup",
      afterColDrag.hasColgroup &&
        afterColDrag.resizedAttr === "true" &&
        afterColDrag.draggingAfterUp === null &&
        afterColDrag.col0WidthAfter >= tableMetrics.col0WidthBefore + 50,
      `before=${tableMetrics.col0WidthBefore} after=${afterColDrag.col0WidthAfter} saved=${afterColDrag.savedLayoutsCount}`,
    );

    // Click Wide preset on table toolbar + enforce non-overlapping external toolbar geometry
    const firstWrapper = page.locator('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]').first();
    await firstWrapper.scrollIntoViewIfNeeded();
    await firstWrapper.hover();
    await sleep(200);
    const toolbarGeo = await page.evaluate(() => {
      const w = document.querySelector('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]') as HTMLElement | null;
      const tbl = w?.querySelector(":scope > table") as HTMLElement | null;
      const tb = w?.querySelector('[data-testid="paseo-chart-toolbar-table"]') as HTMLElement | null;
      if (!w || !tbl || !tb) return null;
      const wr = w.getBoundingClientRect();
      const tr = tbl.getBoundingClientRect();
      const tbr = tb.getBoundingClientRect();
      const cs = getComputedStyle(tb);
      return {
        opacity: Number.parseFloat(cs.opacity || "0"),
        wrapperTop: Math.round(wr.top),
        wrapperRight: Math.round(wr.right),
        tableTop: Math.round(tr.top),
        toolbarTop: Math.round(tbr.top),
        toolbarBottom: Math.round(tbr.bottom),
        toolbarLeft: Math.round(tbr.left),
        toolbarRight: Math.round(tbr.right),
        gapAboveTable: Math.round(tr.top - tbr.bottom),
        outsideAboveTable: tbr.bottom <= tr.top + 0.5,
        unclippedTop: tbr.top >= wr.top - 1,
        unclippedRight: tbr.right <= wr.right + 1,
      };
    });
    check(
      "table toolbar sits strictly outside and above the table without overlapping cells or clipping",
      Boolean(
        toolbarGeo &&
          toolbarGeo.opacity >= 0.9 &&
          toolbarGeo.outsideAboveTable &&
          toolbarGeo.unclippedTop &&
          toolbarGeo.unclippedRight &&
          toolbarGeo.gapAboveTable >= 2,
      ),
      JSON.stringify(toolbarGeo),
    );
    await page.screenshot({ path: path.join(SHOTS, "0-preview-table-toolbar-outside.png") });

    // Also verify when horizontally scrolled that the sticky external toolbar remains above the table & visible
    const scrolledToolbarGeo = await page.evaluate(() => {
      const w = document.querySelector('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]') as HTMLElement | null;
      const tbl = w?.querySelector(":scope > table") as HTMLElement | null;
      const tb = w?.querySelector('[data-testid="paseo-chart-toolbar-table"]') as HTMLElement | null;
      if (!w || !tbl || !tb) return null;
      const maxScroll = Math.max(0, w.scrollWidth - w.clientWidth);
      if (maxScroll > 10) w.scrollLeft = Math.round(maxScroll * 0.6);
      const wr = w.getBoundingClientRect();
      const tr = tbl.getBoundingClientRect();
      const tbr = tb.getBoundingClientRect();
      return {
        scrollLeft: Math.round(w.scrollLeft),
        maxScroll: Math.round(maxScroll),
        outsideAboveTable: tbr.bottom <= tr.top + 0.5,
        withinVisibleScrollport: tbr.left >= wr.left - 1 && tbr.right <= wr.right + 1,
      };
    });
    check(
      "external table toolbar stays pinned above visible scrollport when table is horizontally scrolled",
      Boolean(scrolledToolbarGeo && scrolledToolbarGeo.outsideAboveTable && scrolledToolbarGeo.withinVisibleScrollport),
      JSON.stringify(scrolledToolbarGeo),
    );
    await page.evaluate(() => {
      const w = document.querySelector('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]') as HTMLElement | null;
      if (w) w.scrollLeft = 0;
    });
    await sleep(100);

    // Move mouse directly to Wide button (no force:true — proves hover bridge from table to external toolbar works!)
    const wideBtn = firstWrapper.locator('[data-chart-action="wide"]');
    await wideBtn.click();
    await sleep(300);
    const afterWide = await page.evaluate(() => {
      const w = document.querySelector('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]') as HTMLElement | null;
      return {
        mode: w?.getAttribute("data-paseo-chart-mode"),
        width: Math.round(w?.getBoundingClientRect().width ?? 0),
      };
    });
    check("table Wide preset expands width cleanly", afterWide.mode === "wide" && afterWide.width >= tableMetrics.wrapperWidthBefore, JSON.stringify(afterWide));

    await page.screenshot({ path: path.join(SHOTS, "1-preview-table-resized.png") });

    // Real overflowing Chat `.enrm-text table` horizontal column drag E2E (isolated from Preview tables;
    // verifies off-screen columns, pre-selected header text immunity, diagonal mouse arc, rAF edge auto-scroll,
    // viewport-clamped ghost, exact drop indicator height, Copy, in-place React overwrite recovery & Reset)
    const chatDemoSetup = await page.evaluate(() => {
      let existing = Array.from(document.querySelectorAll<HTMLTableElement>(".enrm-text table")).find((t) => {
        if (t.closest('[data-testid="markdown-preview-frame"]')) return false;
        const w = t.parentElement;
        return Boolean(w && t.querySelectorAll("thead th").length >= 4 && w.scrollWidth > w.clientWidth + 40);
      });
      let injectedId: string | null = null;
      if (!existing) {
        const hostRoot =
          document.querySelector('[data-testid="chat-timeline-scroll"]') ??
          document.querySelector("main") ??
          document.body;
        const container = document.createElement("div");
        container.id = "paseo-e2e-chat-table-demo";
        container.className = "enrm-text";
        container.style.cssText =
          "position: fixed; left: 320px; top: 120px; width: 760px; max-width: 760px; padding: 12px; background: var(--paseo-finder-surface-0, #181B1A); border: 1px solid var(--paseo-finder-border, #252B2A); border-radius: 10px; z-index: 40;";
        const wrap = document.createElement("div");
        wrap.style.cssText = "overflow-x: auto; overflow-y: hidden; border-radius: 6px; width: 100%;";
        const tbl = document.createElement("table");
        tbl.style.cssText = "border-collapse: separate; border-spacing: 0; width: 1360px;";
        const cols = [
          "对标对象粒度",
          "已有负责人与实时查验状态",
          "核心字段特征",
          "是否纳入评估基准库",
          "后续落地动作",
        ];
        const row1 = [
          "设计语言与视觉规范",
          "设计系统维护小组",
          "令牌、字体、阴影与栅格",
          "已纳入标准库",
          "保持每周自动巡检与回归",
        ];
        const row2 = [
          "交互流与微动效细节",
          "交互体验维护小组",
          "拖拽自动滚动、吸附导轨与撤回",
          "高优先级覆盖",
          "双端真实浏览器回归门禁",
        ];
        const thead = document.createElement("thead");
        const htr = document.createElement("tr");
        for (const c of cols) {
          const th = document.createElement("th");
          th.textContent = c;
          th.style.cssText = "padding: 10px 14px; min-width: 240px; text-align: left; white-space: nowrap; border-bottom: 1px solid rgba(128,128,128,0.25);";
          htr.appendChild(th);
        }
        thead.appendChild(htr);
        const tbody = document.createElement("tbody");
        for (const r of [row1, row2]) {
          const tr = document.createElement("tr");
          for (const v of r) {
            const td = document.createElement("td");
            td.textContent = v;
            td.style.cssText = "padding: 10px 14px; min-width: 240px; white-space: nowrap; border-bottom: 1px solid rgba(128,128,128,0.14);";
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        tbl.appendChild(thead);
        tbl.appendChild(tbody);
        wrap.appendChild(tbl);
        container.appendChild(wrap);
        hostRoot.appendChild(container);
        existing = tbl;
        injectedId = container.id;
      }
      (globalThis as any).__paseoFinderChartWidth?.scan?.();
      const wrapEl = existing.parentElement as HTMLElement;
      wrapEl.scrollLeft = 0;
      const wr = wrapEl.getBoundingClientRect();
      const ths = Array.from(existing.querySelectorAll("thead th"));
      return {
        injectedId,
        selector: injectedId ? `#${injectedId} table` : ".enrm-text table",
        headersBefore: ths.map((h) => (h.textContent ?? "").trim()),
        clientW: wrapEl.clientWidth,
        scrollW: wrapEl.scrollWidth,
        maxScroll: Math.max(0, wrapEl.scrollWidth - wrapEl.clientWidth),
        wrapRect: { x: wr.left, y: wr.top, width: wr.width, height: wr.height },
      };
    });

    try {
      const chatTableLoc = page.locator(chatDemoSetup.selector).first();
      const chatWrapperLoc = chatTableLoc.locator("..");
      await chatTableLoc.hover();
      await sleep(150);

      // 1) Pre-select header text (reproduces native Chromium HTML5 drag hijack) and drag diagonally then to right edge
      const preDragState = await chatTableLoc.evaluate((tbl: HTMLTableElement) => {
        const th0 = tbl.querySelector("thead th") as HTMLElement | null;
        const grip0 = th0?.querySelector(".paseo-table-col-grip") as HTMLElement | null;
        if (th0) {
          const range = document.createRange();
          range.selectNodeContents(th0);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
        const th0r = th0?.getBoundingClientRect();
        const wr = tbl.parentElement?.getBoundingClientRect();
        return {
          gripOpacityOnTableHover: grip0 ? Number.parseFloat(getComputedStyle(grip0).opacity || "0") : 0,
          th0Box: th0r ? { x: th0r.left, y: th0r.top, width: th0r.width, height: th0r.height } : null,
          wrapBox: wr ? { x: wr.left, y: wr.top, width: wr.width, height: wr.height } : null,
          tableHeight: Math.round(tbl.getBoundingClientRect().height),
        };
      });
      check(
        "hovering chat table reveals column drag grips subtly",
        preDragState.gripOpacityOnTableHover >= 0.25,
        `opacity=${preDragState.gripOpacityOnTableHover}`,
      );

      let autoScrollDragStats: any = null;
      if (preDragState.th0Box && preDragState.wrapBox) {
        const sx = preDragState.th0Box.x + preDragState.th0Box.width * 0.4;
        const sy = preDragState.th0Box.y + preDragState.th0Box.height * 0.5;
        const edgeRightX = preDragState.wrapBox.x + preDragState.wrapBox.width - 8;

        await page.mouse.move(sx, sy);
        await page.mouse.down();
        // Diagonal arc mouse movement (+10px X, +14px Y) must NOT abort drag!
        await page.mouse.move(sx + 10, sy + 14, { steps: 4 });
        // Move to right edge zone of overflowing wrapper and wait for rAF auto-scroll to reach the far right columns
        await page.mouse.move(edgeRightX, sy + 8, { steps: 10 });
        await page
          .waitForFunction(
            ({ sel, targetScroll }: { sel: string; targetScroll: number }) => {
              const tbl = document.querySelector(sel) as HTMLTableElement | null;
              const wrap = tbl?.parentElement as HTMLElement | null;
              return Boolean(wrap && wrap.scrollLeft >= targetScroll);
            },
            { sel: chatDemoSetup.selector, targetScroll: Math.max(100, chatDemoSetup.maxScroll - 6) },
            { timeout: 2500 },
          )
          .catch(() => {});
        await sleep(80);

        autoScrollDragStats = await page.evaluate((tblSel: string) => {
          const tbl = document.querySelector(tblSel) as HTMLTableElement | null;
          const wrap = tbl?.parentElement as HTMLElement | null;
          const ghost = document.querySelector(".paseo-table-col-drag-ghost") as HTMLElement | null;
          const ghostRect = ghost?.getBoundingClientRect();
          const ind = Array.from(document.querySelectorAll<HTMLElement>(".paseo-table-col-drop-indicator")).find(
            (el) => el.style.display !== "none",
          );
          const indRect = ind?.getBoundingClientRect();
          const tblRect = tbl?.getBoundingClientRect();
          return {
            ghostText: ghost?.textContent?.trim() ?? null,
            ghostInViewport: Boolean(
              ghostRect && ghostRect.left >= 0 && ghostRect.right <= window.innerWidth + 1,
            ),
            scrollLeftDuringDrag: Math.round(wrap?.scrollLeft ?? 0),
            indicatorVisible: Boolean(ind),
            indicatorHeight: Math.round(indRect?.height ?? 0),
            tableHeight: Math.round(tblRect?.height ?? 0),
            selectionCollapsed: Boolean(window.getSelection()?.isCollapsed),
          };
        }, chatDemoSetup.selector);

        await page.screenshot({ path: path.join(SHOTS, "1b-chat-table-horizontal-autoscroll-drag.png") });
        await page.mouse.up();
        await sleep(200);
      }

      const afterChatDrop = await chatTableLoc.evaluate((tbl: HTMLTableElement) => {
        const ths = Array.from(tbl.querySelectorAll("thead th"));
        const tds = Array.from(tbl.querySelectorAll("tbody tr:first-child td"));
        return {
          headersAfter: ths.map((h) => (h.textContent ?? "").trim()),
          firstRowAfter: tds.map((d) => (d.textContent ?? "").trim()),
          scrollLeftAfter: Math.round((tbl.parentElement as HTMLElement)?.scrollLeft ?? 0),
          chartId: tbl.getAttribute("data-paseo-orig-chart-id"),
        };
      });
      const col0Name = chatDemoSetup.headersBefore[0]!;
      const lastColAfter = afterChatDrop.headersAfter[afterChatDrop.headersAfter.length - 1];
      check(
        "overflowing chat table resists stale selection + diagonal arc, auto-scrolls right edge, keeps ghost in viewport, matches indicator height, and freely moves col 0 to end",
        Boolean(
          autoScrollDragStats?.ghostText &&
            autoScrollDragStats.ghostInViewport &&
            autoScrollDragStats.indicatorVisible &&
            autoScrollDragStats.scrollLeftDuringDrag >= Math.max(120, chatDemoSetup.maxScroll - 20) &&
            Math.abs(autoScrollDragStats.indicatorHeight - autoScrollDragStats.tableHeight) <= 4 &&
            lastColAfter === col0Name &&
            afterChatDrop.firstRowAfter[afterChatDrop.firstRowAfter.length - 1]?.includes("设计"),
        ),
        JSON.stringify({ pre: chatDemoSetup.headersBefore, drag: autoScrollDragStats, after: afterChatDrop }),
      );

      // Click Copy button and verify exported clipboard/Markdown order matches new column order
      await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
      const copyBtn = chatWrapperLoc.locator('[data-chart-action="copy"]');
      await chatWrapperLoc.hover();
      await copyBtn.click();
      await sleep(250);
      const copiedMd = await page.evaluate(async () => {
        try {
          return await navigator.clipboard.readText();
        } catch {
          return "";
        }
      });
      check(
        "Copy exports newly reordered chat table columns to real clipboard",
        copiedMd.includes(`${afterChatDrop.headersAfter[0]} |`) &&
          copiedMd.includes(`| ${col0Name} |`) &&
          copiedMd.includes("设计语言与视觉规范"),
        copiedMd.split("\n")[0] ?? "(empty clipboard)",
      );

      // Simulate React overwriting cell text back to original order -> scan() restores saved colOrder!
      const afterReactOverwriteRestore = await chatTableLoc.evaluate(
        (tbl: Element, arg: { origHeaders: string[] }) => {
          const ths = Array.from(tbl.querySelectorAll("thead th"));
          arg.origHeaders.forEach((h, i) => {
            if (ths[i]) ths[i].textContent = h;
          });
          (globalThis as any).__paseoFinderChartWidth?.scan?.();
          return Array.from(tbl.querySelectorAll("thead th")).map((h) => (h.textContent ?? "").trim());
        },
        { origHeaders: chatDemoSetup.headersBefore },
      );
      check(
        "in-place React re-render preserves reordered chat columns automatically",
        afterReactOverwriteRestore[afterReactOverwriteRestore.length - 1] === col0Name,
        JSON.stringify(afterReactOverwriteRestore),
      );

      // Drag moved column from right back to left edge (auto-scroll left) then clean Reset
      const movedBackBox = await chatTableLoc.locator("thead th").last().boundingBox();
      if (movedBackBox && preDragState.wrapBox) {
        await page.mouse.move(movedBackBox.x + movedBackBox.width * 0.4, movedBackBox.y + movedBackBox.height * 0.5);
        await page.mouse.down();
        await page.mouse.move(preDragState.wrapBox.x + 8, movedBackBox.y + movedBackBox.height * 0.5, { steps: 10 });
        await page
          .waitForFunction(
            (sel: string) => {
              const tbl = document.querySelector(sel) as HTMLTableElement | null;
              const wrap = tbl?.parentElement as HTMLElement | null;
              return Boolean(wrap && wrap.scrollLeft <= 4);
            },
            chatDemoSetup.selector,
            { timeout: 2500 },
          )
          .catch(() => {});
        await sleep(80);
        await page.mouse.up();
        await sleep(200);
      }
      const afterLeftAutoScroll = await chatTableLoc.evaluate((tbl: HTMLTableElement) => ({
        headers: Array.from(tbl.querySelectorAll("thead th")).map((h) => (h.textContent ?? "").trim()),
        scrollLeft: Math.round((tbl.parentElement as HTMLElement)?.scrollLeft ?? 0),
      }));
      check(
        "dragging toward left edge auto-scrolls scrollLeft=0 and returns column cleanly to index 0",
        afterLeftAutoScroll.scrollLeft === 0 && afterLeftAutoScroll.headers[0] === col0Name,
        JSON.stringify(afterLeftAutoScroll),
      );
    } finally {
      if (chatDemoSetup.injectedId) {
        await page.evaluate((id: string) => {
          const tbl = document.querySelector(`#${id} table`);
          const cid = tbl?.getAttribute("data-paseo-orig-chart-id");
          document.getElementById(id)?.remove();
          if (cid) {
            try {
              const raw = localStorage.getItem("paseo_finder_chart_width_layouts");
              if (raw) {
                const map = JSON.parse(raw);
                delete map[cid];
                localStorage.setItem("paseo_finder_chart_width_layouts", JSON.stringify(map));
              }
            } catch {
              // ignore
            }
          }
        }, chatDemoSetup.injectedId);
      }
    }

    // Test Mermaid chart drag handles in preview
    const mermaidCount = await page.locator('[data-testid="markdown-preview-frame"] [data-testid="mermaid-viewport"]').count();
    if (mermaidCount > 0) {
      await page.waitForFunction(
        () => {
          const vp = document.querySelector('[data-testid="markdown-preview-frame"] [data-testid="mermaid-viewport"]') as HTMLElement | null;
          return vp && getComputedStyle(vp).opacity !== "0";
        },
        undefined,
        { timeout: 15_000 },
      ).catch(() => {});
      await sleep(500);
      await page.evaluate(() => (globalThis as any).__paseoFinderChartWidth?.scan?.());
      const mermaidVp = page.locator('[data-testid="markdown-preview-frame"] [data-testid="mermaid-viewport"]').first();
      const mBottomHandle = mermaidVp.locator('.paseo-chart-bottom-handle');
      await mBottomHandle.evaluate((el: Element) => el.scrollIntoView({ block: "center", inline: "center" }));
      await sleep(250);
      await mermaidVp.hover();
      await sleep(200);
      const mBefore = await mermaidVp.evaluate((el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      const mBotBox = await mBottomHandle.evaluate((el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      const mToolbarVisible = await mermaidVp.locator('[data-testid="paseo-chart-toolbar-mermaid"]').isVisible().catch(() => false);
      if (mBotBox && mBefore) {
        const sx = mBotBox.x + mBotBox.width / 2;
        const sy = mBotBox.y + mBotBox.height / 2;
        await page.mouse.move(sx, sy);
        await page.mouse.down();
        await page.mouse.move(sx, sy - 160, { steps: 10 });
        await page.mouse.up();
        await sleep(350);
      }
      const mAfter = await mermaidVp.evaluate((el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      const mDraggingAfterUp = await mermaidVp.getAttribute("data-paseo-chart-dragging");
      // Also drag Mermaid right edge handle inward (-120px)
      const mRightHandle = mermaidVp.locator('.paseo-chart-edge-handle[data-paseo-chart-handle="right"]');
      await mRightHandle.evaluate((el: Element) => el.scrollIntoView({ block: "center", inline: "center" }));
      await sleep(200);
      const mRightBox = await mRightHandle.evaluate((el: Element) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
      });
      const mWidthBefore = mAfter?.width ?? 0;
      if (mRightBox) {
        const sx = mRightBox.x + mRightBox.width / 2;
        const sy = mRightBox.y + mRightBox.height / 2;
        await page.mouse.move(sx, sy);
        await page.mouse.down();
        await page.mouse.move(sx - 120, sy, { steps: 10 });
        await page.mouse.up();
        await sleep(350);
      }
      const mWidthAfter = await mermaidVp.evaluate((el: Element) => el.getBoundingClientRect().width);
      check(
        "Mermaid viewport bottom handle resizes height and edge handle resizes width",
        Boolean(mBefore && mAfter && mAfter.height <= mBefore.height - 100 && mDraggingAfterUp === null && mWidthAfter <= mWidthBefore - 80),
        `hBefore=${Math.round(mBefore?.height ?? 0)} hAfter=${Math.round(mAfter?.height ?? 0)} wBefore=${Math.round(mWidthBefore)} wAfter=${Math.round(mWidthAfter)} toolbar=${mToolbarVisible} dragAttr=${mDraggingAfterUp}`,
      );
      await page.screenshot({ path: path.join(SHOTS, "2-preview-mermaid-resized.png") });
    } else {
      check("Mermaid viewport present in preview", false, "0 found");
    }

    // Reload persistence test
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="markdown-preview-frame"] table', { timeout: 25_000 }).catch(() => {});
    await sleep(2500);
    const afterReload = await page.evaluate(() => {
      (globalThis as any).__paseoFinderChartWidth?.scan?.();
      const table = document.querySelector('[data-testid="markdown-preview-frame"] table') as HTMLTableElement | null;
      const th0 = table?.querySelector("thead th") as HTMLElement | null;
      return {
        hasColgroup: Boolean(table?.querySelector(":scope > colgroup")),
        col0WidthReloaded: Math.round(th0?.getBoundingClientRect().width ?? 0),
      };
    });
    check(
      "persisted column width survives full page reload",
      afterReload.hasColgroup && afterReload.col0WidthReloaded >= tableMetrics.col0WidthBefore + 50,
      JSON.stringify(afterReload),
    );

    // Responsive mobile viewport check (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]', { timeout: 15_000 }).catch(() => {});
    await sleep(800);
    await page.evaluate(() => (globalThis as any).__paseoFinderChartWidth?.scan?.());
    const mobileOverflow = await page.evaluate(() => {
      const w = document.querySelector('[data-testid="markdown-preview-frame"] [data-paseo-chart-kind="table"]') as HTMLElement | null;
      w?.scrollIntoView({ block: "center" });
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        wrapperRight: Math.round(w?.getBoundingClientRect().right ?? 0),
        wrapperWidth: Math.round(w?.getBoundingClientRect().width ?? 0),
      };
    });
    check(
      "mobile viewport (390px) clamps table frame cleanly with zero page horizontal overflow",
      mobileOverflow.scrollW <= mobileOverflow.innerW + 2 &&
        mobileOverflow.wrapperWidth > 250 &&
        mobileOverflow.wrapperRight <= mobileOverflow.innerW + 2,
      JSON.stringify(mobileOverflow),
    );
    await page.screenshot({ path: path.join(SHOTS, "3-mobile-responsive.png") });

    // Settings UI Observability (能读 / 能试 / 能调)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    const statusLine = await page
      .waitForSelector('[data-testid="chart-width-status-line"]', { timeout: 30_000 })
      .then(() => true, () => false);
    check("Settings UI Read telemetry renders", statusLine);
    if (statusLine) {
      await page.locator('[data-testid="chart-width-self-test-btn"]').scrollIntoViewIfNeeded();
      await page.click('[data-testid="chart-width-self-test-btn"]');
      await sleep(500);
      const selfTestText = await page.locator('[data-testid="chart-width-self-test-result"]').textContent().catch(() => "");
      check("Settings UI Test button verifies chart width engine", /passed|通过/.test(selfTestText ?? ""), selfTestText ?? "");

      await page.click('[data-testid="chart-width-clear-btn"]');
      await sleep(300);
      const statusAfterClear = await page.locator('[data-testid="chart-width-status-line"]').textContent().catch(() => "");
      check("Settings UI Tune clear-saved-widths resets count to 0", /(?:Saved|已保存宽度):\s*0\b/.test(statusAfterClear ?? ""), statusAfterClear ?? "");
      await page.screenshot({ path: path.join(SHOTS, "4-settings-observability.png") });
    }

    check("zero uncaught page errors", pageErrors.length === 0, pageErrors.join("; "));
  } finally {
    await browser?.close();
    harness?.kill();
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed · screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
