/**
 * End-to-end check that a chat session renders without leaking the Markdown normalizer's private
 * mask tokens (U+E000 "MDLINKMASK<n>" U+E001) into visible text, against the plugin the daemon has
 * loaded right now. Symptom it guards: a link whose label is inline code, such as
 * [`owner/repo`](https://github.com/owner/repo), showed "MDLINKMASK12" instead of the label.
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/chat-mask-leak-e2e.mts --agent <agentId> [--expect-label <text>]... \
 *     [--server srv_x] [--port 6797] [--shots <dir>]
 *
 * Run after `paseo plugin reload file-inspector-finder`. Read-only: it sends nothing. --expect-label
 * (repeatable) names a link label that must render as link text in some assistant message.
 * Screenshots show this machine's real host page, so they go to a temp dir, never the repo.
 * Exit 0 = every check passed, 1 = a check failed, 3 = setup missing.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const argValues = (flag: string) => args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]!] : []));
const PORT = Number(argValue("--port") || 6797) || 6797;
const AGENT = argValue("--agent");
const EXPECT_LABELS = argValues("--expect-label");
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-chat-mask-leak-e2e");

type Page = any;
const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function resolveServer(): string | undefined {
  const fromFlag = argValue("--server");
  if (fromFlag) return fromFlag;
  const file = path.join(os.homedir(), ".paseo", "server-id");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() || undefined : undefined;
}

async function run(page: Page, shots: string): Promise<void> {
  const server = resolveServer();
  check("server id resolved", server, server ?? "pass --server");
  if (!server || !AGENT) return;

  // Connect to the daemon on the root route first; a cold deep link can sit on the empty shell.
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 60_000 });
  await page.goto(`http://localhost:${PORT}/h/${server}/agent/${AGENT}`, { waitUntil: "domcontentloaded" });
  const rendered = await page
    .waitForSelector('[data-testid="assistant-message"]', { timeout: 60_000 })
    .then(() => true, () => false);
  if (!rendered) {
    await page.screenshot({ path: path.join(shots, "0-no-assistant-message.png") });
    check("assistant messages rendered", false, `url=${page.url()}`);
    return;
  }
  await sleep(3000);

  // The live client bundle must be the one with the recursive restore, not a cached older build.
  const selfTest = await page.evaluate(async () => {
    const api = (globalThis as any).__paseoFinderMarkdownLinks;
    return api?.selfTest ? await api.selfTest() : null;
  });
  check(
    "live client self-test restores code-in-link labels",
    selfTest?.nestedMaskRestored === true,
    selfTest ? `nestedMaskRestored=${selfTest.nestedMaskRestored} ok=${selfTest.ok}` : "markdown-link hook not installed",
  );

  const scan = await page.evaluate((labels: string[]) => {
    const OPEN = String.fromCharCode(0xe000);
    const CLOSE = String.fromCharCode(0xe001);
    const messages = Array.from(document.querySelectorAll('[data-testid="assistant-message"]'));
    const leaks = messages
      .map((m, i) => ({ i, text: m.textContent ?? "" }))
      .filter((m) => m.text.includes(OPEN) || m.text.includes(CLOSE) || m.text.includes("MDLINKMASK"))
      .map((m) => {
        const hits = [m.text.indexOf("MDLINKMASK"), m.text.indexOf(OPEN), m.text.indexOf(CLOSE)].filter((n) => n >= 0);
        const at = Math.max(0, Math.min(...hits) - 30);
        return `#${m.i}: ${m.text.slice(at, at + 80)}`;
      });
    const found = labels.map((label) => {
      const hit = messages
        .flatMap((m) => Array.from(m.querySelectorAll("*")))
        .find((el) => el.textContent === label && el.closest('a,[role="link"],[href]'));
      if (hit) (hit as HTMLElement).setAttribute("data-chat-mask-leak-e2e", "hit");
      return { label, linked: Boolean(hit) };
    });
    return { graded: messages.length, leaks, found };
  }, EXPECT_LABELS);

  check("assistant messages graded", scan.graded > 0, `${scan.graded} messages`);
  check("no mask token in any assistant message", scan.leaks.length === 0, scan.leaks.slice(0, 3).join(" | "));
  for (const f of scan.found) check(`link label renders: ${f.label}`, f.linked);

  const target = page.locator('[data-chat-mask-leak-e2e="hit"]').first();
  if (await target.count()) {
    await target.scrollIntoViewIfNeeded().catch(() => {});
    await sleep(500);
  }
  await page.screenshot({ path: path.join(shots, "1-chat.png") });
}

const setup = resolveHarnessSetup();
if (!setup) process.exit(3);
if (!AGENT) {
  console.error("pass --agent <agent id to scan>");
  process.exit(3);
}
fs.mkdirSync(SHOTS, { recursive: true });
const harness = await ensureHarness(PORT);
const { chromium } = createRequire(import.meta.url)(setup.playwrightCore);
const browser = await chromium.launch({ executablePath: setup.chrome, headless: true });
try {
  await run(await browser.newPage({ viewport: { width: 1440, height: 900 } }), SHOTS);
} catch (error) {
  check("run without exception", false, String(error).slice(0, 300));
} finally {
  await browser.close();
  harness?.kill();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed · screenshots: ${SHOTS}`);
process.exit(failed ? 1 : 0);
