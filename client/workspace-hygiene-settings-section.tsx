import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsSelect,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import { manageWorkspaceHygieneRpc } from "../shared/workspace-hygiene-contracts";

type WorkspaceHygieneSnapshot = RpcOutput<typeof manageWorkspaceHygieneRpc>;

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

const DAYS_OPTIONS_ZH = [
  { value: "3", label: "3 天" },
  { value: "7", label: "7 天" },
  { value: "14", label: "14 天" },
  { value: "30", label: "30 天" },
];

const DAYS_OPTIONS_EN = [
  { value: "3", label: "3 days" },
  { value: "7", label: "7 days" },
  { value: "14", label: "14 days" },
  { value: "30", label: "30 days" },
];

const SCHEDULE_SLOTS_ZH = [
  { value: "0:3:30", label: "每周日 03:30" },
  { value: "0:2:30", label: "每周日 02:30" },
  { value: "6:3:30", label: "每周六 03:30" },
  { value: "1:3:30", label: "每周一 03:30" },
];

const SCHEDULE_SLOTS_EN = [
  { value: "0:3:30", label: "Weekly Sun 03:30" },
  { value: "0:2:30", label: "Weekly Sun 02:30" },
  { value: "6:3:30", label: "Weekly Sat 03:30" },
  { value: "1:3:30", label: "Weekly Mon 03:30" },
];

const RENDERER_GUARD_OPTIONS_ZH = [
  { value: "auto", label: "自动安全重开" },
  { value: "alert", label: "仅告警不重开" },
  { value: "off", label: "关闭" },
];

const RENDERER_GUARD_OPTIONS_EN = [
  { value: "auto", label: "Auto safe relaunch" },
  { value: "alert", label: "Alert only" },
  { value: "off", label: "Off" },
];

const RENDERER_CAP_OPTIONS_ZH = [
  { value: "2560", label: "2.5 GB" },
  { value: "3072", label: "3.0 GB" },
  { value: "3584", label: "3.5 GB" },
  { value: "4096", label: "4.0 GB" },
];

const RENDERER_CAP_OPTIONS_EN = [
  { value: "2560", label: "2.5 GB" },
  { value: "3072", label: "3.0 GB" },
  { value: "3584", label: "3.5 GB" },
  { value: "4096", label: "4.0 GB" },
];

export function WorkspaceHygieneSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callHygiene = useRpc(manageWorkspaceHygieneRpc);
  const [snap, setSnap] = useState<WorkspaceHygieneSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void callHygiene({ action: "status" })
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {
        // Ignore silent initial background fetch error
      });
    return () => {
      alive = false;
    };
  }, [callHygiene]);

  const formatToast = (res: WorkspaceHygieneSnapshot): string => {
    if (!res.ok) {
      return isZh
        ? res.issues[0] ?? "工作区卫生巡检发现异常"
        : res.issues[0] ?? "Workspace hygiene check reported issues";
    }
    if (res.action === "dry_run") {
      return isZh
        ? `演练完成：可安全归档 ${res.safeCandidateCount} 个超过 ${res.olderThanDays} 天的非保护工作区`
        : `Dry-run complete: ${res.safeCandidateCount} safe candidates older than ${res.olderThanDays} days`;
    }
    if (res.action === "backup") {
      return isZh
        ? res.lastRunBackupVerified
          ? "去敏状态云备份已上传并校验通过"
          : "云备份预检完成"
        : res.lastRunBackupVerified
          ? "Secrets-free cloud backup uploaded and verified"
          : "Cloud backup preview ready";
    }
    if (res.action === "apply") {
      return isZh
        ? `已安全归档 ${res.lastRunArchived}/${res.lastRunRequested} 个过期工作区`
        : `Safely archived ${res.lastRunArchived}/${res.lastRunRequested} stale workspaces`;
    }
    if (res.action === "relaunch_desktop") {
      return isZh
        ? "已安全重开桌面窗口，后台智能体未受中断"
        : "Safely relaunched desktop window without interrupting background agents";
    }
    if (res.action === "schedule_install") {
      return isZh
        ? `定时守护已安装并同步：${res.scheduleExprZh}`
        : `Weekly schedule installed and synced: ${res.scheduleExprEn}`;
    }
    if (res.action === "config") {
      return isZh
        ? `已保存策略：${res.olderThanDays} 天阈值，${res.scheduleExprZh}`
        : `Saved policy: ${res.olderThanDays}d cutoff, ${res.scheduleExprEn}`;
    }
    if (res.action === "reset") {
      return isZh
        ? "已恢复默认工作区归档与云备策略"
        : "Restored default workspace hygiene policy";
    }
    return isZh
      ? `状态正常：活跃 ${res.activeCount} 个，可安全归档 ${res.safeCandidateCount} 个`
      : `Healthy: ${res.activeCount} active, ${res.safeCandidateCount} safe candidates`;
  };

  const invoke = (
    payload: Parameters<typeof callHygiene>[0],
    customToast?: string,
  ) => {
    if (busy) return;
    setBusy(true);
    void callHygiene(payload)
      .then((res) => {
        setSnap(res);
        toast.show(customToast ?? formatToast(res));
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), {
          variant: "error",
        });
      })
      .finally(() => setBusy(false));
  };

  const sourceLabel = snap
    ? isZh
      ? snap.configSource === "override"
        ? "自定义覆盖"
        : "默认规则"
      : snap.configSource === "override"
        ? "Custom override"
        : "Default rule"
    : isZh
      ? "读取中"
      : "Loading";

  const daysVal = String(snap?.olderThanDays ?? 7);
  const guardModeVal = snap?.rendererGuardMode ?? "auto";
  const capVal = String(snap?.rendererHardRssMb ?? 3584);
  const capOptions = isZh ? RENDERER_CAP_OPTIONS_ZH : RENDERER_CAP_OPTIONS_EN;
  const effectiveCapOptions = capOptions.some((o) => o.value === capVal)
    ? capOptions
    : [...capOptions, { value: capVal, label: `${(Number(capVal) / 1024).toFixed(1)} GB` }];
  const slotVal = `${snap?.scheduleWeekday ?? 0}:${snap?.scheduleHour ?? 3}:${snap?.scheduleMinute ?? 30}`;
  const slotOptions = isZh ? SCHEDULE_SLOTS_ZH : SCHEDULE_SLOTS_EN;
  const effectiveSlotOptions = slotOptions.some((o) => o.value === slotVal)
    ? slotOptions
    : [
        ...slotOptions,
        {
          value: slotVal,
          label: isZh
            ? snap?.scheduleExprZh ?? slotVal
            : snap?.scheduleExprEn ?? slotVal,
        },
      ];

  return (
    <SettingsSection
      title={
        isZh
          ? "工作区卫生、每周自动云备与安全归档"
          : "Workspace Hygiene, Weekly Cloud Backup & Safe Archive"
      }
    >
      <View style={styles.diagBox} testID="workspace-hygiene-settings-card">
        <Text style={styles.label}>
          {isZh
            ? "零词元定时先完成去敏云端备份并校验，再按严格白名单安全归档超期已完成工作区，永久保护置顶、标签、工作树、待办与活跃会话；已归档会话仍可在历史记录中检索和恢复。"
            : "Runs a zero-token weekly schedule that verifies a secrets-free cloud state snapshot first, then safely archives stale completed workspaces while preserving pinned, labeled, worktree, attention, and live sessions."}
        </Text>

        <Text style={styles.detail} testID="workspace-hygiene-live-summary">
          {isZh
            ? `规则来源：${sourceLabel} · 活跃工作区：${snap?.activeCount ?? 0} / ${snap?.activeThreshold ?? 600} · 已归档：${snap?.archivedCount ?? 0} · 监听目录：${snap?.watchedCwds ?? 0} 个 · 最大单目录：${snap?.topCwdLabel ?? "暂无"}（${snap?.topCwdActive ?? 0} / ${snap?.maxCwdThreshold ?? 250}） · 超 ${snap?.olderThanDays ?? 7} 天安全候选：${snap?.safeCandidateCount ?? 0} 个`
            : `Source: ${sourceLabel} · Active: ${snap?.activeCount ?? 0} / ${snap?.activeThreshold ?? 600} · Archived: ${snap?.archivedCount ?? 0} · Watched dirs: ${snap?.watchedCwds ?? 0} · Top dir: ${snap?.topCwdLabel ?? "none"} (${snap?.topCwdActive ?? 0} / ${snap?.maxCwdThreshold ?? 250}) · Safe >${snap?.olderThanDays ?? 7}d candidates: ${snap?.safeCandidateCount ?? 0}`}
        </Text>

        {snap ? (
          <Text style={styles.detail} testID="workspace-hygiene-protected-summary">
            {isZh
              ? `受保护保留：置顶 ${snap.protectedPinned} · 标签 ${snap.protectedLabeled} · 工作树 ${snap.protectedWorktree} · 待办 ${snap.protectedAttention} · 活跃会话 ${snap.protectedLive} · 近期 ${snap.protectedRecent}`
              : `Protected kept: pinned ${snap.protectedPinned} · labeled ${snap.protectedLabeled} · worktree ${snap.protectedWorktree} · attention ${snap.protectedAttention} · live ${snap.protectedLive} · recent ${snap.protectedRecent}`}
          </Text>
        ) : null}

        {snap ? (
          <Text style={styles.detail} testID="workspace-hygiene-schedule-summary">
            {isZh
              ? `定时守护：${snap.scheduleExprZh}（${snap.scheduleLoaded ? "已加载" : "未加载"}${snap.scheduleSynced ? " · 配置同步" : " · 待同步"}） · 桌面端版本一致性：${snap.desktopSkewOk ? "一致" : "检测到滞后"}`
              : `Weekly schedule: ${snap.scheduleExprEn} (${snap.scheduleLoaded ? "loaded" : "not loaded"}${snap.scheduleSynced ? " · synced" : " · out of sync"}) · Desktop version parity: ${snap.desktopSkewOk ? "aligned" : "skew detected"}`}
          </Text>
        ) : null}

        {snap ? (
          <Text style={styles.detail} testID="workspace-hygiene-renderer-summary">
            {isZh
              ? `桌面渲染健康：${snap.rendererRunning ? `${Math.round(snap.rendererRssMb)} MB · 处理器 ${snap.rendererCpuPct.toFixed(1)}%` : "未运行"} · 连续高载：${snap.rendererStrikes}/${snap.rendererRequiredStrikes} · 安全重开就绪：${snap.rendererSafeToRelaunch ? "是" : "否"} · 累计自愈重开：${snap.rendererRelaunchCount} 次 · 近 10 分钟文件句柄告警：${snap.recentEmfileCount} 次 · 桌面通信会话：${snap.machSessionOk ? "正常" : "失联待重拉守护进程"}`
              : `Desktop renderer: ${snap.rendererRunning ? `${Math.round(snap.rendererRssMb)} MB · CPU ${snap.rendererCpuPct.toFixed(1)}%` : "not running"} · Strikes: ${snap.rendererStrikes}/${snap.rendererRequiredStrikes} · Safe relaunch ready: ${snap.rendererSafeToRelaunch ? "yes" : "no"} · Auto-relaunches: ${snap.rendererRelaunchCount} · File-watch errors (10m): ${snap.recentEmfileCount} · Desktop session bridge: ${snap.machSessionOk ? "aligned" : "stale, supervisor respawn needed"}`}
          </Text>
        ) : null}

        {snap && snap.lastReceiptAt ? (
          <Text style={styles.detail} testID="workspace-hygiene-receipt-summary">
            {isZh
              ? `最近回执：${snap.lastReceiptAt} · 状态：${snap.lastReceiptOk ? "成功" : "异常"} · 已归档：${snap.lastReceiptArchived} 个 · 云备校验：${snap.lastReceiptBackupVerified ? "已验证" : "未触发"}`
              : `Last receipt: ${snap.lastReceiptAt} · Status: ${snap.lastReceiptOk ? "ok" : "failed"} · Archived: ${snap.lastReceiptArchived} · Cloud backup: ${snap.lastReceiptBackupVerified ? "verified" : "not run"}`}
          </Text>
        ) : null}

        <SettingsSwitch
          label={
            isZh
              ? "启用每周自动云备与安全归档"
              : "Enable weekly automatic cloud backup and safe archive"
          }
          hint={
            isZh
              ? "关闭后定时任务将自动跳过执行，不改动现有工作区。"
              : "Pauses scheduled weekly runs without unloading the system schedule."
          }
          value={snap?.enabled ?? true}
          onValueChange={(next) =>
            invoke(
              { action: "config", enabled: next },
              isZh
                ? next
                  ? "已启用每周自动云备与安全归档"
                  : "已暂停每周自动云备与安全归档"
                : next
                  ? "Enabled weekly auto backup and archive"
                  : "Paused weekly auto backup and archive",
            )
          }
        />

        <SettingsSwitch
          label={
            isZh
              ? "归档前强制完成云端去敏备份校验"
              : "Require verified cloud backup before archiving"
          }
          hint={
            isZh
              ? "开启后若云端上传或校验失败，将自动中止归档以确保零丢失。"
              : "Aborts archival automatically if secrets-free cloud snapshot verification fails."
          }
          value={snap?.backupGdrive ?? true}
          onValueChange={(next) =>
            invoke({ action: "config", backupGdrive: next })
          }
        />

        <SettingsSelect
          label={isZh ? "非活跃归档天数阈值" : "Inactivity archive cutoff"}
          hint={
            isZh
              ? "仅归档超过该天数且不在保护白名单中的工作区。"
              : "Only archives non-protected workspaces inactive longer than this window."
          }
          value={daysVal}
          options={isZh ? DAYS_OPTIONS_ZH : DAYS_OPTIONS_EN}
          onValueChange={(val) =>
            invoke({ action: "config", olderThanDays: Number(val) })
          }
        />

        <SettingsSelect
          label={isZh ? "每周自动执行时段" : "Weekly scheduled slot"}
          hint={
            isZh
              ? "修改后将自动同步系统定时守护配置，默认避开白天工作时段。"
              : "Syncs the system schedule automatically inside the overnight window."
          }
          value={slotVal}
          options={effectiveSlotOptions}
          onValueChange={(val) => {
            const [w, h, m] = val.split(":").map(Number);
            if (Number.isFinite(w) && Number.isFinite(h) && Number.isFinite(m)) {
              invoke({
                action: "config",
                scheduleWeekday: w,
                scheduleHour: h,
                scheduleMinute: m,
              });
            }
          }}
        />

        <SettingsSelect
          label={isZh ? "桌面渲染卡死自愈模式" : "Desktop renderer freeze self-heal"}
          hint={
            isZh
              ? "检测到桌面界面内存泄漏或长时间无响应时，仅安全重开桌面窗口，后台守护进程与运行中的智能体保持不断线。"
              : "Safely relaunches only the desktop window on memory bloat or sustained freeze while keeping the standalone daemon and running agents alive."
          }
          value={guardModeVal}
          options={isZh ? RENDERER_GUARD_OPTIONS_ZH : RENDERER_GUARD_OPTIONS_EN}
          onValueChange={(val) => {
            if (val === "auto" || val === "alert" || val === "off") {
              invoke({ action: "config", rendererGuardMode: val });
            }
          }}
        />

        <SettingsSelect
          label={isZh ? "桌面渲染内存硬上限" : "Desktop renderer memory cap"}
          hint={
            isZh
              ? "超过硬上限立即触发一次安全重开，并自带 30 分钟冷却防抖动。"
              : "Triggers an immediate safe window relaunch above this ceiling with a 30-minute cooldown."
          }
          value={capVal}
          options={effectiveCapOptions}
          onValueChange={(val) =>
            invoke({ action: "config", rendererHardRssMb: Number(val) })
          }
        />

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => invoke({ action: "dry_run" })}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="workspace-hygiene-dry-run-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "演练预览" : "Dry-Run Preview"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => invoke({ action: "backup" })}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="workspace-hygiene-backup-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "立即云备" : "Backup Now"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() =>
              invoke({
                action: "apply",
                backupGdrive: snap?.backupGdrive ?? true,
              })
            }
            style={[styles.btn, { minHeight: 44, justifyContent: "center" }]}
            testID="workspace-hygiene-apply-btn"
          >
            <Text style={styles.btnText}>
              {isZh ? "立即安全归档" : "Prune Safe Now"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => invoke({ action: "schedule_install" })}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="workspace-hygiene-schedule-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "同步定时任务" : "Sync Schedule"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => invoke({ action: "relaunch_desktop" })}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="workspace-hygiene-relaunch-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "安全重开桌面端" : "Safe Relaunch Window"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => invoke({ action: "reset" })}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="workspace-hygiene-reset-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "恢复默认" : "Reset"}
            </Text>
          </Pressable>
        </View>
      </View>
    </SettingsSection>
  );
}
