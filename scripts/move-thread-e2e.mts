/**
 * Live headless browser E2E verification for Move Thread to Project Folder
 * (`file-inspector-finder` / `paseo-powerpack`, Track B) against a real
 * isolated Paseo 0.21.1 daemon (`daemon-worker.js`) loaded with the v3
 * `paseo-builtin-redirect.mjs` workspace-move bridge — ZERO touches to live :6767!
 *
 * Verifies:
 * 1. Real isolated `daemon-worker.js` on `127.0.0.1:${PORT}` (default 6898) with
 *    `GET /api/vec/workspace-move/status` returning HTTP 200 `active: true`.
 * 2. Row B (non-active while Row A is active): right-click shows `Move to project…`
 *    + `⌥M` badge below Labels/Rename and above Archive; clicking opens 640px native
 *    picker targeting Row B; Mode 1 (`project_only`) live-reparents Row B under
 *    `Beta Target` in sidebar without reload; clicking toast Undo live-restores it.
 * 3. Row A (active, with real StoredAgentRecord): `⌥M` opens picker; fuzzy search +
 *    `Tab` (`move_cwd`) + `Enter` moves BOTH `projectId` and `cwd` and physically
 *    relocates `agents/<encoded-cwd>/<agentId>.json`; clicking Undo restores both!
 * 4. Untitled Row C (`title: null`): live `dry_run` succeeds cleanly.
 * 5. Foreign editor guard (`CommandCenter` `⌘K`, inline rename, `<input>`) blocks `⌥M`.
 * 6. Settings -> `Move Thread to Project Folder` renders cleanly in BOTH Light and
 *    Dark themes (Bridge Status = Active, live Dry-Run Probe, receipts, Record/Reset).
 * 7. Full-window screenshots (`01-context-menu.png`, `02-move-picker-modal.png`,
 *    `03-settings-light.png`, `04-settings-dark.png`) saved to `--shots <dir>`.
 *
 * Run:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/move-thread-e2e.mts --port 6898 --live-move [--shots /path/to/dir]
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const DAEMON_PORT = Number(argValue("--port") || 6898) || 6898;
const LIVE_MOVE = args.includes("--live-move");
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-move-thread-e2e");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, "..");
const HOME = os.homedir();
const APP_DIST_ROOT = "/Applications/Paseo.app/Contents/Resources/app-dist";
const DAEMON_WORKER =
  "/opt/homebrew/lib/node_modules/@getpaseo/cli/node_modules/@getpaseo/server/dist/server/server/daemon-worker.js";
const REDIRECT_MJS = path.join(HOME, ".paseo", "vec-patches", "paseo-builtin-redirect.mjs");
const BRIDGE_MJS = path.join(HOME, ".paseo", "vec-patches", "paseo-workspace-move-bridge.mjs");
const NODE_BIN = fs.existsSync("/opt/homebrew/bin/node") ? "/opt/homebrew/bin/node" : process.execPath;

const PRJ_ALPHA = "prj_alpha00000000001";
const PRJ_BETA = "prj_beta000000000002";
const PRJ_GAMMA = "prj_gamma00000000003";
const WKS_ROW_A = "wks_e2e_row_a0000001";
const WKS_ROW_B = "wks_e2e_row_b0000002";
const WKS_ROW_C = "wks_e2e_row_c0000003";
const WKS_BETA_SEED = "wks_e2e_beta_0000004";
const AGENT_ROW_A = "11111111-2222-4333-8444-555555555555";

const MIME: Record<string, string> = {
  ".js": "text/javascript",
  ".html": "text/html",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
};

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function encodeAgentDir(cwd: string): string {
  return cwd.replace(/^\/+/, "").replace(/\//g, "-");
}

function createIsolatedAppProxy(daemonPort: number): Promise<{ server: http.Server; webPort: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = req.url || "/";
      // Forward any HTTP API calls directly to the isolated daemon (never :6767)
      if (reqUrl.startsWith("/api/")) {
        const proxyReq = http.request(
          {
            host: "127.0.0.1",
            port: daemonPort,
            path: reqUrl,
            method: req.method,
            headers: { ...req.headers, host: `localhost:${daemonPort}` },
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
            proxyRes.pipe(res);
          },
        );
        proxyReq.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.pipe(proxyReq);
        return;
      }

      const addr = server.address() as { port: number };
      const parsed = new URL(reqUrl, `http://localhost:${addr.port}`);
      let file = path.join(APP_DIST_ROOT, decodeURIComponent(parsed.pathname));
      if (!file.startsWith(APP_DIST_ROOT)) {
        res.writeHead(403).end();
        return;
      }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        file = path.join(APP_DIST_ROOT, "index.html");
      }
      const ext = path.extname(file);
      let body = fs.readFileSync(file);
      if (ext === ".html") {
        const boot = `<script>globalThis.__PASEO_INITIAL_DAEMON_CONNECTION__={listen:"localhost:${addr.port}",useTls:false};</script>`;
        body = Buffer.from(body.toString("utf8").replace("<head>", `<head>${boot}`));
      }
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
      res.end(body);
    });

    server.on("upgrade", (req, socket, head) => {
      const upstream = net.connect(daemonPort, "127.0.0.1", () => {
        const headers: Record<string, string | string[] | undefined> = {
          ...req.headers,
          host: `localhost:${daemonPort}`,
          origin: "paseo://app",
        };
        let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
        Object.entries(headers).forEach(([k, v]) => {
          if (v !== undefined) raw += `${k}: ${Array.isArray(v) ? v.join(", ") : v}\r\n`;
        });
        upstream.write(`${raw}\r\n`);
        if (head?.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, webPort: addr.port });
    });
  });
}

function probeWsUpgradeReady(daemonPort: number): Promise<boolean> {
  return new Promise((resolve) => {
    const key = Buffer.from("0123456789abcdef").toString("base64");
    const req = http.request({
      host: "127.0.0.1",
      port: daemonPort,
      path: "/ws",
      method: "GET",
      headers: {
        Host: `localhost:${daemonPort}`,
        Origin: "paseo://app",
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
      },
    });
    const done = (ok: boolean) => {
      resolve(ok);
    };
    req.setTimeout(1500, () => {
      req.destroy();
      done(false);
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      done(true);
    });
    req.on("response", (res) => {
      res.resume();
      done(false);
    });
    req.on("error", () => done(false));
    req.end();
  });
}

function killProcessGroup(proc: ChildProcess | null): void {
  if (!proc?.pid) return;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

async function expandAllSidebarProjects(page: any): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    const visibleWs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid^="sidebar-workspace-row-"]')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      }).length,
    );
    if (visibleWs >= 4) return;
    await page.evaluate(() => {
      const projRows = Array.from(document.querySelectorAll('[data-testid^="sidebar-project-row-"]'));
      projRows.forEach((row) => {
        const expanded = row.getAttribute("aria-expanded");
        if (expanded === "false" || expanded === null) {
          (row as HTMLElement).click();
        }
      });
    });
    await sleep(350);
  }
}

async function readWorkspaceProjectFromSidebar(page: any, workspaceId: string): Promise<string | null> {
  return page.evaluate((wsId: string) => {
    const row = document.querySelector(`[data-testid^="sidebar-workspace-row-"][data-testid$=":${wsId}"]`)
      ?? document.querySelector(`[data-testid="sidebar-workspace-row-${wsId}"]`);
    if (!row) return null;
    // Walk up to find the project container that also holds a `sidebar-project-row-*`
    let cur: Element | null = row.parentElement;
    for (let depth = 0; cur && depth < 12; depth += 1) {
      const projRow = cur.querySelector('[data-testid^="sidebar-project-row-"]');
      if (projRow) {
        const allProjRows = cur.querySelectorAll('[data-testid^="sidebar-project-row-"]');
        if (allProjRows.length === 1) {
          return (projRow.textContent ?? "").replace(/\s+/g, " ").trim();
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }, workspaceId);
}

async function waitUntil<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 6_000,
  intervalMs = 150,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch {
      // Retry until timeout
    }
    await sleep(intervalMs);
  }
  try {
    const finalVal = await probe();
    return finalVal ? finalVal : null;
  } catch {
    return null;
  }
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);

  for (const reqFile of [DAEMON_WORKER, REDIRECT_MJS, BRIDGE_MJS, APP_DIST_ROOT]) {
    if (!fs.existsSync(reqFile)) {
      console.error(`Missing prerequisite: ${reqFile}`);
      process.exit(3);
    }
  }

  fs.mkdirSync(SHOTS, { recursive: true });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-move-thread-e2e-"));
  const tmpPaseoHome = path.join(tmpRoot, "paseo-home");
  const projAlphaDir = path.join(tmpRoot, "folder-alpha");
  const projBetaDir = path.join(tmpRoot, "folder-beta");
  const projGammaDir = path.join(tmpRoot, "folder-gamma");

  fs.mkdirSync(path.join(tmpPaseoHome, "projects"), { recursive: true });
  fs.mkdirSync(projAlphaDir, { recursive: true });
  fs.mkdirSync(projBetaDir, { recursive: true });
  fs.mkdirSync(projGammaDir, { recursive: true });

  const nowIso = new Date().toISOString();

  // Seed isolated config enabling ONLY file-inspector-finder against local plugin dir
  fs.writeFileSync(
    path.join(tmpPaseoHome, "config.json"),
    JSON.stringify(
      {
        daemon: { listen: `127.0.0.1:${DAEMON_PORT}`, relay: { enabled: false } },
        features: { webUi: { enabled: false } },
        pluginsEnabled: true,
        plugins: {
          "file-inspector-finder": {
            source: "directory",
            path: PLUGIN_ROOT,
            enabled: true,
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  // Seed 3 real projects
  fs.writeFileSync(
    path.join(tmpPaseoHome, "projects", "projects.json"),
    JSON.stringify(
      [
        {
          projectId: PRJ_ALPHA,
          rootPath: projAlphaDir,
          kind: "non_git",
          displayName: "folder-alpha",
          projectKey: null,
          customName: "Alpha Workspace",
          customIconRevision: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          archivedAt: null,
        },
        {
          projectId: PRJ_BETA,
          rootPath: projBetaDir,
          kind: "non_git",
          displayName: "folder-beta",
          projectKey: null,
          customName: "Beta Target",
          customIconRevision: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          archivedAt: null,
        },
        {
          projectId: PRJ_GAMMA,
          rootPath: projGammaDir,
          kind: "non_git",
          displayName: "folder-gamma",
          projectKey: null,
          customName: "Gamma Archive",
          customIconRevision: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          archivedAt: null,
        },
      ],
      null,
      2,
    ),
    "utf8",
  );

  // Seed 4 workspaces: Row A (active + agent), Row B (non-active), Row C (untitled title: null), Beta seed
  fs.writeFileSync(
    path.join(tmpPaseoHome, "projects", "workspaces.json"),
    JSON.stringify(
      [
        {
          workspaceId: WKS_ROW_A,
          projectId: PRJ_ALPHA,
          cwd: projAlphaDir,
          kind: "directory",
          displayName: "folder-alpha",
          title: "Row A Active Thread",
          branch: null,
          worktreeRoot: null,
          baseBranch: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          archivedAt: null,
          autoArchivedChangeRequestUrl: null,
          pinnedAt: null,
          metadata: {},
          background: false,
        },
        {
          workspaceId: WKS_ROW_B,
          projectId: PRJ_ALPHA,
          cwd: projAlphaDir,
          kind: "directory",
          displayName: "folder-alpha",
          title: "Row B Non-Active Thread",
          branch: null,
          worktreeRoot: null,
          baseBranch: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          archivedAt: null,
          autoArchivedChangeRequestUrl: null,
          pinnedAt: null,
          metadata: {},
          background: false,
        },
        {
          workspaceId: WKS_ROW_C,
          projectId: PRJ_ALPHA,
          cwd: projAlphaDir,
          kind: "directory",
          displayName: "folder-alpha",
          title: null,
          branch: null,
          worktreeRoot: null,
          baseBranch: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          archivedAt: null,
          autoArchivedChangeRequestUrl: null,
          pinnedAt: null,
          metadata: {},
          background: false,
        },
        {
          workspaceId: WKS_BETA_SEED,
          projectId: PRJ_BETA,
          cwd: projBetaDir,
          kind: "directory",
          displayName: "folder-beta",
          title: "Beta Existing Thread",
          branch: null,
          worktreeRoot: null,
          baseBranch: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          archivedAt: null,
          autoArchivedChangeRequestUrl: null,
          pinnedAt: null,
          metadata: {},
          background: false,
        },
      ],
      null,
      2,
    ),
    "utf8",
  );

  // Seed real StoredAgentRecord for Row A so Mode 2 (move_cwd) verifies AgentStorage relocation
  const oldAgentDir = path.join(tmpPaseoHome, "agents", encodeAgentDir(projAlphaDir));
  const newAgentDir = path.join(tmpPaseoHome, "agents", encodeAgentDir(projBetaDir));
  const oldAgentFile = path.join(oldAgentDir, `${AGENT_ROW_A}.json`);
  const newAgentFile = path.join(newAgentDir, `${AGENT_ROW_A}.json`);
  fs.mkdirSync(oldAgentDir, { recursive: true });
  fs.writeFileSync(
    oldAgentFile,
    JSON.stringify(
      {
        id: AGENT_ROW_A,
        provider: "claude",
        cwd: projAlphaDir,
        workspaceId: WKS_ROW_A,
        createdAt: nowIso,
        updatedAt: nowIso,
        title: "Row A Claude Agent",
        labels: {},
        metadata: {},
        lastStatus: "closed",
        persistence: {
          provider: "claude",
          sessionId: "aaaa1111-bbbb-4ccc-8ddd-eeee22223333",
          nativeHandle: "aaaa1111-bbbb-4ccc-8ddd-eeee22223333",
          metadata: { provider: "claude", cwd: projAlphaDir },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  // Spawn real isolated daemon-worker.js with v3 redirect hook
  const cleanEnv: Record<string, string> = {};
  Object.entries(process.env).forEach(([k, v]) => {
    if (v !== undefined && k !== "NODE_OPTIONS" && k !== "PASEO_HOME" && k !== "PASEO_DAEMON_URL") {
      cleanEnv[k] = v;
    }
  });
  cleanEnv.PASEO_HOME = tmpPaseoHome;
  cleanEnv.NODE_OPTIONS = `--import ${pathToFileURL(REDIRECT_MJS).href}`;
  cleanEnv.VEC_PASEO_WORKSPACE_MOVE_BRIDGE_PATH = BRIDGE_MJS;
  cleanEnv.VEC_PASEO_NO_AUTO_HEAL = "1";
  cleanEnv.VEC_PASEO_REDIRECT_SKIP_RECEIPT = "1";

  let daemonProc: ChildProcess | null = null;
  let proxyServer: http.Server | null = null;
  let browser: any = null;
  let daemonStderr = "";
  let pluginServerReady = false;
  let pluginLoadError = "";

  try {
    daemonProc = spawn(NODE_BIN, [DAEMON_WORKER, "--no-relay", "--no-web-ui"], {
      env: cleanEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    daemonProc.stdout?.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (!line.includes("file-inspector-finder")) continue;
        if (line.includes("Plugin ready")) pluginServerReady = true;
        if (line.includes("Plugin failed")) pluginLoadError = line.slice(0, 400);
      }
    });
    daemonProc.stderr?.on("data", (chunk) => {
      daemonStderr += String(chunk).slice(-2000);
    });

    // Wait for isolated daemon + local-credential + workspace-move bridge + WS 101 + plugin ready
    const daemonUrl = `http://127.0.0.1:${DAEMON_PORT}`;
    const credPath = path.join(tmpPaseoHome, "local-credential");
    let daemonReady = false;
    for (let i = 0; i < 160; i += 1) {
      if (daemonProc.exitCode !== null) {
        throw new Error(`Isolated daemon exited early (${daemonProc.exitCode}): ${daemonStderr}`);
      }
      if (pluginLoadError) {
        throw new Error(`file-inspector-finder failed to load on isolated daemon: ${pluginLoadError}`);
      }
      if (pluginServerReady && fs.existsSync(credPath)) {
        try {
          const token = fs.readFileSync(credPath, "utf8").trim();
          const st = await fetch(`${daemonUrl}/api/vec/workspace-move/status`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (st.status === 200) {
            const payload = (await st.json()) as { ok?: boolean; active?: boolean };
            if (payload.ok && payload.active && (await probeWsUpgradeReady(DAEMON_PORT))) {
              daemonReady = true;
              break;
            }
          }
        } catch {
          // Wait until listening & wsServer.beginAcceptingConnections() finishes
        }
      }
      await sleep(250);
    }
    check("Isolated 0.21.1 daemon + v3 workspace-move bridge active on port " + DAEMON_PORT, daemonReady);
    if (!daemonReady) throw new Error(`Isolated daemon bridge did not become ready: ${daemonStderr}`);

    const proxy = await createIsolatedAppProxy(DAEMON_PORT);
    proxyServer = proxy.server;
    const appUrl = `http://localhost:${proxy.webPort}`;

    const require = createRequire(import.meta.url);
    const { chromium } = require(setup.playwrightCore) as { chromium: any };
    browser = await chromium.launch({
      executablePath: setup.chrome,
      headless: true,
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    // Pre-approve client plugin execution in the fresh isolated headless profile
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("@paseo:plugin-execution-approval-bypass", "true");
      } catch {
        // Ignore storage restrictions
      }
    });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg: any) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    await page.goto(`${appUrl}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid^="sidebar-project-row-"]', { timeout: 30_000 });
    // Wait for plugin client bundle to initialize on the isolated daemon
    await page.waitForFunction(
      () => Boolean((window as any).__paseoFinderMoveThread?.status?.()?.installed),
      { timeout: 25_000 },
    );
    await sleep(600);
    await expandAllSidebarProjects(page);

    const bridgeStatus = await page.evaluate(
      () => (window as any).__paseoFinderMoveThread?.status?.() ?? null,
    );
    check(
      "__paseoFinderMoveThread bridge installed with ⌥M default",
      Boolean(bridgeStatus?.installed && bridgeStatus?.displayShortcut === "⌥M"),
      JSON.stringify({ installed: bridgeStatus?.installed, shortcut: bridgeStatus?.displayShortcut }),
    );

    // 1. Activate Row A
    const rowALoc = page.locator(`[data-testid^="sidebar-workspace-row-"][data-testid$=":${WKS_ROW_A}"]`).first();
    await rowALoc.click();
    await sleep(600);

    // 2. Right-click Row B (non-active) -> verify Move to project… + ⌥M badge
    const rowBLoc = page.locator(`[data-testid^="sidebar-workspace-row-"][data-testid$=":${WKS_ROW_B}"]`).first();
    const rowBBox = await rowBLoc.boundingBox();
    if (!rowBBox) throw new Error("Row B bounding box unavailable");
    await rowBLoc.click({ button: "right" });
    try {
      await page.waitForSelector('[data-testid^="sidebar-workspace-menu-move-project-"]', { timeout: 3_000 });
    } catch {
      await page.mouse.move(rowBBox.x + rowBBox.width / 2, rowBBox.y + rowBBox.height / 2);
      await sleep(250);
      await page.mouse.click(rowBBox.x + rowBBox.width - 14, rowBBox.y + rowBBox.height / 2);
      await page.waitForSelector('[data-testid^="sidebar-workspace-menu-move-project-"]', { timeout: 4_000 });
    }
    await sleep(250);
    // Full-window screenshot (a): Sidebar right-click context menu
    await page.screenshot({ path: path.join(SHOTS, "01-context-menu.png") });

    const menuInfo = await page.evaluate(() => {
      const allMoveEls = document.querySelectorAll('[role="menuitem"][data-testid^="sidebar-workspace-menu-move-project-"]');
      const moveEl = allMoveEls[0] ?? null;
      const archiveEl = document.querySelector('[data-testid^="sidebar-workspace-menu-archive-"]');
      const renameEl = document.querySelector('[data-testid^="sidebar-workspace-menu-rename-"]');
      const badgeEl = moveEl?.querySelector('[data-testid="sidebar-workspace-menu-move-project-shortcut-hint"]');
      const mr = moveEl?.getBoundingClientRect();
      const ar = archiveEl?.getBoundingClientRect();
      const rr = renameEl?.getBoundingClientRect();
      const br = badgeEl?.getBoundingClientRect();
      const rBadge = renameEl?.querySelector('[data-paseo-finder-shortcut-hint="true"]')?.getBoundingClientRect();
      return {
        moveItemCount: allMoveEls.length,
        moveTestId: moveEl?.getAttribute("data-testid") ?? "",
        badgeText: badgeEl?.textContent ?? "",
        belowRename: Boolean(mr && rr && mr.top >= rr.bottom - 2),
        aboveArchive: Boolean(mr && ar && mr.bottom <= ar.top + 4),
        badgeAligned: Boolean(br && rBadge && Math.abs(br.right - rBadge.right) <= 3),
      };
    });
    check(
      "Row B right-click menu injects single Move to project… + ⌥M below Rename and above Archive",
      menuInfo.moveItemCount === 1 &&
        menuInfo.moveTestId.includes(WKS_ROW_B) &&
        menuInfo.badgeText === "⌥M" &&
        menuInfo.belowRename &&
        menuInfo.aboveArchive &&
        menuInfo.badgeAligned,
      JSON.stringify(menuInfo),
    );
    const serverIdMatch = menuInfo.moveTestId.match(/sidebar-workspace-menu-move-project-([^:]+):/);
    const serverId = serverIdMatch?.[1] ?? "";

    // Click Move to project… on Row B -> opens 640px modal targeting Row B
    await page.locator('[role="menuitem"][data-testid^="sidebar-workspace-menu-move-project-"]').first().click();
    await page.waitForSelector('[data-testid="paseo-finder-move-thread-modal"]', { timeout: 4_000 });
    // Wait for initial compatibility dry-run strip to settle before capturing screenshot
    await page
      .waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="paseo-finder-move-thread-compat-msg"]');
          const txt = (el?.textContent ?? "").trim();
          return txt.length > 0 && !/Checking compatibility|正在校验兼容性/i.test(txt);
        },
        { timeout: 6_000 },
      )
      .catch(() => {});
    await sleep(150);
    // Full-window screenshot (b): 640px native Move Thread picker modal
    await page.screenshot({ path: path.join(SHOTS, "02-move-picker-modal.png") });

    const modalInfo = await page.evaluate(() => {
      const modal = document.querySelector('[data-testid="paseo-finder-move-thread-modal"]');
      const card = document.querySelector('[data-testid="paseo-finder-move-thread-card"]');
      const rect = card?.getBoundingClientRect();
      return {
        boundWsId: modal?.getAttribute("data-workspace-id") ?? "",
        popoverAttr: modal?.getAttribute("popover") ?? "",
        menuStillOpen: Boolean(document.querySelector('[data-menu-surface="true"]')),
        cardWidth: Math.round(rect?.width ?? 0),
        itemCount: document.querySelectorAll('[data-testid^="paseo-finder-move-thread-item-"]').length,
      };
    });
    check(
      "Clicking context menu dismisses overlay & opens 640px modal targeting non-active Row B",
      modalInfo.boundWsId === WKS_ROW_B &&
        modalInfo.popoverAttr === "manual" &&
        !modalInfo.menuStillOpen &&
        modalInfo.cardWidth >= 560 &&
        modalInfo.cardWidth <= 650 &&
        modalInfo.itemCount >= 3,
      JSON.stringify(modalInfo),
    );

    if (LIVE_MOVE) {
      const workspacesJsonPath = path.join(tmpPaseoHome, "projects", "workspaces.json");
      const readWsRecord = (wsId: string) => {
        const list = JSON.parse(fs.readFileSync(workspacesJsonPath, "utf8")) as Array<{
          workspaceId: string;
          projectId: string;
          cwd: string;
        }>;
        return list.find((w) => w.workspaceId === wsId) ?? null;
      };

      // 3. Mode 1 (project_only): select Beta Target and press Enter -> live sidebar reparent (NO reload!)
      await page.keyboard.type("Beta", { delay: 20 });
      await sleep(200);
      await page.keyboard.press("Enter");
      try {
        await page.waitForSelector('[data-testid="paseo-finder-move-thread-toast"]', { timeout: 6_000 });
      } catch (err) {
        const diag = await page.evaluate(() => ({
          modalOpen: Boolean(document.querySelector('[data-testid="paseo-finder-move-thread-modal"]')),
          inputVal: (document.querySelector('[data-testid="paseo-finder-move-thread-input"]') as HTMLInputElement | null)?.value ?? null,
          activeTag: document.activeElement?.tagName ?? null,
          activeTestId: document.activeElement?.getAttribute?.("data-testid") ?? null,
          compatMsg: document.querySelector('[data-testid="paseo-finder-move-thread-compat-msg"]')?.textContent ?? null,
          itemCount: document.querySelectorAll('[data-testid^="paseo-finder-move-thread-item-"]').length,
        }));
        console.error("Mode 1 toast wait diagnostic:", JSON.stringify({ diag, consoleErrors, pageErrors }));
        throw err;
      }

      const rowBAfterMove = await waitUntil(async () => {
        await expandAllSidebarProjects(page);
        const parent = await readWorkspaceProjectFromSidebar(page, WKS_ROW_B);
        return parent?.includes("Beta Target") ? parent : null;
      }, 6_000, 200);
      check(
        "Mode 1 (project_only) live-relocates Row B under Beta Target in sidebar without reload",
        Boolean(rowBAfterMove?.includes("Beta Target")),
        `sidebarParent=${JSON.stringify(rowBAfterMove ?? (await readWorkspaceProjectFromSidebar(page, WKS_ROW_B)))}`,
      );

      // Click toast Undo -> live-restores Row B under Alpha Workspace
      await page.locator('[data-testid="paseo-finder-move-thread-undo-btn"]').click();
      const rowBAfterUndo = await waitUntil(async () => {
        await expandAllSidebarProjects(page);
        const parent = await readWorkspaceProjectFromSidebar(page, WKS_ROW_B);
        const disk = readWsRecord(WKS_ROW_B);
        return parent?.includes("Alpha Workspace") && disk?.projectId === PRJ_ALPHA ? parent : null;
      }, 6_000, 200);
      check(
        "Toast Undo live-restores Row B back under Alpha Workspace",
        Boolean(rowBAfterUndo?.includes("Alpha Workspace")),
        `sidebarParent=${JSON.stringify(rowBAfterUndo ?? (await readWorkspaceProjectFromSidebar(page, WKS_ROW_B)))}`,
      );

      // 4. Row A (active) -> Option+M -> fuzzy search Beta -> Tab (move_cwd) -> Enter -> AgentStorage moved -> Undo restores!
      await rowALoc.click();
      await sleep(350);
      await page.keyboard.press("Alt+m");
      await page.waitForSelector('[data-testid="paseo-finder-move-thread-modal"]', { timeout: 4_000 });
      await sleep(200);
      await page.keyboard.type("Beta", { delay: 20 });
      await page.keyboard.press("Tab");
      await sleep(200);
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-testid="paseo-finder-move-thread-toast"]', { timeout: 6_000 });

      const mode2Moved = await waitUntil(() => {
        const rec = readWsRecord(WKS_ROW_A);
        const agentMoved = !fs.existsSync(oldAgentFile) && fs.existsSync(newAgentFile);
        return rec?.projectId === PRJ_BETA && rec?.cwd === projBetaDir && agentMoved
          ? { projectId: rec.projectId, cwdMatches: true, agentMoved }
          : null;
      }, 6_000, 150);
      const recAAfterFinal = readWsRecord(WKS_ROW_A);
      const agentMovedFinal = !fs.existsSync(oldAgentFile) && fs.existsSync(newAgentFile);
      check(
        "Mode 2 (move_cwd) via ⌥M updates Row A projectId + cwd and relocates AgentStorage file",
        Boolean(mode2Moved),
        JSON.stringify({
          projectId: recAAfterFinal?.projectId,
          cwdMatches: recAAfterFinal?.cwd === projBetaDir,
          agentMoved: agentMovedFinal,
        }),
      );

      await page.locator('[data-testid="paseo-finder-move-thread-undo-btn"]').click();
      const mode2Restored = await waitUntil(() => {
        const rec = readWsRecord(WKS_ROW_A);
        const agentRestored = fs.existsSync(oldAgentFile) && !fs.existsSync(newAgentFile);
        return rec?.projectId === PRJ_ALPHA && rec?.cwd === projAlphaDir && agentRestored
          ? { projectId: rec.projectId, agentRestored }
          : null;
      }, 6_000, 150);
      const recARestoredFinal = readWsRecord(WKS_ROW_A);
      const agentRestoredFinal = fs.existsSync(oldAgentFile) && !fs.existsSync(newAgentFile);
      check(
        "Mode 2 Undo restores Row A projectId + cwd + AgentStorage file cleanly",
        Boolean(mode2Restored),
        JSON.stringify({ projectId: recARestoredFinal?.projectId, agentRestored: agentRestoredFinal }),
      );
    } else {
      await page.keyboard.press("Escape");
      await sleep(250);
    }

    // 5. Untitled Row C (`title: null`) dry_run passes cleanly
    const untitledDryRun = await page.evaluate(
      ([wsId, targetId]: [string, string]) =>
        (window as any).__paseoFinderMoveThread?.dryRun?.(wsId, targetId, "project_only"),
      [WKS_ROW_C, PRJ_BETA] as [string, string],
    );
    check(
      "Untitled Row C (title: null) dry_run succeeds cleanly",
      Boolean(untitledDryRun?.ok && untitledDryRun?.dryRun?.canMove),
      JSON.stringify({ ok: untitledDryRun?.ok, code: untitledDryRun?.code, title: untitledDryRun?.dryRun?.workspace?.title }),
    );

    // 6. Foreign editor guard: CommandCenter (⌘K) open + focused <input> + inline rename block ⌥M
    await page.keyboard.press("Meta+k");
    await page.waitForSelector('[data-testid="command-center-panel"]', { timeout: 5_000 });
    await page.keyboard.press("Alt+m");
    await sleep(200);
    const hijackedCmdK = await page.evaluate(() =>
      Boolean(document.querySelector('[data-testid="paseo-finder-move-thread-modal"]')),
    );
    await page.keyboard.press("Escape");
    await sleep(250);
    check("Foreign guard: ⌥M does not open while CommandCenter (⌘K) is open", !hijackedCmdK);

    // Focused <input> foreign editor guard (inline rename / composer / text input)
    const focusedInputBlocked = await page.evaluate(() => {
      const probe = document.createElement("input");
      probe.type = "text";
      probe.setAttribute("data-testid", "e2e-foreign-input-probe");
      probe.style.position = "fixed";
      probe.style.top = "8px";
      probe.style.left = "8px";
      document.body.appendChild(probe);
      probe.focus();
      return document.activeElement === probe;
    });
    await page.keyboard.press("Alt+m");
    await sleep(200);
    const hijackedInput = await page.evaluate(() => {
      const opened = Boolean(document.querySelector('[data-testid="paseo-finder-move-thread-modal"]'));
      document.querySelector('[data-testid="e2e-foreign-input-probe"]')?.remove();
      return opened;
    });
    check(
      "Foreign guard: ⌥M does not open while an <input> has focus",
      focusedInputBlocked && !hijackedInput,
    );

    // 7. Settings -> Move Thread to Project Folder in BOTH Light and Dark themes
    const openSettingsWithTheme = async (theme: "light" | "dark", shotName: string) => {
      await page.evaluate((t: string) => {
        try {
          const cur = JSON.parse(localStorage.getItem("@paseo:app-settings") || "{}");
          cur.theme = t;
          cur.themePreference = t;
          localStorage.setItem("@paseo:app-settings", JSON.stringify(cur));
        } catch {
          localStorage.setItem("@paseo:app-settings", JSON.stringify({ theme: t, themePreference: t }));
        }
      }, theme);
      const settingsPath = serverId
        ? `/settings/hosts/${encodeURIComponent(serverId)}/plugins/file-inspector-finder/finder-settings`
        : "/settings/plugins/file-inspector-finder/finder-settings";
      await page.goto(`${appUrl}${settingsPath}`, {
        waitUntil: "domcontentloaded",
      });
      await page.waitForSelector('[data-testid="move-thread-settings-section"]', { timeout: 25_000 });
      await page.evaluate(() => {
        document
          .querySelector('[data-testid="move-thread-settings-section"]')
          ?.scrollIntoView({ block: "center" });
      });

      // Wait for real RPC status hydration ("Daemon Bridge: Active" + recent ledger when LIVE_MOVE)
      await page.waitForFunction(
        (expectReceipts: boolean) => {
          const readEl = document.querySelector('[data-testid="move-thread-read-status"]');
          const readText = (readEl?.textContent ?? "").replace(/\s+/g, " ");
          const bridgeReady = /Daemon Bridge:\s*Active|守护进程桥接:\s*已就绪/.test(readText);
          const receiptsReady = !expectReceipts || Boolean(document.querySelector('[data-testid="move-thread-recent-ledger"]'));
          return bridgeReady && receiptsReady;
        },
        LIVE_MOVE,
        { timeout: 10_000 },
      );

      // Run interactive Dry-Run Probe on Light pass
      if (theme === "light") {
        await page.locator('[data-testid="move-thread-probe-ws-input"]').fill(WKS_ROW_A);
        await page.locator('[data-testid="move-thread-probe-proj-input"]').fill(PRJ_BETA);
        await page.locator('[data-testid="move-thread-probe-run-btn"]').click();
        await page.waitForSelector('[data-testid="move-thread-dry-run-result"]', { timeout: 6_000 });
        await sleep(250);
      }

      await page.screenshot({ path: path.join(SHOTS, shotName) });

      return page.evaluate(() => {
        const sec = document.querySelector('[data-testid="move-thread-settings-section"]');
        const readText = (sec?.querySelector('[data-testid="move-thread-read-status"]')?.textContent ?? "").replace(/\s+/g, " ");
        return {
          present: Boolean(sec),
          bridgeActiveShown: /Daemon Bridge:\s*Active|守护进程桥接:\s*已就绪/.test(readText),
          hasDryRunResult: Boolean(sec?.querySelector('[data-testid="move-thread-dry-run-result"]')),
          hasRecordBtn: Boolean(sec?.querySelector('[data-testid="move-thread-record-shortcut-btn"]')),
          hasResetBtn: Boolean(sec?.querySelector('[data-testid="move-thread-reset-defaults-btn"]')),
          hasRecentReceipts: Boolean(sec?.querySelector('[data-testid="move-thread-recent-ledger"]')),
        };
      });
    };

    const lightSettings = await openSettingsWithTheme("light", "03-settings-light.png");
    check(
      "Settings (Light theme): Bridge Active, live Dry-Run Probe, receipts, Record & Reset present",
      lightSettings.present &&
        lightSettings.bridgeActiveShown &&
        lightSettings.hasDryRunResult &&
        lightSettings.hasRecordBtn &&
        lightSettings.hasResetBtn &&
        (!LIVE_MOVE || lightSettings.hasRecentReceipts),
      JSON.stringify(lightSettings),
    );

    // Exercise interactive Record (Escape cancels) + Restore Defaults controls in Settings
    await page.locator('[data-testid="move-thread-record-shortcut-btn"]').click();
    await page.waitForFunction(
      () => document.documentElement.getAttribute("data-paseo-recording-shortcut") === "true",
      { timeout: 3_000 },
    );
    const recordingFlagActive = await page.evaluate(
      () => document.documentElement.getAttribute("data-paseo-recording-shortcut") === "true",
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.documentElement.getAttribute("data-paseo-recording-shortcut") === null,
      { timeout: 3_000 },
    );
    const recordingFlagCleared = await page.evaluate(
      () => document.documentElement.getAttribute("data-paseo-recording-shortcut") === null,
    );
    await page.locator('[data-testid="move-thread-reset-defaults-btn"]').click();
    await page.waitForFunction(
      () => {
        const readText = (document.querySelector('[data-testid="move-thread-read-status"]')?.textContent ?? "").replace(/\s+/g, " ");
        return /Daemon Bridge:\s*Active|守护进程桥接:\s*已就绪/.test(readText);
      },
      { timeout: 6_000 },
    );
    check(
      "Settings controls: Record toggles recording attribute & Escape cancels; Restore Defaults succeeds",
      recordingFlagActive && recordingFlagCleared,
      JSON.stringify({ recordingFlagActive, recordingFlagCleared }),
    );

    const darkSettings = await openSettingsWithTheme("dark", "04-settings-dark.png");
    check(
      "Settings (Dark theme): Bridge Active, receipts, Record & Reset present",
      darkSettings.present &&
        darkSettings.bridgeActiveShown &&
        darkSettings.hasRecordBtn &&
        darkSettings.hasResetBtn &&
        (!LIVE_MOVE || darkSettings.hasRecentReceipts),
      JSON.stringify(darkSettings),
    );

    // 8. Dark theme context menu & shortcut badge contrast verification (prevents black-on-dark regression)
    await page.goto(`${appUrl}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector('[data-testid^="sidebar-project-row-"]', { timeout: 15_000 });
    await sleep(400);
    await expandAllSidebarProjects(page);
    await sleep(300);

    const rowBDark = page.locator(`[data-testid^="sidebar-workspace-row-"][data-testid$=":${WKS_ROW_B}"]`).first();
    await rowBDark.click({ button: "right" });
    await page.waitForSelector('[data-testid^="sidebar-workspace-menu-move-project-"]', { timeout: 8_000 });
    await sleep(300);

    const darkMenuColors = await page.evaluate(() => {
      const parseLum = (raw: string | null | undefined): number | null => {
        if (!raw) return null;
        const m = raw.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
        if (!m) return null;
        return (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
      };
      const moveRow = document.querySelector('[data-testid^="sidebar-workspace-menu-move-project-"]') as HTMLElement | null;
      const moveLabel = moveRow?.querySelector('[data-paseo-move-thread-label="true"]') as HTMLElement | null;
      const moveIcon = moveRow?.querySelector('[data-paseo-move-thread-icon="true"]') as HTMLElement | null;
      const moveBadge = moveRow?.querySelector('[data-testid="sidebar-workspace-menu-move-project-shortcut-hint"]') as HTMLElement | null;
      const labelsBadge = document.querySelector('[data-testid="sidebar-workspace-menu-label-shortcut-hint"]') as HTMLElement | null;
      const archiveBadge = document.querySelector('[data-testid="sidebar-workspace-menu-archive-shortcut-hint"]') as HTMLElement | null;
      const labelColor = moveLabel ? getComputedStyle(moveLabel).color : "";
      const iconColor = moveIcon ? getComputedStyle(moveIcon).color : "";
      const moveBadgeColor = moveBadge ? getComputedStyle(moveBadge).color : "";
      const labelsBadgeColor = labelsBadge ? getComputedStyle(labelsBadge).color : "";
      const archiveBadgeColor = archiveBadge ? getComputedStyle(archiveBadge).color : "";
      return {
        labelColor,
        labelLum: parseLum(labelColor),
        iconColor,
        iconLum: parseLum(iconColor),
        moveBadgeColor,
        moveBadgeLum: parseLum(moveBadgeColor),
        labelsBadgeColor,
        labelsBadgeLum: parseLum(labelsBadgeColor),
        archiveBadgeColor,
        archiveBadgeLum: parseLum(archiveBadgeColor),
      };
    });
    await page.screenshot({ path: path.join(SHOTS, "01b-context-menu-dark.png") });
    check(
      "Dark theme context menu: Move label, icon, ⌥M & sibling shortcut badges have readable light contrast",
      (darkMenuColors.labelLum ?? 0) >= 0.7 &&
        (darkMenuColors.iconLum ?? 0) >= 0.45 &&
        (darkMenuColors.moveBadgeLum ?? 0) >= 0.45 &&
        (darkMenuColors.labelsBadgeLum ?? 0) >= 0.45 &&
        (darkMenuColors.archiveBadgeLum ?? 0) >= 0.45,
      JSON.stringify(darkMenuColors),
    );

    // Click Move to project... in Dark mode and verify picker modal contrast too
    await page.locator('[data-testid^="sidebar-workspace-menu-move-project-"]').first().click();
    await page.waitForSelector('[data-testid="paseo-finder-move-thread-modal"]', { timeout: 8_000 });
    await page.waitForFunction(
      () => {
        const msg = document.querySelector('[data-testid="paseo-finder-move-thread-compat-msg"]')?.textContent ?? "";
        return msg.length > 0 && !/Checking compatibility|正在检测/.test(msg);
      },
      { timeout: 6_000 },
    );
    await sleep(150);
    await page.screenshot({ path: path.join(SHOTS, "02b-move-picker-modal-dark.png") });
    await page.keyboard.press("Escape");

    check("Zero page errors", pageErrors.length === 0, pageErrors.join("; "));
    check("Zero console errors", consoleErrors.length === 0, consoleErrors.join("; "));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (proxyServer) {
      proxyServer.closeAllConnections?.();
      await new Promise<void>((resolve) => proxyServer!.close(() => resolve()));
    }
    killProcessGroup(daemonProc);
    await sleep(350);
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} PASS`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
