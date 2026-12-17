/**
 * Real-Chromium two-copy shortcut & E17 double-click E2E verification (T-196 E16 rev 2 + E17).
 *
 * Bundles the real `index.client.tsx` (`createOwnerWorkspaceSaver`) + `client/web.ts` of:
 *   - target tree (default: this repo, override with `--target <dir>` for mutant testing)
 *   - legacy 900c50c tree (default: `../legacy-900c50c` or `PASEO_LEGACY_900C50C_DIR`)
 *   - baseline tree (default: `../w5-round4-snapshot` or `PASEO_BASELINE_DIR`)
 *
 * Evaluates each bundle inside real Chromium via Paseo 0.21.3's `//# sourceURL=paseo-plugin://<serverId>/...`
 * loader and drives real Playwright keyboard presses (`page.keyboard.press`) and mouse double-clicks
 * (`page.mouse.dblclick`) so browser focus/blur timing and React microtask menu close races (K1, K4, E17)
 * are tested faithfully.
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/shortcut-two-copies-e2e.mts [--target <dir>] [--legacy <dir>] [--baseline <dir>] [--json <out.json>]
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { findChrome, findPlaywrightCore } from "./paseo-harness.mts";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx < 0 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

const TARGET_DIR = path.resolve(argValue("--target") ?? PLUGIN_ROOT);
const LEGACY_DIR = path.resolve(
  argValue("--legacy") ??
    process.env.PASEO_LEGACY_900C50C_DIR ??
    path.resolve(PLUGIN_ROOT, "..", "legacy-900c50c"),
);
const BASELINE_DIR = path.resolve(
  argValue("--baseline") ??
    process.env.PASEO_BASELINE_DIR ??
    path.resolve(PLUGIN_ROOT, "..", "w5-round4-snapshot"),
);
const JSON_OUT = argValue("--json");

function findEsbuild(): { build: (opts: Record<string, unknown>) => Promise<{ outputFiles: Array<{ text: string }> }> } {
  const candidates = [
    process.env.PASEO_ESBUILD_PATH,
    "/Applications/Paseo.app/Contents/Resources/app.asar.unpacked/node_modules/esbuild/package.json",
    path.join(TARGET_DIR, "node_modules", "esbuild", "package.json"),
  ].filter((p): p is string => Boolean(p));
  for (const pkgPath of candidates) {
    if (fs.existsSync(pkgPath)) {
      const req = createRequire(pkgPath);
      return req("./lib/main.js");
    }
  }
  throw new Error("esbuild not found (install esbuild or set PASEO_ESBUILD_PATH)");
}

function findHeadlessChromium(): string {
  if (process.env.PASEO_PROBE_CHROME && fs.existsSync(process.env.PASEO_PROBE_CHROME)) {
    return process.env.PASEO_PROBE_CHROME;
  }
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (fs.existsSync(cache)) {
    const shells = fs
      .readdirSync(cache)
      .filter((d) => /^chromium_headless_shell-\d+$/.test(d))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const dir of shells) {
      for (const sub of [
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
        "chrome-linux/headless_shell",
      ]) {
        const exe = path.join(cache, dir, sub);
        if (fs.existsSync(exe)) return exe;
      }
    }
  }
  const full = findChrome();
  if (full) return full;
  throw new Error("Chromium executable not found (set PASEO_PROBE_CHROME)");
}

interface BuiltBundles {
  target: string;
  legacy: string;
  baseline: string | null;
}

async function buildBundleForTree(
  esbuild: ReturnType<typeof findEsbuild>,
  treeDir: string,
  includeIndexAndLeader: boolean,
): Promise<string> {
  const entryLines = [
    `export * as web from ${JSON.stringify(path.join(treeDir, "client", "web"))};`,
  ];
  if (includeIndexAndLeader) {
    entryLines.push(
      `export * as leader from ${JSON.stringify(path.join(treeDir, "client", "window-leader"))};`,
      `export { createOwnerWorkspaceSaver } from ${JSON.stringify(path.join(treeDir, "index.client.tsx"))};`,
    );
  }
  const res = await esbuild.build({
    stdin: {
      contents: entryLines.join("\n"),
      resolveDir: treeDir,
      loader: "ts",
    },
    nodePaths: [path.join(TARGET_DIR, "node_modules")],
    plugins: [
      {
        name: "browser-e2e-stubs",
        setup(b: {
          onResolve: (
            opts: { filter: RegExp },
            cb: (args: { path: string }) => { path: string; namespace: string },
          ) => void;
          onLoad: (
            opts: { filter: RegExp; namespace: string },
            cb: (args: { path: string }) => { contents: string; loader: string },
          ) => void;
        }) {
          b.onResolve(
            { filter: /^(react-native|@getpaseo\/.*|@tanstack\/.*|react|react\/jsx-runtime|katex|node:.*)$/ },
            (a) => ({ path: a.path, namespace: "stub" }),
          );
          b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => {
            if (a.path === "@getpaseo/plugin/client") {
              return {
                loader: "js",
                contents: `
                  const anyProxy = new Proxy(function(){}, {
                    get: (_t, k) => k === Symbol.toPrimitive ? () => '' : k === 'then' || k === Symbol.iterator ? undefined : anyProxy,
                    apply: () => anyProxy,
                    construct: () => anyProxy,
                  });
                  module.exports = Object.create(new Proxy({}, {
                    get: (_t, k) => {
                      if (k === '__esModule') return false;
                      if (k === 'getPaseoClient') return (serverId) => globalThis.__mockGetPaseoClient(serverId);
                      return anyProxy;
                    },
                  }));
                `,
              };
            }
            return {
              loader: "js",
              contents: `
                const anyProxy = new Proxy(function(){}, {
                  get: (_t, k) => k === Symbol.toPrimitive ? () => '' : k === 'then' || k === Symbol.iterator ? undefined : anyProxy,
                  apply: () => anyProxy,
                  construct: () => anyProxy,
                });
                module.exports = Object.create(new Proxy({}, {
                  get: (_t, k) => {
                    if (k === '__esModule') return false;
                    if (k === 'Platform') return { OS: 'web' };
                    if (k === 'defineRpc') return (spec) => spec;
                    return anyProxy;
                  },
                }));
              `,
            };
          });
        },
      },
    ],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "__m",
    platform: "browser",
    target: "es2022",
    logLevel: "error",
  });
  return `(function(Function){${res.outputFiles[0].text}\nreturn __m;})`;
}

async function buildAllBundles(): Promise<BuiltBundles> {
  const esbuild = findEsbuild();
  assert.ok(fs.existsSync(path.join(TARGET_DIR, "client", "web.ts")), `Missing target tree: ${TARGET_DIR}`);
  assert.ok(fs.existsSync(path.join(LEGACY_DIR, "client", "web.ts")), `Missing legacy tree: ${LEGACY_DIR}`);
  const target = await buildBundleForTree(esbuild, TARGET_DIR, true);
  const legacy = await buildBundleForTree(esbuild, LEGACY_DIR, false);
  const baseline = fs.existsSync(path.join(BASELINE_DIR, "client", "web.ts"))
    ? await buildBundleForTree(esbuild, BASELINE_DIR, false)
    : null;
  return { target, legacy, baseline };
}

const LOCAL_HOST = "srv_aaa";
const REMOTE_HOST = "srv_bbb";

interface HostMutationEvent {
  t: number;
  host: string;
  via: string;
  op: string;
  workspaceId: string;
  value: unknown;
}

interface PageLogEntry {
  t: number;
  copy: string;
  what: string;
  args: unknown[];
}

function browserPageSetup() {
  const W = window as unknown as Record<string, unknown> & {
    __log: PageLogEntry[];
    __mutations: HostMutationEvent[];
    __auditLogs: Array<{ t: number; host: string; target: string; resolvedPath: string; ok: boolean; message: string }>;
    __titleChanges: Array<{ t: number; el: string; text: string }>;
    __windowEscapes: number;
    __disconnectedHosts: Set<string>;
    __setTitleHook?: (
      hostId: string,
      wsId: string,
      title: string | null,
      defaultRun: () => Promise<unknown>,
    ) => Promise<unknown>;
    __archiveHook?: (
      hostId: string,
      wsId: string,
      defaultRun: () => Promise<unknown>,
    ) => Promise<unknown>;
    sessions: Record<
      string,
      {
        isLocal?: boolean;
        workspaces: Map<string, { id: string; title: string; pinnedAt: string | null }>;
        agents: Map<string, unknown>;
      }
    >;
    __c: Map<number, { isInitialized: boolean; publicModule: { exports: Record<string, unknown> } }>;
    __paseoHostRuntimeStore: { controllers: Map<string, unknown> };
    __mockGetPaseoClient: (serverId: string) => unknown;
    __copies: Record<string, { m: unknown; dispose: () => void; leaderHandle?: { dispose: () => void } }>;
  };

  const t0 = performance.now();
  W.__log = [];
  W.__mutations = [];
  W.__auditLogs = [];
  W.__titleChanges = [];
  W.__windowEscapes = 0;
  W.__disconnectedHosts = new Set<string>();
  W.__copies = {};

  const log = (copy: string, what: string, ...args: unknown[]) => {
    W.__log.push({ t: Math.round(performance.now() - t0), copy, what, args });
  };
  W.L = log;

  const mkWs = (id: string, title: string, pinned = false): [string, { id: string; title: string; pinnedAt: string | null }] => [
    id,
    { id, title, pinnedAt: pinned ? "2026-12-15T00:00:00Z" : null },
  ];
  W.sessions = {
    srv_aaa: {
      isLocal: true,
      workspaces: new Map([mkWs("wks_a", "Alpha One"), mkWs("wks_c", "Gamma Three")]),
      agents: new Map(),
    },
    srv_bbb: {
      workspaces: new Map([mkWs("wks_b", "Beta Two")]),
      agents: new Map(),
    },
  };
  W.__c = new Map([
    [
      1,
      {
        isInitialized: true,
        publicModule: {
          exports: {
            useSessionStore: {
              getState: () => ({ sessions: W.sessions }),
            },
          },
        },
      },
    ],
  ]);

  const rowHtml = (key: string, title: string) =>
    `<div data-testid="sidebar-workspace-row-${key}" role="button" tabindex="0" style="height:32px;width:240px;cursor:pointer;display:flex;align-items:center"><div data-testid="sidebar-workspace-title-${key}" style="width:200px;height:20px;line-height:20px">${title}</div></div>`;

  document.body.innerHTML =
    `<div data-testid="sidebar-content" id="sb" style="width:260px;height:500px;position:absolute;left:0;top:0">` +
    `${rowHtml("srv_aaa:wks_a", "Alpha One")}${rowHtml("srv_aaa:wks_c", "Gamma Three")}${rowHtml("srv_bbb:wks_b", "Beta Two")}</div>` +
    `<div style="position:absolute;left:300px;top:0;width:600px;height:500px"><div data-testid="workspace-header-title" id="hdr" style="width:300px;height:24px;line-height:24px">Alpha One</div></div>`;

  W.addWorkspaceRow = (hostId: string, wsId: string, title: string, pinned = false) => {
    const sess = W.sessions[hostId];
    if (sess) {
      sess.workspaces.set(wsId, { id: wsId, title, pinnedAt: pinned ? "2026-12-15T00:00:00Z" : null });
    }
    const sb = document.getElementById("sb");
    if (sb) {
      const wrap = document.createElement("div");
      wrap.innerHTML = rowHtml(`${hostId}:${wsId}`, title);
      if (wrap.firstElementChild) sb.appendChild(wrap.firstElementChild);
    }
  };

  // Track window-level Escape events (must remain 0 during K1 detached Escape settlement!)
  window.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key === "Escape") W.__windowEscapes += 1;
    },
    true,
  );

  // Track every visible title text change on sidebar rows and header
  const titleObs = new MutationObserver((records) => {
    for (const r of records) {
      const targetEl = r.target.nodeType === 3 ? r.target.parentElement : (r.target as Element);
      const tid = targetEl?.getAttribute?.("data-testid") ?? "";
      if (tid === "workspace-header-title" || tid.startsWith("sidebar-workspace-title-")) {
        W.__titleChanges.push({
          t: Math.round(performance.now() - t0),
          el: tid,
          text: (targetEl?.textContent ?? "").trim(),
        });
      }
    }
  });
  titleObs.observe(document.body, { subtree: true, childList: true, characterData: true });

  const makeHostApi = (hostId: string, via: string) => ({
    workspaces: {
      ref: (wsId: string) => ({
        setTitle: async (title: string | null) => {
          const defaultRun = async () => {
            if (W.__disconnectedHosts.has(hostId)) {
              throw new Error(`Paseo host is disconnected: ${hostId}`);
            }
            W.__mutations.push({ t: Math.round(performance.now() - t0), host: hostId, via, op: "setTitle", workspaceId: wsId, value: title });
            log(via, "setTitle@" + hostId, wsId, title);
            // Match real Paseo 0.21.3 `sendCorrelatedSessionRequest` (async WebSocket RTT before useSessionStore updates).
            await new Promise((r) => setTimeout(r, 15));
            const rec = W.sessions[hostId]?.workspaces.get(wsId);
            if (rec && typeof title === "string") {
              rec.title = title;
            }
            return { accepted: true };
          };
          if (typeof W.__setTitleHook === "function") {
            return W.__setTitleHook(hostId, wsId, title, defaultRun);
          }
          return defaultRun();
        },
        setPinned: async (pinned: boolean) => {
          if (W.__disconnectedHosts.has(hostId)) {
            throw new Error(`Paseo host is disconnected: ${hostId}`);
          }
          W.__mutations.push({ t: Math.round(performance.now() - t0), host: hostId, via, op: "setPinned", workspaceId: wsId, value: pinned });
          log(via, "setPinned@" + hostId, wsId, pinned);
          await new Promise((r) => setTimeout(r, 15));
          const rec = W.sessions[hostId]?.workspaces.get(wsId);
          if (rec) {
            rec.pinnedAt = pinned ? "2026-12-15T00:00:00Z" : null;
          }
          return { accepted: true };
        },
        archive: async () => {
          const defaultRun = async () => {
            if (W.__disconnectedHosts.has(hostId)) {
              throw new Error(`Paseo host is disconnected: ${hostId}`);
            }
            W.__mutations.push({ t: Math.round(performance.now() - t0), host: hostId, via, op: "archive", workspaceId: wsId, value: true });
            log(via, "archive@" + hostId, wsId);
            await new Promise((r) => setTimeout(r, 15));
            return { archivedAt: "2026-12-15T00:00:00Z", error: null };
          };
          if (typeof W.__archiveHook === "function") {
            return W.__archiveHook(hostId, wsId, defaultRun);
          }
          return defaultRun();
        },
      }),
    },
  });

  // Matches Paseo 0.21.3 `createPluginHosts().getPaseoClient(serverId)` contract:
  W.__mockGetPaseoClient = (serverId: string) => {
    if (!W.sessions[serverId]) {
      throw new Error(`Unknown Paseo host: ${serverId}`);
    }
    if (W.__disconnectedHosts.has(serverId)) {
      throw new Error(`Paseo host is disconnected: ${serverId}`);
    }
    return makeHostApi(serverId, "getPaseoClient");
  };

  W.setupHosts = (...ids: string[]) => {
    W.__paseoHostRuntimeStore = {
      controllers: new Map(
        ids.map((id) => [
          id,
          {
            getClient: () => ({
              setWorkspacePinned: async (w: string, p: boolean) => {
                if (W.__disconnectedHosts.has(id)) {
                  throw new Error(`Paseo host is disconnected: ${id}`);
                }
                W.__mutations.push({ t: Math.round(performance.now() - t0), host: id, via: "runtime-store", op: "setPinned", workspaceId: w, value: p });
                log("runtime-store", "setPinned@" + id, w, p);
                // Match real Paseo 0.21.3 `sendCorrelatedSessionRequest` async WebSocket RTT.
                await new Promise((r) => setTimeout(r, 15));
                const rec = W.sessions[id]?.workspaces.get(w);
                if (rec) rec.pinnedAt = p ? "2026-12-15T00:00:00Z" : null;
                return { pinnedAt: p ? "2026-12-15T00:00:00Z" : null };
              },
            }),
          },
        ]),
      ),
    };
  };

  W.go = (srv: string, ws: string) => {
    history.pushState({}, "", `/h/${srv}/workspace/${ws}`);
    const t =
      W.sessions[srv]?.workspaces.get(ws)?.title ??
      document.querySelector(`[data-testid="sidebar-workspace-title-${srv}:${ws}"]`)?.textContent ??
      "?";
    const hdr = document.getElementById("hdr");
    if (hdr) hdr.textContent = t;
    document.querySelectorAll("[data-testid^='sidebar-workspace-row-']").forEach((r) => {
      r.setAttribute("aria-selected", String((r.getAttribute("data-testid") ?? "").endsWith(`:${ws}`)));
    });
  };

  // Native menu whose click handler closes the menu in a microtask (exact React behavior that triggers K4)
  W.openMenu = (key: string) => {
    const m = document.createElement("div");
    m.setAttribute("data-menu-surface", "true");
    m.setAttribute("role", "menu");
    m.id = "menu";
    for (const action of ["pin", "rename", "labels", "archive"]) {
      const item = document.createElement("div");
      item.setAttribute("data-testid", `sidebar-workspace-menu-${action}-${key}`);
      item.setAttribute("role", "menuitem");
      item.tabIndex = -1;
      item.textContent = action;
      item.addEventListener("click", () => {
        log("paseo", `native-menu-${action}`, key);
        queueMicrotask(() => {
          m.remove();
          if (action === "archive") {
            const [s, w] = key.split(":");
            W.sessions[s]?.workspaces.delete(w);
            document.querySelector(`[data-testid="sidebar-workspace-row-${key}"]`)?.remove();
          }
        });
      });
      m.appendChild(item);
    }
    document.body.appendChild(m);
    (m.firstChild as HTMLElement)?.focus();
  };

  // Paseo 0.21.3 `evaluatePluginSource` with real `//# sourceURL=paseo-plugin://<serverId>/...`
  W.evalPlugin = (code: string, serverId: string) => {
    const F = globalThis.Function;
    const url = (f: string) => `paseo-plugin://${encodeURIComponent(serverId)}/file-inspector-finder/${f}`;
    const wrap = (...t: string[]) => {
      const body = t.length ? String(t.pop()) : "";
      return F(...t, `${body}\n//# sourceURL=${url("function.js")}`);
    };
    wrap.prototype = F.prototype;
    return F("Function", `return (\n${code}\n);\n//# sourceURL=${url("index.client.js")}`)(wrap)(wrap);
  };

  W.installCopy = (opts: {
    tag: string;
    code: string;
    serverId: string;
    kind: "target" | "legacy" | "baseline";
    leaderMode?: "none" | "elect";
    buildId?: string;
    version?: string;
  }) => {
    const { tag, code, serverId, kind, leaderMode = "none", buildId = "b-1", version = "1.9.9" } = opts;
    const m = (W.evalPlugin as (c: string, s: string) => Record<string, unknown>)(code, serverId);
    const web = m.web as {
      installDesktopRevealHelpers: (cb: Record<string, unknown>) => () => void;
    };

    const ownApi = makeHostApi(serverId, `${tag}:client.paseo`);
    const callOwnRpc = async (def: unknown, payload: Record<string, unknown>) => {
      const rawName = (def as { name?: unknown })?.name;
      const defName = typeof rawName === "string" && rawName ? rawName : "rpc";
      if (defName === "finder.record_action_log") {
        if (W.__disconnectedHosts.has(serverId)) {
          throw new Error(`Own host disconnected: ${serverId}`);
        }
        W.__auditLogs.push({
          t: Math.round(performance.now() - t0),
          host: serverId,
          target: String(payload?.target ?? ""),
          resolvedPath: String(payload?.resolvedPath ?? ""),
          ok: Boolean(payload?.ok),
          message: String(payload?.message ?? ""),
        });
        log(tag, `audit@${serverId}`, payload);
        return { ok: true, entry: payload, recentActions: [] };
      }
      if (W.__disconnectedHosts.has(serverId) || (W as { __failOwnRpc?: boolean }).__failOwnRpc) {
        throw new Error(`Own host RPC failed: ${serverId}`);
      }
      W.__mutations.push({
        t: Math.round(performance.now() - t0),
        host: serverId,
        via: `${tag}:ownRpc`,
        op: defName,
        workspaceId: String(payload?.workspaceId ?? ""),
        value: payload,
      });
      log(tag, `ownRpc@${serverId}:${defName}`, payload);
      return { ok: true, workspaceId: String(payload?.workspaceId ?? ""), pinned: Boolean(payload?.pinned) };
    };

    const makeCallbacks = () => {
      if (kind === "target" && typeof m.createOwnerWorkspaceSaver === "function") {
        // Real `index.client.tsx` `createOwnerWorkspaceSaver` wired to `getPaseoClient` + `client.paseo`!
        const saver = (
          m.createOwnerWorkspaceSaver as (deps: Record<string, unknown>) => {
            saveTitle: (i: Record<string, unknown>) => Promise<void>;
            savePin: (i: Record<string, unknown>) => Promise<Record<string, unknown>>;
            saveArchive: (i: Record<string, unknown>) => Promise<Record<string, unknown>>;
          }
        )({
          ownClient: ownApi,
          getHostClient: (sid: string) => W.__mockGetPaseoClient(sid),
          callOwnRpc,
        });
        return {
          isEnabled: () => true,
          getLocale: () => "en",
          getFallbackWorkspaceId: () => undefined,
          onOpenTarget: async (p: string) => log(tag, "open", p),
          onCopyPath: async (p: string) => log(tag, "copy", p),
          onFetchThreadMetadata: async () => null,
          onRenameThread: async (
            title: string | null,
            meta?: { workspaceId?: string; agentId?: string; source?: string; serverId?: string | null },
          ) =>
            saver.saveTitle({
              workspaceId: meta?.workspaceId,
              agentId: meta?.agentId,
              title,
              source: meta?.source,
              explicitServerId: meta?.serverId,
            }),
          onArchiveWorkspace: async (workspaceId?: string, explicitServerId?: string | null) =>
            saver.saveArchive({ workspaceId, explicitServerId }),
          onToggleWorkspacePin: async (
            workspaceId?: string,
            pinned?: boolean,
            explicitServerId?: string | null,
          ) => saver.savePin({ workspaceId, pinned, explicitServerId }),
          onListJumpProjects: async () => {
            log(tag, "jumpList@" + serverId);
            return [
              {
                projectId: `proj_${serverId}`,
                projectKey: `proj-${serverId}`,
                projectName: `Project on ${serverId}`,
                projectRootPath: `/mock/${serverId}/project`,
                shortPath: `${serverId}/project`,
                primaryWorkspaceTitle: "Primary",
                workspaces: [],
              },
            ];
          },
          onExecuteQuickJump: async () => ({ ok: true, message: "jumped" }),
        };
      }

      // Legacy 900c50c or baseline copy: saves through its own host `client.paseo` only
      return {
        isEnabled: () => true,
        getLocale: () => "en",
        getFallbackWorkspaceId: () => undefined,
        onOpenTarget: async (p: string) => log(tag, "open", p),
        onCopyPath: async (p: string) => log(tag, "copy", p),
        onFetchThreadMetadata: async () => null,
        onRenameThread: async (title: string | null, meta?: { workspaceId?: string }) => {
          const wsId = meta?.workspaceId ?? "";
          await ownApi.workspaces.ref(wsId).setTitle(title);
        },
        onArchiveWorkspace: async (workspaceId?: string) => {
          await ownApi.workspaces.ref(workspaceId ?? "").archive();
          return { ok: true };
        },
        onToggleWorkspacePin: async (workspaceId?: string, pinned?: boolean) => {
          await ownApi.workspaces.ref(workspaceId ?? "").setPinned(Boolean(pinned));
          return { ok: true, workspaceId, pinned };
        },
        onListJumpProjects: async () => {
          log(tag, "jumpList@" + serverId);
          return [
            {
              projectId: `proj_${serverId}`,
              projectKey: `proj-${serverId}`,
              projectName: `Project on ${serverId}`,
              projectRootPath: `/mock/${serverId}/project`,
              shortPath: `${serverId}/project`,
              primaryWorkspaceTitle: "Primary",
              workspaces: [],
            },
          ];
        },
        onExecuteQuickJump: async () => ({ ok: true, message: "jumped" }),
      };
    };

    if (leaderMode === "elect" && m.leader) {
      const leaderMod = m.leader as {
        registerWindowLeader: (o: Record<string, unknown>) => { dispose: () => void };
      };
      let activeDispose: (() => void) | null = null;
      const leaderHandle = leaderMod.registerWindowLeader({
        win: window,
        version,
        buildId,
        onRoleChange: (role: string) => {
          log(tag, `role:${role}`);
          if (role === "leader") {
            if (!activeDispose) activeDispose = web.installDesktopRevealHelpers(makeCallbacks());
          } else if (activeDispose) {
            activeDispose();
            activeDispose = null;
          }
        },
      });
      W.__copies[tag] = {
        m,
        dispose: () => {
          activeDispose?.();
          leaderHandle.dispose();
        },
        leaderHandle,
      };
      return;
    }

    const dispose = web.installDesktopRevealHelpers(makeCallbacks());
    W.__copies[tag] = { m, dispose };
  };

  W.addLegacyStyleMarker = () => {
    const s = document.createElement("style");
    s.id = "paseo-finder-sidebar-child-sessions-style";
    s.textContent = "[data-x]{}";
    document.head.appendChild(s);
  };

  window.addEventListener("unhandledrejection", (e) => e.preventDefault());
}

type PlaywrightPage = {
  route: (url: string, handler: (r: { fulfill: (o: Record<string, unknown>) => Promise<void> }) => Promise<void>) => Promise<void>;
  on: (event: string, fn: (arg: unknown) => void) => void;
  goto: (url: string) => Promise<void>;
  evaluate: <T, A = unknown>(fn: ((arg: A) => T) | (() => T), arg?: A) => Promise<T>;
  waitForTimeout: (ms: number) => Promise<void>;
  keyboard: {
    press: (key: string) => Promise<void>;
    type: (text: string) => Promise<void>;
  };
  mouse: {
    dblclick: (x: number, y: number) => Promise<void>;
  };
  locator: (selector: string) => {
    click: () => Promise<void>;
    dblclick: () => Promise<void>;
    boundingBox: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
  };
};

type PlaywrightBrowser = {
  newContext: (opts: Record<string, unknown>) => Promise<{
    newPage: () => Promise<PlaywrightPage>;
    close: () => Promise<void>;
  }>;
  close: () => Promise<void>;
};

async function openTestPage(
  browser: PlaywrightBrowser,
  bundles: BuiltBundles,
  copies: Array<{
    kind: "target" | "legacy" | "baseline";
    serverId: string;
    leaderMode?: "none" | "elect";
    buildId?: string;
    version?: string;
  }>,
  opts: { at?: [string, string]; disconnectedHosts?: string[] } = {},
) {
  const at = opts.at ?? [LOCAL_HOST, "wks_a"];
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 600 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  await page.route("**/*", (r) =>
    r.fulfill({ contentType: "text/html", body: "<!doctype html><html><head></head><body></body></html>" }),
  );
  await page.goto(`http://app.test/h/${at[0]}/workspace/${at[1]}`);
  await page.evaluate(browserPageSetup);
  await page.evaluate(
    ([hosts, initialAt, disconnected]) => {
      const W = window as unknown as {
        setupHosts: (...h: string[]) => void;
        go: (s: string, w: string) => void;
        __disconnectedHosts: Set<string>;
      };
      W.setupHosts(...hosts);
      for (const h of disconnected) W.__disconnectedHosts.add(h);
      W.go(initialAt[0], initialAt[1]);
    },
    [[LOCAL_HOST, REMOTE_HOST], at, opts.disconnectedHosts ?? []] as const,
  );

  for (const c of copies) {
    const code =
      c.kind === "target"
        ? bundles.target
        : c.kind === "legacy"
          ? bundles.legacy
          : bundles.baseline;
    assert.ok(code, `Bundle missing for kind=${c.kind}`);
    await page.evaluate(
      (payload) => {
        (window as unknown as { installCopy: (p: unknown) => void }).installCopy(payload);
      },
      {
        tag: `${c.kind}@${c.serverId}`,
        code,
        serverId: c.serverId,
        kind: c.kind,
        leaderMode: c.leaderMode ?? "none",
        buildId: c.buildId,
        version: c.version,
      },
    );
  }
  if (copies.some((c) => c.kind === "legacy")) {
    await page.evaluate(() => {
      (window as unknown as { addLegacyStyleMarker: () => void }).addLegacyStyleMarker();
    });
  }
  await page.waitForTimeout(180);

  const resetTrace = () =>
    page.evaluate(() => {
      const W = window as unknown as {
        __log: unknown[];
        __mutations: unknown[];
        __auditLogs: unknown[];
        __titleChanges: unknown[];
        __windowEscapes: number;
      };
      W.__log.length = 0;
      W.__mutations.length = 0;
      W.__auditLogs.length = 0;
      W.__titleChanges.length = 0;
      W.__windowEscapes = 0;
    });

  await resetTrace();

  const readState = () =>
    page.evaluate(() => {
      const W = window as unknown as {
        __log: PageLogEntry[];
        __mutations: HostMutationEvent[];
        __auditLogs: Array<{ t: number; host: string; target: string; resolvedPath: string; ok: boolean; message: string }>;
        __titleChanges: Array<{ t: number; el: string; text: string }>;
        __windowEscapes: number;
      };
      const inputs = Array.from(document.querySelectorAll('[data-testid="paseo-finder-inline-rename-input"]'));
      const modals = Array.from(document.querySelectorAll('[data-testid="paseo-finder-quick-jump-modal"]'));
      const noticeToast = document.querySelector('[data-testid="paseo-finder-notice-toast"]')?.textContent ?? null;
      const dropToast = document.querySelector('[data-testid="paseo-finder-folder-drop-toast"]')?.textContent ?? null;
      const flashedRows = Array.from(
        document.querySelectorAll('[data-paseo-workspace-jump-flash="true"]'),
      ).map((el) => el.getAttribute("data-testid") ?? "");
      return {
        log: W.__log.slice(),
        mutations: W.__mutations.slice(),
        auditLogs: W.__auditLogs.slice(),
        titleChanges: W.__titleChanges.slice(),
        windowEscapes: W.__windowEscapes,
        header: document.getElementById("hdr")?.textContent ?? "",
        rows: Object.fromEntries(
          Array.from(document.querySelectorAll('[data-testid^="sidebar-workspace-title-"]')).map((el) => [
            (el.getAttribute("data-testid") ?? "").replace("sidebar-workspace-title-", ""),
            el.textContent ?? "",
          ]),
        ),
        flashedRows,
        inputCount: inputs.length,
        modalCount: modals.length,
        modalTexts: modals.map((m) => m.textContent ?? ""),
        noticeToast,
        dropToast,
      };
    });

  return {
    page,
    pageErrors,
    resetTrace,
    readState,
    close: () => ctx.close(),
  };
}

async function runAllChecks() {
  const pwDir = findPlaywrightCore();
  assert.ok(pwDir, "playwright-core not found (set PLAYWRIGHT_CORE)");
  const chromeExe = findHeadlessChromium();
  const { chromium } = createRequire(path.join(pwDir, "package.json"))(pwDir) as {
    chromium: { launch: (o: Record<string, unknown>) => Promise<PlaywrightBrowser> };
  };

  const bundles = await buildAllBundles();
  const browser = await chromium.launch({ executablePath: chromeExe, headless: true });
  const summary: Record<string, unknown> = {
    targetDir: TARGET_DIR,
    chrome: path.basename(chromeExe),
    results: {},
  };
  const results = summary.results as Record<string, unknown>;

  try {
    // -----------------------------------------------------------------------
    // S1: Two copies (target + legacy-900c50c), both orders x (ours, other)
    // -----------------------------------------------------------------------
    for (const order of ["legacy-first", "new-first"] as const) {
      const copies =
        order === "legacy-first"
          ? [
              { kind: "legacy" as const, serverId: REMOTE_HOST },
              { kind: "target" as const, serverId: LOCAL_HOST },
            ]
          : [
              { kind: "target" as const, serverId: LOCAL_HOST },
              { kind: "legacy" as const, serverId: REMOTE_HOST },
            ];

      // S1.1 Option+D (single press + two quick presses) on ours & other
      for (const [label, host, ws, origTitle] of [
        ["ours", LOCAL_HOST, "wks_a", "Alpha One"],
        ["other", REMOTE_HOST, "wks_b", "Beta Two"],
      ] as const) {
        const sess = await openTestPage(browser, bundles, copies, { at: [host, ws] });
        try {
          await sess.page.keyboard.press("Alt+KeyD");
          await sess.page.waitForTimeout(250);
          const after1 = await sess.readState();
          const ownerSaves1 = after1.mutations.filter(
            (m) => m.host === host && m.op === "setTitle" && m.workspaceId === ws,
          );
          const wrongHostSaves1 = after1.mutations.filter(
            (m) => m.host !== host && m.op === "setTitle" && m.via.startsWith("target@"),
          );
          const ownRpcSaves1 = after1.mutations.filter(
            (m) => m.via.startsWith("target@") && m.via.endsWith(":ownRpc"),
          );
          const rowWriteSeq1 = after1.titleChanges
            .filter((c) => c.el === `sidebar-workspace-title-${host}:${ws}`)
            .map((c) => c.text);
          let rowTransitions1 = 0;
          let prevTitleVal: string = origTitle;
          for (const t of rowWriteSeq1) {
            if (t !== prevTitleVal) {
              rowTransitions1 += 1;
              prevTitleVal = t;
            }
          }
          assert.ok(ownerSaves1.length >= 1, `${order}/${label} Option+D must save to owner ${host}`);
          assert.equal(
            ownerSaves1[ownerSaves1.length - 1]?.value,
            `d ${origTitle}`,
            `${order}/${label} Option+D final owner title must be "d ${origTitle}"`,
          );
          assert.equal(wrongHostSaves1.length, 0, `${order}/${label} target copy must NOT save to wrong host`);
          assert.equal(ownRpcSaves1.length, 0, `R8 ${order}/${label}: must NOT send second ownRpc title write after setTitle succeeds`);
          assert.equal(after1.rows[`${host}:${ws}`], `d ${origTitle}`, `${order}/${label} DOM row title must match`);
          assert.equal(
            rowTransitions1,
            1,
            `${order}/${label} Option+D visible title transitions=${rowTransitions1} (expected 1; raw writes=${rowWriteSeq1.length})`,
          );

          // Second quick press -> back to original title
          await sess.resetTrace();
          await sess.page.keyboard.press("Alt+KeyD");
          await sess.page.waitForTimeout(250);
          const after2 = await sess.readState();
          const ownerSaves2 = after2.mutations.filter(
            (m) => m.host === host && m.op === "setTitle" && m.workspaceId === ws,
          );
          assert.equal(
            ownerSaves2[ownerSaves2.length - 1]?.value,
            origTitle,
            `${order}/${label} second Option+D must return to "${origTitle}"`,
          );
          assert.equal(after2.rows[`${host}:${ws}`], origTitle);

          results[`optionD:${order}:${label}`] = {
            ownerSavesAfterPress1: ownerSaves1.map((m) => `${m.via}->${m.value}`),
            ownerSavesAfterPress2: ownerSaves2.map((m) => `${m.via}->${m.value}`),
            rowTransitionsPress1: rowTransitions1,
            rowWritesPress1: rowWriteSeq1.length,
            ownRpcCallsPress1: ownRpcSaves1.length,
            finalTitle: after2.rows[`${host}:${ws}`],
          };
        } finally {
          await sess.close();
        }
      }

      // S1.2 F2 + K1 (legacy stays unstuck after F2 cleanup!) + Option+R on remote (K7 solved)
      {
        const sess = await openTestPage(browser, bundles, copies, { at: [LOCAL_HOST, "wks_a"] });
        try {
          await sess.page.keyboard.press("F2");
          await sess.page.waitForTimeout(120);
          const mounted = await sess.readState();
          assert.equal(mounted.inputCount, 1, `${order}/F2 must leave exactly 1 inline input`);
          assert.equal(
            mounted.windowEscapes,
            0,
            `${order}/F2 K1: detached Escape must NOT bubble to window`,
          );
          await sess.page.keyboard.press("Meta+KeyA");
          await sess.page.keyboard.type("Alpha Renamed F2");
          await sess.page.keyboard.press("Enter");
          await sess.page.waitForTimeout(220);
          const afterF2 = await sess.readState();
          const localSaves = afterF2.mutations.filter(
            (m) => m.host === LOCAL_HOST && m.op === "setTitle" && m.workspaceId === "wks_a",
          );
          const remoteSavesByTarget = afterF2.mutations.filter(
            (m) => m.host !== LOCAL_HOST && m.op === "setTitle",
          );
          assert.equal(localSaves[localSaves.length - 1]?.value, "Alpha Renamed F2");
          assert.equal(remoteSavesByTarget.length, 0, `${order}/F2 on local must not write to remote host`);

          // K1 follow-up: switch to remote session `wks_b` and verify legacy's Option+D STILL runs (not wedged!)
          await sess.resetTrace();
          await sess.page.evaluate(() => {
            (window as unknown as { go: (s: string, w: string) => void }).go("srv_bbb", "wks_b");
          });
          await sess.page.keyboard.press("Alt+KeyD");
          await sess.page.waitForTimeout(220);
          const afterRemOptD = await sess.readState();
          const remoteSaves = afterRemOptD.mutations.filter(
            (m) => m.host === REMOTE_HOST && m.op === "setTitle" && m.workspaceId === "wks_b",
          );
          assert.equal(remoteSaves[remoteSaves.length - 1]?.value, "d Beta Two");
          if (order === "legacy-first") {
            assert.ok(
              remoteSaves.some((m) => m.via.startsWith("legacy@")),
              "K1: Legacy copy must NOT be wedged after local F2 — its Option+D on remote must still fire!",
            );
          }

          // Also verify Option+R works directly on remote session (K7 eliminated by Rule 1+2!)
          await sess.resetTrace();
          await sess.page.keyboard.press("Alt+KeyR");
          await sess.page.waitForTimeout(120);
          const remOptR = await sess.readState();
          assert.equal(remOptR.inputCount, 1, `${order}/Option+R on remote must open inline input`);
          await sess.page.keyboard.press("Meta+KeyA");
          await sess.page.keyboard.type("Beta Renamed OptR");
          await sess.page.keyboard.press("Enter");
          await sess.page.waitForTimeout(220);
          const afterRemOptR = await sess.readState();
          const remOptRSaves = afterRemOptR.mutations.filter(
            (m) => m.host === REMOTE_HOST && m.op === "setTitle" && m.workspaceId === "wks_b",
          );
          assert.equal(
            remOptRSaves[remOptRSaves.length - 1]?.value,
            "Beta Renamed OptR",
            `${order}/Option+R on remote must save via getPaseoClient(srv_bbb)`,
          );
          assert.equal(
            afterRemOptR.mutations.filter((m) => m.host === LOCAL_HOST && m.op === "setTitle").length,
            0,
          );

          results[`f2_k1_optR:${order}`] = {
            windowEscapes: mounted.windowEscapes,
            localF2Saved: localSaves[localSaves.length - 1]?.value,
            legacyUnwedgedOnRemote: remoteSaves.some((m) => m.via.startsWith("legacy@")),
            remoteOptRSaved: remOptRSaves[remOptRSaves.length - 1]?.value,
          };
        } finally {
          await sess.close();
        }
      }

      // S1.3 E17: Real Chromium double-click rename on ours & other
      for (const [label, host, ws, newName] of [
        ["ours", LOCAL_HOST, "wks_a", "Alpha DblClick"],
        ["other", REMOTE_HOST, "wks_b", "Beta DblClick"],
      ] as const) {
        const sess = await openTestPage(browser, bundles, copies, { at: [host, ws] });
        try {
          const titleLoc = sess.page.locator(`[data-testid="sidebar-workspace-title-${host}:${ws}"]`);
          await titleLoc.dblclick();
          await sess.page.waitForTimeout(140);
          const mounted = await sess.readState();
          assert.equal(mounted.inputCount, 1, `E17 ${order}/${label}: dblclick must mount exactly 1 input`);
          assert.equal(mounted.windowEscapes, 0, `E17 ${order}/${label}: detached Escape must not hit window`);

          await sess.page.keyboard.press("Meta+KeyA");
          await sess.page.keyboard.type(newName);
          await sess.page.keyboard.press("Enter");
          await sess.page.waitForTimeout(240);
          const after = await sess.readState();
          const ownerSaves = after.mutations.filter(
            (m) => m.host === host && m.op === "setTitle" && m.workspaceId === ws,
          );
          const wrongHostSaves = after.mutations.filter(
            (m) => m.host !== host && m.op === "setTitle",
          );
          assert.equal(
            ownerSaves[ownerSaves.length - 1]?.value,
            newName,
            `E17 ${order}/${label}: double-click rename must save "${newName}" to owner ${host}`,
          );
          assert.equal(
            wrongHostSaves.length,
            0,
            `E17 ${order}/${label}: double-click rename must NEVER save to wrong host (got ${JSON.stringify(wrongHostSaves)})`,
          );

          results[`e17_dblclick:${order}:${label}`] = {
            ownerSaves: ownerSaves.map((m) => `${m.via}->${m.value}`),
            wrongHostSaves: wrongHostSaves.length,
          };
        } finally {
          await sess.close();
        }
      }

      // S1.4 K4: Delete in keyboard-opened menu (microtask close) MUST NOT archive previously-clicked session A
      {
        const sess = await openTestPage(browser, bundles, copies, { at: [LOCAL_HOST, "wks_a"] });
        try {
          // Click session A first (records lastSidebarDirectClickWsId = wks_a)
          await sess.page.locator('[data-testid="sidebar-workspace-row-srv_aaa:wks_a"]').click();
          await sess.page.waitForTimeout(40);
          // Open session C's menu via keyboard (without clicking C's row)
          await sess.page.evaluate(() => {
            (window as unknown as { openMenu: (k: string) => void }).openMenu("srv_aaa:wks_c");
          });
          await sess.resetTrace();
          await sess.page.keyboard.press("Delete");
          await sess.page.waitForTimeout(180);
          const afterMenuDel = await sess.readState();
          const nativeArchive = afterMenuDel.log.filter((l) => l.what === "native-menu-archive");
          const archivedA = afterMenuDel.mutations.filter((m) => m.op === "archive" && m.workspaceId === "wks_a");
          assert.equal(nativeArchive.length, 1, `K4 ${order}: C must be archived once via native menu`);
          assert.equal(
            archivedA.length,
            0,
            `K4 ${order}: Previously-clicked session A MUST NOT be archived when Delete was pressed in C's menu!`,
          );

          // Direct click + Delete on remote session B saves archive to srv_bbb
          await sess.resetTrace();
          await sess.page.locator('[data-testid="sidebar-workspace-row-srv_bbb:wks_b"]').click();
          await sess.page.waitForTimeout(40);
          await sess.page.keyboard.press("Delete");
          await sess.page.waitForTimeout(180);
          const afterDirectDel = await sess.readState();
          const archivedBOnRemote = afterDirectDel.mutations.filter(
            (m) => m.host === REMOTE_HOST && m.op === "archive" && m.workspaceId === "wks_b",
          );
          const archivedBOnLocal = afterDirectDel.mutations.filter(
            (m) => m.host === LOCAL_HOST && m.op === "archive",
          );
          assert.ok(archivedBOnRemote.length >= 1, `${order}/Delete remote must archive on ${REMOTE_HOST}`);
          assert.equal(archivedBOnLocal.length, 0, `${order}/Delete remote must NOT archive on ${LOCAL_HOST}`);

          results[`delete_k4:${order}`] = {
            nativeMenuArchives: nativeArchive.length,
            accidentalArchiveA: archivedA.length,
            remoteDirectArchives: archivedBOnRemote.map((m) => m.via),
          };
        } finally {
          await sess.close();
        }
      }

      // S1.5 K5: Cmd+Option+P pin routes desired boolean value to owning host (even when local is first in host map)
      for (const [label, host, ws] of [
        ["ours", LOCAL_HOST, "wks_a"],
        ["other", REMOTE_HOST, "wks_b"],
      ] as const) {
        const sess = await openTestPage(browser, bundles, copies, { at: [host, ws] });
        try {
          await sess.page.keyboard.press("Meta+Alt+KeyP");
          await sess.page.waitForTimeout(180);
          const afterPin = await sess.readState();
          const ownerPins = afterPin.mutations.filter(
            (m) => m.host === host && m.op === "setPinned" && m.workspaceId === ws,
          );
          const targetWrongHostPins = afterPin.mutations.filter(
            (m) => m.host !== host && m.op === "setPinned" && m.via.startsWith("target@"),
          );
          assert.ok(ownerPins.length >= 1, `K5 ${order}/${label}: must send setPinned to owner ${host}`);
          assert.equal(ownerPins[ownerPins.length - 1]?.value, true);
          assert.equal(targetWrongHostPins.length, 0, `K5 ${order}/${label}: target must not pin on wrong host`);

          results[`pin_k5:${order}:${label}`] = {
            ownerPins: ownerPins.map((m) => `${m.via}->${m.value}`),
          };
        } finally {
          await sess.close();
        }
      }

      // S1.6 K8: Cmd+J on ours when legacy ran first closes legacy's dialog and opens ours (local project list)
      {
        const sess = await openTestPage(browser, bundles, copies, { at: [LOCAL_HOST, "wks_a"] });
        try {
          await sess.page.keyboard.press("Meta+KeyJ");
          await sess.page.waitForTimeout(260);
          const afterJump = await sess.readState();
          assert.equal(afterJump.modalCount, 1, `K8 ${order}/ours: must show exactly 1 Quick Jump modal`);
          assert.ok(
            afterJump.modalTexts[0]?.includes(`Project on ${LOCAL_HOST}`),
            `K8 ${order}/ours: modal must list projects from ${LOCAL_HOST}, got: ${afterJump.modalTexts[0]}`,
          );

          results[`quickJump_k8:${order}:ours`] = {
            modalCount: afterJump.modalCount,
            hasLocalProject: afterJump.modalTexts[0]?.includes(`Project on ${LOCAL_HOST}`),
          };
        } finally {
          await sess.close();
        }
      }
    }

    // -----------------------------------------------------------------------
    // S2: Two copies of NEW version (leader@srv_aaa + standby@srv_bbb — K2)
    // -----------------------------------------------------------------------
    {
      const sess = await openTestPage(
        browser,
        bundles,
        [
          { kind: "target", serverId: LOCAL_HOST, leaderMode: "elect", version: "1.9.9", buildId: "b-2" },
          { kind: "target", serverId: REMOTE_HOST, leaderMode: "elect", version: "1.9.9", buildId: "b-1" },
        ],
        { at: [REMOTE_HOST, "wks_b"] },
      );
      try {
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(180);
        await sess.page.keyboard.press("Meta+Alt+KeyP");
        await sess.page.waitForTimeout(180);
        await sess.page.keyboard.press("Meta+KeyJ");
        await sess.page.waitForTimeout(200);
        const st = await sess.readState();
        const remTitleSaves = st.mutations.filter(
          (m) => m.host === REMOTE_HOST && m.op === "setTitle" && m.workspaceId === "wks_b",
        );
        const remPinSaves = st.mutations.filter(
          (m) => m.host === REMOTE_HOST && m.op === "setPinned" && m.workspaceId === "wks_b",
        );
        assert.equal(remTitleSaves.length, 1, "K2 (two new copies): Option+D must save to srv_bbb");
        assert.equal(remTitleSaves[0]?.value, "d Beta Two");
        assert.equal(remPinSaves.length, 1, "K2 (two new copies): Cmd+Option+P must pin on srv_bbb");
        assert.equal(remPinSaves[0]?.value, true);
        assert.equal(st.modalCount, 1, "K2 (two new copies): Cmd+J must open on srv_bbb when standby is new version");
        results["two_new_copies_k2"] = {
          remoteTitleSaves: remTitleSaves.length,
          remotePinSaves: remPinSaves.length,
          quickJumpModalCount: st.modalCount,
        };
      } finally {
        await sess.close();
      }
    }

    // -----------------------------------------------------------------------
    // S3: Single copy parity vs baseline (`w5-round4-snapshot`)
    // -----------------------------------------------------------------------
    if (bundles.baseline) {
      const runSingle = async (kind: "target" | "baseline") => {
        const sess = await openTestPage(browser, bundles, [{ kind, serverId: LOCAL_HOST }], {
          at: [LOCAL_HOST, "wks_a"],
        });
        try {
          await sess.page.keyboard.press("Alt+KeyD");
          await sess.page.waitForTimeout(150);
          await sess.page.keyboard.press("Alt+KeyD");
          await sess.page.waitForTimeout(150);
          await sess.page.keyboard.press("Meta+Alt+KeyP");
          await sess.page.waitForTimeout(150);
          const st = await sess.readState();
          return {
            titles: st.mutations.filter((m) => m.op === "setTitle").map((m) => m.value),
            pins: st.mutations.filter((m) => m.op === "setPinned").map((m) => m.value),
            finalRow: st.rows["srv_aaa:wks_a"],
          };
        } finally {
          await sess.close();
        }
      };
      const baseRes = await runSingle("baseline");
      const newRes = await runSingle("target");
      assert.deepEqual(newRes.titles, baseRes.titles, "Single-copy Option+D parity vs baseline");
      assert.deepEqual(newRes.pins, baseRes.pins, "Single-copy Pin parity vs baseline");
      assert.equal(newRes.finalRow, baseRes.finalRow);
      results["single_copy_parity"] = { baseline: baseRes, target: newRes };
    }

    // -----------------------------------------------------------------------
    // S4: Owner host disconnected -> error shown, ZERO saves to any other host
    // -----------------------------------------------------------------------
    {
      const sess = await openTestPage(
        browser,
        bundles,
        [{ kind: "target", serverId: LOCAL_HOST }],
        { at: [REMOTE_HOST, "wks_b"], disconnectedHosts: [REMOTE_HOST] },
      );
      try {
        // 1. Option+D on disconnected srv_bbb
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(200);
        const afterOptD = await sess.readState();
        assert.equal(afterOptD.mutations.length, 0, "Disconnected Option+D must NOT save anywhere");
        assert.match(afterOptD.noticeToast ?? "", /disconnected/i, "Disconnected Option+D must show error toast");
        assert.doesNotMatch(afterOptD.noticeToast ?? "", /marked session/i);
        assert.equal(afterOptD.rows["srv_bbb:wks_b"], "Beta Two", "Disconnected Option+D must roll back DOM title");

        // 2. Pin on disconnected srv_bbb
        await sess.resetTrace();
        await sess.page.keyboard.press("Meta+Alt+KeyP");
        await sess.page.waitForTimeout(200);
        const afterPin = await sess.readState();
        assert.equal(afterPin.mutations.length, 0, "Disconnected Pin must NOT save anywhere");
        assert.match(afterPin.dropToast ?? "", /disconnected/i, "Disconnected Pin must show error toast");
        assert.doesNotMatch(afterPin.dropToast ?? "", /pinned workspace/i);

        // 3. Delete archive on disconnected srv_bbb
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-row-srv_bbb:wks_b"]').click();
        await sess.page.waitForTimeout(40);
        await sess.page.keyboard.press("Delete");
        await sess.page.waitForTimeout(200);
        const afterDel = await sess.readState();
        assert.equal(afterDel.mutations.length, 0, "Disconnected Delete must NOT save anywhere");
        assert.match(afterDel.noticeToast ?? "", /disconnected/i, "Disconnected Delete must show error toast");
        assert.doesNotMatch(afterDel.noticeToast ?? "", /archived/i);

        // 4. Double-click rename on disconnected srv_bbb
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-title-srv_bbb:wks_b"]').dblclick();
        await sess.page.waitForTimeout(120);
        await sess.page.keyboard.press("Meta+KeyA");
        await sess.page.keyboard.type("Should Fail");
        await sess.page.keyboard.press("Enter");
        await sess.page.waitForTimeout(240);
        const afterDbl = await sess.readState();
        assert.equal(afterDbl.mutations.length, 0, "Disconnected dblclick rename must NOT save anywhere");
        assert.match(afterDbl.noticeToast ?? "", /disconnected/i, "Disconnected dblclick must show error toast");
        assert.equal(afterDbl.rows["srv_bbb:wks_b"], "Beta Two", "Disconnected dblclick must roll back DOM title");

        results["owner_disconnected"] = {
          optDToast: afterOptD.noticeToast,
          pinToast: afterPin.dropToast,
          deleteToast: afterDel.noticeToast,
          dblClickToast: afterDbl.noticeToast,
          mutationsOnOtherHosts: 0,
        };
      } finally {
        await sess.close();
      }
    }

    // -----------------------------------------------------------------------
    // S5: R1 (all 4 failed-save rollback scenarios in real Chromium)
    // -----------------------------------------------------------------------
    {
      const sess = await openTestPage(
        browser,
        bundles,
        [{ kind: "target", serverId: LOCAL_HOST }],
        { at: [LOCAL_HOST, "wks_a"] },
      );
      try {
        // S5.1: Switch session A -> B while A's Option+D save is pending, then A fails
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            __failOwnRpc?: boolean;
            __setTitleHook?: (h: string, w: string, t: string | null) => Promise<unknown>;
          };
          W.__failOwnRpc = true;
          W.__setTitleHook = async () => {
            await new Promise((r) => setTimeout(r, 180));
            throw new Error("A save failed");
          };
        });
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(40);
        await sess.page.evaluate(() => {
          (window as unknown as { go: (s: string, w: string) => void }).go("srv_bbb", "wks_b");
        });
        await sess.page.waitForTimeout(240);
        const s51 = await sess.readState();
        assert.equal(s51.header, "Beta Two", "R1 S5.1: B header must stay untouched after A fails");
        assert.equal(s51.rows["srv_aaa:wks_a"], "Alpha One", "R1 S5.1: A row must restore to A store title");

        // S5.2: External rename to "Y" while pending, then fail -> shows "Y", next Option+D saves "d Y"
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            go: (s: string, w: string) => void;
            __failOwnRpc?: boolean;
            sessions: Record<string, { workspaces: Map<string, { id: string; title: string }> }>;
            __setTitleHook?: (
              h: string,
              w: string,
              t: string | null,
              def: () => Promise<unknown>,
            ) => Promise<unknown>;
          };
          W.go("srv_aaa", "wks_a");
          let n = 0;
          W.__failOwnRpc = true;
          W.__setTitleHook = async (_h, _w, _t, def) => {
            n += 1;
            if (n === 1) {
              await new Promise((r) => setTimeout(r, 140));
              throw new Error("network drop");
            }
            W.__failOwnRpc = false;
            return def();
          };
        });
        await sess.resetTrace();
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(40);
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            sessions: Record<string, { workspaces: Map<string, { id: string; title: string }> }>;
          };
          const rec = W.sessions.srv_aaa?.workspaces.get("wks_a");
          if (rec) rec.title = "Y";
        });
        await sess.page.waitForTimeout(200);
        const s52Fail = await sess.readState();
        assert.equal(s52Fail.rows["srv_aaa:wks_a"], "Y", "R1 S5.2: failed save must show store title Y");
        assert.equal(s52Fail.header, "Y", "R1 S5.2: header must show store title Y");

        await sess.resetTrace();
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(200);
        const s52Next = await sess.readState();
        const savedAfterY = s52Next.mutations.filter((m) => m.op === "setTitle" && m.workspaceId === "wks_a");
        assert.equal(savedAfterY[savedAfterY.length - 1]?.value, "d Y", "R1 S5.2: next Option+D must save 'd Y'");

        // S5.3: Host actually saved (store updated) but response was lost -> keep new title
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            __failOwnRpc?: boolean;
            sessions: Record<string, { workspaces: Map<string, { id: string; title: string }> }>;
            __setTitleHook?: (h: string, w: string, t: string | null) => Promise<unknown>;
          };
          W.__failOwnRpc = true;
          const rec = W.sessions.srv_aaa?.workspaces.get("wks_a");
          if (rec) rec.title = "Alpha One";
          const rowT = document.querySelector('[data-testid="sidebar-workspace-title-srv_aaa:wks_a"]');
          if (rowT) rowT.textContent = "Alpha One";
          const hdr = document.getElementById("hdr");
          if (hdr) hdr.textContent = "Alpha One";
          W.__setTitleHook = async (h, w, t) => {
            await new Promise((r) => setTimeout(r, 40));
            const r2 = W.sessions[h]?.workspaces.get(w);
            if (r2 && typeof t === "string") r2.title = t;
            throw new Error("socket closed after commit");
          };
        });
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(180);
        const s53 = await sess.readState();
        assert.equal(s53.rows["srv_aaa:wks_a"], "d Alpha One", "R1 S5.3: must keep host-confirmed title on lost response");
        assert.equal(s53.header, "d Alpha One", "R1 S5.3: header must keep host-confirmed title");

        // S5.4: Two quick writes (1st Option+D fails while 2nd inline rename succeeds) -> 2nd title preserved
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            sessions: Record<string, { workspaces: Map<string, { id: string; title: string }> }>;
            __setTitleHook?: (
              h: string,
              w: string,
              t: string | null,
              def: () => Promise<unknown>,
            ) => Promise<unknown>;
          };
          const rec = W.sessions.srv_aaa?.workspaces.get("wks_a");
          if (rec) rec.title = "Alpha One";
          const rowT = document.querySelector('[data-testid="sidebar-workspace-title-srv_aaa:wks_a"]');
          if (rowT) rowT.textContent = "Alpha One";
          const hdr = document.getElementById("hdr");
          if (hdr) hdr.textContent = "Alpha One";
          let n = 0;
          W.__setTitleHook = async (_h, _w, _t, def) => {
            n += 1;
            if (n === 1) {
              (W as { __failOwnRpc?: boolean }).__failOwnRpc = true;
              await new Promise((r) => setTimeout(r, 240));
              throw new Error("1st request failed late");
            }
            (W as { __failOwnRpc?: boolean }).__failOwnRpc = false;
            return def();
          };
        });
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(30);
        await sess.page.locator('[data-testid="sidebar-workspace-title-srv_aaa:wks_a"]').dblclick();
        await sess.page.waitForTimeout(40);
        await sess.page.keyboard.press("Meta+KeyA");
        await sess.page.keyboard.type("Second Press Wins");
        await sess.page.keyboard.press("Enter");
        await sess.page.waitForTimeout(340);
        const s54 = await sess.readState();
        assert.equal(
          s54.rows["srv_aaa:wks_a"],
          "Second Press Wins",
          "R1 S5.4: late failure of 1st press must NOT overwrite 2nd press title",
        );

        results["r1_failed_save_rollback"] = {
          s51HeaderB: s51.header,
          s51RowA: s51.rows["srv_aaa:wks_a"],
          s52AfterExternalRename: s52Fail.rows["srv_aaa:wks_a"],
          s52NextSave: savedAfterY[savedAfterY.length - 1]?.value,
          s53ResponseLostRow: s53.rows["srv_aaa:wks_a"],
          s54TwoPressRow: s54.rows["srv_aaa:wks_a"],
        };
      } finally {
        await sess.close();
      }
    }

    // -----------------------------------------------------------------------
    // S6: R2 (real index.client.tsx saveArchive handling error / canceled / already-absent)
    // -----------------------------------------------------------------------
    {
      const sess = await openTestPage(
        browser,
        bundles,
        [{ kind: "target", serverId: LOCAL_HOST }],
        { at: [LOCAL_HOST, "wks_a"] },
      );
      try {
        // S6.1: archive() resolves { archivedAt: null, error } while workspace is still in store -> error toast, ZERO ownRpc fallback
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            __archiveHook?: (h: string, w: string) => Promise<unknown>;
          };
          W.__archiveHook = async () => ({ archivedAt: null, error: "Locked by git worktree" });
        });
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-row-srv_aaa:wks_a"]').click();
        await sess.page.waitForTimeout(30);
        await sess.page.keyboard.press("Delete");
        await sess.page.waitForTimeout(160);
        const s61 = await sess.readState();
        const s61OwnRpc = s61.mutations.filter((m) => m.via.endsWith(":ownRpc"));
        assert.match(s61.noticeToast ?? "", /Locked by git worktree/, "R2 S6.1: must show error toast on result.error");
        assert.doesNotMatch(s61.noticeToast ?? "", /archived/i, "R2 S6.1: must NOT falsely report archived");
        assert.equal(s61OwnRpc.length, 0, "R2 S6.1: must NOT fall back to own plugin RPC when archive returns error");

        // S6.2: archive() resolves { archivedAt: null, canceled: true } -> NO error toast and NO archived toast
        await sess.page.evaluate(() => {
          document.querySelector('[data-testid="paseo-finder-notice-toast"]')?.remove();
          const W = window as unknown as {
            __archiveHook?: (h: string, w: string) => Promise<unknown>;
          };
          W.__archiveHook = async () => ({ archivedAt: null, canceled: true });
        });
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-row-srv_aaa:wks_a"]').click();
        await sess.page.waitForTimeout(30);
        await sess.page.keyboard.press("Delete");
        await sess.page.waitForTimeout(160);
        const s62 = await sess.readState();
        assert.equal(s62.noticeToast, null, "R2 S6.2: canceled archive must show neither error nor archived toast");

        // S6.3: workspace already absent from owner's store, archive() resolves { error: "Not found" } -> counts as archived (no error)
        await sess.page.evaluate(() => {
          document.querySelector('[data-testid="paseo-finder-notice-toast"]')?.remove();
          const W = window as unknown as {
            sessions: Record<string, { workspaces: Map<string, unknown> }>;
            __archiveHook?: (h: string, w: string) => Promise<unknown>;
          };
          W.__archiveHook = async (h, w) => {
            W.sessions[h]?.workspaces.delete(w);
            return { archivedAt: null, error: "Workspace not found" };
          };
        });
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-row-srv_bbb:wks_b"]').click();
        await sess.page.waitForTimeout(30);
        await sess.page.keyboard.press("Delete");
        await sess.page.waitForTimeout(160);
        const s63 = await sess.readState();
        assert.doesNotMatch(
          s63.noticeToast ?? "",
          /not found|failed/i,
          "R2 S6.3: already-absent workspace must count as archived without error toast",
        );

        results["r2_archive_outcomes"] = {
          s61ErrorToast: s61.noticeToast,
          s61OwnRpcFallbacks: s61OwnRpc.length,
          s62CanceledToast: s62.noticeToast,
          s63AlreadyAbsentToast: s63.noticeToast,
        };
      } finally {
        await sess.close();
      }
    }

    // -----------------------------------------------------------------------
    // S7: R3 (duplicate workspaceId on BOTH srv_aaa and srv_bbb in real Chromium)
    // -----------------------------------------------------------------------
    {
      const sess = await openTestPage(
        browser,
        bundles,
        [{ kind: "target", serverId: LOCAL_HOST }],
        { at: [LOCAL_HOST, "wks_a"] },
      );
      try {
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            addWorkspaceRow: (h: string, w: string, t: string) => void;
            go: (h: string, w: string) => void;
          };
          W.addWorkspaceRow("srv_aaa", "wks_dup", "Dup Local");
          W.addWorkspaceRow("srv_bbb", "wks_dup", "Dup Remote");
          W.go("srv_bbb", "wks_dup");
        });
        await sess.resetTrace();

        // 1. Option+D on /h/srv_bbb/workspace/wks_dup
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(200);
        const s7OptD = await sess.readState();
        assert.equal(
          s7OptD.mutations.filter((m) => m.host === REMOTE_HOST && m.op === "setTitle" && m.workspaceId === "wks_dup").length,
          1,
          "R3 Option+D must save to srv_bbb",
        );
        assert.equal(
          s7OptD.mutations.filter((m) => m.host === LOCAL_HOST).length,
          0,
          "R3 Option+D must NOT touch srv_aaa",
        );
        assert.equal(s7OptD.rows["srv_bbb:wks_dup"], "d Dup Remote");
        assert.equal(s7OptD.rows["srv_aaa:wks_dup"], "Dup Local", "R3 Option+D must leave srv_aaa:wks_dup row untouched");

        // 2. Pin on srv_bbb:wks_dup
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-row-srv_bbb:wks_dup"]').click();
        await sess.page.waitForTimeout(30);
        await sess.page.keyboard.press("Meta+Alt+KeyP");
        await sess.page.waitForTimeout(200);
        const s7Pin = await sess.readState();
        assert.equal(
          s7Pin.mutations.filter((m) => m.host === REMOTE_HOST && m.op === "setPinned" && m.workspaceId === "wks_dup").length,
          1,
          "R3 Pin must save to srv_bbb",
        );
        assert.equal(s7Pin.mutations.filter((m) => m.host === LOCAL_HOST).length, 0, "R3 Pin must NOT touch srv_aaa");

        // 3. Double-click rename on srv_bbb:wks_dup
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-title-srv_bbb:wks_dup"]').dblclick();
        await sess.page.waitForTimeout(80);
        await sess.page.keyboard.press("Meta+KeyA");
        await sess.page.keyboard.type("Dup Remote Edited");
        await sess.page.keyboard.press("Enter");
        await sess.page.waitForTimeout(200);
        const s7Dbl = await sess.readState();
        assert.equal(
          s7Dbl.mutations.filter((m) => m.host === REMOTE_HOST && m.op === "setTitle" && m.workspaceId === "wks_dup")[0]?.value,
          "Dup Remote Edited",
          "R3 dblclick must save to srv_bbb",
        );
        assert.equal(s7Dbl.mutations.filter((m) => m.host === LOCAL_HOST).length, 0, "R3 dblclick must NOT touch srv_aaa");
        assert.equal(s7Dbl.rows["srv_aaa:wks_dup"], "Dup Local", "R3 dblclick must leave srv_aaa:wks_dup row untouched");

        // 4. Delete on srv_bbb:wks_dup
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-row-srv_bbb:wks_dup"]').click();
        await sess.page.waitForTimeout(30);
        await sess.page.keyboard.press("Delete");
        await sess.page.waitForTimeout(200);
        const s7Del = await sess.readState();
        assert.equal(
          s7Del.mutations.filter((m) => m.host === REMOTE_HOST && m.op === "archive" && m.workspaceId === "wks_dup").length,
          1,
          "R3 Delete must archive on srv_bbb",
        );
        assert.equal(s7Del.mutations.filter((m) => m.host === LOCAL_HOST).length, 0, "R3 Delete must NOT touch srv_aaa");

        results["r3_duplicate_id_two_hosts"] = {
          optDTargetHost: REMOTE_HOST,
          localRowAfterAllOps: s7Dbl.rows["srv_aaa:wks_dup"],
          wrongHostMutations: 0,
        };
      } finally {
        await sess.close();
      }
    }

    // -----------------------------------------------------------------------
    // S8: R5 (highlight immediately at key press before slow save) + R8 (single title write on own host)
    // -----------------------------------------------------------------------
    {
      const sess = await openTestPage(
        browser,
        bundles,
        [{ kind: "target", serverId: LOCAL_HOST }],
        { at: [LOCAL_HOST, "wks_a"] },
      );
      try {
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            __setTitleHook?: (
              h: string,
              w: string,
              t: string | null,
              def: () => Promise<unknown>,
            ) => Promise<unknown>;
          };
          W.__setTitleHook = async (_h, _w, _t, def) => {
            await new Promise((r) => setTimeout(r, 320));
            return def();
          };
        });
        await sess.resetTrace();
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(50);
        const midFlight = await sess.readState();
        const storeTitleMidFlight = await sess.page.evaluate(() => {
          const W = window as unknown as {
            sessions: Record<string, { workspaces: Map<string, { title: string }> }>;
          };
          return W.sessions.srv_aaa?.workspaces.get("wks_a")?.title ?? "";
        });
        assert.equal(storeTitleMidFlight, "Alpha One", "R5 precondition: save must still be in flight");
        assert.ok(
          midFlight.flashedRows.includes("sidebar-workspace-row-srv_aaa:wks_a"),
          `R5: sidebar row must flash immediately at key press before slow save resolves (got ${JSON.stringify(midFlight.flashedRows)})`,
        );

        await sess.page.waitForTimeout(380);
        const afterSlow = await sess.readState();
        const titleWrites = afterSlow.mutations.filter((m) => m.op === "setTitle" && m.workspaceId === "wks_a");
        const ownRpcWrites = afterSlow.mutations.filter((m) => m.via.endsWith(":ownRpc"));
        assert.equal(titleWrites.length, 1, "R8: own host must perform exactly 1 client setTitle write");
        assert.equal(ownRpcWrites.length, 0, "R8: own host must perform 0 fallback ownRpc writes after setTitle succeeds");
        assert.ok(
          afterSlow.auditLogs.some((a) => a.ok === true && a.resolvedPath === "wks_a" && a.message.includes("d Alpha One")),
          `Recent Actions: own-host rename success must log audit entry (got ${JSON.stringify(afterSlow.auditLogs)})`,
        );

        results["r5_r8_highlight_and_single_write"] = {
          flashedBeforeSaveResolved: true,
          clientSetTitleCalls: titleWrites.length,
          ownRpcCalls: ownRpcWrites.length,
          auditLogCount: afterSlow.auditLogs.length,
        };
      } finally {
        await sess.close();
      }
    }

    // -----------------------------------------------------------------------
    // S9: Revision 4 (S1+S4 empty/unhydrated store & empty archive response,
    //     S2 unprefixed row on single host without isLocal, S5 native menu
    //     archive button with zero plugin toast, Recent Actions failure log)
    // -----------------------------------------------------------------------
    {
      // S9.1: S1+S4 unhydrated/empty store + empty response must fail (never falsely say archived)
      const sess = await openTestPage(
        browser,
        bundles,
        [{ kind: "target", serverId: LOCAL_HOST }],
        { at: [REMOTE_HOST, "wks_b"] },
      );
      try {
        // Clear srv_bbb workspaces map (simulating unhydrated/reloading store) while archive returns a real error
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            sessions: Record<string, { workspaces: Map<string, unknown> }>;
            __archiveHook?: (h: string, w: string) => Promise<unknown>;
          };
          W.sessions.srv_bbb?.workspaces.clear();
          W.__archiveHook = async () => ({ archivedAt: null, error: "Locked by git worktree" });
        });
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-row-srv_bbb:wks_b"]').click();
        await sess.page.waitForTimeout(30);
        await sess.page.keyboard.press("Delete");
        await sess.page.waitForTimeout(160);
        const s91Err = await sess.readState();
        assert.match(
          s91Err.noticeToast ?? "",
          /Locked by git worktree/,
          "S4: archive error with empty/unhydrated store must show error, not 'Session archived'",
        );
        assert.doesNotMatch(s91Err.noticeToast ?? "", /archived/i);

        // Empty archive response (null) must also fail clearly (wait past 350 ms manual double-click window)
        await sess.page.waitForTimeout(380);
        await sess.page.evaluate(() => {
          document.querySelector('[data-testid="paseo-finder-notice-toast"]')?.remove();
          const W = window as unknown as {
            __archiveHook?: (h: string, w: string) => Promise<unknown>;
          };
          W.__archiveHook = async () => null;
        });
        await sess.resetTrace();
        await sess.page.locator('[data-testid="sidebar-workspace-row-srv_bbb:wks_b"]').click();
        await sess.page.waitForTimeout(30);
        await sess.page.keyboard.press("Delete");
        await sess.page.waitForTimeout(160);
        const s91Empty = await sess.readState();
        assert.match(
          s91Empty.noticeToast ?? "",
          /empty response/i,
          `S1+S4: null archive response must show clear failure toast (got ${JSON.stringify(s91Empty.noticeToast)})`,
        );

        // S9.3 (S5): Pressing Delete while Paseo's native menu Archive button is open clicks native button and shows NO plugin toast
        await sess.page.evaluate(() => {
          document.querySelector('[data-testid="paseo-finder-notice-toast"]')?.remove();
          (window as unknown as { openMenu: (k: string) => void }).openMenu("srv_aaa:wks_a");
        });
        await sess.resetTrace();
        await sess.page.keyboard.press("Delete");
        await sess.page.waitForTimeout(160);
        const s93Menu = await sess.readState();
        assert.equal(
          s93Menu.log.filter((l) => l.what === "native-menu-archive").length,
          1,
          "S5: native menu Archive button must be clicked once",
        );
        assert.equal(
          s93Menu.noticeToast,
          null,
          `S5: must NOT mount plugin 'Session archived' toast when Paseo's native menu button handles archive (got ${JSON.stringify(s93Menu.noticeToast)})`,
        );

        // S9.4 (Recent Actions failure log on disconnected remote host)
        await sess.page.evaluate(() => {
          const W = window as unknown as {
            __disconnectedHosts: Set<string>;
            go: (h: string, w: string) => void;
          };
          W.__disconnectedHosts.add("srv_bbb");
          W.go("srv_bbb", "wks_b");
        });
        await sess.resetTrace();
        await sess.page.keyboard.press("Alt+KeyD");
        await sess.page.waitForTimeout(180);
        const s94Fail = await sess.readState();
        assert.equal(s94Fail.mutations.length, 0, "Recent Actions: failed remote rename must perform 0 host writes");
        assert.ok(
          s94Fail.auditLogs.some((a) => a.ok === false && a.resolvedPath === "wks_b" && /disconnected/i.test(a.message)),
          `Recent Actions: failed rename must log ok=false audit entry (got ${JSON.stringify(s94Fail.auditLogs)})`,
        );

        results["r4_s1_s4_s5_recent_actions"] = {
          s4EmptyStoreErrorToast: s91Err.noticeToast,
          s4EmptyRespToast: s91Empty.noticeToast,
          s5NativeMenuToast: s93Menu.noticeToast,
          recentActionsFailLogged: true,
        };
      } finally {
        await sess.close();
      }

      // S9.2 (S2): Single host without `isLocal`, unprefixed row testId (`sidebar-workspace-row-wks_plain`)
      const sessS2 = await openTestPage(
        browser,
        bundles,
        [{ kind: "target", serverId: "srv_only" }],
        { at: ["srv_only", "wks_plain"] },
      );
      try {
        await sessS2.page.evaluate(() => {
          const W = window as unknown as {
            sessions: Record<string, { workspaces: Map<string, { id: string; title: string; pinnedAt: string | null }>; agents: Map<string, unknown> }>;
            setupHosts: (...ids: string[]) => void;
            go: (h: string, w: string) => void;
          };
          W.sessions = {
            srv_only: {
              workspaces: new Map([["wks_plain", { id: "wks_plain", title: "Plain Single", pinnedAt: null }]]),
              agents: new Map(),
            },
          };
          W.setupHosts("srv_only");
          const sb = document.getElementById("sb");
          if (sb) {
            sb.innerHTML =
              `<div data-testid="sidebar-workspace-row-wks_plain" role="button" tabindex="0" aria-selected="true" style="height:32px;width:240px;cursor:pointer;display:flex;align-items:center">` +
              `<div data-testid="sidebar-workspace-title-wks_plain" style="width:200px;height:20px;line-height:20px">Plain Single</div></div>`;
          }
          W.go("srv_only", "wks_plain");
        });
        await sessS2.resetTrace();

        // Pin on unprefixed row
        await sessS2.page.locator('[data-testid="sidebar-workspace-row-wks_plain"]').click();
        await sessS2.page.waitForTimeout(30);
        await sessS2.page.keyboard.press("Meta+Alt+KeyP");
        await sessS2.page.waitForTimeout(180);
        const s2Pin = await sessS2.readState();
        assert.equal(
          s2Pin.mutations.filter((m) => m.host === "srv_only" && m.op === "setPinned" && m.workspaceId === "wks_plain").length,
          1,
          `S2: Pin on unprefixed row must succeed on srv_only (toast=${JSON.stringify(s2Pin.dropToast)})`,
        );

        // Double-click rename on unprefixed row
        await sessS2.resetTrace();
        await sessS2.page.locator('[data-testid="sidebar-workspace-title-wks_plain"]').dblclick();
        await sessS2.page.waitForTimeout(80);
        await sessS2.page.keyboard.press("Meta+KeyA");
        await sessS2.page.keyboard.type("Plain Single Renamed");
        await sessS2.page.keyboard.press("Enter");
        await sessS2.page.waitForTimeout(180);
        const s2Dbl = await sessS2.readState();
        assert.equal(
          s2Dbl.mutations.filter((m) => m.host === "srv_only" && m.op === "setTitle" && m.workspaceId === "wks_plain")[0]?.value,
          "Plain Single Renamed",
          `S2: dblclick rename on unprefixed row must succeed on srv_only (toast=${JSON.stringify(s2Dbl.noticeToast)})`,
        );

        // Delete on unprefixed row
        await sessS2.resetTrace();
        await sessS2.page.locator('[data-testid="sidebar-workspace-row-wks_plain"]').click();
        await sessS2.page.waitForTimeout(30);
        await sessS2.page.keyboard.press("Delete");
        await sessS2.page.waitForTimeout(180);
        const s2Del = await sessS2.readState();
        assert.equal(
          s2Del.mutations.filter((m) => m.host === "srv_only" && m.op === "archive" && m.workspaceId === "wks_plain").length,
          1,
          `S2: Delete on unprefixed row must archive on srv_only (toast=${JSON.stringify(s2Del.noticeToast)})`,
        );

        results["r4_s2_unprefixed_single_host"] = {
          pinHost: "srv_only",
          dblClickSaved: "Plain Single Renamed",
          archiveHost: "srv_only",
        };
      } finally {
        await sessS2.close();
      }
    }

    if (JSON_OUT) {
      fs.writeFileSync(JSON_OUT, JSON.stringify(summary, null, 2));
    }
    console.log(JSON.stringify(summary, null, 2));
    console.log("PASS: all real-Chromium E16 rev 4 + E17 two-copy checks succeeded.");
  } finally {
    await browser.close();
  }
}

runAllChecks().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
