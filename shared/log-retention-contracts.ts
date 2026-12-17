import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const LogRetentionActionSchema = z.enum([
  "status",
  "dry_run",
  "sync",
  "config",
  "reset",
]);
export type LogRetentionAction = z.infer<typeof LogRetentionActionSchema>;

export const manageLogRetentionRpc = defineRpc({
  name: "finder.manage_log_retention",
  input: z.object({
    action: LogRetentionActionSchema.default("status"),
    enabled: z.boolean().optional(),
    retentionHours: z.number().min(1).max(720).optional(),
    maxBackupMb: z.number().min(32).max(8192).optional(),
    nativeMaxFiles: z.number().int().min(3).max(100).optional(),
    nativeMaxSize: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: LogRetentionActionSchema,
    dryRun: z.boolean(),
    configSource: z.enum(["default", "override"]),
    configPath: z.string(),
    enabled: z.boolean(),
    retentionHours: z.number(),
    maxBackupMb: z.number(),
    nativeMaxSize: z.string(),
    nativeMaxFiles: z.number(),
    supervisorApplied: z.boolean(),
    liveRotatedCount: z.number(),
    liveTotalMb: z.number(),
    backupCount: z.number(),
    backupTotalMb: z.number(),
    mergedFilesCount: z.number(),
    oldestAt: z.string().nullable(),
    spanHours: z.number(),
    legacyClean: z.boolean(),
    copiedCount: z.number(),
    restoredLiveCount: z.number(),
    prunedAgeCount: z.number(),
    prunedCapCount: z.number(),
    removedLegacyCount: z.number(),
    issues: z.array(z.string()),
    actions: z.array(z.string()),
    message: z.string(),
    durationMs: z.number(),
  }),
});
