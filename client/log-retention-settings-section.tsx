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
import { manageLogRetentionRpc } from "../shared/log-retention-contracts";

type LogRetentionSnapshot = RpcOutput<typeof manageLogRetentionRpc>;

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

const RETENTION_HOUR_OPTIONS_ZH = [
  { value: "24", label: "24 小时" },
  { value: "48", label: "48 小时" },
  { value: "72", label: "72 小时" },
  { value: "168", label: "7 天" },
];

const RETENTION_HOUR_OPTIONS_EN = [
  { value: "24", label: "24 hours" },
  { value: "48", label: "48 hours" },
  { value: "72", label: "72 hours" },
  { value: "168", label: "7 days" },
];

const CAP_MB_OPTIONS_ZH = [
  { value: "256", label: "256 MB" },
  { value: "512", label: "512 MB" },
  { value: "1024", label: "1024 MB" },
];

const CAP_MB_OPTIONS_EN = [
  { value: "256", label: "256 MB" },
  { value: "512", label: "512 MB" },
  { value: "1024", label: "1024 MB" },
];

export function LogRetentionSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callLogs = useRpc(manageLogRetentionRpc);
  const [snap, setSnap] = useState<LogRetentionSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void callLogs({ action: "status" })
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {
        // Ignore silent background initial fetch error
      });
    return () => {
      alive = false;
    };
  }, [callLogs]);

  const formatToastMessage = (res: LogRetentionSnapshot): string => {
    if (!res.ok) {
      return isZh
        ? res.issues[0] ?? "日志保留状态存在待修复项"
        : res.issues[0] ?? "Log retention check reported issues";
    }
    if (res.action === "dry_run") {
      return isZh
        ? `演练完成：待归档 ${res.copiedCount} 个，待恢复主目录 ${res.restoredLiveCount} 个，待清理超期 ${res.prunedAgeCount} 个`
        : `Dry-run complete: ${res.copiedCount} to archive, ${res.restoredLiveCount} to restore, ${res.prunedAgeCount} expired`;
    }
    if (res.action === "sync") {
      return isZh
        ? `归档对账完成：新增归档 ${res.copiedCount} 个，恢复主目录 ${res.restoredLiveCount} 个，清理超期 ${res.prunedAgeCount} 个`
        : `Archive sync complete: ${res.copiedCount} archived, ${res.restoredLiveCount} restored, ${res.prunedAgeCount} pruned`;
    }
    if (res.action === "config") {
      return isZh
        ? `已更新日志保留策略：窗口 ${res.retentionHours} 小时，容量上限 ${res.maxBackupMb} MB`
        : `Updated log retention: ${res.retentionHours} hours window, ${res.maxBackupMb} MB cap`;
    }
    if (res.action === "reset") {
      return isZh
        ? "已恢复默认日志保留策略：窗口 48 小时，容量上限 512 MB"
        : "Restored default log retention: 48 hours window, 512 MB cap";
    }
    return isZh
      ? `状态健康：归档 ${res.backupCount} 个分片（${res.backupTotalMb} MB），当前覆盖 ${res.spanHours} 小时`
      : `Status healthy: ${res.backupCount} archived (${res.backupTotalMb} MB), covering ${res.spanHours} hours`;
  };

  const invoke = (
    payload: Parameters<typeof callLogs>[0],
    customToast?: string,
  ) => {
    if (busy) return;
    setBusy(true);
    void callLogs(payload)
      .then((res) => {
        setSnap(res);
        toast.show(customToast ?? formatToastMessage(res));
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

  const retentionValue = String(Math.round(snap?.retentionHours ?? 48));
  const capValue = String(Math.round(snap?.maxBackupMb ?? 512));

  return (
    <SettingsSection
      title={
        isZh
          ? "守护进程日志保留与无损归档对账"
          : "Daemon Log Retention & Archive Reconciler"
      }
    >
      <View style={styles.diagBox} testID="log-retention-settings-card">
        <Text style={styles.label}>
          {isZh
            ? "同步治理原生轮转分片上限与五分钟无损复制归档，完整保留主目录活跃日志清单，并按精确秒级窗口与容量上限自动清理。"
            : "Governs native daemon log rotation limits alongside non-destructive five-minute archive copies, keeping active directory manifests intact while pruning strictly by age and storage cap."}
        </Text>

        <Text style={styles.detail} testID="log-retention-live-summary">
          {isZh
            ? `规则来源：${sourceLabel} · 原生轮转：${snap?.nativeMaxSize ?? "10m"} × ${snap?.nativeMaxFiles ?? 16} · 活跃分片：${snap?.liveRotatedCount ?? 0} 个（共 ${snap?.liveTotalMb ?? 0} MB） · 归档分片：${snap?.backupCount ?? 0} 个（${snap?.backupTotalMb ?? 0} / ${snap?.maxBackupMb ?? 512} MB） · 去重时间跨度：${snap?.spanHours ?? 0} 小时`
            : `Source: ${sourceLabel} · Native ring: ${snap?.nativeMaxSize ?? "10m"} x ${snap?.nativeMaxFiles ?? 16} · Live rotated: ${snap?.liveRotatedCount ?? 0} (${snap?.liveTotalMb ?? 0} MB) · Archive: ${snap?.backupCount ?? 0} (${snap?.backupTotalMb ?? 0} / ${snap?.maxBackupMb ?? 512} MB) · Coverage span: ${snap?.spanHours ?? 0} hours`}
        </Text>

        {snap ? (
          <Text style={styles.detail} testID="log-retention-hygiene-summary">
            {isZh
              ? `最早可读时间：${snap.oldestAt ?? "暂无"} · 守护进程轮转状态：${snap.supervisorApplied ? "当前进程已生效" : "下次空闲重启生效，当前由五分钟无损归档兜底"} · 旧版破坏性脚本残留：${snap.legacyClean ? "无残留" : "存在异常"}`
              : `Oldest timestamp: ${snap.oldestAt ?? "none"} · Supervisor rotation: ${snap.supervisorApplied ? "active in current process" : "applies on next idle restart, bridged by non-destructive archive"} · Legacy destructive script: ${snap.legacyClean ? "clean" : "present"}`}
          </Text>
        ) : null}

        {snap && snap.actions.length > 0 ? (
          <Text style={styles.detail} testID="log-retention-last-receipt">
            {isZh
              ? `${snap.dryRun ? "最近演练回执" : "最近执行回执"}：归档新增 ${snap.copiedCount} 个 · 恢复主目录缺失 ${snap.restoredLiveCount} 个 · 超期清理 ${snap.prunedAgeCount} 个 · 超容清理 ${snap.prunedCapCount} 个`
              : `${snap.dryRun ? "Dry-run receipt" : "Sync receipt"}: archived ${snap.copiedCount} · restored ${snap.restoredLiveCount} · pruned expired ${snap.prunedAgeCount} · pruned over-cap ${snap.prunedCapCount}`}
          </Text>
        ) : null}

        <SettingsSwitch
          label={
            isZh
              ? "启用守护进程日志无损归档"
              : "Enable non-destructive daemon log archive"
          }
          hint={
            isZh
              ? "开启后由五分钟自愈巡检以复制方式归档轮转分片，绝不移走主目录活跃日志文件。"
              : "Copies rotated segments into the archive every five minutes without removing active directory log files."
          }
          value={snap?.enabled ?? true}
          onValueChange={(next) =>
            invoke(
              { action: "config", enabled: next },
              isZh
                ? next
                  ? "已启用守护进程日志无损归档"
                  : "已暂停守护进程日志无损归档"
                : next
                  ? "Enabled daemon log archive"
                  : "Paused daemon log archive",
            )
          }
        />

        <SettingsSelect
          label={isZh ? "归档保留时间窗口" : "Archive retention window"}
          hint={
            isZh
              ? "按精确时间戳清理超过保留时长的历史归档分片。"
              : "Prunes archived log segments older than the selected window using exact timestamps."
          }
          value={retentionValue}
          options={isZh ? RETENTION_HOUR_OPTIONS_ZH : RETENTION_HOUR_OPTIONS_EN}
          onValueChange={(val) =>
            invoke({ action: "config", retentionHours: Number(val) })
          }
        />

        <SettingsSelect
          label={isZh ? "归档目录容量上限" : "Archive storage cap"}
          hint={
            isZh
              ? "归档总体积超出上限时，优先淘汰最旧分片以保护磁盘余量。"
              : "Evicts the oldest archived segments first whenever total archive size exceeds this limit."
          }
          value={capValue}
          options={isZh ? CAP_MB_OPTIONS_ZH : CAP_MB_OPTIONS_EN}
          onValueChange={(val) =>
            invoke({ action: "config", maxBackupMb: Number(val) })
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
            testID="log-retention-dry-run-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "演练对账" : "Dry-Run Check"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => invoke({ action: "sync" })}
            style={[styles.btn, { minHeight: 44, justifyContent: "center" }]}
            testID="log-retention-sync-btn"
          >
            <Text style={styles.btnText}>
              {isZh ? "立即归档对账" : "Sync Archive Now"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => invoke({ action: "status" })}
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="log-retention-refresh-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "刷新状态" : "Refresh Status"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() =>
              invoke(
                { action: "reset" },
                isZh
                  ? "已恢复默认日志保留配置"
                  : "Restored default log retention settings",
              )
            }
            style={[
              styles.secondaryBtn,
              { minHeight: 44, justifyContent: "center" },
            ]}
            testID="log-retention-reset-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "恢复默认" : "Restore Defaults"}
            </Text>
          </Pressable>
        </View>
      </View>
    </SettingsSection>
  );
}
