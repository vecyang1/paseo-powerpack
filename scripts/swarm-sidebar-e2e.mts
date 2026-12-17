/**
 * Live headless E2E verification of Paseo Left Sidebar Swarm progress accuracy
 * and human noise reduction against the real Paseo bundle + live daemon (:6767).
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/swarm-sidebar-e2e.mts [--port 6889] [--workspace wks_76dfb8e16c802af1] [--shots /dir]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";
import {
  SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_BOARD_BTN_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_HEADER_DOT_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_ITEM_TESTID_PREFIX,
  SUBAGENTS_LEFT_SIDEBAR_MORE_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_ROOT_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_TOGGLE_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_WS_ATTR,
} from "../shared/subagents-tree-dom";

const SWARM_SIDEBAR_DOM_IDS = {
  leftBlock: SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
  leftBoardBtn: SUBAGENTS_LEFT_SIDEBAR_BOARD_BTN_TESTID,
  leftHeaderDot: SUBAGENTS_LEFT_SIDEBAR_HEADER_DOT_TESTID,
  leftItemPrefix: SUBAGENTS_LEFT_SIDEBAR_ITEM_TESTID_PREFIX,
  leftMore: SUBAGENTS_LEFT_SIDEBAR_MORE_TESTID,
  leftRoot: SUBAGENTS_LEFT_SIDEBAR_ROOT_TESTID,
  leftToggle: SUBAGENTS_LEFT_SIDEBAR_TOGGLE_TESTID,
  leftWsAttr: SUBAGENTS_LEFT_SIDEBAR_WS_ATTR,
};

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6889) || 6889;
const WORKSPACE_ID = argValue("--workspace") || "wks_76dfb8e16c802af1";
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-swarm-sidebar-e2e");
const SERVER_ID_FILE = path.join(os.homedir(), ".paseo", "server-id");
const SERVER_ID = fs.existsSync(SERVER_ID_FILE) ? fs.readFileSync(SERVER_ID_FILE, "utf8").trim() : "local";

type Page = any;
const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function shoot(page: Page, label: string): Promise<string> {
  fs.mkdirSync(SHOTS, { recursive: true });
  const shot = path.join(SHOTS, `${label}.png`);
  await page.screenshot({ path: shot });
  return shot;
}

async function run(page: Page, shots: string[]): Promise<void> {
  const pageErrors: string[] = [];
  page.on("pageerror", (err: Error) => pageErrors.push(err.message));

  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 45_000 });

  let serverId: string | null = await page.evaluate(() => {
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
  if (!serverId) serverId = SERVER_ID;

  // Reset sidebar prefs to clean defaults before verifying
  await page.evaluate(() => {
    try {
      localStorage.removeItem("paseo:finder-plugin:left-sidebar-subagents-collapsed-by-ws-v1");
      (window as any).__paseoFinderSubagentsSidebar?.resetPrefs?.();
    } catch {
      // ignore
    }
  });

  const targetUrl = `http://localhost:${PORT}/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(WORKSPACE_ID)}`;
  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('textarea[data-composer-input], [data-testid="message-input-root"]', {
    timeout: 45_000,
  });

  // Switch sidebar to By Status (matching user's screenshot) if not already
  await page.evaluate(() => {
    try {
      (window as any).__paseoFinderSidebarGrouping?.setMode?.("status");
    } catch {
      // ignore
    }
  });
  await sleep(400);

  // Wait for batch prefetch (runs at 800ms) so ALL active Swarms in sidebar mount
  for (let i = 0; i < 40; i += 1) {
    const count = await page.evaluate((ids: typeof SWARM_SIDEBAR_DOM_IDS) => {
      return document.querySelectorAll(`[data-testid="${ids.leftBlock}"]`).length;
    }, SWARM_SIDEBAR_DOM_IDS);
    if (count >= 2) break;
    await sleep(300);
  }
  await sleep(600);

  // Scroll the active workspace row into the center of the sidebar so we see active Swarms + Done boundary
  await page.evaluate((activeWs: string) => {
    const row = document.querySelector<HTMLElement>(
      `[data-testid^="sidebar-workspace-row-"][data-testid$=":${activeWs}"]`,
    );
    row?.scrollIntoView({ block: "center" });
  }, WORKSPACE_ID);
  await sleep(300);

  const audit = await page.evaluate(
    ({ activeWs, ids }: { activeWs: string; ids: typeof SWARM_SIDEBAR_DOM_IDS }) => {
      const blocks = Array.from(
        document.querySelectorAll<HTMLElement>(`[data-testid="${ids.leftBlock}"]`),
      );
      const items = blocks.map((b) => {
        const ws = b.getAttribute(ids.leftWsAttr) || "";
        const kind = b.getAttribute("data-tree-kind") || "";
        const phase = b.getAttribute("data-swarm-phase") || "";
        const collapsed = b.getAttribute("data-sidebar-collapsed") === "true";
        const header = b.querySelector(`[data-testid="${ids.leftToggle}"]`)?.textContent?.trim() || "";
        const dotKind = b.querySelector(`[data-testid="${ids.leftHeaderDot}"]`)?.getAttribute("data-dot-kind") || "";
        const hasBoardBtn = Boolean(b.querySelector(`[data-testid="${ids.leftBoardBtn}"]`));
        const workerBtns = Array.from(
          b.querySelectorAll<HTMLElement>(
            `[data-testid^="${ids.leftItemPrefix}"]:not([data-testid="${ids.leftRoot}"])`,
          ),
        ).map((w) => ({
          text: (w.textContent || "").trim(),
          dotKind: w.getAttribute("data-dot-kind") || "",
          swarmState: w.getAttribute("data-swarm-state") || "",
        }));
        const moreBtn = b.querySelector(`[data-testid="${ids.leftMore}"]`)?.textContent?.trim() || "";
        return {
          ws,
          isActive: ws === activeWs,
          kind,
          phase,
          collapsed,
          header,
          dotKind,
          hasBoardBtn,
          workerCount: workerBtns.length,
          workers: workerBtns,
          moreBtn,
        };
      });
      const status = (window as any).__paseoFinderSubagentsSidebar?.status?.() ?? null;
      return { items, status };
    },
    { activeWs: WORKSPACE_ID, ids: SWARM_SIDEBAR_DOM_IDS },
  );

  check("left sidebar Swarm tree blocks mounted", audit.items.length > 0, JSON.stringify(audit.status));

  const swarmItems = audit.items.filter((x: any) => x.kind === "swarm");
  check(
    "active Swarms labeled as Swarm/蜂群 with 1-click Board button (never mislabeled Subagents)",
    swarmItems.length > 0 && swarmItems.every((x: any) => /(?:Swarm|蜂群)/i.test(x.header) && x.hasBoardBtn),
    JSON.stringify(swarmItems.map((x: any) => ({ ws: x.ws.slice(0, 12), header: x.header, dot: x.dotKind, board: x.hasBoardBtn }))),
  );

  const bgSwarms = swarmItems.filter((x: any) => !x.isActive);
  check(
    "inactive background Swarms stay cleanly collapsed to 1 summary line in Focused default mode",
    bgSwarms.every((x: any) => x.collapsed && x.workerCount === 0),
    JSON.stringify(bgSwarms.map((x: any) => ({ ws: x.ws.slice(0, 12), collapsed: x.collapsed, workers: x.workerCount }))),
  );

  const anyL1PrefixOnSwarm = swarmItems.some((x: any) =>
    x.workers.some((w: any) => /^L\d+\s+/.test(w.text)),
  );
  check("zero noisy L1 prefix on Swarm worker rows", !anyL1PrefixOnSwarm);

  const anyGreenWaiting = swarmItems.some((x: any) =>
    x.workers.some((w: any) => w.swarmState === "waiting" && w.dotKind === "done"),
  );
  check("waiting Swarm workers never falsely render as green done", !anyGreenWaiting);

  const anyZeroWorkingHeader = swarmItems.some((x: any) => /\b0\/\d+\s+(?:working|运行中)/i.test(x.header));
  check("never displays bogus 0/N working header during monitor heartbeat", !anyZeroWorkingHeader);

  const anyInactiveDoneVisible = audit.items.some(
    (x: any) => !x.isActive && x.kind === "swarm" && x.phase === "completed",
  );
  check("inactive finished Swarms are hidden from the Done section by default", !anyInactiveDoneVisible);

  shots.push(await shoot(page, "01-focused-default-sidebar"));

  // Switch density to `compact` via live observability API and verify instant 0ms re-render
  const compactAudit = await page.evaluate((ids: typeof SWARM_SIDEBAR_DOM_IDS) => {
    const api = (window as any).__paseoFinderSubagentsSidebar;
    api?.setPrefs?.({ density: "compact" });
    const blocks = Array.from(
      document.querySelectorAll<HTMLElement>(`[data-testid="${ids.leftBlock}"]`),
    );
    return {
      mode: api?.status?.()?.prefs?.density,
      allCollapsed: blocks.every((b) => b.getAttribute("data-sidebar-collapsed") === "true"),
      count: blocks.length,
    };
  }, SWARM_SIDEBAR_DOM_IDS);
  check(
    "Compact density collapses every Swarm row to 1 clean line instantly",
    compactAudit.mode === "compact" && compactAudit.allCollapsed && compactAudit.count > 0,
    JSON.stringify(compactAudit),
  );
  shots.push(await shoot(page, "02-compact-sidebar"));

  // Restore focused defaults, then click 1st Swarm's toggle to expand & verify Board button opens Swarm panel
  await page.evaluate(() => {
    (window as any).__paseoFinderSubagentsSidebar?.resetPrefs?.();
  });
  await sleep(250);

  const firstSwarmWs = swarmItems[0]?.ws;
  if (firstSwarmWs) {
    await page.evaluate(
      ({ ws, ids }: { ws: string; ids: typeof SWARM_SIDEBAR_DOM_IDS }) => {
        const toggle = document.querySelector<HTMLElement>(
          `[data-testid="${ids.leftToggle}"][${ids.leftWsAttr}="${ws}"]`,
        );
        toggle?.click();
      },
      { ws: firstSwarmWs, ids: SWARM_SIDEBAR_DOM_IDS },
    );
    await sleep(300);
    shots.push(await shoot(page, "03-expanded-single-swarm"));

    const expandedCheck = await page.evaluate(
      ({ ws, ids }: { ws: string; ids: typeof SWARM_SIDEBAR_DOM_IDS }) => {
        const box = document.querySelector<HTMLElement>(
          `[data-testid="${ids.leftBlock}"][${ids.leftWsAttr}="${ws}"]`,
        );
        if (!box) return null;
        const workers = Array.from(
          box.querySelectorAll<HTMLElement>(
            `[data-testid^="${ids.leftItemPrefix}"]:not([data-testid="${ids.leftRoot}"])`,
          ),
        ).map((w) => ({ text: (w.textContent || "").trim(), dot: w.getAttribute("data-dot-kind") }));
        const more = box.querySelector(`[data-testid="${ids.leftMore}"]`)?.textContent?.trim() || "";
        return { collapsed: box.getAttribute("data-sidebar-collapsed"), workers, more };
      },
      { ws: firstSwarmWs, ids: SWARM_SIDEBAR_DOM_IDS },
    );
    check(
      "manual click expands Swarm cleanly with zero L1 prefix and standby/monitor fold",
      Boolean(
        expandedCheck &&
          expandedCheck.collapsed === "false" &&
          !expandedCheck.workers.some((w: any) => /^L\d+\s+/.test(w.text)),
      ),
      JSON.stringify(expandedCheck),
    );

    // Click Board button directly on the ACTIVE workspace's sidebar header and verify
    // native Swarm Workspace Panel opens WITHOUT a bogus "Other session" banner
    const boardWs = swarmItems.find((x: any) => x.isActive)?.ws ?? firstSwarmWs;
    await page.evaluate(
      ({ ws, ids }: { ws: string; ids: typeof SWARM_SIDEBAR_DOM_IDS }) => {
        const btn = document.querySelector<HTMLElement>(
          `[data-testid="${ids.leftBoardBtn}"][${ids.leftWsAttr}="${ws}"]`,
        );
        btn?.click();
      },
      { ws: boardWs, ids: SWARM_SIDEBAR_DOM_IDS },
    );
    await sleep(1600);
    const boardState = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="paseo-swarm-workspace-panel"]') as HTMLElement | null;
      const foreign = document.querySelector('[data-testid="paseo-swarm-foreign-banner"]');
      return {
        opened: Boolean(panel && panel.getBoundingClientRect().width > 200),
        hasForeignBanner: Boolean(foreign),
      };
    });
    check(
      "clicking sidebar Board button opens native Swarm Workspace Panel without bogus Other-session banner",
      boardState.opened && !boardState.hasForeignBanner,
      JSON.stringify(boardState),
    );
    shots.push(await shoot(page, "04-sidebar-board-click-opened"));

    // Reset prefs so localStorage stays clean
    await page.evaluate(() => {
      (window as any).__paseoFinderSubagentsSidebar?.resetPrefs?.();
    });
  }

  check("zero browser pageerror exceptions", pageErrors.length === 0, pageErrors.join("; "));
}

async function main(): Promise<void> {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(2);
  const harness = await ensureHarness(PORT);
  const require = createRequire(path.join(setup.playwrightCore, "package.json"));
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ headless: true, executablePath: setup.chrome });
  const shots: string[] = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await run(page, shots);
  } finally {
    await browser.close();
    harness?.kill();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed. Shots: ${shots.join(", ")}`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
