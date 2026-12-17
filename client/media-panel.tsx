import {
  type PluginFilePanelProps,
  useRpc,
  useSettings,
  useTranslation,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { type OpenerTarget, openFileTargetRpc, pluginSettings } from "../shared/contracts";
import {
  MEDIA_PLAYBACK_RATES,
  classifyMediaExtension,
  formatMediaDuration,
  inferMediaMimeType,
  inspectMediaRpc,
  normalizeWaveformPeaks,
  readMediaChunkRpc,
} from "../shared/media-player-contracts";
import { isChineseLocale, pluginTranslations } from "./i18n";
import {
  type MountedWebMediaController,
  type MountedWebMediaState,
  isLoopbackStreamReachable,
  readMediaPlayerPrefs,
  subscribeMediaPlayerStatus,
  mountWebMediaElement,
} from "./media-player-web";

export interface MediaPanelPlayAudioHandler {
  playAudio(source: { base64: string; mimeType: string }): Promise<void>;
}

let activeNativeAudioBridge: MediaPanelPlayAudioHandler["playAudio"] | null = null;

export function registerNativeMediaAudioBridge(
  fn: MediaPanelPlayAudioHandler["playAudio"] | null,
): void {
  activeNativeAudioBridge = fn;
}

export function MediaInspectorFilePanel({
  file,
  params,
  workspaceId,
  theme,
  layout,
}: PluginFilePanelProps) {
  const { locale } = useTranslation(pluginTranslations);
  const isZh = isChineseLocale(locale);
  const toast = useToast();
  const inspectMedia = useRpc(inspectMediaRpc);
  const readMediaChunk = useRpc(readMediaChunkRpc);
  const openTarget = useRpc(openFileTargetRpc);
  const settingsState = useSettings(pluginSettings);
  const workspaceDir = useWorkspace(workspaceId, (w) => w.directory);
  const instanceId = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  const rootTestId = "paseo-media-player-root";
  const stageHostTestId = `paseo-media-stage-${instanceId}`;

  const [prefs, setPrefs] = useState(() => readMediaPlayerPrefs());
  const [activePath, setActivePath] = useState<string>(params.path);
  const [scrubWidth, setScrubWidth] = useState<number>(360);
  const [mobilePlaying, setMobilePlaying] = useState(false);
  const [lastReceipt, setLastReceipt] = useState<string | null>(null);
  const controllerRef = useRef<MountedWebMediaController | null>(null);

  useEffect(() => {
    setActivePath(params.path);
  }, [params.path]);

  useEffect(() => {
    return subscribeMediaPlayerStatus(() => {
      setPrefs(readMediaPlayerPrefs());
    });
  }, []);

  const isPrimaryTarget = activePath === params.path;
  const [nativeBlobUrl, setNativeBlobUrl] = useState<string | null>(null);
  const [blobFallbackRequested, setBlobFallbackRequested] = useState(false);

  const enableAutoTranscode =
    settingsState.status === "ready"
      ? (settingsState.values.enableMediaAutoTranscode ?? prefs.enableAutoTranscode)
      : prefs.enableAutoTranscode;
  const autoplay =
    settingsState.status === "ready"
      ? (settingsState.values.mediaAutoplayOnOpen ?? prefs.autoplayOnTabOpen)
      : prefs.autoplayOnTabOpen;
  const defaultLoop =
    settingsState.status === "ready"
      ? (settingsState.values.mediaDefaultLoop ?? prefs.defaultLoop)
      : prefs.defaultLoop;
  const defaultRate =
    settingsState.status === "ready"
      ? Number(settingsState.values.mediaDefaultPlaybackRate ?? prefs.defaultPlaybackRate) || 1
      : prefs.defaultPlaybackRate;

  const [mediaState, setMediaState] = useState<MountedWebMediaState>({
    ready: false,
    playing: false,
    ended: false,
    currentTime: 0,
    duration: 0,
    bufferedEnd: 0,
    volume: prefs.defaultVolume,
    muted: false,
    playbackRate: defaultRate,
    loop: defaultLoop,
    hasAudio: classifyMediaExtension(params.path) === "audio",
    naturalWidth: 0,
    naturalHeight: 0,
    activeTransport: "loopback-range",
    error: null,
  });

  const mediaQuery = useQuery({
    queryKey: [
      "finder.inspectMedia",
      workspaceId,
      workspaceDir,
      activePath,
      enableAutoTranscode,
      isPrimaryTarget ? file.size : 0,
    ],
    queryFn: () =>
      inspectMedia({
        workspaceId,
        workspaceRoot: workspaceDir ?? undefined,
        path: activePath,
        includeWaveform: true,
        waveformBins: 64,
        preparePlayable: enableAutoTranscode,
      }),
    staleTime: 15_000,
  });

  const data = mediaQuery.data;

  useEffect(() => {
    setNativeBlobUrl(null);
    setBlobFallbackRequested(false);
  }, [activePath, file]);

  // Only invoke Paseo's full-file WebSocket `file.url()` reader when loopback HTTP Range
  // streaming is unavailable or unreachable (e.g. remote LAN host) or playback fell back.
  useEffect(() => {
    if (Platform.OS !== "web" || !isPrimaryTarget || !data?.ok) return;
    const needLazyBlob =
      blobFallbackRequested || !data.streamUrl || !isLoopbackStreamReachable();
    if (!needLazyBlob || nativeBlobUrl) return;
    let cancelled = false;
    void file
      .url()
      .then((u) => {
        if (!cancelled && u) setNativeBlobUrl(u);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [blobFallbackRequested, data?.ok, data?.streamUrl, file, isPrimaryTarget, nativeBlobUrl]);

  useEffect(() => {
    if (mediaState.error && isPrimaryTarget && !blobFallbackRequested) {
      setBlobFallbackRequested(true);
    }
  }, [blobFallbackRequested, isPrimaryTarget, mediaState.error]);
  const mediaKind = useMemo(() => {
    if (data?.mediaKind && data.mediaKind !== "unknown") return data.mediaKind;
    return classifyMediaExtension(activePath) ?? "audio";
  }, [activePath, data?.mediaKind]);

  const defaultRateRef = useRef(defaultRate);
  defaultRateRef.current = defaultRate;
  const defaultVolumeRef = useRef(prefs.defaultVolume);
  defaultVolumeRef.current = prefs.defaultVolume;
  const defaultLoopRef = useRef(defaultLoop);
  defaultLoopRef.current = defaultLoop;
  const autoplayRef = useRef(autoplay);
  autoplayRef.current = autoplay;
  const subtitlesRef = useRef(data?.subtitles);
  subtitlesRef.current = data?.subtitles;

  useEffect(() => {
    if (Platform.OS !== "web" || !data?.ok) return;
    if (!data.streamUrl && !nativeBlobUrl) return;
    return mountWebMediaElement({
      hostTestId: stageHostTestId,
      rootTestId,
      mediaKind: mediaKind === "video" ? "video" : "audio",
      streamUrl: data.streamUrl,
      fallbackBlobUrl: nativeBlobUrl,
      mimeType: data.mimeType || inferMediaMimeType(activePath),
      fileName: data.fileName || activePath.split("/").pop() || "media",
      subtitles: subtitlesRef.current,
      autoplay: autoplayRef.current,
      defaultRate: defaultRateRef.current,
      defaultVolume: defaultVolumeRef.current,
      defaultLoop: defaultLoopRef.current,
      onStateChange: (next) => setMediaState(next),
      onControllerReady: (ctrl) => {
        controllerRef.current = ctrl;
      },
    });
  }, [
    activePath,
    data?.fileName,
    data?.mimeType,
    data?.ok,
    data?.streamUrl,
    mediaKind,
    nativeBlobUrl,
    stageHostTestId,
  ]);

  const openMutation = useMutation({
    mutationFn: (target: OpenerTarget) =>
      openTarget({
        workspaceId,
        workspaceRoot: workspaceDir ?? undefined,
        path: data?.absolutePath ?? activePath,
        target,
      }),
    onSuccess: (res) => {
      if (res.ok) {
        setLastReceipt(`${res.message} (${res.durationMs}ms)`);
        toast.show(res.message, { variant: "success" });
      } else {
        toast.error(res.message);
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const handleCopyPath = async () => {
    const targetPath = data?.absolutePath ?? activePath;
    try {
      await copyText(targetPath);
      const msg = isZh ? "已复制媒体文件路径" : "Copied media path";
      setLastReceipt(msg);
      toast.show(msg, { variant: "success" });
    } catch {
      toast.error(isZh ? "复制路径失败" : "Failed to copy path");
    }
  };

  const handleCycleSpeed = useCallback(() => {
    const idx = MEDIA_PLAYBACK_RATES.findIndex((r) => Math.abs(r - mediaState.playbackRate) < 0.05);
    const nextRate = MEDIA_PLAYBACK_RATES[(idx + 1) % MEDIA_PLAYBACK_RATES.length] ?? 1;
    controllerRef.current?.setPlaybackRate(nextRate);
  }, [mediaState.playbackRate]);

  const handleCycleVolume = useCallback(() => {
    const steps = [0.3, 0.6, 0.9, 1.0];
    const current = mediaState.muted ? 0 : mediaState.volume;
    const next = steps.find((v) => v > current + 0.05) ?? steps[0]!;
    controllerRef.current?.setVolume(next);
  }, [mediaState.muted, mediaState.volume]);

  const handleMobileAudioPlay = useCallback(async () => {
    if (!activeNativeAudioBridge || !data?.ok || mediaKind !== "audio") return;
    if (data.sizeBytes > 12 * 1024 * 1024) {
      toast.show(isZh ? "音频超过 12MB，请使用外部打开" : "Audio >12MB; use Open", {
        variant: "info",
      });
      return;
    }
    setMobilePlaying(true);
    try {
      const chunk = await readMediaChunk({
        workspaceId,
        workspaceRoot: workspaceDir ?? undefined,
        path: data.absolutePath,
        offset: 0,
        length: Math.max(1024, Math.min(4 * 1024 * 1024, data.sizeBytes)),
      });
      if (!chunk.ok || !chunk.base64) {
        toast.error(chunk.error ?? (isZh ? "读取音频失败" : "Failed to read audio"));
        return;
      }
      await activeNativeAudioBridge({
        base64: chunk.base64,
        mimeType: chunk.mimeType || inferMediaMimeType(data.fileName),
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setMobilePlaying(false);
    }
  }, [data, isZh, mediaKind, readMediaChunk, toast, workspaceDir, workspaceId]);

  const siblings = data?.siblingMedia ?? [];
  const currentSiblingIdx = useMemo(() => {
    const targetAbs = data?.absolutePath ?? activePath;
    return siblings.findIndex((s) => s.absolutePath === targetAbs || s.relativePath === activePath);
  }, [activePath, data?.absolutePath, siblings]);

  const canPrev = currentSiblingIdx > 0;
  const canNext = currentSiblingIdx >= 0 && currentSiblingIdx + 1 < siblings.length;

  const effectiveDuration = useMemo(() => {
    if (mediaState.duration > 0) return mediaState.duration;
    if (data?.durationSec && data.durationSec > 0) return data.durationSec;
    return 0;
  }, [data?.durationSec, mediaState.duration]);

  const progressRatio =
    effectiveDuration > 0
      ? Math.max(0, Math.min(1, mediaState.currentTime / effectiveDuration))
      : 0;

  const waveformPeaks = useMemo(() => {
    if (data?.waveformPeaks && data.waveformPeaks.length > 0) {
      return data.waveformPeaks;
    }
    return normalizeWaveformPeaks([], 64);
  }, [data?.waveformPeaks]);

  const specsLine = useMemo(() => {
    const parts: string[] = [];
    if (data?.width && data?.height) {
      parts.push(`${data.width}×${data.height}`);
    } else if (mediaState.naturalWidth > 0 && mediaState.naturalHeight > 0) {
      parts.push(`${mediaState.naturalWidth}×${mediaState.naturalHeight}`);
    }
    if (data?.videoCodec) parts.push(data.videoCodec.toUpperCase());
    if (data?.audioCodec) parts.push(data.audioCodec.toUpperCase());
    if (data?.fps) parts.push(`${data.fps} fps`);
    if (data?.sampleRate) parts.push(`${(data.sampleRate / 1000).toFixed(1)} kHz`);
    if (data?.channels) parts.push(data.channels === 1 ? "Mono" : `${data.channels}ch`);
    if (data?.bitrateKbps) parts.push(`${data.bitrateKbps} kbps`);
    if (data?.sizeFormatted) parts.push(data.sizeFormatted);
    return parts.join(" · ");
  }, [data, mediaState.naturalHeight, mediaState.naturalWidth]);

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      toolbar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        paddingHorizontal: layout.compact ? 10 : 14,
        paddingVertical: 8,
        gap: 8,
        backgroundColor: theme.colors.surface0,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      group: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      badge: {
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 5,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      badgeText: {
        color: theme.colors.foreground,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      btn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 5,
        minHeight: layout.compact ? 40 : 32,
        paddingHorizontal: layout.compact ? 11 : 9,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      btnActive: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 5,
        minHeight: layout.compact ? 40 : 32,
        paddingHorizontal: layout.compact ? 11 : 9,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.accent,
      },
      primaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        minWidth: 44,
        minHeight: layout.compact ? 44 : 38,
        paddingHorizontal: 14,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      btnText: {
        color: theme.colors.foreground,
        fontSize: 12,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      metaBar: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        paddingHorizontal: layout.compact ? 10 : 14,
        paddingVertical: 6,
        gap: 8,
        backgroundColor: theme.colors.surface1,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      stageWrap: {
        flex: 1,
        minHeight: 180,
        padding: layout.compact ? 10 : 16,
        backgroundColor: theme.colors.surface1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      videoStageBox: {
        width: "100%" as const,
        height: "100%" as const,
        minHeight: 220,
        borderRadius: 8,
        overflow: "hidden" as const,
        backgroundColor: "#000000",
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      audioCard: {
        width: "100%" as const,
        maxWidth: 700,
        backgroundColor: theme.colors.surface0,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        padding: layout.compact ? 14 : 22,
        gap: 16,
      },
      audioTopRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 14,
      },
      artBox: {
        width: 52,
        height: 52,
        borderRadius: 10,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      audioTitle: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
      },
      waveformRow: {
        flexDirection: "row" as const,
        alignItems: "flex-end" as const,
        justifyContent: "space-between" as const,
        height: 76,
        paddingVertical: 6,
        paddingHorizontal: 4,
        gap: 2,
        backgroundColor: theme.colors.surface1,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      controlDock: {
        paddingHorizontal: layout.compact ? 12 : 16,
        paddingVertical: 10,
        gap: 10,
        backgroundColor: theme.colors.surface0,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
      scrubRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      scrubHitbox: {
        flex: 1,
        height: 24,
        justifyContent: "center" as const,
      },
      scrubTrack: {
        height: 6,
        borderRadius: 99,
        backgroundColor: theme.colors.border,
        overflow: "hidden" as const,
      },
      scrubFill: {
        height: 6,
        borderRadius: 99,
        backgroundColor: theme.colors.accent,
      },
      timeLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        minWidth: 38,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
      },
    }),
    [layout.compact, theme],
  );

  if (mediaQuery.isLoading) {
    return (
      <View style={styles.root} testID={rootTestId}>
        <Loading />
      </View>
    );
  }

  if (mediaQuery.isError || !data || !data.ok) {
    const errText =
      mediaQuery.error instanceof Error
        ? mediaQuery.error.message
        : data?.error ?? (isZh ? "无法加载媒体文件" : "Failed to load media file");
    return (
      <View style={styles.root} testID={rootTestId}>
        <View style={[styles.stageWrap, { gap: 12 }]}>
          <Icon name="FileAudio" size={32} color={theme.colors.foregroundMuted} />
          <Text style={styles.errorText}>{errText}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => openMutation.mutate("finder-reveal")}
            style={styles.primaryBtn}
          >
            <Icon name="FolderOpen" size={14} color={theme.colors.accentForeground} />
            <Text style={styles.primaryBtnText}>Finder</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View
      style={styles.root}
      testID={rootTestId}
      {...(Platform.OS === "web" ? ({ tabIndex: 0 } as object) : {})}
    >
      {/* Top Action & Track Navigation Bar */}
      <View style={styles.toolbar}>
        <View style={styles.group}>
          <View style={styles.badge}>
            <Text style={styles.badgeText}>
              {(data.extension || mediaKind).toUpperCase()}
            </Text>
          </View>
          {data.transcoded ? (
            <View style={styles.badge}>
              <Text style={styles.mutedText}>
                {isZh ? "兼容转码" : "Transcoded"}
              </Text>
            </View>
          ) : null}
          {data.subtitles.length > 0 ? (
            <View style={styles.badge}>
              <Text style={styles.mutedText}>
                {isZh ? `字幕 ${data.subtitles.length}` : `CC ${data.subtitles.length}`}
              </Text>
            </View>
          ) : null}
          {siblings.length > 1 ? (
            <View style={styles.group}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isZh ? "上一个媒体" : "Previous track"}
                testID="paseo-media-prev-btn"
                disabled={!canPrev}
                onPress={() => {
                  const prevItem = siblings[currentSiblingIdx - 1];
                  if (prevItem) setActivePath(prevItem.absolutePath);
                }}
                style={[styles.btn, !canPrev ? { opacity: 0.45 } : null]}
              >
                <Icon name="SkipBack" size={13} color={theme.colors.foreground} />
              </Pressable>
              <Text style={styles.mutedText}>
                {currentSiblingIdx >= 0 ? `${currentSiblingIdx + 1}/${siblings.length}` : `${siblings.length}`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isZh ? "下一个媒体" : "Next track"}
                testID="paseo-media-next-btn"
                disabled={!canNext}
                onPress={() => {
                  const nextItem = siblings[currentSiblingIdx + 1];
                  if (nextItem) setActivePath(nextItem.absolutePath);
                }}
                style={[styles.btn, !canNext ? { opacity: 0.45 } : null]}
              >
                <Icon name="SkipForward" size={13} color={theme.colors.foreground} />
              </Pressable>
            </View>
          ) : null}
        </View>

        <View style={styles.group}>
          <Pressable
            accessibilityRole="button"
            onPress={() => openMutation.mutate("finder-reveal")}
            style={styles.btn}
          >
            <Icon name="FolderOpen" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>Finder</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => openMutation.mutate("system-default")}
            style={styles.btn}
          >
            <Icon name="ExternalLink" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>{isZh ? "外部打开" : "Open"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleCopyPath()}
            style={styles.btn}
          >
            <Icon name="Copy" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>{isZh ? "路径" : "Path"}</Text>
          </Pressable>
        </View>
      </View>

      {/* Single-line Technical Specs & Path Bar */}
      <View style={styles.metaBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={isZh ? "复制文件路径" : "Copy file path"}
          onPress={() => void handleCopyPath()}
          style={{ flex: 1, minWidth: 0 }}
        >
          <Text style={styles.mutedText} numberOfLines={1}>
            {data.relativePath || data.absolutePath || data.fileName}
            {specsLine ? ` · ${specsLine}` : ""}
          </Text>
        </Pressable>
        <Text style={styles.mutedText} numberOfLines={1}>
          {lastReceipt ??
            (mediaState.error
              ? mediaState.error
              : Platform.OS === "web"
                ? isZh
                  ? "空格播放 · ←/→ 快进退 5s · M 静音"
                  : "Space play · ←/→ seek 5s · M mute"
                : "")}
        </Text>
      </View>

      {/* Main Media Stage */}
      {mediaKind === "video" ? (
        <View style={styles.stageWrap} testID="paseo-media-video-stage">
          {Platform.OS === "web" ? (
            <View testID={stageHostTestId} style={styles.videoStageBox} />
          ) : (
            <View style={[styles.audioCard, { alignItems: "center" }]}>
              <Icon name="Video" size={32} color={theme.colors.foregroundMuted} />
              <Text style={styles.audioTitle}>{data.fileName}</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => openMutation.mutate("system-default")}
                style={styles.primaryBtn}
              >
                <Icon name="ExternalLink" size={14} color={theme.colors.accentForeground} />
                <Text style={styles.primaryBtnText}>
                  {isZh ? "系统播放器打开" : "Open Video"}
                </Text>
              </Pressable>
            </View>
          )}
        </View>
      ) : (
        <ScrollView
          style={{ flex: 1, backgroundColor: theme.colors.surface1 }}
          contentContainerStyle={{
            flexGrow: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: layout.compact ? 12 : 20,
          }}
        >
          {/* Hidden audio host mounted on web */}
          {Platform.OS === "web" ? (
            <View testID={stageHostTestId} style={{ width: 0, height: 0 }} />
          ) : null}

          <View style={styles.audioCard} testID="paseo-media-audio-card">
            <View style={styles.audioTopRow}>
              <View style={styles.artBox}>
                <Icon name="Music" size={24} color={theme.colors.accent} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={styles.audioTitle} numberOfLines={2}>
                  {data.fileName}
                </Text>
                <Text style={styles.mutedText} numberOfLines={1}>
                  {data.relativePath}
                </Text>
              </View>
            </View>

            {/* Interactive Waveform Bars */}
            <View style={styles.waveformRow} testID="paseo-media-waveform">
              {waveformPeaks.map((peak, idx) => {
                const barPos = (idx + 0.5) / waveformPeaks.length;
                const played = barPos <= progressRatio;
                const barHeight = Math.max(8, Math.round(peak * 60));
                return (
                  <Pressable
                    key={idx}
                    accessibilityRole="button"
                    accessibilityLabel={`Seek ${Math.round(barPos * 100)}%`}
                    onPress={() => {
                      if (effectiveDuration > 0) {
                        controllerRef.current?.seekTo(barPos * effectiveDuration);
                      }
                    }}
                    style={{
                      flex: 1,
                      height: 64,
                      justifyContent: "flex-end",
                      alignItems: "center",
                    }}
                  >
                    <View
                      style={{
                        width: "75%",
                        maxWidth: 6,
                        minWidth: 2,
                        height: barHeight,
                        borderRadius: 2,
                        backgroundColor: played ? theme.colors.accent : theme.colors.border,
                      }}
                    />
                  </Pressable>
                );
              })}
            </View>
          </View>
        </ScrollView>
      )}

      {/* Unified Playback Controls Dock */}
      <View style={styles.controlDock}>
        <View style={styles.scrubRow}>
          <Text style={styles.timeLabel} testID="paseo-media-time-current">
            {formatMediaDuration(mediaState.currentTime)}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isZh ? "拖动或点击进度条" : "Seek playback progress"}
            testID="paseo-media-scrub-bar"
            onLayout={(ev) => {
              const w = Math.round(ev.nativeEvent.layout.width);
              if (w > 20) setScrubWidth(w);
            }}
            onPress={(ev) => {
              if (Platform.OS !== "web" || effectiveDuration <= 0) return;
              const ne = ev.nativeEvent as { locationX?: number; offsetX?: number };
              const x = typeof ne.locationX === "number" ? ne.locationX : typeof ne.offsetX === "number" ? ne.offsetX : 0;
              const ratio = Math.max(0, Math.min(1, x / Math.max(1, scrubWidth)));
              controllerRef.current?.seekTo(ratio * effectiveDuration);
            }}
            style={styles.scrubHitbox}
          >
            <View style={styles.scrubTrack}>
              <View
                style={[
                  styles.scrubFill,
                  { width: `${Math.round(progressRatio * 1000) / 10}%` },
                ]}
              />
            </View>
          </Pressable>
          <Text style={[styles.timeLabel, { textAlign: "right" }]} testID="paseo-media-time-total">
            {formatMediaDuration(effectiveDuration)}
          </Text>
        </View>

        <View style={[styles.group, { justifyContent: "space-between" }]}>
          <View style={styles.group}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isZh ? "后退 10 秒" : "Skip back 10 seconds"}
              testID="paseo-media-back-10s"
              onPress={() => controllerRef.current?.skipBy(-10)}
              style={styles.btn}
            >
              <Text style={styles.btnText}>-10s</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={mediaState.playing ? (isZh ? "暂停" : "Pause") : isZh ? "播放" : "Play"}
              testID="paseo-media-play-toggle"
              onPress={() => {
                if (Platform.OS === "web") {
                  void controllerRef.current?.togglePlay();
                } else {
                  void handleMobileAudioPlay();
                }
              }}
              style={styles.primaryBtn}
            >
              <Icon
                name={mediaState.playing || mobilePlaying ? "Pause" : "Play"}
                size={15}
                color={theme.colors.accentForeground}
              />
              <Text style={styles.primaryBtnText}>
                {mediaState.playing || mobilePlaying
                  ? isZh
                    ? "暂停"
                    : "Pause"
                  : isZh
                    ? "播放"
                    : "Play"}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isZh ? "前进 10 秒" : "Skip forward 10 seconds"}
              testID="paseo-media-fwd-10s"
              onPress={() => controllerRef.current?.skipBy(10)}
              style={styles.btn}
            >
              <Text style={styles.btnText}>+10s</Text>
            </Pressable>
          </View>

          <View style={styles.group}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isZh ? "倍速" : "Playback speed"}
              testID="paseo-media-speed-btn"
              onPress={handleCycleSpeed}
              style={mediaState.playbackRate !== 1 ? styles.btnActive : styles.btn}
            >
              <Text style={styles.btnText}>{mediaState.playbackRate}x</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isZh ? "循环播放" : "Toggle loop"}
              testID="paseo-media-loop-btn"
              onPress={() => controllerRef.current?.setLoop(!mediaState.loop)}
              style={mediaState.loop ? styles.btnActive : styles.btn}
            >
              <Icon name="Repeat" size={13} color={theme.colors.foreground} />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isZh ? "静音切换" : "Toggle mute"}
              testID="paseo-media-mute-btn"
              onPress={() => controllerRef.current?.toggleMute()}
              style={mediaState.muted ? styles.btnActive : styles.btn}
            >
              <Icon
                name={mediaState.muted ? "VolumeX" : "Volume2"}
                size={13}
                color={theme.colors.foreground}
              />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isZh ? "音量档位" : "Volume level"}
              testID="paseo-media-volume-btn"
              onPress={handleCycleVolume}
              style={styles.btn}
            >
              <Text style={styles.btnText}>
                {mediaState.muted ? "0%" : `${Math.round(mediaState.volume * 100)}%`}
              </Text>
            </Pressable>

            {mediaKind === "video" && Platform.OS === "web" ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isZh ? "画中画" : "Picture-in-Picture"}
                  testID="paseo-media-pip-btn"
                  onPress={() => void controllerRef.current?.togglePictureInPicture()}
                  style={styles.btn}
                >
                  <Text style={styles.btnText}>PiP</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isZh ? "全屏" : "Fullscreen"}
                  testID="paseo-media-fullscreen-btn"
                  onPress={() => controllerRef.current?.requestFullscreen()}
                  style={styles.btn}
                >
                  <Icon name="Maximize2" size={13} color={theme.colors.foreground} />
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
}
