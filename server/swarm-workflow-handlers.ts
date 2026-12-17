import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  type LocalSwarmSummary,
  type LocalWorkflowRun,
  type SwarmBoardBridgeStatus,
  type SwarmBoardMessage,
  type SwarmMemberSummary,
  extractAntigravityConversationIdFromAgentDoc,
  inspectSwarmWorkflowRpc,
  normalizeSwarmWorkspaceKey,
  parseWorkflowTaskLog,
  swarmMatchesConversation,
} from "../shared/swarm-workflow-contracts";
import {
  type SwarmBoardDoneState,
  classifySwarmMemberRuntimeStatus,
  didSwarmTurnEnd,
  parseSwarmBoardDoneState,
  planSidebarTreePresentation,
  summarizeSwarmLifecycle,
} from "../shared/swarm-sidebar-state";
import { type AgentIndexSnapshot, getAgentIndex, runWithConcurrency } from "./agent-index-cache";
import { readAntigravityConversationTailStep } from "./antigravity-step-timestamps";
import { readTranscriptTailChunk } from "./transcript-tail";

const execFileAsync = promisify(execFile);

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

const CONV_ID_RE = /^[0-9a-f-]{8,}$/i;

interface PaseoAgentMapping {
  agentId: string;
  workspaceId: string | null;
  title: string | null;
  conversationId: string;
  updatedAtMs: number;
}

const SWARM_DIR_INDEX_TTL_MS = 10_000;
const swarmDirIndexCache = new Map<
  string,
  {
    at: number;
    entries: Array<{ appData: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other"; cid: string }>;
  }
>();

interface SwarmBoardUpstreamLocation {
  dir: string;
  checksum: string | null;
  appDataLabel: "agy-cli" | "antigravity-app";
}

interface BridgeRuntimeState {
  child: ChildProcess | null;
  upstreamPort: number | null;
  upstreamDir: string | null;
  upstreamChecksum: string | null;
  sidecarSdkMode: "official" | "fallback-shim" | "unavailable";
  proxyServer: http.Server | null;
  proxyPort: number | null;
  proxyToken: string;
  starting: Promise<void> | null;
  restarts: number;
  lastError: string | null;
  fallbackLoaderDir: string | null;
}

const bridge: BridgeRuntimeState = {
  child: null,
  upstreamPort: null,
  upstreamDir: null,
  upstreamChecksum: null,
  sidecarSdkMode: "unavailable",
  proxyServer: null,
  proxyPort: null,
  proxyToken: crypto.randomBytes(16).toString("hex"),
  starting: null,
  restarts: 0,
  lastError: null,
  fallbackLoaderDir: null,
};

async function readTextSafe(filePath: string, maxBytes = 256 * 1024): Promise<string | null> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export async function locateOfficialSwarmBoard(
  homeDir = os.homedir(),
): Promise<SwarmBoardUpstreamLocation | null> {
  const candidates: Array<{ dir: string; checksumFile: string; label: "agy-cli" | "antigravity-app" }> = [
    {
      dir: path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "plugins", "swarm", "sidecars", "swarm_board"),
      checksumFile: path.join(homeDir, ".gemini", "antigravity-cli", "builtin", ".checksum"),
      label: "agy-cli",
    },
    {
      dir: path.join(homeDir, ".gemini", "antigravity", "builtin", "plugins", "swarm", "sidecars", "swarm_board"),
      checksumFile: path.join(homeDir, ".gemini", "antigravity", "builtin", ".checksum"),
      label: "antigravity-app",
    },
  ];
  for (const cand of candidates) {
    const [hasMain, hasIndex, hasApp] = await Promise.all([
      pathExistsAsync(path.join(cand.dir, "main.mjs")),
      pathExistsAsync(path.join(cand.dir, "index.html")),
      pathExistsAsync(path.join(cand.dir, "app.js")),
    ]);
    if (hasMain && hasIndex && hasApp) {
      const checksum = (await readTextSafe(cand.checksumFile, 1024))?.trim() ?? null;
      return { dir: cand.dir, checksum, appDataLabel: cand.label };
    }
  }
  return null;
}

async function locateSidecarSdkRegisterLoader(homeDir = os.homedir()): Promise<string | null> {
  const candidates = [
    path.join(homeDir, ".gemini", "config", "node_modules", "sidecar_sdk", "register_loader.js"),
    path.join(homeDir, ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "register_loader.js"),
  ];
  for (const cand of candidates) {
    if (await pathExistsAsync(cand)) return cand;
  }
  return null;
}

async function ensureFallbackSidecarSdkLoader(): Promise<string> {
  if (
    bridge.fallbackLoaderDir &&
    (await pathExistsAsync(path.join(bridge.fallbackLoaderDir, "register.mjs")))
  ) {
    return path.join(bridge.fallbackLoaderDir, "register.mjs");
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-swarm-sdk-shim-"));
  bridge.fallbackLoaderDir = dir;
  const sdkCode = [
    `import { createServer } from "node:http";`,
    `export class Response {`,
    `  constructor(body, { contentType = "text/plain", status = 200, headers } = {}) {`,
    `    this.body = body; this.contentType = contentType; this.status = status; this.headers = headers;`,
    `  }`,
    `}`,
    `export class SidecarApp {`,
    `  #port; #server; #pages = new Map(); #apis = new Map();`,
    `  constructor() { this.#port = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || "0", 10); }`,
    `  get config() { return { projectId: process.env.ANTIGRAVITY_PROJECT_ID || "", conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "" }; }`,
    `  page(p, fn) { this.#pages.set(p, fn); }`,
    `  api(p, fn, method = "POST") { if (!this.#apis.has(p)) this.#apis.set(p, new Map()); this.#apis.get(p).set(method.toUpperCase(), fn); }`,
    `  run() {`,
    `    const srv = createServer(async (req, res) => {`,
    `      const u = new URL(req.url || "/", "http://127.0.0.1");`,
    `      if (req.method === "GET" && this.#pages.has(u.pathname)) {`,
    `        const out = await this.#pages.get(u.pathname)();`,
    `        if (out instanceof Response) { res.writeHead(out.status || 200, { "Content-Type": out.contentType, ...(out.headers || {}) }); res.end(out.body); return; }`,
    `        res.writeHead(200, { "Content-Type": u.pathname.endsWith(".js") ? "application/javascript" : "text/html" }); res.end(out); return;`,
    `      }`,
    `      const m = this.#apis.get(u.pathname);`,
    `      if (m && m.has(req.method || "GET")) {`,
    `        const data = {};`,
    `        for (const [k, v] of u.searchParams.entries()) if (k.toLowerCase() !== "token") data[k] = v;`,
    `        try {`,
    `          const out = await m.get(req.method || "GET")(data);`,
    `          if (out instanceof Response || (out && typeof out === "object" && out.contentType && out.body !== undefined)) {`,
    `            res.writeHead(out.status || 200, { "Content-Type": out.contentType, ...(out.headers || {}) });`,
    `            res.end(typeof out.body === "string" ? out.body : Buffer.from(out.body));`,
    `            return;`,
    `          }`,
    `          res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(out)); return;`,
    `        } catch (err) {`,
    `          res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: String(err?.message || err) })); return;`,
    `        }`,
    `      }`,
    `      res.writeHead(404); res.end("Not found");`,
    `    });`,
    `    return new Promise((resolve) => {`,
    `      this.#server = srv.listen(this.#port, "127.0.0.1", () => {`,
    `        console.log("[sidecar] listening on 127.0.0.1:" + srv.address().port);`,
    `        resolve(srv);`,
    `      });`,
    `    });`,
    `  }`,
    `}`,
  ].join("\n");
  const sdkPath = path.join(dir, "sidecar_sdk.mjs");
  const sdkUrl = pathToFileURL(sdkPath).href;
  const resolverPath = path.join(dir, "resolver.mjs");
  const registerPath = path.join(dir, "register.mjs");
  await Promise.all([
    fs.writeFile(sdkPath, sdkCode, "utf8"),
    fs.writeFile(
      resolverPath,
      `export async function resolve(specifier, context, nextResolve) {\n  if (specifier === "sidecar_sdk") return { url: ${JSON.stringify(sdkUrl)}, shortCircuit: true };\n  return nextResolve(specifier, context);\n}\n`,
      "utf8",
    ),
    fs.writeFile(
      registerPath,
      `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(resolverPath).href)});\n`,
      "utf8",
    ),
  ]);
  return registerPath;
}

async function resolveNodeExecutable(): Promise<string> {
  for (const cand of [process.execPath, "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
    if (!cand) continue;
    try {
      if (path.basename(cand).toLowerCase().includes("node") && (await pathExistsAsync(cand))) {
        return cand;
      }
    } catch {
      // continue
    }
  }
  return "node";
}

function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("Failed to allocate loopback port"));
      });
    });
  });
}

function waitForHttpReady(port: number, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      if (Date.now() > deadline) {
        resolve(false);
        return;
      }
      const req = http.get({ host: "127.0.0.1", port, path: "/api/swarm", timeout: 800 }, (res) => {
        res.resume();
        resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 500);
      });
      req.on("error", () => {
        setTimeout(attempt, 120);
      });
      req.on("timeout", () => {
        req.destroy();
        setTimeout(attempt, 120);
      });
    };
    attempt();
  });
}

function buildPaseoSwarmPreloadJs(): string {
  return `(function () {
  var params = new URLSearchParams(window.location.search);
  var currentConversationId = params.get("conversationId") || "";
  var currentToken = params.get("token") || "";
  var expandDoneTasksDefault = params.get("expandDoneTasks") !== "0";
  var userToggledDoneOpen = false;
  var autoClickingDoneOpen = false;
  var expandRetryTimer = null;

  function maybeAutoExpandDoneTasks() {
    if (!expandDoneTasksDefault || userToggledDoneOpen) return;
    if (!document || typeof document.querySelector !== "function") return;
    var btn = document.querySelector('button.o2-progh[data-o2="doneOpen"][aria-expanded="false"]');
    if (!btn || typeof btn.click !== "function") return;
    if (typeof btn.onclick !== "function") {
      if (expandRetryTimer) clearTimeout(expandRetryTimer);
      expandRetryTimer = setTimeout(function () {
        expandRetryTimer = null;
        maybeAutoExpandDoneTasks();
      }, 30);
      return;
    }
    autoClickingDoneOpen = true;
    try {
      btn.click();
    } finally {
      autoClickingDoneOpen = false;
    }
  }

  document.addEventListener("click", function (ev) {
    if (autoClickingDoneOpen) return;
    var target = ev && ev.target;
    if (!target || typeof target.closest !== "function") return;
    if (target.closest('button.o2-progh[data-o2="doneOpen"]')) {
      userToggledDoneOpen = true;
    }
  }, true);

  function installOverviewAutoExpandObserver() {
    maybeAutoExpandDoneTasks();
    if (typeof MutationObserver === "undefined" || !document.documentElement) return;
    var mo = new MutationObserver(function () {
      maybeAutoExpandDoneTasks();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  }

  function applyThemeVars(vars, scheme) {
    if (!vars || typeof vars !== "object") return;
    var root = document.documentElement;
    if (!root) return;
    for (var k in vars) {
      if (Object.prototype.hasOwnProperty.call(vars, k) && typeof vars[k] === "string") {
        root.style.setProperty(k, vars[k]);
      }
    }
    if (scheme === "dark" || scheme === "light") {
      root.setAttribute("data-theme", scheme);
      root.style.colorScheme = scheme;
    }
  }

  var initScheme = params.get("scheme") || "";
  if (initScheme === "dark" || initScheme === "light") {
    document.documentElement.setAttribute("data-theme", initScheme);
    document.documentElement.style.colorScheme = initScheme;
  }

  function applyBodyBase() {
    var root = document.documentElement;
    if (root) {
      root.style.width = "100%";
      root.style.height = "100%";
      root.style.setProperty("--col", "min(960px, calc(100% - 32px))");
    }
    if (!document.body) return;
    document.body.style.margin = "0";
    document.body.style.padding = "0";
    document.body.style.width = "100%";
    document.body.style.minHeight = "100%";
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      applyBodyBase();
      installOverviewAutoExpandObserver();
    });
  } else {
    applyBodyBase();
    installOverviewAutoExpandObserver();
  }

  window.addEventListener("message", function (event) {
    var msg = event && event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "theme-change" && msg.payload) {
      applyThemeVars(msg.payload.cssVariables, msg.payload.colorScheme);
    } else if (msg.type === "paseo-swarm-set-prefs" && msg.payload) {
      if (typeof msg.payload.expandDoneTasks === "boolean") {
        expandDoneTasksDefault = msg.payload.expandDoneTasks;
        if (expandDoneTasksDefault) maybeAutoExpandDoneTasks();
      }
    } else if (msg.type === "paseo-swarm-set-conversation" && typeof msg.conversationId === "string") {
      if (msg.conversationId !== currentConversationId) {
        userToggledDoneOpen = false;
      }
      currentConversationId = msg.conversationId;
      if (window.sidecar) window.sidecar.conversationId = currentConversationId;
      try {
        var nextUrl = new URL(window.location.href);
        if (currentConversationId) nextUrl.searchParams.set("conversationId", currentConversationId);
        else nextUrl.searchParams.delete("conversationId");
        window.history.replaceState(null, "", nextUrl.toString());
      } catch (e) {}
      setTimeout(maybeAutoExpandDoneTasks, 60);
    }
  });

  function secureFetch(url, options) {
    var opts = options || {};
    var headers = new Headers(opts.headers || {});
    if (currentToken) headers.set("X-Sidecar-Token", currentToken);
    return fetch(url, Object.assign({}, opts, { headers: headers }));
  }

  window.sidecar = {
    conversationId: currentConversationId,
    fetch: secureFetch,
    getWorkspaceUris: function () { return Promise.resolve([]); },
    onWorkspaceChange: function () { return function () {}; },
    agent: {
      sendMessage: function () { return Promise.reject(new Error("Read-only in Paseo Swarm Bridge")); },
      startConversation: function () { return Promise.reject(new Error("Read-only in Paseo Swarm Bridge")); },
      getConversationMetadata: function (cid) {
        return secureFetch("/_sidecar/get-conversation-metadata", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: cid || currentConversationId })
        }).then(function (r) { return r.json(); });
      }
    },
    ui: {
      toggleConversation: function (convId, options) {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            type: "paseo-swarm-open-conversation",
            payload: { conversationId: String(convId || ""), options: options || null }
          }, "*");
        }
      },
      toggleAuxPane: function (request) {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            type: "paseo-swarm-open-file",
            payload: request || null
          }, "*");
        }
      },
      addArtifactComment: function () {}
    },
    auth: {
      requestCredentialRefresh: function () {}
    }
  };

  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: "paseo-swarm-preload-ready", conversationId: currentConversationId }, "*");
  }
})();\n`;
}

async function readPaseoAgentMappings(
  homeDir = os.homedir(),
  options?: { bypassCache?: boolean },
): Promise<Map<string, PaseoAgentMapping>> {
  const index = await getAgentIndex({
    homeDir,
    forceRefresh: options?.bypassCache === true,
  });
  const byCid = new Map<string, PaseoAgentMapping>();
  for (const [cid, rec] of index.byConversationId.entries()) {
    if (!CONV_ID_RE.test(cid)) continue;
    byCid.set(cid, {
      agentId: rec.id,
      workspaceId: rec.workspaceId,
      title: rec.title,
      conversationId: cid,
      updatedAtMs: rec.updatedAtMs,
    });
  }
  return byCid;
}

let autoHealedCacheMissesTotal = 0;

function normalizeWorkspaceIdForMatch(raw: string | null | undefined): string {
  return normalizeSwarmWorkspaceKey(raw);
}

async function readAgentIndexAndMappings(
  homeDir = os.homedir(),
  options?: { bypassCache?: boolean },
): Promise<{ index: AgentIndexSnapshot; mappings: Map<string, PaseoAgentMapping> }> {
  const index = await getAgentIndex({
    homeDir,
    forceRefresh: options?.bypassCache === true,
  });
  const mappings = new Map<string, PaseoAgentMapping>();
  for (const [cid, rec] of index.byConversationId.entries()) {
    if (!CONV_ID_RE.test(cid)) continue;
    mappings.set(cid, {
      agentId: rec.id,
      workspaceId: rec.workspaceId,
      title: rec.title,
      conversationId: cid,
      updatedAtMs: rec.updatedAtMs,
    });
  }
  return { index, mappings };
}

function resolveScopeForRequest(
  input: RpcInput<typeof inspectSwarmWorkflowRpc>,
  mappings: Map<string, PaseoAgentMapping>,
  index: AgentIndexSnapshot,
  swarms?: LocalSwarmSummary[],
): { conversationId: string | null; workspaceId: string | null; agentRecordFound: boolean; requestedAgentMatched: boolean } {
  if (input.conversationId && CONV_ID_RE.test(input.conversationId.trim())) {
    const cid = input.conversationId.trim();
    const mapped = mappings.get(cid) ?? null;
    return {
      conversationId: cid,
      workspaceId: mapped?.workspaceId ?? input.workspaceId ?? null,
      agentRecordFound: Boolean(mapped),
      requestedAgentMatched: Boolean(mapped),
    };
  }
  if (input.agentId) {
    const reqAgent = input.agentId.trim();
    const directRec = index.byId.get(reqAgent) ?? null;
    if (directRec) {
      const cid =
        directRec.conversationId && CONV_ID_RE.test(directRec.conversationId)
          ? directRec.conversationId
          : null;
      // Strict agent isolation: when `agentId` resolves to a known Paseo agent record,
      // NEVER fall through to another (possibly older) agent's swarm in the same workspace.
      return {
        conversationId: cid,
        workspaceId: directRec.workspaceId ?? input.workspaceId ?? null,
        agentRecordFound: true,
        requestedAgentMatched: true,
      };
    }
    for (const m of mappings.values()) {
      if (m.agentId === reqAgent) {
        return {
          conversationId: m.conversationId,
          workspaceId: m.workspaceId ?? input.workspaceId ?? null,
          agentRecordFound: true,
          requestedAgentMatched: true,
        };
      }
    }
  }
  if (input.workspaceId) {
    const targetWs = normalizeWorkspaceIdForMatch(input.workspaceId);
    const wsCandidates: PaseoAgentMapping[] = [];
    for (const m of mappings.values()) {
      if (m.workspaceId && normalizeWorkspaceIdForMatch(m.workspaceId) === targetWs) {
        wsCandidates.push(m);
      }
    }
    if (wsCandidates.length > 0) {
      wsCandidates.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      if (swarms && swarms.length > 0) {
        const swarmConvIds = new Set<string>();
        for (const sw of swarms) {
          swarmConvIds.add(sw.swarmId);
          for (const mem of sw.members) {
            if (mem.conversationId) swarmConvIds.add(mem.conversationId);
          }
        }
        // Only prefer a workspace candidate with an active/existing swarm when no newer
        // non-swarm agent was explicitly addressed via `agentId`.
        const withSwarm = wsCandidates.find((c) => swarmConvIds.has(c.conversationId));
        if (withSwarm) {
          return {
            conversationId: withSwarm.conversationId,
            workspaceId: withSwarm.workspaceId ?? input.workspaceId,
            agentRecordFound: true,
            requestedAgentMatched: false,
          };
        }
      }
      return {
        conversationId: wsCandidates[0]!.conversationId,
        workspaceId: wsCandidates[0]!.workspaceId ?? input.workspaceId,
        agentRecordFound: true,
        requestedAgentMatched: false,
      };
    }
    return { conversationId: null, workspaceId: input.workspaceId, agentRecordFound: false, requestedAgentMatched: false };
  }
  return { conversationId: null, workspaceId: null, agentRecordFound: false, requestedAgentMatched: false };
}

async function listAppDataBrainRoots(homeDir = os.homedir()): Promise<
  Array<{
    appData: string;
    brainDir: string;
    label: "agy-cli" | "antigravity-app" | "other";
  }>
> {
  const out: Array<{ appData: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other" }> = [];
  const preferred: Array<{ name: string; label: "agy-cli" | "antigravity-app" }> = [
    { name: "antigravity-cli", label: "agy-cli" },
    { name: "antigravity", label: "antigravity-app" },
  ];
  const seen = new Set<string>();
  for (const item of preferred) {
    const appData = path.join(homeDir, ".gemini", item.name);
    const brainDir = path.join(appData, "brain");
    if (await pathExistsAsync(brainDir)) {
      seen.add(item.name);
      out.push({ appData, brainDir, label: item.label });
    }
  }
  try {
    const geminiDir = path.join(homeDir, ".gemini");
    const entries = await fs.readdir(geminiDir);
    for (const entry of entries) {
      if (entry.startsWith(".") || seen.has(entry)) continue;
      const appData = path.join(geminiDir, entry);
      const brainDir = path.join(appData, "brain");
      if (await pathExistsAsync(brainDir)) {
        out.push({ appData, brainDir, label: "other" });
      }
    }
  } catch {
    // ignore
  }
  return out;
}

async function readMemberRuntimeState(
  appData: string,
  memberName: string,
  memberCid: string,
  raw: Record<string, unknown>,
  membersFileMtimeMs?: number,
  boardDone?: SwarmBoardDoneState | null,
): Promise<{ status: "working" | "waiting" | "stopped" | "killed"; activity?: string }> {
  let rows: Array<Record<string, unknown>> | null = null;
  let transcriptMtimeMs: number | null = null;
  if (memberCid && CONV_ID_RE.test(memberCid)) {
    const tp = path.join(appData, "brain", memberCid, ".system_generated", "logs", "transcript.jsonl");
    const tailRes = await readTranscriptTailChunk(tp, {
      initialBytes: 24 * 1024,
      maxBytes: 24 * 1024,
    });
    if (tailRes?.text) {
      transcriptMtimeMs = tailRes.mtimeMs;
      rows = [];
      for (const ln of tailRes.text.split("\n")) {
        if (!ln.trim()) continue;
        try {
          const parsed = JSON.parse(ln) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            rows.push(parsed as Record<string, unknown>);
          }
        } catch {
          // ignore partial leading line
        }
      }
    }
  }
  const phase = String(raw.phase ?? "").toUpperCase();
  const desiredState = String(raw.desired_state ?? "").toUpperCase();
  const isKilledOrStopped = raw.killed === true || phase === "KILLED" || desiredState === "KILLED" || phase === "STOPPED";
  const looksMidTurn = !isKilledOrStopped && (!rows || rows.length === 0 || !didSwarmTurnEnd(rows));
  const dbTail = looksMidTurn && memberCid && CONV_ID_RE.test(memberCid)
    ? readAntigravityConversationTailStep(memberCid)
    : null;
  const coordinatorDoneWithoutRematch = Boolean(
    boardDone?.hasDone && !boardDone.mentionedAfterDone.has(memberName.trim().toLowerCase()),
  );
  const classified = classifySwarmMemberRuntimeStatus({
    rawMember: raw,
    transcriptRows: rows,
    transcriptMtimeMs,
    membersFileMtimeMs,
    dbTailAborted: dbTail?.isAborted,
    dbTailError: dbTail?.isError,
    dbTailCompletedReply: dbTail?.isCompletedReply,
    coordinatorDoneWithoutRematch,
    nowMs: Date.now(),
  });
  return {
    status: classified.memberState,
    ...(classified.activity ? { activity: classified.activity } : {}),
  };
}

async function discoverSwarmDirEntries(
  homeDir: string,
  bypassCache = false,
): Promise<
  Array<{ appData: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other"; cid: string }>
> {
  const now = Date.now();
  if (!bypassCache) {
    const cached = swarmDirIndexCache.get(homeDir);
    if (cached && now - cached.at < SWARM_DIR_INDEX_TTL_MS) {
      return cached.entries;
    }
  }
  const roots = await listAppDataBrainRoots(homeDir);
  const seen = new Set<string>();
  const entries: Array<{ appData: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other"; cid: string }> = [];
  for (const { appData, brainDir, label } of roots) {
    let convIds: string[] = [];
    try {
      convIds = await fs.readdir(brainDir);
    } catch {
      continue;
    }
    const validCids = convIds.filter((cid) => CONV_ID_RE.test(cid) && !seen.has(cid));
    const hits = await runWithConcurrency(validCids, 24, async (cid) => {
      const membersFile = path.join(brainDir, cid, ".system_generated", "swarm", "members.json");
      return (await pathExistsAsync(membersFile)) ? cid : null;
    });
    for (const cid of hits) {
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      entries.push({ appData, brainDir, label, cid });
    }
  }
  swarmDirIndexCache.set(homeDir, { at: Date.now(), entries });
  return entries;
}

async function readSingleSwarmSummary(
  entry: { appData: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other"; cid: string },
  mappings: Map<string, PaseoAgentMapping>,
): Promise<LocalSwarmSummary | null> {
  const { appData, brainDir, label, cid } = entry;
  const sDir = path.join(brainDir, cid, ".system_generated", "swarm");
  const membersFile = path.join(sDir, "members.json");
  const rawMembers = await readTextSafe(membersFile, 512 * 1024);
  if (!rawMembers) return null;
  try {
    const parsed = JSON.parse(rawMembers) as {
      title?: string;
      members?: Record<string, Record<string, unknown>>;
    };
    const memberEntries = parsed.members && typeof parsed.members === "object" ? Object.entries(parsed.members) : [];
    const boardFile = path.join(sDir, "board.jsonl");
    const [membersStat, boardStat, hasPlan, hasView] = await Promise.all([
      fs.stat(membersFile).catch(() => null),
      fs.stat(boardFile).catch(() => null),
      pathExistsAsync(path.join(sDir, "plan.json")),
      pathExistsAsync(path.join(sDir, "view.json")),
    ]);
    let postCount = 0;
    let updatedAtMs = membersStat?.mtimeMs ?? 0;
    let boardDone: SwarmBoardDoneState | null = null;
    if (boardStat?.isFile()) {
      updatedAtMs = Math.max(updatedAtMs, boardStat.mtimeMs);
      if (boardStat.size <= 4 * 1024 * 1024) {
        try {
          const boardText = await fs.readFile(boardFile, "utf8");
          for (const ln of boardText.split("\n")) {
            if (ln.trim()) postCount += 1;
          }
          boardDone = parseSwarmBoardDoneState(boardText);
        } catch {
          // ignore
        }
      }
    }
    const validMembers = memberEntries.filter(([, mObj]) => Boolean(mObj && typeof mObj === "object"));
    const runtimeResults = await runWithConcurrency(validMembers, 8, async ([mName, mObj]) => {
      const mCid = typeof mObj.conversation_id === "string" ? mObj.conversation_id : "";
      const runtime = await readMemberRuntimeState(appData, mName, mCid, mObj, membersStat?.mtimeMs, boardDone);
      return { mName, mObj, mCid, runtime };
    });
    const members: SwarmMemberSummary[] = [];
    let activeCount = 0;
    let waitingCount = 0;
    let killedCount = 0;
    for (const { mName, mObj, mCid, runtime } of runtimeResults) {
      const status = runtime.status;
      if (status === "working") activeCount += 1;
      else if (status === "killed") killedCount += 1;
      else waitingCount += 1;
      const mapped = mCid ? mappings.get(mCid) ?? null : null;
      members.push({
        name: mName,
        role: typeof mObj.role === "string" ? mObj.role : "worker",
        conversationId: mCid,
        model: typeof mObj.model === "string" ? mObj.model : String(mObj.applied_model ?? ""),
        status,
        wakeMode: typeof mObj.wake_mode === "string" ? mObj.wake_mode : "",
        lastReadSeq: typeof mObj.last_read_seq === "number" ? mObj.last_read_seq : 0,
        killed: Boolean(mObj.killed),
        paseoAgentId: mapped?.agentId ?? null,
        paseoWorkspaceId: mapped?.workspaceId ?? null,
        ...(runtime.activity ? { activity: runtime.activity } : {}),
      });
    }
    const rootMap = mappings.get(cid) ?? null;
    const hasOverview = hasPlan || hasView;
    return {
      swarmId: cid,
      title: (typeof parsed.title === "string" && parsed.title.trim()) || rootMap?.title || `Swarm ${cid.slice(0, 8)}`,
      appDataRoot: appData,
      appDataLabel: label,
      memberCount: members.length,
      activeCount,
      waitingCount,
      killedCount,
      postCount,
      hasOverview,
      hasPlan,
      updatedAtMs,
      paseoAgentId: rootMap?.agentId ?? null,
      paseoWorkspaceId: rootMap?.workspaceId ?? null,
      paseoTitle: rootMap?.title ?? null,
      members,
    };
  } catch {
    return null;
  }
}

export async function listLocalSwarms(
  homeDir = os.homedir(),
  limit = 40,
  options?: { bypassCache?: boolean },
): Promise<LocalSwarmSummary[]> {
  const [mappings, dirEntries] = await Promise.all([
    readPaseoAgentMappings(homeDir, { bypassCache: options?.bypassCache }),
    discoverSwarmDirEntries(homeDir, options?.bypassCache),
  ]);
  const rawSummaries = await runWithConcurrency(dirEntries, 8, (entry) =>
    readSingleSwarmSummary(entry, mappings),
  );
  const swarms = rawSummaries.filter((s): s is LocalSwarmSummary => s !== null);
  swarms.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return swarms.slice(0, limit);
}

export async function readSwarmSnapshotDirect(
  conversationId: string,
  homeDir = os.homedir(),
  prelistedSwarms?: LocalSwarmSummary[],
): Promise<{
  swarmId: string;
  title: string;
  memberCount: number;
  activeCount: number;
  waitingCount: number;
  killedCount: number;
  postCount: number;
  updatedAtMs: number;
  paseoAgentId: string | null;
  paseoWorkspaceId: string | null;
  members: SwarmMemberSummary[];
  messages: SwarmBoardMessage[];
} | null> {
  if (!CONV_ID_RE.test(conversationId)) return null;
  const swarms = prelistedSwarms ?? (await listLocalSwarms(homeDir, 100));
  const hit =
    swarms.find((s) => s.swarmId === conversationId) ??
    swarms.find((s) => s.members.some((m) => m.conversationId === conversationId)) ??
    null;
  if (!hit) return null;
  const boardFile = path.join(hit.appDataRoot, "brain", hit.swarmId, ".system_generated", "swarm", "board.jsonl");
  const messages: SwarmBoardMessage[] = [];
  const raw = await readTextSafe(boardFile, 2 * 1024 * 1024);
  if (raw) {
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as Record<string, unknown>;
        messages.push({
          seq: typeof m.seq === "number" ? m.seq : messages.length + 1,
          agent: typeof m.agent === "string" ? m.agent : "unknown",
          text: typeof m.text === "string" ? m.text.slice(0, 2000) : "",
          time: typeof m.time === "string" ? m.time : "",
          kind: typeof m.kind === "string" ? m.kind : undefined,
          channel: typeof m.channel === "string" ? m.channel : undefined,
        });
      } catch {
        // skip torn line
      }
    }
  }
  return {
    swarmId: hit.swarmId,
    title: hit.title,
    memberCount: hit.memberCount,
    activeCount: hit.activeCount,
    waitingCount: hit.waitingCount,
    killedCount: hit.killedCount,
    postCount: messages.length,
    updatedAtMs: hit.updatedAtMs,
    paseoAgentId: hit.paseoAgentId,
    paseoWorkspaceId: hit.paseoWorkspaceId,
    members: hit.members,
    messages: messages.slice(-120),
  };
}

function unquoteArg(val: unknown): string {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

const WORKFLOW_SCAN_TTL_MS = 12_000;
const workflowScanCache = new Map<string, { at: number; runs: LocalWorkflowRun[] }>();

async function resolveRipgrepExecutable(): Promise<string | null> {
  for (const cand of ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"]) {
    if (await pathExistsAsync(cand)) return cand;
  }
  return "rg";
}

async function discoverWorkflowTranscriptPathsViaRg(
  roots: Array<{ brainDir: string; label: "agy-cli" | "antigravity-app" | "other" }>,
): Promise<Array<{ cid: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other"; mtimeMs: number }> | null> {
  const rgBin = await resolveRipgrepExecutable();
  if (!rgBin || roots.length === 0) return null;
  const brainDirs = roots.map((r) => r.brainDir);
  let stdout = "";
  try {
    const res = await execFileAsync(
      rgBin,
      [
        "--hidden",
        "--no-ignore",
        "--max-depth",
        "4",
        "-l",
        "-F",
        "--no-messages",
        "-g",
        "transcript.jsonl",
        '"run_workflow"',
        ...brainDirs,
      ],
      {
        encoding: "utf8",
        timeout: 4500,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    stdout = res.stdout ?? "";
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === 1) {
      return [];
    }
    return null;
  }
  const seen = new Set<string>();
  const matchedPaths: Array<{ tp: string; cid: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other" }> = [];
  for (const rawPath of stdout.split("\n")) {
    const tp = rawPath.trim();
    if (!tp) continue;
    const owner = roots.find((r) => tp.startsWith(r.brainDir + path.sep));
    if (!owner) continue;
    const rel = path.relative(owner.brainDir, tp);
    const cid = rel.split(path.sep)[0] ?? "";
    const key = `${owner.brainDir}:${cid}`;
    if (!CONV_ID_RE.test(cid) || seen.has(key)) continue;
    seen.add(key);
    matchedPaths.push({ tp, cid, brainDir: owner.brainDir, label: owner.label });
  }
  const statted = await runWithConcurrency(matchedPaths, 16, async (item) => {
    try {
      const st = await fs.stat(item.tp);
      if (st.isFile() && st.size > 0 && st.size <= 32 * 1024 * 1024) {
        return { cid: item.cid, brainDir: item.brainDir, label: item.label, mtimeMs: st.mtimeMs };
      }
    } catch {
      // skip
    }
    return null;
  });
  return statted.filter(
    (h): h is { cid: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other"; mtimeMs: number } =>
      h !== null,
  );
}

export async function listLocalWorkflows(
  homeDir = os.homedir(),
  filterConversationId?: string | null,
  limit = 25,
  options?: { bypassCache?: boolean },
): Promise<LocalWorkflowRun[]> {
  const now = Date.now();
  if (!filterConversationId && !options?.bypassCache) {
    const cached = workflowScanCache.get(homeDir);
    if (cached && now - cached.at < WORKFLOW_SCAN_TTL_MS) {
      return cached.runs.slice(0, limit);
    }
  }

  const [mappings, roots] = await Promise.all([
    readPaseoAgentMappings(homeDir),
    listAppDataBrainRoots(homeDir),
  ]);
  let candidates: Array<{
    cid: string;
    brainDir: string;
    label: "agy-cli" | "antigravity-app" | "other";
    mtimeMs: number;
  }> = [];

  let totalDirCount = 0;
  const rootEntries: Array<{
    brainDir: string;
    label: "agy-cli" | "antigravity-app" | "other";
    entries: string[];
  }> = [];

  for (const { brainDir, label } of roots) {
    let entries: string[] = [];
    if (filterConversationId && CONV_ID_RE.test(filterConversationId)) {
      entries = (await pathExistsAsync(path.join(brainDir, filterConversationId)))
        ? [filterConversationId]
        : [];
    } else {
      try {
        entries = await fs.readdir(brainDir);
      } catch {
        continue;
      }
    }
    totalDirCount += entries.length;
    rootEntries.push({ brainDir, label, entries });
  }

  const rgHits =
    !filterConversationId && totalDirCount > 120
      ? await discoverWorkflowTranscriptPathsViaRg(roots)
      : null;
  if (rgHits !== null) {
    candidates = rgHits;
  } else {
    const toStat: Array<{ cid: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other"; tp: string }> = [];
    for (const { brainDir, label, entries } of rootEntries) {
      for (const cid of entries) {
        if (!CONV_ID_RE.test(cid)) continue;
        toStat.push({
          cid,
          brainDir,
          label,
          tp: path.join(brainDir, cid, ".system_generated", "logs", "transcript.jsonl"),
        });
      }
    }
    const statted = await runWithConcurrency(toStat, 24, async (item) => {
      try {
        const st = await fs.stat(item.tp);
        if (st.isFile() && st.size > 0 && st.size <= 32 * 1024 * 1024) {
          return { cid: item.cid, brainDir: item.brainDir, label: item.label, mtimeMs: st.mtimeMs };
        }
      } catch {
        // skip
      }
      return null;
    });
    candidates = statted.filter(
      (c): c is { cid: string; brainDir: string; label: "agy-cli" | "antigravity-app" | "other"; mtimeMs: number } =>
        c !== null,
    );
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const runs: LocalWorkflowRun[] = [];
  const scannedCap = filterConversationId || rgHits !== null ? candidates.length : Math.min(candidates.length, 400);

  for (let i = 0; i < scannedCap && runs.length < limit; i++) {
    const cand = candidates[i]!;
    const tp = path.join(cand.brainDir, cand.cid, ".system_generated", "logs", "transcript.jsonl");
    const raw = await readTextSafe(tp, 12 * 1024 * 1024);
    if (!raw || !raw.includes('"run_workflow"')) continue;
    const lines = raw.split("\n");
    const rootMap = mappings.get(cand.cid) ?? null;

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]!;
      if (!line.includes('"run_workflow"') || !line.includes('"PLANNER_RESPONSE"')) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const stepIndex = typeof row.step_index === "number" ? row.step_index : li;
      const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      for (const rawTc of tcs) {
        if (!rawTc || typeof rawTc !== "object") continue;
        const tc = rawTc as Record<string, unknown>;
        if (tc.name !== "run_workflow") continue;
        const args = tc.args && typeof tc.args === "object" ? (tc.args as Record<string, unknown>) : {};
        const desc = unquoteArg(args.Description) || "Dynamic workflow";
        const scriptPath = unquoteArg(args.ScriptPath) || null;

        let taskId: string | null = null;
        let logPath: string | null = null;
        let inlineResult = "";
        let explicitStatus: LocalWorkflowRun["status"] = "unknown";
        for (let look = li + 1; look < Math.min(lines.length, li + 10); look++) {
          const lLine = lines[look]!;
          if (lLine.includes('"PLANNER_RESPONSE"') || lLine.includes('"USER_INPUT"')) break;
          if (!lLine.includes('"GENERIC"')) continue;
          try {
            const gRow = JSON.parse(lLine) as Record<string, unknown>;
            const content = typeof gRow.content === "string" ? gRow.content : "";
            const tm = /task id:\s*([A-Za-z0-9_./-]+)/i.exec(content);
            const lm = /Task logs are available at:\s*file:\/\/([^\s\r\n]+)/i.exec(content);
            if (tm?.[1]) taskId = tm[1].trim();
            if (lm?.[1]) logPath = lm[1].trim();
            if (/Workflow\s+"[^"]+"\s+completed/i.test(content)) {
              explicitStatus = "completed";
              inlineResult = content;
            } else if (/Tool is running as a background task/i.test(content)) {
              explicitStatus = "running";
            } else if (gRow.status === "ERROR") {
              explicitStatus = "failed";
              inlineResult = content;
            }
            break;
          } catch {
            // continue
          }
        }
        if (!logPath) {
          const guessLog = path.join(cand.brainDir, cand.cid, ".system_generated", "tasks", `task-${stepIndex + 1}.log`);
          if (await pathExistsAsync(guessLog)) logPath = guessLog;
        }
        if (taskId) {
          for (let look = li + 1; look < lines.length; look++) {
            const sLine = lines[look]!;
            if (!sLine.includes(taskId) || !sLine.includes('"SYSTEM_MESSAGE"')) continue;
            if (/finished with result:/i.test(sLine)) explicitStatus = "completed";
            else if (/failed|was canceled/i.test(sLine)) explicitStatus = "failed";
            break;
          }
        }

        const rawLog = logPath ? (await readTextSafe(logPath, 2 * 1024 * 1024)) ?? "" : "";
        const parsedLog = parseWorkflowTaskLog(rawLog || inlineResult);
        let updatedAtMs = cand.mtimeMs;
        if (logPath) {
          try {
            updatedAtMs = Math.max(updatedAtMs, (await fs.stat(logPath)).mtimeMs);
          } catch {
            // ignore
          }
        }
        const finalStatus =
          explicitStatus === "completed" || explicitStatus === "failed"
            ? explicitStatus
            : parsedLog.inferredStatus !== "unknown"
              ? parsedLog.inferredStatus
              : explicitStatus;

        const mapAgent = (a: (typeof parsedLog.agents)[number]) => {
          const m = a.childConversationId ? mappings.get(a.childConversationId) ?? null : null;
          return {
            ...a,
            paseoAgentId: m?.agentId ?? null,
            paseoWorkspaceId: m?.workspaceId ?? null,
          };
        };

        runs.push({
          id: `${cand.cid}:${stepIndex}`,
          conversationId: cand.cid,
          stepIndex,
          taskId,
          description: desc.slice(0, 240),
          scriptPath,
          logPath,
          status: finalStatus,
          phases: parsedLog.phases.map((p) => ({
            name: p.name,
            logs: p.logs,
            agents: p.agents.map(mapAgent),
          })),
          agents: parsedLog.agents.map(mapAgent),
          output: parsedLog.output || (inlineResult ? inlineResult.slice(0, 1200) : ""),
          logLineCount: parsedLog.logLineCount,
          updatedAtMs,
          appDataLabel: cand.label,
          paseoAgentId: rootMap?.agentId ?? null,
          paseoWorkspaceId: rootMap?.workspaceId ?? null,
          paseoTitle: rootMap?.title ?? null,
        });
      }
    }
  }

  runs.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  if (!filterConversationId) {
    workflowScanCache.set(homeDir, { at: Date.now(), runs });
  }
  return runs.slice(0, limit);
}

async function stopUpstreamChildOnly(): Promise<void> {
  const child = bridge.child;
  bridge.child = null;
  bridge.upstreamPort = null;
  if (child && !child.killed) {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

export async function disposeSwarmBoardBridge(): Promise<void> {
  await stopUpstreamChildOnly();
  const srv = bridge.proxyServer;
  bridge.proxyServer = null;
  bridge.proxyPort = null;
  if (srv) {
    await new Promise<void>((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  if (bridge.fallbackLoaderDir) {
    try {
      await fs.rm(bridge.fallbackLoaderDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    bridge.fallbackLoaderDir = null;
  }
}

async function ensureSwarmBoardBridgeStarted(forceRestart = false, homeDir = os.homedir()): Promise<void> {
  const located = await locateOfficialSwarmBoard(homeDir);
  if (!located) {
    bridge.lastError = "Official Antigravity swarm_board sidecar not found under $HOME/.gemini/antigravity*/builtin/plugins/swarm/sidecars/swarm_board";
    return;
  }

  const checksumChanged =
    Boolean(bridge.upstreamChecksum) &&
    Boolean(located.checksum) &&
    bridge.upstreamChecksum !== located.checksum;
  const dirChanged = Boolean(bridge.upstreamDir) && bridge.upstreamDir !== located.dir;
  const childAlive = Boolean(bridge.child && bridge.child.exitCode === null && !bridge.child.killed && bridge.upstreamPort);
  const proxyAlive = Boolean(bridge.proxyServer && bridge.proxyPort);

  if (!forceRestart && !checksumChanged && !dirChanged && childAlive && proxyAlive) {
    return;
  }

  if (bridge.starting) {
    await bridge.starting;
    return;
  }

  bridge.starting = (async () => {
    try {
      if (forceRestart || checksumChanged || dirChanged || !childAlive) {
        if (bridge.child) bridge.restarts += 1;
        await stopUpstreamChildOnly();
        const upstreamPort = await allocateFreeLoopbackPort();
        const officialLoader = await locateSidecarSdkRegisterLoader(homeDir);
        const loaderPath = officialLoader ?? (await ensureFallbackSidecarSdkLoader());
        bridge.sidecarSdkMode = officialLoader ? "official" : "fallback-shim";

        const childEnv: NodeJS.ProcessEnv = {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:0",
          ANTIGRAVITY_CSRF_TOKEN: bridge.proxyToken,
          ANTIGRAVITY_SIDECAR_WEB_PORT: String(upstreamPort),
          SWARM_OVERVIEW: "true",
          SWARM_GRAPH_TAB: "true",
          SWARM_RAW_TAB: "true",
        };
        // Intentionally omit ANTIGRAVITY_EXECUTABLE_DATA_DIR so official main.mjs reads BOTH
        // $HOME/.gemini/antigravity-cli/brain and $HOME/.gemini/antigravity/brain seamlessly.
        delete childEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
        delete childEnv.NODE_OPTIONS;

        const child = spawn(
          await resolveNodeExecutable(),
          ["--import", pathToFileURL(loaderPath).href, path.join(located.dir, "main.mjs")],
          {
            cwd: located.dir,
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stderrTail = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
        });
        child.on("exit", (code, signal) => {
          if (bridge.child === child) {
            bridge.child = null;
            bridge.upstreamPort = null;
            if (code !== 0 && code !== null) {
              bridge.lastError = stderrTail.trim() || `swarm_board exited (${signal || code})`;
            }
          }
        });
        bridge.child = child;
        bridge.upstreamPort = upstreamPort;
        bridge.upstreamDir = located.dir;
        bridge.upstreamChecksum = located.checksum;

        const ready = await waitForHttpReady(upstreamPort, 6000);
        if (!ready) {
          bridge.lastError = stderrTail.trim() || `swarm_board failed to listen on 127.0.0.1:${upstreamPort}`;
          await stopUpstreamChildOnly();
          return;
        }
        bridge.lastError = null;
      }

      if (!bridge.proxyServer || !bridge.proxyPort) {
        const preloadBody = buildPaseoSwarmPreloadJs();
        const proxy = http.createServer((req, res) => {
          const url = new URL(req.url || "/", "http://127.0.0.1");
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token");
          if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
          }
          if (url.pathname === "/preload.js") {
            res.writeHead(200, {
              "Content-Type": "application/javascript; charset=utf-8",
              "Cache-Control": "no-store",
            });
            res.end(preloadBody);
            return;
          }
          if (url.pathname === "/_sidecar/get-conversation-metadata") {
            let body = "";
            req.on("data", (c) => {
              body += c.toString("utf8");
            });
            req.on("end", () => {
              let cid = "";
              try {
                cid = String((JSON.parse(body || "{}") as { conversationId?: string }).conversationId ?? "");
              } catch {
                cid = "";
              }
              void (cid ? readPaseoAgentMappings(homeDir) : Promise.resolve(new Map<string, PaseoAgentMapping>()))
                .then((map) => map.get(cid) ?? null)
                .catch(() => null)
                .then((mapped) => {
                  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
                  res.end(
                    JSON.stringify({
                      title: mapped?.title ?? "",
                      response: { conversationMetadata: { metadata: { title: mapped?.title ?? "", projectId: "" } } },
                    }),
                  );
                });
            });
            return;
          }
          if (!bridge.upstreamPort) {
            res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: bridge.lastError || "Swarm board upstream not running" }));
            return;
          }
          const upReq = http.request(
            {
              host: "127.0.0.1",
              port: bridge.upstreamPort,
              method: req.method,
              path: `${url.pathname}${url.search}`,
              headers: { ...req.headers, host: `127.0.0.1:${bridge.upstreamPort}` },
            },
            (upRes) => {
              const outHeaders: http.OutgoingHttpHeaders = { ...upRes.headers };
              delete outHeaders["x-frame-options"];
              res.writeHead(upRes.statusCode || 200, outHeaders);
              upRes.pipe(res);
            },
          );
          upReq.on("error", (err) => {
            res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: `Swarm board proxy error: ${err.message}` }));
          });
          req.pipe(upReq);
        });
        await new Promise<void>((resolve, reject) => {
          proxy.once("error", reject);
          proxy.listen(0, "127.0.0.1", () => {
            const addr = proxy.address();
            bridge.proxyServer = proxy;
            bridge.proxyPort = typeof addr === "object" && addr ? addr.port : null;
            resolve();
          });
        });
      }
    } catch (err) {
      bridge.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      bridge.starting = null;
    }
  })();

  await bridge.starting;
}

async function readAgyVersionAndNativeSkills(homeDir = os.homedir()): Promise<{
  agyVersion: string | null;
  nativeSwarmSkillPath: string | null;
  runWorkflowSkillPath: string | null;
}> {
  let agyVersion: string | null = null;
  const nativeSwarmCandidates = [
    path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills", "native_swarm", "SKILL.md"),
    path.join(homeDir, ".gemini", "antigravity", "builtin", "skills", "native_swarm", "SKILL.md"),
  ];
  const runWorkflowCandidates = [
    path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills", "run-workflow", "SKILL.md"),
    path.join(homeDir, ".gemini", "antigravity", "builtin", "skills", "run-workflow", "SKILL.md"),
  ];
  const [cacheJson, swarmChecks, wfChecks] = await Promise.all([
    readTextSafe(path.join(homeDir, ".paseo", "vec-patches", "subharness-slash-cache.json"), 64 * 1024),
    Promise.all(nativeSwarmCandidates.map(pathExistsAsync)),
    Promise.all(runWorkflowCandidates.map(pathExistsAsync)),
  ]);
  if (cacheJson) {
    try {
      const parsed = JSON.parse(cacheJson) as { agy_version?: unknown };
      if (typeof parsed.agy_version === "string" && parsed.agy_version.trim()) {
        agyVersion = parsed.agy_version.trim();
      }
    } catch {
      // ignore
    }
  }
  return {
    agyVersion,
    nativeSwarmSkillPath: nativeSwarmCandidates.find((_, i) => swarmChecks[i]) ?? null,
    runWorkflowSkillPath: runWorkflowCandidates.find((_, i) => wfChecks[i]) ?? null,
  };
}

async function buildBridgeStatus(homeDir = os.homedir()): Promise<SwarmBoardBridgeStatus> {
  const [located, meta] = await Promise.all([
    locateOfficialSwarmBoard(homeDir),
    readAgyVersionAndNativeSkills(homeDir),
  ]);
  const running = Boolean(
    bridge.child &&
      bridge.child.exitCode === null &&
      !bridge.child.killed &&
      bridge.upstreamPort &&
      bridge.proxyServer &&
      bridge.proxyPort,
  );
  const dir = bridge.upstreamDir ?? located?.dir ?? null;
  const [hasHive, hasGif] = dir
    ? await Promise.all([
        pathExistsAsync(path.join(dir, "hive.js")),
        pathExistsAsync(path.join(dir, "gif.js")),
      ])
    : [false, false];
  return {
    running,
    proxyUrl: running && bridge.proxyPort ? `http://127.0.0.1:${bridge.proxyPort}` : null,
    upstreamPort: running ? bridge.upstreamPort : null,
    upstreamDir: dir,
    upstreamChecksum: bridge.upstreamChecksum ?? located?.checksum ?? null,
    sidecarSdkMode: bridge.sidecarSdkMode,
    nativeSwarmSkillPath: meta.nativeSwarmSkillPath,
    runWorkflowSkillPath: meta.runWorkflowSkillPath,
    agyVersion: meta.agyVersion,
    features: {
      overview: true,
      graph: true,
      raw: true,
      hive: hasHive,
      gifExport: hasGif,
    },
    restarts: bridge.restarts,
    lastError: bridge.lastError,
  };
}

function httpGetText(
  urlStr: string,
  timeoutMs = 4000,
  maxBytes = 4 * 1024 * 1024,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (body.length < maxBytes) body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
  });
}

export async function checkOverlayNativeSlashPassthrough(
  homeDir = os.homedir(),
): Promise<{ ok: boolean; detail: string }> {
  const overlayBase = path.join(homeDir, ".paseo", "vec-builtin-plugins");
  let overlayRoot = "";
  try {
    const activeJson = await readTextSafe(path.join(overlayBase, "runtime-active.json"), 16 * 1024);
    if (activeJson) {
      const parsed = JSON.parse(activeJson) as { overlayRoot?: string };
      if (parsed.overlayRoot) {
        overlayRoot = parsed.overlayRoot;
      }
    }
  } catch {
    // fallback below
  }
  if (!overlayRoot || !(await pathExistsAsync(overlayRoot))) {
    try {
      const vers = (await fs.readdir(overlayBase))
        .filter((v) => /^\d+\.\d+/.test(v))
        .sort()
        .reverse();
      if (vers[0]) {
        overlayRoot = path.join(overlayBase, vers[0]);
      }
    } catch {
      // ignore
    }
  }
  if (!overlayRoot) {
    return { ok: false, detail: "vec-builtin-plugins overlay root not found" };
  }
  const verLabel = path.basename(overlayRoot);
  const promptPath = path.join(overlayRoot, "antigravity-provider", "server", "internal", "prompt.ts");
  const promptSrc = await readTextSafe(promptPath, 512 * 1024);
  if (promptSrc) {
    const hasNativeSwarm = /VEC_NATIVE_WORKFLOW_SLASH\s*=\s*new Set\(\[[\s\S]*?"swarm"/.test(promptSrc);
    const hasNativeRunWf = /VEC_NATIVE_WORKFLOW_SLASH\s*=\s*new Set\(\[[\s\S]*?"run-workflow"/.test(promptSrc);
    const noFakeSwarmDirective = !/<SWARM>\nThe user invoked/.test(promptSrc);
    const ok = hasNativeSwarm && hasNativeRunWf && noFakeSwarmDirective;
    return {
      ok,
      detail: ok
        ? `legacy native passthrough active in ${verLabel}/internal/prompt.ts`
        : `swarm=${hasNativeSwarm} run-workflow=${hasNativeRunWf} noFakeDirective=${noFakeSwarmDirective}`,
    };
  }

  // Paseo 0.17.4+ ACP Antigravity provider: MUST carry `vec-acp-slash-v1` (inline workflow hoisting,
  // `<PASEO_SWARM_BOARD>` guidance, server-side 0-token `/swarm board` guard) AND deferred-tool exemption
  // for `swarm`/`run_workflow`. Bare `runAcpProvider` drops inline `/swarm` and `/swarm board` guards.
  const providerPath = path.join(overlayRoot, "antigravity-provider", "server", "provider.ts");
  const providerSrc = await readTextSafe(providerPath, 1024 * 1024);
  if (!providerSrc) {
    return { ok: false, detail: `neither internal/prompt.ts nor ACP server/provider.ts found in ${verLabel}` };
  }
  const hasAcpProvider = /\brunAcpProvider\b/.test(providerSrc);
  const noFakeSwarmDirective = !/<SWARM>\nThe user invoked/.test(providerSrc);
  const hasAcpSlashWrapper =
    providerSrc.includes("vec-acp-slash-v1") &&
    /\bvecAcpTransformSlashPrompt\b/.test(providerSrc) &&
    providerSrc.includes("<PASEO_SWARM_BOARD>") &&
    /\bvecSlashIsSwarmBoardUiCommand\b/.test(providerSrc);
  const hasDeferredExemptSwarm =
    /VEC_DEFERRED_EXEMPT_TOOLS\s*=\s*new Set\(\[[\s\S]*?"swarm"/.test(providerSrc) &&
    /VEC_DEFERRED_EXEMPT_TOOLS\s*=\s*new Set\(\[[\s\S]*?"run_workflow"/.test(providerSrc);
  const ok = hasAcpProvider && noFakeSwarmDirective && hasAcpSlashWrapper && hasDeferredExemptSwarm;
  return {
    ok,
    detail: ok
      ? `ACP slash wrapper (vec-acp-slash-v1) & deferredExempt active in ${verLabel}/server/provider.ts`
      : `acpProvider=${hasAcpProvider} acpSlashWrapper=${hasAcpSlashWrapper} deferredExempt=${hasDeferredExemptSwarm} noFakeDirective=${noFakeSwarmDirective} (run antigravity-ops doctor --fix)`,
  };
}

async function readSwarmDirectByConversationId(
  cid: string,
  homeDir: string,
  mappings: Map<string, PaseoAgentMapping>,
): Promise<LocalSwarmSummary | null> {
  if (!CONV_ID_RE.test(cid)) return null;
  for (const { appData, brainDir, label } of await listAppDataBrainRoots(homeDir)) {
    const membersFile = path.join(brainDir, cid, ".system_generated", "swarm", "members.json");
    if (await pathExistsAsync(membersFile)) {
      return readSingleSwarmSummary({ appData, brainDir, label, cid }, mappings);
    }
  }
  return null;
}

export async function handleInspectSwarmWorkflow(
  input: RpcInput<typeof inspectSwarmWorkflowRpc>,
  _context?: PluginHandlerContext,
  options?: { homeDir?: string },
): Promise<RpcOutput<typeof inspectSwarmWorkflowRpc>> {
  const startedAt = Date.now();
  const homeDir = options?.homeDir ?? os.homedir();
  const action = input.action ?? "status";
  const limit = input.limit ?? 30;
  const forceFresh = action === "probe" || action === "restart_board";
  let { index, mappings } = await readAgentIndexAndMappings(homeDir, {
    bypassCache: forceFresh,
  });

  if (action === "ensure_board_server" || action === "probe" || action === "restart_board") {
    await ensureSwarmBoardBridgeStarted(action === "restart_board", homeDir);
  }

  const hasExplicitScope = Boolean(input.conversationId || input.agentId || input.workspaceId);

  // Self-healing cache miss recovery: when an explicit new agent/workspace misses in the
  // 3s warm agent-index cache (including a brand-new `agentId` inside an existing workspace!),
  // force one immediate incremental refresh before concluding or falling back.
  let preScope = resolveScopeForRequest(input, mappings, index);
  const needsFreshAgentIndex =
    hasExplicitScope &&
    !forceFresh &&
    ((Boolean(input.agentId) && !preScope.requestedAgentMatched) ||
      (!preScope.conversationId && Boolean(input.agentId || input.workspaceId)));
  if (needsFreshAgentIndex) {
    const refreshed = await readAgentIndexAndMappings(homeDir, { bypassCache: true });
    index = refreshed.index;
    mappings = refreshed.mappings;
    const retryScope = resolveScopeForRequest(input, mappings, index);
    if (retryScope.requestedAgentMatched || retryScope.conversationId || retryScope.agentRecordFound) {
      autoHealedCacheMissesTotal += 1;
    }
    preScope = retryScope;
  }

  // O(1) fast path for live card / header polling: avoid scanning all 1,100+ brain dirs when
  // the scoped conversation directly owns `.system_generated/swarm/members.json`.
  if (action === "inspect_swarm_snapshot" && hasExplicitScope) {
    const directCid = preScope.conversationId;
    if (directCid) {
      const directSummary = await readSwarmDirectByConversationId(directCid, homeDir, mappings);
      if (directSummary) {
        const [snap, bridgeStatus] = await Promise.all([
          readSwarmSnapshotDirect(directCid, homeDir, [directSummary]),
          buildBridgeStatus(homeDir),
        ]);
        return {
          ok: true,
          action,
          resolvedConversationId: directCid,
          resolvedWorkspaceId: preScope.workspaceId ?? directSummary.paseoWorkspaceId ?? null,
          scopeStatus: "owned",
          autoHealedCacheMisses: autoHealedCacheMissesTotal,
          bridge: bridgeStatus,
          swarms: [directSummary],
          workflows: [],
          activeSwarmSnapshot: snap,
          probe: null,
          message: `Swarm snapshot (${directSummary.title}) · ${directSummary.memberCount}m · ${directSummary.postCount}p`,
          durationMs: Date.now() - startedAt,
        };
      }
    }
  }

  const swarms = await listLocalSwarms(homeDir, Math.max(limit, 50), {
    bypassCache: forceFresh,
  });
  let resolvedScope = resolveScopeForRequest(input, mappings, index, swarms);
  const resolvedConversationId = resolvedScope.conversationId;
  const resolvedWorkspaceId = resolvedScope.workspaceId;

  // Self-healing fresh swarm discovery: if the scoped conversation's `members.json` was just
  // created within the 10s `swarmDirIndexCache` TTL, read it directly in O(1) and refresh cache.
  if (
    resolvedConversationId &&
    !swarms.some((s) => swarmMatchesConversation(s, resolvedConversationId))
  ) {
    const freshOwn = await readSwarmDirectByConversationId(resolvedConversationId, homeDir, mappings);
    if (freshOwn) {
      swarmDirIndexCache.delete(homeDir);
      autoHealedCacheMissesTotal += 1;
      swarms.unshift(freshOwn);
      swarms.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      resolvedScope = resolveScopeForRequest(input, mappings, index, swarms);
    }
  }

  const skipWorkflowScan =
    action === "inspect_swarm_snapshot" || action === "list_swarms" || action === "status";
  const cachedWorkflows = skipWorkflowScan ? (workflowScanCache.get(homeDir)?.runs.slice(0, limit) ?? []) : [];
  const workflows = skipWorkflowScan
    ? cachedWorkflows
    : await listLocalWorkflows(
        homeDir,
        action === "list_workflows" ? resolvedConversationId : null,
        limit,
        { bypassCache: action === "restart_board" || action === "list_workflows" },
      );

  // Strict scope isolation invariant: whenever ANY explicit scope (`workspaceId`, `agentId`, or
  // `conversationId`) is provided, NEVER silently substitute `swarms[0]` from an unrelated thread.
  // Unscoped calls (e.g. global Settings `probe` or global `status`) may still inspect a sample swarm.
  const targetCid = hasExplicitScope
    ? resolvedConversationId
    : (resolvedConversationId ?? swarms[0]?.swarmId ?? null);
  const [activeSwarmSnapshot, bridgeStatus] = await Promise.all([
    targetCid &&
    (action === "inspect_swarm_snapshot" || action === "status" || action === "ensure_board_server")
      ? readSwarmSnapshotDirect(targetCid, homeDir, swarms)
      : Promise.resolve(null),
    buildBridgeStatus(homeDir),
  ]);

  const scopeStatus: "owned" | "awaiting_swarm" | "unscoped" | "manual_other" = !hasExplicitScope
    ? "unscoped"
    : activeSwarmSnapshot
      ? input.conversationId &&
        input.workspaceId &&
        activeSwarmSnapshot.paseoWorkspaceId &&
        normalizeWorkspaceIdForMatch(activeSwarmSnapshot.paseoWorkspaceId) !==
          normalizeWorkspaceIdForMatch(input.workspaceId)
        ? "manual_other"
        : "owned"
      : "awaiting_swarm";

  const returnedSwarms = swarms.slice(0, limit);
  let probeResult: RpcOutput<typeof inspectSwarmWorkflowRpc>["probe"] = null;

  if (action === "probe") {
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
    checks.push({
      name: "official_swarm_board_assets",
      ok: Boolean(bridgeStatus.upstreamDir),
      detail: bridgeStatus.upstreamDir ?? "Missing official swarm_board directory",
    });
    checks.push({
      name: "native_swarm_skill",
      ok: Boolean(bridgeStatus.nativeSwarmSkillPath),
      detail: bridgeStatus.nativeSwarmSkillPath ?? "Missing native_swarm/SKILL.md",
    });
    checks.push({
      name: "run_workflow_skill",
      ok: Boolean(bridgeStatus.runWorkflowSkillPath),
      detail: bridgeStatus.runWorkflowSkillPath ?? "Missing run-workflow/SKILL.md",
    });
    const passthrough = await checkOverlayNativeSlashPassthrough(homeDir);
    checks.push({
      name: "native_slash_passthrough",
      ok: passthrough.ok,
      detail: passthrough.detail,
    });
    const acpSampleCid = "95419fba-7653-4994-9ab3-4787f74761e2";
    const acpParsed = extractAntigravityConversationIdFromAgentDoc({
      persistence: {
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: acpSampleCid } })}`,
        metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: acpSampleCid } } },
      },
    });
    const fakeScope = resolveScopeForRequest(
      { action: "ensure_board_server", workspaceId: "wks___probe_isolation_sentinel___" },
      mappings,
      index,
      swarms,
    );
    const scopeGuardOk = acpParsed === acpSampleCid && fakeScope.conversationId === null;
    checks.push({
      name: "scope_isolation_guard",
      ok: scopeGuardOk,
      detail: scopeGuardOk
        ? `strict workspace isolation active · ACP data.sessionId=ok · autoHealed=${autoHealedCacheMissesTotal}`
        : `acpParsed=${String(acpParsed)} fakeScopeCid=${String(fakeScope.conversationId)}`,
    });

    const probeNowMs = Date.now();
    const longWorking = classifySwarmMemberRuntimeStatus({
      rawMember: { phase: "RUNNING", wake_mode: "working", killed: false },
      transcriptRows: [
        { type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: { Path: '"/tmp/a.ts"' } }] },
      ],
      transcriptMtimeMs: probeNowMs - 240_000,
      nowMs: probeNowMs,
    });
    const standbyMember = classifySwarmMemberRuntimeStatus({
      rawMember: { phase: "RUNNING", wake_mode: "mentions", killed: false },
      transcriptRows: [
        { type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait", args: {} }] },
        { type: "GENERIC", status: "DONE", content: "parked" },
      ],
      transcriptMtimeMs: probeNowMs - 45_000,
      nowMs: probeNowMs,
    });
    const standbyLifecycle = summarizeSwarmLifecycle({
      swarmId: "probe-swarm",
      title: "Probe",
      members: [
        {
          name: "worker-a",
          role: "worker",
          memberState: standbyMember.memberState,
          subagentStatus: standbyMember.subagentStatus,
        },
        { name: "monitor", role: "worker", memberState: "waiting", subagentStatus: "completed" },
      ],
    });
    const finishedWithMonitor = summarizeSwarmLifecycle({
      swarmId: "probe-done",
      title: "Done Probe",
      members: [
        { name: "worker-a", role: "worker", memberState: "killed", subagentStatus: "completed" },
        { name: "monitor", role: "worker", memberState: "waiting", subagentStatus: "completed" },
      ],
    });
    const inactiveDonePlan = planSidebarTreePresentation({
      tree: {
        agentId: "ag-probe",
        workspaceId: "wks_probe",
        rootConversationId: "probe-done",
        subagentSummary: {
          total: 2,
          running: 0,
          completed: 2,
          failed: 0,
          maxDepth: 1,
          totalSubagentSteps: 10,
        },
        swarmMeta: finishedWithMonitor,
        flatSubagents: [
          {
            conversationId: "c1",
            parentConversationId: "probe-done",
            depth: 1,
            subAgentType: "Swarm Worker",
            role: "worker-a",
            status: "completed",
            swarmMemberState: "killed",
            stepCount: 8,
            updatedAt: "",
          },
        ],
      },
      isActiveWorkspace: false,
      allArchived: false,
      formatNodeName: (n) => n.role || n.subAgentType,
    });
    const sidebarSsotOk =
      longWorking.memberState === "working" &&
      longWorking.subagentStatus === "running" &&
      standbyMember.memberState === "waiting" &&
      standbyLifecycle.phase === "standby" &&
      standbyLifecycle.inProgress === true &&
      finishedWithMonitor.phase === "completed" &&
      // Default since sidebar schema v2 (T-195): a finished Swarm on a background thread stays
      // mounted as one collapsed line; only an archived parent hides it.
      inactiveDonePlan.visible === true &&
      inactiveDonePlan.collapsed === true;
    checks.push({
      name: "sidebar_swarm_state_ssot",
      ok: sidebarSsotOk,
      detail: sidebarSsotOk
        ? "4m working preserved · standby != done · monitor folded · inactive finished kept as 1 collapsed line"
        : `longWorking=${longWorking.memberState} standby=${standbyLifecycle.phase} doneWithMon=${finishedWithMonitor.phase} inactiveVis=${String(inactiveDonePlan.visible)} inactiveCollapsed=${String(inactiveDonePlan.collapsed)}`,
    });

    let httpStatus: number | null = null;
    let preloadOk = false;
    let apiSwarmOk = false;
    if (bridgeStatus.running && bridgeStatus.proxyUrl) {
      try {
        const indexRes = await httpGetText(`${bridgeStatus.proxyUrl}/`);
        httpStatus = indexRes.status;
        checks.push({
          name: "swarm_board_index_http",
          ok: indexRes.status === 200 && indexRes.body.includes("swarm-board"),
          detail: `HTTP ${indexRes.status} (${indexRes.body.length} bytes)`,
        });
      } catch (err) {
        checks.push({
          name: "swarm_board_index_http",
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        const preRes = await httpGetText(`${bridgeStatus.proxyUrl}/preload.js`);
        preloadOk = preRes.status === 200 && preRes.body.includes("paseo-swarm-open-conversation");
        checks.push({
          name: "paseo_preload_bridge",
          ok: preloadOk,
          detail: `HTTP ${preRes.status} (${preRes.body.length} bytes)`,
        });
      } catch (err) {
        checks.push({
          name: "paseo_preload_bridge",
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        const sampleCid = targetCid ?? "00000000-0000-0000-0000-000000000000";
        const apiRes = await httpGetText(
          `${bridgeStatus.proxyUrl}/api/swarm?conversationId=${encodeURIComponent(sampleCid)}`,
        );
        const parsedApi = JSON.parse(apiRes.body) as { conversationId?: unknown };
        apiSwarmOk = apiRes.status === 200 && typeof parsedApi === "object" && parsedApi !== null;
        checks.push({
          name: "official_api_swarm",
          ok: apiSwarmOk,
          detail: `HTTP ${apiRes.status} (cid=${sampleCid.slice(0, 8)}, swarms=${swarms.length})`,
        });
      } catch (err) {
        checks.push({
          name: "official_api_swarm",
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      checks.push({
        name: "swarm_board_bridge_running",
        ok: false,
        detail: bridgeStatus.lastError ?? "Bridge not running",
      });
    }

    const allOk = checks.every((c) => c.ok);
    probeResult = {
      ok: allOk,
      httpStatus,
      preloadOk,
      apiSwarmOk,
      nativeSlashPassthroughOk: passthrough.ok,
      checks,
    };
  }

  const ok =
    action === "probe"
      ? Boolean(probeResult?.ok)
      : action === "ensure_board_server" || action === "restart_board"
        ? bridgeStatus.running
        : true;

  return {
    ok,
    action,
    resolvedConversationId,
    resolvedWorkspaceId,
    scopeStatus,
    autoHealedCacheMisses: autoHealedCacheMissesTotal,
    bridge: bridgeStatus,
    swarms: returnedSwarms,
    workflows,
    activeSwarmSnapshot,
    probe: probeResult,
    message: ok
      ? `Swarm Bridge ${bridgeStatus.running ? `live (${bridgeStatus.proxyUrl})` : "standby"} · ${returnedSwarms.length} swarm(s) · ${workflows.length} workflow(s)`
      : `Swarm Bridge issue: ${bridgeStatus.lastError ?? "probe check failed"}`,
    durationMs: Date.now() - startedAt,
  };
}
