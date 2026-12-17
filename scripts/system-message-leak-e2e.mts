/**
 * Live end-to-end verification of:
 *   1. Antigravity leaked `<SYSTEM_MESSAGE>` turn-boundary sanitization in Paseo chat timeline
 *      against the reported session (`9d130a84-a440-40d4-9fd6-315ecf4956d6` / `[pin] KOL communication`).
 *   2. Commit origin pill accuracy for `77ce948` (PR #26 squash-merge commit must NOT render a
 *      false `from Intake · 【CI/CD-流水线失败】` pill from unrelated CI reader `45e14ae1`).
 *   3. Settings UI `能读 / 能试 / 能调` (`agent-history-shield-status` + `agent-history-sanitize-now-btn`)
 *      with zero page errors.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";
import {
  COMMIT_PILL_V2_ATTR,
  COMMIT_PILL_V2_META_ATTR,
} from "../shared/legacy-coexistence-dom";

const args = process.argv.slice(2);
const argValue = (flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const PORT = Number(argValue("--port") || 6889) || 6889;
const SHOTS =
  argValue("--shots") ?? path.join(os.tmpdir(), "paseo-system-message-leak-e2e");
const TARGET_AGENT =
  argValue("--agent") ?? "9d130a84-a440-40d4-9fd6-315ecf4956d6";

const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function resolveServer(): string | undefined {
  const fromFlag = argValue("--server");
  if (fromFlag) return fromFlag;
  const file = path.join(os.homedir(), ".paseo", "server-id");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() || undefined : undefined;
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) {
    console.error("Playwright/Chrome setup not found.");
    process.exit(3);
  }
  const server = resolveServer();
  if (!server) {
    console.error("Missing ~/.paseo/server-id.");
    process.exit(3);
  }

  fs.mkdirSync(SHOTS, { recursive: true });
  const harness = await ensureHarness(PORT);
  const require = createRequire(import.meta.url);
  const { chromium } = require(setup.playwrightCore) as { chromium: any };
  const browser = await chromium.launch({
    executablePath: setup.chrome,
    headless: true,
  });

  const pageErrors: string[] = [];
  let page: any = null;
  try {
    page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 60_000 });

    await page.goto(`http://localhost:${PORT}/h/${server}/agent/${TARGET_AGENT}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="assistant-message"]', { timeout: 60_000 });
    await sleep(4500);

    const chatAudit = await page.evaluate(
      ({ pillAttr, metaAttr }: { pillAttr: string; metaAttr: string }) => {
        const msgs = Array.from(document.querySelectorAll('[data-testid="assistant-message"]'));
        const texts = msgs.map((el) => el.textContent ?? "");
        const rawLeaks = texts.filter(
          (t) =>
            t.includes("</SYSTEM_MESSAGE>") ||
            t.includes("The following is a <SYSTEM_MESSAGE> not actually sent by the user.") ||
            t.includes("23585942-3439-4a1d-a074-f1747755f880"),
        );
        const preservedProgress = texts.some(
          (t) => t.includes("预演校验通过") || t.includes("已通过 Swarm 多路协作完成"),
        );
        const commitCodes = Array.from(
          document.querySelectorAll('[data-testid="assistant-message"] code'),
        )
          .filter((el) => (el.textContent ?? "").trim().toLowerCase() === "77ce948")
          .map((el) => ({
            pillAgent: el.getAttribute(pillAttr),
            meta: el.getAttribute(metaAttr),
            title: el.getAttribute("title"),
          }));
        const shield = (globalThis as any).__paseoFinderTimelineHistoryShield?.getStats?.() ?? null;
        const wire = (globalThis as any).__paseoFinderTimelineWireSanitizer?.getRepairedCount?.() ?? 0;
        return {
          messageCount: msgs.length,
          rawLeakCount: rawLeaks.length,
          rawLeakSamples: rawLeaks.slice(0, 2).map((s) => s.slice(0, 120)),
          preservedProgress,
          commitCodes,
          shield,
          wireRepaired: wire,
        };
      },
      { pillAttr: COMMIT_PILL_V2_ATTR, metaAttr: COMMIT_PILL_V2_META_ATTR },
    );

    check("KOL session rendered assistant messages", chatAudit.messageCount > 0, `count=${chatAudit.messageCount}`);
    check(
      "Zero leaked </SYSTEM_MESSAGE> or hallucinated task-624 JSON in chat DOM",
      chatAudit.rawLeakCount === 0,
      chatAudit.rawLeakCount === 0
        ? `wireRepaired=${chatAudit.wireRepaired}, shieldSanitized=${chatAudit.shield?.sanitizedSystemMessageLeaks ?? 0}`
        : chatAudit.rawLeakSamples.join(" | "),
    );
    check(
      "Legitimate assistant text preserved intact",
      chatAudit.preservedProgress,
      `preserved=${chatAudit.preservedProgress}`,
    );
    const hasBogusIntakePill = chatAudit.commitCodes.some(
      (c: any) =>
        (c.pillAgent && c.pillAgent.startsWith("45e14ae1")) ||
        String(c.meta ?? "").includes("Intake"),
    );
    check(
      "Commit 77ce948 has NO bogus `from Intake` pill",
      chatAudit.commitCodes.length > 0 && !hasBogusIntakePill,
      JSON.stringify(chatAudit.commitCodes),
    );

    // Scroll directly to the exact region shown in the user's before-screenshot (预演校验通过 + PR #26 77ce948)
    await page.evaluate(() => {
      const msgs = Array.from(document.querySelectorAll('[data-testid="assistant-message"]'));
      const target =
        msgs.find((el) => (el.textContent ?? "").includes("预演校验通过")) ??
        msgs.find((el) => (el.textContent ?? "").includes("核心交付与线上结果"));
      if (target) target.scrollIntoView({ block: "start" });
    });
    await sleep(500);
    await page.screenshot({ path: path.join(SHOTS, "01-kol-chat-cleaned.png") });

    // Open Plugin Settings and verify 能读 / 能试 / 能调 controls
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${encodeURIComponent(server)}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForSelector('[data-testid="agent-history-shield-status"]', { timeout: 60_000 });
    await sleep(1000);

    const statusText =
      (await page.locator('[data-testid="agent-history-shield-status"]').textContent()) ?? "";
    check(
      "Settings Timeline Shield telemetry shows leaked-system-block counter",
      statusText.includes("清理泄露系统块=") || statusText.includes("leaked system blocks cleaned="),
      statusText.slice(0, 160),
    );

    const scanBtn = page.locator('[data-testid="agent-history-sanitize-now-btn"]');
    const btnVisible = await scanBtn.isVisible();
    check("Settings Scan & Clean button visible", btnVisible);
    if (btnVisible) {
      await scanBtn.scrollIntoViewIfNeeded();
      await scanBtn.click();
      await sleep(700);
    }
    await page.screenshot({ path: path.join(SHOTS, "02-settings-timeline-shield.png") });
    check("Zero page errors across chat & settings", pageErrors.length === 0, pageErrors.join(" | "));
  } finally {
    await browser.close().catch(() => {});
    if (harness && typeof (harness as any).stop === "function") {
      await (harness as any).stop();
    } else if (harness && typeof (harness as any).kill === "function") {
      (harness as any).kill();
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
