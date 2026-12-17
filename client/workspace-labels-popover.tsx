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
  WORKSPACE_LABEL_COLORS,
  type WorkspaceLabelColor,
  type WorkspaceLabelEntry,
  manageWorkspaceLabelsRpc,
} from "../shared/contracts";
import {
  type WorkspaceLabelOptimisticMutation,
  type WorkspaceLabelsState,
  applyOptimisticLabelMutation,
  canCreateWorkspaceLabel,
  createWorkspaceLabelSerialQueue,
  filterAndSortWorkspaceLabels,
  inferThemeColorScheme,
  resolveWorkspaceLabelDotColor,
} from "../shared/workspace-labels";
import { pluginTranslations } from "./i18n";
import { publishWorkspaceAssignedLabels } from "./workspace-labels-bridge";

const labelMutationQueue = createWorkspaceLabelSerialQueue();

const SWATCH_ROWS: readonly (readonly WorkspaceLabelColor[])[] = [
  WORKSPACE_LABEL_COLORS.slice(0, 5),
  WORKSPACE_LABEL_COLORS.slice(5, 10),
];

const LABEL_COLOR_I18N_KEY = {
  violet: "labels.colorViolet",
  sky: "labels.colorSky",
  emerald: "labels.colorEmerald",
  orange: "labels.colorOrange",
  pink: "labels.colorPink",
  indigo: "labels.colorIndigo",
  teal: "labels.colorTeal",
  red: "labels.colorRed",
  amber: "labels.colorAmber",
  blue: "labels.colorBlue",
} as const satisfies Record<WorkspaceLabelColor, string>;

const WEB_INPUT_NO_OUTLINE =
  Platform.OS === "web"
    ? ({ outlineStyle: "none", outlineWidth: 0 } as unknown as TextStyle)
    : null;

interface LabelsRpcPayload {
  ok: boolean;
  workspaceId: string;
  workspaceTitle: string;
  assignedLabels: string[];
  catalog: WorkspaceLabelEntry[];
  message: string;
  durationMs: number;
}

export interface WorkspaceLabelsSectionProps {
  workspaceId: string;
  theme: PluginButtonContentProps["theme"];
  compact: boolean;
  variant: "sheet" | "embedded";
  onClose?: () => void;
}

export function WorkspaceLabelsSection({
  workspaceId,
  theme,
  compact,
  variant,
}: WorkspaceLabelsSectionProps) {
  const { t } = useTranslation(pluginTranslations);
  const toast = useToast();
  const queryClient = useQueryClient();
  const manageLabels = useRpc(manageWorkspaceLabelsRpc);

  const [query, setQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [selectedColor, setSelectedColor] = useState<WorkspaceLabelColor>("violet");
  const [optimisticState, setOptimisticState] = useState<WorkspaceLabelsState | null>(null);
  const [manageMode, setManageMode] = useState(false);
  const [pendingDeleteName, setPendingDeleteName] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeWorkspaceIdRef = useRef(workspaceId);
  activeWorkspaceIdRef.current = workspaceId;

  const serverStateRef = useRef<WorkspaceLabelsState | null>(null);
  const lastBroadcastSigRef = useRef<string | null>(null);
  const latestStateRef = useRef<WorkspaceLabelsState>({
    catalog: [],
    assignedLabels: [],
  });
  const deletingKeysRef = useRef<Set<string>>(new Set());
  const creatingKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    latestStateRef.current = { catalog: [], assignedLabels: [] };
    serverStateRef.current = null;
    lastBroadcastSigRef.current = null;
    deletingKeysRef.current.clear();
    creatingKeysRef.current.clear();
    setOptimisticState(null);
    setManageMode(false);
    setPendingDeleteName(null);
    setQuery("");
  }, [workspaceId]);

  const labelsQuery = useQuery({
    queryKey: ["finder.manageWorkspaceLabels", workspaceId],
    queryFn: async () => {
      const res = await manageLabels({
        action: "inspect",
        workspaceId,
      });
      if (!res.ok) {
        throw new Error(res.message || t("labels.loadFailed"));
      }
      return res;
    },
    staleTime: 3000,
  });

  const serverState = useMemo<WorkspaceLabelsState | null>(() => {
    if (!labelsQuery.data || !labelsQuery.data.ok) return null;
    return {
      catalog: labelsQuery.data.catalog,
      assignedLabels: labelsQuery.data.assignedLabels,
    };
  }, [labelsQuery.data]);

  serverStateRef.current = serverState;

  const activeState = optimisticState ?? serverState;

  useEffect(() => {
    if (activeState) {
      latestStateRef.current = activeState;
    }
  }, [activeState]);

  useEffect(() => {
    const data = labelsQuery.data;
    if (!data || !data.ok || labelMutationQueue.getInFlightCount(workspaceId) > 0) return;
    const sig = `${data.workspaceId || workspaceId}|${data.assignedLabels.join("\0")}|${data.catalog.length}`;
    if (sig === lastBroadcastSigRef.current) return;
    lastBroadcastSigRef.current = sig;
    publishWorkspaceAssignedLabels({
      workspaceId: data.workspaceId || workspaceId,
      assignedLabels: data.assignedLabels,
      catalog: data.catalog,
    });
  }, [labelsQuery.data, workspaceId]);

  const colorScheme = useMemo(
    () => inferThemeColorScheme(theme.colors.surface0),
    [theme.colors.surface0],
  );

  const catalog = activeState?.catalog ?? [];
  const assignedLabels = activeState?.assignedLabels ?? [];
  const hasAnyLabels = catalog.length > 0 || assignedLabels.length > 0;

  useEffect(() => {
    if (manageMode && !hasAnyLabels) {
      setManageMode(false);
      setPendingDeleteName(null);
    }
  }, [manageMode, hasAnyLabels]);

  const visibleLabels = useMemo(
    () => filterAndSortWorkspaceLabels(catalog, assignedLabels, query),
    [catalog, assignedLabels, query],
  );

  const createCheck = useMemo(
    () => canCreateWorkspaceLabel(catalog, query),
    [catalog, query],
  );

  const styles = useMemo(() => {
    const isSheet = variant === "sheet";
    const rowHeight = compact ? 44 : 36;
    const bodyFontSize = compact ? 15 : 13;
    const secondaryFontSize = compact ? 13 : 12;

    return {
      container: {
        width: isSheet && !compact ? 300 : ("100%" as const),
        backgroundColor: isSheet ? theme.colors.surface0 : "transparent",
        paddingHorizontal: isSheet ? (compact ? 16 : 12) : 0,
        paddingTop: isSheet ? (compact ? 8 : 10) : 0,
        paddingBottom: isSheet ? 16 : 0,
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
        fontSize: 12,
        fontWeight: "600" as const,
      },
      countText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
      },
      manageBtn: {
        paddingHorizontal: 10,
        minHeight: compact ? 36 : 28,
        justifyContent: "center" as const,
        borderRadius: 6,
      },
      manageBtnText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
        fontWeight: "500" as const,
      },
      manageBtnTextActive: {
        color: theme.colors.accent,
        fontSize: secondaryFontSize,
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
      createCard: {
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        gap: 10,
      },
      createActionBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        minHeight: rowHeight,
        paddingHorizontal: 8,
        borderRadius: 6,
      },
      createActionText: {
        color: theme.colors.foreground,
        fontSize: bodyFontSize,
        fontWeight: "500" as const,
        flex: 1,
      },
      swatchGrid: {
        gap: 10,
        paddingHorizontal: 6,
        paddingVertical: 2,
      },
      swatchRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
      },
      listScroll: {
        maxHeight: isSheet ? (compact ? 360 : 300) : 120,
        flexShrink: 1,
      },
      listContent: {
        gap: 2,
        paddingBottom: isSheet ? 4 : 0,
      },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        minHeight: rowHeight,
        paddingHorizontal: 12,
        borderRadius: 8,
        gap: 10,
      },
      rowSelected: {
        backgroundColor: theme.colors.surface1,
      },
      rowPressed: {
        backgroundColor: theme.colors.surface2,
      },
      rowMain: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      dot: {
        width: 10,
        height: 10,
        borderRadius: 5,
      },
      rowLabel: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: bodyFontSize,
      },
      confirmGroup: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
      },
      confirmDeleteBtn: {
        paddingHorizontal: 10,
        minHeight: compact ? 34 : 28,
        justifyContent: "center" as const,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
      },
      confirmDeleteText: {
        color: theme.colors.statusDanger,
        fontSize: secondaryFontSize,
        fontWeight: "600" as const,
      },
      confirmCancelBtn: {
        paddingHorizontal: 10,
        minHeight: compact ? 34 : 28,
        justifyContent: "center" as const,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      confirmCancelText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
      },
      trashBtn: {
        minWidth: compact ? 36 : 30,
        minHeight: compact ? 36 : 30,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderRadius: 6,
      },
      loadingBox: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        paddingHorizontal: 12,
        paddingTop: 14,
        paddingBottom: 16,
      },
      emptyBox: {
        paddingHorizontal: 12,
        paddingVertical: 14,
        gap: 8,
      },
      emptyText: {
        color: theme.colors.foregroundMuted,
        fontSize: secondaryFontSize,
      },
      retryBtn: {
        alignSelf: "flex-start" as const,
        paddingHorizontal: 12,
        minHeight: compact ? 36 : 30,
        justifyContent: "center" as const,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      retryBtnText: {
        color: theme.colors.foreground,
        fontSize: secondaryFontSize,
        fontWeight: "500" as const,
      },
    };
  }, [compact, searchFocused, theme, variant]);

  const executeMutation = (
    mutation: WorkspaceLabelOptimisticMutation,
    options?: { isNewCreate?: boolean },
  ) => {
    const targetWorkspaceId = workspaceId;
    const normalizedKey = mutation.labelName.trim().toLowerCase();
    if (!normalizedKey) return;

    if (mutation.action === "delete") {
      if (deletingKeysRef.current.has(normalizedKey)) return;
      deletingKeysRef.current.add(normalizedKey);
    }
    if (options?.isNewCreate) {
      if (creatingKeysRef.current.has(normalizedKey)) return;
      creatingKeysRef.current.add(normalizedKey);
    }

    const base = latestStateRef.current;
    const optimisticNext = applyOptimisticLabelMutation(base, mutation);
    latestStateRef.current = optimisticNext;
    setOptimisticState(optimisticNext);

    if (options?.isNewCreate) {
      setQuery("");
    }
    if (mutation.action === "delete") {
      setPendingDeleteName(null);
    }

    void labelMutationQueue
      .enqueue(targetWorkspaceId, async () => {
        return manageLabels({
          action: mutation.action,
          workspaceId: targetWorkspaceId,
          labelName: mutation.labelName,
          color: mutation.action === "assign" ? mutation.color : undefined,
        });
      })
      .then((res) => {
        if (!res.ok) {
          throw new Error(res.message || t("labels.updateFailedToast"));
        }

        const resolvedWsId = res.workspaceId || targetWorkspaceId;
        const authoritative: WorkspaceLabelsState = {
          catalog: res.catalog,
          assignedLabels: res.assignedLabels,
        };

        queryClient.setQueryData(
          ["finder.manageWorkspaceLabels", targetWorkspaceId],
          (prev: LabelsRpcPayload | undefined) => ({
            ...(prev ?? res),
            ...res,
            workspaceId: resolvedWsId,
            assignedLabels: res.assignedLabels,
            catalog: res.catalog,
          }),
        );

        if (options?.isNewCreate || mutation.action === "delete") {
          void queryClient.invalidateQueries({
            queryKey: ["finder.manageWorkspaceLabels"],
          });
        }

        publishWorkspaceAssignedLabels({
          workspaceId: resolvedWsId,
          assignedLabels: res.assignedLabels,
          catalog: res.catalog,
        });

        const isStillActive =
          mountedRef.current && activeWorkspaceIdRef.current === targetWorkspaceId;
        if (isStillActive) {
          lastBroadcastSigRef.current = `${resolvedWsId}|${res.assignedLabels.join("\0")}|${res.catalog.length}`;
          serverStateRef.current = authoritative;
          if (labelMutationQueue.getInFlightCount(targetWorkspaceId) === 0) {
            latestStateRef.current = authoritative;
            setOptimisticState(null);
          }
        }

        if (options?.isNewCreate) {
          toast.show(`${t("labels.createdToast")}: ${mutation.labelName}`, {
            variant: "success",
          });
        } else if (mutation.action === "delete") {
          toast.show(`${t("labels.deletedToast")}: ${mutation.labelName}`, {
            variant: "success",
          });
        }
      })
      .catch((err) => {
        const message =
          err instanceof Error ? err.message : t("labels.updateFailedToast");
        toast.error(message);

        const isStillActive =
          mountedRef.current && activeWorkspaceIdRef.current === targetWorkspaceId;
        if (isStillActive && labelMutationQueue.getInFlightCount(targetWorkspaceId) === 0) {
          latestStateRef.current = serverStateRef.current ?? {
            catalog: [],
            assignedLabels: [],
          };
          setOptimisticState(null);
          void labelsQuery.refetch();
        }
      })
      .finally(() => {
        if (mutation.action === "delete") {
          deletingKeysRef.current.delete(normalizedKey);
        }
        if (options?.isNewCreate) {
          creatingKeysRef.current.delete(normalizedKey);
        }
      });
  };

  const handleToggleEntry = (entry: WorkspaceLabelEntry & { assigned: boolean }) => {
    const nextAction = entry.assigned ? "unassign" : "assign";
    executeMutation({
      action: nextAction,
      labelName: entry.name,
      color: entry.color,
    });
  };

  const handleCreateAndAssign = () => {
    const trimmed = query.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (creatingKeysRef.current.has(key)) return;
    const alreadyExists = latestStateRef.current.catalog.some(
      (entry) => entry.name.trim().toLowerCase() === key,
    );
    if (alreadyExists) return;
    executeMutation(
      {
        action: "assign",
        labelName: trimmed,
        color: selectedColor,
      },
      { isNewCreate: true },
    );
  };

  const handleSubmitSearch = () => {
    if (createCheck.canCreate) {
      handleCreateAndAssign();
      return;
    }
    if (!manageMode && visibleLabels.length === 1 && visibleLabels[0]) {
      handleToggleEntry(visibleLabels[0]);
    }
  };

  const selectedSummaryText =
    assignedLabels.length > 0
      ? t("labels.selectedCount", { count: assignedLabels.length })
      : t("labels.noneSelected");

  return (
    <View style={styles.container}>
      <View style={styles.headerRow}>
        <View style={styles.headerTitleGroup}>
          {variant === "embedded" ? (
            <>
              <Text style={styles.headerTitle}>{t("labels.sectionTitle")}</Text>
              {assignedLabels.length > 0 ? (
                <Text style={styles.countText}>
                  {t("labels.selectedCount", { count: assignedLabels.length })}
                </Text>
              ) : null}
            </>
          ) : (
            <Text style={styles.countText}>{selectedSummaryText}</Text>
          )}
        </View>
        {hasAnyLabels || manageMode ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={manageMode ? t("labels.done") : t("labels.manage")}
            hitSlop={6}
            onPress={() => {
              setManageMode((prev) => !prev);
              setPendingDeleteName(null);
            }}
            style={styles.manageBtn}
          >
            <Text style={manageMode ? styles.manageBtnTextActive : styles.manageBtnText}>
              {manageMode ? t("labels.done") : t("labels.manage")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.searchWrapper}>
        <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => setSearchFocused(false)}
          placeholder={t("labels.searchOrCreatePlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          returnKeyType="done"
          autoCapitalize="none"
          autoCorrect={false}
          onSubmitEditing={handleSubmitSearch}
          style={[styles.searchInput, WEB_INPUT_NO_OUTLINE]}
        />
        {query.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("labels.clearSearch")}
            hitSlop={6}
            onPress={() => setQuery("")}
            style={styles.clearBtn}
          >
            <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      {createCheck.canCreate ? (
        <View style={styles.createCard}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("labels.createAction", { name: createCheck.trimmed })}
            onPress={handleCreateAndAssign}
            style={({ pressed }) => [
              styles.createActionBtn,
              pressed ? styles.rowPressed : null,
            ]}
          >
            <View
              style={[
                styles.dot,
                { backgroundColor: resolveWorkspaceLabelDotColor(selectedColor, colorScheme) },
              ]}
            />
            <Icon name="Plus" size={14} color={theme.colors.foreground} />
            <Text style={styles.createActionText} numberOfLines={1}>
              {t("labels.createAction", { name: createCheck.trimmed })}
            </Text>
          </Pressable>

          <View style={styles.swatchGrid}>
            {SWATCH_ROWS.map((rowColors, rowIndex) => (
              <View key={rowIndex} style={styles.swatchRow}>
                {rowColors.map((color) => {
                  const isSelected = selectedColor === color;
                  const localizedColor = t(LABEL_COLOR_I18N_KEY[color]);
                  return (
                    <Pressable
                      key={color}
                      accessibilityRole="button"
                      accessibilityLabel={t("labels.colorChoice", { color: localizedColor })}
                      accessibilityState={{ selected: isSelected }}
                      hitSlop={6}
                      onPress={() => setSelectedColor(color)}
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 12,
                        backgroundColor: resolveWorkspaceLabelDotColor(color, colorScheme),
                        borderWidth: isSelected ? 2 : 0,
                        borderColor: theme.colors.foreground,
                      }}
                    />
                  );
                })}
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {labelsQuery.isLoading && !activeState ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          <Text style={styles.emptyText}>{t("labels.loading")}</Text>
        </View>
      ) : labelsQuery.isError && !activeState ? (
        <View style={styles.emptyBox}>
          <Text style={styles.emptyText}>
            {labelsQuery.error instanceof Error && labelsQuery.error.message
              ? labelsQuery.error.message
              : t("labels.loadFailed")}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("labels.retry")}
            onPress={() => void labelsQuery.refetch()}
            style={styles.retryBtn}
          >
            <Text style={styles.retryBtnText}>{t("labels.retry")}</Text>
          </Pressable>
        </View>
      ) : (
        <ScrollView
          style={styles.listScroll}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          {visibleLabels.length === 0 ? (
            <View style={styles.emptyBox}>
              <Text style={styles.emptyText}>
                {query.trim() ? t("labels.noMatches") : t("labels.emptyCatalog")}
              </Text>
            </View>
          ) : (
            visibleLabels.map((entry) => {
              const dotColor = resolveWorkspaceLabelDotColor(entry.color, colorScheme);
              const isPendingDelete = manageMode && pendingDeleteName === entry.name;

              if (manageMode) {
                return (
                  <View
                    key={entry.name}
                    style={[styles.row, entry.assigned ? styles.rowSelected : null]}
                  >
                    <View style={styles.rowMain}>
                      <View style={[styles.dot, { backgroundColor: dotColor }]} />
                      <Text style={styles.rowLabel} numberOfLines={1}>
                        {entry.name}
                      </Text>
                    </View>
                    {isPendingDelete ? (
                      <View style={styles.confirmGroup}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`${t("labels.deleteConfirm")} ${entry.name}`}
                          hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                          onPress={() =>
                            executeMutation({
                              action: "delete",
                              labelName: entry.name,
                            })
                          }
                          style={styles.confirmDeleteBtn}
                        >
                          <Text style={styles.confirmDeleteText}>
                            {t("labels.deleteConfirm")}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("labels.cancel")}
                          hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                          onPress={() => setPendingDeleteName(null)}
                          style={styles.confirmCancelBtn}
                        >
                          <Text style={styles.confirmCancelText}>
                            {t("labels.cancel")}
                          </Text>
                        </Pressable>
                      </View>
                    ) : (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`${t("labels.deleteLabel")}: ${entry.name}`}
                        hitSlop={6}
                        onPress={() => setPendingDeleteName(entry.name)}
                        style={styles.trashBtn}
                      >
                        <Icon name="Trash2" size={16} color={theme.colors.foregroundMuted} />
                      </Pressable>
                    )}
                  </View>
                );
              }

              return (
                <Pressable
                  key={entry.name}
                  accessibilityRole="button"
                  accessibilityLabel={entry.name}
                  accessibilityState={{ selected: entry.assigned }}
                  onPress={() => handleToggleEntry(entry)}
                  style={({ pressed }) => [
                    styles.row,
                    entry.assigned ? styles.rowSelected : null,
                    pressed ? styles.rowPressed : null,
                  ]}
                >
                  <View style={[styles.dot, { backgroundColor: dotColor }]} />
                  <Text style={styles.rowLabel} numberOfLines={1}>
                    {entry.name}
                  </Text>
                  {entry.assigned ? (
                    <Icon name="Check" size={16} color={theme.colors.accent} />
                  ) : null}
                </Pressable>
              );
            })
          )}
        </ScrollView>
      )}
    </View>
  );
}

export function WorkspaceLabelsPopover({
  workspaceId,
  theme,
  layout,
  close,
}: PluginButtonContentProps) {
  return (
    <WorkspaceLabelsSection
      workspaceId={workspaceId}
      theme={theme}
      compact={layout.compact}
      variant="sheet"
      onClose={close}
    />
  );
}
