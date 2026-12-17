import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsSelect,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import { manageProxyTrafficRpc } from "../shared/proxy-traffic-contracts";

type TrafficSnapshot = RpcOutput<typeof manageProxyTrafficRpc>;

type Styles = Record<
  | "diagBox"
  | "row"
  | "input"
  | "btn"
  | "btnText"
  | "secondaryBtn"
  | "secondaryBtnText"
  | "label"
  | "detail",
  object
>;

const RETENTION_OPTIONS_ZH = [
  { value: "6", label: "6 小时" },
  { value: "24", label: "24 小时（默认）" },
  { value: "72", label: "72 小时" },
  { value: "168", label: "7 天" },
];

const RETENTION_OPTIONS_EN = [
  { value: "6", label: "6 hours" },
  { value: "24", label: "24 hours (default)" },
  { value: "72", label: "72 hours" },
  { value: "168", label: "7 days" },
];

function formatMillions(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function ProxyTrafficSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callTraffic = useRpc(manageProxyTrafficRpc);
  const [snap, setSnap] = useState<TrafficSnapshot | null>(null);
  const [modelInput, setModelInput] = useState("3.8-flash-low");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void callTraffic({ action: "status", model: "3.8-flash-low", hours: 24, days: 7 })
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {
        // Ignore silent initial background fetch failure
      });
    return () => {
      alive = false;
    };
  }, [callTraffic]);

  const runTrace = (targetModel?: string) => {
    if (busy) return;
    const nextModel = (targetModel ?? modelInput).trim() || "*";
    if (targetModel !== undefined) setModelInput(nextModel);
    setBusy(true);
    void callTraffic({ action: "trace", model: nextModel, hours: 24, days: 7 })
      .then((res) => {
        setSnap(res);
        toast.show(res.message, res.ok ? undefined : { variant: "error" });
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const runConfig = (opts: { retentionHours?: number; enableLogging?: boolean; reset?: boolean }) => {
    if (busy) return;
    setBusy(true);
    void callTraffic({
      action: opts.reset ? "reset" : "config",
      model: modelInput.trim() || "3.8-flash-low",
      hours: 24,
      days: 7,
      retentionHours: opts.retentionHours,
      enableLogging: opts.enableLogging,
    })
      .then((res) => {
        setSnap(res);
        toast.show(res.message, res.ok ? undefined : { variant: "error" });
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const hist = snap?.history;
  const lw = snap?.liveWindow;
  const quotaSharedText = snap?.sharedQuota.checked
    ? snap.sharedQuota.sharedWithFlagship
      ? isZh
        ? `${snap.sharedQuota.targetModel} 与 Gemini 4 系列共用同一配额桶`
        : `${snap.sharedQuota.targetModel} shares the same quota bucket with Gemini 4 models`
      : isZh
        ? `${snap.sharedQuota.targetModel} 使用独立配额桶`
        : `${snap.sharedQuota.targetModel} uses an isolated quota bucket`
    : null;

  const mappingEntries = Object.entries(snap?.config.matchingMappings ?? {});

  return (
    <SettingsSection
      title={isZh ? "本地反代流量与模型调用归因" : "Local Proxy Traffic & Model Attribution"}
    >
      <View style={styles.diagBox} testID="proxy-traffic-settings-card">
        <Text style={styles.label}>
          {isZh
            ? "实时解析 127.0.0.1:8045 各模型真实调用源、模型映射规则与配额共享影响。"
            : "Traces which background monitors, title generators, or Paseo workspaces invoke models on 127.0.0.1:8045."}
        </Text>

        <Text style={styles.detail} testID="proxy-traffic-history-summary">
          {hist
            ? isZh
              ? `近 ${snap?.days ?? 7} 天历史（${snap?.modelFilter ?? "*"}）：命中 ${hist.matchedRequests} / ${hist.totalRequests} 次（${hist.requestSharePct}%） · 未缓存输入 ${formatMillions(hist.matchedUncachedInputTokens)} / ${formatMillions(hist.totalUncachedInputTokens)}（${hist.uncachedSharePct}%） · 折算成本 $${hist.estimatedCostUsd.toFixed(2)}`
              : `Last ${snap?.days ?? 7}d (${snap?.modelFilter ?? "*"}): ${hist.matchedRequests} / ${hist.totalRequests} reqs (${hist.requestSharePct}%) · Uncached ${formatMillions(hist.matchedUncachedInputTokens)} / ${formatMillions(hist.totalUncachedInputTokens)} (${hist.uncachedSharePct}%) · Est. $${hist.estimatedCostUsd.toFixed(2)}`
            : isZh
              ? "正在读取本地流量统计..."
              : "Loading proxy traffic stats..."}
        </Text>

        {quotaSharedText ? (
          <Text style={styles.detail} testID="proxy-traffic-quota-summary">
            {isZh ? `配额池归属：${quotaSharedText}` : `Quota pool: ${quotaSharedText}`}
          </Text>
        ) : null}

        {mappingEntries.length > 0 ? (
          <Text style={styles.detail} testID="proxy-traffic-mapping-rules">
            {isZh
              ? `生效映射规则：${mappingEntries.map(([k, v]) => `${k} -> ${v}`).join("；")}`
              : `Active mappings: ${mappingEntries.map(([k, v]) => `${k} -> ${v}`).join("; ")}`}
          </Text>
        ) : null}

        <Text style={styles.detail} testID="proxy-traffic-live-summary">
          {lw
            ? isZh
              ? `实时窗口（${lw.matchedRequests}/${lw.totalRowsInDb} 条，${lw.minTime ?? "-"} ~ ${lw.maxTime ?? "-"}）：${lw.callers.map((c) => `${c.shortZh} ${c.requests}次 (${c.sharePct}%)`).join(" · ") || "暂无匹配调用"}`
              : `Live window (${lw.matchedRequests}/${lw.totalRowsInDb}, ${lw.minTime ?? "-"} ~ ${lw.maxTime ?? "-"}): ${lw.callers.map((c) => `${c.shortEn} ${c.requests} (${c.sharePct}%)`).join(" · ") || "no matching requests"}`
            : ""}
        </Text>

        {lw && lw.topSourceProjects.length > 0 ? (
          <Text style={styles.detail} testID="proxy-traffic-projects-summary">
            {isZh
              ? `主要触发项目：${lw.topSourceProjects.slice(0, 4).map((p) => `${p.project} (${p.requests})`).join(" · ")}`
              : `Top source projects: ${lw.topSourceProjects.slice(0, 4).map((p) => `${p.project} (${p.requests})`).join(" · ")}`}
          </Text>
        ) : null}

        {hist?.todayRoutes.slice(0, 4).map((r) => (
          <Text key={`${r.requestedModel}-${r.mappedModel}`} style={styles.detail}>
            {isZh
              ? `今日路由：${r.requestedModel} -> ${r.mappedModel}（${r.requests} 次 · 未缓存 ${formatMillions(r.uncachedInputTokens)} · 规则 ${r.mappingRule ?? "-"}）`
              : `Today route: ${r.requestedModel} -> ${r.mappedModel} (${r.requests} reqs · uncached ${formatMillions(r.uncachedInputTokens)} · rule ${r.mappingRule ?? "-"})`}
          </Text>
        ))}

        <View style={styles.row}>
          <TextInput
            value={modelInput}
            onChangeText={setModelInput}
            placeholder={isZh ? "输入模型筛选（如 3.8-flash-low 或 *）" : "Filter model (e.g. 3.8-flash-low or *)"}
            style={[styles.input, { flex: 1, minWidth: 180 }]}
            testID="proxy-traffic-model-input"
          />
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runTrace()}
            style={styles.btn}
            testID="proxy-traffic-trace-btn"
          >
            <Text style={styles.btnText}>{isZh ? "探测归因" : "Trace Callers"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runTrace("3.8-flash-low")}
            style={styles.secondaryBtn}
            testID="proxy-traffic-preset-flash-btn"
          >
            <Text style={styles.secondaryBtnText}>3.8-flash-low</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runTrace("*")}
            style={styles.secondaryBtn}
            testID="proxy-traffic-preset-all-btn"
          >
            <Text style={styles.secondaryBtnText}>{isZh ? "全部模型" : "All Models"}</Text>
          </Pressable>
        </View>

        <SettingsSwitch
          label={isZh ? "记录本地反代流量报文" : "Capture proxy request logs"}
          hint={
            isZh
              ? "关闭后仅保留用量计数，不落盘请求体；建议保持开启以便实时追溯调用源。"
              : "Disabling stops saving request bodies into proxy_logs.db; keep enabled for live caller tracing."
          }
          value={snap?.config.enableLogging ?? true}
          onValueChange={(next) => runConfig({ enableLogging: next })}
        />

        <SettingsSelect
          label={isZh ? "报文保留窗口" : "Body retention window"}
          hint={
            isZh
              ? "控制 proxy_logs.db 保留完整请求体的时长，便于排查历史后台调用。"
              : "Controls how long full request bodies stay in proxy_logs.db for inspection."
          }
          value={String(snap?.config.maxBodyAgeHours ?? 24)}
          options={isZh ? RETENTION_OPTIONS_ZH : RETENTION_OPTIONS_EN}
          onValueChange={(next) => runConfig({ retentionHours: Number(next) })}
        />

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runConfig({ reset: true })}
            style={styles.secondaryBtn}
            testID="proxy-traffic-reset-btn"
          >
            <Text style={styles.secondaryBtnText}>{isZh ? "恢复默认" : "Restore Default"}</Text>
          </Pressable>
        </View>
      </View>
    </SettingsSection>
  );
}
