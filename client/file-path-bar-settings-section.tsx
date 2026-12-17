/**
 * Settings -> Plugins -> File Inspector & Finder -> File path bar.
 * Read: active path bar status, format mode, mounted pane count, active path, and last action.
 * Test: run deterministic tilde / relative / absolute + narrow-pane middle-collapse self-test.
 * Tune: toggle direct file path bar, switch default display format, and restore defaults.
 */
import {
  SettingsCard,
  SettingsSelect,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { FilePathDisplayMode } from "../shared/file-path-bar";
import {
  type FilePathBarStatus,
  getFilePathBarStatus,
  resetFilePathBarPreferences,
  runFilePathBarSelfTest,
  subscribeFilePathBarStatus,
  syncFilePathBarPreferences,
} from "./file-path-bar-web";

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

export function FilePathBarSettingsSection({
  isZh,
  styles,
  enabled,
  displayMode,
  onChangeEnabled,
  onChangeDisplayMode,
  onReset,
}: {
  isZh: boolean;
  styles: Styles;
  enabled: boolean;
  displayMode: FilePathDisplayMode;
  onChangeEnabled: (next: boolean) => void;
  onChangeDisplayMode: (next: FilePathDisplayMode) => void;
  onReset: () => void;
}) {
  const toast = useToast();
  const [status, setStatus] = useState<FilePathBarStatus>(() => getFilePathBarStatus());
  const [testSummary, setTestSummary] = useState<string | null>(null);

  useEffect(() => {
    return subscribeFilePathBarStatus(() => setStatus(getFilePathBarStatus()));
  }, []);

  const formatModeName = (m: FilePathDisplayMode) => {
    if (m === "tilde") return isZh ? "家目录简写 (~/)" : "Home-shortened (~/)";
    if (m === "relative") return isZh ? "工作区相对 (./)" : "Workspace-relative (./)";
    return isZh ? "完整绝对路径 (/)" : "Full absolute (/)";
  };

  return (
    <SettingsSection title={isZh ? "文件面板路径栏" : "File pane path bar"}>
      <SettingsCard>
        <SettingsSwitch
          label={isZh ? "在文件面板直接显示路径栏" : "Show file path directly in file panes"}
          hint={
            isZh
              ? "在文件工具栏下方展示可点击的面包屑路径栏；点击父目录可在 Finder 中打开，点击文件名可一键复制路径，窄分栏时自动折叠中间目录并保留文件名。"
              : "Display a clickable breadcrumb path strip beneath the file toolbar. Click any ancestor folder to open it in Finder, click the filename to copy the path, and keep deep names readable on narrow panes."
          }
          value={enabled}
          onValueChange={(next: boolean) => {
            syncFilePathBarPreferences({ enabled: next });
            onChangeEnabled(next);
            setStatus(getFilePathBarStatus());
          }}
        />

        <SettingsSelect
          label={isZh ? "默认路径显示格式" : "Default path display format"}
          hint={
            isZh
              ? "也可直接点击路径栏右侧的 ~/、./ 或 / 按钮实时切换格式。"
              : "Switch formats anytime using the ~/, ./, or / button on the right edge of the path bar."
          }
          value={displayMode}
          onValueChange={(next) => {
            const mode = next as FilePathDisplayMode;
            syncFilePathBarPreferences({ displayMode: mode });
            onChangeDisplayMode(mode);
            setStatus(getFilePathBarStatus());
          }}
          options={[
            {
              value: "tilde",
              label: isZh ? "家目录简写（~/workspace/...）" : "Home-shortened (~/workspace/...)",
            },
            {
              value: "relative",
              label: isZh ? "工作区相对路径（docs/...）" : "Workspace-relative (docs/...)",
            },
            {
              value: "absolute",
              label: isZh ? "完整绝对路径（/Users/user/...）" : "Full absolute (/Users/user/...)",
            },
          ]}
        />
      </SettingsCard>

      <View style={styles.diagBox} testID="paseo-file-path-bar-diagnostics">
        <Text style={styles.label}>
          {isZh ? "实时路径栏状态" : "Live file path bar status"}
        </Text>
        <Text style={styles.detail} testID="paseo-file-path-bar-status-line">
          {isZh
            ? `状态：${enabled ? "已开启" : "已关闭"} · 格式：${formatModeName(displayMode)} · 已挂载：${status.mountedBarsCount} · 来源：${status.source}${status.lastResolvedPath ? ` · 最近解析：${status.lastResolvedPath}` : ""}${status.lastReceipt ? ` · 最近操作：${status.lastReceipt.action} (${status.lastReceipt.ok ? "ok" : "fail"})` : ""}`
            : `Enabled: ${enabled ? "on" : "off"} · Format: ${formatModeName(displayMode)} · Mounted: ${status.mountedBarsCount} · Source: ${status.source}${status.lastResolvedPath ? ` · Last path: ${status.lastResolvedPath}` : ""}${status.lastReceipt ? ` · Last action: ${status.lastReceipt.action} (${status.lastReceipt.ok ? "ok" : "fail"})` : ""}`}
        </Text>

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            testID="paseo-file-path-bar-self-test-btn"
            onPress={() => {
              const res = runFilePathBarSelfTest();
              setTestSummary(res.summary);
              toast.show(res.summary, { variant: res.ok ? "success" : "error" });
            }}
            style={styles.btn}
          >
            <Text style={styles.btnText}>
              {isZh ? "运行路径格式自检" : "Run path self-test"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            testID="paseo-file-path-bar-reset-btn"
            onPress={() => {
              resetFilePathBarPreferences();
              onReset();
              setStatus(getFilePathBarStatus());
              toast.show(
                isZh ? "已恢复路径栏默认配置" : "Restored default file path bar settings",
                { variant: "success" },
              );
            }}
            style={styles.secondaryBtn}
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "恢复默认" : "Restore defaults"}
            </Text>
          </Pressable>
        </View>

        {testSummary ? (
          <Text style={styles.detail} testID="paseo-file-path-bar-self-test-result">
            {testSummary}
          </Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}
