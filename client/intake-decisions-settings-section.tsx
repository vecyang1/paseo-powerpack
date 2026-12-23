import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import type {
  MetaEvolutionSummary,
} from "../shared/intake-decisions-contracts";
import { manageIntakeDecisionsRpc } from "../shared/intake-decisions-contracts";
import {
  openIntakeDecisionsDrawer,
  readIntakeDecisionsPrefs,
  writeIntakeDecisionsPrefs,
} from "./intake-decisions-web";
import { getWebWindow } from "./web";

type DecisionsSnapshot = RpcOutput<typeof manageIntakeDecisionsRpc>;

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

export function IntakeDecisionsSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callDecisions = useRpc(manageIntakeDecisionsRpc);
  const [snap, setSnap] = useState<DecisionsSnapshot | null>(null);
  const [metaPreview, setMetaPreview] = useState<MetaEvolutionSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [shortcutEnabled, setShortcutEnabled] = useState<boolean>(() =>
    readIntakeDecisionsPrefs(getWebWindow()).enableShortcut,
  );

  useEffect(() => {
    let alive = true;
    void callDecisions({ action: "list" })
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {
        // Ignore background initial fetch errors
      });
    return () => {
      alive = false;
    };
  }, [callDecisions]);

  const refreshQueue = () => {
    if (busy) return;
    setBusy(true);
    void callDecisions({ action: "list", refresh: true })
      .then((res) => {
        setSnap(res);
        toast.show(res.message);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const previewTopItem = () => {
    if (busy) return;
    const first = snap?.items[0];
    if (!first) {
      toast.show(isZh ? "当前队列没有待拍板项" : "No pending decision items");
      return;
    }
    const recChoice = (first.options.find((o) => o.recommended) ?? first.options[0])?.index;
    setBusy(true);
    void callDecisions({
      action: "preview_answer",
      taskId: first.shortId,
      choice: recChoice,
      text: recChoice === undefined ? "Approve and continue" : undefined,
    })
      .then((res) => {
        setSnap(res);
        toast.show(res.message);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const resetConfigDefaults = () => {
    if (busy) return;
    setBusy(true);
    void callDecisions({ action: "tune_config", configAction: "reset" })
      .then((res) => {
        setSnap(res);
        const nextPrefs = { enableShortcut: true };
        writeIntakeDecisionsPrefs(nextPrefs, getWebWindow());
        setShortcutEnabled(true);
        toast.show(isZh ? "已恢复默认路由与拍板参数" : "Restored default decision queue parameters");
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const toggleExternalScan = () => {
    if (busy) return;
    const next = !(snap?.externalScanEnabled ?? true);
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "external_scan_enabled",
      configValue: next ? "true" : "false",
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? next
              ? "已开启邮件与 GitHub 自动扫描修复"
              : "已暂停邮件与 GitHub 自动扫描修复"
            : next
              ? "Enabled automatic email and GitHub scanning"
              : "Paused automatic email and GitHub scanning",
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const runExternalScan = (dryRun: boolean, sources: string) => {
    if (busy) return;
    setBusy(true);
    void callDecisions({
      action: "scan_external",
      dryRun,
      sources,
      force: true,
    })
      .then((res) => {
        setSnap(res);
        toast.show(res.message);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const runSignalAudit = (applySafe: boolean) => {
    if (busy) return;
    setBusy(true);
    void callDecisions({
      action: "audit_signals",
      days: 14,
      applySafe,
    })
      .then((res) => {
        setSnap(res);
        toast.show(res.message);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const cycleOssPolicy = () => {
    if (busy) return;
    const cur = snap?.githubOssTriggerPolicy ?? "strict_actionable";
    const order = ["strict_actionable", "balanced", "all"];
    const next = order[(order.indexOf(cur) + 1) % order.length] ?? "strict_actionable";
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "github_oss_trigger_policy",
      configValue: JSON.stringify(next),
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh ? `开源触发策略已切换为 ${next}` : `OSS trigger policy switched to ${next}`,
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const cycleGithubInterval = () => {
    if (busy) return;
    const cur = snap?.githubScanIntervalMinutes ?? 15;
    const order = [15, 30, 60];
    const next = order[(order.indexOf(cur) + 1) % order.length] ?? 30;
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "github_scan_interval_minutes",
      configValue: String(next),
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh ? `GitHub 扫描周期已调整为 ${next} 分钟` : `GitHub scan interval set to ${next}m`,
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const cycleBotSeverity = () => {
    if (busy) return;
    const cur = snap?.githubPrBotMinSeverity ?? "p2";
    const order = ["p2", "p1", "all", "off"];
    const next = order[(order.indexOf(cur) + 1) % order.length] ?? "p2";
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "github_pr_bot_min_severity",
      configValue: JSON.stringify(next),
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh ? `AI 评审机器人门槛已调整为 ${next}` : `PR review bot threshold set to ${next}`,
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const cycleSlackPolicy = () => {
    if (busy) return;
    const cur = snap?.slackIntakePolicy ?? "explicit_opt_in";
    const order = ["explicit_opt_in", "off", "strict_auto"];
    const next = order[(order.indexOf(cur) + 1) % order.length] ?? "explicit_opt_in";
    const labelsZh: Record<string, string> = {
      explicit_opt_in: "仅显式 @agent",
      off: "关闭接管",
      strict_auto: "自动接管",
    };
    const labelsEn: Record<string, string> = {
      explicit_opt_in: "opt-in @agent",
      off: "off",
      strict_auto: "strict auto",
    };
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "slack_intake_policy",
      configValue: JSON.stringify(next),
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? `Slack/人工任务接管策略已切换为 ${labelsZh[next] ?? next}`
            : `Slack/manual intake policy set to ${labelsEn[next] ?? next}`,
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const cycleSlackReplyVerbosity = () => {
    if (busy) return;
    const cur = snap?.slackReplyVerbosity ?? "compact";
    const order = ["compact", "silent", "full"];
    const next = order[(order.indexOf(cur) + 1) % order.length] ?? "compact";
    const labelsZh: Record<string, string> = {
      compact: "精简",
      silent: "静默",
      full: "完整报告",
    };
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "slack_reply_verbosity",
      configValue: JSON.stringify(next),
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? `Slack 回帖模式已切换为 ${labelsZh[next] ?? next}`
            : `Slack reply verbosity set to ${next}`,
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const runMetaEvolve = (dryRun: boolean) => {
    if (busy) return;
    const windowDays = snap?.metaEvolutionWindowDays ?? snap?.metaEvolution?.windowDays ?? 30;
    setBusy(true);
    void callDecisions({
      action: "meta_evolve",
      dryRun,
      windowDays,
    })
      .then((res) => {
        setSnap(res);
        if (res.metaEvolution) {
          setMetaPreview(res.metaEvolution);
          toast.show(
            isZh
              ? `元演化预演完成：${res.metaEvolution.ownerBatchesCount} 组归属批次，反压余量 ${res.metaEvolution.availableSlots}/${res.metaEvolution.maxOpenMetaTasks} 槽`
              : `Meta-evolution dry-run: ${res.metaEvolution.ownerBatchesCount} owner batches, ${res.metaEvolution.availableSlots}/${res.metaEvolution.maxOpenMetaTasks} slots free`,
            res.ok ? undefined : { variant: "error" },
          );
        } else {
          toast.show(res.message, res.ok ? undefined : { variant: "error" });
        }
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const toggleMetaEvolution = () => {
    if (busy) return;
    const next = !(snap?.metaEvolutionEnabled ?? snap?.metaEvolution?.enabled ?? true);
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "meta_evolution_enabled",
      configValue: next ? "true" : "false",
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? next
              ? "已开启元演化自驱扫描"
              : "已暂停元演化自驱扫描"
            : next
              ? "Enabled meta-evolution loop"
              : "Paused meta-evolution loop",
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const cycleMetaSlots = () => {
    if (busy) return;
    const cur = snap?.maxOpenMetaTasks ?? snap?.metaEvolution?.maxOpenMetaTasks ?? 4;
    const order = [2, 4, 6];
    const next = order[(order.indexOf(cur) + 1) % order.length] ?? 4;
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "max_open_meta_tasks",
      configValue: String(next),
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? `元演化反压槽位上限已调整为 ${next}`
            : `Meta-evolution backpressure ceiling set to ${next}`,
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const cycleMetaWindow = () => {
    if (busy) return;
    const cur = snap?.metaEvolutionWindowDays ?? snap?.metaEvolution?.windowDays ?? 30;
    const order = [14, 30, 60];
    const next = order[(order.indexOf(cur) + 1) % order.length] ?? 30;
    setBusy(true);
    void callDecisions({
      action: "tune_config",
      configAction: "set",
      configKey: "meta_evolution_window_days",
      configValue: String(next),
    })
      .then((res) => {
        setSnap(res);
        toast.show(
          isZh
            ? `元演化扫描窗口已调整为 ${next} 天`
            : `Meta-evolution scan window set to ${next}d`,
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const toggleShortcut = () => {
    const next = !shortcutEnabled;
    writeIntakeDecisionsPrefs({ enableShortcut: next }, getWebWindow());
    setShortcutEnabled(next);
    toast.show(
      isZh
        ? next
          ? "已启用快捷键 Ctrl+Cmd+D"
          : "已停用快捷键 Ctrl+Cmd+D"
        : next
          ? "Enabled Ctrl+Cmd+D shortcut"
          : "Disabled Ctrl+Cmd+D shortcut",
    );
  };

  const externalEnabled = snap?.externalScanEnabled ?? true;
  const sourcesSummary = (snap?.includeSources ?? []).join(" / ") || "-";
  const slackIntakePolicy = snap?.slackIntakePolicy ?? "explicit_opt_in";
  const slackReplyVerbosity = snap?.slackReplyVerbosity ?? "compact";
  const includeHumanCreated = snap?.includeHumanCreated ?? false;
  const slackPolicyLabelZh: Record<string, string> = {
    explicit_opt_in: "仅显式 @agent",
    off: "关闭接管",
    strict_auto: "自动接管",
  };
  const slackPolicyLabelEn: Record<string, string> = {
    explicit_opt_in: "opt-in @agent",
    off: "off",
    strict_auto: "strict auto",
  };
  const slackVerbosityLabelZh: Record<string, string> = {
    compact: "精简",
    silent: "静默",
    full: "完整报告",
  };
  const ossPolicy = snap?.githubOssTriggerPolicy ?? "strict_actionable";
  const botMinSev = snap?.githubPrBotMinSeverity ?? "p2";
  const emailOssFb = snap?.githubEmailOssFallback ?? false;
  const sigAudit = snap?.signalAudit ?? null;
  const topActorsText = (sigAudit?.topNoiseActors ?? [])
    .slice(0, 3)
    .map((a) => `${a.actor}(${a.count})`)
    .join(", ");
  const metaEvo = snap?.metaEvolution ?? null;
  const metaEnabled = snap?.metaEvolutionEnabled ?? metaEvo?.enabled ?? true;
  const metaMaxSlots = snap?.maxOpenMetaTasks ?? metaEvo?.maxOpenMetaTasks ?? 4;
  const metaWindowDays = snap?.metaEvolutionWindowDays ?? metaEvo?.windowDays ?? 30;
  const metaHotDays = metaEvo?.hotDays ?? 7;
  const metaOpenCount = metaEvo?.openMetaTasksCount ?? 0;
  const metaAvailSlots = Math.max(0, metaMaxSlots - metaOpenCount);
  const metaBatchesCount = metaEvo?.ownerBatchesCount ?? 0;
  const metaHumanCount = metaEvo?.humanDecisionCount ?? 0;
  const metaLastScan = metaEvo?.generatedAt ?? null;
  const metaPreviewBatchesZh = (metaPreview?.ownerBatches ?? [])
    .slice(0, 4)
    .map((b) => `${b.ownerKey}(${b.count})`)
    .join("、");
  const metaPreviewBatchesEn = (metaPreview?.ownerBatches ?? [])
    .slice(0, 4)
    .map((b) => `${b.ownerKey}(${b.count})`)
    .join(", ");

  return (
    <SettingsSection
      title={isZh ? "任务拍板与邮件 GitHub 自动修复队列" : "Task Decisions & Auto Email/GitHub Intake"}
    >
      <View style={styles.diagBox} testID="intake-decisions-settings-card">
        <Text style={styles.label}>
          {isZh
            ? "自动扫描邮件、GitHub 评论、PR 评审与构建失败并派发修复；遇到扣款、税务、删除或对外发信节点则汇总至拍板队列，一键确认后原会话续跑。"
            : "Automatically scans emails, GitHub comments, PR reviews, and CI failures for autonomous fixes, while gating spend, tax, deletion, or human outreach in the 1-click decision queue."}
        </Text>

        <Text style={styles.detail}>
          {isZh
            ? `待拍板：${snap?.actionableBlockedCount ?? 0} 项 · 已完成：${snap?.doneCount ?? 0} 项 · 带关注完成：${snap?.concernsCount ?? 0} 项 · 已折叠重复项：${snap?.supersededDuplicateCount ?? 0} 项`
            : `Pending decisions: ${snap?.actionableBlockedCount ?? 0} · Completed: ${snap?.doneCount ?? 0} · Concerns: ${snap?.concernsCount ?? 0} · Folded duplicates: ${snap?.supersededDuplicateCount ?? 0}`}
        </Text>

        <Text style={styles.detail} testID="intake-external-scan-status">
          {isZh
            ? `邮件与 GitHub 自动扫描：${externalEnabled ? "已开启" : "已暂停"} · 周期：GitHub 每 ${snap?.githubScanIntervalMinutes ?? 15} 分钟 / 邮件每 ${snap?.emailScanIntervalMinutes ?? 120} 分钟 · 开源策略：${ossPolicy} · AI 评审门槛：${botMinSev} · 邮件双发兜底：${emailOssFb ? "开启" : "关闭"} · 最近扫描：${snap?.lastExternalScanAt ?? "尚未运行"}`
            : `Auto email & GitHub scan: ${externalEnabled ? "enabled" : "paused"} · Cadence: GitHub every ${snap?.githubScanIntervalMinutes ?? 15}m / Email every ${snap?.emailScanIntervalMinutes ?? 120}m · OSS policy: ${ossPolicy} · Bot min: ${botMinSev} · Email fallback: ${emailOssFb ? "on" : "off"} · Last scan: ${snap?.lastExternalScanAt ?? "never"}`}
        </Text>

        {sigAudit ? (
          <Text style={styles.detail} testID="intake-signal-audit-summary">
            {isZh
              ? `近 ${sigAudit.windowDays} 天开源触发信噪比：有效 ${sigAudit.ossProductive} / 无效 ${sigAudit.ossNoopWaste}（无效触发率 ${Math.round(sigAudit.ossWasteRate * 100)}%，误吞高优 ${sigAudit.ossSuppressedHigh}，CI 计费锁 ${sigAudit.ciBillingLocked}）${topActorsText ? ` · 噪音源：${topActorsText}` : ""} · 优化建议 ${sigAudit.recommendationsCount} 项`
              : `Last ${sigAudit.windowDays}d OSS signal quality: ${sigAudit.ossProductive} productive / ${sigAudit.ossNoopWaste} no-op waste (${Math.round(sigAudit.ossWasteRate * 100)}% waste, ${sigAudit.ossSuppressedHigh} suppressed high-signal, ${sigAudit.ciBillingLocked} CI billing locks)${topActorsText ? ` · top noise: ${topActorsText}` : ""} · ${sigAudit.recommendationsCount} recommendations`}
          </Text>
        ) : null}

        {snap ? (
          <Text style={styles.detail} testID="intake-meta-evolution-summary">
            {isZh
              ? `元演化自驱：${metaEnabled ? "已开启" : "已暂停"} · 窗口 ${metaWindowDays} 天 / 热区 ${metaHotDays} 天 · 反压在途 ${metaOpenCount}/${metaMaxSlots}（余量 ${metaAvailSlots} 槽）· 归并批次 ${metaBatchesCount} 组 · 人工决策 ${metaHumanCount} 项 · 最近扫描：${metaLastScan ?? "尚未运行"}`
              : `Meta-evolution: ${metaEnabled ? "enabled" : "paused"} · Window ${metaWindowDays}d / ${metaHotDays}d hot · Backpressure ${metaOpenCount}/${metaMaxSlots} open (${metaAvailSlots} slots free) · Owner batches ${metaBatchesCount} · Human decisions ${metaHumanCount} · Last scan: ${metaLastScan ?? "never"}`}
          </Text>
        ) : null}

        {metaPreview ? (
          <Text style={styles.detail} testID="intake-meta-evolution-preview">
            {isZh
              ? `元演化预演结果（只读不改写）：候选 ${metaPreview.candidatesTotal} 项 · 就绪 ${metaPreview.readyBatchesCount}/${metaPreview.ownerBatchesCount} 组批次${metaPreviewBatchesZh ? `（${metaPreviewBatchesZh}）` : ""} · 反压余量 ${metaPreview.availableSlots}/${metaPreview.maxOpenMetaTasks} 槽 · 人工决策 ${metaPreview.humanDecisionCount} 项`
              : `Meta-evolution dry-run (read-only): ${metaPreview.candidatesTotal} candidates · ${metaPreview.readyBatchesCount}/${metaPreview.ownerBatchesCount} ready batches${metaPreviewBatchesEn ? ` (${metaPreviewBatchesEn})` : ""} · ${metaPreview.availableSlots}/${metaPreview.maxOpenMetaTasks} slots free · ${metaPreview.humanDecisionCount} human decisions`}
          </Text>
        ) : null}

        <Text style={styles.detail} testID="intake-slack-policy-status">
          {isZh
            ? `Slack/人工任务接管：${slackPolicyLabelZh[slackIntakePolicy] ?? slackIntakePolicy}（人工手建纳入：${includeHumanCreated ? "开" : "关"}） · Slack 回帖：${slackVerbosityLabelZh[slackReplyVerbosity] ?? slackReplyVerbosity}`
            : `Slack/manual intake: ${slackPolicyLabelEn[slackIntakePolicy] ?? slackIntakePolicy} (human created: ${includeHumanCreated ? "on" : "off"}) · Slack replies: ${slackReplyVerbosity}`}
        </Text>

        <Text style={styles.detail}>
          {isZh
            ? `纳入来源：${sourcesSummary} · 跳数熔断上限：${snap?.maxDecisionRounds ?? 8} 轮 · 并发上限：${snap?.maxConcurrent ?? 4} · 快捷键 Ctrl+Cmd+D：${shortcutEnabled ? "已开启" : "已关闭"}`
            : `Included sources: ${sourcesSummary} · Hop breaker ceiling: ${snap?.maxDecisionRounds ?? 8} rounds · Max concurrent: ${snap?.maxConcurrent ?? 4} · Shortcut Ctrl+Cmd+D: ${shortcutEnabled ? "enabled" : "disabled"}`}
        </Text>

        {snap?.externalScan ? (
          <Text style={styles.detail} testID="intake-external-scan-preview">
            {isZh
              ? `${snap.externalScan.dryRun ? "干跑扫描结果" : "实跑扫描结果"}：GitHub 通知 ${snap.externalScan.githubNotifications} 条（待建 ${snap.externalScan.githubCreated} / 自动结案 ${snap.externalScan.githubAutoResolved} / 跳过 ${snap.externalScan.githubSkipped}）· 邮件扫描 ${snap.externalScan.emailScanned} 封（高优 ${snap.externalScan.emailTier1} / 派单 ${snap.externalScan.emailSpawned}）`
              : `${snap.externalScan.dryRun ? "Dry-run scan" : "Live scan"}: GitHub ${snap.externalScan.githubNotifications} notifications (+${snap.externalScan.githubCreated} / auto-resolved ${snap.externalScan.githubAutoResolved} / skipped ${snap.externalScan.githubSkipped}) · Email ${snap.externalScan.emailScanned} scanned (tier1 ${snap.externalScan.emailTier1} / spawned ${snap.externalScan.emailSpawned})`}
          </Text>
        ) : null}

        {snap?.preview ? (
          <Text style={styles.detail} testID="intake-decisions-settings-preview">
            {isZh
              ? `干跑预演结果：${snap.preview.shortId} -> 模式 ${snap.preview.mode} · 目标会话 ${(snap.preview.agentId ?? "-").slice(0, 8)} (${snap.preview.agentStatus ?? "-"}) · 第 ${snap.preview.round ?? 1}/${snap.preview.maxDecisionRounds ?? 8} 轮`
              : `Dry-run preview: ${snap.preview.shortId} -> ${snap.preview.mode} · agent ${(snap.preview.agentId ?? "-").slice(0, 8)} (${snap.preview.agentStatus ?? "-"}) · round ${snap.preview.round ?? 1}/${snap.preview.maxDecisionRounds ?? 8}`}
          </Text>
        ) : null}

        <View style={styles.row}>
          <Pressable
            style={styles.btn}
            disabled={busy}
            onPress={() => {
              void openIntakeDecisionsDrawer((input) => callDecisions(input));
            }}
            testID="intake-decisions-open-btn"
          >
            <Text style={styles.btnText}>
              {isZh ? "打开拍板队列 (Ctrl+Cmd+D)" : "Open Decisions Queue (Ctrl+Cmd+D)"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={() => runExternalScan(true, "github")}
            testID="intake-external-dryrun-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "预演扫描 GitHub" : "Dry-Run GitHub Scan"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={() => runExternalScan(false, "github,email")}
            testID="intake-external-live-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "立即扫描邮件与 GitHub" : "Scan Email & GitHub Now"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={() => runSignalAudit(false)}
            testID="intake-signal-audit-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "审计触发信噪比" : "Audit Signal Quality"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={() => runMetaEvolve(true)}
            testID="intake-meta-evolve-dryrun-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "预演元演化扫描" : "Dry-Run Meta-Evolution"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={toggleMetaEvolution}
            testID="intake-meta-evolve-toggle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh
                ? metaEnabled
                  ? "元演化：开启"
                  : "元演化：暂停"
                : metaEnabled
                  ? "Meta-Evolution: On"
                  : "Meta-Evolution: Paused"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={cycleMetaSlots}
            testID="intake-meta-slots-cycle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? `反压槽位：${metaMaxSlots}` : `Meta Slots: ${metaMaxSlots}`}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={cycleMetaWindow}
            testID="intake-meta-window-cycle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? `扫描窗口：${metaWindowDays} 天` : `Scan Window: ${metaWindowDays}d`}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={cycleOssPolicy}
            testID="intake-oss-policy-toggle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? `开源策略：${ossPolicy}` : `OSS Policy: ${ossPolicy}`}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={cycleGithubInterval}
            testID="intake-gh-interval-cycle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh
                ? `GitHub 周期：${snap?.githubScanIntervalMinutes ?? 15}m`
                : `GitHub Interval: ${snap?.githubScanIntervalMinutes ?? 15}m`}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={cycleSlackPolicy}
            testID="intake-slack-policy-cycle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh
                ? `Slack 接管：${slackPolicyLabelZh[slackIntakePolicy] ?? slackIntakePolicy}`
                : `Slack Intake: ${slackPolicyLabelEn[slackIntakePolicy] ?? slackIntakePolicy}`}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={cycleSlackReplyVerbosity}
            testID="intake-slack-verbosity-cycle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh
                ? `Slack 回帖：${slackVerbosityLabelZh[slackReplyVerbosity] ?? slackReplyVerbosity}`
                : `Slack Replies: ${slackReplyVerbosity}`}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={cycleBotSeverity}
            testID="intake-bot-sev-cycle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? `评审 Bot：${botMinSev}` : `Review Bot: ${botMinSev}`}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={toggleExternalScan}
            testID="intake-external-toggle-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh
                ? externalEnabled
                  ? "暂停自动扫描"
                  : "开启自动扫描"
                : externalEnabled
                  ? "Pause Auto Scan"
                  : "Enable Auto Scan"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={previewTopItem}
            testID="intake-decisions-dryrun-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "预演首项续接" : "Dry-Run Top Item"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={refreshQueue}
            testID="intake-decisions-refresh-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "刷新对账" : "Refresh"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={toggleShortcut}
            testID="intake-decisions-shortcut-toggle"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh
                ? shortcutEnabled
                  ? "停用快捷键"
                  : "启用快捷键"
                : shortcutEnabled
                  ? "Disable Shortcut"
                  : "Enable Shortcut"}
            </Text>
          </Pressable>

          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={resetConfigDefaults}
            testID="intake-decisions-reset-btn"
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
