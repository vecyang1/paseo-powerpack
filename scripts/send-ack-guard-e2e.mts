/**
 * Live headless E2E verification for Send Ack Guard & Timeout Reconciliation against real Paseo (:6767):
 *   1. Loads real Paseo web UI through `paseo_web_harness.mjs` and waits for `file-inspector-finder` plugin.
 *   2. Verifies `window.__paseoFinderSendAckGuard` is installed and hooked into BOTH Paseo's real
 *      Metro `dispatchComposerAgentMessage` AND `DaemonClient.prototype.sendRequest`.
 *   3. Runs real `runSelfTest()` (verifying live `finder.verify_send_receipt` RPC against `~/.paseo/agent-requests`).
 *   4. Exercises real Paseo Metro `dispatchComposerAgentMessage` + `submitAgentInput` under:
 *      (a) simulated `60000ms` timeout when canonical stream acknowledged -> composer stays empty, zero error banner;
 *      (b) simulated genuine failure -> draft restored, same `clientMessageId` reused on retry.
 *   5. Navigates to Settings -> File Inspector & Finder and verifies our Settings section renders cleanly
 *      with zero console/page errors, capturing screenshots.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const PORT = Number(process.env.PASEO_PROBE_PORT ?? "6795");
const OUT_DIR =
  process.env.PASEO_E2E_SCREENSHOT_DIR ??
  path.join(os.tmpdir(), "paseo-powerpack-e2e", "send-ack-guard");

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

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });

  // Wait for plugin SendAckGuard bridge to attach
  await page.waitForFunction(
    () => {
      const g = (window as any).__paseoFinderSendAckGuard;
      const st = g?.getStatus?.();
      return Boolean(st?.installed && st?.hookedDispatch && (st?.hookedDaemonClientProto || st?.hookedClientCount > 0));
    },
    undefined,
    { timeout: 30_000 },
  );

  const initialStatus = await page.evaluate(() => (window as any).__paseoFinderSendAckGuard.getStatus());
  console.log("[e2e] initialStatus:", JSON.stringify({
    installed: initialStatus.installed,
    hookedDispatch: initialStatus.hookedDispatch,
    hookedDaemonClientProto: initialStatus.hookedDaemonClientProto,
    prefs: initialStatus.prefs,
  }));
  assert.equal(initialStatus.installed, true);
  assert.equal(initialStatus.hookedDispatch, true);
  assert.ok(initialStatus.hookedDaemonClientProto || initialStatus.hookedClientCount > 0);

  // Run live self-test (includes real daemon RPC `finder.verify_send_receipt`)
  const selfTest = await page.evaluate(() => (window as any).__paseoFinderSendAckGuard.runSelfTest());
  console.log("[e2e] selfTest:", JSON.stringify(selfTest));
  assert.equal(selfTest.ok, true, `Self-test failed: ${JSON.stringify(selfTest)}`);

  // Exercise Paseo's REAL Metro `dispatchComposerAgentMessage` + `submitAgentInput` in-page
  const metroSim = await page.evaluate(async () => {
    const win = window as any;
    let mods: Map<number, any> | null = win.__c instanceof Map ? win.__c : null;
    if (!mods && typeof win.__r === "function") {
      const origGet = Map.prototype.get;
      try {
        Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
          if (key === 0 && !mods && this.size > 50) mods = this as unknown as Map<number, any>;
          return origGet.call(this, key);
        };
        try {
          win.__r(0);
        } catch {
          // ignore
        }
      } finally {
        Map.prototype.get = origGet;
      }
    }
    let dispatchMod: any = null;
    let submitMod: any = null;
    if (mods) {
      for (const [id, rec] of mods.entries()) {
        const exp = rec?.publicModule?.exports;
        if (rec?.isInitialized && exp && typeof exp === "object") {
          if (typeof exp.dispatchComposerAgentMessage === "function") dispatchMod = exp;
          if (typeof exp.submitAgentInput === "function") submitMod = exp;
        } else if (!rec?.isInitialized && typeof rec?.factory === "function") {
          const src = Function.prototype.toString.call(rec.factory);
          if (!dispatchMod && src.includes("dispatchComposerAgentMessage")) {
            try { win.__r(id); } catch {}
            const e2 = mods.get(id)?.publicModule?.exports;
            if (typeof e2?.dispatchComposerAgentMessage === "function") dispatchMod = e2;
          }
          if (!submitMod && src.includes("submitAgentInput")) {
            try { win.__r(id); } catch {}
            const e2 = mods.get(id)?.publicModule?.exports;
            if (typeof e2?.submitAgentInput === "function") submitMod = e2;
          }
        }
      }
    }
    if (!dispatchMod || !submitMod) {
      return { ok: false, reason: `missing modules dispatch=${Boolean(dispatchMod)} submit=${Boolean(submitMod)} mods=${mods?.size ?? 0}` };
    }

    // Scenario A: timeout after provider already acknowledged -> composer must remain empty, zero error
    let aComposer = "already sent prompt text";
    let aError: string | null = null;
    let aCleared = false;
    const aResult = await submitMod.submitAgentInput({
      message: aComposer,
      attachments: [],
      hasExternalContent: false,
      allowEmptySubmit: false,
      forceSend: true,
      submitBehavior: "clear",
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: () => {},
      submitMessage: async ({ message, attachments }: any) => {
        await dispatchMod.dispatchComposerAgentMessage({
          client: {
            sendAgentMessage: async () => {
              const e: any = new Error("No response to send_agent_message_request after 60000ms");
              e.code = "DAEMON_REQUEST_TIMEOUT";
              throw e;
            },
          },
          agentId: "e2e-agent-ack",
          text: message,
          attachments,
          attachmentSubmitFormat: "legacy",
          encodeImages: async () => [],
          submission: {
            begin: () => {},
            accept: () => {},
            reject: () => "accepted",
          },
        });
      },
      clearDraft: () => {
        aCleared = true;
      },
      setUserInput: (v: string) => {
        aComposer = v;
      },
      setAttachments: () => {},
      setSendError: (e: string | null) => {
        aError = e;
      },
      setIsProcessing: () => {},
      onSubmitError: () => {},
      failedToSendMessage: "Failed to send",
    });

    // Scenario B: genuine connection loss -> restores draft AND reuses exact clientMessageId on retry
    const seenIds: string[] = [];
    let attempt = 0;
    const fakeClient = {
      sendAgentMessage: async (_ag: string, _txt: string, opts: any) => {
        seenIds.push(opts?.messageId ?? "");
        attempt += 1;
        if (attempt === 1) {
          const e: any = new Error("Connection lost");
          e.code = "DAEMON_CONNECTION_LOST";
          throw e;
        }
        return {};
      },
    };
    let bComposer = "retry me once";
    let bError: string | null = null;
    const runB = () =>
      submitMod.submitAgentInput({
        message: bComposer,
        attachments: [],
        hasExternalContent: false,
        allowEmptySubmit: false,
        forceSend: true,
        submitBehavior: "clear",
        isAgentRunning: false,
        canSubmit: true,
        queueMessage: () => {},
        submitMessage: async ({ message, attachments }: any) => {
          await dispatchMod.dispatchComposerAgentMessage({
            client: fakeClient,
            agentId: "e2e-agent-retry",
            text: message,
            attachments,
            attachmentSubmitFormat: "legacy",
            encodeImages: async () => [],
            submission: {
              begin: () => {},
              accept: () => {},
              reject: () => "rejected",
            },
          });
        },
        clearDraft: () => {},
        setUserInput: (v: string) => {
          bComposer = v;
        },
        setAttachments: () => {},
        setSendError: (e: string | null) => {
          bError = e;
        },
        setIsProcessing: () => {},
        onSubmitError: () => {},
        failedToSendMessage: "Failed to send",
      });

    const bFirst = await runB();
    const bFirstComposer = bComposer;
    const bFirstError = bError;
    const bSecond = await runB();
    const bSecondComposer = bComposer;

    return {
      ok: true,
      aResult,
      aComposer,
      aError,
      aCleared,
      bFirst,
      bFirstComposer,
      bFirstError,
      bSecond,
      bSecondComposer,
      seenIds,
      afterStatus: win.__paseoFinderSendAckGuard.getStatus(),
    };
  });

  console.log("[e2e] metroSim:", JSON.stringify({
    ok: metroSim.ok,
    aResult: metroSim.aResult,
    aComposer: metroSim.aComposer,
    aError: metroSim.aError,
    aCleared: metroSim.aCleared,
    bFirst: metroSim.bFirst,
    bFirstComposer: metroSim.bFirstComposer,
    bFirstError: metroSim.bFirstError,
    bSecond: metroSim.bSecond,
    bSecondComposer: metroSim.bSecondComposer,
    seenIds: metroSim.seenIds,
  }));

  assert.equal(metroSim.ok, true);
  assert.equal(metroSim.aResult, "submitted");
  assert.equal(metroSim.aComposer, "");
  assert.equal(metroSim.aError, null);
  assert.equal(metroSim.aCleared, true);

  assert.equal(metroSim.bFirst, "failed");
  assert.equal(metroSim.bFirstComposer, "retry me once");
  assert.equal(metroSim.bFirstError, "Connection lost");
  assert.equal(metroSim.bSecond, "submitted");
  assert.equal(metroSim.bSecondComposer, "");
  assert.equal(metroSim.seenIds.length, 2);
  assert.equal(metroSim.seenIds[0], metroSim.seenIds[1]);

  // Navigate to Settings -> Host -> File Inspector & Finder and inspect the UI section
  await page.goto(`http://127.0.0.1:${PORT}/settings/general`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await page.waitForSelector('[data-testid="settings-host-section-host"]', { timeout: 20_000 });
  await page.click('[data-testid="settings-host-section-host"]');
  await sleep(600);
  const sid = String(page.url()).split("/settings/hosts/")[1]?.split("/")[0] ?? "";
  assert.ok(sid, `Failed to resolve host serverId from ${page.url()}`);
  await page.goto(
    `http://127.0.0.1:${PORT}/settings/hosts/${sid}/plugins/file-inspector-finder/finder-settings`,
    { waitUntil: "domcontentloaded", timeout: 30_000 },
  );
  await page.waitForSelector('[data-testid="send-ack-guard-settings-card"]', {
    timeout: 25_000,
  });

  const card = page.locator('[data-testid="send-ack-guard-settings-card"]');
  await card.scrollIntoViewIfNeeded();
  await sleep(300);

  // Click Run Self-Test via real Playwright click scoped to our section
  await page.locator('[data-testid="send-ack-guard-self-test-btn"]').click();
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="send-ack-guard-settings-card"]');
      const txt = el?.textContent || "";
      return txt.includes("Client hooks: OK") || txt.includes("前端挂载: 通过");
    },
    undefined,
    { timeout: 10_000 },
  );

  // Test interactive Tune -> 240s -> Reset Defaults
  await page.locator('[data-testid="send-ack-guard-timeout-240s"]').click();
  await sleep(250);
  const tunedTimeout = await page.evaluate(() => (window as any).__paseoFinderSendAckGuard.getPrefs().sendTimeoutMs);
  assert.equal(tunedTimeout, 240_000, `Expected tuned timeout 240000, got ${tunedTimeout}`);

  await page.locator('[data-testid="send-ack-guard-reset-btn"]').click();
  await sleep(250);
  const resetTimeout = await page.evaluate(() => (window as any).__paseoFinderSendAckGuard.getPrefs().sendTimeoutMs);
  assert.equal(resetTimeout, 150_000, `Expected reset timeout 150000, got ${resetTimeout}`);

  const cardText = await card.innerText();
  console.log("[e2e] settingsSection:", JSON.stringify({ selfTestRendered: true, tunedTimeout, resetTimeout, cardTextSnippet: cardText.slice(0, 220) }));

  await sleep(300);
  const shotPath = path.join(OUT_DIR, "send-ack-guard-settings.png");
  await card.screenshot({ path: shotPath });
  console.log("[e2e] screenshot saved:", shotPath);

  assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join("; ")}`);
  console.log("[e2e] ALL CHECKS PASSED");
} finally {
  if (browser) await browser.close();
  if (harness) harness.kill("SIGTERM");
}
