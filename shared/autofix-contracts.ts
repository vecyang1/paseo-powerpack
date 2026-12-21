import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  ModelRoutingLaneStatusSchema,
  ModelRoutingPresetSchema,
  ModelRoutingRuntimeSchema,
  ModelRoutingScheduleAlignmentSchema,
} from "./model-routing-contracts";

export const AUTOFIX_SCREEN_ID = "autofix-control";

export const AutofixStatsSchema = z.object({
  totalReceived: z.number(),
  verified: z.number(),
  authFailed: z.number(),
  suppressedNoise: z.number(),
  autoHealedBenign: z.number(),
  coalescedWorkspace: z.number(),
  dispatchedTasks: z.number(),
  ignoredEvents: z.number(),
  deduplicated: z.number(),
});

export type AutofixStats = z.infer<typeof AutofixStatsSchema>;

export const AutofixTaskItemSchema = z.object({
  taskId: z.string(),
  status: z.string(),
  createdAt: z.string(),
  completedAt: z.string().nullable().optional(),
  project: z.string(),
  issueId: z.string(),
  shortId: z.string(),
  title: z.string(),
  culprit: z.string(),
  url: z.string(),
  workspacePath: z.string(),
  displayWorkspacePath: z.string(),
  modelTier: z.string(),
  runtime: z.string(),
  agentId: z.string().nullable().optional(),
  conversationId: z.string().nullable().optional(),
  filterNoul: z.number().nullable().optional(),
  filterReason: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});

export type AutofixTaskItem = z.infer<typeof AutofixTaskItemSchema>;

export const AutofixCodeOriginSchema = z.object({
  id: z.string(),
  role: z.string(),
  path: z.string(),
  displayPath: z.string(),
  endpoint: z.string(),
});

export type AutofixCodeOrigin = z.infer<typeof AutofixCodeOriginSchema>;

export const AutofixDiagnoseResultSchema = z.object({
  project: z.string(),
  workspacePath: z.string(),
  displayWorkspacePath: z.string(),
  resolvedModel: z.string(),
  resolvedTarget: z.string(),
  resolvedDisplayLabel: z.string(),
  resolvedEffort: z.string(),
  resolvedRuntime: ModelRoutingRuntimeSchema,
  benignAutoHealReason: z.string().nullable().optional(),
  filterIsCritical: z.boolean(),
  filterNoul: z.number().nullable().optional(),
  filterReason: z.string(),
  dedupPerWorkspace: z.boolean(),
  dedupCooldownMinutes: z.number(),
  wouldDispatch: z.boolean(),
});

export type AutofixDiagnoseResult = z.infer<typeof AutofixDiagnoseResultSchema>;

export const inspectAutofixControlRpc = defineRpc({
  name: "finder.inspect_autofix_control",
  input: z.object({
    action: z.enum(["overview", "diagnose"]).default("overview"),
    limit: z.number().int().min(1).max(100).optional(),
    sampleProject: z.string().optional(),
    sampleTitle: z.string().optional(),
    sampleCulprit: z.string().optional(),
    sampleLevel: z.enum(["error", "warning", "fatal"]).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: z.enum(["overview", "diagnose"]),
    hubReachable: z.boolean(),
    hubUrl: z.string(),
    hubError: z.string().nullable().optional(),
    configuredSecret: z.boolean(),
    checkedAt: z.string(),
    stats: AutofixStatsSchema,
    recentTasks: z.array(AutofixTaskItemSchema),
    codeOrigins: z.array(AutofixCodeOriginSchema),
    routingOk: z.boolean(),
    configPath: z.string(),
    decisionMode: z.enum(["auto", "manual"]),
    lanes: z.object({
      bug_fix: ModelRoutingLaneStatusSchema,
      cadence: ModelRoutingLaneStatusSchema,
      intake: ModelRoutingLaneStatusSchema,
    }),
    presets: z.array(ModelRoutingPresetSchema),
    scheduleAlignment: ModelRoutingScheduleAlignmentSchema,
    diagnoseResult: AutofixDiagnoseResultSchema.nullable().optional(),
    message: z.string(),
    durationMs: z.number(),
  }),
});
