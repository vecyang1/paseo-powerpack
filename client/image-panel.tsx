import {
  type PluginFilePanelProps,
  useFileUrl,
  useRpc,
  useSettings,
  useTranslation,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Image, Platform, Pressable, Text, View } from "react-native";
import {
  type OpenerTarget,
  inspectFileRpc,
  openFileTargetRpc,
  pluginSettings,
} from "../shared/contracts";
import { IMAGE_TOOLBAR_PRESETS, type ImageSize } from "../shared/image-zoom-math";
import { pluginTranslations } from "./i18n";
import {
  type ZoomableImageViewportController,
  bindZoomableImageViewport,
  readImageZoomPrefs,
  subscribeImageZoomStatus,
} from "./image-zoom-web";

type CanvasBg = "dark" | "checker" | "light";

export function ImageInspectorFilePanel({
  file,
  params,
  workspaceId,
  theme,
  layout,
}: PluginFilePanelProps) {
  const { t } = useTranslation(pluginTranslations);
  const urlState = useFileUrl(file);
  const toast = useToast();
  const inspectFile = useRpc(inspectFileRpc);
  const openTarget = useRpc(openFileTargetRpc);
  const settingsState = useSettings(pluginSettings);
  const workspaceDir = useWorkspace(workspaceId, (w) => w.directory);
  const instanceId = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  const viewportTestId = `paseo-image-viewport-${instanceId}`;
  const stageTestId = `paseo-image-stage-${instanceId}`;

  const defaultBg: CanvasBg =
    settingsState.status === "ready" ? settingsState.values.defaultCanvasBackground : "checker";
  const preferredEditor =
    settingsState.status === "ready" ? settingsState.values.preferredCodeEditor : "antigravity";

  const [zoomPrefs, setZoomPrefs] = useState(() => readImageZoomPrefs());
  const [zoom, setZoom] = useState<number>(1);
  const [isFit, setIsFit] = useState<boolean>(zoomPrefs.initialZoomMode === "fit");
  const [canvasBg, setCanvasBg] = useState<CanvasBg>(defaultBg);
  const [lastReceipt, setLastReceipt] = useState<string | null>(null);
  const [measuredSize, setMeasuredSize] = useState<ImageSize | null>(null);
  const controllerRef = useRef<ZoomableImageViewportController | null>(null);

  useEffect(() => {
    return subscribeImageZoomStatus(() => {
      setZoomPrefs(readImageZoomPrefs());
    });
  }, []);

  const metaQuery = useQuery({
    queryKey: ["finder.inspectFile", workspaceId, workspaceDir, params.path, file.size],
    queryFn: () =>
      inspectFile({
        workspaceId,
        workspaceRoot: workspaceDir ?? undefined,
        path: params.path,
      }),
    staleTime: 10000,
  });

  const openMutation = useMutation({
    mutationFn: (target: OpenerTarget) =>
      openTarget({
        workspaceId,
        workspaceRoot: workspaceDir ?? undefined,
        path: params.path,
        target,
      }),
    onSuccess: (res) => {
      if (res.ok) {
        setLastReceipt(`${res.message} (${res.durationMs}ms)`);
        toast.show(res.message, { variant: "success" });
      } else {
        setLastReceipt(res.message);
        toast.error(res.message);
      }
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setLastReceipt(msg);
      toast.error(msg);
    },
  });

  const meta = metaQuery.data;
  const readyUrl = urlState.status === "ready" ? urlState.url : null;

  useEffect(() => {
    setMeasuredSize(null);
    if (!readyUrl) return;
    let active = true;
    Image.getSize(
      readyUrl,
      (w, h) => {
        if (active && w > 0 && h > 0) {
          setMeasuredSize({ width: w, height: h });
        }
      },
      () => {
        // Fallback to metadata dimensions if Image.getSize fails
      },
    );
    return () => {
      active = false;
    };
  }, [readyUrl]);

  const naturalSize: ImageSize = useMemo(() => {
    if (meta?.width && meta?.height && meta.width > 0 && meta.height > 0) {
      return { width: meta.width, height: meta.height };
    }
    if (measuredSize && measuredSize.width > 0 && measuredSize.height > 0) {
      return measuredSize;
    }
    return { width: 860, height: 540 };
  }, [measuredSize, meta?.height, meta?.width]);

  useEffect(() => {
    if (Platform.OS !== "web" || !readyUrl) return;
    return bindZoomableImageViewport({
      viewportTestId,
      stageTestId,
      naturalSize,
      initialMode: zoomPrefs.initialZoomMode,
      wheelZoomMode: zoomPrefs.wheelZoomMode,
      doubleClickMode: zoomPrefs.doubleClickMode,
      minScale: zoomPrefs.minScale,
      maxScale: zoomPrefs.maxScale,
      onStateChange: (state) => {
        setZoom(state.transform.scale);
        setIsFit(state.isFit);
      },
      onControllerReady: (ctrl) => {
        controllerRef.current = ctrl;
      },
    });
  }, [
    naturalSize,
    readyUrl,
    stageTestId,
    viewportTestId,
    zoomPrefs.doubleClickMode,
    zoomPrefs.initialZoomMode,
    zoomPrefs.maxScale,
    zoomPrefs.minScale,
    zoomPrefs.wheelZoomMode,
  ]);

  const canvasBackgroundColor = useMemo(() => {
    if (canvasBg === "light") return "#f4f4f5";
    if (canvasBg === "checker") return "#1e222a";
    return "#090a0f";
  }, [canvasBg]);

  const webCheckerStyle = useMemo(() => {
    if (Platform.OS !== "web" || canvasBg !== "checker") return null;
    return {
      backgroundColor: "#20242c",
      backgroundImage:
        "linear-gradient(45deg, rgba(255,255,255,0.06) 25%, transparent 25%), " +
        "linear-gradient(-45deg, rgba(255,255,255,0.06) 25%, transparent 25%), " +
        "linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.06) 75%), " +
        "linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.06) 75%)",
      backgroundSize: "20px 20px",
      backgroundPosition: "0 0, 0 10px, 10px -10px, -10px 0",
    } as Record<string, string>;
  }, [canvasBg]);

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
        backgroundColor: theme.colors.surface1,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      buttonGroup: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      segmented: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        backgroundColor: theme.colors.surface0,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        padding: 2,
        gap: 2,
      },
      segItem: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: 7,
        paddingVertical: 4,
        borderRadius: 4,
      },
      primaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 9,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      activeChipBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.accent,
      },
      chipBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: theme.colors.surface1,
      },
      btnText: {
        color: theme.colors.foreground,
        fontSize: 12,
      },
      mutedBtnText: {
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
        backgroundColor: theme.colors.surface0,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      metaRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      metaTag: {
        color: theme.colors.foreground,
        fontSize: 11,
        fontWeight: "600" as const,
      },
      metaDetail: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      receiptText: {
        color: theme.colors.statusSuccess,
        fontSize: 11,
      },
      viewport: {
        flex: 1,
        minHeight: 0,
        backgroundColor: canvasBackgroundColor,
        overflow: "hidden" as const,
      },
      canvasScroll: {
        flex: 1,
        backgroundColor: canvasBackgroundColor,
      },
      canvasContent: {
        flexGrow: 1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        padding: layout.compact ? 12 : 24,
      },
      errorBox: {
        flex: 1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        padding: 24,
        gap: 12,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
      },
    }),
    [theme, layout.compact, canvasBackgroundColor],
  );

  const handleSetZoom = useCallback((nextScale: number) => {
    if (Platform.OS === "web" && controllerRef.current) {
      controllerRef.current.setScale(nextScale);
    } else {
      setZoom(nextScale);
      setIsFit(false);
    }
  }, []);

  const handleStepZoom = useCallback((direction: "in" | "out") => {
    if (Platform.OS === "web" && controllerRef.current) {
      controllerRef.current.stepZoom(direction);
    } else {
      setZoom((prev) =>
        direction === "in" ? Math.min(8, prev * 1.25) : Math.max(0.1, prev * 0.8),
      );
      setIsFit(false);
    }
  }, []);

  const handleFitZoom = useCallback(() => {
    if (Platform.OS === "web" && controllerRef.current) {
      controllerRef.current.zoomToFit();
    } else {
      setZoom(1);
      setIsFit(true);
    }
  }, []);

  if (urlState.status === "loading") {
    return <Loading />;
  }

  if (urlState.status === "error") {
    return (
      <View style={styles.errorBox}>
        <Text style={styles.errorText}>{urlState.error.message}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("imagePanel.revealMissingDir")}
          onPress={() => openMutation.mutate("finder-reveal")}
          style={styles.primaryBtn}
        >
          <Icon name="FolderOpen" size={14} color={theme.colors.accentForeground} />
          <Text style={styles.primaryBtnText}>{t("imagePanel.revealMissingDir")}</Text>
        </Pressable>
      </View>
    );
  }

  const displayPercent = Math.round(zoom * 100);
  const nativeBaseW = Math.min(naturalSize.width, 1100);
  const nativeBaseH = Math.round((nativeBaseW * naturalSize.height) / Math.max(1, naturalSize.width));
  const displayW = Math.round(nativeBaseW * zoom);
  const displayH = Math.round(nativeBaseH * zoom);

  async function handleCopy(text: string, isRelative: boolean) {
    try {
      await copyText(text);
      const msg = isRelative ? t("actions.copiedRelativePath") : t("actions.copiedFilePath");
      setLastReceipt(`${msg}: ${text}`);
      toast.show(msg, { variant: "success" });
    } catch {
      toast.error(t("actions.copyFailed"));
    }
  }

  return (
    <View style={styles.root} testID="paseo-image-inspector-root">
      <View style={styles.toolbar}>
        <View style={styles.buttonGroup}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("actions.revealInFinder")}
            onPress={() => openMutation.mutate("finder-reveal")}
            disabled={openMutation.isPending}
            style={styles.primaryBtn}
          >
            <Icon name="FolderOpen" size={14} color={theme.colors.accentForeground} />
            <Text style={styles.primaryBtnText}>{t("actions.revealInFinder")}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("actions.openContainingFolder")}
            onPress={() => openMutation.mutate("finder-folder")}
            disabled={openMutation.isPending}
            style={styles.secondaryBtn}
          >
            <Icon name="Folder" size={14} color={theme.colors.foreground} />
            <Text style={styles.btnText}>{t("actions.openContainingFolder")}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("actions.openInPreview")}
            onPress={() => openMutation.mutate("system-preview")}
            disabled={openMutation.isPending}
            style={styles.secondaryBtn}
          >
            <Icon name="ExternalLink" size={14} color={theme.colors.foreground} />
            <Text style={styles.btnText}>{t("actions.openInPreview")}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              preferredEditor === "antigravity"
                ? t("actions.openInAntigravity")
                : preferredEditor === "cursor"
                  ? t("actions.openInCursor")
                  : t("actions.openInVscode")
            }
            onPress={() => openMutation.mutate(preferredEditor)}
            disabled={openMutation.isPending}
            style={styles.secondaryBtn}
          >
            <Icon name="Code" size={14} color={theme.colors.foreground} />
            <Text style={styles.btnText}>
              {preferredEditor === "antigravity"
                ? "Antigravity"
                : preferredEditor === "cursor"
                  ? "Cursor"
                  : "VS Code"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("actions.copyFilePath")}
            onPress={() => void handleCopy(meta?.absolutePath ?? params.path, false)}
            style={styles.secondaryBtn}
          >
            <Icon name="Copy" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>{t("actions.copyFilePath")}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("actions.copyRelativePath")}
            onPress={() => void handleCopy(meta?.relativePath ?? params.path, true)}
            style={styles.secondaryBtn}
          >
            <Icon name="FileText" size={13} color={theme.colors.foreground} />
            <Text style={styles.btnText}>{t("actions.copyRelativePath")}</Text>
          </Pressable>
        </View>

        <View style={styles.buttonGroup}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("imagePanel.zoomFit")}
            testID="paseo-image-zoom-fit"
            onPress={handleFitZoom}
            style={isFit ? styles.activeChipBtn : styles.chipBtn}
          >
            <Text style={isFit ? styles.btnText : styles.mutedBtnText}>
              {t("imagePanel.zoomFit")}
            </Text>
          </Pressable>

          <View style={styles.segmented}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("imagePanel.zoomOut")}
              testID="paseo-image-zoom-out"
              onPress={() => handleStepZoom("out")}
              style={styles.segItem}
            >
              <Icon name="ZoomOut" size={13} color={theme.colors.foreground} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("imagePanel.zoomFit")}
              testID="paseo-image-zoom-percent"
              onPress={handleFitZoom}
              style={styles.segItem}
            >
              <Text style={styles.btnText}>{displayPercent}%</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("imagePanel.zoomIn")}
              testID="paseo-image-zoom-in"
              onPress={() => handleStepZoom("in")}
              style={styles.segItem}
            >
              <Icon name="ZoomIn" size={13} color={theme.colors.foreground} />
            </Pressable>
          </View>

          {IMAGE_TOOLBAR_PRESETS.map((step) => {
            const active = !isFit && Math.abs(zoom - step) < 0.015;
            return (
              <Pressable
                key={step}
                accessibilityRole="button"
                accessibilityLabel={`Zoom ${Math.round(step * 100)}%`}
                testID={`paseo-image-zoom-preset-${Math.round(step * 100)}`}
                onPress={() => handleSetZoom(step)}
                style={active ? styles.activeChipBtn : styles.chipBtn}
              >
                <Text style={active ? styles.btnText : styles.mutedBtnText}>
                  {Math.round(step * 100)}%
                </Text>
              </Pressable>
            );
          })}

          {(["dark", "checker", "light"] as const).map((bg) => (
            <Pressable
              key={bg}
              accessibilityRole="button"
              accessibilityLabel={`Canvas background ${bg}`}
              onPress={() => setCanvasBg(bg)}
              style={canvasBg === bg ? styles.activeChipBtn : styles.chipBtn}
            >
              <Text style={canvasBg === bg ? styles.btnText : styles.mutedBtnText}>
                {bg === "dark"
                  ? t("imagePanel.bgDark")
                  : bg === "checker"
                    ? t("imagePanel.bgChecker")
                    : t("imagePanel.bgLight")}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      <View style={styles.metaBar}>
        <View style={styles.metaRow}>
          <Text style={styles.metaTag}>
            {meta?.width && meta?.height
              ? `${meta.width} × ${meta.height} px`
              : measuredSize
                ? `${measuredSize.width} × ${measuredSize.height} px`
                : meta?.extension?.toUpperCase() || t("imagePanel.imageFallback")}
          </Text>
          <Text style={styles.metaDetail}>
            {meta?.sizeFormatted ?? `${Math.round(file.size / 1024)} KB`}
          </Text>
          {meta?.modifiedRelative ? (
            <Text style={styles.metaDetail}>{meta.modifiedRelative}</Text>
          ) : null}
          <Text style={styles.metaDetail} numberOfLines={1}>
            {meta?.absolutePath ?? params.path}
          </Text>
        </View>
        <Text style={lastReceipt ? styles.receiptText : styles.metaDetail}>
          {lastReceipt ?? (Platform.OS === "web" ? t("imagePanel.gestureHint") : "")}
        </Text>
      </View>

      {Platform.OS === "web" ? (
        <View
          testID={viewportTestId}
          style={[styles.viewport, webCheckerStyle as object]}
        >
          <View
            testID={stageTestId}
            style={{
              width: naturalSize.width,
              height: naturalSize.height,
              flexShrink: 0,
            }}
          >
            <Image
              source={{ uri: urlState.url }}
              resizeMode="contain"
              style={{
                width: naturalSize.width,
                height: naturalSize.height,
                ...(Platform.OS === "web" ? ({ pointerEvents: "none" } as object) : {}),
              }}
              onLoad={(ev) => {
                const src = (ev?.nativeEvent as { source?: { width?: number; height?: number } } | undefined)
                  ?.source;
                if (src?.width && src?.height && src.width > 0 && src.height > 0) {
                  setMeasuredSize((prev) =>
                    prev && prev.width === src.width && prev.height === src.height
                      ? prev
                      : { width: src.width!, height: src.height! },
                  );
                }
              }}
              accessibilityLabel={params.path}
            />
          </View>
        </View>
      ) : (
        <ScrollView
          style={styles.canvasScroll}
          contentContainerStyle={styles.canvasContent}
          horizontal={zoom > 1}
        >
          <Image
            source={{ uri: urlState.url }}
            resizeMode="contain"
            style={{ width: displayW, height: displayH }}
            accessibilityLabel={params.path}
          />
        </ScrollView>
      )}
    </View>
  );
}
