/**
 * Sidebar stability check (T-196): do the sub-session decorations stay put, and do sub-session
 * rows keep one size, while the data behind them does not change? Also: does the turn footer keep
 * its label, how busy is an idle page, and do other plugin decorations blink? Runs in the real
 * Paseo web app against the plugin this machine's daemon has loaded right now.
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/sidebar-stability-e2e.mts [--port 6798] [--json out.json] [--shots <dir>] \
 *     [--only S0,T1] [--idle-ms 20000] [--foreign-writer] [--fw-ms 20000] \
 *     [--session-workspace wks_...] [--panel] [--ledger] [--bundle <plugin tree>]
 *   ... --only NV --idle-ms 180000 [--bundle <tree>]   # how long native text is on screen (native-visibility.mts)
 *   ... --only MS --idle-ms 180000                     # where a footer mount spends its time (mount-split.mts)
 *   ... --only IR | --only BO                          # injected footer rewrite; a 10 ms second writer (backoff.mts)
 *   ... --upgrade-from <tree> --upgrade-to <tree> [--tree-exclude scripts]      # reload-in-place check (upgrade.mts)
 *   ... scripts/sidebar-stability-e2e.mts --real-window 2026-12-14T07:32:00Z   # ledger only, no browser
 *
 * Parts live in ./sidebar-stability/: recorder, stimuli, footer, foreign-copy, governor (FW/FWT),
 * panel (P1/P2), identity (loaded build, ledger) and report.
 *
 * It grades the build the daemon has loaded, or with --bundle the given tree's client bundle put into
 * the page's plugin catalog (the server half stays the daemon's). Either way: protocol 2, that tree's
 * package.json version, a flap recorder and (with --bundle) the evaluated sha, else exit 3. A plugin load logged during the run voids it (exit 2).
 * --panel adds P1 (settings panel) and, with --foreign-writer, P2; --ledger checks the flap ledger.
 *
 * Only this machine's plugin copy runs: the "Allow plugin" prompt of any other host is refused and
 * the approvals are read back. Other hosts' data can still arrive routed through the local daemon
 * (a WebSocket guard only stops direct ones); their rows are never clicked. A desktop window connected to two hosts runs one plugin copy per host; `--foreign-writer`
 * adds stimulus FW, an in-page stand-in for an older copy (origin/main's stylesheet and `<button>`
 * rows) writing the same nodes. It changes page DOM only: no disk, no RPC.
 *
 * Read-only apart from navigation: it hovers, scrolls, presses (8 px sideways, so nothing is
 * reordered; the row order is read back), right-clicks then Escapes, and clicks one row. It never
 * archives, renames, sends, or clicks the clear button. Prefs written by S6 live in a throwaway
 * browser profile. Screenshots show this machine's real sidebar: temp dir only, never the repo.
 *
 * Also reported, not failed: pinned rows outside every list container the plugin knows.
 *
 * Exit 0 = stable, 1 = flap / row size change / lost decoration / legacy renderer / stuck
 * suspend / footer revert, 2 = inconclusive (nothing to measure, viewport not as requested, or the
 * plugin reloaded mid-run), 3 = setup missing (another host's plugin copy, or not the new build).
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP, FOREIGN, IDLE_MS, JSON_OUT, NATIVE_ROW, ONLY, PLUGIN_ID, PORT, PREFS_KEY, QUIET_MS, SHOTS, STYLE_ID, VIEWPORT, argValue, localServerId, type Page } from "./sidebar-stability/config.mts";
import { LIST, focusParent, suspendedNow } from "./sidebar-stability/helpers.mts";
import { FOREIGN_FOOTER, FOREIGN_STIMULUS } from "./sidebar-stability/governor.mts";
import { checkLedgerReport, countDelta, expectedBuild, installLedgerPoller, ledgerByWindow, pluginLoadsBetween, readLedger } from "./sidebar-stability/identity.mts";
import { PANEL_DURING_FOREIGN, PANEL_STIMULUS, QUICK_SETTINGS_STIMULUS, checkSwitchPersists } from "./sidebar-stability/panel.mts";
import { analyze, installRecorder, type Result } from "./sidebar-stability/recorder.mts";
import { printResult, summarize } from "./sidebar-stability/report.mts";
import { answerApprovals, localSocketsOnly } from "./sidebar-stability/session.mts";
import { STIMULI } from "./sidebar-stability/stimuli.mts";
import { buildClientBundles, type ClientBuild } from "./sidebar-stability/bundle-build.mts";
import { installRewriteMeter, NATIVE_ON_SWITCH, nativeVisibility } from "./sidebar-stability/native-visibility.mts";
import { BACKOFF } from "./sidebar-stability/backoff.mts";
import { INJECTED_REWRITE, installMountProbe, mountSplit } from "./sidebar-stability/mount-split.mts";
import { attachWire, createWire, evaluatedShas, failedToEvaluate, installEvalProbe, type Wire } from "./sidebar-stability/wire.mts";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const PANEL = process.argv.includes("--panel");
const LEDGER = process.argv.includes("--ledger");
const BUNDLE_TREE = argValue("--bundle");
const NATIVE_METER = Boolean(ONLY?.some((id) => id === "NV" || id === "NVS"));

if (argValue("--upgrade-from") || argValue("--upgrade-to")) {
  const { runUpgrade } = await import("./sidebar-stability/upgrade.mts");
  process.exit(await runUpgrade());
}

if (argValue("--real-window")) {
  const report = JSON.stringify(ledgerByWindow(Date.parse(argValue("--real-window")!)), null, 1);
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, report);
  console.log(report);
  process.exit(0);
}

async function approvedCopies(page: Page): Promise<string[]> {
  return page.evaluate((pluginId: string) => {
    const all = JSON.parse(localStorage.getItem("@paseo:plugin-execution-approvals") ?? "{}");
    return Object.keys(all).filter((host) => all[host]?.[pluginId] === "approved");
  }, PLUGIN_ID);
}

const setup = resolveHarnessSetup();
if (!setup) process.exit(3);
// --bundle: grade the tree given instead of what the daemon serves (client half only).
let under: ClientBuild | null = null;
let wire: Wire | null = null;
if (BUNDLE_TREE) {
  if (!fs.existsSync(BUNDLE_TREE)) {
    console.error("usage: --bundle <plugin tree>");
    process.exit(3);
  }
  const work = argValue("--artifacts") ?? path.join(os.homedir(), ".cache/paseo-powerpack-stage/t-196/qa-post2");
  fs.mkdirSync(work, { recursive: true });
  [under] = (await buildClientBundles([BUNDLE_TREE], work)) as [ClientBuild];
  wire = createWire(under);
  console.log(`bundle under test: package ${under.packageVersion}  sha256 ${under.sha.slice(0, 12)}  ${under.bundle.length} chars${under.borrowedModules ? "  (node_modules borrowed from the live plugin)" : ""}`);
}
const harness = await ensureHarness(PORT);
const require = createRequire(import.meta.url);
const { chromium } = require(setup.playwrightCore);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-sidebar-stability-profile-"));
const context = await chromium.launchPersistentContext(profile, { executablePath: setup.chrome, headless: true, viewport: VIEWPORT });

const results: Result[] = [];
const meta: Record<string, unknown> = { startedAt: new Date().toISOString(), foreignWriter: FOREIGN, stimuliRequested: ONLY ?? "all" };
const allDecor = new Set<string>();
const allRows = new Set<string>();
const shots: string[] = [];
let exitCode = 0;

async function shoot(page: Page, label: string): Promise<void> {
  fs.mkdirSync(SHOTS, { recursive: true });
  const shot = path.join(SHOTS, `${label}.png`);
  await page.screenshot({ path: shot, clip: { x: 0, y: 0, width: 420, height: VIEWPORT.height } });
  shots.push(shot);
}

function appVersion(): string {
  try {
    return execFileSync("defaults", ["read", `${APP}/Info.plist`, "CFBundleShortVersionString"]).toString().trim();
  } catch {
    return "unknown";
  }
}

async function run(): Promise<number> {
  const page = context.pages()[0] ?? (await context.newPage());
  const openedAt = Date.now();
  if (wire) await attachWire(page, wire);
  await page.addInitScript(localSocketsOnly, PORT);
  if (under) await page.addInitScript(installEvalProbe, PLUGIN_ID);
  if (NATIVE_METER) await page.addInitScript(installRewriteMeter);
  if (ONLY?.includes("MS")) await page.addInitScript(installMountProbe);
  await page.addInitScript(installLedgerPoller);
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(NATIVE_ROW, { timeout: 60_000 });
  await answerApprovals(page, localServerId());
  const mounted = await page.waitForSelector(`#${STYLE_ID}`, { state: "attached", timeout: 30_000 }).then(() => true, () => false);
  const copies = await approvedCopies(page);
  meta.copies = copies;
  meta.localServerId = localServerId();
  console.log(`plugin copies allowed in this page: ${copies.length} (${copies.map((c) => (c === meta.localServerId ? `${c}=this machine` : `${c}=remote`)).join(", ") || "none"})`);
  if (under && wire) {
    const evaluated = await evaluatedShas(page);
    const failed = await failedToEvaluate(page);
    meta.bundleUnderTest = { sha: under.sha.slice(0, 12), evaluated: [...new Set(evaluated)].map((s) => s.slice(0, 12)), times: evaluated.length, catalogRewrites: wire.rewrites, daemonServes: wire.daemonBundleSha?.slice(0, 12) ?? null, failedToEvaluate: failed?.error ?? null };
    console.log(`bundle read back ${JSON.stringify(meta.bundleUnderTest)}`);
    if (failed || !evaluated.length || evaluated.some((s) => s !== under!.sha)) {
      console.error("setup: the page did not run the tree given with --bundle; nothing is graded");
      return 3;
    }
  }

  if (!mounted) {
    console.error("setup: the sidebar stylesheet never appeared (plugin not allowed or feature off)");
    return 3;
  }
  const blocked: string[] = await page.evaluate(() => (window as any).__t196blocked);
  meta.directSocketsBlocked = blocked.length;
  meta.rowsFromOtherHosts = await page.$$eval(NATIVE_ROW, (els: Element[], host: string) => els.filter((el) => !el.getAttribute("data-testid")!.includes(`-${host}:`)).length, localServerId() ?? "");
  console.log(`direct sockets to other hosts blocked: ${blocked.length}; rows routed from other hosts (data only, never clicked): ${meta.rowsFromOtherHosts}`);
  if (copies.some((c) => c !== meta.localServerId)) {
    console.error("setup: a plugin copy from another host was allowed");
    return 3;
  }
  await sleep(4000); // first store subscription and throttled render

  // The gate: only a build whose version and protocol match its tree may be graded.
  const want = expectedBuild(BUNDLE_TREE);
  const build = await readLedger(page);
  const leader = build.instances.find((i) => i.role === "leader");
  meta.build = { recorder: build.recorder, copies: build.copies, leader, expected: want, instance: build.leaderId };
  console.log(`loaded build ${JSON.stringify(meta.build)}`);
  if (!build.recorder || leader?.protocol !== want.protocol || leader?.version !== want.version) {
    console.error("setup: the page is not running the build under test");
    return 3;
  }

  const appDist = `${APP}/Resources/app-dist`;
  const served = await page.evaluate(() => Array.from(document.scripts).map((s) => s.src.split("/").pop()).find((n) => /^index-[a-f0-9]+\.js$/.test(n ?? "")) ?? null);
  const installed = /index-[a-f0-9]+\.js/.exec(fs.readFileSync(`${appDist}/index.html`, "utf8"))?.[0] ?? null;
  meta.paseo = { version: appVersion(), pageBundle: served, installedBundle: installed, bundleWritten: fs.statSync(`${appDist}/index.html`).mtime.toISOString() };
  console.log(`Paseo ${JSON.stringify(meta.paseo)}`);
  // Does the installed bundle still give the plugin the containers its selectors name?
  meta.listAnatomy = await page.evaluate((list: string) => {
    const rows = Array.from(document.querySelectorAll('[data-testid^="sidebar-workspace-row-"]'));
    return { rows: rows.length, outsideEveryList: rows.filter((r) => !r.closest(list)).length, pinnedSection: Boolean(document.querySelector('[data-testid="sidebar-pinned-section"]')), pinnedList: Boolean(document.querySelector('[data-testid="sidebar-pinned-list"]')) };
  }, LIST);
  console.log(`list anatomy ${JSON.stringify(meta.listAnatomy)}`);

  const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }));
  meta.viewport = view;
  console.log(`viewport requested ${VIEWPORT.width}x${VIEWPORT.height}, read back ${view.width}x${view.height} @${view.dpr}x`);
  if (view.width !== VIEWPORT.width || view.height !== VIEWPORT.height) return 2;

  await page.evaluate(installRecorder, { styleId: STYLE_ID, prefsKey: PREFS_KEY });
  await focusParent(page);

  const all = [...STIMULI, ...(NATIVE_METER ? [nativeVisibility(IDLE_MS), NATIVE_ON_SWITCH] : []), ...(ONLY ? [mountSplit(IDLE_MS), BACKOFF, INJECTED_REWRITE] : []), ...(FOREIGN ? [FOREIGN_STIMULUS, FOREIGN_FOOTER] : []), ...(PANEL ? [PANEL_STIMULUS, QUICK_SETTINGS_STIMULUS, ...(FOREIGN ? [PANEL_DURING_FOREIGN] : [])] : [])];
  for (const stimulus of all) {
    if (ONLY && !ONLY.includes(stimulus.id.toUpperCase())) continue;
    await page.mouse.move(700, 450);
    await sleep(QUIET_MS);
    const prepared = (await stimulus.prepare?.(page)) ?? {};
    const before = await readLedger(page);
    await page.evaluate(() => (window as any).__t196.start());
    let extra: Record<string, unknown> = { ...prepared, ...((await stimulus.run(page)) ?? {}) };
    await sleep(QUIET_MS); // the stimulus has ended; anything still suspended now is stuck
    const stuck = (extra as any).stuck ?? (await suspendedNow(page));
    const raw = await page.evaluate(() => (window as any).__t196.stop());
    const after = await readLedger(page);
    const { result, decor, rows, events } = analyze(stimulus.id, stimulus.name, raw, stuck);
    if (stimulus.finish) extra = { ...prepared, ...stimulus.finish(raw, events, extra) };
    const footer = extra as any;
    if (footer.mismatchFrames || footer.checkpointMismatches || footer.labelReturns || footer.goneFrames) result.failed.push("footer-revert");
    const recorderAdded = countDelta(before.counts, after.counts);
    const recorderEvents = countDelta(before.events, after.events);
    if (stimulus.grade) result.failed = stimulus.grade(extra, recorderAdded, recorderEvents);
    // With no second writer on the page, standing down is wrong.
    if (!FOREIGN && (after.conflict === "stood-down" || Object.keys(recorderEvents).some((k) => k.includes("|stand-down|")))) result.failed.push("false-stand-down");
    Object.assign(result, { extra, recorderAdded, recorderEvents, conflictAfter: after.conflict });
    if (footer.skipped) result.inconclusive = String(footer.skipped);
    else if (["S3", "S4", "S8"].includes(stimulus.id) && !result.suspendedFrames) result.inconclusive = "the press never suspended a list";
    decor.forEach((k) => allDecor.add(k));
    rows.forEach((k) => allRows.add(k));
    results.push(result);
    await shoot(page, `after-${stimulus.id}`);
    printResult(result, extra);
    // S8 leaves a suspend behind on purpose when the bug is present: end it before the next one.
    if (stuck) {
      await page.mouse.move(700, 450);
      await page.mouse.down();
      await page.mouse.up();
      await sleep(600);
    }
  }

  const end = await readLedger(page);
  const poller = await page.evaluate(() => {
    const l = (window as any).__t196ledger;
    return { reads: l.reads, maxCopies: Math.max(0, ...l.changes.map((c: any) => c.copies)), roles: [...new Set(l.changes.flatMap((c: any) => c.instances.map((i: any) => i.role)))] };
  });
  meta.recorderTotals = { ...poller, totalFlaps: end.total, counts: end.counts, events: end.events, conflict: end.conflict, evidence: end.evidence, emittedEvidence: end.emittedEvidence };
  console.log(`recorder over the whole page ${JSON.stringify(meta.recorderTotals)}`);
  if (LEDGER) {
    meta.ledger = await checkLedgerReport(page, openedAt);
    console.log(`ledger ${JSON.stringify(meta.ledger)}`);
  }
  if (PANEL && (!ONLY || ONLY.includes("P1"))) {
    meta.switchPersists = await checkSwitchPersists(page);
    console.log(`switch across a reload ${JSON.stringify(meta.switchPersists)}`);
  }

  const kinds: Record<string, number> = {};
  for (const k of allDecor) kinds[k.split("|")[0]!] = (kinds[k.split("|")[0]!] ?? 0) + 1;
  meta.decorationKinds = kinds;
  meta.pluginNodeNames = [...new Set(results.flatMap((r) => Object.keys(r.decorDips)))];
  const code = summarize(results, allDecor.size - (allDecor.has("style") ? 1 : 0), allRows.size, kinds);
  const reloads = pluginLoadsBetween(openedAt, Date.now());
  meta.pluginLoadsDuringRun = reloads;
  console.log(`plugin loads logged during the run: ${reloads.length}`);
  if (under && (await evaluatedShas(page)).some((s) => s !== under!.sha)) return 3;
  return reloads.length || wire?.realCatalogChanges ? 2 : code;
}

try {
  exitCode = await run();
} finally {
  await context.close();
  harness?.kill();
  fs.rmSync(profile, { recursive: true, force: true });
}
if (JSON_OUT) {
  fs.writeFileSync(JSON_OUT, JSON.stringify({ ...meta, exitCode, results }, null, 2));
  console.log(`json  ${JSON_OUT}`);
}
console.log(`shots ${SHOTS} (${shots.length})`);
process.exit(exitCode);
