import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSelect, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import {
  type ModelRoutingEscalateTier,
  type ModelRoutingLaneId,
  type ModelRoutingRuntime,
  manageModelRoutingRpc,
} from "../shared/model-routing-contracts";
import {
  formatLaneReadiness,
  formatLaneTargetSummary,
  openModelRoutingDrawer,
} from "./model-routing-web";

type RoutingSnapshot = RpcOutput<typeof manageModelRoutingRpc>;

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

export function ModelRoutingSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callRouting = useRpc(manageModelRoutingRpc);
  const [snap, setSnap] = useState<RoutingSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void callRouting({ action: "status" })
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {
        // Ignore silent background initial fetch error
      });
    return () => {
      alive = false;
    };
  }, [callRouting]);

  const updateLanePreset = (lane: ModelRoutingLaneId, presetId: string) => {
    if (busy) return;
    setBusy(true);
    void callRouting({
      action: "set",
      lane,
      presetId,
      syncSchedules: lane === "cadence",
    })
      .then((res) => {
        setSnap(res);
        toast.show(res.message);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), {
          variant: "error",
        });
      })
      .finally(() => setBusy(false));
  };

  const updateCadenceEffort = (effort: "xhigh" | "high" | "medium" | "low") => {
    if (busy) return;
    setBusy(true);
    void callRouting({
      action: "set",
      lane: "cadence",
      effort,
      syncSchedules: true,
    })
      .then((res) => {
        setSnap(res);
        toast.show(res.message);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), {
          variant: "error",
        });
      })
      .finally(() => setBusy(false));
  };

  const toggleCadenceQuotaFallback = () => {
    if (busy || !snap) return;
    setBusy(true);
    const nextVal = snap.lanes.cadence.quotaFallbackEnabled === false;
    void callRouting({
      action: "set",
      lane: "cadence",
      quotaFallbackEnabled: nextVal,
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? nextVal
              ? "已开启周期调度配额耗尽自动回退"
              : "已关闭周期调度配额耗尽自动回退"
            : nextVal
              ? "Enabled cadence quota-exhaustion fallback"
              : "Disabled cadence quota-exhaustion fallback",
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), {
          variant: "error",
        });
      })
      .finally(() => setBusy(false));
  };

  const toggleWorkspaceDedup = () => {
    if (busy || !snap) return;
    setBusy(true);
    const nextVal = !snap.lanes.bug_fix.dedupPerWorkspace;
    void callRouting({
      action: "set",
      lane: "bug_fix",
      dedupPerWorkspace: nextVal,
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? nextVal
              ? "已开启同工作区缺陷自愈并发防重"
              : "已关闭同工作区缺陷自愈并发防重"
            : nextVal
              ? "Enabled per-workspace bug-fix deduplication"
              : "Disabled per-workspace bug-fix deduplication",
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), {
          variant: "error",
        });
      })
      .finally(() => setBusy(false));
  };

  const runSimulate = (
    scenario: "bug_fix" | "bug_fix_retry" | "cadence" | "intake_complex",
  ) => {
    if (busy) return;
    setBusy(true);
    void callRouting({ action: "simulate", scenario })
      .then((res) => {
        setSnap(res);
        const sim = res.simulation;
        const msg =
          sim && !isZh
            ? `Simulated ${sim.scenario}: ${sim.displayLabel} (${sim.target})`
            : res.message;
        toast.show(msg);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), {
          variant: "error",
        });
      })
      .finally(() => setBusy(false));
  };

  const syncFleetNow = () => {
    if (busy) return;
    setBusy(true);
    void callRouting({ action: "sync" })
      .then((res) => {
        setSnap(res);
        toast.show(res.message);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), {
          variant: "error",
        });
      })
      .finally(() => setBusy(false));
  };

  const resetDefaults = () => {
    if (busy) return;
    setBusy(true);
    void callRouting({ action: "reset", syncSchedules: true })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? "已恢复全通道智能自动默认路由"
            : "Restored autonomous model routing defaults",
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), {
          variant: "error",
        });
      })
      .finally(() => setBusy(false));
  };

  const options = (snap?.presets ?? []).map((p) => ({
    value: p.id,
    label: isZh ? p.labelZh : p.labelEn,
  }));

  const bugFix = snap?.lanes.bug_fix;
  const cadence = snap?.lanes.cadence;
  const intake = snap?.lanes.intake;
  const align = snap?.scheduleAlignment;

  return (
    <SettingsSection
      title={
        isZh
          ? "默认模型与智能路由中枢"
          : "Default Model & Autonomous Task Routing"
      }
    >
      <View style={styles.diagBox} testID="model-routing-settings-card">
        <Text style={styles.label}>
          {isZh
            ? "按生产缺陷自愈、周期调度与收件箱分流三大通道统一治理默认模型与思考强度。周期调度默认使用 Gemini Helium (XHigh)，修改后自动同步全部现有非 @pin 计划并作为未来新建任务的默认配置。"
            : "Centralizes default models and reasoning effort across production auto-fix, recurring schedules, and task inbox lanes. Recurring schedules default to Gemini Helium (XHigh); updates automatically sync all non-@pin existing schedules and apply to future schedules."}
        </Text>

        <Text style={styles.detail} testID="model-routing-live-summary">
          {isZh
            ? `生效快照：缺陷自愈 -> ${bugFix?.displayLabel ?? "读取中"} · 周期任务 -> ${cadence?.displayLabel ?? "读取中"} · 收件箱 -> ${intake?.displayLabel ?? "读取中"} · 调度对齐 ${align?.aligned ?? 0}/${align?.total ?? 0}`
            : `Active routes: Bug fix -> ${bugFix?.displayLabel ?? "loading"} · Cadence -> ${cadence?.displayLabel ?? "loading"} · Inbox -> ${intake?.displayLabel ?? "loading"} · Aligned schedules ${align?.aligned ?? 0}/${align?.total ?? 0}`}
        </Text>

        {options.length > 0 && bugFix && cadence && intake ? (
          <>
            <SettingsSelect
              label={
                isZh
                  ? "生产缺陷自愈与排障默认策略"
                  : "Production Fix & Debug Default Model"
              }
              hint={
                isZh
                  ? `当前生效：${formatLaneTargetSummary(bugFix)} · ${formatLaneReadiness(bugFix, true)} · 同目录并发归并：${bugFix.dedupPerWorkspace ? "开启" : "关闭"}`
                  : `Resolved: ${formatLaneTargetSummary(bugFix)} · ${formatLaneReadiness(bugFix, false)} · Workspace dedup: ${bugFix.dedupPerWorkspace ? "on" : "off"}`
              }
              value={bugFix.presetId}
              options={options}
              onValueChange={(next) => updateLanePreset("bug_fix", next)}
            />

            <SettingsSelect
              label={
                isZh
                  ? "周期调度任务默认模型（现有 + 未来）"
                  : "Recurring Cadence Default Model (Existing & Future)"
              }
              hint={
                isZh
                  ? `当前生效：${formatLaneTargetSummary(cadence)} · ${formatLaneReadiness(cadence, true)} · 已对齐 ${align?.aligned ?? 0}/${align?.total ?? 0} 个调度（切换后自动同步全量非 @pin 计划）`
                  : `Resolved: ${formatLaneTargetSummary(cadence)} · ${formatLaneReadiness(cadence, false)} · ${align?.aligned ?? 0}/${align?.total ?? 0} schedules aligned (syncs all non-@pin schedules)`
              }
              value={cadence.presetId}
              options={options}
              onValueChange={(next) => updateLanePreset("cadence", next)}
            />

            <SettingsSelect
              label={
                isZh
                  ? "周期调度默认思考强度"
                  : "Recurring Cadence Default Reasoning Effort"
              }
              hint={
                isZh
                  ? "控制周期任务在 Paseo 中写入的 thinkingOptionId（默认 XHigh，修改立即同步全量计划）"
                  : "Sets thinkingOptionId for existing and future recurring schedules (default XHigh)"
              }
              value={(cadence.effort || "xhigh") as "xhigh" | "high" | "medium" | "low"}
              options={[
                { value: "xhigh", label: "Extra High (xhigh)" },
                { value: "high", label: "High (high)" },
                { value: "medium", label: "Medium (medium)" },
                { value: "low", label: "Low (low)" },
              ]}
              onValueChange={(next) =>
                updateCadenceEffort(next as "xhigh" | "high" | "medium" | "low")
              }
            />

            <SettingsSelect
              label={
                isZh
                  ? "任务收件箱自治分流策略"
                  : "Task Inbox Autonomous Routing"
              }
              hint={
                isZh
                  ? `当前生效：${intake.target} · 常规任务优先最新高速模型，复杂架构任务自动升级旗舰模型`
                  : `Resolved: ${intake.target} · Routine tasks use newest Flash; complex architecture escalates automatically`
              }
              value={intake.presetId}
              options={options}
              onValueChange={(next) => updateLanePreset("intake", next)}
            />

            <SettingsSelect
              label={isZh ? "缺陷自愈执行运行时" : "Bug-Fix Execution Runtime"}
              hint={
                isZh
                  ? "选择 Sentry 生产缺陷自愈默认在 Paseo 还是 Antigravity IDE 中运行"
                  : "Select whether Sentry auto-fix sessions launch in Paseo or Antigravity IDE"
              }
              value={(bugFix.runtime ?? "paseo") as ModelRoutingRuntime}
              options={[
                { value: "paseo", label: isZh ? "Paseo 原生会话（推荐）" : "Paseo (Recommended)" },
                { value: "antigravity_ide", label: "Antigravity IDE" },
                { value: "auto", label: isZh ? "自动回退" : "Auto" },
              ]}
              onValueChange={(next) => {
                if (busy) return;
                setBusy(true);
                void callRouting({
                  action: "set",
                  lane: "bug_fix",
                  runtime: next as ModelRoutingRuntime,
                })
                  .then((res) => {
                    setSnap(res);
                    toast.show(res.message);
                  })
                  .finally(() => setBusy(false));
              }}
            />

            <SettingsSelect
              label={isZh ? "缺陷自愈重试升级档位" : "Bug-Fix Retry Escalation Tier"}
              hint={
                isZh
                  ? `首次触发默认 ${bugFix.target}，失败重试自动升级至所选推理档位`
                  : `Initial fix uses ${bugFix.target}; retries escalate to the selected tier`
              }
              value={(bugFix.escalateOnRetryTier ?? "neon") as ModelRoutingEscalateTier}
              options={[
                { value: "neon", label: "Gemini 4 Neon" },
                { value: "pro", label: "Gemini 4 Argon / Pro" },
                { value: "carbon", label: "Gemini 4 Carbon" },
                { value: "opus-ag", label: "Antigravity Opus" },
                { value: "helium", label: isZh ? "保留 Gemini Helium" : "Keep Gemini Helium" },
                { value: "flash", label: isZh ? "保留最新 Flash" : "Keep Latest Flash" },
              ]}
              onValueChange={(next) => {
                if (busy) return;
                setBusy(true);
                void callRouting({
                  action: "set",
                  lane: "bug_fix",
                  escalateOnRetryTier: next as ModelRoutingEscalateTier,
                })
                  .then((res) => {
                    setSnap(res);
                    toast.show(res.message);
                  })
                  .finally(() => setBusy(false));
              }}
            />

            <SettingsSelect
              label={isZh ? "收件箱难度分级模式" : "Inbox Difficulty Routing Mode"}
              hint={
                isZh
                  ? "控制入站 Webhook 与任务收件箱如何按任务复杂度升级模型"
                  : "Controls when incoming webhook and inbox tasks escalate beyond Flash"
              }
              value={intake.routingMode ?? "flash_for_routine"}
              options={[
                {
                  value: "flash_for_routine",
                  label: isZh ? "常规走 Flash · 复杂升旗舰" : "Flash for routine · Escalate frontier",
                },
                {
                  value: "by_difficulty",
                  label: isZh ? "按难度分级 (Flash -> Pro -> Opus)" : "By difficulty (Flash -> Pro -> Opus)",
                },
                {
                  value: "flash_first",
                  label: isZh ? "始终优先最新 Flash" : "Always prefer latest Flash",
                },
              ]}
              onValueChange={(next) => {
                if (busy) return;
                setBusy(true);
                void callRouting({
                  action: "set",
                  lane: "intake",
                  routingMode: next as "flash_for_routine" | "by_difficulty" | "flash_first",
                })
                  .then((res) => {
                    setSnap(res);
                    toast.show(res.message);
                  })
                  .finally(() => setBusy(false));
              }}
            />
          </>
        ) : null}

        {snap?.simulation ? (
          <Text style={styles.detail} testID="model-routing-sim-output">
            {isZh
              ? snap.simulation.summary
              : `Simulated ${snap.simulation.scenario}: ${snap.simulation.displayLabel} (${snap.simulation.target}, ${formatLaneReadiness(snap.simulation, false)}${snap.simulation.dedupPerWorkspace ? `, workspace dedup ${snap.simulation.dedupCooldownMinutes}m` : ""})`}
          </Text>
        ) : null}

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              void openModelRoutingDrawer((input) => callRouting(input));
            }}
            style={[styles.btn, { minHeight: 44, justifyContent: "center" }]}
            testID="model-routing-open-drawer-btn"
          >
            <Text style={styles.btnText}>
              {isZh ? "打开路由配置面板" : "Open Routing Panel"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runSimulate("cadence")}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="model-routing-sim-cadence-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "预演周期调度路由" : "Simulate Cadence"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runSimulate("bug_fix")}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="model-routing-sim-bugfix-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "预演缺陷自愈路由" : "Simulate Bug Fix"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={toggleCadenceQuotaFallback}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="model-routing-toggle-qfb-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh
                ? cadence?.quotaFallbackEnabled !== false
                  ? "周期配额回退：已开启"
                  : "周期配额回退：已关闭"
                : cadence?.quotaFallbackEnabled !== false
                  ? "Cadence Fallback: On"
                  : "Cadence Fallback: Off"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={toggleWorkspaceDedup}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="model-routing-toggle-dedup-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh
                ? bugFix?.dedupPerWorkspace
                  ? "同目录防重：已开启"
                  : "同目录防重：已关闭"
                : bugFix?.dedupPerWorkspace
                  ? "Workspace Dedup: On"
                  : "Workspace Dedup: Off"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={syncFleetNow}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="model-routing-sync-fleet-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "同步全量周期调度" : "Sync All Schedules"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={resetDefaults}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="model-routing-reset-defaults-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "恢复智能自动" : "Restore Auto"}
            </Text>
          </Pressable>
        </View>
      </View>
    </SettingsSection>
  );
}
