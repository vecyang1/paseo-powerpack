/**
 * Settings -> Plugins -> File Inspector & Finder -> Image Zoom & Trackpad Gestures.
 * Read: active zoom mode, wheel/pinch policy, host lightbox hook status, and live gesture counters.
 * Test: run deterministic focal-anchor, trackpad pinch, 2-finger pinch, and WebKit gesture self-tests.
 * Tune: initial zoom mode (Fit vs 100%), trackpad/wheel mode, double-click action, host lightbox hook, and Restore defaults.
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
import type {
  ImageDoubleClickMode,
  ImageZoomInitialMode,
  ImageZoomWheelMode,
} from "../shared/image-zoom-math";
import {
  type ImageZoomPrefs,
  type ImageZoomRuntimeStatus,
  getImageZoomRuntimeStatus,
  resetImageZoomPrefs,
  runImageZoomWebSelfTest,
  subscribeImageZoomStatus,
  syncImageZoomPrefs,
} from "./image-zoom-web";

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

export function ImageZoomSettingsSection({ isZh, styles }: { isZh: boolean; styles: Styles }) {
  const toast = useToast();
  const [runtime, setRuntime] = useState<ImageZoomRuntimeStatus>(() =>
    getImageZoomRuntimeStatus(),
  );
  const [testSummary, setTestSummary] = useState<string | null>(null);

  useEffect(() => {
    return subscribeImageZoomStatus(() => setRuntime(getImageZoomRuntimeStatus()));
  }, []);

  const setPref = (next: Partial<ImageZoomPrefs>) => {
    syncImageZoomPrefs(next);
    setRuntime(getImageZoomRuntimeStatus());
  };

  return (
    <SettingsSection
      title={isZh ? "图片缩放与触控板手势" : "Image zoom & trackpad gestures"}
    >
      <SettingsCard>
        <SettingsSelect
          label={isZh ? "图片打开时的默认比例" : "Default initial image zoom"}
          hint={
            isZh
              ? "选择打开图片标签页时默认自适应窗口完整展示，或按 100% 原始尺寸展示。"
              : "Fit large images cleanly inside the pane on open, or start at 100% pixel size."
          }
          value={runtime.prefs.initialZoomMode}
          onValueChange={(v) => setPref({ initialZoomMode: v as ImageZoomInitialMode })}
          options={[
            { value: "fit", label: isZh ? "适应画布" : "Fit to pane" },
            { value: "actual", label: "100%" },
          ]}
        />

        <SettingsSelect
          label={isZh ? "触控板与滚轮缩放手势" : "Trackpad & scroll wheel gesture"}
          hint={
            isZh
              ? "默认双指捏合与 ⌘/Ctrl+滚轮以光标为中心缩放，放大后双指轻扫平移；也可切换为任意滚轮直接缩放。"
              : "Pinch and ⌘/Ctrl+Scroll zoom around the pointer while two-finger swipe pans; or zoom on any scroll."
          }
          value={runtime.prefs.wheelZoomMode}
          onValueChange={(v) => setPref({ wheelZoomMode: v as ImageZoomWheelMode })}
          options={[
            {
              value: "pinch-and-modifier",
              label: isZh
                ? "双指捏合 / ⌘+滚轮缩放（双指轻扫平移）"
                : "Pinch / ⌘+Scroll zoom (swipe pans)",
            },
            {
              value: "always",
              label: isZh ? "任意滚轮 / 轻扫直接缩放" : "Scroll wheel zooms directly",
            },
          ]}
        />

        <SettingsSelect
          label={isZh ? "双击图片行为" : "Double-click on image"}
          hint={
            isZh
              ? "双击可在自适应与 2 倍局部放大之间切换，或始终一键重置为适应画布。"
              : "Toggle between Fit and 2x focal zoom, or always reset to Fit."
          }
          value={runtime.prefs.doubleClickMode}
          onValueChange={(v) => setPref({ doubleClickMode: v as ImageDoubleClickMode })}
          options={[
            { value: "toggle-fit-2x", label: isZh ? "切换 适应 / 2倍放大" : "Toggle Fit / 2x" },
            { value: "reset-fit", label: isZh ? "重置为适应画布" : "Reset to Fit" },
          ]}
        />

        <SettingsSwitch
          label={isZh ? "同步增强聊天大图灯箱 (支持缩小与 WebKit 手势)" : "Enhance chat lightbox zoom"}
          hint={
            isZh
              ? "解除聊天点击大图灯箱的 100% 缩小下限（最低可缩至 25%），并补齐 Safari/WebKit 触控板捏合手势桥接。"
              : "Allow zooming out below 100% (down to 25%) and bridge WebKit trackpad gestures in chat lightboxes."
          }
          value={runtime.prefs.enhanceHostLightbox}
          onValueChange={(next: boolean) => setPref({ enhanceHostLightbox: next })}
        />
      </SettingsCard>

      <View style={styles.diagBox} testID="paseo-image-zoom-diagnostics">
        <Text style={styles.label}>
          {isZh ? "实时状态与手势计数" : "Live zoom & gesture status"}
        </Text>
        <Text style={styles.detail} testID="paseo-image-zoom-status-line">
          {isZh
            ? `范围：${Math.round(runtime.prefs.minScale * 100)}%–${Math.round(runtime.prefs.maxScale * 100)}% · 活跃画布：${runtime.activeViewports} · 捏合缩放：${runtime.pinchZoomCount} · 滚轮缩放：${runtime.wheelZoomCount} · 拖拽平移：${runtime.panDragCount} · 双击：${runtime.doubleClickZoomCount} · 灯箱钩子：${runtime.lightboxHookInstalled ? "ready" : "idle"}`
            : `Range: ${Math.round(runtime.prefs.minScale * 100)}%–${Math.round(runtime.prefs.maxScale * 100)}% · Active: ${runtime.activeViewports} · Pinch: ${runtime.pinchZoomCount} · Wheel: ${runtime.wheelZoomCount} · Pan: ${runtime.panDragCount} · Double-click: ${runtime.doubleClickZoomCount} · Lightbox: ${runtime.lightboxHookInstalled ? "ready" : "idle"}`}
        </Text>

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            testID="paseo-image-zoom-self-test-btn"
            onPress={() => {
              const res = runImageZoomWebSelfTest();
              setTestSummary(res.summary);
              toast.show(res.summary, { variant: res.ok ? "success" : "error" });
            }}
            style={styles.btn}
          >
            <Text style={styles.btnText}>{isZh ? "运行手势自检" : "Run self-test"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            testID="paseo-image-zoom-reset-btn"
            onPress={() => {
              resetImageZoomPrefs();
              setRuntime(getImageZoomRuntimeStatus());
              toast.show(
                isZh ? "已恢复默认图片缩放配置" : "Restored default image zoom settings",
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
          <Text style={styles.detail} testID="paseo-image-zoom-self-test-result">
            {testSummary}
          </Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}
