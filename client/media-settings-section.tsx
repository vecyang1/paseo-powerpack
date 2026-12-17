/**
 * Settings -> Plugins -> File Inspector & Finder -> Audio & Video Media Player.
 * Read: HTTP Range streaming server port, ffmpeg/ffprobe/afinfo availability, associated formats, cache bytes.
 * Test: probe any local audio/video path with real ffprobe + stream readiness or run self-test checks.
 * Tune: auto-open media tabs, inline chat playback, auto-transcode, autoplay, loop, default speed, clear cache, Restore defaults.
 */
import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSelect,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { manageMediaPlayerRpc } from "../shared/media-player-contracts";
import {
  type MediaPlayerPrefs,
  type MediaPlayerRuntimeStatus,
  getMediaPlayerRuntimeStatus,
  resetMediaPlayerPrefs,
  runMediaPlayerWebSelfTest,
  subscribeMediaPlayerStatus,
  syncMediaPlayerPrefs,
} from "./media-player-web";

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

export function MediaPlayerSettingsSection({ isZh, styles }: { isZh: boolean; styles: Styles }) {
  const toast = useToast();
  const manageMedia = useRpc(manageMediaPlayerRpc);
  const [runtime, setRuntime] = useState<MediaPlayerRuntimeStatus>(() =>
    getMediaPlayerRuntimeStatus(),
  );
  const [probePath, setProbePath] = useState("");
  const [testSummary, setTestSummary] = useState<string | null>(null);

  useEffect(() => {
    return subscribeMediaPlayerStatus(() => setRuntime(getMediaPlayerRuntimeStatus()));
  }, []);

  const statusQuery = useQuery({
    queryKey: ["finder.manageMediaPlayer.status"],
    queryFn: () => manageMedia({ action: "status" }),
    staleTime: 10_000,
  });

  const probeMutation = useMutation({
    mutationFn: (targetPath: string) =>
      manageMedia({
        action: "probe",
        path: targetPath,
      }),
    onSuccess: (res) => {
      setTestSummary(res.message);
      toast.show(res.message, { variant: res.ok ? "success" : "error" });
      void statusQuery.refetch();
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setTestSummary(msg);
      toast.error(msg);
    },
  });

  const clearCacheMutation = useMutation({
    mutationFn: () => manageMedia({ action: "clear_cache" }),
    onSuccess: (res) => {
      setTestSummary(res.message);
      toast.show(res.message, { variant: "success" });
      void statusQuery.refetch();
    },
  });

  const setPref = (next: Partial<MediaPlayerPrefs>) => {
    syncMediaPlayerPrefs(next);
    setRuntime(getMediaPlayerRuntimeStatus());
  };

  const st = statusQuery.data;
  const enginesLine = st
    ? isZh
      ? `HTTP Range 流服务：${st.streamServerReady ? `:${st.streamPort}` : "未启动"} · ffmpeg：${st.ffmpegAvailable ? "就绪" : "缺失"} · ffprobe：${st.ffprobeAvailable ? "就绪" : "缺失"} · 支持格式：${st.supportedAudioCount} 音频 / ${st.supportedVideoCount} 视频`
      : `Range HTTP: ${st.streamServerReady ? `:${st.streamPort}` : "offline"} · ffmpeg: ${st.ffmpegAvailable ? "ready" : "off"} · ffprobe: ${st.ffprobeAvailable ? "ready" : "off"} · Formats: ${st.supportedAudioCount} audio / ${st.supportedVideoCount} video`
    : isZh
      ? "正在检测媒体播放引擎..."
      : "Detecting media playback engines...";

  return (
    <SettingsSection
      title={isZh ? "音频与视频媒体播放器" : "Audio & video media player"}
    >
      <SettingsCard>
        <SettingsSwitch
          label={isZh ? "自动接管音频与视频文件标签页" : "Auto-open audio & video tabs"}
          hint={
            isZh
              ? "在右侧边栏直接播放 mp3、wav、m4a、ogg、opus、flac、aac、aiff、mp4、mov、webm、mkv、avi 等媒体文件，替代二进制不可用占位。"
              : "Plays mp3, wav, m4a, ogg, opus, flac, aac, aiff, mp4, mov, webm, mkv, and avi tabs directly instead of Binary preview unavailable."
          }
          value={runtime.prefs.autoAssociateMediaPanels}
          onValueChange={(next: boolean) => setPref({ autoAssociateMediaPanels: next })}
        />

        <SettingsSwitch
          label={isZh ? "在聊天消息中提供内联音频与视频试听" : "Inline audio & video playback in chat"}
          hint={
            isZh
              ? "为对话中提到的音频/视频链接和媒体文件展示轻量播放控件，并一键跳转至右侧完整播放面板。"
              : "Adds compact playback controls beside media links in chat messages with one-click tab open."
          }
          value={runtime.prefs.enableInlineChatMediaPlayer}
          onValueChange={(next: boolean) => setPref({ enableInlineChatMediaPlayer: next })}
        />

        <SettingsSwitch
          label={isZh ? "自动转码不兼容封装或编码" : "Auto-transcode unsupported codecs"}
          hint={
            isZh
              ? "遇到 mkv、avi、wma、aiff、caf 或特殊视频编码时按需转换并缓存，确保所有媒体可定位进度条播放。"
              : "Transcodes mkv, avi, wma, aiff, caf, and non-browser codecs on demand so every file supports seekable playback."
          }
          value={runtime.prefs.enableAutoTranscode}
          onValueChange={(next: boolean) => setPref({ enableAutoTranscode: next })}
        />

        <SettingsSwitch
          label={isZh ? "打开媒体标签页时自动开始播放" : "Autoplay when opening a media tab"}
          hint={
            isZh
              ? "开启后点击媒体文件打开标签页即刻开始播放。"
              : "Starts playback automatically when a media tab mounts."
          }
          value={runtime.prefs.autoplayOnTabOpen}
          onValueChange={(next: boolean) => setPref({ autoplayOnTabOpen: next })}
        />

        <SettingsSwitch
          label={isZh ? "默认循环播放" : "Loop playback by default"}
          hint={
            isZh
              ? "音频或视频播完后自动从头循环。"
              : "Repeats the current audio or video file when playback finishes."
          }
          value={runtime.prefs.defaultLoop}
          onValueChange={(next: boolean) => setPref({ defaultLoop: next })}
        />

        <SettingsSelect
          label={isZh ? "默认播放倍速" : "Default playback speed"}
          hint={
            isZh
              ? "打开任意音频或视频时的初始倍速。"
              : "Initial playback speed applied to newly opened audio or video files."
          }
          value={String(runtime.prefs.defaultPlaybackRate)}
          onValueChange={(v) => setPref({ defaultPlaybackRate: Number(v) || 1 })}
          options={[
            { value: "0.75", label: "0.75x" },
            { value: "1", label: "1x" },
            { value: "1.25", label: "1.25x" },
            { value: "1.5", label: "1.5x" },
            { value: "2", label: "2x" },
          ]}
        />
      </SettingsCard>

      <View style={styles.diagBox} testID="paseo-media-player-diagnostics">
        <Text style={styles.label}>
          {isZh ? "媒体引擎与实时回执" : "Media engine & live status"}
        </Text>
        <Text style={styles.detail}>{enginesLine}</Text>
        <Text style={styles.detail} testID="paseo-media-player-status-line">
          {isZh
            ? `关联后缀：${runtime.associatedCount} · 活跃播放：${runtime.activeTabPlayers} 标签页 / ${runtime.activeInlinePlayers} 对话 · 累计播放：${runtime.playCount} · 转码缓存：${st?.cacheFileCount ?? 0} 项 (${st?.cacheBytesFormatted ?? "0 B"})${runtime.lastPlayedFile ? ` · 最近：${runtime.lastPlayedFile} (${runtime.lastTransport})` : ""}`
            : `Associated: ${runtime.associatedCount} · Active: ${runtime.activeTabPlayers} tab / ${runtime.activeInlinePlayers} inline · Plays: ${runtime.playCount} · Cache: ${st?.cacheFileCount ?? 0} files (${st?.cacheBytesFormatted ?? "0 B"})${runtime.lastPlayedFile ? ` · Last: ${runtime.lastPlayedFile} (${runtime.lastTransport})` : ""}`}
        </Text>

        <View style={styles.row}>
          <View style={styles.input}>
            <TextInput
              value={probePath}
              onChangeText={setProbePath}
              placeholder={
                isZh
                  ? "输入 mp3 / wav / mp4 / mov / mkv 路径探测编码与流..."
                  : "Enter mp3 / wav / mp4 / mov / mkv path to probe..."
              }
            />
          </View>
          <Pressable
            accessibilityRole="button"
            testID="paseo-media-player-probe-btn"
            onPress={() => {
              if (probePath.trim()) {
                probeMutation.mutate(probePath.trim());
              } else {
                const selfRes = runMediaPlayerWebSelfTest();
                setTestSummary(selfRes.summary);
                toast.show(selfRes.summary, { variant: selfRes.ok ? "success" : "error" });
              }
            }}
            style={styles.btn}
          >
            <Text style={styles.btnText}>
              {probePath.trim()
                ? isZh
                  ? "探测媒体"
                  : "Probe media"
                : isZh
                  ? "运行自检"
                  : "Run self-test"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            testID="paseo-media-player-clear-cache-btn"
            onPress={() => clearCacheMutation.mutate()}
            style={styles.secondaryBtn}
          >
            <Text style={styles.secondaryBtnText}>{isZh ? "清理缓存" : "Clear cache"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            testID="paseo-media-player-reset-btn"
            onPress={() => {
              resetMediaPlayerPrefs();
              setRuntime(getMediaPlayerRuntimeStatus());
              toast.show(
                isZh ? "已恢复默认媒体播放器配置" : "Restored default media player settings",
                { variant: "success" },
              );
            }}
            style={styles.secondaryBtn}
          >
            <Text style={styles.secondaryBtnText}>{isZh ? "恢复默认" : "Restore defaults"}</Text>
          </Pressable>
        </View>

        {testSummary ? (
          <Text style={styles.detail} testID="paseo-media-player-probe-result">
            {testSummary}
          </Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}
