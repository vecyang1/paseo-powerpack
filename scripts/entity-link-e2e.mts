/**
 * Live end-to-end verification for Paseo Notion IDs, CJK-adjacent filenames & Entity Links:
 *   1. Loads the real Paseo web app via `paseo_web_harness.mjs` against the live daemon (`:6767`)
 *   2. Renders the exact sample message inside `[data-testid="assistant-message"]` (read-only DOM mount, zero session mutation)
 *   3. Verifies live RPC resolution of all 4 Notion IDs (孙润田, Sally 交大, 蒋承欢, 毛生) + CSS Custom Highlight ranges
 *   4. Verifies CJK-adjacent filenames (`people_network.md（含`, `毛生.md，与`) become highlighted & clickable
 *   5. Verifies real mouse hover tooltip (`孙润田`), inline `<code>` Notion pill, right-click Notion context menu, and real click on `毛生.md` opening in Paseo's side pane
 *   6. Verifies Settings `能读 / 能试 / 能调` (`entity-link-settings-section`), live probe, mobile 390px layout, and 0 uncaught page errors
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";
import {
  CADENCE_PILL_V2_TESTID_PREFIX,
  GITHUB_REPO_PILL_V2_ATTR,
  GITHUB_REPO_PILL_V2_TESTID_PREFIX,
  NOTION_PILL_V2_TESTID_PREFIX,
} from "../shared/legacy-coexistence-dom";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6849) || 6849;
const TARGET_WS_ARG = argValue("--workspace");
const SHOTS =
  argValue("--shots") ??
  process.env.PASEO_E2E_SCREENSHOT_DIR ??
  path.join(os.tmpdir(), "paseo-powerpack-e2e", "entity-link-e2e");
const PREFERRED_VAULT_NAME = process.env.PASEO_E2E_VAULT_NAME ?? "knowledge-vault";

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
  if (fs.existsSync(serverIdFile)) return fs.readFileSync(serverIdFile, "utf8").trim();
  return null;
}

async function findAnyWorkspaceRoute(page: any): Promise<{ workspaceId: string; agentId?: string } | null> {
  if (TARGET_WS_ARG) {
    return { workspaceId: TARGET_WS_ARG };
  }
  const fromSidebar = await page.evaluate(() => {
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="sidebar-workspace-row-"]'),
    );
    for (const row of rows) {
      const tid = row.getAttribute("data-testid") ?? "";
      const wsId = tid.replace(/^sidebar-workspace-row-(?:[^:]+:)?/, "").trim();
      if (wsId.startsWith("wks_")) {
        return { workspaceId: wsId };
      }
    }
    return null;
  });
  const fromStore = await page.evaluate((vaultName: string) => {
    const store = (globalThis as any).__paseoHostRuntimeStore;
    if (!store?.controllers) return null;
    for (const ctrl of store.controllers.values() as Iterable<any>) {
      const snap = ctrl?.getSnapshot?.() ?? ctrl?.state ?? null;
      const agents = Array.from((snap?.agents?.values?.() ?? []) as Iterable<any>);
      const workspaces = Array.from((snap?.workspaces?.values?.() ?? []) as Iterable<any>);
      const wsWithAgent =
        workspaces.find(
          (w: any) =>
            !w?.archivedAt &&
            String(w?.directory ?? "").includes(vaultName) &&
            agents.some((a: any) => a?.workspaceId === w.id && !a?.archivedAt),
        ) ??
        workspaces.find(
          (w: any) => !w?.archivedAt && agents.some((a: any) => a?.workspaceId === w.id && !a?.archivedAt),
        ) ??
        workspaces[0];
      if (!wsWithAgent?.id) continue;
      const ag = agents.find((a: any) => a?.workspaceId === wsWithAgent.id);
      return { workspaceId: String(wsWithAgent.id), agentId: ag?.id ? String(ag.id) : undefined };
    }
    return null;
  }, PREFERRED_VAULT_NAME);
  if (fromStore) return fromStore;
  if (fromSidebar) return fromSidebar;

  const agentsRoot = path.join(os.homedir(), ".paseo", "agents");
  if (fs.existsSync(agentsRoot)) {
    const dirs = fs
      .readdirSync(agentsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(agentsRoot, d.name));
    for (const agDir of dirs.slice(0, 10)) {
      const files = fs.readdirSync(agDir).filter((n) => n.endsWith(".json")).slice(0, 5);
      for (const f of files) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(agDir, f), "utf8"));
          if (typeof parsed?.workspaceId === "string" && parsed.workspaceId.startsWith("wks_")) {
            return { workspaceId: parsed.workspaceId, agentId: parsed.id ?? f.replace(/\.json$/, "") };
          }
        } catch {
          // ignore
        }
      }
    }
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
      viewport: { width: 1440, height: 900 },
      locale: "zh-CN",
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 60_000 });
    await sleep(1200);

    const serverId = await resolveServerId(page);
    check("serverId resolved", serverId, serverId ?? "missing");
    if (!serverId) return;

    const target = await findAnyWorkspaceRoute(page);
    check("workspace found in runtime store", Boolean(target?.workspaceId), JSON.stringify(target));
    if (!target?.workspaceId) return;

    const routeUrl = `http://localhost:${PORT}/h/${serverId}/workspace/${encodeURIComponent(target.workspaceId)}`;
    await page.goto(routeUrl, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('.enrm-text, [data-testid="assistant-message"], [data-testid="agent-composer"]', {
      timeout: 30_000,
    });
    await sleep(1500);

    const bridgeReady = await page.evaluate(() => Boolean((globalThis as any).__paseoFinderEntityLinks));
    check("entity link enhancer bridge installed in live Paseo", bridgeReady);

    // Mount a temporary realistic message node inside a visible assistant-message (without modifying session history)
    const mounted = await page.evaluate(() => {
      const host =
        document.querySelector<HTMLElement>('[data-testid="assistant-message"]') ??
        document.querySelector<HTMLElement>('[data-testid="agent-timeline"]') ??
        document.body;
      const box = document.createElement("div");
      box.setAttribute("data-testid", "assistant-message");
      box.id = "paseo-e2e-entity-probe-msg";
      Object.assign(box.style, {
        padding: "14px 18px",
        margin: "12px",
        borderRadius: "10px",
        border: "1px solid var(--paseo-finder-border, #e4e4e7)",
        background: "var(--paseo-finder-surface-0, #ffffff)",
        color: "var(--paseo-finder-fg, #1a1a1e)",
        fontSize: "14px",
        lineHeight: "1.6",
        position: "fixed",
        left: "320px",
        top: "90px",
        width: "680px",
        zIndex: "9000",
      });
      box.innerHTML = [
        "<p><strong>1. 人物档案、Beeper 对账与 Notion 关联</strong></p>",
        "<p>• 孙润田：b8df7f9a-f8db-4c44-b939-8139ef5e851d。Beeper 核实 2026-11-14 22:00 至 23:01 有微信视频通话，并更新 people_network.md（含未核实的 Beeper 号码候选标记）。</p>",
        "<p>• Sally 交大：397e1b43-2393-80a6-85a6-cd23a3d99abe。已补齐校友与摩洛哥背景。</p>",
        "<p>• 蒋承欢：新建 Notion 人物卡 418e1b43-2393-81a1-82f6-f285955e0ed6，合并交大日语 16 建。</p>",
        "<p>• 毛生：新建 Notion 人物卡 418e1b43-2393-81a5-8498-e8d0727937ec 并回写地址至 毛生.md，与东京女孩 Mao 区分。</p>",
        "<p>• 底层需求：① 高净值香港投资移民的前置合规跳板；② 内地投资者与数字游民的海外券商、银行、加密实名准入受阻（已落库 PAIN-007）；③ 面对 2–4 倍中介黑箱报价，急需官方底价核验、自助评估与防假卡指南（已落库 PAIN-008）。忽略 UTF-8 / SHA-256 / FAKE-99999。</p>",
        "<p>• 内联代码胶囊测试：<code>b8df7f9a-f8db-4c44-b939-8139ef5e851d</code> 与 <code>PAIN-007</code></p>",
        "<p>• 调度卡测试：<code>CAD-20261015-2nd-brain-daily-sync</code> 与纯文本 CAD-20260424-letterlynotion-pipeline</p>",
        "<p>• GitHub 核验测试：有效仓库 <code>getpaseo/paseo</code>、<code>vecyang1/vec-2nd-brain</code> 与纯文本 microsoft/TokenEconomizer；误报拦截 <code>01-characters/yaxiaochai</code>、<code>a6api/nano-banana-pro</code>、<code>a6api/nano-banana-2.1</code>、<code>openai/gpt-5</code>、<code>origin/main</code> 及纯文本 RED/GREEN 与 L5/S1。</p>",
      ].join("");
      document.body.appendChild(box);
      (globalThis as any).__paseoFinderEntityLinks?.scanNow?.();
      return Boolean(host);
    });
    check("mounted realistic test message in viewport", mounted);

    // Wait for live Notion API & file resolution + CSS highlights + inline code pills (UUID + PAIN-007/PAIN-008)
    const resolvedAll = await page
      .waitForFunction(
        (ids: { notionPrefix: string; cadencePrefix: string; githubPrefix: string; githubAttr: string }) => {
          const hlNotion = (CSS as any).highlights?.get("paseo-finder-notion-ref");
          const hlEntity = (CSS as any).highlights?.get("paseo-finder-entity-ref");
          const notionTexts = hlNotion ? Array.from(hlNotion as Iterable<Range>).map((r) => r.toString()) : [];
          const entityTexts = hlEntity ? Array.from(hlEntity as Iterable<Range>).map((r) => r.toString()) : [];
          const pill = document.querySelector(`[data-testid="${ids.notionPrefix}b8df7f9a"]`);
          const meta = pill ? getComputedStyle(pill, "::after").content : "";
          const painPill = document.querySelector(`[data-testid="${ids.notionPrefix}PAIN-007"]`);
          const painMeta = painPill ? getComputedStyle(painPill, "::after").content : "";
          const cadPill = document.querySelector(`[data-testid="${ids.cadencePrefix}CAD-20261015-2nd-brain-daily-sync"]`);
          const validGhPill = document.querySelector(`[data-testid="${ids.githubPrefix}getpaseo/paseo"]`);
          const privateGhPill = document.querySelector(`[data-testid="${ids.githubPrefix}vecyang1/vec-2nd-brain"]`);
          const falseGhPills = [
            "01-characters/yaxiaochai",
            "a6api/nano-banana-pro",
            "a6api/nano-banana-2.1",
            "openai/gpt-5",
            "origin/main",
          ].filter((slug) =>
            Boolean(document.querySelector(`[${ids.githubAttr}="${slug}"]`)),
          );
          return (
            notionTexts.includes("b8df7f9a-f8db-4c44-b939-8139ef5e851d") &&
            notionTexts.includes("397e1b43-2393-80a6-85a6-cd23a3d99abe") &&
            notionTexts.includes("418e1b43-2393-81a1-82f6-f285955e0ed6") &&
            notionTexts.includes("418e1b43-2393-81a5-8498-e8d0727937ec") &&
            notionTexts.includes("PAIN-007") &&
            notionTexts.includes("PAIN-008") &&
            !notionTexts.includes("UTF-8") &&
            !notionTexts.includes("SHA-256") &&
            !notionTexts.includes("FAKE-99999") &&
            entityTexts.includes("people_network.md") &&
            entityTexts.includes("毛生.md") &&
            entityTexts.includes("CAD-20260424-letterlynotion-pipeline") &&
            entityTexts.includes("microsoft/TokenEconomizer") &&
            !entityTexts.includes("RED/GREEN") &&
            !entityTexts.includes("L5/S1") &&
            Boolean(pill) &&
            Boolean(painPill) &&
            Boolean(cadPill) &&
            Boolean(validGhPill) &&
            Boolean(privateGhPill) &&
            falseGhPills.length === 0 &&
            meta.includes("孙润田") &&
            painMeta.includes("跨境金融开户")
          );
        },
        {
          notionPrefix: NOTION_PILL_V2_TESTID_PREFIX,
          cadencePrefix: CADENCE_PILL_V2_TESTID_PREFIX,
          githubPrefix: GITHUB_REPO_PILL_V2_TESTID_PREFIX,
          githubAttr: GITHUB_REPO_PILL_V2_ATTR,
        },
        { timeout: 30_000 },
      )
      .then(() => true, () => false);
    check(
      "all 4 Notion IDs, PAIN-007 & PAIN-008 short-codes (zero false positives), CJK files, CAD-* pills, and inline Notion pills resolved live",
      resolvedAll,
    );

    // Hover over plain-text `PAIN-007` to verify tooltip shows Context[Database] + resolved title
    const painRect = await page.evaluate(() => {
      const hl = (CSS as any).highlights?.get("paseo-finder-notion-ref");
      const r = hl ? Array.from(hl as Iterable<Range>).find((x) => x.toString() === "PAIN-007") : null;
      if (!r) return null;
      const rect = r.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    if (painRect) {
      await page.mouse.move(painRect.x, painRect.y);
      await sleep(300);
      const painTip = await page
        .locator('[data-testid="paseo-finder-entity-ref-tooltip"]')
        .textContent()
        .catch(() => "");
      check(
        "hover tooltip on PAIN-007 shows Context[Database] + resolved Notion title",
        Boolean(painTip?.includes("PAIN-007") && painTip?.includes("跨境金融开户")),
        painTip ?? "",
      );
      await page.screenshot({ path: path.join(SHOTS, "01b-pain-007-hover-and-pill.png") });

      // Right-click PAIN-007 opens ONLY Notion context menu
      await page.mouse.click(painRect.x, painRect.y, { button: "right" });
      await sleep(250);
      const painMenu = await page.evaluate(() => {
        const notionMenu = document.getElementById("paseo-finder-entity-context-menu");
        return notionMenu?.textContent ?? "";
      });
      check(
        "right-click on PAIN-007 opens Notion context menu with Copy Notion ID / Open actions",
        painMenu.includes("Notion") && (painMenu.includes("复制 Notion ID") || painMenu.includes("Copy Notion ID")),
        painMenu,
      );
      await page.keyboard.press("Escape");
      await sleep(150);
    }

    // Hover over `b8df7f9a-f8db-4c44-b939-8139ef5e851d` with real mouse move
    const notionRect = await page.evaluate(() => {
      const hl = (CSS as any).highlights?.get("paseo-finder-notion-ref");
      const r = hl ? Array.from(hl as Iterable<Range>).find((x) => x.toString().startsWith("b8df7f9a")) : null;
      if (!r) return null;
      const rect = r.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    if (notionRect) {
      await page.mouse.move(notionRect.x, notionRect.y);
      await sleep(300);
      const tipText = await page
        .locator('[data-testid="paseo-finder-entity-ref-tooltip"]')
        .textContent()
        .catch(() => "");
      check("hover tooltip shows resolved Notion title for 孙润田", Boolean(tipText?.includes("孙润田")), tipText ?? "");
      await page.screenshot({ path: path.join(SHOTS, "01-notion-hover-and-pill.png") });

      // Right-click opens Notion context menu (and suppresses Finder file menu)
      await page.mouse.click(notionRect.x, notionRect.y, { button: "right" });
      await sleep(250);
      const menuDiag = await page.evaluate(() => {
        const notionMenu = document.getElementById("paseo-finder-entity-context-menu");
        const tooltipEl = document.getElementById("paseo-finder-entity-ref-tooltip");
        const bodyText = document.body.innerText ?? "";
        return {
          notionText: notionMenu?.textContent ?? "",
          tooltipVisible: Boolean(tooltipEl),
          finderMenuLeaked: bodyText.includes("用系统默认应用打开") || bodyText.includes("Open with System Default"),
        };
      });
      check(
        "right-click opens ONLY Notion context menu (zero Finder menu or tooltip overlap)",
        Boolean(menuDiag.notionText.includes("Notion")) && !menuDiag.finderMenuLeaked && !menuDiag.tooltipVisible,
        JSON.stringify(menuDiag),
      );
      await page.screenshot({ path: path.join(SHOTS, "02-notion-context-menu.png") });
      await page.evaluate(() => document.documentElement.removeAttribute("data-paseo-finder-entity-ref-last-click"));
      const copyIdBtn = page.locator("#paseo-finder-entity-context-menu button", { hasText: /复制 Notion ID|Copy Notion ID/ });
      await copyIdBtn.click();
      await sleep(250);
      const afterMenuClick = await page.evaluate(() => ({
        menuStillOpen: Boolean(document.getElementById("paseo-finder-entity-context-menu")),
        bodyText: document.body.innerText ?? "",
        leakedUnderClick: document.documentElement.getAttribute("data-paseo-finder-entity-ref-last-click"),
      }));
      check(
        "clicking context menu 'Copy Notion ID' works without leaking click to underlying link",
        !afterMenuClick.menuStillOpen &&
          (afterMenuClick.bodyText.includes("已复制 Notion ID") || afterMenuClick.bodyText.includes("Copied Notion ID")) &&
          !afterMenuClick.leakedUnderClick,
        JSON.stringify({ leakedUnderClick: afterMenuClick.leakedUnderClick, menuStillOpen: afterMenuClick.menuStillOpen }),
      );
    }

    // Click inline CAD-20261015-2nd-brain-daily-sync pill to verify Paseo Schedule Runs Drawer opens
    const cadPill = page.locator(`[data-testid="${CADENCE_PILL_V2_TESTID_PREFIX}CAD-20261015-2nd-brain-daily-sync"]`);
    if ((await cadPill.count()) > 0) {
      await cadPill.click();
      const drawerOpened = await page
        .waitForSelector('[data-testid="schedule-runs-drawer"]', { timeout: 15_000 })
        .then(() => true, () => false);
      const drawerText = drawerOpened
        ? await page.locator('[data-testid="schedule-runs-drawer"]').textContent().catch(() => "")
        : "";
      check(
        "clicking CAD-20261015-2nd-brain-daily-sync pill opens Paseo Schedule Runs Drawer",
        drawerOpened && Boolean(drawerText && drawerText.length > 10),
        (drawerText ?? "").slice(0, 80),
      );
      if (drawerOpened) {
        await page
          .waitForFunction(
            () => (document.querySelector('[data-testid="schedule-runs-drawer"]')?.textContent ?? "").length > 80,
            { timeout: 10_000 },
          )
          .catch(() => {});
        await sleep(300);
        await page.screenshot({ path: path.join(SHOTS, "02b-cadence-runs-drawer.png") });
        await page.keyboard.press("Escape");
        await sleep(250);
      }
    }

    // Click plain-text `毛生.md` to verify real navigation into Paseo preview pane
    const fileRect = await page.evaluate(() => {
      const hl = (CSS as any).highlights?.get("paseo-finder-entity-ref");
      const r = hl ? Array.from(hl as Iterable<Range>).find((x) => x.toString() === "毛生.md") : null;
      if (!r) return null;
      const rect = r.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    if (fileRect) {
      await page.mouse.click(fileRect.x, fileRect.y);
      const openedFile = await page
        .waitForFunction(
          () => {
            const frames = Array.from(
              document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"], [data-testid^="workspace-tab-"]'),
            );
            return frames.some(
              (el) =>
                (el.textContent ?? "").includes("毛生") ||
                (el.getAttribute("data-testid") ?? "").includes("5q"),
            );
          },
          { timeout: 15_000 },
        )
        .then(() => true, () => false);
      check("clicking CJK-adjacent plain-text 毛生.md opens file in Paseo", openedFile);
      await page.evaluate(() => document.getElementById("paseo-e2e-entity-probe-msg")?.remove());
      await sleep(400);
      await page.screenshot({ path: path.join(SHOTS, "03-clicked-maosheng-md.png") });
    }

    // Settings UI Observability (能读 / 能试 / 能调)
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    const settingsMounted = await page
      .waitForSelector('[data-testid="entity-link-settings-section"]', { timeout: 30_000 })
      .then(() => true, () => false);
    check("Settings -> Plugins -> Paseo Powerpack mounts EntityLinkSettingsSection", settingsMounted);

    if (settingsMounted) {
      const discoverBtn = page.locator('[data-testid="entity-link-discover-codes-btn"]');
      await discoverBtn.scrollIntoViewIfNeeded();
      await sleep(200);
      await discoverBtn.click();
      await page
        .waitForFunction(
          () => (document.querySelector('[data-testid="entity-link-code-sources-summary"]')?.textContent ?? "").includes("Context[Database]"),
          { timeout: 20_000 },
        )
        .catch(() => {});
      const codeSummary = await page
        .locator('[data-testid="entity-link-code-sources-summary"]')
        .textContent()
        .catch(() => "");
      check(
        "Settings 'Discover code sources' populates live Notion code data sources (Context[Database])",
        Boolean(codeSummary?.includes("Context[Database]")),
        (codeSummary ?? "").slice(0, 140),
      );

      const probeBtn = page.locator('[data-testid="entity-link-probe-btn"]');
      await probeBtn.scrollIntoViewIfNeeded();
      await sleep(200);
      await probeBtn.click();
      await page
        .waitForFunction(
          () => {
            const txt = document.querySelector('[data-testid="entity-link-probe-result"]')?.textContent ?? "";
            return txt.includes("孙润田") && txt.includes("PAIN-007") && txt.includes("PAIN-008");
          },
          { timeout: 20_000 },
        )
        .catch(() => {});
      const probeText = await page.locator('[data-testid="entity-link-probe-result"]').textContent().catch(() => "");
      check(
        "Settings probe runs live Notion UUID + PAIN-007/PAIN-008 + file resolution",
        Boolean(
          probeText?.includes("孙润田") &&
            probeText?.includes("PAIN-007") &&
            probeText?.includes("PAIN-008") &&
            probeText?.includes("people_network.md") &&
            (probeText?.includes("文件解析 1/1") || probeText?.includes("Files 1/1")) &&
            !probeText?.includes("未匹配到文件"),
        ),
        (probeText ?? "").slice(0, 180),
      );
      await page.screenshot({ path: path.join(SHOTS, "04-settings-entity-links.png") });

      // Mobile 390x844 check
      await page.setViewportSize({ width: 390, height: 844 });
      await sleep(500);
      const mobile = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      }));
      check("mobile viewport (390x844) zero horizontal overflow", mobile.scrollW <= mobile.innerW + 2, JSON.stringify(mobile));
      await page.locator('[data-testid="entity-link-reset-btn"]').click();
      await sleep(200);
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
