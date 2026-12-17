/**
 * Full end-to-end check for the Quota-Aware Message Queue Guard against the real
 * Paseo web bundle + live :6767 daemon + loaded `file-inspector-finder` plugin:
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/quota-queue-guard-e2e.mts [--port 6817] [--shots <dir>]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";
import { QUOTA_QUEUE_BANNER_ID } from "../shared/legacy-coexistence-dom";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6817) || 6817;
const SHOTS = argValue("--shots") ?? "/tmp/paseo-quota-queue-e2e";
const ROW = '[data-testid^="sidebar-workspace-row-"]';
const LEDGER_PATH = path.join(os.homedir(), ".paseo/vec-patches/quota-queued-messages.json");

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function readLedgerSafe(): { agents?: Record<string, any>; receipts?: any[] } | null {
  try {
    if (!fs.existsSync(LEDGER_PATH)) return null;
    return JSON.parse(fs.readFileSync(LEDGER_PATH, "utf8")) as { agents?: Record<string, any>; receipts?: any[] };
  } catch {
    return null;
  }
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);
  fs.mkdirSync(SHOTS, { recursive: true });
  const harness = await ensureHarness(PORT);
  const require = createRequire(import.meta.url);
  const { chromium } = require(setup.playwrightCore) as { chromium: any };
  const browser = await chromium.launch({ executablePath: setup.chrome, headless: true });

  const consoleErrors: string[] = [];
  let page: any = null;
  let cleanupAgentInfo: { serverId: string; agentId: string } | null = null;
  const ledgerBackup = fs.existsSync(LEDGER_PATH) ? fs.readFileSync(LEDGER_PATH, "utf8") : null;

  try {
    page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err: Error) => consoleErrors.push(err.message));

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(ROW, { timeout: 30_000 });
    await sleep(2200);

    // 1. Verify global bridge & HostRuntimeStore hook in the live Paseo web bundle
    const initStatus = await page.evaluate(() => {
      const api = (window as any).__paseoFinderQuotaQueue;
      return api ? api.status() : null;
    });
    check(
      "HostRuntimeStore.drainQueuedAgentMessage hook installed in live bundle",
      initStatus?.installed === true && initStatus?.storeAvailable === true,
      JSON.stringify({ installed: initStatus?.installed, storeAvailable: initStatus?.storeAvailable }),
    );

    // 2. Navigate into a genuinely idle (non-running, non-active-swarm) workspace row so Check #6's
    //    real `antigravity-ops paseo-recovery` probe sees `HEALTHY_COMPLETED` instead of `RUNNING_ACTIVE`.
    const clickedRow = await page.evaluate(() => {
      const w = window as any;
      let foundMap: Map<number, any> | null = w.__c instanceof Map ? w.__c : null;
      if (!foundMap && typeof w.__r === "function") {
        const origGet = Map.prototype.get;
        try {
          Map.prototype.get = function (k: unknown) {
            if (k === 0 && !foundMap && this.size > 50) foundMap = this as Map<number, any>;
            return origGet.call(this, k);
          };
          try { w.__r(0); } catch {}
        } finally {
          Map.prototype.get = origGet;
        }
      }
      let sessionStore: any = null;
      if (foundMap) {
        for (const rec of foundMap.values()) {
          const exp = rec?.isInitialized ? rec.publicModule?.exports : null;
          if (exp?.useSessionStore?.getState) sessionStore = exp.useSessionStore;
        }
      }
      const busyWks = new Set<string>();
      const sessions = sessionStore?.getState?.()?.sessions ?? {};
      for (const sl of Object.values(sessions) as any[]) {
        for (const ag of sl?.agents?.values?.() ?? []) {
          const st = String(ag?.status ?? "").toLowerCase();
          if (st === "running" || ag?.turn?.phase === "open") {
            if (ag?.workspaceId) busyWks.add(String(ag.workspaceId));
          }
        }
      }
      const rows = Array.from(document.querySelectorAll('[data-testid^="sidebar-workspace-row-"]')) as HTMLElement[];
      const idleRow = rows.find((el) => {
        const tid = el.getAttribute("data-testid") || "";
        const m = /(wks_[a-zA-Z0-9_-]+)/.exec(tid);
        return m?.[1] && !busyWks.has(m[1]) && !(el.textContent || "").includes("Swarm");
      }) ?? rows[0];
      idleRow?.click();
      return idleRow?.getAttribute("data-testid") ?? null;
    });
    if (!clickedRow) await page.click(ROW);
    await sleep(1600);

    // 3. Inject 503 quota error + 2 queued items and trigger real HostRuntimeStore.drainQueuedAgentMessage
    const holdSetup = await page.evaluate((bannerId: string) => {
      const w = window as any;
      const getMetro = (): Map<number, any> | null => {
        if (w.__c instanceof Map) return w.__c;
        let foundMap: Map<number, any> | null = null;
        if (typeof w.__r === "function") {
          const origGet = Map.prototype.get;
          try {
            Map.prototype.get = function (k: unknown) {
              if (k === 0 && !foundMap && this.size > 50) foundMap = this as Map<number, any>;
              return origGet.call(this, k);
            };
            try { w.__r(0); } catch {}
          } finally {
            Map.prototype.get = origGet;
          }
        }
        return foundMap;
      };
      const foundMap = getMetro();
      if (!foundMap) return { ok: false, reason: "no-metro-map" };

      let sessionStore: any = null;
      let getHostRuntimeStore: any = null;
      for (const rec of foundMap.values()) {
        const exp = rec?.isInitialized ? rec.publicModule?.exports : null;
        if (exp?.useSessionStore?.getState) sessionStore = exp.useSessionStore;
        if (typeof exp?.getHostRuntimeStore === "function") getHostRuntimeStore = exp.getHostRuntimeStore;
      }
      if (!sessionStore || !getHostRuntimeStore) return { ok: false, reason: "missing-stores" };

      const runtime = getHostRuntimeStore();
      const state = sessionStore.getState();
      const serverId = Object.keys(state.sessions || {})[0];
      const slice = state.sessions[serverId];
      if (!slice) return { ok: false, reason: "no-session-slice" };

      const urlMatch = /\/agents?\/([a-zA-Z0-9_-]{6,})/.exec(window.location.pathname + window.location.hash);
      const wksMatch = /\/workspace\/(?:[^:/?#\s]+:)?(wks_[a-zA-Z0-9_-]+)/.exec(window.location.pathname + window.location.hash);
      const activeWksId = wksMatch?.[1] ?? "";
      let firstAgentId = urlMatch?.[1] ?? "";
      if (!firstAgentId && activeWksId) {
        for (const [aid, ag] of slice.agents?.entries?.() ?? []) {
          if (String((ag as any)?.workspaceId ?? "") === activeWksId && String(ag?.status ?? "").toLowerCase() !== "running") {
            firstAgentId = aid;
            break;
          }
        }
        if (!firstAgentId) {
          for (const [aid, ag] of slice.agents?.entries?.() ?? []) {
            if (String((ag as any)?.workspaceId ?? "") === activeWksId) {
              firstAgentId = aid;
              break;
            }
          }
        }
      }
      if (!firstAgentId) {
        for (const [aid, ag] of slice.agents?.entries?.() ?? []) {
          if (String(ag?.status ?? "").toLowerCase() !== "running") {
            firstAgentId = aid;
            break;
          }
        }
      }
      if (!firstAgentId) firstAgentId = Array.from(slice.agents?.keys?.() ?? [])[0] as string;
      if (!firstAgentId) return { ok: false, reason: "no-agent" };

      const origAgent = slice.agents.get(firstAgentId);
      const nextAgents = new Map(slice.agents);
      nextAgents.set(firstAgentId, {
        ...origAgent,
        status: "error",
        lastError: "Error 503, Message: Token error: All accounts rate-limited. Cooldown wait 6343s.",
        turn: { phase: "idle", cancellationRequestId: null },
      });
      state.setAgents(serverId, nextAgents);
      state.setQueuedMessages(serverId, (prev: Map<string, any[]>) => {
        const m = new Map(prev);
        m.set(firstAgentId, [
          { id: "e2e_q1", text: "E2E Queued Step 1 (should stay held)", attachments: [] },
          { id: "e2e_q2", text: "E2E Queued Step 2 (should stay held)", attachments: [] },
        ]);
        return m;
      });

      runtime.drainQueuedAgentMessage(serverId, firstAgentId);
      const afterQueue = sessionStore.getState().sessions[serverId]?.queuedMessages?.get(firstAgentId) ?? [];
      const bannerEl = document.getElementById(bannerId);
      return {
        ok: afterQueue.length === 2 && Boolean(bannerEl),
        serverId,
        agentId: firstAgentId,
        routeUrl: window.location.href,
        afterQueueLen: afterQueue.length,
        bannerText: bannerEl?.textContent ?? null,
      };
    }, QUOTA_QUEUE_BANNER_ID);

    if (holdSetup.serverId && holdSetup.agentId) {
      cleanupAgentInfo = { serverId: holdSetup.serverId, agentId: holdSetup.agentId };
    }
    let persistedEntry: any = null;
    for (let i = 0; i < 15; i += 1) {
      await sleep(250);
      const persistedAfterHold = readLedgerSafe();
      persistedEntry = holdSetup.agentId ? persistedAfterHold?.agents?.[holdSetup.agentId] : null;
      if (persistedEntry?.held === true && persistedEntry?.queuedMessages?.length === 2) break;
    }
    await page.screenshot({ path: path.join(SHOTS, "01-quota-queue-held-in-composer.png") });

    // Also verify Dark Mode contrast in live computed styles (`--paseo-finder-surface-1/2` vs `fg`/`fg-muted`)
    const darkStyle = await page.evaluate((bannerId: string) => {
      const root = document.documentElement;
      const prevClass = root.className;
      root.className = "dark";
      window.dispatchEvent(new Event("popstate"));
      const banner = document.getElementById(bannerId);
      const btn = banner?.querySelector('[data-role="check"]') as HTMLElement | null;
      const bCs = banner ? getComputedStyle(banner) : null;
      const btnCs = btn ? getComputedStyle(btn) : null;
      const res = {
        bannerBg: bCs?.backgroundColor ?? null,
        bannerColor: bCs?.color ?? null,
        btnBg: btnCs?.backgroundColor ?? null,
        btnColor: btnCs?.color ?? null,
      };
      return { res, prevClass };
    }, QUOTA_QUEUE_BANNER_ID);
    await page.screenshot({ path: path.join(SHOTS, "01b-quota-queue-dark-theme.png") });
    await page.evaluate((prevClass: string) => {
      document.documentElement.className = prevClass;
      window.dispatchEvent(new Event("popstate"));
    }, darkStyle.prevClass);
    check(
      "Dark mode banner & Check now button resolve dark surfaces (#1E2120 / #272A29) and high-contrast text",
      darkStyle.res.bannerBg === "rgb(30, 33, 32)" &&
        darkStyle.res.btnBg === "rgb(39, 42, 41)" &&
        darkStyle.res.btnColor === "rgb(250, 250, 250)",
      JSON.stringify(darkStyle.res),
    );

    check(
      "503 quota hold keeps both messages queued, mounts composer banner, and persists to disk ledger",
      holdSetup.ok === true &&
        persistedEntry?.held === true &&
        persistedEntry?.queuedMessages?.length === 2,
      `len=${holdSetup.afterQueueLen} diskHeld=${Boolean(persistedEntry?.held)} diskCount=${persistedEntry?.queuedMessages?.length ?? 0}`,
    );

    // 4. Full browser reload: verify persisted held queue auto-restores after late WebSocket hydration
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(ROW, { timeout: 30_000 });
    await sleep(2800);
    const afterReload = await page.evaluate(
      ({ targetAid, bannerId }: { targetAid: string; bannerId: string }) => {
      const w = window as any;
      let foundMap: Map<number, any> | null = w.__c instanceof Map ? w.__c : null;
      if (!foundMap && typeof w.__r === "function") {
        const origGet = Map.prototype.get;
        try {
          Map.prototype.get = function (k: unknown) {
            if (k === 0 && !foundMap && this.size > 50) foundMap = this as Map<number, any>;
            return origGet.call(this, k);
          };
          try { w.__r(0); } catch {}
        } finally {
          Map.prototype.get = origGet;
        }
      }
      let sessionStore: any = null;
      if (foundMap) {
        for (const rec of foundMap.values()) {
          const exp = rec?.isInitialized ? rec.publicModule?.exports : null;
          if (exp?.useSessionStore?.getState) sessionStore = exp.useSessionStore;
        }
      }
      const st = sessionStore?.getState?.();
      const sessions = st?.sessions ?? {};
      let restoredLen = 0;
      for (const sl of Object.values(sessions) as any[]) {
        const q = sl?.queuedMessages?.get?.(targetAid);
        if (Array.isArray(q) && q.length > 0) restoredLen = q.length;
      }
      const api = w.__paseoFinderQuotaQueue;
      const bannerEl = document.getElementById(bannerId);
      return {
        restoredLen,
        bannerVisible: Boolean(bannerEl),
        bannerText: bannerEl?.textContent ?? null,
        heldAgents: api?.status?.()?.heldAgents?.length ?? 0,
      };
    }, { targetAid: holdSetup.agentId, bannerId: QUOTA_QUEUE_BANNER_ID });
    await page.screenshot({ path: path.join(SHOTS, "02-restored-after-reload.png") });
    check(
      "Full page.reload() restores held queued messages and re-mounts composer banner after WS hydration",
      afterReload.restoredLen === 2 && afterReload.bannerVisible === true && afterReload.heldAgents >= 1,
      JSON.stringify(afterReload),
    );

    // 5. Click real "Check now" button while Turn 0 still has local 503 signal -> must stay held (no premature drain)
    await page.evaluate((targetAid: string) => {
      const w = window as any;
      let foundMap: Map<number, any> | null = w.__c instanceof Map ? w.__c : null;
      if (!foundMap && typeof w.__r === "function") {
        const origGet = Map.prototype.get;
        try {
          Map.prototype.get = function (k: unknown) {
            if (k === 0 && !foundMap && this.size > 50) foundMap = this as Map<number, any>;
            return origGet.call(this, k);
          };
          try { w.__r(0); } catch {}
        } finally {
          Map.prototype.get = origGet;
        }
      }
      if (foundMap) {
        for (const rec of foundMap.values()) {
          const exp = rec?.isInitialized ? rec.publicModule?.exports : null;
          if (exp?.useSessionStore?.getState) {
            const st = exp.useSessionStore.getState();
            for (const [sid, sl] of Object.entries(st.sessions ?? {}) as [string, any][]) {
              const ag = sl?.agents?.get?.(targetAid);
              if (ag) {
                const next = new Map(sl.agents);
                next.set(targetAid, {
                  ...ag,
                  status: "error",
                  lastError: "Error 503, Message: Token error: All accounts rate-limited. Cooldown wait 6343s.",
                  turn: { phase: "idle", cancellationRequestId: null },
                });
                st.setAgents(sid, next);
              }
            }
          }
        }
      }
    }, holdSetup.agentId);
    await page.click(`#${QUOTA_QUEUE_BANNER_ID} [data-role="check"]`);
    await sleep(900);
    const afterBlockedClick = await page.evaluate(
      ({ targetAid, bannerId }: { targetAid: string; bannerId: string }) => {
      const w = window as any;
      let foundMap: Map<number, any> | null = w.__c instanceof Map ? w.__c : null;
      if (!foundMap && typeof w.__r === "function") {
        const origGet = Map.prototype.get;
        try {
          Map.prototype.get = function (k: unknown) {
            if (k === 0 && !foundMap && this.size > 50) foundMap = this as Map<number, any>;
            return origGet.call(this, k);
          };
          try { w.__r(0); } catch {}
        } finally {
          Map.prototype.get = origGet;
        }
      }
      let len = 0;
      if (foundMap) {
        for (const rec of foundMap.values()) {
          const exp = rec?.isInitialized ? rec.publicModule?.exports : null;
          if (exp?.useSessionStore?.getState) {
            const st = exp.useSessionStore.getState();
            for (const sl of Object.values(st.sessions ?? {}) as any[]) {
              const q = sl?.queuedMessages?.get?.(targetAid);
              if (Array.isArray(q)) len = q.length;
            }
          }
        }
      }
      return { len, bannerVisible: Boolean(document.getElementById(bannerId)) };
    }, { targetAid: holdSetup.agentId, bannerId: QUOTA_QUEUE_BANNER_ID });
    check(
      "Clicking real Check now button while Turn 0 is still in 503 error keeps both items held",
      afterBlockedClick.len === 2 && afterBlockedClick.bannerVisible === true,
      JSON.stringify(afterBlockedClick),
    );

    // 6. Simulate Turn 0 recovery + clean completion, intercept outbound drain so no dummy LLM turn runs,
    //    click Check now -> MUST drain strictly e2e_q1 first, hold e2e_q2 during Turn 1, then drain e2e_q2 after Turn 1 completes!
    const serialResult = await page.evaluate(
      async ({ targetAid, bannerId }: { targetAid: string; bannerId: string }) => {
      const w = window as any;
      let foundMap: Map<number, any> | null = w.__c instanceof Map ? w.__c : null;
      if (!foundMap && typeof w.__r === "function") {
        const origGet = Map.prototype.get;
        try {
          Map.prototype.get = function (k: unknown) {
            if (k === 0 && !foundMap && this.size > 50) foundMap = this as Map<number, any>;
            return origGet.call(this, k);
          };
          try { w.__r(0); } catch {}
        } finally {
          Map.prototype.get = origGet;
        }
      }
      let sessionStore: any = null;
      let runtimeStore: any = null;
      let runtimeProto: any = null;
      if (foundMap) {
        for (const rec of foundMap.values()) {
          const exp = rec?.isInitialized ? rec.publicModule?.exports : null;
          if (exp?.useSessionStore?.getState) sessionStore = exp.useSessionStore;
          if (typeof exp?.getHostRuntimeStore === "function") runtimeStore = exp.getHostRuntimeStore();
          if (exp?.HostRuntimeStore?.prototype) runtimeProto = exp.HostRuntimeStore.prototype;
        }
      }
      if (!sessionStore || !runtimeStore || !runtimeProto) return { ok: false, reason: "missing-runtime" };
      const st = sessionStore.getState();
      let sid = "";
      let slice: any = null;
      for (const [k, v] of Object.entries(st.sessions ?? {}) as [string, any][]) {
        if (v?.agents?.has?.(targetAid)) {
          sid = k;
          slice = v;
          break;
        }
      }
      if (!sid || !slice) return { ok: false, reason: "missing-slice" };

      const sentTexts: string[] = [];
      const patchMeta = runtimeProto.__paseoFinderQuotaQueuePatch;
      const realOrigDrain = patchMeta?.origDrain;
      if (!patchMeta || typeof realOrigDrain !== "function") {
        return { ok: false, reason: "missing-orig-drain" };
      }
      patchMeta.origDrain = function (_s: string, aid: string) {
        const curState = sessionStore.getState();
        const curSlice = curState.sessions[sid];
        const q = curSlice?.queuedMessages?.get?.(aid) ?? [];
        if (q.length === 0) return;
        sentTexts.push(q[0].text);
        curState.setQueuedMessages(sid, (prev: Map<string, any[]>) => {
          const next = new Map(prev);
          next.set(aid, q.slice(1));
          return next;
        });
      };

      try {
        const ag = slice.agents.get(targetAid);
        const nextAgents = new Map(slice.agents);
        nextAgents.set(targetAid, {
          ...ag,
          status: "idle",
          lastError: null,
          turn: { phase: "idle", cancellationRequestId: null },
        });
        st.setAgents(sid, nextAgents);

        const api = w.__paseoFinderQuotaQueue;
        await api.checkNow(targetAid);
        const afterFirstLen = (sessionStore.getState().sessions[sid]?.queuedMessages?.get(targetAid) ?? []).length;
        const afterFirstTexts = [...sentTexts];

        // Immediate back-to-back drain attempt within settle window MUST NOT drain e2e_q2
        runtimeStore.drainQueuedAgentMessage(sid, targetAid);
        const duringCooldownLen = (sessionStore.getState().sessions[sid]?.queuedMessages?.get(targetAid) ?? []).length;

        // Simulate Turn 1 running then completing cleanly -> serialPendingAgents auto-drains e2e_q2
        const runningAgents = new Map(sessionStore.getState().sessions[sid].agents);
        runningAgents.set(targetAid, {
          ...ag,
          status: "running",
          lastError: null,
          turn: { phase: "open", cancellationRequestId: null },
        });
        sessionStore.getState().setAgents(sid, runningAgents);
        await new Promise((r) => setTimeout(r, 150));

        const doneAgents = new Map(sessionStore.getState().sessions[sid].agents);
        doneAgents.set(targetAid, {
          ...ag,
          status: "idle",
          lastError: null,
          turn: { phase: "idle", cancellationRequestId: null },
        });
        sessionStore.getState().setAgents(sid, doneAgents);
        await new Promise((r) => setTimeout(r, 2200));

        const finalLen = (sessionStore.getState().sessions[sid]?.queuedMessages?.get(targetAid) ?? []).length;
        const finalBanner = document.getElementById(bannerId);
        return {
          ok:
            afterFirstLen === 1 &&
            afterFirstTexts.length === 1 &&
            duringCooldownLen === 1 &&
            finalLen === 0 &&
            sentTexts.length === 2 &&
            !finalBanner,
          afterFirstLen,
          duringCooldownLen,
          finalLen,
          sentTexts,
          finalBannerVisible: Boolean(finalBanner),
        };
      } finally {
        patchMeta.origDrain = realOrigDrain;
      }
    }, { targetAid: holdSetup.agentId, bannerId: QUOTA_QUEUE_BANNER_ID });
    check(
      "Serial drain releases strictly 1 message (Q1), guards Q2 during settle/Turn 1, then auto-drains Q2 on Turn 1 completion",
      serialResult.ok === true,
      JSON.stringify(serialResult),
    );

    // 7. Open Settings -> Plugins -> File Inspector & Finder and verify 能读/能试/能调 controls
    const settingsServerId = holdSetup.serverId || "local";
    await page.goto(`http://127.0.0.1:${PORT}/settings/hosts/${settingsServerId}/plugins/file-inspector-finder/finder-settings`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="settings-sidebar"]', { timeout: 20_000 });
    await sleep(1800);
    const inspectBtn = page
      .locator('button:has-text("Inspect Quota Queue"), [role="button"]:has-text("Inspect Quota Queue"), [role="button"]:has-text("检查排队与配额")')
      .first();
    await inspectBtn.scrollIntoViewIfNeeded();
    await inspectBtn.click();
    await page
      .waitForFunction(
        () =>
          (document.body.innerText || "").includes("Held agents:") ||
          (document.body.innerText || "").includes("暂缓会话:"),
        { timeout: 10_000 },
      )
      .catch(() => {});
    const settingsUi = await page.evaluate(() => {
      const txt = document.body.innerText || "";
      return {
        hasHoldToggle:
          txt.includes("Hold queued messages on 429 quota wait") ||
          txt.includes("429 配额冷却期间暂缓排队消息并逐条恢复"),
        hasInspectBtn: txt.includes("Inspect Quota Queue") || txt.includes("检查排队与配额"),
        hasDrainBtn: txt.includes("Check & Drain 1") || txt.includes("探测并发送 1 条"),
        hasLedgerSummary: txt.includes("Held agents:") || txt.includes("暂缓会话:"),
      };
    });
    await page.screenshot({ path: path.join(SHOTS, "03-settings-quota-queue-reconciler.png") });
    check(
      "Settings plugin screen renders Quota Queue Guard controls (Read/Test/Tune)",
      settingsUi.hasHoldToggle && settingsUi.hasInspectBtn && settingsUi.hasDrainBtn && settingsUi.hasLedgerSummary,
      JSON.stringify(settingsUi),
    );
    check("zero console/page errors during E2E", consoleErrors.length === 0, consoleErrors.slice(0, 3).join("; "));
  } finally {
    if (ledgerBackup !== null) {
      fs.writeFileSync(LEDGER_PATH, ledgerBackup, "utf8");
    } else if (cleanupAgentInfo) {
      const ledger = readLedgerSafe();
      if (ledger?.agents?.[cleanupAgentInfo.agentId]) {
        delete ledger.agents[cleanupAgentInfo.agentId];
        fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2) + "\n", "utf8");
      }
    }
    await browser.close().catch(() => {});
    if (harness) harness.kill();
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\nSummary: ${results.length - failed}/${results.length} passed`);
    if (failed > 0) process.exit(1);
  }
}

void main();
