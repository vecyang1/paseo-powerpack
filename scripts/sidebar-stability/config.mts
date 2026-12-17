/** Arguments and marker names shared by the sidebar stability check (entry: ../sidebar-stability-e2e.mts). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
export const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
export const PORT = Number(argValue("--port") || 6798) || 6798;
export const FOREIGN = args.includes("--foreign-writer");
export const SESSION_WS = argValue("--session-workspace") ?? process.env.PASEO_WORKSPACE_ID;
export const APP = "/Applications/Paseo.app/Contents";
export const JSON_OUT = argValue("--json");
export const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-sidebar-stability-e2e");
export const ONLY = argValue("--only")?.split(",").map((s) => s.trim().toUpperCase());
export const IDLE_MS = Number(argValue("--idle-ms") || 20_000) || 20_000;
export const VIEWPORT = { width: 1440, height: 900 };
export const QUIET_MS = 1500;
export const PLUGIN_ID = "file-inspector-finder";

// Marker names from client/sidebar-child-sessions-web.ts and client/model-brand-icon-web.ts.
export const STYLE_ID = "paseo-finder-sidebar-child-sessions-style";
export const PREFS_KEY = "paseo:finder-plugin:sidebar-child-sessions";
export const LIGHT_ROW = '[data-testid="paseo-finder-sidebar-child-row"][data-agent-id]';
export const NATIVE_ROW = '[data-testid^="sidebar-workspace-row-"]';
export const FW_MS = Number(argValue("--fw-ms") || 20_000) || 20_000;
/** How often the simulated older copy rewrites; slower than 300 ms it also stops reacting to hover. */
export const FW_PERIOD_MS = Number(argValue("--fw-period") || 300) || 300;
export const PASEO_HOME = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
export const PLUGIN_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

export type Page = any;

export function localServerId(): string | null {
  try {
    return fs.readFileSync(path.join(PASEO_HOME, "server-id"), "utf8").trim() || null;
  } catch {
    return null;
  }
}
