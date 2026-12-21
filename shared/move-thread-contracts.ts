import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const WORKSPACE_MOVE_HEADER_BUTTON_MODES = [
  "mobile_compact",
  "all_platforms",
  "off",
] as const;

export type WorkspaceMoveHeaderButtonMode =
  (typeof WORKSPACE_MOVE_HEADER_BUTTON_MODES)[number];

/** Matches `PASEO_COMPACT_VIEWPORT_MAX_WIDTH` in `shared/workspace-labels.ts` without a circular import through `shared/contracts.ts`. */
export const PASEO_COMPACT_VIEWPORT_MAX_WIDTH = 600;

export function isWorkspaceMoveHeaderButtonMode(
  value: unknown,
): value is WorkspaceMoveHeaderButtonMode {
  return (
    value === "mobile_compact" ||
    value === "all_platforms" ||
    value === "off"
  );
}

export function shouldShowWorkspaceMoveHeaderButton(input: {
  mode: WorkspaceMoveHeaderButtonMode;
  platformOS: string;
  viewportWidth?: number | null;
}): boolean {
  if (input.mode === "off") return false;
  if (input.mode === "all_platforms") return true;
  if (input.platformOS !== "web") return true;
  return (
    typeof input.viewportWidth === "number" &&
    Number.isFinite(input.viewportWidth) &&
    input.viewportWidth < PASEO_COMPACT_VIEWPORT_MAX_WIDTH
  );
}

export const MoveThreadModeSchema = z.enum(["project_only", "move_cwd"]);
export type MoveThreadMode = z.infer<typeof MoveThreadModeSchema>;

export const MoveThreadShortcutPresetSchema = z.enum([
  "alt_m",
  "cmd_ctrl_m",
  "ctrl_shift_m",
  "custom",
]);
export type MoveThreadShortcutPreset = z.infer<typeof MoveThreadShortcutPresetSchema>;

export const MOVE_THREAD_PRESET_TO_SPEC: Record<
  Exclude<MoveThreadShortcutPreset, "custom">,
  string
> = {
  alt_m: "Alt+M",
  cmd_ctrl_m: "Cmd+Ctrl+M",
  ctrl_shift_m: "Ctrl+Shift+M",
};

export const MoveThreadConfigSchema = z.object({
  enabled: z.boolean().default(true),
  shortcutPreset: MoveThreadShortcutPresetSchema.default("alt_m"),
  customShortcut: z.string().default("Alt+M"),
  defaultMode: MoveThreadModeSchema.default("project_only"),
  includeChildWorkspacesByDefault: z.boolean().default(true),
});
export type MoveThreadConfig = z.infer<typeof MoveThreadConfigSchema>;

export const DEFAULT_MOVE_THREAD_CONFIG: MoveThreadConfig = {
  enabled: true,
  shortcutPreset: "alt_m",
  customShortcut: "Alt+M",
  defaultMode: "project_only",
  includeChildWorkspacesByDefault: true,
};

export const MoveThreadIssueSchema = z.object({
  code: z.string(),
  message: z.string(),
});
export type MoveThreadIssue = z.infer<typeof MoveThreadIssueSchema>;

const NullishToEmptyString = z
  .string()
  .nullish()
  .transform((v) => v ?? "");

export const MoveThreadAgentCompatSchema = z.object({
  agentId: z.string(),
  provider: z.string(),
  status: z.string().default("idle"),
  running: z.boolean().default(false),
  cwd: z.string().default(""),
  moveCwdCompatibility: z.enum(["compatible", "warn", "blocked"]).default("compatible"),
  note: z.string().default(""),
});
export type MoveThreadAgentCompat = z.infer<typeof MoveThreadAgentCompatSchema>;

export const MoveThreadChildWorkspaceSchema = z.object({
  workspaceId: z.string(),
  title: z.string().default(""),
  projectId: z.string().default(""),
  runningAgents: z.number().int().nonnegative().default(0),
});
export type MoveThreadChildWorkspace = z.infer<typeof MoveThreadChildWorkspaceSchema>;

export const MoveThreadBridgeCapabilitiesSchema = z.object({
  projectOnly: z.boolean().default(true),
  moveCwd: z.boolean().default(true),
  childWorkspacesCascade: z.boolean().default(true),
  nativeUpstreamApi: z.boolean().default(false),
});

export const MoveThreadBridgeStatusSchema = z.object({
  ok: z.boolean(),
  version: z.string().default("unknown"),
  active: z.boolean().default(false),
  paseoVersion: z.string().optional().default("unknown"),
  supportedModes: z.array(MoveThreadModeSchema).default(["project_only", "move_cwd"]),
  supportsUndo: z.boolean().default(true),
  capabilities: MoveThreadBridgeCapabilitiesSchema.default({
    projectOnly: true,
    moveCwd: true,
    childWorkspacesCascade: true,
    nativeUpstreamApi: false,
  }),
});
export type MoveThreadBridgeStatus = z.infer<typeof MoveThreadBridgeStatusSchema>;

export const MoveThreadDryRunResultSchema = z.object({
  ok: z.boolean(),
  action: z.literal("dry_run").optional().default("dry_run"),
  canMove: z.boolean(),
  requestedMode: MoveThreadModeSchema,
  recommendedMode: MoveThreadModeSchema,
  workspace: z.object({
    workspaceId: z.string(),
    title: z.string().default(""),
    displayName: z.string().default(""),
    kind: z.string().default("directory"),
    projectId: z.string().default(""),
    projectName: z.string().default(""),
    cwd: z.string().default(""),
    isWorktree: z.boolean().default(false),
  }),
  targetProject: z.object({
    projectId: z.string(),
    displayName: z.string().default(""),
    rootPath: z.string().default(""),
    kind: z.string().default("directory"),
  }),
  agents: z.array(MoveThreadAgentCompatSchema).default([]),
  childWorkspaces: z.array(MoveThreadChildWorkspaceSchema).default([]),
  activeTerminalsCount: z.number().int().nonnegative().default(0),
  activeScriptsCount: z.number().int().nonnegative().default(0),
  blockers: z.array(MoveThreadIssueSchema).default([]),
  warnings: z.array(MoveThreadIssueSchema).default([]),
  plannedChanges: z.object({
    workspaceProjectId: z.object({
      from: z.string().nullable().optional().default(null),
      to: z.string().nullable().optional().default(null),
    }),
    workspaceCwd: z.object({
      from: z.string().nullable().optional().default(null),
      to: z.string().nullable().optional().default(null),
    }),
    agentIdsToUpdateCwd: z.array(z.string()).default([]),
    childWorkspaceIdsToMove: z.array(z.string()).default([]),
  }),
});
export type MoveThreadDryRunResult = z.infer<typeof MoveThreadDryRunResultSchema>;

/**
 * Tolerant parser for raw daemon bridge `dry_run` payloads, where untitled
 * workspaces emit `title: null` and optional fields may arrive as `null`.
 */
export const MoveThreadDaemonDryRunPayloadSchema = z.object({
  ok: z.boolean(),
  action: z.literal("dry_run").optional().default("dry_run"),
  canMove: z.boolean(),
  requestedMode: MoveThreadModeSchema,
  recommendedMode: MoveThreadModeSchema,
  workspace: z.object({
    workspaceId: z.string(),
    title: NullishToEmptyString,
    displayName: NullishToEmptyString,
    kind: z
      .string()
      .nullish()
      .transform((v) => v ?? "directory"),
    projectId: NullishToEmptyString,
    projectName: NullishToEmptyString,
    cwd: NullishToEmptyString,
    isWorktree: z
      .boolean()
      .nullish()
      .transform((v) => Boolean(v)),
  }),
  targetProject: z.object({
    projectId: z.string(),
    displayName: NullishToEmptyString,
    rootPath: NullishToEmptyString,
    kind: z
      .string()
      .nullish()
      .transform((v) => v ?? "directory"),
  }),
  agents: z
    .array(
      z.object({
        agentId: z.string(),
        provider: NullishToEmptyString,
        status: z
          .string()
          .nullish()
          .transform((v) => v ?? "idle"),
        running: z
          .boolean()
          .nullish()
          .transform((v) => Boolean(v)),
        cwd: NullishToEmptyString,
        moveCwdCompatibility: z
          .enum(["compatible", "warn", "blocked"])
          .nullish()
          .transform((v) => v ?? "compatible"),
        note: NullishToEmptyString,
      }),
    )
    .nullish()
    .transform((v) => v ?? []),
  childWorkspaces: z
    .array(
      z.object({
        workspaceId: z.string(),
        title: NullishToEmptyString,
        projectId: NullishToEmptyString,
        runningAgents: z
          .number()
          .int()
          .nonnegative()
          .nullish()
          .transform((v) => v ?? 0),
      }),
    )
    .nullish()
    .transform((v) => v ?? []),
  activeTerminalsCount: z
    .number()
    .int()
    .nonnegative()
    .nullish()
    .transform((v) => v ?? 0),
  activeScriptsCount: z
    .number()
    .int()
    .nonnegative()
    .nullish()
    .transform((v) => v ?? 0),
  blockers: z
    .array(MoveThreadIssueSchema)
    .nullish()
    .transform((v) => v ?? []),
  warnings: z
    .array(MoveThreadIssueSchema)
    .nullish()
    .transform((v) => v ?? []),
  plannedChanges: z.object({
    workspaceProjectId: z.object({
      from: z.string().nullish().transform((v) => v ?? null),
      to: z.string().nullish().transform((v) => v ?? null),
    }),
    workspaceCwd: z.object({
      from: z.string().nullish().transform((v) => v ?? null),
      to: z.string().nullish().transform((v) => v ?? null),
    }),
    agentIdsToUpdateCwd: z
      .array(z.string())
      .nullish()
      .transform((v) => v ?? []),
    childWorkspaceIdsToMove: z
      .array(z.string())
      .nullish()
      .transform((v) => v ?? []),
  }),
});

export const MoveThreadRollbackSnapshotSchema = z.object({
  mode: MoveThreadModeSchema,
  beforeWorkspace: z.record(z.string(), z.unknown()),
  beforeAgents: z.array(z.record(z.string(), z.unknown())).default([]),
  beforeChildWorkspaces: z.array(z.record(z.string(), z.unknown())).default([]),
});
export type MoveThreadRollbackSnapshot = z.infer<typeof MoveThreadRollbackSnapshotSchema>;

export const MoveThreadMoveResultSchema = z.object({
  ok: z.boolean(),
  action: z.literal("move").optional().default("move"),
  entryId: z.string().optional(),
  mode: MoveThreadModeSchema,
  workspaceId: z.string(),
  workspaceTitle: z.string().optional(),
  fromProjectId: z.string().nullable().optional().default(null),
  fromProjectName: z.string().optional(),
  toProjectId: z.string(),
  toProjectName: z.string().optional(),
  fromCwd: z.string().nullable().optional().default(null),
  toCwd: z.string().nullable().optional().default(null),
  movedChildWorkspaceIds: z.array(z.string()).default([]),
  updatedAgentIds: z.array(z.string()).default([]),
  warnings: z.array(MoveThreadIssueSchema).default([]),
  canUndo: z.boolean().default(true),
});
export type MoveThreadMoveResult = z.infer<typeof MoveThreadMoveResultSchema>;

export const MoveThreadUndoResultSchema = z.object({
  ok: z.boolean(),
  action: z.literal("undo").optional().default("undo"),
  entryId: z.string().optional(),
  workspaceId: z.string(),
  restoredProjectId: z.string().nullable().optional().default(null),
  restoredCwd: z.string().nullable().optional().default(null),
  restoredChildWorkspaceIds: z.array(z.string()).default([]),
  restoredAgentIds: z.array(z.string()).default([]),
});
export type MoveThreadUndoResult = z.infer<typeof MoveThreadUndoResultSchema>;

export const MoveThreadLedgerEntrySchema = z.object({
  id: z.string(),
  timestampIso: z.string(),
  kind: z.enum(["move", "undo"]),
  workspaceId: z.string(),
  workspaceTitle: z.string().optional().default(""),
  mode: MoveThreadModeSchema,
  fromProjectId: z.string().nullable().optional().default(null),
  fromProjectName: z.string().optional().default(""),
  toProjectId: z.string().nullable().optional().default(null),
  toProjectName: z.string().optional().default(""),
  fromCwd: z.string().nullable().optional().default(null),
  toCwd: z.string().nullable().optional().default(null),
  movedChildWorkspaceIds: z.array(z.string()).default([]),
  updatedAgentIds: z.array(z.string()).default([]),
  warnings: z.array(MoveThreadIssueSchema).default([]),
  source: z.string().optional().default("ui"),
  undoneEntryId: z.string().nullable().optional().default(null),
  undone: z.boolean().optional().default(false),
  canUndo: z.boolean().optional().default(false),
});
export type MoveThreadLedgerEntry = z.infer<typeof MoveThreadLedgerEntrySchema>;

export const MoveThreadActionSchema = z.enum([
  "status",
  "dry_run",
  "move",
  "undo",
  "config",
  "reset",
]);
export type MoveThreadAction = z.infer<typeof MoveThreadActionSchema>;

export const manageMoveThreadRpc = defineRpc({
  name: "finder.move_workspace_project",
  input: z.object({
    action: MoveThreadActionSchema.default("status"),
    workspaceId: z.string().optional(),
    targetProjectId: z.string().optional(),
    mode: MoveThreadModeSchema.optional(),
    includeChildWorkspaces: z.boolean().optional(),
    entryId: z.string().optional(),
    rollbackSnapshot: MoveThreadRollbackSnapshotSchema.optional(),
    enabled: z.boolean().optional(),
    shortcutPreset: MoveThreadShortcutPresetSchema.optional(),
    customShortcut: z.string().optional(),
    defaultMode: MoveThreadModeSchema.optional(),
    includeChildWorkspacesByDefault: z.boolean().optional(),
    source: z
      .enum(["ui", "shortcut", "context-menu", "command-center", "slash-command", "settings", "agent-tool"])
      .optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: MoveThreadActionSchema,
    bridgeActive: z.boolean(),
    bridgeStatus: MoveThreadBridgeStatusSchema.nullable(),
    daemonBaseUrl: z.string(),
    ledgerPath: z.string(),
    totalMoves: z.number().int().nonnegative(),
    config: MoveThreadConfigSchema,
    recentEntries: z.array(MoveThreadLedgerEntrySchema),
    latestUndoableEntryId: z.string().nullable(),
    dryRun: MoveThreadDryRunResultSchema.nullable(),
    moveResult: MoveThreadMoveResultSchema.nullable(),
    undoResult: MoveThreadUndoResultSchema.nullable(),
    blockers: z.array(MoveThreadIssueSchema),
    warnings: z.array(MoveThreadIssueSchema),
    code: z.string().nullable(),
    message: z.string(),
    error: z.string().nullable(),
  }),
});

export type MoveThreadRpcInput = z.input<typeof manageMoveThreadRpc.input>;
export type MoveThreadRpcOutput = z.infer<typeof manageMoveThreadRpc.output>;

export const BRIDGE_INACTIVE_GUIDANCE =
  "Daemon workspace-move bridge is not active yet. Run: antigravity-ops doctor --fix && antigravity-ops paseo-restart-when-idle";

const VALID_SHORTCUT_PRESETS = new Set<string>([
  "alt_m",
  "cmd_ctrl_m",
  "ctrl_shift_m",
  "custom",
]);

export function normalizeMoveThreadConfig(raw: unknown): MoveThreadConfig {
  const v = raw && typeof raw === "object" ? (raw as Partial<MoveThreadConfig>) : {};
  const shortcutPreset: MoveThreadShortcutPreset =
    typeof v.shortcutPreset === "string" && VALID_SHORTCUT_PRESETS.has(v.shortcutPreset)
      ? (v.shortcutPreset as MoveThreadShortcutPreset)
      : DEFAULT_MOVE_THREAD_CONFIG.shortcutPreset;
  const customShortcut =
    typeof v.customShortcut === "string" && v.customShortcut.trim().length > 0
      ? v.customShortcut.trim()
      : DEFAULT_MOVE_THREAD_CONFIG.customShortcut;
  const defaultMode: MoveThreadMode =
    v.defaultMode === "move_cwd" ? "move_cwd" : "project_only";
  return {
    enabled: v.enabled !== false,
    shortcutPreset,
    customShortcut,
    defaultMode,
    includeChildWorkspacesByDefault: v.includeChildWorkspacesByDefault !== false,
  };
}

export function resolveMoveThreadShortcutSpec(
  config: Pick<MoveThreadConfig, "shortcutPreset" | "customShortcut">,
): string {
  if (config.shortcutPreset === "custom") {
    const trimmed = (config.customShortcut ?? "").trim();
    if (!trimmed || trimmed.toLowerCase() === "none" || trimmed.toLowerCase() === "off") {
      return "";
    }
    return trimmed;
  }
  return MOVE_THREAD_PRESET_TO_SPEC[config.shortcutPreset] ?? MOVE_THREAD_PRESET_TO_SPEC.alt_m;
}

export function normalizeMoveThreadWorkspaceId(raw?: string | null): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/^sidebar-workspace-row-/, "")
    .replace(/^sidebar-workspace-menu-(?:rename|labels|archive|pin|move-project|run-cadence)-/, "")
    .replace(/^[^:]+:/, "")
    .trim();
}

export function scrubCredentialFromMessage(text: string, secretToken?: string | null): string {
  let out = text;
  if (secretToken && secretToken.length >= 6) {
    out = out.split(secretToken).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  return out;
}
