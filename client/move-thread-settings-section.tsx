import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import {
  DEFAULT_MOVE_THREAD_CONFIG,
  type MoveThreadMode,
  type MoveThreadShortcutPreset,
  type WorkspaceMoveHeaderButtonMode,
  manageMoveThreadRpc,
} from "../shared/move-thread-contracts";
import {
  type WorkspaceMoveHeaderButtonStatus,
  getWorkspaceMoveHeaderButtonStatus,
  setWorkspaceMoveHeaderButtonMode,
  subscribeWorkspaceMoveStatus,
} from "./workspace-move-bridge";
import {
  MOVE_THREAD_EVENT,
  captureKeyboardEventAsShortcut,
  formatMoveThreadShortcutBadge,
  getMoveThreadClientStatus,
  isMacPlatform,
  parseProjectPickerShortcutChord,
  syncMoveThreadPrefs,
} from "./move-thread-web";
import { requireMetroExport, type MetroWindow } from "./metro-registry";

type MoveThreadSnapshot = RpcOutput<typeof manageMoveThreadRpc>;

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

const SHORTCUT_PRESET_OPTIONS_EN = [
  { value: "alt_m", label: "Option+M / Alt+M (Recommended)" },
  { value: "cmd_ctrl_m", label: "Ctrl+Cmd+M (3-key chord)" },
  { value: "ctrl_shift_m", label: "Ctrl+Shift+M (Cross-platform)" },
  { value: "custom", label: "Custom shortcut…" },
];

const SHORTCUT_PRESET_OPTIONS_ZH = [
  { value: "alt_m", label: "Option+M / Alt+M · 推荐" },
  { value: "cmd_ctrl_m", label: "Ctrl+Cmd+M · 三键无特殊字符" },
  { value: "ctrl_shift_m", label: "Ctrl+Shift+M · 跨平台" },
  { value: "custom", label: "自定义快捷键…" },
];

const DEFAULT_MODE_OPTIONS_EN = [
  { value: "project_only", label: "Keep folder (sidebar project only)" },
  { value: "move_cwd", label: "Move folder (switch cwd & idle agents)" },
];

const DEFAULT_MODE_OPTIONS_ZH = [
  { value: "project_only", label: "仅改项目（保留原工作目录）" },
  { value: "move_cwd", label: "同时切目录（迁移工作目录与空闲会话）" },
];

const HEADER_BUTTON_MODE_OPTIONS_EN = [
  { value: "mobile_compact", label: "Mobile and narrow viewports" },
  { value: "all_platforms", label: "All platforms" },
  { value: "off", label: "Off" },
];

const HEADER_BUTTON_MODE_OPTIONS_ZH = [
  { value: "mobile_compact", label: "手机端与窄屏视图" },
  { value: "all_platforms", label: "全部平台" },
  { value: "off", label: "关闭" },
];

export interface MoveThreadSettingsSectionProps {
  isZh: boolean;
  styles: Styles;
  enabled: boolean;
  headerButtonMode: WorkspaceMoveHeaderButtonMode;
  shortcutPreset: MoveThreadShortcutPreset;
  customShortcut: string;
  defaultMode: MoveThreadMode;
  includeChildWorkspaces: boolean;
  onSaveSettings: (patch: {
    enableMoveThreadShortcut?: boolean;
    workspaceMoveHeaderButtonMode?: WorkspaceMoveHeaderButtonMode;
    moveThreadShortcutPreset?: MoveThreadShortcutPreset;
    moveThreadCustomShortcut?: string;
    moveThreadDefaultMode?: MoveThreadMode;
    moveThreadIncludeChildWorkspaces?: boolean;
  }) => void;
}

export function MoveThreadSettingsSection({
  isZh,
  styles,
  enabled,
  headerButtonMode,
  shortcutPreset,
  customShortcut,
  defaultMode,
  includeChildWorkspaces,
  onSaveSettings,
}: MoveThreadSettingsSectionProps) {
  const toast = useToast();
  const callMoveThread = useRpc(manageMoveThreadRpc);
  const placeholderColor =
    typeof (styles.detail as { color?: unknown })?.color === "string"
      ? (styles.detail as { color: string }).color
      : undefined;
  const [snap, setSnap] = useState<MoveThreadSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const [shortcutError, setShortcutError] = useState<string | null>(null);
  const [customInput, setCustomInput] = useState(customShortcut);
  const [probeWorkspaceId, setProbeWorkspaceId] = useState("");
  const [probeTargetProjectId, setProbeTargetProjectId] = useState("");
  const [probeMode, setProbeMode] = useState<MoveThreadMode>(defaultMode);
  const [clientDisplayBadge, setClientDisplayBadge] = useState(() =>
    formatMoveThreadShortcutBadge({ shortcutPreset, customShortcut }),
  );
  const [moveBtnStatus, setMoveBtnStatus] = useState<WorkspaceMoveHeaderButtonStatus>(() =>
    getWorkspaceMoveHeaderButtonStatus(),
  );

  useEffect(() => {
    setMoveBtnStatus(getWorkspaceMoveHeaderButtonStatus());
    return subscribeWorkspaceMoveStatus(setMoveBtnStatus);
  }, []);

  useEffect(() => {
    setCustomInput(customShortcut);
    setClientDisplayBadge(formatMoveThreadShortcutBadge({ shortcutPreset, customShortcut }));
  }, [shortcutPreset, customShortcut]);

  useEffect(() => {
    setProbeMode(defaultMode);
  }, [defaultMode]);

  useEffect(() => {
    let alive = true;
    void callMoveThread({ action: "status", source: "settings" })
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {
        // Ignore silent initial background fetch error
      });
    return () => {
      alive = false;
    };
  }, [callMoveThread]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMoveEvent = () => {
      const st = getMoveThreadClientStatus();
      setClientDisplayBadge(st.displayShortcut);
      if (st.lastTargetWorkspaceId && !probeWorkspaceId) {
        setProbeWorkspaceId(st.lastTargetWorkspaceId);
      }
    };
    window.addEventListener(MOVE_THREAD_EVENT, onMoveEvent);
    return () => window.removeEventListener(MOVE_THREAD_EVENT, onMoveEvent);
  }, [probeWorkspaceId]);

  useEffect(() => {
    if (!recordingShortcut || typeof window === "undefined") return;
    type PaseoDesktopBridge = {
      menu?: { setCapturingShortcut?: (capturing: boolean) => Promise<void> | void };
    };
    const setMenuCapturing = (capturing: boolean) => {
      try {
        const desktop = (window as unknown as { paseoDesktop?: PaseoDesktopBridge }).paseoDesktop;
        void desktop?.menu?.setCapturingShortcut?.(capturing);
      } catch {
        // Ignore on web hosts
      }
      try {
        const hit = requireMetroExport("useKeyboardShortcutsStore", window as unknown as MetroWindow);
        const store = hit?.exports?.useKeyboardShortcutsStore as
          | { getState?: () => { setCapturingShortcut?: (v: boolean) => void } }
          | undefined;
        store?.getState?.()?.setCapturingShortcut?.(capturing);
      } catch {
        // Ignore when host store is unavailable
      }
    };
    setMenuCapturing(true);
    try {
      document?.documentElement?.setAttribute("data-paseo-recording-shortcut", "true");
    } catch {
      // Ignore
    }
    const onCapture = (ev: KeyboardEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation?.();
      const captured = captureKeyboardEventAsShortcut(ev, isMacPlatform());
      if (!captured.ok) {
        if (captured.reason === "modifier-only" || captured.reason === "composing") return;
        if (captured.reason === "cancelled") {
          setRecordingShortcut(false);
          setShortcutError(null);
          return;
        }
        setShortcutError(
          isZh
            ? "请包含 Cmd、Ctrl、Alt 或功能键（例如 Alt+M 或 Cmd+Ctrl+M）"
            : "Include Cmd, Ctrl, Alt, or a function key (e.g. Alt+M or Cmd+Ctrl+M).",
        );
        return;
      }
      setRecordingShortcut(false);
      setShortcutError(null);
      setCustomInput(captured.spec);
      syncMoveThreadPrefs({ shortcutPreset: "custom", customShortcut: captured.spec });
      onSaveSettings({
        moveThreadShortcutPreset: "custom",
        moveThreadCustomShortcut: captured.spec,
      });
      void callMoveThread({
        action: "config",
        shortcutPreset: "custom",
        customShortcut: captured.spec,
        source: "settings",
      }).then((res) => setSnap(res));
    };
    window.addEventListener("keydown", onCapture, true);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      setMenuCapturing(false);
      try {
        document?.documentElement?.removeAttribute("data-paseo-recording-shortcut");
      } catch {
        // Ignore
      }
    };
  }, [recordingShortcut, isZh, onSaveSettings, callMoveThread]);

  const invoke = (
    payload: Parameters<typeof callMoveThread>[0],
    okToast?: string,
  ) => {
    if (busy) return;
    setBusy(true);
    void callMoveThread({ ...payload, source: "settings" })
      .then((res) => {
        setSnap(res);
        if (!res.ok) {
          toast.show(res.error || res.message, { variant: "error" });
        } else if (okToast) {
          toast.show(okToast, { variant: "success" });
        }
      })
      .catch((err) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const applyCustomShortcutText = () => {
    const trimmed = customInput.trim();
    if (!parseProjectPickerShortcutChord(trimmed)) {
      setShortcutError(
        isZh
          ? "无效快捷键：需包含 Cmd、Ctrl、Alt 或功能键"
          : "Invalid shortcut: include Cmd, Ctrl, Alt, or a function key.",
      );
      return;
    }
    setShortcutError(null);
    syncMoveThreadPrefs({ shortcutPreset: "custom", customShortcut: trimmed });
    onSaveSettings({
      moveThreadShortcutPreset: "custom",
      moveThreadCustomShortcut: trimmed,
    });
    invoke(
      { action: "config", shortcutPreset: "custom", customShortcut: trimmed },
      isZh ? `已保存自定义快捷键：${trimmed}` : `Saved custom shortcut: ${trimmed}`,
    );
  };

  const bridgeLabel = snap
    ? snap.bridgeActive
      ? isZh
        ? `已就绪 (v${snap.bridgeStatus?.version ?? "1.0.0"} · Paseo ${snap.bridgeStatus?.paseoVersion ?? "unknown"})`
        : `Active (v${snap.bridgeStatus?.version ?? "1.0.0"} · Paseo ${snap.bridgeStatus?.paseoVersion ?? "unknown"})`
      : isZh
        ? "等待守护进程重启（运行 antigravity-ops doctor --fix && antigravity-ops paseo-restart-when-idle）"
        : "Pending daemon restart (run antigravity-ops doctor --fix && antigravity-ops paseo-restart-when-idle)"
    : isZh
      ? "检测中…"
      : "Checking…";

  return (
    <SettingsSection
      title={isZh ? "移动会话到项目文件夹" : "Move Thread to Project Folder"}
    >
      <View style={styles.diagBox} testID="move-thread-settings-section">
        <SettingsSwitch
          label={
            isZh
              ? "启用移动会话快捷键与右键菜单"
              : "Enable move thread shortcut and context menu"
          }
          hint={
            isZh
              ? "在左侧边栏会话右键菜单注入「移动到项目…」，并启用全局快捷键打开原生项目选择器"
              : "Adds 'Move to project…' to sidebar row menus and enables the global project picker shortcut"
          }
          value={enabled}
          onValueChange={(next) => {
            syncMoveThreadPrefs({ enabled: next });
            onSaveSettings({ enableMoveThreadShortcut: next });
            invoke({ action: "config", enabled: next });
          }}
        />

        <SettingsSelect
          label={
            isZh
              ? "工作区操作菜单中的移动入口"
              : "Move button in Workspace actions"
          }
          hint={
            isZh
              ? "选择右上角工作区操作菜单何时显示「移动到项目」（手机端默认开启）"
              : "Choose when Move to project appears in the Workspace actions sheet (enabled on mobile by default)"
          }
          value={headerButtonMode}
          options={isZh ? HEADER_BUTTON_MODE_OPTIONS_ZH : HEADER_BUTTON_MODE_OPTIONS_EN}
          onValueChange={(val) => {
            const nextMode = val as WorkspaceMoveHeaderButtonMode;
            setWorkspaceMoveHeaderButtonMode(nextMode, "user_update");
            setMoveBtnStatus(getWorkspaceMoveHeaderButtonStatus());
            onSaveSettings({ workspaceMoveHeaderButtonMode: nextMode });
          }}
        />

        <SettingsSelect
          label={isZh ? "移动会话快捷键预设" : "Move thread shortcut preset"}
          hint={
            isZh
              ? "默认 Option+M 与原位重命名 Option+R、完成标记 Option+D 保持同族零冲突"
              : "Default Option+M pairs with Option+R (Rename) and Option+D (Done) with zero collisions"
          }
          value={shortcutPreset}
          options={isZh ? SHORTCUT_PRESET_OPTIONS_ZH : SHORTCUT_PRESET_OPTIONS_EN}
          onValueChange={(val) => {
            const nextPreset = val as MoveThreadShortcutPreset;
            setShortcutError(null);
            syncMoveThreadPrefs({ shortcutPreset: nextPreset });
            onSaveSettings({ moveThreadShortcutPreset: nextPreset });
            invoke({ action: "config", shortcutPreset: nextPreset });
          }}
        />

        <View style={styles.row}>
          <View style={{ flex: 1, minWidth: 180 }}>
            <TextInput
              testID="move-thread-custom-shortcut-input"
              placeholder="Alt+M"
              placeholderTextColor={placeholderColor}
              style={styles.input}
              value={customInput}
              onChangeText={setCustomInput}
            />
          </View>
          <Pressable
            accessibilityRole="button"
            testID="move-thread-record-shortcut-btn"
            onPress={() => setRecordingShortcut((prev) => !prev)}
            style={styles.secondaryBtn}
          >
            <Text style={styles.secondaryBtnText}>
              {recordingShortcut
                ? isZh
                  ? "按下组合键…"
                  : "Press keys…"
                : isZh
                  ? "录制快捷键"
                  : "Record"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            testID="move-thread-apply-shortcut-btn"
            onPress={applyCustomShortcutText}
            style={styles.btn}
          >
            <Text style={styles.btnText}>{isZh ? "应用" : "Apply"}</Text>
          </Pressable>
        </View>
        {shortcutError ? (
          <Text style={styles.detail} testID="move-thread-shortcut-error">
            {shortcutError}
          </Text>
        ) : null}

        <SettingsSelect
          label={isZh ? "默认移动模式" : "Default move mode"}
          hint={
            isZh
              ? "「仅改项目」支持运行中会话与 Git Worktree；「同时切目录」仅适用于空闲非 Worktree 会话"
              : "'Keep folder' works live on running sessions and worktrees; 'Move folder' requires idle non-worktree sessions"
          }
          value={defaultMode}
          options={isZh ? DEFAULT_MODE_OPTIONS_ZH : DEFAULT_MODE_OPTIONS_EN}
          onValueChange={(val) => {
            const nextMode = val as MoveThreadMode;
            syncMoveThreadPrefs({ defaultMode: nextMode });
            onSaveSettings({ moveThreadDefaultMode: nextMode });
            invoke({ action: "config", defaultMode: nextMode });
          }}
        />

        <SettingsSwitch
          label={isZh ? "默认联动移动子会话" : "Cascade child workspaces by default"}
          hint={
            isZh
              ? "当该会话存在子工作区时，选择器默认勾选一并移动"
              : "Pre-check child workspace cascade when the target thread owns child workspaces"
          }
          value={includeChildWorkspaces}
          onValueChange={(next) => {
            syncMoveThreadPrefs({ includeChildWorkspacesByDefault: next });
            onSaveSettings({ moveThreadIncludeChildWorkspaces: next });
            invoke({ action: "config", includeChildWorkspacesByDefault: next });
          }}
        />

        {/* Read: Live Bridge & Ledger Observability */}
        <View style={{ gap: 4, marginTop: 8 }} testID="move-thread-read-status">
          <Text style={styles.label}>
            {isZh ? "运行态与账本状态" : "Bridge & Ledger Status"}
          </Text>
          <Text style={styles.detail}>
            • {isZh ? "守护进程桥接" : "Daemon Bridge"}: {bridgeLabel}
          </Text>
          <Text style={styles.detail}>
            • {isZh ? "移动端菜单入口" : "Workspace Actions Entry"}:{" "}
            {moveBtnStatus.platformOS} ·{" "}
            {typeof moveBtnStatus.viewportWidth === "number"
              ? `${Math.round(moveBtnStatus.viewportWidth)}px`
              : "-"}{" "}
            · {moveBtnStatus.mode} ({moveBtnStatus.source}) ·{" "}
            {moveBtnStatus.visible
              ? isZh
                ? "可见"
                : "visible"
              : isZh
                ? "隐藏"
                : "hidden"}{" "}
            · {moveBtnStatus.registeredCount} {isZh ? "已注册" : "registered"}
            {moveBtnStatus.lastActionSummary ? ` · ${moveBtnStatus.lastActionSummary}` : ""}
          </Text>
          <Text style={styles.detail}>
            • {isZh ? "生效快捷键" : "Active Shortcut"}: {clientDisplayBadge || "Off"} ·{" "}
            {isZh ? "默认模式" : "Default Mode"}: {defaultMode}
          </Text>
          <Text style={styles.detail}>
            • {isZh ? "审计与回滚账本" : "Audit & Rollback Ledger"}:{" "}
            {snap?.ledgerPath ?? "~/.paseo/file-inspector-finder/move-thread-ledger.jsonl"} (
            {snap?.totalMoves ?? 0} {isZh ? "次移动" : "moves"})
          </Text>
        </View>

        {/* Test: Interactive Dry-Run Probe */}
        <View style={{ gap: 6, marginTop: 8 }} testID="move-thread-dry-run-probe">
          <Text style={styles.label}>
            {isZh ? "兼容性演练探测" : "Compatibility Dry-Run Probe"}
          </Text>
          <View style={styles.row}>
            <View style={{ flex: 1, minWidth: 160 }}>
              <TextInput
                testID="move-thread-probe-ws-input"
                placeholder={isZh ? "工作区 ID（wks_...）" : "Workspace ID (wks_...)"}
                placeholderTextColor={placeholderColor}
                style={styles.input}
                value={probeWorkspaceId}
                onChangeText={setProbeWorkspaceId}
              />
            </View>
            <View style={{ flex: 1, minWidth: 160 }}>
              <TextInput
                testID="move-thread-probe-proj-input"
                placeholder={isZh ? "目标项目 ID（prj_...）" : "Target Project ID (prj_...)"}
                placeholderTextColor={placeholderColor}
                style={styles.input}
                value={probeTargetProjectId}
                onChangeText={setProbeTargetProjectId}
              />
            </View>
          </View>
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              testID="move-thread-probe-run-btn"
              disabled={busy}
              onPress={() => {
                invoke({
                  action: "dry_run",
                  workspaceId: probeWorkspaceId.trim(),
                  targetProjectId: probeTargetProjectId.trim(),
                  mode: probeMode,
                  includeChildWorkspaces,
                });
              }}
              style={styles.btn}
            >
              <Text style={styles.btnText}>
                {isZh ? "执行兼容性演练" : "Run Dry-Run"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              testID="move-thread-refresh-status-btn"
              disabled={busy}
              onPress={() => invoke({ action: "status" })}
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>
                {isZh ? "刷新状态" : "Refresh"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              testID="move-thread-undo-last-btn"
              disabled={busy || !snap?.latestUndoableEntryId}
              onPress={() =>
                invoke(
                  { action: "undo" },
                  isZh ? "已撤销最近一次会话移动" : "Undid last workspace move",
                )
              }
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>
                {isZh ? "撤销上次移动" : "Undo Last Move"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              testID="move-thread-reset-defaults-btn"
              disabled={busy}
              onPress={() => {
                syncMoveThreadPrefs({ ...DEFAULT_MOVE_THREAD_CONFIG });
                setWorkspaceMoveHeaderButtonMode("mobile_compact", "user_update");
                setMoveBtnStatus(getWorkspaceMoveHeaderButtonStatus());
                onSaveSettings({
                  enableMoveThreadShortcut: DEFAULT_MOVE_THREAD_CONFIG.enabled,
                  workspaceMoveHeaderButtonMode: "mobile_compact",
                  moveThreadShortcutPreset: DEFAULT_MOVE_THREAD_CONFIG.shortcutPreset,
                  moveThreadCustomShortcut: DEFAULT_MOVE_THREAD_CONFIG.customShortcut,
                  moveThreadDefaultMode: DEFAULT_MOVE_THREAD_CONFIG.defaultMode,
                  moveThreadIncludeChildWorkspaces:
                    DEFAULT_MOVE_THREAD_CONFIG.includeChildWorkspacesByDefault,
                });
                invoke(
                  { action: "reset" },
                  isZh ? "已恢复默认移动配置" : "Restored Move Thread defaults",
                );
              }}
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>
                {isZh ? "恢复默认" : "Restore Defaults"}
              </Text>
            </Pressable>
          </View>

          {snap?.dryRun ? (
            <View style={{ gap: 3, marginTop: 4 }} testID="move-thread-dry-run-result">
              <Text style={styles.detail}>
                • {isZh ? "结论" : "Verdict"}:{" "}
                {snap.dryRun.canMove
                  ? isZh
                    ? `允许移动（推荐模式：${snap.dryRun.recommendedMode}）`
                    : `Can move (recommended: ${snap.dryRun.recommendedMode})`
                  : isZh
                    ? "已拦截"
                    : "Blocked"}
              </Text>
              <Text style={styles.detail}>
                • {isZh ? "计划变更" : "Planned"}:{" "}
                {snap.dryRun.plannedChanges.workspaceProjectId.from ?? "?"} -&gt;{" "}
                {snap.dryRun.plannedChanges.workspaceProjectId.to ?? "?"}
                {(snap.dryRun.plannedChanges.agentIdsToUpdateCwd ?? []).length > 0
                  ? ` · ${(snap.dryRun.plannedChanges.agentIdsToUpdateCwd ?? []).length} agents`
                  : ""}
                {(snap.dryRun.plannedChanges.childWorkspaceIdsToMove ?? []).length > 0
                  ? ` · ${(snap.dryRun.plannedChanges.childWorkspaceIdsToMove ?? []).length} children`
                  : ""}
              </Text>
              {(snap.dryRun.blockers ?? []).map((b) => (
                <Text key={`blk-${b.code}`} style={styles.detail}>
                  • [BLOCKER:{b.code}] {b.message}
                </Text>
              ))}
              {(snap.dryRun.warnings ?? []).map((w) => (
                <Text key={`wrn-${w.code}`} style={styles.detail}>
                  • [WARN:{w.code}] {w.message}
                </Text>
              ))}
            </View>
          ) : null}
        </View>

        {/* Recent Ledger Entries */}
        {snap && snap.recentEntries.length > 0 ? (
          <View style={{ gap: 3, marginTop: 8 }} testID="move-thread-recent-ledger">
            <Text style={styles.label}>
              {isZh ? "最近移动记录" : "Recent Move Receipts"}
            </Text>
            {snap.recentEntries.slice(0, 6).map((entry) => (
              <Text key={entry.id} style={styles.detail}>
                • [{entry.kind}] {entry.workspaceTitle || entry.workspaceId}:{" "}
                {entry.fromProjectName || entry.fromProjectId || "?"} -&gt;{" "}
                {entry.toProjectName || entry.toProjectId || "?"} ({entry.mode}
                {entry.undone ? (isZh ? " · 已撤销" : " · undone") : ""})
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}
