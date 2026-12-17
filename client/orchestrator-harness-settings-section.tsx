import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import {
  type OrchestratorRoute,
  manageOrchestratorHarnessRpc,
} from "../shared/orchestrator-harness-contracts";

type OrchestratorSnapshot = RpcOutput<typeof manageOrchestratorHarnessRpc>;

type Styles = Record<
  | "diagBox"
  | "row"
  | "btn"
  | "btnText"
  | "secondaryBtn"
  | "secondaryBtnText"
  | "label"
  | "detail",
  object
>;

export function OrchestratorHarnessSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callHarness = useRpc(manageOrchestratorHarnessRpc);
  const [snap, setSnap] = useState<OrchestratorSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void callHarness({ action: "status" })
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {
        // Silent initial read
      });
    return () => {
      alive = false;
    };
  }, [callHarness]);

  const runAction = (
    action: "status" | "probe" | "live_probe" | "set_route" | "reset",
    route?: OrchestratorRoute,
  ) => {
    if (busy) return;
    setBusy(true);
    void callHarness({ action, ...(route ? { route } : {}) })
      .then((res) => {
        setSnap(res);
        toast.show(res.message, res.ok ? undefined : { variant: "error" });
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const routeLabel =
    snap?.route === "proxy"
      ? isZh
        ? "本地代理回退"
        : "Proxy fallback"
      : isZh
        ? "原生双模型编排"
        : "Native plan-execute";

  const authSummary = snap?.nativeAuth
    ? isZh
      ? `原生登录账号：${snap.nativeAuth.email || "未检测到"} · 档位：${snap.nativeAuth.tier || "未知"} · 余量：${snap.nativeAuth.geminiPct !== null ? `${snap.nativeAuth.geminiPct}%` : "未知"}`
      : `Native account: ${snap.nativeAuth.email || "not detected"} · Tier: ${snap.nativeAuth.tier || "unknown"} · Quota: ${snap.nativeAuth.geminiPct !== null ? `${snap.nativeAuth.geminiPct}%` : "unknown"}`
    : isZh
      ? "正在读取原生账号与路由状态"
      : "Loading native account and route status";

  const recent = snap?.recentSessions;
  const recentSummary = recent
    ? isZh
      ? `近期编排会话对账（${recent.total}）：原生双模型交接 ${recent.nativePlanExecute} · 单阶段直答 ${recent.nativeSinglePhase} · 退化单模型 ${recent.degradedByom}`
      : `Recent orchestrator audit (${recent.total}): native handoff ${recent.nativePlanExecute} · direct planner ${recent.nativeSinglePhase} · degraded single-model ${recent.degradedByom}`
    : "";

  const probe = snap?.probe;

  return (
    <SettingsSection
      title={isZh ? "Antigravity 编排器原生通道" : "Antigravity Native Orchestrator Harness"}
    >
      <View style={styles.diagBox} testID="orchestrator-harness-settings-card">
        <Text style={styles.label}>
          {isZh
            ? "让编排器系列模型直接走原生双模型规划与执行交接，避开本地代理单模型退化与思考预算归零问题。"
            : "Routes Orchestrator models through the native two-model planner and executor handoff instead of single-model proxy fallback."}
        </Text>

        <Text style={styles.detail} testID="orchestrator-harness-route-summary">
          {isZh
            ? `当前路由：${routeLabel}（来源：${snap?.routeSource || "读取中"}） · 启动器透传：${snap?.launcher.nativePassthrough ? "已启用" : "未启用"} · 状态：${snap ? (snap.ok ? "正常" : "需处理") : "读取中"}`
            : `Active route: ${routeLabel} (source: ${snap?.routeSource || "loading"}) · Launcher passthrough: ${snap?.launcher.nativePassthrough ? "enabled" : "missing"} · State: ${snap ? (snap.ok ? "healthy" : "attention") : "loading"}`}
        </Text>

        <Text style={styles.detail} testID="orchestrator-harness-auth-summary">
          {authSummary}
        </Text>

        {recentSummary ? (
          <Text style={styles.detail} testID="orchestrator-harness-audit-summary">
            {recentSummary}
          </Text>
        ) : null}

        {snap?.models?.map((m) => (
          <Text key={m.id} style={styles.detail}>
            {isZh
              ? `${m.label}：规划 ${m.plannerFamily}（${m.thinkingLevel}） -> 执行 ${m.executorLabel}${m.normalizedNativeId ? ` · 自动归一化至 ${m.normalizedNativeId}` : ""}`
              : `${m.label}: planner ${m.plannerFamily} (${m.thinkingLevel}) -> executor ${m.executorLabel}${m.normalizedNativeId ? ` · normalized to ${m.normalizedNativeId}` : ""}`}
          </Text>
        ))}

        {snap?.proxyThinkingBug?.bugPresent ? (
          <Text style={styles.detail} testID="orchestrator-harness-proxy-bug-note">
            {isZh
              ? `代理观测：近 24 小时检测到 ${snap.proxyThinkingBug.affectedCount} 次代理思考预算归零记录，原生通道不受影响。`
              : `Proxy telemetry: ${snap.proxyThinkingBug.affectedCount} zeroed thinking-budget requests observed in the last 24h; native route bypasses this.`}
          </Text>
        ) : null}

        {probe ? (
          <Text style={styles.detail} testID="orchestrator-harness-probe-result">
            {isZh
              ? `实测结果（${probe.model} · ${probe.durationMs}ms）：${probe.ok ? "通过" : "失败"} · ${probe.checks.map((c) => `${c.name}=${c.ok ? "通过" : "失败"}`).join("；")}`
              : `Probe result (${probe.model} · ${probe.durationMs}ms): ${probe.ok ? "PASS" : "FAIL"} · ${probe.checks.map((c) => `${c.name}=${c.ok ? "ok" : "fail"}`).join("; ")}`}
          </Text>
        ) : null}

        {snap?.issues?.map((iss, idx) => (
          <Text key={`iss-${idx}`} style={styles.detail}>
            {isZh ? `异常：${iss}` : `Issue: ${iss}`}
          </Text>
        ))}

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runAction("status")}
            style={styles.secondaryBtn}
            testID="orchestrator-harness-refresh-btn"
          >
            <Text style={styles.secondaryBtnText}>{isZh ? "刷新状态" : "Refresh"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runAction("probe")}
            style={styles.btn}
            testID="orchestrator-harness-probe-btn"
          >
            <Text style={styles.btnText}>{isZh ? "探测原生通道" : "Verify Native Route"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runAction("live_probe")}
            style={styles.secondaryBtn}
            testID="orchestrator-harness-live-probe-btn"
          >
            <Text style={styles.secondaryBtnText}>{isZh ? "双模型交接实测" : "Run Handoff Probe"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runAction("set_route", snap?.route === "proxy" ? "native" : "proxy")}
            style={styles.secondaryBtn}
            testID="orchestrator-harness-toggle-route-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {snap?.route === "proxy"
                ? isZh
                  ? "切回原生通道"
                  : "Switch to Native"
                : isZh
                  ? "切换代理回退"
                  : "Switch to Proxy"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runAction("reset")}
            style={styles.secondaryBtn}
            testID="orchestrator-harness-reset-btn"
          >
            <Text style={styles.secondaryBtnText}>{isZh ? "恢复默认" : "Restore Default"}</Text>
          </Pressable>
        </View>
      </View>
    </SettingsSection>
  );
}
