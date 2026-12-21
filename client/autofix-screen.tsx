import {
  openExternalUrl,
  useRpc,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  ScrollView,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  SidebarRow,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import {
  AUTOFIX_SCREEN_ID,
  inspectAutofixControlRpc,
  type AutofixCodeOrigin,
  type AutofixTaskItem,
} from "../shared/autofix-contracts";
import { openFileTargetRpc } from "../shared/contracts";
import {
  manageModelRoutingRpc,
  type ModelRoutingEscalateTier,
  type ModelRoutingLaneId,
  type ModelRoutingRuntime,
} from "../shared/model-routing-contracts";
import { formatLaneTargetSummary } from "./model-routing-web";

type AutofixSnapshot = RpcOutput<typeof inspectAutofixControlRpc>;
type RoutingSnapshot = RpcOutput<typeof manageModelRoutingRpc>;
type ScreenTab = "autofix" | "routing";

function detectIsZh(): boolean {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.language === "string") {
      return navigator.language.toLowerCase().startsWith("zh");
    }
  } catch {
    // ignore non-browser runtimes
  }
  return false;
}

function runtimeLabel(runtime: string | undefined, isZh: boolean): string {
  switch (runtime) {
    case "paseo":
      return isZh ? "Paseo 原生会话" : "Paseo";
    case "antigravity_ide":
      return "Antigravity IDE";
    case "auto":
      return isZh ? "自动回退" : "Auto";
    default:
      return runtime || "Paseo";
  }
}

function formatShortTimestamp(raw: string): string {
  const clean = raw.trim();
  if (!clean) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2})/.exec(clean);
  if (m) return `${m[2]}-${m[3]} ${m[4]}`;
  return clean.slice(0, 16);
}

export function AutofixSidebarItem(props: PluginSidebarItemProps) {
  const isZh = detectIsZh();
  const active = props.currentScreen?.screenId === AUTOFIX_SCREEN_ID;
  return (
    <SidebarRow
      icon="Wrench"
      label={isZh ? "缺陷自愈" : "Auto-Fix"}
      active={active}
      onPress={() => props.openScreen({ screenId: AUTOFIX_SCREEN_ID })}
    />
  );
}

export function AutofixControlScreen(props: PluginScreenProps) {
  const { theme, navigation, params } = props;
  const c = theme.colors;
  const toast = useToast();
  const isZh = detectIsZh();

  const callAutofix = useRpc(inspectAutofixControlRpc);
  const callRouting = useRpc(manageModelRoutingRpc);
  const callOpenFile = useRpc(openFileTargetRpc);

  const initialTab: ScreenTab = useMemo(() => {
    if (params.tab === "routing") return "routing";
    if (params.tab === "autofix") return "autofix";
    try {
      if (typeof window !== "undefined" && window.location?.search) {
        const qp = new URLSearchParams(window.location.search).get("tab");
        if (qp === "routing" || qp === "autofix") return qp;
      }
    } catch {
      // ignore non-browser runtimes
    }
    return "autofix";
  }, [params.tab]);
  const [activeTab, setActiveTabState] = useState<ScreenTab>(initialTab);
  const setActiveTab = useCallback((nextTab: ScreenTab) => {
    setActiveTabState(nextTab);
    try {
      if (typeof window !== "undefined" && window.history?.pushState && window.location) {
        const url = new URL(window.location.href);
        url.searchParams.set("tab", nextTab);
        window.history.pushState(window.history.state, "", url.toString());
      }
    } catch {
      // ignore non-browser runtimes
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !window.addEventListener) return;
    const onPopState = () => {
      try {
        const qp = new URLSearchParams(window.location.search).get("tab");
        if (qp === "routing" || qp === "autofix") {
          setActiveTabState(qp);
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  const [snap, setSnap] = useState<AutofixSnapshot | null>(null);
  const [routingSim, setRoutingSim] = useState<RoutingSnapshot["simulation"]>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [sampleProject, setSampleProject] = useState("sample-service");
  const [sampleTitle, setSampleTitle] = useState(
    "TypeError: Cannot read properties of undefined",
  );
  const [sampleCulprit, setSampleCulprit] = useState("src/api/handler.ts");

  useEffect(() => {
    if (params.tab === "routing" || params.tab === "autofix") {
      setActiveTabState(params.tab);
    }
  }, [params.tab]);

  const loadOverview = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await callAutofix({ action: "overview", limit: 25 });
        setSnap(res);
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [callAutofix, toast],
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  const applyRoutingChange = useCallback(
    async (
      payload: Parameters<typeof callRouting>[0],
      successToast?: string,
    ) => {
      if (busy) return;
      setBusy(true);
      try {
        const res = await callRouting(payload);
        if (res.simulation) {
          setRoutingSim(res.simulation);
        }
        toast.show(successToast ?? res.message, {
          variant: res.ok ? "success" : "warning",
        });
        await loadOverview(true);
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, callRouting, loadOverview, toast],
  );

  const runDryRun = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await callAutofix({
        action: "diagnose",
        limit: 25,
        sampleProject: sampleProject.trim() || "sample-service",
        sampleTitle: sampleTitle.trim() || "RuntimeError: Sample defect",
        sampleCulprit: sampleCulprit.trim() || "src/api/handler.ts",
        sampleLevel: "error",
      });
      setSnap(res);
      toast.show(res.message, {
        variant: res.diagnoseResult ? "info" : "warning",
      });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [busy, callAutofix, sampleCulprit, sampleProject, sampleTitle, toast]);

  const revealPath = useCallback(
    async (targetPath: string, folderOnly = false) => {
      if (!targetPath) return;
      try {
        const res = await callOpenFile({
          path: targetPath,
          target: folderOnly ? "finder-folder" : "finder-reveal",
        });
        if (!res.ok) {
          toast.error(res.message || (isZh ? "无法打开路径" : "Unable to reveal path"));
        }
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [callOpenFile, isZh, toast],
  );

  const copyPath = useCallback(
    async (targetPath: string) => {
      try {
        await copyText(targetPath);
        toast.show(isZh ? "已复制路径" : "Copied path");
      } catch {
        toast.error(isZh ? "复制失败" : "Copy failed");
      }
    },
    [isZh, toast],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        root: {
          flex: 1,
          backgroundColor: c.surface0,
        },
        content: {
          padding: 16,
          gap: 14,
          maxWidth: 980,
          width: "100%",
          alignSelf: "center",
        },
        headerRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        },
        titleGroup: {
          gap: 3,
          flexShrink: 1,
        },
        title: {
          fontSize: 18,
          fontWeight: "600",
          color: c.foreground,
        },
        subtitle: {
          fontSize: 12,
          color: c.foregroundMuted,
        },
        tabBar: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          padding: 3,
          borderRadius: 10,
          backgroundColor: c.surface1,
          borderWidth: 1,
          borderColor: c.border,
          alignSelf: "flex-start",
        },
        tabBtn: {
          minHeight: 36,
          paddingHorizontal: 14,
          borderRadius: 7,
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
          gap: 6,
        },
        tabBtnActive: {
          backgroundColor: c.surface0,
          borderWidth: 1,
          borderColor: c.border,
        },
        tabText: {
          fontSize: 13,
          fontWeight: "500",
          color: c.foregroundMuted,
        },
        tabTextActive: {
          color: c.foreground,
          fontWeight: "600",
        },
        statusStrip: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
        },
        kpiCard: {
          flexGrow: 1,
          flexBasis: 140,
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          gap: 4,
        },
        kpiLabel: {
          fontSize: 11,
          color: c.foregroundMuted,
        },
        kpiValue: {
          fontSize: 15,
          fontWeight: "600",
          color: c.foreground,
        },
        badge: {
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface2,
          alignSelf: "flex-start",
        },
        badgeText: {
          fontSize: 11,
          fontWeight: "600",
          color: c.foreground,
        },
        btnRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          marginTop: 8,
        },
        btn: {
          minHeight: 44,
          paddingHorizontal: 14,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "row",
          gap: 6,
        },
        btnPrimary: {
          backgroundColor: c.accent,
          borderColor: c.accent,
        },
        btnText: {
          fontSize: 13,
          fontWeight: "500",
          color: c.foreground,
        },
        btnPrimaryText: {
          fontSize: 13,
          fontWeight: "600",
          color: c.accentForeground,
        },
        compactBtn: {
          minHeight: 32,
          paddingHorizontal: 10,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface0,
          alignItems: "center",
          justifyContent: "center",
        },
        compactBtnText: {
          fontSize: 12,
          fontWeight: "500",
          color: c.foreground,
        },
        listCard: {
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
          overflow: "hidden",
        },
        listRow: {
          padding: 12,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
          gap: 6,
        },
        listRowLast: {
          borderBottomWidth: 0,
        },
        rowTop: {
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        rowTitle: {
          fontSize: 13,
          fontWeight: "600",
          color: c.foreground,
          flexShrink: 1,
        },
        rowMeta: {
          fontSize: 12,
          color: c.foregroundMuted,
        },
        mono: {
          fontSize: 12,
          color: c.foregroundMuted,
          fontFamily: "Menlo",
        },
        inputWrap: {
          gap: 6,
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
        },
        inputLabel: {
          fontSize: 12,
          fontWeight: "500",
          color: c.foregroundMuted,
        },
        input: {
          minHeight: 40,
          paddingHorizontal: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface0,
          color: c.foreground,
          fontSize: 13,
        },
        resultBox: {
          padding: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface0,
          gap: 4,
          marginTop: 8,
        },
      }),
    [c],
  );

  const presetOptions = useMemo(
    () =>
      (snap?.presets ?? []).map((p) => ({
        value: p.id,
        label: isZh ? p.labelZh : p.labelEn,
      })),
    [snap?.presets, isZh],
  );

  const runtimeOptions = useMemo(
    () => [
      {
        value: "paseo" as const,
        label: isZh ? "Paseo 原生会话（推荐）" : "Paseo (Recommended)",
      },
      {
        value: "antigravity_ide" as const,
        label: "Antigravity IDE",
      },
      {
        value: "auto" as const,
        label: isZh ? "自动（IDE 优先，离线回退 Paseo）" : "Auto (IDE first, Paseo fallback)",
      },
    ],
    [isZh],
  );

  const escalateOptions = useMemo(
    () => [
      { value: "neon" as const, label: "Gemini 4 Neon" },
      { value: "pro" as const, label: "Gemini 4 Argon / Pro" },
      { value: "carbon" as const, label: "Gemini 4 Carbon" },
      { value: "opus-ag" as const, label: "Antigravity Opus 5.5" },
      { value: "helium" as const, label: isZh ? "保留 Gemini Helium" : "Keep Gemini Helium" },
      { value: "flash" as const, label: isZh ? "保留最新 Flash" : "Keep Latest Flash" },
    ],
    [isZh],
  );

  const cooldownOptions = useMemo(
    () =>
      [10, 15, 30, 60, 120].map((mins) => ({
        value: String(mins),
        label: isZh ? `${mins} 分钟` : `${mins} min`,
      })),
    [isZh],
  );

  const bugFix = snap?.lanes.bug_fix;
  const cadence = snap?.lanes.cadence;
  const intake = snap?.lanes.intake;
  const stats = snap?.stats;

  const statusTone = (status: string): string => {
    const low = status.toLowerCase();
    if (low === "succeeded" || low === "completed" || low === "resolved") {
      return c.statusSuccess;
    }
    if (low === "running" || low === "queued") {
      return c.statusWarning;
    }
    if (low === "failed" || low === "error") {
      return c.statusDanger;
    }
    return c.foregroundMuted;
  };

  const renderTaskRow = (task: AutofixTaskItem, idx: number, total: number) => (
    <View
      key={task.taskId}
      style={[styles.listRow, idx === total - 1 ? styles.listRowLast : null]}
      testID={`autofix-task-row-${task.taskId}`}
    >
      <View style={styles.rowTop}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {task.shortId ? `[${task.shortId}] ` : ""}
          {task.project}
          {task.title ? ` — ${task.title}` : ""}
        </Text>
        <View style={styles.badge}>
          <Text style={[styles.badgeText, { color: statusTone(task.status) }]}>
            {task.status}
          </Text>
        </View>
      </View>

      <Text style={styles.rowMeta} numberOfLines={2}>
        {task.modelTier || (isZh ? "未记录模型" : "unknown model")} ·{" "}
        {runtimeLabel(task.runtime, isZh)}
        {task.culprit ? ` · ${task.culprit}` : ""}
        {task.filterNoul != null ? ` · noul ${task.filterNoul.toFixed(2)}` : ""}
        {task.createdAt ? ` · ${formatShortTimestamp(task.createdAt)}` : ""}
      </Text>

      <View style={styles.btnRow}>
        {task.agentId && navigation?.openAgent ? (
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              navigation.openAgent({
                agentId: task.agentId as string,
                serverId: props.host.id,
              })
            }
            style={styles.compactBtn}
          >
            <Text style={styles.compactBtnText}>
              {isZh ? "打开会话" : "Open Agent"}
            </Text>
          </Pressable>
        ) : null}

        {task.url ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void openExternalUrl(task.url);
            }}
            style={styles.compactBtn}
          >
            <Text style={styles.compactBtnText}>Sentry</Text>
          </Pressable>
        ) : null}

        {task.workspacePath ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void revealPath(task.workspacePath, true);
            }}
            style={styles.compactBtn}
          >
            <Text style={styles.compactBtnText}>
              {isZh ? "打开目录" : "Reveal"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );

  const renderOriginRow = (
    origin: AutofixCodeOrigin,
    idx: number,
    total: number,
  ) => (
    <View
      key={origin.id}
      style={[styles.listRow, idx === total - 1 ? styles.listRowLast : null]}
      testID={`autofix-origin-row-${origin.id}`}
    >
      <View style={styles.rowTop}>
        <Text style={styles.rowTitle}>{origin.role}</Text>
        <View style={{ flexDirection: "row", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void revealPath(origin.path, false);
            }}
            style={styles.compactBtn}
          >
            <Text style={styles.compactBtnText}>
              {isZh ? "定位文件" : "Reveal"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void copyPath(origin.path);
            }}
            style={styles.compactBtn}
          >
            <Text style={styles.compactBtnText}>
              {isZh ? "复制路径" : "Copy"}
            </Text>
          </Pressable>
        </View>
      </View>
      <Text style={styles.mono} numberOfLines={1}>
        {origin.displayPath}
      </Text>
      {origin.endpoint ? (
        <Text style={styles.rowMeta} numberOfLines={1}>
          {origin.endpoint}
        </Text>
      ) : null}
    </View>
  );

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      testID="autofix-control-screen"
    >
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Text style={styles.title}>
            {isZh ? "缺陷自愈与模型路由" : "Auto-Fix & Model Routing"}
          </Text>
          <Text style={styles.subtitle}>
            {snap
              ? `${snap.configPath} · ${snap.hubUrl}`
              : isZh
                ? "正在加载自愈管道状态..."
                : "Loading auto-fix telemetry..."}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={styles.badge} testID="autofix-hub-status-badge">
            <Text
              style={[
                styles.badgeText,
                {
                  color: snap?.hubReachable
                    ? c.statusSuccess
                    : c.statusWarning,
                },
              ]}
            >
              {snap?.hubReachable
                ? isZh
                  ? "Webhook Hub 在线"
                  : "Hub Online"
                : isZh
                  ? "Webhook Hub 离线"
                  : "Hub Offline"}
            </Text>
          </View>

          <Pressable
            accessibilityRole="button"
            disabled={loading || busy}
            onPress={() => {
              void loadOverview(false);
            }}
            style={styles.btn}
            testID="autofix-refresh-btn"
          >
            <Icon name="RefreshCw" size={14} color={c.foreground} />
            <Text style={styles.btnText}>{isZh ? "刷新" : "Refresh"}</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.tabBar} testID="autofix-tab-bar">
        <Pressable
          accessibilityRole="button"
          onPress={() => setActiveTab("autofix")}
          style={[
            styles.tabBtn,
            activeTab === "autofix" ? styles.tabBtnActive : null,
          ]}
          testID="autofix-tab-autofix"
        >
          <Icon
            name="Wrench"
            size={14}
            color={activeTab === "autofix" ? c.foreground : c.foregroundMuted}
          />
          <Text
            style={[
              styles.tabText,
              activeTab === "autofix" ? styles.tabTextActive : null,
            ]}
          >
            {isZh ? "缺陷自愈" : "Auto-Fix"}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={() => setActiveTab("routing")}
          style={[
            styles.tabBtn,
            activeTab === "routing" ? styles.tabBtnActive : null,
          ]}
          testID="autofix-tab-routing"
        >
          <Icon
            name="Sliders"
            size={14}
            color={activeTab === "routing" ? c.foreground : c.foregroundMuted}
          />
          <Text
            style={[
              styles.tabText,
              activeTab === "routing" ? styles.tabTextActive : null,
            ]}
          >
            {isZh ? "全通道路由" : "Model Routing"}
          </Text>
        </Pressable>
      </View>

      {activeTab === "autofix" ? (
        <>
          <View style={styles.statusStrip} testID="autofix-kpi-strip">
            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>
                {isZh ? "当前自愈模型" : "Active Model"}
              </Text>
              <Text style={styles.kpiValue} testID="autofix-active-model">
                {bugFix?.displayLabel ?? "..."}
              </Text>
              <Text style={styles.rowMeta}>
                {bugFix
                  ? `${bugFix.target}${bugFix.nativeAvailable ? " · Native" : ""}`
                  : ""}
              </Text>
            </View>

            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>
                {isZh ? "执行运行时" : "Runtime"}
              </Text>
              <Text style={styles.kpiValue} testID="autofix-active-runtime">
                {runtimeLabel(bugFix?.runtime, isZh)}
              </Text>
              <Text style={styles.rowMeta}>
                {isZh
                  ? `重试升级：${bugFix?.escalateOnRetryTier ?? "neon"}`
                  : `Retry: ${bugFix?.escalateOnRetryTier ?? "neon"}`}
              </Text>
            </View>

            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>
                {isZh ? "自愈派发 / 历史" : "Dispatched / History"}
              </Text>
              <Text style={styles.kpiValue}>
                {stats?.dispatchedTasks ?? 0} / {snap?.recentTasks.length ?? 0}
              </Text>
              <Text style={styles.rowMeta}>
                {isZh
                  ? `降噪 ${stats?.suppressedNoise ?? 0} · 归并 ${stats?.coalescedWorkspace ?? 0}`
                  : `Suppressed ${stats?.suppressedNoise ?? 0} · Coalesced ${stats?.coalescedWorkspace ?? 0}`}
              </Text>
            </View>
          </View>

          <SettingsSection
            title={
              isZh
                ? "模型与运行时配置"
                : "Model & Runtime Configuration"
            }
          >
            <SettingsCard testID="autofix-policy-card">
              {bugFix && presetOptions.length > 0 ? (
                <>
                  <SettingsSelect
                    label={isZh ? "自愈默认模型" : "Auto-Fix Model"}
                    hint={
                      isZh
                        ? `当前解析：${bugFix.target} · 推理档位 ${bugFix.effort.toUpperCase()}`
                        : `Resolved: ${bugFix.target} · effort ${bugFix.effort.toUpperCase()}`
                    }
                    value={bugFix.presetId}
                    options={presetOptions}
                    disabled={busy}
                    onValueChange={(next) => {
                      void applyRoutingChange({
                        action: "set",
                        lane: "bug_fix",
                        presetId: next,
                      });
                    }}
                  />

                  <SettingsSelect
                    label={isZh ? "执行运行时" : "Execution Runtime"}
                    hint={
                      isZh
                        ? "控制 Sentry 缺陷自愈默认在 Paseo 还是 Antigravity IDE 中拉起"
                        : "Select where Sentry auto-fix sessions launch by default"
                    }
                    value={(bugFix.runtime ?? "paseo") as ModelRoutingRuntime}
                    options={runtimeOptions}
                    disabled={busy}
                    onValueChange={(next) => {
                      void applyRoutingChange({
                        action: "set",
                        lane: "bug_fix",
                        runtime: next,
                      });
                    }}
                  />

                  <SettingsSelect
                    label={isZh ? "失败重试升级档位" : "Retry Escalation Tier"}
                    hint={
                      isZh
                        ? "首次修复失败后自动升级到更强推理模型"
                        : "Escalates automatically on retry"
                    }
                    value={
                      (bugFix.escalateOnRetryTier ??
                        "neon") as ModelRoutingEscalateTier
                    }
                    options={escalateOptions}
                    disabled={busy}
                    onValueChange={(next) => {
                      void applyRoutingChange({
                        action: "set",
                        lane: "bug_fix",
                        escalateOnRetryTier: next,
                      });
                    }}
                  />

                  <SettingsSwitch
                    label={isZh ? "同工作区并发去重" : "Workspace Deduplication"}
                    hint={
                      isZh
                        ? "同一代码库已有自愈任务运行时，将并发告警归并至当前会话"
                        : "Coalesce concurrent alerts for the same repository into the active session"
                    }
                    value={bugFix.dedupPerWorkspace}
                    disabled={busy}
                    onValueChange={(next) => {
                      void applyRoutingChange({
                        action: "set",
                        lane: "bug_fix",
                        dedupPerWorkspace: next,
                      });
                    }}
                  />

                  <SettingsSelect
                    label={isZh ? "去重冷却窗口" : "Dedup Cooldown"}
                    value={String(bugFix.dedupCooldownMinutes || 30)}
                    options={cooldownOptions}
                    disabled={busy}
                    onValueChange={(next) => {
                      void applyRoutingChange({
                        action: "set",
                        lane: "bug_fix",
                        dedupCooldownMinutes: Number(next),
                      });
                    }}
                  />
                </>
              ) : (
                <View style={{ padding: 12 }}>
                  <Text style={styles.rowMeta}>
                    {isZh ? "正在读取模型路由配置..." : "Loading routing policy..."}
                  </Text>
                </View>
              )}
            </SettingsCard>

            <View style={styles.btnRow}>
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => {
                  void applyRoutingChange({
                    action: "simulate",
                    scenario: "bug_fix",
                  });
                }}
                style={styles.btn}
                testID="autofix-sim-initial-btn"
              >
                <Text style={styles.btnText}>
                  {isZh ? "预演首次触发" : "Simulate Initial"}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => {
                  void applyRoutingChange({
                    action: "simulate",
                    scenario: "bug_fix_retry",
                  });
                }}
                style={styles.btn}
                testID="autofix-sim-retry-btn"
              >
                <Text style={styles.btnText}>
                  {isZh ? "预演重试升级" : "Simulate Retry"}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => {
                  void applyRoutingChange(
                    { action: "reset", lane: "bug_fix" },
                    isZh
                      ? "已恢复默认缺陷自愈策略 (Gemini Helium XHigh · Paseo)"
                      : "Restored bug-fix defaults (Gemini Helium XHigh · Paseo)",
                  );
                }}
                style={styles.btn}
                testID="autofix-reset-bugfix-btn"
              >
                <Text style={styles.btnText}>
                  {isZh ? "恢复自愈默认" : "Restore Defaults"}
                </Text>
              </Pressable>
            </View>

            {routingSim ? (
              <View style={styles.resultBox} testID="autofix-sim-output">
                <Text style={styles.rowTitle}>{routingSim.scenarioLabel}</Text>
                <Text style={styles.rowMeta}>{routingSim.summary}</Text>
              </View>
            ) : null}
          </SettingsSection>

          <SettingsSection
            title={
              isZh
                ? `最近自愈记录 (${snap?.recentTasks.length ?? 0})`
                : `Recent Auto-Fix Runs (${snap?.recentTasks.length ?? 0})`
            }
          >
            <View style={styles.listCard} testID="autofix-recent-tasks-list">
              {snap && snap.recentTasks.length > 0 ? (
                snap.recentTasks.map((task, idx) =>
                  renderTaskRow(task, idx, snap.recentTasks.length),
                )
              ) : (
                <View style={{ padding: 14 }}>
                  <Text style={styles.rowMeta}>
                    {snap?.hubReachable
                      ? isZh
                        ? "暂无 Sentry 缺陷自愈任务记录。"
                        : "No Sentry auto-fix runs recorded yet."
                      : isZh
                        ? `Webhook Hub 当前不可达 (${snap?.hubError ?? "offline"})，启动后可查看实时历史记录。`
                        : `Webhook Hub unavailable (${snap?.hubError ?? "offline"}).`}
                  </Text>
                </View>
              )}
            </View>
          </SettingsSection>

          <SettingsSection
            title={isZh ? "线上演练对账（真实过滤与路由）" : "Live Dry-Run Reconciler"}
          >
            <View style={styles.inputWrap} testID="autofix-dryrun-box">
              <Text style={styles.inputLabel}>
                {isZh ? "项目标识" : "Project Slug"}
              </Text>
              <TextInput
                style={styles.input}
                value={sampleProject}
                onChangeText={setSampleProject}
                placeholder="sample-service"
                placeholderTextColor={c.foregroundMuted}
              />

              <Text style={styles.inputLabel}>
                {isZh ? "异常标题" : "Error Title"}
              </Text>
              <TextInput
                style={styles.input}
                value={sampleTitle}
                onChangeText={setSampleTitle}
                placeholder="TypeError: Cannot read properties of undefined"
                placeholderTextColor={c.foregroundMuted}
              />

              <Text style={styles.inputLabel}>
                {isZh ? "故障位置" : "Culprit"}
              </Text>
              <TextInput
                style={styles.input}
                value={sampleCulprit}
                onChangeText={setSampleCulprit}
                placeholder="src/api/handler.ts"
                placeholderTextColor={c.foregroundMuted}
              />

              <View style={styles.btnRow}>
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => {
                    void runDryRun();
                  }}
                  style={[styles.btn, styles.btnPrimary]}
                  testID="autofix-dryrun-submit-btn"
                >
                  <Text style={styles.btnPrimaryText}>
                    {isZh ? "运行真实预演" : "Run Dry-Run"}
                  </Text>
                </Pressable>
              </View>

              {snap?.diagnoseResult ? (
                <View style={styles.resultBox} testID="autofix-dryrun-result">
                  <Text style={styles.rowTitle}>
                    {snap.diagnoseResult.wouldDispatch
                      ? isZh
                        ? "判定：触发自动修复"
                        : "Verdict: Would Dispatch"
                      : isZh
                        ? "判定：抑制跳过"
                        : "Verdict: Suppressed"}
                  </Text>
                  <Text style={styles.rowMeta}>
                    {snap.diagnoseResult.resolvedDisplayLabel} (
                    {snap.diagnoseResult.resolvedTarget}) ·{" "}
                    {runtimeLabel(snap.diagnoseResult.resolvedRuntime, isZh)}
                  </Text>
                  <Text style={styles.mono}>
                    {snap.diagnoseResult.displayWorkspacePath}
                  </Text>
                  <Text style={styles.rowMeta}>
                    {snap.diagnoseResult.benignAutoHealReason
                      ? `Benign rule: ${snap.diagnoseResult.benignAutoHealReason}`
                      : `Filter: ${snap.diagnoseResult.filterReason}${
                          snap.diagnoseResult.filterNoul != null
                            ? ` (noul=${snap.diagnoseResult.filterNoul.toFixed(2)})`
                            : ""
                        }`}
                  </Text>
                </View>
              ) : null}
            </View>
          </SettingsSection>

          <SettingsSection
            title={isZh ? "代码溯源与规范入口" : "Code Origin & SSOT"}
          >
            <View style={styles.listCard} testID="autofix-code-origins-list">
              {(snap?.codeOrigins ?? []).map((origin, idx, arr) =>
                renderOriginRow(origin, idx, arr.length),
              )}
            </View>
          </SettingsSection>
        </>
      ) : (
        <SettingsSection
          title={
            isZh
              ? "全通道默认模型路由（自愈 · 周期 · 收件箱）"
              : "Autonomous Task-Lane Model Routing"
          }
        >
          <View style={styles.statusStrip}>
            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>
                {isZh ? "周期任务默认模型" : "Cadence Default"}
              </Text>
              <Text style={styles.kpiValue} testID="autofix-cadence-model">
                {cadence?.displayLabel ?? "..."}
              </Text>
              <Text style={styles.rowMeta}>
                {cadence ? formatLaneTargetSummary(cadence) : ""}
              </Text>
            </View>
            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>
                {isZh ? "周期调度对齐" : "Schedules Aligned"}
              </Text>
              <Text style={styles.kpiValue} testID="autofix-schedules-aligned">
                {snap?.scheduleAlignment.aligned ?? 0} /{" "}
                {snap?.scheduleAlignment.total ?? 0}
              </Text>
              <Text style={styles.rowMeta}>
                {isZh
                  ? `待同步 ${snap?.scheduleAlignment.drifted ?? 0}`
                  : `${snap?.scheduleAlignment.drifted ?? 0} drifted`}
              </Text>
            </View>
            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>
                {isZh ? "当前决策模式" : "Decision Mode"}
              </Text>
              <Text style={styles.kpiValue}>
                {snap?.decisionMode === "manual"
                  ? isZh
                    ? "人工覆盖"
                    : "Manual"
                  : isZh
                    ? "智能自动"
                    : "Autonomous"}
              </Text>
              <Text style={styles.rowMeta}>{snap?.configPath ?? ""}</Text>
            </View>
          </View>

          <SettingsCard testID="autofix-all-lanes-card">
            {bugFix && cadence && intake && presetOptions.length > 0 ? (
              <>
                <SettingsSelect
                  label={isZh ? "生产缺陷自愈" : "Production Auto-Fix"}
                  hint={`${formatLaneTargetSummary(bugFix)} · ${runtimeLabel(bugFix.runtime, isZh)}`}
                  value={bugFix.presetId}
                  options={presetOptions}
                  disabled={busy}
                  onValueChange={(next) => {
                    void applyRoutingChange({
                      action: "set",
                      lane: "bug_fix" as ModelRoutingLaneId,
                      presetId: next,
                    });
                  }}
                />
                <SettingsSelect
                  label={
                    isZh
                      ? "周期调度任务（现有与未来）"
                      : "Recurring Cadences (Existing & Future)"
                  }
                  hint={
                    isZh
                      ? `${formatLaneTargetSummary(cadence)} · 切换后自动同步全部非 @pin 调度`
                      : `${formatLaneTargetSummary(cadence)} · Automatically syncs all non-@pin schedules`
                  }
                  value={cadence.presetId}
                  options={presetOptions}
                  disabled={busy}
                  onValueChange={(next) => {
                    void applyRoutingChange({
                      action: "set",
                      lane: "cadence" as ModelRoutingLaneId,
                      presetId: next,
                      syncSchedules: true,
                    });
                  }}
                />
                <SettingsSelect
                  label={isZh ? "周期任务默认思考强度" : "Cadence Reasoning Effort"}
                  hint={
                    isZh
                      ? "同步更新所有非 @pin 现有与未来周期任务的思考强度"
                      : "Updates thinkingOptionId across existing and future recurring schedules"
                  }
                  value={(cadence.effort || "xhigh") as "xhigh" | "high" | "medium" | "low"}
                  options={[
                    { value: "xhigh", label: "Extra High (xhigh)" },
                    { value: "high", label: "High (high)" },
                    { value: "medium", label: "Medium (medium)" },
                    { value: "low", label: "Low (low)" },
                  ]}
                  disabled={busy}
                  onValueChange={(next) => {
                    void applyRoutingChange({
                      action: "set",
                      lane: "cadence" as ModelRoutingLaneId,
                      effort: next as "xhigh" | "high" | "medium" | "low",
                      syncSchedules: true,
                    });
                  }}
                />
                <SettingsSwitch
                  label={isZh ? "周期任务配额耗尽自动回退" : "Cadence Quota Fallback"}
                  hint={
                    isZh
                      ? "当默认模型池不可用时自动回退备用高速模型"
                      : "Fall back to an available fast model when the primary pool is exhausted"
                  }
                  value={cadence.quotaFallbackEnabled !== false}
                  disabled={busy}
                  onValueChange={(next) => {
                    void applyRoutingChange({
                      action: "set",
                      lane: "cadence" as ModelRoutingLaneId,
                      quotaFallbackEnabled: next,
                    });
                  }}
                />
                <SettingsSelect
                  label={isZh ? "任务收件箱" : "Task Inbox"}
                  hint={`${formatLaneTargetSummary(intake)} · ${intake.routingMode ?? "flash_for_routine"}`}
                  value={intake.presetId}
                  options={presetOptions}
                  disabled={busy}
                  onValueChange={(next) => {
                    void applyRoutingChange({
                      action: "set",
                      lane: "intake" as ModelRoutingLaneId,
                      presetId: next,
                    });
                  }}
                />
              </>
            ) : null}
          </SettingsCard>

          <View style={styles.btnRow}>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                void applyRoutingChange({ action: "sync" });
              }}
              style={[styles.btn, styles.btnPrimary]}
              testID="autofix-sync-schedules-btn"
            >
              <Text style={styles.btnPrimaryText}>
                {isZh ? "同步全量周期调度" : "Sync All Schedules"}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                void applyRoutingChange({
                  action: "simulate",
                  scenario: "cadence",
                });
              }}
              style={styles.btn}
              testID="autofix-sim-cadence-btn"
            >
              <Text style={styles.btnText}>
                {isZh ? "预演周期调度路由" : "Simulate Cadence"}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                void applyRoutingChange({ action: "reset", syncSchedules: true });
              }}
              style={styles.btn}
              testID="autofix-reset-all-btn"
            >
              <Text style={styles.btnText}>
                {isZh ? "恢复全通道默认" : "Restore All Defaults"}
              </Text>
            </Pressable>
          </View>

          {routingSim ? (
            <View style={styles.resultBox} testID="autofix-routing-sim-output">
              <Text style={styles.rowTitle}>{routingSim.scenarioLabel}</Text>
              <Text style={styles.rowMeta}>{routingSim.summary}</Text>
            </View>
          ) : null}
        </SettingsSection>
      )}
    </ScrollView>
  );
}
