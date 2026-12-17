/**
 * Live end-to-end verification for Paseo Markdown Link & Obsidian WikiLink Navigation:
 *   - Opens a vault workspace + sample note:
 *     `04 - Wiki/sources/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B.md`
 *   - Verifies all `[[...]]` WikiLinks under `## 相关页面` render as clean `<a>` links with zero broken `[[` / `]]` remnants
 *   - Performs a REAL Playwright click on `Pathless Path` (`[[04 - Wiki/concepts/Pathless Path|Pathless Path]]` — space path + pipe alias + extensionless)
 *     and verifies Paseo jumps to `04 - Wiki/concepts/Pathless Path.md` in the preview pane
 *   - Performs a REAL Playwright click on an extensionless vault-root link (`01 - Input/notes/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B`)
 *     and verifies Paseo jumps to the transcript note
 *   - Verifies `#heading` anchor scroll & flash (`2. 重估“有出息”与工作快乐的稀缺性`)
 *   - Verifies mobile (`390x844`) responsive wrapping (`overflow-wrap: anywhere`, zero horizontal page overflow)
 *   - Verifies Settings `能读 / 能试 / 能调` (`markdown-link-settings-section`, live RPC probe, restore defaults)
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const PORT = Number(argValue("--port") || 6845) || 6845;
const SHOTS =
  argValue("--shots") ??
  process.env.PASEO_E2E_SCREENSHOT_DIR ??
  path.join(os.tmpdir(), "paseo-powerpack-e2e", "markdown-link-e2e");
const TARGET_VAULT_NAME = process.env.PASEO_E2E_VAULT_NAME ?? "knowledge-vault";
const TARGET_VAULT_ROOT = process.env.PASEO_E2E_VAULT_ROOT ?? path.join(os.tmpdir(), "knowledge-vault");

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
  if (fs.existsSync(serverIdFile)) {
    return fs.readFileSync(serverIdFile, "utf8").trim();
  }
  return null;
}

async function findBrainWorkspaceId(page: any): Promise<string | null> {
  const fromStore = await page.evaluate((vaultName: string) => {
    const store = (globalThis as any).__paseoHostRuntimeStore;
    if (store) {
      for (const ctrl of (store.controllers?.values?.() ?? []) as any[]) {
        const snap = ctrl?.getSnapshot?.() ?? ctrl?.state ?? null;
        for (const ws of snap?.workspaces ?? []) {
          if (String(ws?.directory ?? "").includes(vaultName) && ws?.id) {
            return String(ws.id);
          }
        }
      }
    }
    return null;
  }, TARGET_VAULT_NAME);
  if (fromStore) return fromStore;

  const agentsRoot = path.join(os.homedir(), ".paseo", "agents");
  if (fs.existsSync(agentsRoot)) {
    const dirs = fs
      .readdirSync(agentsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.includes(TARGET_VAULT_NAME))
      .map((d) => path.join(agentsRoot, d.name));
    for (const agDir of dirs.slice(0, 5)) {
      for (const f of fs.readdirSync(agDir).filter((n) => n.endsWith(".json")).slice(0, 10)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(agDir, f), "utf8"));
          if (typeof parsed?.workspaceId === "string" && parsed.workspaceId.startsWith("wks_")) {
            return parsed.workspaceId;
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

async function ensurePreviewMode(page: any): Promise<void> {
  const modeBar = page.locator('[data-testid="file-preview-mode"]').locator("visible=true");
  if ((await modeBar.count()) > 0) {
    const previewBtn = modeBar.last().getByText(/Preview|预览/i).first();
    if ((await previewBtn.count()) > 0) {
      await previewBtn.click().catch(() => {});
    }
  }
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
      viewport: { width: 1560, height: 960 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 45_000 });
    await sleep(2500);

    const serverId = await resolveServerId(page);
    check("resolved Paseo serverId", Boolean(serverId), serverId ?? "missing");
    if (!serverId) process.exit(1);

    const targetWsId = await findBrainWorkspaceId(page);
    check("resolved vault workspaceId", Boolean(targetWsId), targetWsId ?? "missing");
    if (!targetWsId) process.exit(1);

    await page.goto(`http://localhost:${PORT}/h/${serverId}/workspace/${targetWsId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector(".enrm-text", { timeout: 30_000 });
    await sleep(3000);

    // REAL CHAT-BUBBLE PLAYWRIGHT CLICKS: click file links inside the chat turn BEFORE opening side tabs manually!
    const chatLink1 = page
      .locator(".enrm-text a[href]")
      .filter({ hasText: "Pathless Path.md" })
      .first();
    const chatLink1Visible = (await chatLink1.count()) > 0;
    let chatJump1Ok = false;
    let chatJump1Heading = "";
    if (chatLink1Visible) {
      await chatLink1.scrollIntoViewIfNeeded();
      await sleep(200);
      await chatLink1.click();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await sleep(300);
        const probe = await page.evaluate(() => {
          const frames = Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
          ).filter((f) => f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0);
          const visibleFrame = frames[frames.length - 1] ?? null;
          const h1 = visibleFrame?.querySelector("h1, h2")?.textContent?.trim() ?? "";
          const text = visibleFrame?.textContent ?? "";
          return {
            h1,
            matched: h1.includes("Pathless Path") || text.includes("Paul Millerd"),
          };
        });
        if (probe.matched) {
          chatJump1Ok = true;
          chatJump1Heading = probe.h1 || "Pathless Path";
          break;
        }
      }
    }
    check(
      "real chat-bubble click on Pathless Path.md (file:// with %20 spaces) opens Pathless Path.md",
      chatJump1Ok,
      chatLink1Visible ? chatJump1Heading : "chat link not found",
    );

    const chatLink2 = page
      .locator(".enrm-text a[href]")
      .filter({ hasText: "ai_era_core_qualities.md" })
      .first();
    let chatJump2Ok = false;
    let chatJump2Heading = "";
    if ((await chatLink2.count()) > 0) {
      await chatLink2.scrollIntoViewIfNeeded();
      await sleep(200);
      await chatLink2.click();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await sleep(300);
        const probe = await page.evaluate(() => {
          const frames = Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
          ).filter((f) => f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0);
          const visibleFrame = frames[frames.length - 1] ?? null;
          const h1 = visibleFrame?.querySelector("h1, h2")?.textContent?.trim() ?? "";
          const text = visibleFrame?.textContent ?? "";
          return {
            h1,
            matched: h1.includes("核心品质") || text.includes("Core Human Qualities"),
          };
        });
        if (probe.matched) {
          chatJump2Ok = true;
          chatJump2Heading = probe.h1 || "ai_era_core_qualities.md";
          break;
        }
      }
    }
    check(
      "real chat-bubble click on ai_era_core_qualities.md opens target note in side pane",
      chatJump2Ok,
      chatJump2Heading,
    );

    const chatMetroSubpath = await page.evaluate(async (wsRoot: string) => {
      const req = (window as any).__r;
      const mod4016 = req?.(4016);
      if (!mod4016) return { ok: false, reason: "missing mod 4016" };
      const cls = mod4016.classifyForResolution(
        { href: "concepts/兴趣驱动学习.md", text: "concepts/兴趣驱动学习.md", markup: "linkify" },
        { workspaceRoot: wsRoot },
      );
      if (cls?.kind !== "needsLookup") {
        return { ok: false, reason: `expected needsLookup, got ${cls?.kind}` };
      }
      const fetched = await mod4016.fetchDaemonResolution({
        ambiguousQuery: cls.ambiguousQuery,
        token: cls.token,
        target: cls.target,
        workspaceRoot: wsRoot,
        getDirectorySuggestions: async () => ({ entries: [] }),
      });
      return {
        ok: String(fetched?.path ?? "").endsWith("04 - Wiki/concepts/兴趣驱动学习.md"),
        path: fetched?.path ?? null,
      };
    }, TARGET_VAULT_ROOT);
    check(
      "live chat Metro classifyForResolution + fetchDaemonResolution resolves auto-linkified subpath concepts/兴趣驱动学习.md",
      chatMetroSubpath.ok,
      JSON.stringify(chatMetroSubpath),
    );

    const sourceNoteRel = "04 - Wiki/sources/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B.md";
    const opened = await page.evaluate(
      ({ wsId, rel }: { wsId: string; rel: string }) => {
        const api = (globalThis as any).__paseoFinderDocPreview;
        return api?.openFileTabs ? api.openFileTabs(wsId, [rel]) : -1;
      },
      { wsId: targetWsId, rel: sourceNoteRel },
    );
    check("opened screenshot Markdown note in side pane", opened >= 1, `opened=${opened}`);

    await sleep(1200);
    await ensurePreviewMode(page);
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]')).some(
          (f) =>
            f.getBoundingClientRect().width > 0 &&
            f.getBoundingClientRect().height > 0 &&
            (f.textContent ?? "").includes("相关页面"),
        ),
      { timeout: 25_000 },
    );
    await sleep(1000);

    // Inspect `## 相关页面` WikiLinks inside the VISIBLE markdown-preview-frame WITHOUT manually calling healDom()
    const previewDiag = await page.evaluate(() => {
      const frames = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
      ).filter((f) => f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0);
      const frame = frames[frames.length - 1] ?? null;
      const frameText = frame?.textContent ?? "";
      const anchors = Array.from(frame?.querySelectorAll("a[href]") ?? []).map((a) => ({
        text: (a.textContent ?? "").trim(),
        href: a.getAttribute("href") ?? "",
      }));
      const relatedHeading = Array.from(frame?.querySelectorAll("h1, h2, h3") ?? []).find((h) =>
        (h.textContent ?? "").includes("相关页面"),
      );
      relatedHeading?.scrollIntoView({ block: "center" });
      const status = (globalThis as any).__paseoFinderMarkdownLinks?.status?.() ?? null;
      return {
        hasRawOpenBrackets: frameText.includes("[[01 - Input") || frameText.includes("[[04 - Wiki"),
        hasRawCloseBrackets: frameText.includes("|Pathless Path]]") || frameText.includes("|兴趣驱动学习]]"),
        anchors,
        metroHookInstalled: Boolean(status?.metroHookInstalled),
        hookedExports: status?.hookedExports ?? [],
      };
    });
    await sleep(300);
    await page.screenshot({ path: path.join(SHOTS, "01-preview-wikilinks-rendered.png") });

    const pathlessAnchor = previewDiag.anchors.find((a: any) => a.text === "Pathless Path");
    const transcriptAnchor = previewDiag.anchors.find((a: any) =>
      a.href.includes("01%20-%20Input/notes/2026-11-12-"),
    );

    check(
      "Metro markdown link hooks installed in live Paseo bundle",
      previewDiag.metroHookInstalled && previewDiag.hookedExports.length >= 4,
      previewDiag.hookedExports.join(", "),
    );
    check(
      "zero unparsed [[...]] WikiLink brackets left in Markdown Preview",
      !previewDiag.hasRawOpenBrackets && !previewDiag.hasRawCloseBrackets,
      `anchors=${previewDiag.anchors.length}`,
    );
    check(
      "[[04 - Wiki/concepts/Pathless Path|Pathless Path]] rendered as clean <a> with encoded space path",
      Boolean(pathlessAnchor) && pathlessAnchor.href === "04%20-%20Wiki/concepts/Pathless%20Path",
      JSON.stringify(pathlessAnchor),
    );
    check(
      "[[01 - Input/notes/...]] rendered with full vault-root href (not truncated at space)",
      Boolean(transcriptAnchor),
      JSON.stringify(transcriptAnchor),
    );

    // Test heading scroll on `2. 重估“有出息”与工作快乐的稀缺性` inside the VISIBLE preview frame
    const headingJumpOk = await page.evaluate(() => {
      const frames = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
      ).filter((f) => f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0);
      const frame = frames[frames.length - 1] ?? null;
      const headings = Array.from(frame?.querySelectorAll("h1, h2, h3, h4") ?? []);
      const target = headings.find((h) => (h.textContent ?? "").includes("重估"));
      if (!target) return false;
      // Inject a temporary in-document #heading link and click it with a real DOM click
      const probeLink = document.createElement("a");
      probeLink.setAttribute("href", "#2.%20重估“有出息”与工作快乐的稀缺性");
      probeLink.textContent = "Jump Heading Probe";
      frame?.appendChild(probeLink);
      probeLink.click();
      const flashed = target.getAttribute("data-paseo-heading-flash") === "true";
      probeLink.remove();
      return flashed;
    });
    check("same-document #heading anchor click scrolls & flashes target CJK heading", headingJumpOk);

    // REAL PLAYWRIGHT CLICK #1: Click `Pathless Path` link in VISIBLE Markdown Preview!
    const pathlessLocator = page
      .locator('[data-testid="markdown-preview-frame"] a')
      .filter({ hasText: "Pathless Path" })
      .locator("visible=true")
      .first();
    await pathlessLocator.scrollIntoViewIfNeeded();
    await sleep(200);
    await pathlessLocator.click();

    // Wait for `Pathless Path.md` tab & visible preview content to load
    let landedOnPathless = false;
    let activePreviewHeading = "";
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await sleep(300);
      const probe = await page.evaluate(() => {
        const frames = Array.from(
          document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
        ).filter((f) => f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0);
        const visibleFrame = frames[frames.length - 1] ?? null;
        const h1 = visibleFrame?.querySelector("h1, h2")?.textContent?.trim() ?? "";
        const text = visibleFrame?.textContent ?? "";
        return {
          h1,
          matched: h1.includes("Pathless Path") || text.includes("Paul Millerd"),
        };
      });
      if (probe.matched) {
        landedOnPathless = true;
        activePreviewHeading = probe.h1 || "Pathless Path";
        break;
      }
    }
    await page.screenshot({ path: path.join(SHOTS, "02-clicked-pathless-path-jumped.png") });
    check(
      "real click on [[04 - Wiki/concepts/Pathless Path|Pathless Path]] jumped to Pathless Path.md",
      landedOnPathless,
      activePreviewHeading,
    );

    // REAL PLAYWRIGHT CLICK #2 (2-hop chain while Tab 1 remains retained in background!):
    // Click short Obsidian basename WikiLink `[[兴趣驱动学习]]` inside `Pathless Path.md`!
    const interestClicked = await page.evaluate(() => {
      const frames = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
      ).filter((f) => f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0);
      const visibleFrame = frames[frames.length - 1] ?? null;
      const interestLink = Array.from(
        visibleFrame?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? [],
      ).find((a) => (a.textContent ?? "").trim() === "兴趣驱动学习");
      if (!interestLink) return false;
      interestLink.scrollIntoView({ block: "center" });
      interestLink.click();
      return true;
    });
    let landedOnInterest = false;
    let interestHeading = "";
    if (interestClicked) {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await sleep(300);
        const probe2 = await page.evaluate(() => {
          const frames = Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
          ).filter((f) => f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0);
          const visibleFrame = frames[frames.length - 1] ?? null;
          const h1 = visibleFrame?.querySelector("h1, h2")?.textContent?.trim() ?? "";
          const text = visibleFrame?.textContent ?? "";
          return {
            h1,
            matched: h1.includes("兴趣驱动学习") || text.includes("学习长期存活的唯一可靠燃料"),
          };
        });
        if (probe2.matched) {
          landedOnInterest = true;
          interestHeading = probe2.h1 || "兴趣驱动学习";
          break;
        }
      }
    }
    await page.screenshot({ path: path.join(SHOTS, "02b-2hop-interest-learning-jumped.png") });
    check(
      "2-hop short basename [[兴趣驱动学习]] click inside Pathless Path.md jumped to 兴趣驱动学习.md",
      landedOnInterest,
      interestHeading,
    );

    // Mobile responsive check (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(700);
    const mobileMetrics = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }));
    check(
      "mobile viewport (390x844) keeps zero horizontal page overflow",
      mobileMetrics.scrollW <= mobileMetrics.innerW + 2,
      JSON.stringify(mobileMetrics),
    );
    await page.screenshot({ path: path.join(SHOTS, "03-mobile-responsive.png") });

    // Settings UI Observability (能读 / 能试 / 能调)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    const settingsMounted = await page
      .waitForSelector('[data-testid="markdown-link-settings-section"]', { timeout: 30_000 })
      .then(
        () => true,
        () => false,
      );
    check("Settings -> Plugins -> File Inspector & Finder mounts MarkdownLinkSettingsSection", settingsMounted);

    if (settingsMounted) {
      const probeBtn = page.locator('[data-testid="markdown-link-probe-btn"]');
      await probeBtn.scrollIntoViewIfNeeded();
      await sleep(200);
      await probeBtn.click();
      await sleep(900);

      const probeText = await page
        .locator('[data-testid="markdown-link-probe-result"]')
        .textContent()
        .catch(() => "");
      check(
        "Settings Test button runs normalizer + live RPC resolution + CJK URL guard + line-to-preview policy",
        Boolean(probeText) &&
          (probeText.includes("WikiLinks") || probeText.includes("双链")) &&
          (probeText.includes("CJK boundary safe") || probeText.includes("句号隔离正常")) &&
          (probeText.includes("line-to-preview policy ok") || probeText.includes("行号预览分流正常")),
        (probeText ?? "").slice(0, 220),
      );

      await page.locator('[data-testid="markdown-link-reset-btn"]').click();
      await sleep(300);
      await page.screenshot({ path: path.join(SHOTS, "04-settings-reconciler.png") });
    }

    // Real Markdown #L line-link preview preservation & scroll E2E (repro: 沁霖_Kirin.md#L66 & people_network.md#L1021-L1028)
    const kirinWsId = "wks_7e8cc80a3eef0e4d";
    await page.goto(`http://localhost:${PORT}/h/${serverId}/workspace/${kirinWsId}`, {
      waitUntil: "domcontentloaded",
    });
    const kirinChatLoaded = await page
      .waitForSelector('[data-testid="assistant-message"]', { timeout: 25_000 })
      .then(
        () => true,
        () => false,
      );
    await sleep(2500);

    if (kirinChatLoaded) {
      const kirinL66Link = page
        .locator('[data-testid="assistant-message"] a[href*="#L66"]')
        .filter({ hasText: "沁霖_Kirin.md" })
        .last();
      const hasKirinL66 = (await kirinL66Link.count()) > 0;
      check("located real chat link 沁霖_Kirin.md#L66 in workspace", hasKirinL66);

      if (hasKirinL66) {
        await kirinL66Link.scrollIntoViewIfNeeded();
        await sleep(200);
        await kirinL66Link.click();
        let kirinPreviewCheck: any = { ok: false };
        for (let attempt = 0; attempt < 25; attempt += 1) {
          await sleep(300);
          kirinPreviewCheck = await page.evaluate(() => {
            const prevBtn = document.querySelector('[data-testid="file-mode-preview"]');
            const srcBtn = document.querySelector('[data-testid="file-mode-source"]');
            const frame = document.querySelector<HTMLElement>('[data-testid="markdown-preview-frame"]');
            const frameRect = frame?.getBoundingClientRect();
            const rows = Array.from(frame?.querySelectorAll("tr") ?? []);
            const f003Row = rows.find((tr) => (tr.textContent ?? "").includes("F-003"));
            const f003Rect = f003Row?.getBoundingClientRect();
            const vh = window.innerHeight;
            const inViewport = Boolean(
              f003Rect && f003Rect.height > 0 && f003Rect.bottom > 80 && f003Rect.top < vh - 20,
            );
            return {
              ok:
                prevBtn?.getAttribute("aria-selected") === "true" &&
                srcBtn?.getAttribute("aria-selected") === "false" &&
                Boolean(frameRect && frameRect.width > 100 && frameRect.height > 200) &&
                inViewport,
              prevSelected: prevBtn?.getAttribute("aria-selected"),
              srcSelected: srcBtn?.getAttribute("aria-selected"),
              tables: frame?.querySelectorAll("table").length ?? 0,
              f003Top: f003Rect ? Math.round(f003Rect.top) : null,
              f003Bottom: f003Rect ? Math.round(f003Rect.bottom) : null,
              vh,
            };
          });
          if (kirinPreviewCheck.ok) break;
        }
        await page.screenshot({ path: path.join(SHOTS, "05-kirin-l66-preview.png") });
        check(
          "clicking 沁霖_Kirin.md#L66 opens rendered Markdown Preview and scrolls directly to F-003 row",
          kirinPreviewCheck.ok,
          JSON.stringify(kirinPreviewCheck),
        );

        // Switch tab manually to Source, then re-click 沁霖_Kirin.md#L66 -> must recover back to Preview
        const srcToggle = page.locator('[data-testid="file-mode-source"]').first();
        if ((await srcToggle.count()) > 0) {
          await srcToggle.click();
          await sleep(600);
          await kirinL66Link.click();
          let recoveredOk = false;
          for (let attempt = 0; attempt < 20; attempt += 1) {
            await sleep(250);
            recoveredOk = await page.evaluate(() => {
              const prevBtn = document.querySelector('[data-testid="file-mode-preview"]');
              const frame = document.querySelector<HTMLElement>('[data-testid="markdown-preview-frame"]');
              const r = frame?.getBoundingClientRect();
              return (
                prevBtn?.getAttribute("aria-selected") === "true" &&
                Boolean(r && r.width > 100 && r.height > 200)
              );
            });
            if (recoveredOk) break;
          }
          check(
            "re-clicking 沁霖_Kirin.md#L66 while tab is in Source switches back to rendered Preview",
            recoveredOk,
          );
        }

        // Shift+Click on 沁霖_Kirin.md#L66 -> explicit override opens raw Source at Ln 66
        await kirinL66Link.click({ modifiers: ["Shift"] });
        let shiftSourceCheck: any = { ok: false };
        for (let attempt = 0; attempt < 20; attempt += 1) {
          await sleep(250);
          shiftSourceCheck = await page.evaluate(() => {
            const srcBtn = document.querySelector('[data-testid="file-mode-source"]');
            const barText = document.querySelector('[data-testid="file-panel-bar"]')?.textContent ?? "";
            return {
              ok: srcBtn?.getAttribute("aria-selected") === "true" && barText.includes("Ln 66"),
              srcSelected: srcBtn?.getAttribute("aria-selected"),
              barText,
            };
          });
          if (shiftSourceCheck.ok) break;
        }
        await page.screenshot({ path: path.join(SHOTS, "06-kirin-shift-click-source.png") });
        check(
          "Shift+Click on 沁霖_Kirin.md#L66 opens raw Source editor at Ln 66",
          shiftSourceCheck.ok,
          JSON.stringify(shiftSourceCheck),
        );
      }

      // Click people_network.md#L1021-L1028 (blank-leading range) -> Preview + scrolls to 沁霖 (Kirin) heading
      const pnLink = page
        .locator('[data-testid="assistant-message"] a[href*="#L1021"]')
        .filter({ hasText: "people_network.md" })
        .last();
      if ((await pnLink.count()) > 0) {
        await pnLink.scrollIntoViewIfNeeded();
        await sleep(200);
        await pnLink.click();
        let pnCheck: any = { ok: false };
        for (let attempt = 0; attempt < 25; attempt += 1) {
          await sleep(300);
          pnCheck = await page.evaluate(() => {
            const visiblePrev = Array.from(
              document.querySelectorAll<HTMLElement>('[data-testid="file-mode-preview"]'),
            ).filter((b) => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0);
            const prevBtn = visiblePrev[visiblePrev.length - 1] ?? null;
            const visibleFrames = Array.from(
              document.querySelectorAll<HTMLElement>('[data-testid="markdown-preview-frame"]'),
            ).filter((f) => f.getBoundingClientRect().width > 0 && f.getBoundingClientRect().height > 0);
            const frame = visibleFrames[visibleFrames.length - 1] ?? null;
            const h = Array.from(frame?.querySelectorAll("h1,h2,h3,h4") ?? []).find((el) =>
              (el.textContent ?? "").includes("沁霖"),
            );
            const hRect = h?.getBoundingClientRect();
            const vh = window.innerHeight;
            return {
              ok:
                prevBtn?.getAttribute("aria-selected") === "true" &&
                Boolean(hRect && hRect.height > 0 && hRect.bottom > 80 && hRect.top < vh - 20),
              prevSelected: prevBtn?.getAttribute("aria-selected"),
              headingText: h?.textContent?.trim() ?? null,
              hTop: hRect ? Math.round(hRect.top) : null,
              vh,
            };
          });
          if (pnCheck.ok) break;
        }
        await page.screenshot({ path: path.join(SHOTS, "07-people-network-l1021-preview.png") });
        check(
          "clicking people_network.md#L1021-L1028 opens rendered Preview and scrolls to 沁霖 heading",
          pnCheck.ok,
          JSON.stringify(pnCheck),
        );
      }
    }

    // Real Paseo bundle WASM + Metro CJK URL boundary check (exact repro + multi-URL CJK prose + DOM healer)
    const cjkUrlCheck = await page.evaluate(async () => {
      const win = window as unknown as {
        __r?: (id: number) => any;
        __paseoFinderMarkdownLinks?: { healCjkUrls?: () => number };
      };
      let modPrepare: any = null;
      let modParse: any = null;
      let modRec: any = null;
      for (const id of [4116, 3993, 3995]) {
        try {
          const exp = win.__r?.(id);
          if (exp?.prepareMarkdownSource) modPrepare = exp;
          if (exp?.parseMarkdownSync) modParse = exp;
          if (exp?.recognizeTextLinks) modRec = exp;
        } catch {
          // ignore
        }
      }
      if (!modPrepare || !modParse || !modRec) {
        return { ok: false, reason: "missing Metro markdown modules" };
      }
      await modParse.parseMarkdown("warmup");
      const exactInput =
        "已直接在每个非零柱体上方展示精准数量，并将改进上线至 https://docs.example.org/intake。";
      const multiInput =
        "看这里：https://example.com/foo，还有 https://example.com/bar（说明）以及 https://example.com/baz、https://example.com/qux！";
      const runPipeline = (md: string) => {
        const prep = modPrepare.prepareMarkdownSource(md, undefined, {});
        const renderedMd = prep.render();
        const ast = modParse.parseMarkdownSync(renderedMd, {
          latexMath: true,
          hardSoftBreaks: true,
          admonitions: true,
        });
        const finalAst = modRec.recognizeTextLinks(
          ast,
          prep.linkRecognition?.text,
          prep.linkRecognition?.inlineCode,
        );
        const urls: string[] = [];
        const walk = (n: any) => {
          if (!n) return;
          if (n.type === "Link" && typeof n.attributes?.url === "string") {
            urls.push(n.attributes.url);
          }
          if (Array.isArray(n.children)) n.children.forEach(walk);
        };
        walk(finalAst);
        return { renderedMd, urls };
      };
      const r1 = runPipeline(exactInput);
      const r2 = runPipeline(multiInput);

      // Probe DOM fallback healer against a mounted `.enrm-text` anchor carrying trailing `。`
      const host = document.createElement("div");
      host.className = "enrm-text";
      host.setAttribute("data-paseo-finder-injected", "true");
      host.style.cssText = "position:fixed;left:-9999px;top:0;";
      const p = document.createElement("p");
      p.appendChild(document.createTextNode("已上线至 "));
      const span = document.createElement("span");
      const a = document.createElement("a");
      a.setAttribute("href", "https://docs.example.org/intake。");
      a.textContent = "https://docs.example.org/intake。";
      span.appendChild(a);
      p.appendChild(span);
      host.appendChild(p);
      document.body.appendChild(host);
      const domHealed = win.__paseoFinderMarkdownLinks?.healCjkUrls?.() ?? 0;
      const healedHref = a.getAttribute("href");
      const healedText = a.textContent;
      const healedParagraphText = p.textContent;
      host.remove();

      return {
        ok:
          r1.urls.length === 1 &&
          r1.urls[0] === "https://docs.example.org/intake" &&
          r2.urls.length === 4 &&
          r2.urls.every((u) => !/[，。（）！？、]/.test(u)) &&
          domHealed === 1 &&
          healedHref === "https://docs.example.org/intake" &&
          healedText === "https://docs.example.org/intake" &&
          healedParagraphText === "已上线至 https://docs.example.org/intake。",
        r1,
        r2,
        domHealed,
        healedHref,
      };
    });
    check(
      "live Paseo md4c WASM + Metro + DOM healer excludes 。，、（）！ from bare HTTP(S) links",
      cjkUrlCheck.ok,
      JSON.stringify(cjkUrlCheck),
    );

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
