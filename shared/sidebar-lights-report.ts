import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * What one Paseo window's sidebar actually shows for sub-sessions, reported by the plugin client
 * so an agent can read it without seeing the screen (2026-11-28: Vec saw a green light on a
 * running session and nothing outside the window could tell which code or data drew it).
 *
 * Read: `~/.paseo/file-inspector-finder/sidebar-lights.json` (latest report per window) and
 * `sidebar-lights.jsonl` (every change). Only a window running this code reports, so a window
 * missing from the file after `paseo plugin reload` is still on older client code.
 */

/** Bump when the light rules change, so a report names the rules that drew it. */
export const SIDEBAR_LIGHT_RULES = "running-first+group-ring+workspace-status@2026-11-28";

const RowSchema = z.object({
  agentId: z.string(),
  title: z.string(),
  /** Row `data-state` (running | attention | idle) and brand-icon pip as drawn. */
  state: z.string(),
  pip: z.string(),
});

const AgentViewSchema = z.object({
  agentId: z.string(),
  /** The window's own store record, which is what the rows are drawn from. */
  status: z.string().nullable(),
  turn: z.string().nullable(),
  attention: z.string().nullable(),
  /** Paseo's live `workspace.status` for the session's workspace (what Paseo draws on its row). */
  workspaceStatus: z.string().nullable(),
});

const ParentSchema = z.object({
  workspaceId: z.string(),
  title: z.string(),
  /** Paseo's own status badge label on that row (localized), null when it draws none. */
  nativeBadge: z.string().nullable(),
  /** True when the plugin's running ring is drawn over it. */
  ring: z.boolean(),
});

export const SidebarLightsReportSchema = z.object({
  instanceId: z.string(),
  loadedAt: z.string(),
  rules: z.string(),
  userAgent: z.string(),
  rows: z.array(RowSchema),
  parents: z.array(ParentSchema),
  agents: z.array(AgentViewSchema),
});

export type SidebarLightsReport = z.infer<typeof SidebarLightsReportSchema>;

export const reportSidebarLightsRpc = defineRpc({
  name: "finder.report_sidebar_lights",
  input: SidebarLightsReportSchema,
  output: z.object({ ok: z.boolean() }),
});

/** Stable signature of what is on screen, so the client only reports changes. */
export function sidebarLightsSignature(report: Omit<SidebarLightsReport, "instanceId" | "loadedAt" | "userAgent">): string {
  return JSON.stringify([report.rules, report.rows, report.parents, report.agents]);
}
