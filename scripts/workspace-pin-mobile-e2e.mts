/**
 * End-to-end check for Mobile / Compact Workspace Actions "Pin workspace" / "Unpin workspace"
 * against the live Paseo daemon (`file-inspector-finder` plugin):
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/workspace-pin-mobile-e2e.mts [--port 6819] [--shots <dir>]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6819) || 6819;
const SHOTS =
  argValue("--shots") ?? path.join(os.homedir(), ".local/share/paseo-e2e/workspace-pin-mobile");
const PASEO_HOME = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
const WORKSPACES_FILE = path.join(PASEO_HOME, "projects/workspaces.json");
const ROW = '[data-testid^="sidebar-workspace-row-"]';

type Page = any;
const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function readWorkspaceRecord(workspaceId: string): Record<string, unknown> | null {
  try {
    const rows = JSON.parse(fs.readFileSync(WORKSPACES_FILE, "utf8")) as Array<Record<string, unknown>>;
    return rows.find((r) => String(r.workspaceId ?? "") === workspaceId) ?? null;
  } catch {
    return null;
  }
}

async function waitForStorePinned(
  workspaceId: string,
  expectedPinned: boolean,
  timeoutMs = 10000,
): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> | null = null;
  while (Date.now() < deadline) {
    last = readWorkspaceRecord(workspaceId);
    const isPinned = Boolean(last?.pinnedAt);
    if (isPinned === expectedPinned) return last;
    await sleep(150);
  }
  return last;
}

async function openCompactActionsMenu(page: Page): Promise<boolean> {
  const trigger = page
    .locator(
      '[data-testid="workspace-header-menu-trigger"], [data-testid="workspace-actions-menu-trigger"], [aria-label="Workspace actions"], [aria-label*="More" i]',
    )
    .filter({ hasNotText: /sidebar/i });
  const count = await trigger.count();
  for (let i = 0; i < count; i += 1) {
    const cand = trigger.nth(i);
    const box = await cand.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.height > 0 && box.y < 100 && box.x > 180) {
      await cand.click();
      await sleep(500);
      return true;
    }
  }
  return false;
}

async function approveAllPluginsIfPrompted(page: Page): Promise<number> {
  let approved = 0;
  for (let i = 0; i < 30; i += 1) {
    const btn = page.locator('[data-testid="plugin-execution-approval-allow"]').first();
    const visible = await btn.isVisible().catch(() => false);
    if (!visible) {
      if (approved > 0) break;
      await sleep(250);
      continue;
    }
    await btn.click();
    approved += 1;
    await sleep(300);
  }
  return approved;
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);
  fs.mkdirSync(SHOTS, { recursive: true });
  const harness = await ensureHarness(PORT);
  const require = createRequire(import.meta.url);
  const { chromium } = require(setup.playwrightCore) as { chromium: any };
  const browser = await chromium.launch({ executablePath: setup.chrome, headless: true });

  let page: Page = null;
  let targetWsId = "";
  let initialPinned = false;
  let initialTitle: string | null = null;
  let needsRestore = false;
  const pageErrors: string[] = [];

  try {
    page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));
    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector(ROW, { timeout: 25000 });
    const approvedCount = await approveAllPluginsIfPrompted(page);
    console.log(`Approved ${approvedCount} plugin execution prompts`);
    await sleep(2500);

    // Pick an unpinned active workspace owned by the LOCAL daemon (present in local workspaces.json)
    const localUnpinnedIds = (() => {
      try {
        const rows = JSON.parse(fs.readFileSync(WORKSPACES_FILE, "utf8")) as Array<Record<string, unknown>>;
        return rows
          .filter((r) => !r.archivedAt && !r.pinnedAt && typeof r.workspaceId === "string")
          .map((r) => String(r.workspaceId));
      } catch {
        return [] as string[];
      }
    })();

    const picked = await page.evaluate(
      ({ rowSel, allowedIds }: { rowSel: string; allowedIds: string[] }) => {
        const allowed = new Set(allowedIds);
        const rows = Array.from(document.querySelectorAll(rowSel)) as HTMLElement[];
        for (const el of rows) {
          const tid = el.getAttribute("data-testid") || "";
          const raw = tid.replace(/^sidebar-workspace-row-/, "");
          const wsId = raw.includes(":") ? raw.split(":").slice(1).join(":") : raw;
          const text = (el.textContent || "").trim();
          if (allowed.has(wsId) && !text.includes("[pin]")) {
            el.click();
            return { wsId, tid, text: text.slice(0, 60) };
          }
        }
        return null;
      },
      { rowSel: ROW, allowedIds: localUnpinnedIds },
    );
    check("1. Open an unpinned workspace on desktop", Boolean(picked?.wsId), picked ? `${picked.wsId} (${picked.text})` : "none");
    if (!picked?.wsId) throw new Error("No unpinned workspace found");
    targetWsId = picked.wsId;
    const origRec = readWorkspaceRecord(targetWsId);
    initialPinned = Boolean(origRec?.pinnedAt);
    initialTitle = typeof origRec?.title === "string" ? origRec.title : null;
    await sleep(1200);

    // 2. Verify wide desktop hides Pin workspace button by default (mobile_compact)
    const wideHasPinBtn = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('[aria-label], [title], button, [role="button"]'));
      return nodes.some((el) => {
        const t = `${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${el.textContent || ""}`.trim();
        return /^(Pin workspace|Unpin workspace|置顶工作区|取消置顶工作区)$/i.test(t);
      });
    });
    check("2. Desktop wide viewport (1280px) hides header Pin button under default mobile_compact", !wideHasPinBtn, `wideHasPinBtn=${wideHasPinBtn}`);

    // 3. Resize to iPhone viewport (390x844) and open header "..." actions sheet
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(1000);
    const opened1 = await openCompactActionsMenu(page);
    check("3. Open compact mobile header actions sheet (390x844)", opened1);

    const pinItemBefore = await page.evaluate(() => {
      const all = Array.from(document.querySelectorAll('[role="menuitem"], [role="button"], button, div'));
      const match = all.find((el) => {
        const txt = (el.textContent || "").trim();
        return txt === "Pin workspace" || txt === "置顶工作区" || txt === "Unpin workspace" || txt === "取消置顶工作区";
      });
      return match ? (match.textContent || "").trim() : "";
    });
    await page.screenshot({ path: path.join(SHOTS, "1-mobile-sheet-before-pin.png") });
    check(
      "4. Mobile actions sheet displays Pin workspace entry",
      pinItemBefore === "Pin workspace" || pinItemBefore === "置顶工作区",
      `label=${JSON.stringify(pinItemBefore)}`,
    );

    // 5. Click Pin workspace in the mobile sheet
    await page.getByText(pinItemBefore, { exact: true }).first().click();
    needsRestore = true;
    const pinnedRec = await waitForStorePinned(targetWsId, true, 10000);
    check(
      "5. Clicking Pin workspace persists pinnedAt in daemon workspaces.json",
      Boolean(pinnedRec?.pinnedAt),
      `pinnedAt=${JSON.stringify(pinnedRec?.pinnedAt ?? null)}`,
    );

    // 6. Reopen mobile sheet and verify label flipped to Unpin workspace
    await sleep(600);
    const opened2 = await openCompactActionsMenu(page);
    const pinItemAfter = await page.evaluate(() => {
      const all = Array.from(document.querySelectorAll('[role="menuitem"], [role="button"], button, div'));
      const match = all.find((el) => {
        const txt = (el.textContent || "").trim();
        return txt === "Unpin workspace" || txt === "取消置顶工作区" || txt === "Pin workspace" || txt === "置顶工作区";
      });
      return match ? (match.textContent || "").trim() : "";
    });
    await page.screenshot({ path: path.join(SHOTS, "2-mobile-sheet-after-pin.png") });
    check(
      "6. Reopening mobile actions sheet reflects live Unpin workspace state",
      opened2 && (pinItemAfter === "Unpin workspace" || pinItemAfter === "取消置顶工作区"),
      `label=${JSON.stringify(pinItemAfter)}`,
    );

    // 7. Click Unpin workspace to restore original state
    await page.getByText(pinItemAfter, { exact: true }).first().click();
    const unpinnedRec = await waitForStorePinned(targetWsId, false, 10000);
    needsRestore = false;
    check(
      "7. Clicking Unpin workspace clears pinnedAt in daemon workspaces.json",
      !unpinnedRec?.pinnedAt,
      `pinnedAt=${JSON.stringify(unpinnedRec?.pinnedAt ?? null)}`,
    );

    // 8. Zero uncaught page errors
    check("8. Zero uncaught page errors during mobile pin/unpin lifecycle", pageErrors.length === 0, pageErrors.join("; "));
  } finally {
    if (needsRestore && targetWsId && page) {
      try {
        await page.evaluate(
          async ({ wsId, pinned, title }: { wsId: string; pinned: boolean; title: string | null }) => {
            const g = window as any;
            const store = g.__paseoHostRuntimeStore;
            const clients = store?.clientsByServer ? Array.from(store.clientsByServer.values()) : [];
            for (const cl of clients as any[]) {
              if (cl?.setWorkspacePinned) await cl.setWorkspacePinned(wsId, pinned).catch(() => {});
              if (title !== null && cl?.setWorkspaceTitle) await cl.setWorkspaceTitle(wsId, title).catch(() => {});
            }
          },
          { wsId: targetWsId, pinned: initialPinned, title: initialTitle },
        );
      } catch {
        // best-effort cleanup
      }
    }
    await browser.close().catch(() => {});
    harness?.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed, shots=${SHOTS}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
