import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const OrchestratorRouteSchema = z.enum(["native", "proxy"]);
export type OrchestratorRoute = z.infer<typeof OrchestratorRouteSchema>;

export const OrchestratorModelSpecSchema = z.object({
  id: z.string(),
  label: z.string(),
  plannerFamily: z.string(),
  plannerEnum: z.string(),
  thinkingLevel: z.string(),
  executorModel: z.string(),
  executorLabel: z.string(),
  executorEnum: z.string(),
  nativeUltra: z.boolean(),
  normalizedNativeId: z.string().optional(),
  backingFamily: z.string(),
});

export const OrchestratorSessionAuditRowSchema = z.object({
  conversationId: z.string(),
  shortId: z.string(),
  updatedAt: z.string(),
  mode: z.enum(["native_planexecute", "native_single_phase", "degraded_byom"]),
  models: z.array(z.string()),
  plannerEnums: z.array(z.string()),
  executorCalls: z.number(),
  hasExitPlanMode: z.boolean(),
  plannerSteps: z.number(),
  thinkingSteps: z.number(),
  totalModelCalls: z.number(),
});

export const OrchestratorProbeCheckSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  model: z.string(),
  rc: z.number(),
  detail: z.string(),
});

export const OrchestratorLiveReceiptSchema = z.object({
  ok: z.boolean(),
  conversationId: z.string(),
  resultStatus: z.string(),
  sawExitPlanMode: z.boolean(),
  plannerEnums: z.array(z.string()),
  executorWorkerCalls: z.number(),
  thinkingTokens: z.number(),
  fileUpdated: z.boolean(),
});

export const OrchestratorAcpExtraControlSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string(),
  type: z.string(),
  currentValue: z.string().nullable(),
  choiceCount: z.number(),
});
export type OrchestratorAcpExtraControl = z.infer<
  typeof OrchestratorAcpExtraControlSchema
>;

export const OrchestratorAcpCapabilitiesSchema = z.object({
  ok: z.boolean(),
  agyVersion: z.string(),
  modelId: z.string(),
  exposedConfigIds: z.array(z.string()),
  hasThoughtLevel: z.boolean(),
  thoughtLevels: z.array(z.string()),
  extraControls: z.array(OrchestratorAcpExtraControlSchema),
  supportsPlannerEffort: z.boolean(),
  supportsExecutorConfig: z.boolean(),
  upstreamRefs: z.array(z.string()),
  error: z.string().nullable(),
});
export type OrchestratorAcpCapabilities = z.infer<
  typeof OrchestratorAcpCapabilitiesSchema
>;

export const OrchestratorSettingsDriftSchema = z.object({
  configured: z.boolean(),
  planner: z.string(),
  executor: z.string(),
  ignoredByAcp: z.boolean(),
  settingsPath: z.string(),
  message: z.string(),
});
export type OrchestratorSettingsDrift = z.infer<
  typeof OrchestratorSettingsDriftSchema
>;

export const OrchestratorHarnessOutputSchema = z.object({
    ok: z.boolean(),
    action: z.enum(["status", "probe", "live_probe", "set_route", "reset"]),
    checkedAt: z.string(),
    route: OrchestratorRouteSchema,
    routeSource: z.string(),
    configPath: z.string(),
    launcher: z.object({
      path: z.string(),
      exists: z.boolean(),
      nativePassthrough: z.boolean(),
      stripsEffort: z.boolean(),
      normalizesG1Pro: z.boolean(),
      respectsRouteConfig: z.boolean(),
      hasNativeLauncherMarker: z.boolean(),
      issues: z.array(z.string()),
    }),
    nativeAuth: z.object({
      tokenFileExists: z.boolean(),
      email: z.string().nullable(),
      authMethod: z.string().nullable(),
      tokenExpired: z.boolean().nullable(),
      tokenExpiry: z.string().nullable(),
      tier: z.string().nullable(),
      geminiPct: z.number().nullable(),
      neonPct: z.number().nullable(),
      carbonPct: z.number().nullable(),
      argonPct: z.number().nullable(),
      backupUltraAccounts: z.array(
        z.object({
          email: z.string(),
          geminiPct: z.number().nullable(),
        }),
      ),
    }),
    models: z.array(OrchestratorModelSpecSchema),
    recentSessions: z.object({
      total: z.number(),
      nativePlanExecute: z.number(),
      nativeSinglePhase: z.number(),
      degradedByom: z.number(),
      sessions: z.array(OrchestratorSessionAuditRowSchema),
    }),
    proxyThinkingBug: z.object({
      dbExists: z.boolean(),
      lookbackHours: z.number(),
      affectedCount: z.number(),
      affectedModels: z.array(z.string()),
      bugPresent: z.boolean(),
      detail: z.string(),
    }),
    acpCapabilities: OrchestratorAcpCapabilitiesSchema.nullable().optional(),
    settingsDrift: OrchestratorSettingsDriftSchema.nullable().optional(),
    upstreamRefs: z.array(z.string()).optional(),
    probe: z
      .object({
        ok: z.boolean(),
        model: z.string(),
        liveTurn: z.boolean(),
        durationMs: z.number(),
        checks: z.array(OrchestratorProbeCheckSchema),
        liveReceipt: OrchestratorLiveReceiptSchema.nullable(),
      })
      .nullable()
      .optional(),
    issues: z.array(z.string()),
    warnings: z.array(z.string()),
    message: z.string(),
    durationMs: z.number(),
  });

export type OrchestratorHarnessResponse = z.infer<
  typeof OrchestratorHarnessOutputSchema
>;
export type OrchestratorHarnessStatus = OrchestratorHarnessResponse;

export const manageOrchestratorHarnessRpc = defineRpc({
  name: "finder.manage_orchestrator_harness",
  input: z.object({
    action: z
      .enum(["status", "probe", "live_probe", "set_route", "reset"])
      .default("status"),
    route: OrchestratorRouteSchema.optional(),
    model: z.string().optional(),
  }),
  output: OrchestratorHarnessOutputSchema,
});
