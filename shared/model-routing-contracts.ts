import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ModelRoutingLaneIdSchema = z.enum(["bug_fix", "cadence", "intake"]);
export type ModelRoutingLaneId = z.infer<typeof ModelRoutingLaneIdSchema>;

export const ModelRoutingRuntimeSchema = z.enum(["paseo", "antigravity_ide", "auto"]);
export type ModelRoutingRuntime = z.infer<typeof ModelRoutingRuntimeSchema>;

export const ModelRoutingEscalateTierSchema = z.enum([
  "neon",
  "pro",
  "carbon",
  "opus-ag",
  "helium",
  "flash",
]);
export type ModelRoutingEscalateTier = z.infer<typeof ModelRoutingEscalateTierSchema>;

export const ModelRoutingPresetSchema = z.object({
  id: z.string(),
  labelZh: z.string(),
  labelEn: z.string(),
});

export type ModelRoutingPreset = z.infer<typeof ModelRoutingPresetSchema>;

export const ModelRoutingLaneStatusSchema = z.object({
  lane: ModelRoutingLaneIdSchema,
  decisionMode: z.enum(["auto", "manual"]),
  mode: z.enum(["auto", "pinned"]),
  presetId: z.string(),
  provider: z.string(),
  model: z.string(),
  baseModel: z.string().optional(),
  thinkingOptionId: z.string().nullable().optional(),
  target: z.string(),
  displayLabel: z.string(),
  effort: z.string(),
  runtime: ModelRoutingRuntimeSchema.optional(),
  nativeAvailable: z.boolean().optional(),
  readyAccounts: z.number(),
  bestQuotaPct: z.number(),
  fallbackTarget: z.string(),
  dedupPerWorkspace: z.boolean(),
  dedupCooldownMinutes: z.number(),
  escalateOnRetryTier: z.string().nullable().optional(),
  quotaFallbackEnabled: z.boolean().nullable().optional(),
  routingMode: z.string().nullable().optional(),
  reasons: z.array(z.string()),
});

export type ModelRoutingLaneStatus = z.infer<typeof ModelRoutingLaneStatusSchema>;

export const ModelRoutingScheduleAlignmentSchema = z.object({
  total: z.number(),
  active: z.number(),
  aligned: z.number(),
  drifted: z.number(),
  pinned: z.number(),
  driftedSamples: z.array(z.string()),
});

export type ModelRoutingScheduleAlignment = z.infer<
  typeof ModelRoutingScheduleAlignmentSchema
>;

export const ModelRoutingSimulationSchema = z.object({
  scenario: z.string(),
  scenarioLabel: z.string(),
  summary: z.string(),
  target: z.string(),
  displayLabel: z.string(),
  effort: z.string(),
  runtime: ModelRoutingRuntimeSchema.optional(),
  nativeAvailable: z.boolean().optional(),
  readyAccounts: z.number(),
  bestQuotaPct: z.number(),
  dedupPerWorkspace: z.boolean(),
  dedupCooldownMinutes: z.number(),
  reasons: z.array(z.string()),
});

export type ModelRoutingSimulation = z.infer<typeof ModelRoutingSimulationSchema>;

export const manageModelRoutingRpc = defineRpc({
  name: "finder.manage_model_routing",
  input: z.object({
    action: z
      .enum(["status", "simulate", "set", "sync", "reset"])
      .default("status"),
    decisionMode: z.enum(["auto", "manual"]).optional(),
    lane: ModelRoutingLaneIdSchema.optional(),
    presetId: z.string().optional(),
    effort: z.enum(["high", "xhigh", "medium", "low"]).optional(),
    runtime: ModelRoutingRuntimeSchema.optional(),
    routingMode: z
      .enum(["flash_for_routine", "by_difficulty", "flash_first"])
      .optional(),
    dedupPerWorkspace: z.boolean().optional(),
    dedupCooldownMinutes: z.number().int().min(1).max(240).optional(),
    escalateOnRetryTier: ModelRoutingEscalateTierSchema.optional(),
    quotaFallbackEnabled: z.boolean().optional(),
    syncSchedules: z.boolean().optional(),
    scenario: z
      .enum([
        "bug_fix",
        "bug_fix_retry",
        "cadence",
        "intake_routine",
        "intake_complex",
      ])
      .optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: z.enum(["status", "simulate", "set", "sync", "reset"]),
    configPath: z.string(),
    decisionMode: z.enum(["auto", "manual"]),
    updatedAt: z.string().nullable().optional(),
    checkedAt: z.string(),
    lanes: z.object({
      bug_fix: ModelRoutingLaneStatusSchema,
      cadence: ModelRoutingLaneStatusSchema,
      intake: ModelRoutingLaneStatusSchema,
    }),
    presets: z.array(ModelRoutingPresetSchema),
    scheduleAlignment: ModelRoutingScheduleAlignmentSchema,
    simulation: ModelRoutingSimulationSchema.nullable().optional(),
    reconciledSchedules: z.number().nullable().optional(),
    message: z.string(),
    durationMs: z.number(),
  }),
});
