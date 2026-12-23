import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const IntakeDecisionOptionSchema = z.object({
  index: z.number(),
  label: z.string(),
  recommended: z.boolean(),
});

export type IntakeDecisionOption = z.infer<typeof IntakeDecisionOptionSchema>;

export const IntakeDecisionItemSchema = z.object({
  taskId: z.string(),
  shortId: z.string(),
  state: z.string(),
  title: z.string(),
  priority: z.string(),
  kind: z.string(),
  profile: z.string(),
  agentId: z.string().nullable().optional(),
  workspaceId: z.string().nullable().optional(),
  agentLiveStatus: z.string().optional(),
  resumable: z.boolean(),
  decisionRounds: z.number(),
  finishedAt: z.string().nullable().optional(),
  url: z.string(),
  report: z.string(),
  summary: z.string(),
  checkpoints: z.array(z.string()),
  options: z.array(IntakeDecisionOptionSchema),
  bucket: z.string(),
});

export type IntakeDecisionItem = z.infer<typeof IntakeDecisionItemSchema>;

export const IntakeAnswerPreviewSchema = z.object({
  mode: z.string(),
  taskId: z.string(),
  shortId: z.string(),
  title: z.string(),
  agentId: z.string().nullable().optional(),
  agentStatus: z.string().nullable().optional(),
  workspaceId: z.string().nullable().optional(),
  profile: z.string().nullable().optional(),
  round: z.number().nullable().optional(),
  maxDecisionRounds: z.number().nullable().optional(),
  decisionText: z.string(),
  nextReport: z.string().nullable().optional(),
  promptPreview: z.string().nullable().optional(),
});

export type IntakeAnswerPreview = z.infer<typeof IntakeAnswerPreviewSchema>;

export const ExternalScanItemPreviewSchema = z.object({
  target: z.string(),
  subtype: z.string().optional(),
  title: z.string(),
  url: z.string().optional(),
  reason: z.string().optional(),
});

export const ExternalScanSummarySchema = z.object({
  at: z.string().nullable().optional(),
  dryRun: z.boolean(),
  ran: z.array(z.string()),
  githubNotifications: z.number(),
  githubCreated: z.number(),
  githubAutoResolved: z.number(),
  githubSkipped: z.number(),
  emailScanned: z.number(),
  emailTier1: z.number(),
  emailSpawned: z.number(),
  errors: z.array(z.string()),
  items: z.array(ExternalScanItemPreviewSchema),
});

export type ExternalScanSummary = z.infer<typeof ExternalScanSummarySchema>;

export const SignalAuditNoiseActorSchema = z.object({
  actor: z.string(),
  count: z.number(),
});

export const SignalAuditSummarySchema = z.object({
  generatedAt: z.string().nullable().optional(),
  windowDays: z.number(),
  needsAttention: z.boolean(),
  ossTotal: z.number(),
  ossSpawned: z.number(),
  ossProductive: z.number(),
  ossNoopWaste: z.number(),
  ossWasteRate: z.number(),
  ossSuppressedHigh: z.number(),
  ciBillingLocked: z.number(),
  topNoiseActors: z.array(SignalAuditNoiseActorSchema),
  recommendationsCount: z.number(),
  appliedCount: z.number(),
});

export type SignalAuditSummary = z.infer<typeof SignalAuditSummarySchema>;

export const MetaEvolutionOwnerBatchSchema = z.object({
  ownerKey: z.string(),
  ownerLabel: z.string(),
  count: z.number(),
  maxSeverity: z.string(),
  status: z.string(),
  cooldownUntil: z.string().nullable().optional(),
  titles: z.array(z.string()),
});

export type MetaEvolutionOwnerBatch = z.infer<typeof MetaEvolutionOwnerBatchSchema>;

export const MetaEvolutionHumanDecisionSchema = z.object({
  id: z.string(),
  ownerKey: z.string(),
  severity: z.string(),
  title: z.string(),
  reason: z.string(),
});

export type MetaEvolutionHumanDecision = z.infer<typeof MetaEvolutionHumanDecisionSchema>;

export const MetaEvolutionSummarySchema = z.object({
  generatedAt: z.string().nullable().optional(),
  dryRun: z.boolean(),
  windowDays: z.number(),
  hotDays: z.number(),
  enabled: z.boolean(),
  maxOpenMetaTasks: z.number(),
  cooldownDays: z.number(),
  openMetaTasksCount: z.number(),
  availableSlots: z.number(),
  candidatesTotal: z.number(),
  safeAutoHealCount: z.number(),
  autoDispatchEngineeringCount: z.number(),
  humanDecisionCount: z.number(),
  ownerBatchesCount: z.number(),
  readyBatchesCount: z.number(),
  ownerBatches: z.array(MetaEvolutionOwnerBatchSchema),
  humanDecisions: z.array(MetaEvolutionHumanDecisionSchema),
  dispatchedCount: z.number(),
  errors: z.array(z.string()),
});

export type MetaEvolutionSummary = z.infer<typeof MetaEvolutionSummarySchema>;

export const manageIntakeDecisionsRpc = defineRpc({
  name: "finder.manage_intake_decisions",
  input: z.object({
    action: z
      .enum([
        "list",
        "preview_answer",
        "answer",
        "resolve_done",
        "tune_config",
        "scan_external",
        "audit_signals",
        "meta_evolve",
      ])
      .default("list"),
    refresh: z.boolean().optional(),
    taskId: z.string().optional(),
    choice: z.number().int().min(1).max(12).optional(),
    text: z.string().max(2000).optional(),
    configAction: z.enum(["show", "set", "reset"]).optional(),
    configKey: z.string().optional(),
    configValue: z.string().optional(),
    dryRun: z.boolean().optional(),
    sources: z.string().optional(),
    force: z.boolean().optional(),
    days: z.number().int().min(0).max(90).optional(),
    applySafe: z.boolean().optional(),
    windowDays: z.number().int().min(7).max(180).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    available: z.boolean(),
    action: z.enum([
      "list",
      "preview_answer",
      "answer",
      "resolve_done",
      "tune_config",
      "scan_external",
      "audit_signals",
      "meta_evolve",
    ]),
    generatedAt: z.string().nullable().optional(),
    totalTasks: z.number(),
    actionableBlockedCount: z.number(),
    supersededDuplicateCount: z.number(),
    concernsCount: z.number(),
    doneCount: z.number(),
    maxDecisionRounds: z.number(),
    maxConcurrent: z.number(),
    externalScanEnabled: z.boolean(),
    includeSources: z.array(z.string()),
    includeHumanCreated: z.boolean().optional(),
    slackIntakePolicy: z.string().optional(),
    slackReplyVerbosity: z.string().optional(),
    githubScanIntervalMinutes: z.number(),
    emailScanIntervalMinutes: z.number(),
    githubOssTriggerPolicy: z.string().optional(),
    githubPrBotMinSeverity: z.string().optional(),
    githubEmailOssFallback: z.boolean().optional(),
    metaEvolutionEnabled: z.boolean().optional(),
    maxOpenMetaTasks: z.number().optional(),
    metaEvolutionWindowDays: z.number().optional(),
    metaEvolutionCooldownDays: z.number().optional(),
    lastExternalScanAt: z.string().nullable().optional(),
    externalScan: ExternalScanSummarySchema.nullable().optional(),
    signalAudit: SignalAuditSummarySchema.nullable().optional(),
    metaEvolution: MetaEvolutionSummarySchema.nullable().optional(),
    items: z.array(IntakeDecisionItemSchema),
    preview: IntakeAnswerPreviewSchema.nullable().optional(),
    message: z.string(),
    durationMs: z.number(),
  }),
});
