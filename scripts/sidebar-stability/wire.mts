/**
 * The page's WebSocket to the local daemon, intercepted so a locally compiled client bundle takes
 * the place of the daemon's one in the plugin catalog. Used by family U and by `--bundle`.
 * The daemon gets what the page would have sent; with `settingsStayInPage`, plugin settings writes
 * are answered here and never forwarded, so a Settings control can be operated without a write.
 */
import { sha256, type ClientBuild } from "./bundle-build.mts";
import { PLUGIN_ID, PORT } from "./config.mts";

const REPORT_RPC = "finder.report_flaps";

/** In page, before the app: record every plugin bundle it evaluates and every plugin warning. */
export function installEvalProbe(pluginId: string): void {
  const w = window as any;
  const probe = (w.__t196probe = { sources: [] as string[], warns: [] as any[] });
  const note = (args: unknown[]) => {
    const body = String(args[args.length - 1] ?? "");
    if (body.includes(`/${pluginId}/index.client.js`)) probe.sources.push(body.slice(body.indexOf("return (\n") + 9, body.lastIndexOf("\n);\n//# sourceURL=")));
  };
  const Native = window.Function;
  (w as any).Function = new Proxy(Native, {
    apply: (target, self, args) => (note(args), Reflect.apply(target, self, args)),
    construct: (target, args, newTarget) => (note(args), Reflect.construct(target, args, newTarget)),
  });
  for (const level of ["warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: any[]) => {
      const head = String(args[0]);
      if (head.startsWith("[Plugins]") || head.startsWith("[paseo-powerpack]")) {
        const error = args[1];
        probe.warns.push({ head, error: error ? `${error.name ?? "Error"}: ${String(error.message ?? error).split("\n")[0]}` : null, frame: String(error?.stack ?? "").split("\n")[1]?.trim() ?? null });
      }
      original(...args);
    };
  }
}

export interface Wire {
  /** The bundle the catalog should carry for the plugin; null leaves the plugin out. */
  target: ClientBuild | null;
  /** Sends the page the status the daemon sends after a reload; set once the subscription is known. */
  inject: (() => void) | null;
  subscribeRequestId: string | null;
  daemonBundleSha: string | null;
  rewrites: number;
  realCatalogChanges: number;
  reports: Array<{ requestId: string; instanceId: string | null; failedInstallers: unknown; reply: "ok" | "error" | "none"; error: string | null }>;
  settingsStayInPage: boolean;
  settings: { values: unknown; revision: string } | null;
  settingsReads: Set<string>;
  heldWrites: number;
}

export const findDeep = (value: any, match: (node: any) => boolean): any => {
  if (!value || typeof value !== "object") return null;
  if (match(value)) return value;
  for (const child of Object.values(value)) {
    const hit = findDeep(child, match);
    if (hit) return hit;
  }
  return null;
};

/**
 * The daemon splits a large catalog answer into binary chunks when the page says it can take
 * them. Dropping that from `hello` keeps every session message one text frame we can read.
 */
function plainFrames(data: string): string {
  if (!data.startsWith('{"type":"hello"')) return data;
  const hello = JSON.parse(data);
  for (const key of Object.keys(hello.capabilities ?? {})) if (/chunking|frame_?codec/i.test(key)) delete hello.capabilities[key];
  return JSON.stringify(hello);
}

function noteFromPage(wire: Wire, data: string): void {
  if (data.includes("status.plugin_catalog_changed")) {
    const request = JSON.parse(data).message;
    // Only this daemon's own subscription; other hosts' travel as strings inside routed frames.
    if (request?.type === "session.events.set_subscription.request") wire.subscribeRequestId = request.requestId;
  }
  if (!data.includes(REPORT_RPC)) return;
  const message = JSON.parse(data);
  const call = findDeep(message, (n) => typeof n.requestId === "string");
  const report = findDeep(message, (n) => typeof n.instanceId === "string");
  wire.reports.push({ requestId: call?.requestId ?? "", instanceId: report?.instanceId ?? null, failedInstallers: report?.failedInstallers ?? null, reply: "none", error: null });
}

/** Returns what the page should receive for one message from the daemon. */
function relayToPage(wire: Wire, data: string, send: (text: string) => void): string {
  if (wire.subscribeRequestId && data.includes(wire.subscribeRequestId)) {
    const subscriptionId = JSON.parse(data).message?.payload?.subscriptionId;
    if (subscriptionId) wire.inject = () => send(JSON.stringify({ type: "session", message: { type: "status", payload: { status: "plugin_catalog_changed", pluginId: PLUGIN_ID, subscriptionId } } }));
  }
  if (data.includes("plugin_catalog_changed")) {
    const pushed = JSON.parse(data).message;
    if (pushed?.type === "status" && pushed.payload?.pluginId === PLUGIN_ID) wire.realCatalogChanges += 1;
  }
  for (const report of wire.reports) {
    if (report.reply !== "none" || !report.requestId || !data.includes(report.requestId)) continue;
    const message = JSON.parse(data);
    const failed = findDeep(message, (n) => n.type === "rpc_error" || typeof n.error === "string" || n.error?.message);
    report.reply = failed ? "error" : "ok";
    report.error = failed ? JSON.stringify(message.message?.payload ?? failed).replace(/"requestId":"[^"]*",?/, "").slice(0, 300) : null;
  }
  if (!data.includes("plugin.catalog.get.response")) return data;
  const message = JSON.parse(data);
  const response = findDeep(message, (n) => n.type === "plugin.catalog.get.response");
  const plugins: any[] = response?.payload?.plugins;
  const at = plugins?.findIndex((p) => p.id === PLUGIN_ID) ?? -1;
  if (at < 0) return data;
  if (plugins[at].clientBundle && !wire.daemonBundleSha) wire.daemonBundleSha = sha256(plugins[at].clientBundle);
  if (wire.target) {
    plugins[at].clientBundle = wire.target.bundle;
    delete plugins[at].clientBundleHash;
  } else plugins.splice(at, 1);
  wire.rewrites += 1;
  return JSON.stringify(message);
}

export const createWire = (target: ClientBuild | null): Wire => ({ target, inject: null, subscribeRequestId: null, daemonBundleSha: null, rewrites: 0, realCatalogChanges: 0, reports: [], settingsStayInPage: false, settings: null, settingsReads: new Set(), heldWrites: 0 });

const SETTINGS_RPC = "settings.finder-settings.";

/** True when the frame was a settings write and has been answered here. */
function answerSettingsWrite(wire: Wire, data: string, send: (text: string) => void): boolean {
  if (!wire.settingsStayInPage || !data.includes(SETTINGS_RPC)) return false;
  const request = JSON.parse(data).message;
  if (request?.method === `${SETTINGS_RPC}read`) wire.settingsReads.add(request.requestId);
  if (request?.method === `${SETTINGS_RPC}reset`) throw new Error("the check never resets settings");
  if (request?.method !== `${SETTINGS_RPC}write`) return false;
  wire.heldWrites += 1;
  wire.settings = { values: request.input.values, revision: `t196-${wire.heldWrites}` };
  send(JSON.stringify({ type: "session", message: { type: "plugin.rpc.invoke.response", payload: { requestId: request.requestId, output: { status: "saved", ...wire.settings } } } }));
  return true;
}

/** Later reads return what the page saved. */
function withPageSettings(wire: Wire, data: string): string {
  if (!wire.settings || ![...wire.settingsReads].some((id) => data.includes(id))) return data;
  const message = JSON.parse(data);
  const output = message.message?.payload?.output;
  if (output?.status !== "ready") return data;
  Object.assign(output, wire.settings);
  return JSON.stringify(message);
}

/** Call before any init script that wraps WebSocket: the socket guard must wrap the intercepted one. */
export async function attachWire(page: any, wire: Wire): Promise<void> {
  await page.routeWebSocket(new RegExp(`(localhost|127\\.0\\.0\\.1):${PORT}/`), (socket: any) => {
    const daemon = socket.connectToServer();
    socket.onMessage((data: string | Buffer) => {
      if (typeof data !== "string") return daemon.send(data);
      if (answerSettingsWrite(wire, data, (text) => socket.send(text))) return;
      noteFromPage(wire, data);
      daemon.send(plainFrames(data));
    });
    daemon.onMessage((data: string | Buffer) => socket.send(typeof data === "string" ? relayToPage(wire, withPageSettings(wire, data), (text) => socket.send(text)) : data));
  });
}

export type Probe = { sources: string[]; warns: Array<{ head: string; error: string | null; frame: string | null }> };
export const probeOf = (page: any): Promise<Probe> => page.evaluate(() => (window as any).__t196probe);
/** Identity of every build of this plugin the page evaluated, oldest first. */
export const evaluatedShas = async (page: any): Promise<string[]> => (await probeOf(page)).sources.map((s) => sha256(s));
export const failedToEvaluate = async (page: any, since = 0) => (await probeOf(page)).warns.slice(since).find((w) => w.head.includes("Failed to evaluate") && w.head.includes(PLUGIN_ID));
