/**
 * Live E2E for the Claude Workflow progress card (T-160) in the real Paseo web app against the
 * live daemon on :6767: the card replaces the Workflow tool card, shows phases and agents, its
 * numbers match the RPC that reads Claude's files, an agent row expands to recent steps, and
 * "Open" opens Paseo's own Workflow pane. Read-only: it never sends a message to the agent.
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/claude-workflow-e2e.mts --agent <paseo agent id> [--port 6799] [--scheme light|dark]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";
import { handleInspectClaudeWorkflow } from "../server/claude-workflow-handlers.ts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6799) || 6799;
const AGENT = argValue("--agent") ?? "";
const WORKSPACE = argValue("--workspace") ?? "";
const SCHEMES = (argValue("--scheme") ?? "light,dark").split(",");
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-claude-workflow-e2e");
const SERVER_ID_FILE = path.join(os.homedir(), ".paseo", "server-id");
const SERVER_ID = fs.existsSync(SERVER_ID_FILE) ? fs.readFileSync(SERVER_ID_FILE, "utf8").trim() : "local";

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

async function runScheme(pw: any, chrome: string, scheme: string): Promise<void> {
  const browser = await pw.chromium.launch({ executablePath: chrome, headless: true });
  const errors: string[] = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: scheme });
    const page = await context.newPage();
    page.on("pageerror", (err: Error) => errors.push(`pageerror: ${err.message}`));
    page.on("console", (msg: any) => {
      if (msg.type() === "error" && /claude-workflow|Timeline renderer|Timeline transformer/i.test(msg.text())) {
        errors.push(`console.error: ${msg.text()}`);
      }
    });
    // 0.16.2 redirects a cold /agent/<id> or /workspace/<id> deep link to /open-project, so load
    // the app, then click the agent's workspace row in the sidebar like a person would.
    const firstRun = handleInspectClaudeWorkflow({ action: "list_runs", agentId: AGENT }).runs[0];
    const workspaceId =
      WORKSPACE ||
      (firstRun
        ? (handleInspectClaudeWorkflow({ action: "inspect", agentId: AGENT, runId: firstRun.runId }).run?.paseoWorkspaceId ?? "")
        : "");
    check(`[${scheme}] agent's workspace resolved`, workspaceId, workspaceId);
    if (!workspaceId) return;
    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid^="sidebar-workspace-row-"]', { timeout: 60_000 });
    await page.locator(`[data-testid^="sidebar-workspace-row-"][data-testid$=":${workspaceId}"]`).first().click();
    await page.waitForSelector('[data-testid^="workspace-tab-"]', { timeout: 60_000 });
    const agentTab = page.locator(`[data-testid^="workspace-tab-agent_"][data-testid*="${AGENT}"]`).first();
    if ((await agentTab.count()) > 0) await agentTab.click();
    await page.waitForSelector('[data-testid^="composer-dock"]', { timeout: 60_000, state: "attached" });
    await sleep(2500);

    // The newest Workflow call sits near the end; older ones need the timeline scrolled up.
    let cards = 0;
    for (let i = 0; i < 40 && cards === 0; i += 1) {
      cards = await page.locator('[data-testid^="claude-workflow-card-"]').count();
      if (cards > 0) break;
      await page.mouse.move(880, 400);
      await page.mouse.wheel(0, -3000);
      await sleep(700);
    }
    check(`[${scheme}] workflow card rendered in place of the Workflow tool card`, cards > 0, `cards=${cards}`);
    if (cards === 0) return;

    // Prefer the card whose run is still running.
    const card = page.locator('[data-testid^="claude-workflow-card-"]').last();
    await card.scrollIntoViewIfNeeded();
    await page.waitForFunction(
      () => Boolean(document.querySelector('[data-testid^="claude-workflow-card-"] [data-testid="claude-workflow-meta"]')),
      null,
      { timeout: 20_000 },
    );
    const testId = (await card.getAttribute("data-testid")) ?? "";
    const callId = testId.replace("claude-workflow-card-", "");
    const rpc = handleInspectClaudeWorkflow({ action: "inspect", agentId: AGENT, callId });
    check(`[${scheme}] RPC resolves the card's call to a run`, rpc.ok && rpc.run, rpc.message);
    const run = rpc.run!;

    const meta = (await card.locator('[data-testid="claude-workflow-meta"]').innerText()).trim();
    const status = (await card.locator('[data-testid="claude-workflow-status"]').innerText()).trim();
    console.log(`card ${callId}: status="${status}" meta="${meta}"`);
    check(
      `[${scheme}] status matches the run files`,
      status.toLowerCase().includes(run.status === "killed" ? "stopped" : run.status),
      `${status} vs ${run.status}`,
    );
    check(`[${scheme}] agent count matches the run files`, meta.includes(`${run.totals.agents} agent`), meta);
    const phaseRows = await card.locator('[data-testid^="claude-workflow-phase-"]').count();
    check(`[${scheme}] one row per phase`, phaseRows === run.phases.length, `${phaseRows} vs ${run.phases.length}`);

    const runningPhase = run.phases.find((p) => p.state === "running") ?? run.phases[0];
    const firstAgent = runningPhase?.agents[0];
    if (firstAgent) {
      let agentRow = card.locator(`[data-testid="claude-workflow-agent-${firstAgent.agentId}"]`);
      if ((await agentRow.count()) === 0) {
        await card.locator(`[data-testid="claude-workflow-phase-${runningPhase!.index}"]`).click();
        agentRow = card.locator(`[data-testid="claude-workflow-agent-${firstAgent.agentId}"]`);
      }
      check(`[${scheme}] agent row visible`, (await agentRow.count()) === 1, firstAgent.label);
      const rowText = await agentRow.innerText();
      check(`[${scheme}] agent row names the agent`, rowText.includes(firstAgent.label), rowText.slice(0, 120));
      await agentRow.click();
      const stepsShown = await page
        .waitForFunction(
          (id: string) => {
            const row = document.querySelector(`[data-testid="claude-workflow-agent-${id}"]`);
            const block = row?.parentElement;
            return (block?.innerText ?? "").split("\n").length >= 4;
          },
          firstAgent.agentId,
          { timeout: 15_000 },
        )
        .then(() => true, () => false);
      check(`[${scheme}] agent row expands to its recent steps`, stepsShown);
    }

    fs.mkdirSync(SHOTS, { recursive: true });
    const shot = path.join(SHOTS, `card-${scheme}.png`);
    await card.screenshot({ path: shot });
    console.log(`screenshot ${shot}`);

    if (run.status === "running") {
      const before = meta;
      await sleep(9_000);
      const after = (await card.locator('[data-testid="claude-workflow-meta"]').innerText()).trim();
      check(`[${scheme}] running card refreshes on its own`, after !== before, `${before} -> ${after}`);
    }

    const tabsBefore = await page.locator('[data-testid^="workspace-tab-provider_subagent_"]').count();
    await card.locator('[data-testid="claude-workflow-open"]').click();
    const opened = await page
      .waitForFunction(
        (n: number) => document.querySelectorAll('[data-testid^="workspace-tab-provider_subagent_"]').length > n,
        tabsBefore,
        { timeout: 10_000 },
      )
      .then(() => true, () => false);
    check(`[${scheme}] Open opens Paseo's Workflow pane`, opened, `tabs ${tabsBefore} -> ?`);
    check(`[${scheme}] no card errors in the console`, errors.length === 0, errors.join(" | "));
  } finally {
    await browser.close();
  }
}

async function runSettings(pw: any, chrome: string): Promise<void> {
  const browser = await pw.chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid^="sidebar-workspace-row-"]', { timeout: 60_000 });
    await page.goto(`http://localhost:${PORT}/settings/hosts/${SERVER_ID}/plugins/file-inspector-finder/finder-settings`, {
      waitUntil: "domcontentloaded",
    });
    const section = page.locator('[data-testid="paseo-claude-workflow-settings"]');
    const found = await section
      .waitFor({ state: "attached", timeout: 60_000 })
      .then(() => true, () => false);
    check("[settings] Claude workflow section rendered", found);
    if (!found) return;
    await section.scrollIntoViewIfNeeded();
    const counters = await page.locator('[data-testid="paseo-claude-workflow-counters"]').innerText();
    check("[settings] runtime counters readable", /cards=\d+ · transformed=\d+ · polls=\d+/.test(counters), counters);
    await section.locator("input").first().fill(AGENT);
    await page.locator('[data-testid="paseo-claude-workflow-list"]').click();
    const runsText = await page
      .locator('[data-testid="paseo-claude-workflow-runs"]')
      .innerText({ timeout: 20_000 })
      .catch(() => "");
    const expected = handleInspectClaudeWorkflow({ action: "list_runs", agentId: AGENT }).runs;
    check(
      "[settings] List runs shows every run the RPC reads",
      expected.length > 0 && expected.every((r) => runsText.includes(r.runId)),
      runsText.split("\n")[0] ?? "",
    );
    fs.mkdirSync(SHOTS, { recursive: true });
    await section.screenshot({ path: path.join(SHOTS, "settings.png") });
  } finally {
    await browser.close();
  }
}

async function main(): Promise<number> {
  if (!AGENT) {
    console.error("usage: --agent <paseo agent id of a Claude session that ran a Workflow>");
    return 2;
  }
  const setup = resolveHarnessSetup();
  if (!setup) return 2;
  const req = createRequire(import.meta.url);
  const pw = req(path.join(setup.playwrightCore, "index.js"));
  const harness = await ensureHarness(PORT);
  try {
    for (const scheme of SCHEMES) await runScheme(pw, setup.chrome, scheme);
    if (!args.includes("--no-settings")) await runSettings(pw, setup.chrome);
  } finally {
    harness?.kill();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (results.length === 0) return 2;
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
