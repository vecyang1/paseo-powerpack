import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ProxyTrafficCallerSchema = z.object({
  caller: z.string(),
  labelZh: z.string(),
  labelEn: z.string(),
  shortZh: z.string(),
  shortEn: z.string(),
  mode: z.string(),
  requests: z.number(),
  sharePct: z.number(),
  inputTokens: z.number(),
  cachedTokens: z.number(),
  uncachedInputTokens: z.number(),
  outputTokens: z.number(),
});

export const ProxyTrafficRouteSchema = z.object({
  requestedModel: z.string(),
  mappedModel: z.string(),
  mappingRule: z.string().nullable(),
  requests: z.number(),
  uncachedInputTokens: z.number(),
  cachedTokens: z.number(),
  outputTokens: z.number(),
  zeroTokenRequests: z.number(),
  estimatedCostUsd: z.number(),
});

export const ProxyTrafficProjectSchema = z.object({
  project: z.string(),
  requests: z.number(),
});

export const manageProxyTrafficRpc = defineRpc({
  name: "finder.manage_proxy_traffic",
  input: z.object({
    action: z.enum(["status", "trace", "config", "reset"]).default("status"),
    model: z.string().optional(),
    hours: z.number().optional(),
    days: z.number().optional(),
    retentionHours: z.number().optional(),
    enableLogging: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: z.enum(["status", "trace", "config", "reset"]),
    checkedAt: z.string(),
    modelFilter: z.string(),
    hours: z.number(),
    days: z.number(),
    config: z.object({
      enableLogging: z.boolean(),
      maxBodyAgeHours: z.number(),
      maxRows: z.number(),
      maxDiskMb: z.number(),
      matchingMappings: z.record(z.string(), z.string()),
    }),
    history: z.object({
      matchedRequests: z.number(),
      totalRequests: z.number(),
      requestSharePct: z.number(),
      matchedUncachedInputTokens: z.number(),
      totalUncachedInputTokens: z.number(),
      uncachedSharePct: z.number(),
      estimatedCostUsd: z.number(),
      matchedZeroTokenRequests: z.number(),
      firstSeen: z.string().nullable(),
      lastSeen: z.string().nullable(),
      todayRoutes: z.array(ProxyTrafficRouteSchema),
    }),
    liveWindow: z.object({
      totalRowsInDb: z.number(),
      matchedRequests: z.number(),
      minTime: z.string().nullable(),
      maxTime: z.string().nullable(),
      callers: z.array(ProxyTrafficCallerSchema),
      topSourceProjects: z.array(ProxyTrafficProjectSchema),
    }),
    sharedQuota: z.object({
      checked: z.boolean(),
      targetModel: z.string().nullable(),
      sharedWithFlagship: z.boolean().nullable(),
    }),
    warmupErrorCount: z.number(),
    insights: z.array(z.string()),
    message: z.string(),
    durationMs: z.number(),
  }),
});
