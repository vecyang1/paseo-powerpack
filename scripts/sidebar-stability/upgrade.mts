/**
 * Family U: two builds of the plugin evaluated one after the other in ONE document, the way a
 * plugin reload does it in an open window (the window globals the older build made stay).
 *
 *   ... scripts/sidebar-stability-e2e.mts --upgrade-from <tree> --upgrade-to <tree> \
 *     [--only U0,U1,U2,U3] [--port 6798] [--artifacts <dir>] [--json <file>] \
 *     [--tree-exclude <name>]... [--same-bundle-ok]
 *
 * The receipt names each tree (`from/to.treeSha256` with `treeExcludes`, from
 * `antigravity-ops plugin-land digest`) and each build (`from/to.buildId`); see receipt.mts. Two trees
 * with the same client bundle are refused (exit 2, no receipt) unless --same-bundle-ok, for a change
 * outside the client bundle; the receipt then carries `bundleIdentical: true`.
 *
 * How: the page is the real web app against this machine's daemon. Its WebSocket is intercepted
 * only to (a) put our compiled bundle into the plugin catalog answer and (b) send the
 * `plugin_catalog_changed` status the daemon sends after a reload. The app's own registry then
 * publishes without the old plugin, disposes it and evaluates the new bundle. The daemon is never
 * asked to reload, so the SERVER half stays the loaded build in every case.
 *
 * Exit 0 = every case passed, 1 = a case failed, 2 = inconclusive (same bundle twice, the U0
 * control failed, a real reload happened, the interception did not work), 3 = setup missing.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { NATIVE_ROW, ONLY, PLUGIN_ID, PORT, STYLE_ID, VIEWPORT, argValue, localServerId, type Page } from "./config.mts";
import { buildClientBundles, sha256, type ClientBuild } from "./bundle-build.mts";
import { followupCases } from "./upgrade-followups.mts";
import { identityOf, repeatedArg, treePrint } from "./receipt.mts";
import { attachWire, createWire, installEvalProbe, probeOf, type Wire } from "./wire.mts";
import { foreignWriter, oldFooterSource } from "./foreign-copy.mts";
import { installLedgerPoller, pluginLoadsBetween, readLedger } from "./identity.mts";
import { answerApprovals, localSocketsOnly } from "./session.mts";
import { ensureHarness, resolveHarnessSetup, sleep } from "../paseo-harness.mts";

const REGISTRY = "paseo.powerpack.window-instances.v2";

export interface Case {
  id: string;
  title: string;
  x: ClientBuild;
  /** null: no second build; the case only acts on the first one in \`afterY\`. */
  y: ClientBuild | null;
  oldCopy: boolean;
  /** Runs in the page before the app and the plugin. */
  seed?: { fn: (arg: any) => void; arg: unknown };
  /** Answer plugin settings writes in the page, so operating Settings never writes to the daemon. */
  settingsStayInPage?: boolean;
  /** Extra steps after the second build; its return value is the case's reading. Such cases are not graded. */
  afterY?: (page: Page, wire: Wire) => Promise<Record<string, unknown>>;
}

/** The window registry and what the plugin has drawn. Absent fields read as null. */
function readWindow(cfg: { key: string; styleId: string }): any {
  const registry = (window as any)[Symbol.for(cfg.key)];
  const map = registry?.instances instanceof Map ? (registry.instances as Map<string, any>) : null;
  return {
    keys: registry ? Object.keys(registry) : null,
    instances: map ? Array.from(map, ([id, e]) => ({ id, version: e.version ?? null, protocol: e.protocol ?? null, role: e.currentRole ?? null, buildId: e.buildId ?? null, failedInstallers: Array.isArray(e.failedInstallers) ? [...e.failedInstallers] : null })) : null,
    leaderId: registry?.currentLeaderId ?? null,
    drawn: { style: Boolean(document.getElementById(cfg.styleId)), childBlocks: document.querySelectorAll('[data-testid="paseo-finder-sidebar-child-rows"]').length },
    globals: Object.keys(window).filter((k) => k.startsWith("__paseoFinder")).length,
  };
}

const window_ = (page: Page) => page.evaluate(readWindow, { key: REGISTRY, styleId: STYLE_ID });

async function until(ms: number, done: () => Promise<boolean> | boolean): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return true;
    await sleep(500);
  }
  return false;
}

/** Point the catalog at `build`, tell the app the catalog changed, and watch what it does. */
async function reloadInPage(page: Page, wire: Wire, build: ClientBuild): Promise<Record<string, any>> {
  const before = await window_(page);
  const probeBefore = await probeOf(page);
  const reportsBefore = wire.reports.length;
  wire.target = build;
  wire.inject!();
  await answerApprovals(page, localServerId());
  return observe(page, wire, build, new Set((before.instances ?? []).map((i: any) => i.id)), probeBefore.sources.length, probeBefore.warns.length, reportsBefore);
}

/** Waits for the evaluated build to fail or to register and report, then reads the facts. */
async function observe(page: Page, wire: Wire, build: ClientBuild, known: Set<string>, sourcesBefore: number, warnsBefore: number, reportsBefore: number): Promise<Record<string, any>> {
  const failedWarn = async () => (await probeOf(page)).warns.slice(warnsBefore).find((w) => w.head.includes("Failed to evaluate") && w.head.includes(PLUGIN_ID));
  const fresh = async () => ((await window_(page)).instances ?? []).filter((i: any) => !known.has(i.id));
  await until(30_000, async () => Boolean(await failedWarn()) || (await fresh()).some((i: any) => i.role));
  const failed = await failedWarn();
  // The ledger reporter runs every 10 s and only the leader sends.
  const ids = () => fresh().then((list: any[]) => new Set(list.map((i) => i.id)));
  if (!failed) await until(30_000, async () => { const now = await ids(); return wire.reports.slice(reportsBefore).some((r) => now.has(r.instanceId) && r.reply !== "none"); });
  const state = await window_(page);
  const probe = await probeOf(page);
  const added = (state.instances ?? []).filter((i: any) => !known.has(i.id));
  const evaluated = probe.sources.slice(sourcesBefore).map((s) => sha256(s));
  const report = wire.reports.slice(reportsBefore).find((r) => added.some((i: any) => i.id === r.instanceId)) ?? null;
  return {
    evaluatedSha: evaluated.at(-1) ?? null,
    evaluatedMatches: evaluated.at(-1) === build.sha,
    failedToEvaluate: failed?.error ?? null,
    failedFrame: failed?.frame ?? null,
    installerErrors: probe.warns.slice(warnsBefore).filter((w) => w.head.startsWith("[paseo-powerpack]")).map((w) => `${w.head} ${w.error ?? ""}`),
    instance: added[0] ?? null,
    oldStillRegistered: (state.instances ?? []).filter((i: any) => known.has(i.id)).length,
    registryKeys: state.keys,
    ledger: report ? { sent: true, reply: report.reply, error: report.error, instanceId: report.instanceId, failedInstallers: report.failedInstallers } : { sent: false },
    drawn: state.drawn,
    globals: state.globals,
    // identity.mts reads the same registry; here it meets the real shape of this build.
    identity: await readLedger(page).then((r) => ({ copies: r.copies, evidence: r.evidence, emittedEvidence: r.emittedEvidence })),
  };
}

/** `sameServer`: the daemon serves the build under test. If not, its ledger schema is another build's. */
function verdict(y: Record<string, any>, sameServer: boolean): string[] {
  const problems: string[] = [];
  if (y.failedToEvaluate) problems.push("failed-to-evaluate");
  if (!y.instance) problems.push("no-instance");
  else if (y.instance.role !== "leader") problems.push(`role-${y.instance.role}`);
  if ((y.instance?.failedInstallers?.length ?? 0) > 0 || y.installerErrors.length) problems.push("failed-installers");
  if (!y.ledger.sent) problems.push("ledger-not-sent");
  else if (y.ledger.reply !== "ok" && sameServer) problems.push(`ledger-reply-${y.ledger.reply}`);
  return problems;
}

async function runCase(browser: any, spec: Case): Promise<Record<string, any>> {
  const context = await browser.newContext({ viewport: VIEWPORT });
  const wire = createWire(spec.oldCopy ? null : spec.x);
  wire.settingsStayInPage = spec.settingsStayInPage ?? false;
  const pageErrors: string[] = [];
  try {
    const page = await context.newPage();
    await attachWire(page, wire);
    await page.addInitScript(localSocketsOnly, PORT);
    await page.addInitScript(installEvalProbe, PLUGIN_ID);
    await page.addInitScript(installLedgerPoller);
    if (spec.seed) await page.addInitScript(spec.seed.fn, spec.seed.arg);
    page.on("pageerror", (error: Error) => pageErrors.push(error.message.split("\n")[0]!.slice(0, 200)));
    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(NATIVE_ROW, { timeout: 60_000 });
    await answerApprovals(page, localServerId());
    if (!(await until(30_000, () => wire.inject !== null && (wire.rewrites > 0)))) return { id: spec.id, title: spec.title, inconclusive: "the catalog subscription was never seen" };

    let oldCopyStarted: Record<string, unknown> | null = null;
    let x: Record<string, any>;
    if (spec.oldCopy) {
      // The older copy is on the page before either build, as when another host's copy loads first.
      await page.evaluate(foreignWriter, { styleId: STYLE_ID, periodMs: 300 });
      const footer = oldFooterSource();
      if (footer) {
        await page.evaluate(footer.code);
        await page.evaluate(() => window.setInterval(() => { try { (window as any).__t196oldFooter(); } catch { /* counted by nobody: the old module only decorates */ } }, 300));
      }
      oldCopyStarted = { sidebarWriter: true, footerModule: footer?.rev ?? null };
      x = await reloadInPage(page, wire, spec.x);
    } else {
      x = await observe(page, wire, spec.x, new Set(), 0, 0, 0);
    }
    if (x.failedToEvaluate || x.instance?.role !== "leader") return { id: spec.id, title: spec.title, x, inconclusive: `precondition: the first build did not start (${x.failedToEvaluate ?? x.instance?.role ?? "no instance"})` };
    await sleep(5000); // let the first build settle before it is replaced

    const y = spec.y ? await reloadInPage(page, wire, spec.y) : null;
    const problems = y && !spec.afterY ? verdict(y, spec.y!.sha === wire.daemonBundleSha) : [];
    // Not graded: after a failed build, does putting the first one back bring the plugin back?
    const back = y?.failedToEvaluate ? await reloadInPage(page, wire, spec.x) : null;
    const reading = spec.afterY ? await spec.afterY(page, wire) : null;
    const notDelivered = y ? !y.evaluatedMatches : !x.evaluatedMatches;
    return {
      id: spec.id,
      title: spec.title,
      x,
      y,
      back,
      reading,
      problems,
      oldCopy: oldCopyStarted,
      heldWrites: wire.heldWrites,
      daemonBundleSha: wire.daemonBundleSha,
      pageErrors: pageErrors.slice(0, 5),
      inconclusive: wire.realCatalogChanges ? "the daemon reloaded a plugin during the case" : notDelivered ? "the page did not evaluate the bundle that was delivered" : y && spec.afterY && y.failedToEvaluate ? `the second build failed: ${y.failedToEvaluate}` : null,
    };
  } finally {
    await context.close();
  }
}

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 12) : "未知");
const shown = (value: unknown) => (value === null || value === undefined ? "未知" : Array.isArray(value) ? `[${value.join(", ")}]` : String(value));

function printCase(r: Record<string, any>): void {
  console.log(`\n${r.id}  ${r.title ?? ""}`);
  if (r.x) console.log(`  X: evaluated ${short(r.x.evaluatedSha)}  version ${shown(r.x.instance?.version)} protocol ${shown(r.x.instance?.protocol)} buildId ${shown(r.x.instance?.buildId)}  role ${shown(r.x.instance?.role)}  registry keys ${shown(r.x.registryKeys)}`);
  if (r.oldCopy) console.log(`  old copy on the page first: ${JSON.stringify(r.oldCopy)}`);
  const y = r.y;
  if (y) {
    console.log(`  Y 求值成功: ${y.failedToEvaluate || !y.instance ? "否" : "是"}  (evaluated ${short(y.evaluatedSha)}, version ${shown(y.instance?.version)} protocol ${shown(y.instance?.protocol)} buildId ${shown(y.instance?.buildId)})`);
    console.log(`  错误第一行: ${y.failedToEvaluate ?? "无"}`);
    console.log(`  控制台 Failed to evaluate (本插件): ${y.failedToEvaluate ? "有" : "无"}`);
    console.log(`  Y 实例角色: ${y.instance ? shown(y.instance.role) : "未注册"}   上一版实例仍注册: ${y.oldStillRegistered}`);
    console.log(`  failedInstallers: ${y.instance ? shown(y.instance.failedInstallers) : "未注册"}${y.installerErrors.length ? `  console: ${y.installerErrors.join(" | ")}` : ""}`);
    console.log(`  注册表键名: ${shown(y.registryKeys)}`);
    console.log(`  账本上报: ${y.ledger.sent ? `已发出 instanceId=${y.ledger.instanceId} 回执=${y.ledger.reply}${y.ledger.error ? ` (${y.ledger.error})` : ""}` : "未发出"}`);
    console.log(`  页面现状: stylesheet ${y.drawn.style ? "在" : "不在"}, child blocks ${y.drawn.childBlocks}, __paseoFinder* globals ${y.globals}`);
    console.log(`  identity.mts 读数: copies ${shown(y.identity.copies)}, legacyEvidence ${shown(y.identity.evidence?.length)}, emittedLegacyEvidence ${shown(y.identity.emittedEvidence?.length)}`);
  }
  if (r.back) console.log(`  随后装回 X（不计分）: ${r.back.failedToEvaluate ? `仍失败 ${r.back.failedToEvaluate}` : `求值成功, 角色 ${shown(r.back.instance?.role)}, stylesheet ${r.back.drawn.style ? "在" : "不在"}, child blocks ${r.back.drawn.childBlocks}`}`);
  if (r.reading) console.log(`  读数: ${JSON.stringify(r.reading, null, 1).split("\n").join("\n  ")}${r.heldWrites ? `\n  拦下的设置写请求: ${r.heldWrites}` : ""}`);
  if (r.inconclusive) console.log(`  结果: 无法判定 — ${r.inconclusive}`);
  else if (r.reading) console.log("  结果: 仅读数，不评分");
  else console.log(`  结果: ${r.problems.length ? `失败 [${r.problems.join(", ")}]` : "通过"}`);
}

export async function runUpgrade(): Promise<number> {
  const fromTree = argValue("--upgrade-from");
  const toTree = argValue("--upgrade-to");
  if (!fromTree || !toTree || !fs.existsSync(fromTree) || !fs.existsSync(toTree)) {
    console.error("usage: --upgrade-from <plugin tree> --upgrade-to <plugin tree>");
    return 3;
  }
  const treeExcludes = repeatedArg(process.argv, "--tree-exclude");
  if (!treeExcludes) {
    console.error("usage: --tree-exclude <name> (repeatable)");
    return 3;
  }
  const setup = resolveHarnessSetup();
  if (!setup) return 3;
  const artifacts = argValue("--artifacts") ?? path.join(os.homedir(), ".cache/paseo-powerpack-stage/t-196/qa-upgrade");
  fs.mkdirSync(artifacts, { recursive: true });
  // Printed before the trees are built, and again after the run: they must not have moved.
  const printed = { from: treePrint(fs.realpathSync(fromTree), treeExcludes), to: treePrint(fs.realpathSync(toTree), treeExcludes) };
  const [from, to] = (await buildClientBundles([fromTree, toTree], artifacts)) as [ClientBuild, ClientBuild];
  for (const [flag, build] of [["from", from], ["to", to]] as const) {
    console.log(`upgrade-${flag}: package ${build.packageVersion}  bundle sha256 ${short(build.sha)}  ${build.bundle.length} chars${build.borrowedModules ? "  (node_modules borrowed from the live plugin)" : ""}`);
  }
  const bundleIdentical = from.sha === to.sha;
  if (bundleIdentical && !process.argv.includes("--same-bundle-ok")) {
    console.log("无法判定: both trees compile to the same client bundle (no receipt written; --same-bundle-ok runs it anyway)");
    return 2;
  }
  if (bundleIdentical) console.log("same client bundle on both sides: this run reloads the same client code (--same-bundle-ok)");

  const all: Case[] = [
    { id: "U0", title: "control: from → from", x: from, y: from, oldCopy: false },
    { id: "U1", title: "upgrade: from → to", x: from, y: to, oldCopy: false },
    { id: "U2", title: "rollback: to (first, in a fresh page) → from", x: to, y: from, oldCopy: false },
    { id: "U3", title: "old copy present, then from → to", x: from, y: to, oldCopy: true },
  ];
  // U4 and up are readings, run only when named.
  const cases = [...all, ...followupCases(from, to)].filter((c) => (ONLY ? ONLY.includes(c.id.toUpperCase()) : all.includes(c)));
  const startedAt = Date.now();
  const harness = await ensureHarness(PORT);
  const { chromium } = createRequire(import.meta.url)(setup.playwrightCore);
  const browser = await chromium.launch({ executablePath: setup.chrome, headless: true });
  const results: Array<Record<string, any>> = [];
  try {
    for (const spec of cases) {
      const result = await runCase(browser, spec).catch((error: Error) => ({ id: spec.id, title: spec.title, inconclusive: `harness error: ${error.message.split("\n")[0]}` }));
      results.push(result);
      printCase(result);
    }
  } finally {
    await browser.close();
    harness?.kill();
  }

  const loads = pluginLoadsBetween(startedAt, Date.now());
  const daemonSha = results.find((r) => r.daemonBundleSha)?.daemonBundleSha ?? null;
  const same = [from, to].find((b) => b.sha === daemonSha);
  console.log(`\ndaemon's own catalog bundle ${short(daemonSha)}: ${same ? `identical to the local build of ${same === from ? "--upgrade-from" : "--upgrade-to"}` : "matches neither local build"}`);
  console.log(`plugin loads logged during the run: ${loads.length}`);
  const instances = [...new Set(results.flatMap((r) => [r.x?.instance?.id, r.y?.instance?.id, r.back?.instance?.id]).filter(Boolean))];
  console.log(`window instance ids created (also in the real flap ledger): ${instances.join(" ")}`);
  const failed = results.filter((r) => !r.inconclusive && r.problems?.length).map((r) => r.id);
  const unknown = results.filter((r) => r.inconclusive).map((r) => r.id);
  console.log(`cases run: ${results.length}; passed ${results.length - failed.length - unknown.length}; failed ${failed.length ? failed.join(",") : 0}; inconclusive ${unknown.length ? unknown.join(",") : 0}`);
  const control = results.find((r) => r.id === "U0");
  const code = !results.length || loads.length || (control && (control.inconclusive || control.problems?.length)) ? 2 : failed.length ? 1 : unknown.length ? 2 : 0;
  const out = argValue("--json") ?? path.join(artifacts, "upgrade-last.json");
  const identity = identityOf({ dirs: { from: from.dir, to: to.dir }, shas: { from: from.sha, to: to.sha }, before: printed, excludes: treeExcludes, results });
  if (bundleIdentical) identity.warnings.push("from and to compile to the same client bundle: nothing about a client change was checked");
  for (const warning of identity.warnings) console.error(`warning: ${warning}`);
  fs.writeFileSync(out, JSON.stringify({ startedAt: new Date(startedAt).toISOString(), from: { ...from, bundle: undefined, ...identity.from }, to: { ...to, bundle: undefined, ...identity.to }, treeExcludes, bundleIdentical: bundleIdentical || undefined, warnings: identity.warnings, daemonBundleSha: daemonSha, pluginLoadsDuringRun: loads, exitCode: code, results }, null, 2));
  console.log(`json  ${out}\nexit  ${code}`);
  return code;
}
