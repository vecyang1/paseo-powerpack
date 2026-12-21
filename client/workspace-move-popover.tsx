import {
  type PluginButtonContentProps,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  Text,
  type TextStyle,
  View,
} from "react-native";
import {
  type PreparedProjectJumpSearchEntry,
  type ProjectJumpCandidate,
  prepareProjectJumpSearchEntry,
  quickJumpWorkspaceRpc,
  scorePreparedProjectJumpQuery,
} from "../shared/contracts";
import {
  type MoveThreadMode,
  manageMoveThreadRpc,
  normalizeMoveThreadWorkspaceId,
} from "../shared/move-thread-contracts";
import { pluginTranslations } from "./i18n";
import { updateWorkspaceMoveHeaderButtonStatus } from "./workspace-move-bridge";

const WEB_INPUT_NO_OUTLINE =
  Platform.OS === "web"
    ? ({ outlineStyle: "none", outlineWidth: 0 } as unknown as TextStyle)
    : null;

export interface WorkspaceMoveSectionProps {
  workspaceId: string;
  theme: PluginButtonContentProps["theme"];
  compact: boolean;
  onClose?: () => void;
}

export function WorkspaceMoveSection({
  workspaceId,
  theme,
  compact,
  onClose,
}: WorkspaceMoveSectionProps) {
  const { t } = useTranslation(pluginTranslations);
  const toast = useToast();
  const queryClient = useQueryClient();
  const callMoveThread = useRpc(manageMoveThreadRpc);
  const callQuickJump = useRpc(quickJumpWorkspaceRpc);

  const cleanWorkspaceId = useMemo(
    () => normalizeMoveThreadWorkspaceId(workspaceId),
    [workspaceId],
  );

  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [mode, setMode] = useState<MoveThreadMode>("project_only");
  const [includeChildren, setIncludeChildren] = useState(true);
  const [defaultsApplied, setDefaultsApplied] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [undoing, setUndoing] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setQuery("");
    setSelectedProjectId(null);
    setDefaultsApplied(false);
  }, [cleanWorkspaceId]);

  const statusQuery = useQuery({
    queryKey: ["finder.moveThread.status"],
    queryFn: () => callMoveThread({ action: "status", source: "ui" }),
    staleTime: 4_000,
  });

  const projectsQuery = useQuery({
    queryKey: ["finder.moveThread.projects"],
    queryFn: async () => {
      const res = await callQuickJump({
        action: "list",
        limit: 100,
        source: "quick-switcher",
      });
      return res.candidates ?? [];
    },
    staleTime: 5_000,
  });

  useEffect(() => {
    if (defaultsApplied || !statusQuery.data?.config) return;
    setMode(statusQuery.data.config.defaultMode);
    setIncludeChildren(statusQuery.data.config.includeChildWorkspacesByDefault);
    setDefaultsApplied(true);
  }, [defaultsApplied, statusQuery.data?.config]);

  const candidates = useMemo<ProjectJumpCandidate[]>(
    () => projectsQuery.data ?? [],
    [projectsQuery.data],
  );

  const currentProject = useMemo<ProjectJumpCandidate | null>(() => {
    if (!cleanWorkspaceId) return null;
    return (
      candidates.find((cand) =>
        Array.isArray(cand.workspaceIds)
          ? cand.workspaceIds.some(
              (id) => normalizeMoveThreadWorkspaceId(id) === cleanWorkspaceId,
            )
          : false,
      ) ?? null
    );
  }, [candidates, cleanWorkspaceId]);

  const preparedEntries = useMemo<
    Array<{ candidate: ProjectJumpCandidate; entry: PreparedProjectJumpSearchEntry }>
  >(
    () =>
      candidates.map((cand) => ({
        candidate: cand,
        entry: prepareProjectJumpSearchEntry(cand),
      })),
    [candidates],
  );

  const filteredCandidates = useMemo<ProjectJumpCandidate[]>(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      return candidates.slice().sort((a, b) => {
        const aCurrent = currentProject?.projectId === a.projectId ? 1 : 0;
        const bCurrent = currentProject?.projectId === b.projectId ? 1 : 0;
        if (aCurrent !== bCurrent) return aCurrent - bCurrent;
        return a.projectName.localeCompare(b.projectName);
      });
    }
    const scored: Array<{ candidate: ProjectJumpCandidate; score: number }> = [];
    preparedEntries.forEach(({ candidate, entry }) => {
      const sc = scorePreparedProjectJumpQuery(entry, trimmed);
      if (sc > 0) {
        scored.push({ candidate, score: sc });
      }
    });
    scored.sort((a, b) => b.score - a.score || a.candidate.projectName.localeCompare(b.candidate.projectName));
    return scored.map((item) => item.candidate);
  }, [candidates, currentProject?.projectId, preparedEntries, query]);

  const formatThreadCountLabel = (count: number): string => {
    if (count <= 0) return t("movePopover.emptyThreads");
    if (count === 1) return t("movePopover.singleThread");
    return t("movePopover.threadsCount", { count });
  };

  const selectedCandidate = useMemo<ProjectJumpCandidate | null>(() => {
    if (!selectedProjectId) return null;
    return candidates.find((c) => c.projectId === selectedProjectId) ?? null;
  }, [candidates, selectedProjectId]);

  const bridgeActive = statusQuery.data?.bridgeActive === true;
  const statusLoaded = Boolean(statusQuery.data);
  const latestUndoableEntry = useMemo(() => {
    const targetId = statusQuery.data?.latestUndoableEntryId;
    if (!targetId) return null;
    return (
      statusQuery.data?.recentEntries.find((entry) => entry.id === targetId) ?? null
    );
  }, [statusQuery.data?.latestUndoableEntryId, statusQuery.data?.recentEntries]);

  const canRunDryRun = Boolean(
    bridgeActive &&
      cleanWorkspaceId &&
      selectedProjectId &&
      selectedProjectId !== currentProject?.projectId,
  );

  const dryRunQuery = useQuery({
    queryKey: [
      "finder.moveThread.dryRun",
      cleanWorkspaceId,
      selectedProjectId,
      mode,
      includeChildren,
    ],
    enabled: canRunDryRun,
    queryFn: () =>
      callMoveThread({
        action: "dry_run",
        workspaceId: cleanWorkspaceId,
        targetProjectId: selectedProjectId ?? undefined,
        mode,
        includeChildWorkspaces: includeChildren,
        source: "ui",
      }),
    staleTime: 2_000,
  });

  const dryRunResult = dryRunQuery.data?.dryRun ?? null;
  const blockers = dryRunQuery.data?.blockers ?? dryRunResult?.blockers ?? [];
  const warnings = dryRunQuery.data?.warnings ?? dryRunResult?.warnings ?? [];
  const childCount = dryRunResult?.childWorkspaces.length ?? 0;
  const canConfirmMove = Boolean(
    canRunDryRun &&
      !submitting &&
      !undoing &&
      !dryRunQuery.isFetching &&
      dryRunResult?.canMove === true &&
      blockers.length === 0,
  );

  const handleConfirmMove = async () => {
    if (!canConfirmMove || !selectedProjectId || !selectedCandidate) return;
    setSubmitting(true);
    try {
      const res = await callMoveThread({
        action: "move",
        workspaceId: cleanWorkspaceId,
        targetProjectId: selectedProjectId,
        mode,
        includeChildWorkspaces: includeChildren,
        source: "ui",
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        const errMsg = res.error || res.message || t("movePopover.moveFailed");
        updateWorkspaceMoveHeaderButtonStatus({ lastActionSummary: `Error: ${errMsg}` });
        toast.error(errMsg);
        return;
      }
      const targetName =
        res.moveResult?.toProjectName || selectedCandidate.projectName || selectedProjectId;
      const summary = t("movePopover.movedToast", { project: targetName });
      updateWorkspaceMoveHeaderButtonStatus({ lastActionSummary: summary });
      toast.show(summary, { variant: "success" });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["finder.moveThread.status"] }),
        queryClient.invalidateQueries({ queryKey: ["finder.moveThread.projects"] }),
        queryClient.invalidateQueries({ queryKey: ["finder.moveThread.dryRun"] }),
      ]);
      onClose?.();
    } catch (err) {
      if (!mountedRef.current) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      updateWorkspaceMoveHeaderButtonStatus({ lastActionSummary: `Error: ${errMsg}` });
      toast.error(errMsg);
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleUndoLast = async () => {
    if (!latestUndoableEntry || undoing || submitting) return;
    setUndoing(true);
    try {
      const res = await callMoveThread({
        action: "undo",
        entryId: latestUndoableEntry.id,
        source: "ui",
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        const errMsg = res.error || res.message || t("movePopover.undoFailed");
        updateWorkspaceMoveHeaderButtonStatus({ lastActionSummary: `Error: ${errMsg}` });
        toast.error(errMsg);
        return;
      }
      const restoredName =
        res.undoResult?.restoredProjectId ||
        latestUndoableEntry.fromProjectName ||
        t("movePopover.previousProject");
      const summary = t("movePopover.undoneToast", { project: restoredName });
      updateWorkspaceMoveHeaderButtonStatus({ lastActionSummary: summary });
      toast.show(summary, { variant: "success" });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["finder.moveThread.status"] }),
        queryClient.invalidateQueries({ queryKey: ["finder.moveThread.projects"] }),
        queryClient.invalidateQueries({ queryKey: ["finder.moveThread.dryRun"] }),
      ]);
    } catch (err) {
      if (!mountedRef.current) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      toast.error(errMsg);
    } finally {
      if (mountedRef.current) {
        setUndoing(false);
      }
    }
  };

  const styles = useMemo(() => {
    const rowHeight = compact ? 44 : 38;
    const bodyFontSize = compact ? 15 : 13;
    const secondaryFontSize = compact ? 12 : 11;

    return {
      container: {
        width: compact ? ("100%" as const) : 340,
        backgroundColor: theme.colors.surface0,
        paddingHorizontal: compact ? 16 : 12,
        paddingTop: compact ? 8 : 10,
        paddingBottom: 16,
        gap: compact ? 10 : 8,
      },
      headerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        minHeight: compact ? 32 : 26,
      },
      headerTitleGroup: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flex: 1,
      },
      headerTitle: {
        color: theme.colors.foreground,
        fontSize: compact ? 14 : 12,
        fontWeight: "600" as const,
      },
      currentPill: {
        backgroundColor: theme.colors.surface2,
        borderRadius: 6,
        paddingHorizontal: 8,
        paddingVertical: 3,
        maxWidth: 160,
      },
      currentPillText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
        fontWeight: "500" as const,
      },
      noticeBox: {
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 4,
      },
      noticeText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
        lineHeight: secondaryFontSize + 5,
      },
      blockerText: {
        color: theme.colors.foreground,
        fontSize: secondaryFontSize,
        fontWeight: "500" as const,
        lineHeight: secondaryFontSize + 5,
      },
      modeRow: {
        flexDirection: "row" as const,
        gap: 6,
      },
      modeBtn: {
        flex: 1,
        minHeight: compact ? 40 : 32,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        paddingHorizontal: 8,
      },
      modeBtnActive: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      modeBtnText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize + 1,
        fontWeight: "500" as const,
      },
      modeBtnTextActive: {
        color: theme.colors.foreground,
        fontWeight: "600" as const,
      },
      searchWrapper: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: searchFocused ? theme.colors.accent : theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        minHeight: compact ? 42 : 34,
        gap: 6,
      },
      searchInput: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: bodyFontSize,
        borderWidth: 0,
        backgroundColor: "transparent",
        paddingHorizontal: 0,
        paddingVertical: compact ? 8 : 5,
      },
      clearBtn: {
        minWidth: 28,
        minHeight: 28,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderRadius: 6,
      },
      listScroll: {
        maxHeight: compact ? 280 : 240,
        flexShrink: 1,
      },
      listContent: {
        gap: 2,
        paddingBottom: 2,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        minHeight: rowHeight,
        paddingHorizontal: 10,
        paddingVertical: compact ? 6 : 4,
        borderRadius: 8,
        gap: 10,
      },
      rowSelected: {
        backgroundColor: theme.colors.surface2,
      },
      rowPressed: {
        backgroundColor: theme.colors.surface1,
      },
      rowDisabled: {
        opacity: 0.55,
      },
      rowBody: {
        flex: 1,
        minWidth: 0,
        gap: 1,
      },
      rowTitle: {
        color: theme.colors.foreground,
        fontSize: bodyFontSize,
        fontWeight: "500" as const,
      },
      rowSub: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
      },
      badgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
        fontWeight: "500" as const,
      },
      childToggle: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        minHeight: compact ? 40 : 32,
        paddingHorizontal: 8,
        gap: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
      },
      childToggleText: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: secondaryFontSize + 1,
      },
      footerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      primaryBtn: {
        flex: 1,
        minHeight: compact ? 44 : 36,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: 12,
      },
      primaryBtnDisabled: {
        opacity: 0.45,
      },
      primaryBtnText: {
        color: theme.colors.surface0,
        fontSize: bodyFontSize,
        fontWeight: "600" as const,
      },
      undoBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      undoBarText: {
        flex: 1,
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
      },
      undoBtn: {
        minHeight: compact ? 36 : 28,
        paddingHorizontal: 10,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      undoBtnText: {
        color: theme.colors.foreground,
        fontSize: secondaryFontSize + 1,
        fontWeight: "600" as const,
      },
      emptyState: {
        paddingVertical: 20,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 8,
      },
      emptyText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize + 1,
        textAlign: "center" as const,
      },
      retryBtn: {
        minHeight: 36,
        paddingHorizontal: 14,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        justifyContent: "center" as const,
      },
      retryBtnText: {
        color: theme.colors.foreground,
        fontSize: secondaryFontSize + 1,
        fontWeight: "500" as const,
      },
    };
  }, [compact, searchFocused, theme]);

  return (
    <View style={styles.container}>
      <View style={styles.headerRow}>
        <View style={styles.headerTitleGroup}>
          <Icon name="FolderInput" size={16} color={theme.colors.foregroundMuted} />
          <Text style={styles.headerTitle}>{t("movePopover.title")}</Text>
        </View>
        {currentProject ? (
          <View style={styles.currentPill}>
            <Text style={styles.currentPillText} numberOfLines={1}>
              {currentProject.projectName}
            </Text>
          </View>
        ) : null}
      </View>

      {statusLoaded && !bridgeActive ? (
        <View style={styles.noticeBox}>
          <Text style={styles.blockerText}>{t("movePopover.bridgeInactiveTitle")}</Text>
          <Text style={styles.noticeText}>
            {statusQuery.data?.error || t("movePopover.bridgeInactiveHint")}
          </Text>
        </View>
      ) : null}

      <View style={styles.modeRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: mode === "project_only" }}
          onPress={() => setMode("project_only")}
          style={[styles.modeBtn, mode === "project_only" ? styles.modeBtnActive : null]}
        >
          <Text
            style={[
              styles.modeBtnText,
              mode === "project_only" ? styles.modeBtnTextActive : null,
            ]}
            numberOfLines={1}
          >
            {t("movePopover.modeKeepFolder")}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: mode === "move_cwd" }}
          onPress={() => setMode("move_cwd")}
          style={[styles.modeBtn, mode === "move_cwd" ? styles.modeBtnActive : null]}
        >
          <Text
            style={[
              styles.modeBtnText,
              mode === "move_cwd" ? styles.modeBtnTextActive : null,
            ]}
            numberOfLines={1}
          >
            {t("movePopover.modeMoveFolder")}
          </Text>
        </Pressable>
      </View>

      <View style={styles.searchWrapper}>
        <Icon name="Search" size={15} color={theme.colors.foregroundMuted} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={t("movePopover.searchPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => setSearchFocused(false)}
          style={[styles.searchInput, WEB_INPUT_NO_OUTLINE]}
        />
        {query.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("labels.clearSearch")}
            onPress={() => setQuery("")}
            style={styles.clearBtn}
          >
            <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      {projectsQuery.isLoading ? (
        <View style={styles.emptyState}>
          <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          <Text style={styles.emptyText}>{t("movePopover.loadingProjects")}</Text>
        </View>
      ) : projectsQuery.isError ? (
        <View style={styles.emptyState}>
          <Text style={styles.emptyText}>{t("movePopover.loadFailed")}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void projectsQuery.refetch();
              void statusQuery.refetch();
            }}
            style={styles.retryBtn}
          >
            <Text style={styles.retryBtnText}>{t("labels.retry")}</Text>
          </Pressable>
        </View>
      ) : (
        <ScrollView style={styles.listScroll} contentContainerStyle={styles.listContent}>
          {filteredCandidates.length === 0 ? (
            <View style={styles.emptyState}>
              <Text style={styles.emptyText}>{t("movePopover.emptyList")}</Text>
            </View>
          ) : (
            filteredCandidates.map((cand) => {
              const isCurrent = currentProject?.projectId === cand.projectId;
              const isSelected = selectedProjectId === cand.projectId && !isCurrent;
              return (
                <Pressable
                  key={cand.projectId}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isSelected, disabled: isCurrent }}
                  disabled={isCurrent}
                  onPress={() => setSelectedProjectId(cand.projectId)}
                  style={({ pressed }) => [
                    styles.row,
                    isSelected ? styles.rowSelected : null,
                    pressed && !isCurrent ? styles.rowPressed : null,
                    isCurrent ? styles.rowDisabled : null,
                  ]}
                >
                  <Icon
                    name="Folder"
                    size={16}
                    color={isSelected ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <View style={styles.rowBody}>
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      {cand.projectName}
                    </Text>
                    <Text style={styles.rowSub} numberOfLines={1}>
                      {cand.shortPath || cand.projectRootPath}
                    </Text>
                  </View>
                  <Text style={styles.badgeText} numberOfLines={1}>
                    {isCurrent
                      ? t("movePopover.currentBadge")
                      : formatThreadCountLabel(cand.activeWorkspaceCount)}
                  </Text>
                  {isSelected ? (
                    <Icon name="Check" size={16} color={theme.colors.accent} />
                  ) : null}
                </Pressable>
              );
            })
          )}
        </ScrollView>
      )}

      {selectedCandidate && bridgeActive ? (
        <View style={styles.noticeBox}>
          {dryRunQuery.isFetching ? (
            <Text style={styles.noticeText}>{t("movePopover.probing")}</Text>
          ) : blockers.length > 0 ? (
            blockers.map((issue) => (
              <Text key={issue.code} style={styles.blockerText}>
                {issue.message}
              </Text>
            ))
          ) : warnings.length > 0 ? (
            warnings.map((issue) => (
              <Text key={issue.code} style={styles.noticeText}>
                {issue.message}
              </Text>
            ))
          ) : (
            <Text style={styles.noticeText}>
              {mode === "move_cwd"
                ? t("movePopover.readyMove")
                : t("movePopover.readyKeep")}
            </Text>
          )}
        </View>
      ) : null}

      {childCount > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ checked: includeChildren }}
          onPress={() => setIncludeChildren((prev) => !prev)}
          style={styles.childToggle}
        >
          <Icon
            name={includeChildren ? "SquareCheck" : "Square"}
            size={16}
            color={includeChildren ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text style={styles.childToggleText}>
            {t("movePopover.cascadeChildren", { count: childCount })}
          </Text>
        </Pressable>
      ) : null}

      <View style={styles.footerRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: !canConfirmMove }}
          disabled={!canConfirmMove}
          onPress={() => {
            void handleConfirmMove();
          }}
          style={[styles.primaryBtn, !canConfirmMove ? styles.primaryBtnDisabled : null]}
        >
          <Text style={styles.primaryBtnText} numberOfLines={1}>
            {submitting
              ? t("movePopover.moving")
              : selectedCandidate
                ? t("movePopover.confirmMoveTo", { project: selectedCandidate.projectName })
                : t("movePopover.selectTargetBtn")}
          </Text>
        </Pressable>
      </View>

      {latestUndoableEntry ? (
        <View style={styles.undoBar}>
          <Text style={styles.undoBarText} numberOfLines={1}>
            {t("movePopover.lastMoveSummary", {
              project: latestUndoableEntry.toProjectName || latestUndoableEntry.toProjectId || "",
            })}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={undoing || submitting}
            onPress={() => {
              void handleUndoLast();
            }}
            style={styles.undoBtn}
          >
            <Text style={styles.undoBtnText}>
              {undoing ? t("movePopover.undoing") : t("movePopover.undoBtn")}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export function WorkspaceMovePopover({
  workspaceId,
  theme,
  layout,
  close,
}: PluginButtonContentProps) {
  return (
    <WorkspaceMoveSection
      workspaceId={workspaceId}
      theme={theme}
      compact={layout.compact}
      onClose={close}
    />
  );
}
