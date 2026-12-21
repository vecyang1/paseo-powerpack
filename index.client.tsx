import { type PluginText, settingsRpc } from "@getpaseo/plugin";
import {
  type PluginButtonRegistration,
  type PluginClientContext,
  getPaseoClient,
} from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { Dimensions, Platform } from "react-native";
import {
  type InlineRenameShortcutPreset,
  type OpenerTarget,
  type ProjectPickerShortcutPreset,
  type QuickJumpAction,
  type SidebarGroupingPreset,
  SUPPORTED_IMAGE_EXTENSIONS,
  WORKSPACE_LABEL_COLORS,
  type WorkspaceLabelColor,
  archiveWorkspaceRpc,
  toggleWorkspacePinRpc,
  extractProjectSearchKeywords,
  importFolderWorkspaceRpc,
  listSlashAutocompleteCatalogRpc,
  listWorkspaceMediaRpc,
  manageAgentHistoryRpc,
  manageHarnessCatalogsRpc,
  manageSessionLineageRpc,
  manageSlashSkillsRpc,
  manageVoiceSttRpc,
  manageWorkspaceLabelsRpc,
  openFileTargetRpc,
  pluginSettings,
  quickJumpWorkspaceRpc,
  readMarkdownSourceRpc,
  reconcilePaseoRecoveryRpc,
  recordActionLogRpc,
  renameWorkspaceOrAgentRpc,
  reorderMarkdownTableRpc,
} from "./shared/contracts";
import { getCatalogForLocale, pluginTranslations } from "./client/i18n";
import { ImageInspectorFilePanel } from "./client/image-panel";
import { installImageZoomEnhancer } from "./client/image-zoom-web";
import { FinderPluginSettingsScreen } from "./client/settings-screen";
import { installAgentTimelineHistoryShield } from "./client/timeline-history-shield-web";
import { installDesktopVoiceSttEnhancer } from "./client/voice-stt-web";
import {
  beginWorkspaceTitleAction,
  configureSubharnessSlashCatalogSync,
  findF2InlineRenameTarget,
  focusWorkspaceInApp,
  getOwnHostServerId,
  getWebWindow,
  installDesktopRevealHelpers,
  installTimelineWireSanitizer,
  locateProjectInSidebar,
  mountInlineTitleInput,
  normalizeWorkspaceIdClean,
  openNewWorkspaceInApp,
  openQuickWorkspaceSwitcherModal,
  readQuickJumpPreferences,
  refreshSubharnessSlashCatalogNow,
  resolveCurrentActiveWorkspaceId,
  resolveOwnHostLocality,
  resolveWorkspaceRuntimeStoreInfo,
  restoreWorkspaceTitleAfterFailedSave,
  setCachedQuickJumpCandidates,
  showFinderNoticeToast,
  syncImagePanelAssociations,
  syncInlineRenamePreferences,
  synchronizeWorkspaceTitleDom,
  toggleCurrentSessionDone,
  triggerQuickThreadMetadataBar,
  watchOwnHostLocalityHydration,
} from "./client/web";
import {
  ARCHIVE_UNSUPPORTED_ERROR,
  classifyArchiveWorkspaceResponse,
  extractServerIdFromRoutePath,
  extractServerIdFromWorkspaceRef,
  isWorkspaceNotFoundError,
  normalizeExplicitHostServerId,
  resolveOwnerHostClientPlan,
} from "./shared/shortcut-ownership";
import {
  WorkspaceFinderPanel,
  WorkspaceFinderPopover,
} from "./client/workspace-finder";
import {
  getWorkspaceLabelsHeaderButtonMode,
  setWorkspaceLabelsHeaderButtonMode,
  subscribeWorkspaceAssignedLabels,
  subscribeWorkspaceLabelsMode,
  updateWorkspaceLabelsHeaderButtonStatus,
} from "./client/workspace-labels-bridge";
import { WorkspaceLabelsPopover } from "./client/workspace-labels-popover";
import {
  PASEO_COMPACT_VIEWPORT_MAX_WIDTH,
  isWorkspaceLabelsHeaderButtonMode,
  shouldShowWorkspaceLabelsHeaderButton,
} from "./shared/workspace-labels";
import {
  getWorkspacePinHeaderButtonMode,
  setWorkspacePinHeaderButtonMode,
  subscribeWorkspacePinMode,
  updateWorkspacePinHeaderButtonStatus,
} from "./client/workspace-pin-bridge";
import {
  createWorkspacePinInFlightGuard,
  isWorkspacePinHeaderButtonMode,
  isWorkspacePinnedValue,
  parsePinSlashArgument,
  resolveWorkspacePinButtonPresentation,
  shouldShowWorkspacePinHeaderButton,
} from "./shared/workspace-pin";
import { SwarmWorkflowWorkspacePanel } from "./client/swarm-panel";
import { installSwarmLiveCard } from "./client/swarm-live-card";
import { installClaudeWorkflowCard } from "./client/claude-workflow-card";
import {
  installSwarmWorkflowDesktopBridge,
  requestOpenSwarmWorkspacePanel,
  subscribeWorkspaceSwarmPresence,
  type WorkspaceSwarmPresence,
} from "./client/swarm-workflow-web";
import { inspectSwarmWorkflowRpc } from "./shared/swarm-workflow-contracts";
import {
  installDesktopScheduleRunsEnhancer,
  openScheduleRunsByCadenceId,
  triggerScheduleRunsDrawer,
  triggerRunScheduleNow,
  findCadenceScheduleForWorkspace,
} from "./client/schedule-runs-web";
import { installModelQuickSwitch, openModelQuickSwitch } from "./client/model-quick-switch-web";
import {
  installProjectPickerShortcut,
  openProjectPickerFromShortcut,
  syncProjectPickerShortcutPrefs,
} from "./client/project-picker-shortcut-web";
import {
  installSidebarGroupingShortcut,
  switchSidebarGrouping,
  syncSidebarGroupingShortcutPrefs,
} from "./client/sidebar-grouping-shortcut-web";
import { installSidebarDefaultCollapse } from "./client/sidebar-default-collapse-web";
import {
  getSidebarChildSessionsStatus,
  getSidebarChildSessionsTelemetryCounts,
  installSidebarChildSessions,
} from "./client/sidebar-child-sessions-web";
import {
  getSidebarMainSessionClickStatus,
  installSidebarMainSessionClick,
} from "./client/sidebar-main-session-click-web";
import { manageChildSessionsRpc } from "./shared/sidebar-child-sessions-contracts";
import { reportSidebarLightsRpc } from "./shared/sidebar-lights-report";
import {
  FLAP_REPORT_RPC_TIMEOUT_MS,
  SIDEBAR_TELEMETRY_BLOCKS_ON_SCREEN_KEY,
  SIDEBAR_TELEMETRY_MAIN_CLICKS_CORRECTED_KEY,
  SIDEBAR_TELEMETRY_TOGGLES_ON_SCREEN_KEY,
  computeFlapReportBackoffMs,
  detectClientKind,
  flapReportSignature,
  reportFlapLedgerRpc,
  sanitizeRegistrationErrorFirstLine,
  shouldSendFlapReport,
  type FlapRegistrationMode,
  type FlapReport,
} from "./shared/flap-report";
import { POWERPACK_VERSION, POWERPACK_WINDOW_PROTOCOL } from "./shared/powerpack-protocol";
import {
  attachDomObserverBusGlobalHook,
  createVisibilityAwareInterval,
  getFlapAggregate,
  recordFlap,
} from "./client/dom-observer-bus";
import {
  clearWindowFallbackRecordForOwner,
  computeShortBuildHash,
  getLegacyPeerState,
  getSidebarConflictState,
  hasLiveElectableLeader,
  hasLiveElectableRegistryEntry,
  readStandDownOnLegacyConflictPref,
  recordFlapReporterOutcome,
  recordWindowFallbackRecord,
  registerWindowLeader,
  subscribeRegistryChangesDefensive,
  type SidebarConflictHandle,
  type WindowLeaderHandle,
} from "./client/window-leader";
import { installSettingsSearch, openSettingsSearch } from "./client/settings-search-web";
import {
  copyCurrentSelectionOrMessageWithMode,
  installSmartClipboardCopy,
  syncSmartCopyPreferences,
} from "./client/smart-copy-web";
import {
  copyActiveMarkdownDocument,
  copyFirstOrFocusedMarkdownTable,
  installMarkdownDocCopy,
  revealActivePaneFile,
} from "./client/markdown-doc-copy-web";
import {
  copyActiveFilePathFromBars,
  readFilePathBarPreferences,
  syncFilePathBarPreferences,
} from "./client/file-path-bar-web";
import { cycleFilePathDisplayMode } from "./shared/file-path-bar";
import {
  registerMarkdownTableEnhancer,
  syncMarkdownTablePreferences,
} from "./client/markdown-table-web";
import { requireMetroExport } from "./client/metro-registry";
import {
  clearSavedChartLayouts,
  getChartWidthStatus,
  installChartWidthEnhancer,
  syncChartWidthPreferences,
} from "./client/chart-width-web";
import { installMermaidEnhancer } from "./client/markdown-mermaid-web";
import { installDesktopSessionTimeEnhancer } from "./client/session-time-web";
import { installQuoteReply } from "./client/quote-reply-web";
import { installCommitOriginPills } from "./client/commit-origin-web";
import { installSessionRefText } from "./client/session-ref-text-web";
import {
  extractCurrentRouteAgentId,
  installDesktopSubagentsTreeEnhancer,
  triggerSubagentsTreeDrawer,
} from "./client/subagents-tree-web";
import {
  extractCurrentWorkspaceAndAgent,
  installDesktopSessionLineageEnhancer,
  navigateToLineageNode,
  triggerJumpToParentSession,
  triggerReconcileSidebarWorkspaceTitles,
} from "./client/session-lineage-web";
import {
  installCommandCenterThreadSearch,
  openPastThreadSearchDrawer,
} from "./client/thread-search-web";
import { manageMultiModelRaceRpc } from "./shared/multi-model-race-contracts";
import {
  installMultiModelRaceEnhancer,
  openMultiModelRaceModal,
} from "./client/multi-model-race-web";
import {
  getWorkspaceMoveHeaderButtonMode,
  setWorkspaceMoveHeaderButtonMode,
  subscribeWorkspaceMoveMode,
  updateWorkspaceMoveHeaderButtonStatus,
} from "./client/workspace-move-bridge";
import { WorkspaceMovePopover } from "./client/workspace-move-popover";
import {
  isWorkspaceMoveHeaderButtonMode,
  shouldShowWorkspaceMoveHeaderButton,
} from "./shared/move-thread-contracts";
import {
  type MoveThreadMode,
  type MoveThreadShortcutPreset,
  manageMoveThreadRpc,
} from "./shared/move-thread-contracts";
import {
  installMoveThreadEnhancer,
  openMoveThreadModal,
  syncMoveThreadPrefs,
} from "./client/move-thread-web";
import { ForkSessionPopover } from "./client/fork-session";
import { forkSessionRpc } from "./shared/contracts";
import {
  SUPPORTED_DOCUMENT_EXTENSIONS,
  listSiblingDocumentsRpc,
} from "./shared/doc-preview-contracts";
import { DocumentInspectorFilePanel } from "./client/doc-panel";
import {
  installDesktopDocPreviewEnhancer,
  openWorkspaceFileTabsInSidePane,
  syncDocumentPanelAssociations,
} from "./client/doc-preview-web";
import {
  SUPPORTED_MEDIA_EXTENSIONS,
  inspectMediaRpc,
} from "./shared/media-player-contracts";
import {
  MediaInspectorFilePanel,
  registerNativeMediaAudioBridge,
} from "./client/media-panel";
import {
  installMediaPlayerEnhancer,
  syncMediaPanelAssociations,
  syncMediaPlayerPrefs,
} from "./client/media-player-web";
import { installInlineChatMediaPlayer } from "./client/media-chat-inline-web";
import { installCompactionAndContextEnhancer } from "./client/compaction-context-web";
import {
  installIntakeDecisionsEnhancer,
  openIntakeDecisionsDrawer,
} from "./client/intake-decisions-web";
import {
  installPinTitlePrefixSync,
  reconcileAllPinnedNow,
  syncPinPrefixPrefs,
} from "./client/pin-prefix-web";
import {
  installQuotaQueueGuard,
  reconcileQuotaQueueFromServer,
  syncQuotaQueuePrefs,
} from "./client/quota-queue-guard-web";
import { installNewWorkspaceDedupe } from "./client/new-workspace-dedupe-web";
import { installSendAckGuard } from "./client/send-ack-guard-web";
import { verifySendReceiptRpc } from "./shared/send-ack-guard-contracts";
import {
  installHeaderLabels,
  notifyHeaderLabelsUpdated,
  syncHeaderLabelsPreferences,
} from "./client/header-labels-web";
import { createKeyedSerialQueue } from "./client/keyed-serial";
import { inspectAntigravityContextRpc } from "./shared/compaction-context-contracts";
import { manageIntakeDecisionsRpc } from "./shared/intake-decisions-contracts";
import { manageModelRoutingRpc } from "./shared/model-routing-contracts";
import { AUTOFIX_SCREEN_ID } from "./shared/autofix-contracts";
import { AutofixControlScreen, AutofixSidebarItem } from "./client/autofix-screen";
import { manageOrchestratorHarnessRpc } from "./shared/orchestrator-harness-contracts";
import { manageQuotaQueueRpc } from "./shared/quota-queue-contracts";
import {
  installModelRoutingSchedulesButton,
  openModelRoutingDrawer,
} from "./client/model-routing-web";
import { resolveMarkdownLinkRpc } from "./shared/markdown-link-contracts";
import {
  manageEntityLinksRpc,
  openEntityLinkRpc,
  resolveEntityRefsRpc,
} from "./shared/entity-link-contracts";
import {
  getEntityLinkStatus,
  installEntityLinkEnhancer,
  openExternalBrowserUrl,
  resetEntityLinkPreferences,
} from "./client/entity-link-web";
import {
  findOwningWorkspaceIdForPath,
  getMarkdownLinkStatus,
  installMarkdownLinkNavigationEnhancer,
  openResolvedFileInPaseoWorkspace,
  resetMarkdownLinkPreferences,
  resolveActivePreviewFilePath,
} from "./client/markdown-link-web";

// One queue for every title write path (Option+D, /done, the Command Center action, F2, slash rename).
// Serializes per-(host, workspace) writes so a slower earlier rename can never land after a later one.
const workspaceTitleWrites = createKeyedSerialQueue();
const previewTableWrites = createKeyedSerialQueue();

type OwnerWorkspaceRefApi = {
  setTitle: (title: string | null) => Promise<unknown>;
  setPinned?: (pinned: boolean) => Promise<unknown>;
  archive: () => Promise<unknown>;
};

export interface OwnerHostApiLike {
  workspaces: {
    ref: (workspaceId: string) => OwnerWorkspaceRefApi;
  };
}

export interface OwnerWorkspaceSaverDeps {
  ownClient: OwnerHostApiLike;
  getHostClient: (serverId: string) => OwnerHostApiLike;
  callOwnRpc: PluginClientContext["rpc"];
  getOwnServerId?: () => string | null;
  getWin?: () => ReturnType<typeof getWebWindow>;
}

/**
 * E16 rev 2 Rule 1: One unified owner-routed saver for title, pin, and archive across every entry
 * (Option+D, inline rename, double click, quick bar, command center, slash commands, pin, delete).
 * Picks `getPaseoClient(owner)` for sessions owned by another host (never falling back to our own
 * plugin RPC) and `client.paseo` when the owner is unknown or ours.
 */
export function createOwnerWorkspaceSaver(deps: OwnerWorkspaceSaverDeps) {
  const resolveHostClient = (
    workspaceId: string | undefined | null,
    explicitServerId?: string | null,
  ): {
    cleanWsId: string;
    ownerServerId: string | null;
    api: OwnerHostApiLike;
    allowOwnPluginRpcFallback: boolean;
  } => {
    const win = deps.getWin ? deps.getWin() : getWebWindow();
    const rawWs = (workspaceId ?? "").trim();
    const cleanWsId = normalizeWorkspaceIdClean(rawWs);

    // R3 + S2 precedence: explicit real host / workspace ref prefix -> matching route -> session store.
    // Placeholder `"local"` is treated as unknown (`null`) so single-host unprefixed rows fall back cleanly.
    let targetServerId: string | null =
      normalizeExplicitHostServerId(explicitServerId) ??
      normalizeExplicitHostServerId(extractServerIdFromWorkspaceRef(rawWs));
    if (!targetServerId) {
      const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
      if (
        routeInfo.serverId &&
        (!cleanWsId ||
          !routeInfo.workspaceId ||
          normalizeWorkspaceIdClean(routeInfo.workspaceId) === cleanWsId)
      ) {
        targetServerId = normalizeExplicitHostServerId(routeInfo.serverId);
      }
    }
    const storeInfo = resolveWorkspaceRuntimeStoreInfo(rawWs || undefined, win, targetServerId);
    if (!targetServerId && storeInfo.serverId) {
      targetServerId = normalizeExplicitHostServerId(storeInfo.serverId);
    }

    const ownServerId = deps.getOwnServerId ? deps.getOwnServerId() : getOwnHostServerId();
    const plan = resolveOwnerHostClientPlan({
      ownServerId,
      targetServerId,
      localServerId: storeInfo.localServerId,
    });

    if (plan.useGetPaseoClient && plan.ownerServerId) {
      // Throws directly when owner host is unknown or disconnected — never fall back to ownClient/RPC.
      const api = deps.getHostClient(plan.ownerServerId);
      return {
        cleanWsId,
        ownerServerId: plan.ownerServerId,
        api,
        allowOwnPluginRpcFallback: false,
      };
    }

    return {
      cleanWsId,
      ownerServerId: plan.ownerServerId,
      api: deps.ownClient,
      allowOwnPluginRpcFallback: plan.allowOwnPluginRpcFallback,
    };
  };

  const saveTitle = async (input: {
    workspaceId?: string | null;
    title: string | null;
    agentId?: string;
    source?:
      | "inline-sidebar"
      | "inline-header"
      | "inline-tab"
      | "f2-inline"
      | "slash-command"
      | "mark-done-shortcut"
      | "pin-prefix"
      | "ui"
      | "agent-tool";
    explicitServerId?: string | null;
    rpcFn?: PluginClientContext["rpc"];
  }): Promise<void> => {
    const startMs = Date.now();
    const rpcFn = input.rpcFn ?? deps.callOwnRpc;
    const logClientRenameOutcome = (
      wsIdForLog: string,
      ok: boolean,
      errMsg?: string,
    ) => {
      const cleanLogWs = normalizeWorkspaceIdClean(wsIdForLog);
      const sourceTag = input.source ? ` [${input.source}]` : "";
      const rawTitle = input.title === null ? null : input.title.trim();
      const normTitle = rawTitle === null || rawTitle === "" ? null : rawTitle;
      const msg = ok
        ? normTitle
          ? `Renamed workspace (${cleanLogWs}) to "${normTitle}"${sourceTag}`
          : `Cleared custom title for workspace (${cleanLogWs})${sourceTag}`
        : normTitle
          ? `Failed to rename workspace (${cleanLogWs}) to "${normTitle}"${sourceTag}: ${errMsg || "Failed to save title"}`
          : `Failed to clear custom title for workspace (${cleanLogWs})${sourceTag}: ${errMsg || "Failed to save title"}`;
      try {
        const res = rpcFn(recordActionLogRpc, {
          target: "workspace-meta",
          resolvedPath: cleanLogWs || input.agentId || "",
          ok,
          durationMs: Math.max(0, Date.now() - startMs),
          message: msg,
        });
        if (res && typeof (res as Promise<unknown>).catch === "function") {
          void (res as Promise<unknown>).catch(() => {});
        }
      } catch {
        // Never block or fail a rename because audit logging threw
      }
    };

    let resolved: ReturnType<typeof resolveHostClient>;
    try {
      resolved = resolveHostClient(input.workspaceId, input.explicitServerId);
    } catch (err) {
      logClientRenameOutcome(
        input.workspaceId ?? "",
        false,
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    }
    const writeKey = resolved.cleanWsId
      ? `${resolved.ownerServerId ?? ""}:${resolved.cleanWsId}`
      : `agent:${input.agentId ?? ""}`;
    await workspaceTitleWrites.run(writeKey, async () => {
      if (input.agentId) {
        if (!resolved.allowOwnPluginRpcFallback) {
          const msg = `Cannot rename agent on remote host ${resolved.ownerServerId ?? "other"} via own plugin RPC`;
          logClientRenameOutcome(resolved.cleanWsId || input.agentId, false, msg);
          throw new Error(msg);
        }
        const res = await rpcFn(renameWorkspaceOrAgentRpc, {
          workspaceId: resolved.cleanWsId || (input.workspaceId ?? undefined),
          agentId: input.agentId,
          title: input.title,
          source: input.source,
        });
        if (res && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false) {
          const msg =
            (res as { message?: unknown; error?: unknown }).message ??
            (res as { error?: unknown }).error ??
            "Failed to rename agent";
          throw new Error(String(msg));
        }
        return;
      }

      if (!resolved.cleanWsId) {
        throw new Error("No workspace ID provided to save title");
      }

      if (!resolved.allowOwnPluginRpcFallback) {
        // Session belongs to another host: persist strictly via getPaseoClient(owner), never own RPC.
        try {
          await resolved.api.workspaces.ref(resolved.cleanWsId).setTitle(input.title);
          logClientRenameOutcome(resolved.cleanWsId, true);
          return;
        } catch (err) {
          logClientRenameOutcome(
            resolved.cleanWsId,
            false,
            err instanceof Error ? err.message : String(err),
          );
          throw err;
        }
      }

      // R8 + Recent Actions: Session belongs to our host (or owner unknown) — once client `setTitle`
      // succeeds, record the audit entry via `recordActionLogRpc` (never a second `setTitle` write) and return.
      let nativeErr: unknown = null;
      try {
        await resolved.api.workspaces.ref(resolved.cleanWsId).setTitle(input.title);
        logClientRenameOutcome(resolved.cleanWsId, true);
        return;
      } catch (err) {
        nativeErr = err;
      }

      // Fallback to own plugin RPC ONLY when client `setTitle` failed on own/unknown host.
      // (`handleRenameThread` records both success and failure in `recentActionLogs`.)
      const rpcRes = await rpcFn(renameWorkspaceOrAgentRpc, {
        workspaceId: resolved.cleanWsId,
        title: input.title,
        source: input.source,
      });
      if (
        rpcRes &&
        typeof rpcRes === "object" &&
        "ok" in rpcRes &&
        (rpcRes as { ok?: unknown }).ok === false
      ) {
        throw (
          nativeErr ??
          new Error(
            String(
              (rpcRes as { message?: unknown; error?: unknown }).message ??
                (rpcRes as { error?: unknown }).error ??
                "Failed to save workspace title",
            ),
          )
        );
      }
    });
  };

  const savePin = async (input: {
    workspaceId?: string | null;
    pinned?: boolean;
    explicitServerId?: string | null;
  }): Promise<{ ok: boolean; workspaceId: string; pinned: boolean; message?: string }> => {
    const cleanFallback = normalizeWorkspaceIdClean(input.workspaceId);
    const desiredPinned = Boolean(input.pinned);
    let resolved: ReturnType<typeof resolveHostClient>;
    try {
      resolved = resolveHostClient(input.workspaceId, input.explicitServerId);
    } catch (err) {
      return {
        ok: false,
        workspaceId: cleanFallback,
        pinned: desiredPinned,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (!resolved.cleanWsId) {
      return {
        ok: false,
        workspaceId: "",
        pinned: desiredPinned,
        message: "No workspace ID provided to update pin",
      };
    }

    const wsRef = resolved.api.workspaces.ref(resolved.cleanWsId);
    if (typeof wsRef.setPinned === "function" && typeof input.pinned === "boolean") {
      try {
        await wsRef.setPinned(input.pinned);
        return {
          ok: true,
          workspaceId: resolved.cleanWsId,
          pinned: input.pinned,
        };
      } catch (err) {
        if (!resolved.allowOwnPluginRpcFallback) {
          return {
            ok: false,
            workspaceId: resolved.cleanWsId,
            pinned: desiredPinned,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
    } else if (!resolved.allowOwnPluginRpcFallback) {
      return {
        ok: false,
        workspaceId: resolved.cleanWsId,
        pinned: desiredPinned,
        message: `Owner host ${resolved.ownerServerId ?? "other"} client does not support setPinned`,
      };
    }

    // Own host / unknown fallback to own plugin RPC
    try {
      const res = await deps.callOwnRpc(toggleWorkspacePinRpc, {
        workspaceId: resolved.cleanWsId,
        pinned: input.pinned,
      });
      return {
        ok: res.ok,
        workspaceId: res.workspaceId || resolved.cleanWsId,
        pinned: res.pinned,
        message: res.message,
      };
    } catch (err) {
      return {
        ok: false,
        workspaceId: resolved.cleanWsId,
        pinned: desiredPinned,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const saveArchive = async (input: {
    workspaceId?: string | null;
    explicitServerId?: string | null;
  }): Promise<{ ok: boolean; workspaceId?: string; canceled?: boolean; error?: string }> => {
    const cleanFallback = normalizeWorkspaceIdClean(input.workspaceId);
    let resolved: ReturnType<typeof resolveHostClient>;
    try {
      resolved = resolveHostClient(input.workspaceId, input.explicitServerId);
    } catch (err) {
      return {
        ok: false,
        workspaceId: cleanFallback || undefined,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!resolved.cleanWsId) {
      return { ok: false, error: "No workspace ID provided to archive" };
    }

    const wsRef = resolved.api.workspaces?.ref?.(resolved.cleanWsId);
    if (typeof wsRef?.archive !== "function") {
      if (!resolved.allowOwnPluginRpcFallback) {
        return {
          ok: false,
          workspaceId: resolved.cleanWsId,
          error: ARCHIVE_UNSUPPORTED_ERROR,
        };
      }
      try {
        const res = await deps.callOwnRpc(archiveWorkspaceRpc, {
          workspaceId: resolved.cleanWsId,
        });
        const rpcOutcome = classifyArchiveWorkspaceResponse(res);
        if (rpcOutcome.status === "canceled") {
          return { ok: true, canceled: true, workspaceId: resolved.cleanWsId };
        }
        if (rpcOutcome.status === "failed") {
          return { ok: false, workspaceId: resolved.cleanWsId, error: rpcOutcome.error };
        }
        return { ok: true, workspaceId: resolved.cleanWsId };
      } catch (rpcErr) {
        if (isWorkspaceNotFoundError(rpcErr)) {
          return { ok: true, workspaceId: resolved.cleanWsId };
        }
        return {
          ok: false,
          workspaceId: resolved.cleanWsId,
          error: rpcErr instanceof Error ? rpcErr.message : String(rpcErr),
        };
      }
    }

    try {
      const rawRes = await wsRef.archive();
      // R2 + S1 + S4: Shared classifier handles `{ error, canceled }`, empty responses, and
      // `"Workspace not found"` prefix — never guesses from a possibly unhydrated store.
      const outcome = classifyArchiveWorkspaceResponse(rawRes);
      if (outcome.status === "canceled") {
        return { ok: true, canceled: true, workspaceId: resolved.cleanWsId };
      }
      if (outcome.status === "failed") {
        // Do NOT fall back to own plugin RPC when archive returned an explicit error or empty response.
        return {
          ok: false,
          workspaceId: resolved.cleanWsId,
          error: outcome.error,
        };
      }
      return { ok: true, workspaceId: resolved.cleanWsId };
    } catch (err) {
      // S1 + S4: Only errors starting with `"Workspace not found"` count as already gone.
      if (isWorkspaceNotFoundError(err)) {
        return { ok: true, workspaceId: resolved.cleanWsId };
      }
      if (!resolved.allowOwnPluginRpcFallback) {
        return {
          ok: false,
          workspaceId: resolved.cleanWsId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      try {
        const res = await deps.callOwnRpc(archiveWorkspaceRpc, {
          workspaceId: resolved.cleanWsId,
        });
        const rpcOutcome = classifyArchiveWorkspaceResponse(res);
        if (rpcOutcome.status === "canceled") {
          return { ok: true, canceled: true, workspaceId: resolved.cleanWsId };
        }
        if (rpcOutcome.status === "failed") {
          return {
            ok: false,
            workspaceId: resolved.cleanWsId,
            error: rpcOutcome.error,
          };
        }
        return { ok: true, workspaceId: resolved.cleanWsId };
      } catch (rpcErr) {
        if (isWorkspaceNotFoundError(rpcErr)) {
          return { ok: true, workspaceId: resolved.cleanWsId };
        }
        return {
          ok: false,
          workspaceId: resolved.cleanWsId,
          error:
            rpcErr instanceof Error
              ? rpcErr.message
              : err instanceof Error
                ? err.message
                : String(rpcErr),
        };
      }
    }
  };

  return { resolveHostClient, saveTitle, savePin, saveArchive };
}

function extractWorkspaceDirCandidate(rec: Record<string, unknown> | null | undefined): string {
  if (!rec) return "";
  for (const key of ["directory", "workspaceDirectory", "rootPath", "cwd", "path"] as const) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function lookupWorkspaceDirectoryInHostStore(wsId?: string): string | undefined {
  if (!wsId) return undefined;
  const cleanId = wsId.replace(/^[^:]+:/, "");

  // 1. Live Paseo 0.16+ Zustand store (`useSessionStore`) via safe Metro registry helper
  try {
    const win = getWebWindow();
    const hit = requireMetroExport("useSessionStore", win as never);
    const useSessionStore = hit?.exports?.useSessionStore as
      | { getState?: () => { sessions?: Record<string, any> } }
      | undefined;
    const sessions = useSessionStore?.getState?.()?.sessions ?? {};
    for (const sess of Object.values(sessions)) {
      if (!sess || typeof sess !== "object") continue;
      let wsRec: Record<string, unknown> | undefined;
      if (sess.workspaces instanceof Map) {
        wsRec = sess.workspaces.get(cleanId) ?? sess.workspaces.get(wsId);
      } else if (sess.workspaces && typeof sess.workspaces === "object") {
        wsRec = sess.workspaces[cleanId] ?? sess.workspaces[wsId];
      }
      if (wsRec) {
        const direct = extractWorkspaceDirCandidate(wsRec);
        if (direct) return direct;
        const projId = typeof wsRec.projectId === "string" ? wsRec.projectId : "";
        if (projId && sess.projects) {
          const projRec =
            sess.projects instanceof Map ? sess.projects.get(projId) : sess.projects[projId];
          const projDir = extractWorkspaceDirCandidate(projRec);
          if (projDir) return projDir;
        }
      }
      // Fallback: check agents belonging to this workspace for their live cwd
      const agentsIter: Iterable<Record<string, unknown>> =
        sess.agents instanceof Map
          ? sess.agents.values()
          : sess.agents && typeof sess.agents === "object"
            ? Object.values(sess.agents)
            : [];
      for (const ag of agentsIter) {
        if (!ag || typeof ag !== "object") continue;
        const agWsId = typeof ag.workspaceId === "string" ? ag.workspaceId.replace(/^[^:]+:/, "") : "";
        if (agWsId === cleanId) {
          const agCwd = extractWorkspaceDirCandidate(ag);
          if (agCwd) return agCwd;
        }
      }
    }
  } catch {
    // Ignore Metro store lookup errors and fall back to legacy host runtime store
  }

  // 2. Legacy host runtime store fallback (Paseo 0.15.x and test harnesses)
  const store = (globalThis as Record<string, any>).__paseoHostRuntimeStore;
  if (store?.workspacesByServer?.values) {
    for (const mapOrList of store.workspacesByServer.values() as Iterable<any>) {
      const items = Array.isArray(mapOrList)
        ? mapOrList
        : mapOrList instanceof Map
          ? Array.from(mapOrList.values())
          : Object.values(mapOrList ?? {});
      for (const ws of items) {
        const id = typeof (ws as any)?.id === "string" ? (ws as any).id : "";
        const dir = extractWorkspaceDirCandidate(ws as Record<string, unknown>);
        if ((id === wsId || id === cleanId) && dir) return dir;
      }
    }
  }
  if (store?.controllers?.values) {
    for (const ctrl of store.controllers.values() as Iterable<any>) {
      const snap = ctrl?.getSnapshot?.() ?? ctrl?.state ?? null;
      for (const ws of snap?.workspaces ?? []) {
        const id = typeof ws?.id === "string" ? ws.id : "";
        const dir = extractWorkspaceDirCandidate(ws as Record<string, unknown>);
        if ((id === wsId || id === cleanId) && dir) return dir;
      }
    }
  }
  return undefined;
}

export default function contribute(client: PluginClientContext) {
  const ownerSaver = createOwnerWorkspaceSaver({
    ownClient: client.paseo as unknown as OwnerHostApiLike,
    getHostClient: (serverId) => getPaseoClient(serverId) as unknown as OwnerHostApiLike,
    callOwnRpc: client.rpc.bind(client),
  });
  // Mutable handle populated while this copy is the elected window leader (`startDomWriters`).
  let timelineHistoryShield: ReturnType<typeof installAgentTimelineHistoryShield> | null = null;
  const reconcileTimelineShieldNow = async (workspaceId?: string) => {
    const active =
      timelineHistoryShield ??
      ((getWebWindow() as
        | {
            __paseoFinderTimelineHistoryShield?: {
              reconcileAgentNow?: (agentId?: string, workspaceId?: string) => Promise<unknown>;
            };
          }
        | null)?.__paseoFinderTimelineHistoryShield ?? null);
    if (active?.reconcileAgentNow) {
      await active.reconcileAgentNow(undefined, workspaceId);
    }
  };

  // Module-local audio bridge for host-scoped `MediaInspectorFilePanel` (no window-global DOM write).
  registerNativeMediaAudioBridge((src) => client.playAudio(src));

  // 2. Register Image & Media File Panel (adds top Finder/Preview/Copy/Metadata toolbar inside image tabs)
  client.addFilePanel({
    id: "image-inspector",
    title: pluginTranslations.message("plugin.filePanelTitle"),
    icon: "Image",
    files: {
      extensions: SUPPORTED_IMAGE_EXTENSIONS,
    },
    Component: ImageInspectorFilePanel,
  });

  // 2b. Register Multi-Document Preview Panel (PDF, DOCX, XLSX, PPTX, RTF, ODT, EPUB, iWork with Scroll & Drag + Compare)
  client.addFilePanel({
    id: "doc-inspector",
    title: pluginTranslations.message("plugin.docPanelTitle"),
    icon: "FileText",
    files: {
      extensions: SUPPORTED_DOCUMENT_EXTENSIONS,
    },
    Component: DocumentInspectorFilePanel,
  });

  // 2c. Register Unified Audio & Video Media Player Panel
  client.addFilePanel({
    id: "media-player",
    title: pluginTranslations.message("plugin.mediaPanelTitle"),
    icon: "Play",
    files: {
      extensions: SUPPORTED_MEDIA_EXTENSIONS,
    },
    Component: MediaInspectorFilePanel,
  });

  // 3. Register Workspace & Explorer Sidebar Panel
  client.addWorkspacePanel({
    id: "finder-panel",
    title: pluginTranslations.message("plugin.workspacePanelTitle"),
    icon: "FolderOpen",
    locations: ["workspace", "explorer"],
    Component: WorkspaceFinderPanel,
  });

  // 3b. Register Antigravity Native Swarm Board & Run-Workflow Panel + Inline Live Swarm Card
  client.addWorkspacePanel({
    id: "swarm-panel",
    title: "Swarm",
    icon: "Network",
    locations: ["workspace", "explorer"],
    Component: SwarmWorkflowWorkspacePanel,
  });
  const uninstallSwarmLiveCard = installSwarmLiveCard(client);

  // 3c. Claude Workflow runs: live progress card in place of the Workflow tool card (T-160)
  const uninstallClaudeWorkflowCard = installClaudeWorkflowCard(client);

  // 4. Register Plugin Settings & Live Diagnostic Screen
  client.addSettingsScreen({
    id: "finder-settings",
    title: pluginTranslations.message("plugin.settingsTitle"),
    icon: "FolderSearch",
    Component: FinderPluginSettingsScreen,
  });

  // 4b. Register Native Auto-Fix & Model Routing Screen + Sidebar Entry
  const disposeAutofixScreen =
    typeof client.addScreen === "function"
      ? client.addScreen({
          id: AUTOFIX_SCREEN_ID,
          title: pluginTranslations.message("plugin.autofixScreenTitle"),
          Component: AutofixControlScreen,
        })
      : () => {};
  const disposeAutofixSidebarItem =
    typeof client.addSidebarHeaderItem === "function"
      ? client.addSidebarHeaderItem({
          id: AUTOFIX_SCREEN_ID,
          title: pluginTranslations.message("plugin.autofixScreenTitle"),
          Component: AutofixSidebarItem,
        })
      : () => {};

  // 5. Register Command Center (⌘K) actions
  client.addCommandCenterItem({
    id: "reveal-latest-image",
    title: pluginTranslations.message("commands.revealLatestImage"),
    icon: "Image",
    keywords: ["finder", "reveal", "image", "folder", "open"],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      const list = await rpc(listWorkspaceMediaRpc, {
        workspaceId: workspace.id,
        workspaceRoot: workspace.directory ?? undefined,
        onlyImages: true,
        limit: 1,
      });
      const latest = list.items[0];
      if (latest) {
        await rpc(openFileTargetRpc, {
          workspaceId: workspace.id,
          workspaceRoot: workspace.directory ?? undefined,
          path: latest.absolutePath,
          target: "finder-reveal",
        });
      } else {
        await rpc(openFileTargetRpc, {
          workspaceId: workspace.id,
          workspaceRoot: workspace.directory ?? undefined,
          path: ".",
          target: "finder-folder",
        });
      }
    },
  });

  client.addCommandCenterItem({
    id: "reveal-active-file",
    title: pluginTranslations.message("commands.revealActiveFile"),
    icon: "FolderOpen",
    keywords: ["finder", "reveal", "show", "file", "tab", "open"],
    context: "workspace",
    async onSelect() {
      await revealActivePaneFile({ target: "finder-reveal", trigger: "command-center" });
    },
  });

  client.addCommandCenterItem({
    id: "copy-active-file-path",
    title: pluginTranslations.message("commands.copyActiveFilePath"),
    icon: "Copy",
    keywords: ["path", "file", "copy", "location", "breadcrumb", "路径", "复制"],
    context: "workspace",
    async onSelect() {
      await copyActiveFilePathFromBars({ locale: client.i18n.locale });
    },
  });

  client.addCommandCenterItem({
    id: "cycle-file-path-mode",
    title: pluginTranslations.message("commands.cycleFilePathMode"),
    icon: "FolderTree",
    keywords: ["path", "format", "tilde", "relative", "absolute", "breadcrumb", "路径", "格式"],
    context: "workspace",
    onSelect() {
      const cur = readFilePathBarPreferences();
      const nextMode = cycleFilePathDisplayMode(cur.displayMode);
      syncFilePathBarPreferences({ displayMode: nextMode });
    },
  });

  client.addCommandCenterItem({
    id: "open-workspace-folder",
    title: pluginTranslations.message("commands.openWorkspaceFolder"),
    icon: "FolderOpen",
    keywords: ["finder", "workspace", "folder", "directory"],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      await rpc(openFileTargetRpc, {
        workspaceId: workspace.id,
        workspaceRoot: workspace.directory ?? undefined,
        path: ".",
        target: "finder-folder",
      });
    },
  });

  client.addCommandCenterItem({
    id: "open-finder-inspector-panel",
    title: pluginTranslations.message("commands.openInspectorPanel"),
    icon: "FolderSearch",
    keywords: ["finder", "inspector", "media", "panel"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("finder-panel", { location: "explorer" });
    },
  });

  client.addCommandCenterItem({
    id: "open-antigravity-swarm-board",
    title: "Open Antigravity Swarm Board (Board · Members · Graph · Hive)",
    icon: "Network",
    keywords: ["swarm", "board", "graph", "hive", "antigravity", "agy", "multi-agent"],
    context: "workspace",
    onSelect({ openPanel }) {
      requestOpenSwarmWorkspacePanel({ tab: "swarm" });
      openPanel("swarm-panel", { location: "workspace" });
    },
  });

  client.addCommandCenterItem({
    id: "open-antigravity-workflows-inspector",
    title: "Inspect Antigravity Run-Workflow Runs & Phases",
    icon: "GitBranch",
    keywords: ["workflow", "run-workflow", "run_workflow", "phases", "antigravity", "agy"],
    context: "workspace",
    onSelect({ openPanel }) {
      requestOpenSwarmWorkspacePanel({ tab: "workflows" });
      openPanel("swarm-panel", { location: "workspace" });
    },
  });

  client.addCommandCenterItem({
    id: "quick-rename-workspace",
    title: pluginTranslations.message("commands.quickRenameWorkspace"),
    icon: "Edit3",
    keywords: ["rename", "title", "thread", "workspace", "name", "f2"],
    context: "workspace",
    onSelect({ workspace, openPanel, rpc }) {
      const g = globalThis as { document?: unknown; window?: unknown };
      if (g.document && g.window) {
        const target = findF2InlineRenameTarget(
          g.document as Parameters<typeof findF2InlineRenameTarget>[0],
          g.window as Parameters<typeof findF2InlineRenameTarget>[1],
          workspace.id,
        );
        if (target) {
          setTimeout(() => {
            mountInlineTitleInput(
              g.document as Parameters<typeof mountInlineTitleInput>[0],
              g.window as Parameters<typeof mountInlineTitleInput>[1],
              target,
              async (nextTitle, meta) => {
                const targetWsId = meta?.workspaceId ?? workspace.id;
                if (nextTitle) {
                  synchronizeWorkspaceTitleDom(
                    g.document as Parameters<typeof synchronizeWorkspaceTitleDom>[0],
                    g.window as Parameters<typeof synchronizeWorkspaceTitleDom>[1],
                    targetWsId,
                    nextTitle,
                    { serverId: meta?.serverId },
                  );
                }
                await ownerSaver.saveTitle({
                  workspaceId: targetWsId,
                  agentId: meta?.agentId,
                  title: nextTitle,
                  source: meta?.source ?? "f2-inline",
                  explicitServerId: meta?.serverId,
                  rpcFn: rpc,
                });
              },
            );
          }, 40);
          return;
        }
      }
      openPanel("finder-panel", { location: "explorer" });
    },
  });

  client.addCommandCenterItem({
    id: "toggle-session-done",
    title: pluginTranslations.message("commands.toggleSessionDone"),
    icon: "CheckCircle2",
    keywords: ["done", "finish", "complete", "d", "toggle", "mark", "rename"],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      const g = globalThis as { document?: unknown; window?: unknown };
      const doc = g.document as Parameters<typeof toggleCurrentSessionDone>[1];
      const win = g.window as Parameters<typeof toggleCurrentSessionDone>[2];
      await toggleCurrentSessionDone(
        {
          workspaceId: workspace.id,
          doc,
          win,
          callbacks: {
            onFetchThreadMetadata: async (explicitWorkspaceId) => {
              const res = await rpc(manageWorkspaceLabelsRpc, {
                action: "inspect",
                workspaceId: explicitWorkspaceId ?? workspace.id,
              });
              if (!res.ok) return null;
              return {
                workspaceId: res.workspaceId,
                workspaceTitle: res.workspaceTitle,
                assignedLabels: res.assignedLabels,
                catalog: res.catalog,
              };
            },
            onRenameThread: async (newTitle, options) => {
              const targetWsId = options?.workspaceId ?? workspace.id;
              if (newTitle) {
                synchronizeWorkspaceTitleDom(doc, win, targetWsId, newTitle, {
                  serverId: options?.serverId,
                });
              }
              await ownerSaver.saveTitle({
                workspaceId: targetWsId,
                title: newTitle,
                source: "mark-done-shortcut",
                explicitServerId: options?.serverId,
                rpcFn: rpc,
              });
            },
          },
        },
        doc,
        win,
      );
    },
  });

  client.addCommandCenterItem({
    id: "quick-manage-labels",
    title: pluginTranslations.message("commands.quickManageLabels"),
    icon: "Tag",
    keywords: ["label", "tag", "color", "thread", "workspace"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("finder-panel", { location: "explorer" });
      void triggerQuickThreadMetadataBar("labels");
    },
  });

  client.addCommandCenterItem({
    id: "change-model",
    title: pluginTranslations.message("commands.changeModel"),
    icon: "Cpu",
    keywords: ["model", "profile", "switch", "change", "provider", "llm"],
    context: "global",
    onSelect() {
      // Let the Command Center close and hand focus back to the composer first.
      setTimeout(() => openModelQuickSwitch(), 160);
    },
  });

  client.addCommandCenterItem({
    id: "choose-project",
    title: pluginTranslations.message("commands.chooseProject"),
    icon: "Folder",
    keywords: [
      "project",
      "choose project",
      "select project",
      "new workspace",
      "pick project",
      "选择项目",
      "项目",
    ],
    context: "global",
    onSelect() {
      // Let the Command Center close and hand focus back to the composer first.
      setTimeout(() => {
        const opened = openProjectPickerFromShortcut({ silentNoTrigger: true });
        if (!opened) {
          openNewWorkspaceInApp({});
          let attempts = 0;
          const poll = () => {
            attempts += 1;
            const isFinal = attempts >= 35;
            if (openProjectPickerFromShortcut({ silentNoTrigger: !isFinal })) return;
            const winLoc = (globalThis as { location?: { pathname?: string } }).location?.pathname;
            if (attempts > 8 && winLoc && winLoc !== "/new") return;
            if (!isFinal) setTimeout(poll, 60);
          };
          setTimeout(poll, 80);
        }
      }, 160);
    },
  });

  client.addCommandCenterItem({
    id: "search-settings",
    title: pluginTranslations.message("commands.searchSettings"),
    icon: "Search",
    keywords: ["settings", "preferences", "options", "config", "find", "search"],
    context: "global",
    onSelect() {
      setTimeout(() => openSettingsSearch(), 160);
    },
  });

  client.addCommandCenterItem({
    id: "copy-clean-plain-text",
    title: pluginTranslations.message("commands.copyCleanText"),
    icon: "Copy",
    keywords: [
      "copy",
      "plain",
      "clean",
      "text",
      "asterisk",
      "strip",
      "markdown",
      "beeper",
      "wechat",
      "linkedin",
      "复制",
      "纯文本",
      "星号",
    ],
    context: "workspace",
    onSelect() {
      setTimeout(() => {
        void copyCurrentSelectionOrMessageWithMode("plain", "command-center");
      }, 60);
    },
  });

  client.addCommandCenterItem({
    id: "copy-raw-markdown",
    title: pluginTranslations.message("commands.copyRawMarkdown"),
    icon: "FileText",
    keywords: ["copy", "markdown", "raw", "md", "obsidian", "notion", "复制", "源码"],
    context: "workspace",
    onSelect() {
      setTimeout(() => {
        void copyCurrentSelectionOrMessageWithMode("markdown", "command-center");
      }, 60);
    },
  });

  client.addCommandCenterItem({
    id: "import-folder-workspace",
    title: pluginTranslations.message("commands.importFolderWorkspace"),
    icon: "FolderPlus",
    keywords: ["folder", "drop", "import", "workspace", "project", "open"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("finder-panel", { location: "explorer" });
    },
  });

  const resolveClientServerScope = (): string => {
    const w = getWebWindow();
    const doc = w?.document ?? null;
    if (!doc) return "local";
    const m = (w?.location?.pathname ?? "").match(/^\/h\/([^/]+)(?:\/|$)/);
    if (m?.[1]) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
    const sample =
      doc.querySelector('[data-testid^="sidebar-workspace-row-"]') ??
      doc.querySelector('[data-testid^="sidebar-project-row-"]');
    const tid = sample?.getAttribute?.("data-testid") ?? "";
    const rawKey = tid
      .replace(/^sidebar-workspace-row-/, "")
      .replace(/^sidebar-project-row-/, "");
    const colon = rawKey.indexOf(":");
    return colon > 0 ? rawKey.slice(0, colon) : "local";
  };

  const launchQuickJumpModal = (initialQuery?: string) => {
    const jumpPrefs = readQuickJumpPreferences();
    void openQuickWorkspaceSwitcherModal({
      initialQuery,
      enableClientCache: true,
      locale: client.i18n.locale,
      defaultJumpMode: jumpPrefs.quickJumpDefaultAction,
      onListJumpProjects: async (query?: string) => {
        const res = await client.rpc(quickJumpWorkspaceRpc, {
          action: "list",
          query,
          limit: 50,
          source: "quick-switcher",
        });
        if (!query) {
          setCachedQuickJumpCandidates(resolveClientServerScope(), res.candidates, "rpc");
        }
        return res.candidates;
      },
      onExecuteQuickJump: async (input) => {
        const res = await client.rpc(quickJumpWorkspaceRpc, {
          action: "jump",
          projectId: input.projectId,
          query: input.query,
          jumpMode: input.jumpMode,
          source: input.source ?? "quick-switcher",
        });
        if (res.ok && res.targetWorkspaceId) {
          lastKnownWorkspaceId = res.targetWorkspaceId;
        }
        return {
          ok: res.ok,
          jumpMode: res.jumpMode,
          targetWorkspaceId: res.targetWorkspaceId,
          targetProjectId: res.targetProjectId,
          targetProjectKey: res.targetProjectKey,
          targetProjectName: res.targetProjectName,
          message: res.message,
        };
      },
    });
  };

  client.addCommandCenterItem({
    id: "quick-jump-workspace",
    title: pluginTranslations.message("commands.quickJumpWorkspace"),
    icon: "FolderSearch",
    keywords: [
      "jump",
      "switch",
      "workspace",
      "project",
      "folder",
      "go",
      "cmd+j",
      "quick",
    ],
    context: "global",
    onSelect({ openSettings }) {
      setTimeout(() => {
        launchQuickJumpModal();
      }, 30);
      void openSettings;
    },
  });

  client.addCommandCenterItem({
    id: "inspect-schedule-runs",
    title: "Schedules: Inspect Runs & Execution History (⌘⇧H)",
    icon: "Clock",
    keywords: [
      "schedule",
      "runs",
      "history",
      "cadence",
      "automation",
      "standby",
      "logs",
      "定时任务",
      "运行记录",
      "历史",
    ],
    context: "global",
    onSelect() {
      setTimeout(() => {
        triggerScheduleRunsDrawer(null);
      }, 30);
    },
  });

  client.addSlashCommand({
    name: "schedule-runs",
    description:
      "Open Paseo Schedule Runs & Execution History drawer (or inspect a specific schedule ID)",
    argumentHint: "[schedule-id]",
    context: "workspace",
    async onSubmit({ args }) {
      const sid = args.trim() || null;
      setTimeout(() => {
        triggerScheduleRunsDrawer(sid);
      }, 30);
    },
  });

  client.addSlashCommand({
    name: "run-now",
    description:
      "Trigger an immediate run for a cadence schedule (or the current workspace cadence)",
    argumentHint: "[schedule-id]",
    context: "workspace",
    async onSubmit({ args }) {
      const rawSid = args.trim();
      let targetId = rawSid;
      if (targetId) {
        const resolved = findCadenceScheduleForWorkspace(targetId, targetId);
        if (resolved) {
          targetId = resolved.id;
        }
      } else {
        const g = globalThis as { window?: { location?: { pathname?: string } } };
        const pathname = g.window?.location?.pathname ?? "";
        const m = pathname.match(/\/workspace\/([^/?#]+)/);
        const wsId = m?.[1] ? decodeURIComponent(m[1]) : null;
        const sched = findCadenceScheduleForWorkspace(wsId);
        if (sched) targetId = sched.id;
      }
      if (targetId) {
        await triggerRunScheduleNow(targetId);
      } else {
        setTimeout(() => {
          triggerScheduleRunsDrawer(null);
        }, 30);
      }
    },
  });

  client.addSlashCommand({
    name: "cadence-run",
    description:
      "Trigger an immediate run for a cadence schedule (or the current workspace cadence)",
    argumentHint: "[schedule-id]",
    context: "workspace",
    async onSubmit({ args }) {
      const rawSid = args.trim();
      let targetId = rawSid;
      if (targetId) {
        const resolved = findCadenceScheduleForWorkspace(targetId, targetId);
        if (resolved) {
          targetId = resolved.id;
        }
      } else {
        const g = globalThis as { window?: { location?: { pathname?: string } } };
        const pathname = g.window?.location?.pathname ?? "";
        const m = pathname.match(/\/workspace\/([^/?#]+)/);
        const wsId = m?.[1] ? decodeURIComponent(m[1]) : null;
        const sched = findCadenceScheduleForWorkspace(wsId);
        if (sched) targetId = sched.id;
      }
      if (targetId) {
        await triggerRunScheduleNow(targetId);
      } else {
        setTimeout(() => {
          triggerScheduleRunsDrawer(null);
        }, 30);
      }
    },
  });

  client.addCommandCenterItem({
    id: "inspect-subagents-tree",
    title: "Antigravity: Inspect Subagent Tree & Connected Sessions (⌘⇧B)",
    icon: "Cpu",
    keywords: [
      "subagent",
      "subagents",
      "boost",
      "deepcoder",
      "tree",
      "connected",
      "session",
      "timeline",
      "子智能体",
      "对话树",
    ],
    context: "global",
    onSelect() {
      const g = globalThis as { window?: { location?: { pathname?: string } } };
      const agId = extractCurrentRouteAgentId(g.window?.location?.pathname);
      setTimeout(() => {
        triggerSubagentsTreeDrawer({ agentId: agId });
      }, 30);
    },
  });

  client.addSlashCommand({
    name: "subagents-tree",
    description:
      "Open Antigravity Subagent Tree & Connected Sessions Inspector (/boost multi-level L1/L2 timelines)",
    argumentHint: "[conversation-id]",
    context: "workspace",
    async onSubmit({ args }) {
      const cid = args.trim() || null;
      const g = globalThis as { window?: { location?: { pathname?: string } } };
      const agId = extractCurrentRouteAgentId(g.window?.location?.pathname);
      setTimeout(() => {
        triggerSubagentsTreeDrawer({ agentId: agId, conversationId: cid });
      }, 30);
    },
  });

  // Fork this session: same RPC as the header Split button; the new agent opens in Paseo.
  const forkCurrentSession = async (
    ctx: { agent: { id: string; provider: string }; rpc: typeof client.rpc },
    title?: string,
  ) => {
    const res = await ctx.rpc(forkSessionRpc, {
      agentId: ctx.agent.id,
      title: title && title.trim() ? title.trim() : undefined,
      open: true,
      dryRun: false,
      source: "slash-command",
    });
    if (!res.ok) throw new Error(res.message);
  };

  client.addSlashCommand({
    name: "fork-session",
    description: "Fork this Antigravity session into a new agent with the full conversation (this one is unchanged)",
    argumentHint: "[title]",
    context: "agent",
    async onSubmit(ctx) {
      await forkCurrentSession(ctx, ctx.args);
    },
  });

  client.addCommandCenterItem({
    id: "fork-this-session",
    title: "Fork this session",
    icon: "Split",
    keywords: ["fork", "branch", "duplicate", "copy session", "分叉", "复制会话"],
    context: "agent",
    async onSelect(ctx) {
      await forkCurrentSession(ctx);
    },
  });

  client.addCommandCenterItem({
    id: "jump-to-parent-session",
    title: "Session Lineage: Jump Back to Initiating / Parent Session (⌘⇧↑)",
    icon: "CornerUpLeft",
    keywords: [
      "parent",
      "lineage",
      "origin",
      "spawn",
      "back",
      "initiating",
      "父会话",
      "发起会话",
      "返回",
    ],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      const jumped = await triggerJumpToParentSession();
      if (jumped) return;
      const res = await rpc(manageSessionLineageRpc, {
        action: "inspect",
        workspaceId: workspace.id,
        source: "command-center",
      });
      if (res.parent) {
        navigateToLineageNode(res.parent);
      }
    },
  });

  client.addCommandCenterItem({
    id: "reconcile-sidebar-workspace-titles",
    title: "Session Lineage: Reconcile Untitled 'main' Sidebar Workspaces & Parent Links",
    icon: "RefreshCw",
    keywords: [
      "reconcile",
      "main",
      "untitled",
      "sidebar",
      "title",
      "lineage",
      "intake",
      "spawn",
      "侧边栏",
      "标题",
    ],
    context: "global",
    async onSelect({ rpc }) {
      const viaEnhancer = await triggerReconcileSidebarWorkspaceTitles();
      if (viaEnhancer) return;
      await rpc(manageSessionLineageRpc, {
        action: "reconcile",
        workspaceId: lastKnownWorkspaceId,
        autoFixTitles: true,
        source: "command-center",
      });
    },
  });

  for (const cmdName of ["lineage", "parent"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description:
        "Jump to the initiating parent session or reconcile untitled 'main' sidebar workspaces (/lineage [reconcile|parent])",
      argumentHint: "[reconcile | parent]",
      context: "workspace",
      async onSubmit({ args, workspace, rpc }) {
        const arg = args.trim().toLowerCase();
        if (arg === "reconcile" || arg === "fix" || arg === "sync") {
          await rpc(manageSessionLineageRpc, {
            action: "reconcile",
            workspaceId: workspace.id,
            autoFixTitles: true,
            source: "slash-command",
          });
          await triggerReconcileSidebarWorkspaceTitles();
          return;
        }
        const res = await rpc(manageSessionLineageRpc, {
          action: "inspect",
          workspaceId: workspace.id,
          autoFixTitles: true,
          source: "slash-command",
        });
        if (res.parent) {
          navigateToLineageNode(res.parent);
        }
      },
    });
  }

  client.addCommandCenterItem({
    id: "configure-custom-voice-stt",
    title: pluginTranslations.message("commands.configureVoiceStt"),
    icon: "Activity",
    keywords: [
      "voice",
      "stt",
      "speech",
      "dictation",
      "siliconflow",
      "openwhispr",
      "sensevoice",
      "qwen",
      "telespeech",
      "whisper",
      "语音",
      "硅基流动",
    ],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("finder-settings");
    },
  });

  for (const cmdName of ["voice", "stt"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.voiceSlashDescription"),
      argumentHint: pluginTranslations.message("commands.voiceSlashHint"),
      context: "workspace",
      async onSubmit({ args, rpc }) {
        const trimmed = args.trim();
        if (!trimmed) {
          await rpc(manageVoiceSttRpc, {
            action: "inspect",
            source: "slash-command",
          });
          return;
        }
        const lower = trimmed.toLowerCase();
        if (lower === "test" || lower === "probe") {
          await rpc(manageVoiceSttRpc, {
            action: "test",
            source: "slash-command",
          });
          return;
        }
        if (lower === "reset" || lower === "default") {
          await rpc(manageVoiceSttRpc, {
            action: "reset",
            source: "slash-command",
          });
          return;
        }
        await rpc(manageVoiceSttRpc, {
          action: "apply",
          presetId: trimmed,
          model: trimmed,
          source: "slash-command",
        });
      },
    });
  }

  client.addCommandCenterItem({
    id: "heal-agent-history",
    title: "Agent History: Inspect & Auto-Heal Timeline Sync (聊天记录恢复与对账)",
    icon: "Activity",
    keywords: [
      "history",
      "timeline",
      "sync",
      "heal",
      "restore",
      "vault",
      "antigravity",
      "聊天记录",
      "恢复",
      "无法获取",
    ],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      await rpc(manageAgentHistoryRpc, {
        action: "heal",
        workspaceId: workspace.id,
        source: "command-center",
      });
      await reconcileTimelineShieldNow(workspace.id);
      const g = globalThis as { document?: { querySelector?: (s: string) => { click?: () => void } | null } };
      g.document?.querySelector?.('[data-testid="agent-timeline-sync-retry"]')?.click?.();
    },
  });

  client.addSlashCommand({
    name: "heal-history",
    description:
      "Inspect or auto-heal Paseo Antigravity agent conversation history & session.ts patches",
    argumentHint: "[workspace-id or conversation-id]",
    context: "workspace",
    async onSubmit({ args, workspace, rpc }) {
      const q = args.trim();
      await rpc(manageAgentHistoryRpc, {
        action: "heal",
        workspaceId: q || workspace.id,
        conversationId: /^[0-9a-f-]{32,36}$/i.test(q) ? q : undefined,
        source: "slash-command",
      });
      await reconcileTimelineShieldNow(q || workspace.id);
      const g = globalThis as { document?: { querySelector?: (s: string) => { click?: () => void } | null } };
      g.document?.querySelector?.('[data-testid="agent-timeline-sync-retry"]')?.click?.();
    },
  });

  client.addCommandCenterItem({
    id: "pull-up-interrupted-agents",
    title: "Startup Recovery: Inspect & Auto-Pull-Up Interrupted Agents (中断智能体自动拉起)",
    icon: "Activity",
    keywords: [
      "pull-up",
      "recovery",
      "resume",
      "startup",
      "interrupted",
      "stalled",
      "agent",
      "拉起",
      "恢复",
      "中断",
      "自动拉起",
    ],
    context: "global",
    async onSelect({ rpc }) {
      await rpc(reconcilePaseoRecoveryRpc, {
        action: "heal",
        source: "command-center",
      });
    },
  });

  for (const cmdName of ["pull-up", "resume-interrupted"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description:
        "Inspect, simulate, pull up interrupted agents, or unstick deferred-tool threads",
      argumentHint: "[status | simulate | heal | unstick | reset | <agent-id>]",
      context: "workspace",
      async onSubmit({ args, rpc }) {
        const trimmed = args.trim();
        const lower = trimmed.toLowerCase();
        if (
          lower === "status" ||
          lower === "simulate" ||
          lower === "heal" ||
          lower === "unstick" ||
          lower === "reset"
        ) {
          await rpc(reconcilePaseoRecoveryRpc, {
            action: lower,
            source: "slash-command",
          });
          return;
        }
        if (lower.startsWith("unstick ")) {
          await rpc(reconcilePaseoRecoveryRpc, {
            action: "unstick",
            agentId: trimmed.slice("unstick ".length).trim() || undefined,
            source: "slash-command",
          });
          return;
        }
        await rpc(reconcilePaseoRecoveryRpc, {
          action: "heal",
          agentId: trimmed || undefined,
          source: "slash-command",
        });
      },
    });
  }

  client.addSlashCommand({
    name: "unstick",
    description: "Settle Paseo threads stuck in Working on an orphaned background tool",
    argumentHint: "[<agent-id>]",
    context: "workspace",
    async onSubmit({ args, rpc }) {
      const trimmed = args.trim();
      await rpc(reconcilePaseoRecoveryRpc, {
        action: "unstick",
        agentId: trimmed || undefined,
        source: "slash-command",
      });
    },
  });

  client.addCommandCenterItem({
    id: "unstick-stuck-working-threads",
    title: "Unstick Stuck Working Threads",
    icon: "Activity",
    keywords: ["unstick", "stuck", "working", "deferred", "tool", "hung", "卡死", "挂起"],
    context: "global",
    async onSelect({ rpc }) {
      await rpc(reconcilePaseoRecoveryRpc, {
        action: "unstick",
        source: "command-center",
      });
    },
  });

  client.addCommandCenterItem({
    id: "customize-slash-skills-catalog",
    title:
      "Customize: Sync & Manage Slash Commands, Skills, Rules, Subagents & MCPs (斜杠命令与 Skill 控制面)",
    icon: "Sliders",
    keywords: [
      "customize",
      "slash",
      "skills",
      "commands",
      "rules",
      "subagents",
      "mcps",
      "plugins",
      "pin",
      "disable",
      "cursor",
      "斜杠命令",
      "技能",
    ],
    context: "global",
    async onSelect({ rpc }) {
      await rpc(manageSlashSkillsRpc, {
        action: "sync",
        source: "command-center",
      });
      void refreshSubharnessSlashCatalogNow({ force: true });
    },
  });

  for (const cmdName of ["customize", "skills-ctl"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description:
        "Manage Paseo Antigravity slash commands, skills, rules, subagents & MCPs (pin, unpin, disable, enable, sync, or dry-run)",
      argumentHint: "[sync | pin <slug> | unpin <slug> | disable <slug> | enable <slug> | reset-pins | <query>]",
      context: "workspace",
      async onSubmit({ args, rpc }) {
        const tokens = args.trim().split(/\s+/).filter(Boolean);
        const first = (tokens[0] || "").toLowerCase();
        const rest = tokens.slice(1).join(" ");
        if (!first || first === "status") {
          await rpc(manageSlashSkillsRpc, {
            action: "status",
            source: "slash-command",
          });
          return;
        }
        if (first === "sync" || first === "reset-pins") {
          await rpc(manageSlashSkillsRpc, {
            action: first,
            source: "slash-command",
          });
          void refreshSubharnessSlashCatalogNow({ force: true });
          return;
        }
        if (
          (first === "pin" || first === "unpin" || first === "disable" || first === "enable") &&
          rest
        ) {
          await rpc(manageSlashSkillsRpc, {
            action: first,
            slug: rest,
            source: "slash-command",
          });
          void refreshSubharnessSlashCatalogNow({ force: true });
          return;
        }
        if (args.includes("/")) {
          await rpc(manageSlashSkillsRpc, {
            action: "test",
            samplePrompt: args.trim(),
            source: "slash-command",
          });
          return;
        }
        await rpc(manageSlashSkillsRpc, {
          action: "status",
          query: args.trim(),
          source: "slash-command",
        });
      },
    });
  }

  // 6. Register Composer Slash Commands (/reveal, /finder, /rename, /title, /label, /tag)
  for (const cmdName of ["reveal", "finder"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.slashDescription"),
      argumentHint: pluginTranslations.message("commands.slashHint"),
      context: "workspace",
      async onSubmit({ args, workspace, rpc }) {
        const trimmed = args.trim();
        if (!trimmed) {
          const list = await rpc(listWorkspaceMediaRpc, {
            workspaceId: workspace.id,
            workspaceRoot: workspace.directory ?? undefined,
            onlyImages: true,
            limit: 1,
          });
          const latest = list.items[0];
          await rpc(openFileTargetRpc, {
            workspaceId: workspace.id,
            workspaceRoot: workspace.directory ?? undefined,
            path: latest ? latest.absolutePath : ".",
            target: latest ? "finder-reveal" : "finder-folder",
          });
          return;
        }
        await rpc(openFileTargetRpc, {
          workspaceId: workspace.id,
          workspaceRoot: workspace.directory ?? undefined,
          path: trimmed,
          target: "finder-reveal",
        });
      },
    });
  }

  for (const cmdName of ["rename", "title"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.renameSlashDescription"),
      argumentHint: pluginTranslations.message("commands.renameSlashHint"),
      context: "workspace",
      async onSubmit({ args, workspace, rpc }) {
        const trimmed = args.trim();
        if (!trimmed) return;
        const normalized =
          trimmed.toLowerCase() === "clear" || trimmed.toLowerCase() === "reset"
            ? null
            : trimmed;
        const win = getWebWindow();
        const doc = win?.document ?? null;
        const routeInfo = extractServerIdFromRoutePath(win?.location?.pathname);
        const slashServerId =
          routeInfo.serverId &&
          (!routeInfo.workspaceId ||
            normalizeWorkspaceIdClean(routeInfo.workspaceId) ===
              normalizeWorkspaceIdClean(workspace.id))
            ? routeInfo.serverId
            : null;
        const prevStoreTitle = resolveWorkspaceRuntimeStoreInfo(
          workspace.id,
          win,
          slashServerId,
        ).title;
        const actionSeq = beginWorkspaceTitleAction(workspace.id, slashServerId);
        if (normalized && doc) {
          synchronizeWorkspaceTitleDom(doc, win, workspace.id, normalized, {
            serverId: slashServerId,
          });
        }
        try {
          await ownerSaver.saveTitle({
            workspaceId: workspace.id,
            title: normalized,
            source: "slash-command",
            explicitServerId: slashServerId,
            rpcFn: rpc,
          });
        } catch (err) {
          restoreWorkspaceTitleAfterFailedSave(
            doc,
            win,
            workspace.id,
            normalized,
            prevStoreTitle,
            { actionSeq, serverId: slashServerId },
          );
          if (doc) {
            showFinderNoticeToast(
              doc,
              win,
              err instanceof Error && err.message.trim()
                ? err.message.trim()
                : "Failed to save title",
              true,
            );
          }
          throw err;
        }
      },
    });
  }

  for (const cmdName of ["done", "d"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.doneSlashDescription"),
      argumentHint: pluginTranslations.message("commands.doneSlashHint"),
      context: "workspace",
      async onSubmit({ args, workspace, rpc }) {
        const customPrefix = args.trim() ? `${args.trim()} ` : "d ";
        const g = globalThis as { document?: unknown; window?: unknown };
        const doc = g.document as Parameters<typeof toggleCurrentSessionDone>[1];
        const win = g.window as Parameters<typeof toggleCurrentSessionDone>[2];
        await toggleCurrentSessionDone(
          {
            workspaceId: workspace.id,
            prefix: customPrefix,
            doc,
            win,
            callbacks: {
              onFetchThreadMetadata: async (explicitWorkspaceId) => {
                const res = await rpc(manageWorkspaceLabelsRpc, {
                  action: "inspect",
                  workspaceId: explicitWorkspaceId ?? workspace.id,
                });
                if (!res.ok) return null;
                return {
                  workspaceId: res.workspaceId,
                  workspaceTitle: res.workspaceTitle,
                  assignedLabels: res.assignedLabels,
                  catalog: res.catalog,
                };
              },
              onRenameThread: async (newTitle, options) => {
                const targetWsId = options?.workspaceId ?? workspace.id;
                if (newTitle) {
                  synchronizeWorkspaceTitleDom(doc, win, targetWsId, newTitle, {
                    serverId: options?.serverId,
                  });
                }
                await ownerSaver.saveTitle({
                  workspaceId: targetWsId,
                  title: newTitle,
                  source: "mark-done-shortcut",
                  explicitServerId: options?.serverId,
                  rpcFn: rpc,
                });
              },
            },
          },
          doc,
          win,
        );
      },
    });
  }

  for (const cmdName of ["copy-clean", "copy-text"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.copyCleanSlashDescription"),
      argumentHint: pluginTranslations.message("commands.copyCleanSlashHint"),
      context: "workspace",
      async onSubmit({ args }) {
        const arg = args.trim().toLowerCase();
        if (arg === "smart" || arg === "plain" || arg === "markdown") {
          syncSmartCopyPreferences({ defaultMode: arg });
        }
        await copyCurrentSelectionOrMessageWithMode(
          arg === "markdown" ? "markdown" : arg === "smart" ? "smart" : "plain",
          "slash-command",
        );
      },
    });
  }

  for (const cmdName of ["copy-md", "copy-markdown"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.copyMdSlashDescription"),
      argumentHint: pluginTranslations.message("commands.copyMdSlashHint"),
      context: "workspace",
      async onSubmit() {
        await copyCurrentSelectionOrMessageWithMode("markdown", "slash-command");
      },
    });
  }

  client.addSlashCommand({
    name: "path",
    description: pluginTranslations.message("commands.pathSlashDescription"),
    argumentHint: pluginTranslations.message("commands.pathSlashHint"),
    context: "workspace",
    async onSubmit({ args }) {
      const arg = args.trim().toLowerCase();
      if (arg === "tilde" || arg === "relative" || arg === "absolute") {
        syncFilePathBarPreferences({ enabled: true, displayMode: arg });
        const win = getWebWindow();
        if (win?.document) {
          showFinderNoticeToast(
            win.document,
            win,
            client.i18n.locale.startsWith("zh")
              ? `文件路径格式已切换为：${arg}`
              : `File path format set to: ${arg}`,
          );
        }
        return;
      }
      if (arg === "reveal") {
        await revealActivePaneFile({ target: "finder-reveal", trigger: "command-center" });
        return;
      }
      const res = await copyActiveFilePathFromBars({ locale: client.i18n.locale });
      if (!res.ok) {
        const win = getWebWindow();
        if (win?.document) {
          showFinderNoticeToast(
            win.document,
            win,
            client.i18n.locale.startsWith("zh")
              ? "当前未打开文件面板"
              : "No active file pane found",
            true,
          );
        }
      }
    },
  });

  client.addSlashCommand({
    name: "copy-doc",
    description: pluginTranslations.message("commands.copyDocSlashDescription"),
    argumentHint: pluginTranslations.message("commands.copyDocSlashHint"),
    context: "workspace",
    async onSubmit({ args }) {
      const arg = args.trim().toLowerCase();
      const mode =
        arg === "plain" || arg === "clean"
          ? "plain"
          : arg === "html" || arg === "dual" || arg === "dual-mime"
            ? "dual-mime"
            : "markdown";
      const res = await copyActiveMarkdownDocument({ mode, trigger: "slash-command" });
      if (!res.ok) {
        const win = getWebWindow();
        if (win?.document) {
          showFinderNoticeToast(
            win.document,
            win,
            client.i18n.locale.startsWith("zh")
              ? "当前未打开 Markdown 文档"
              : "No active Markdown document found",
            true,
          );
        }
      }
    },
  });

  client.addCommandCenterItem({
    id: "copy-whole-markdown-doc",
    title: pluginTranslations.message("commands.copyDocMarkdown"),
    icon: "Copy",
    keywords: ["copy", "markdown", "doc", "document", "full", "复制", "全文", "文档"],
    context: "global",
    async onSelect() {
      const res = await copyActiveMarkdownDocument({ mode: "markdown", trigger: "command-center" });
      if (!res.ok) {
        await copyCurrentSelectionOrMessageWithMode("markdown", "command-center");
      }
    },
  });

  client.addCommandCenterItem({
    id: "copy-markdown-table",
    title: pluginTranslations.message("commands.copyTableMarkdown"),
    icon: "Table",
    keywords: ["copy", "table", "markdown", "tsv", "复制", "表格"],
    context: "global",
    async onSelect() {
      await copyFirstOrFocusedMarkdownTable();
    },
  });

  const validColorSet = new Set<string>(WORKSPACE_LABEL_COLORS);

  for (const cmdName of ["label", "tag"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.labelSlashDescription"),
      argumentHint: pluginTranslations.message("commands.labelSlashHint"),
      context: "workspace",
      async onSubmit({ args, workspace, rpc }) {
        const tokens = args.trim().split(/\s+/).filter(Boolean);
        if (tokens.length === 0) {
          void triggerQuickThreadMetadataBar("labels");
          return;
        }

        const firstLower = tokens[0].toLowerCase();
        if (firstLower === "delete" || firstLower === "rm" || firstLower === "remove") {
          const targetName = tokens.slice(1).join(" ");
          if (!targetName) return;
          const res = await rpc(manageWorkspaceLabelsRpc, {
            action: "delete",
            workspaceId: workspace.id,
            labelName: targetName,
          });
          if (res.ok) {
            notifyHeaderLabelsUpdated(
              {
                workspaceId: res.workspaceId,
                assignedLabels: res.assignedLabels,
                catalog: res.catalog,
              },
              getWebWindow(),
            );
          }
          return;
        }

        if (firstLower === "rename" || firstLower === "update") {
          const oldName = tokens[1];
          const newName = tokens[2];
          const maybeColor = tokens[3]?.toLowerCase();
          if (!oldName || !newName) return;
          const res = await rpc(manageWorkspaceLabelsRpc, {
            action: "update",
            workspaceId: workspace.id,
            labelName: oldName,
            newName,
            color:
              maybeColor && validColorSet.has(maybeColor)
                ? (maybeColor as WorkspaceLabelColor)
                : undefined,
          });
          if (res.ok) {
            notifyHeaderLabelsUpdated(
              {
                workspaceId: res.workspaceId,
                assignedLabels: res.assignedLabels,
                catalog: res.catalog,
              },
              getWebWindow(),
            );
          }
          return;
        }

        const lastTokenLower = tokens[tokens.length - 1].toLowerCase();
        const hasTrailingColor = tokens.length >= 2 && validColorSet.has(lastTokenLower);
        const color = hasTrailingColor ? (lastTokenLower as WorkspaceLabelColor) : undefined;
        const labelName = hasTrailingColor
          ? tokens.slice(0, -1).join(" ")
          : tokens.join(" ");

        const res = await rpc(manageWorkspaceLabelsRpc, {
          action: "toggle",
          workspaceId: workspace.id,
          labelName,
          color,
        });
        if (res.ok) {
          notifyHeaderLabelsUpdated(
            {
              workspaceId: res.workspaceId,
              assignedLabels: res.assignedLabels,
              catalog: res.catalog,
            },
            getWebWindow(),
          );
        }
      },
    });
  }

  for (const cmdName of ["open-folder", "import-workspace"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.openFolderSlashDescription"),
      argumentHint: pluginTranslations.message("commands.openFolderSlashHint"),
      context: "workspace",
      async onSubmit({ args, rpc }) {
        const trimmed = args.trim();
        if (!trimmed) return;
        const res = await rpc(importFolderWorkspaceRpc, {
          paths: [trimmed],
          source: "slash-command",
        });
        if (res.ok && res.primaryWorkspaceId) {
          focusWorkspaceInApp(res.primaryWorkspaceId, res.primaryProjectId);
        }
      },
    });
  }

  for (const cmdName of ["jump", "go"] as const) {
    client.addSlashCommand({
      name: cmdName,
      description: pluginTranslations.message("commands.jumpSlashDescription"),
      argumentHint: pluginTranslations.message("commands.jumpSlashHint"),
      context: "workspace",
      async onSubmit({ args, rpc }) {
        const trimmed = args.trim();
        if (!trimmed) {
          launchQuickJumpModal();
          return;
        }
        const res = await rpc(quickJumpWorkspaceRpc, {
          action: "jump",
          query: trimmed,
          source: "slash-command",
        });
        if (!res.ok) {
          launchQuickJumpModal(trimmed);
          return;
        }
        if (res.jumpMode === "locate-sidebar") {
          locateProjectInSidebar({
            projectId: res.targetProjectId,
            projectKey: res.targetProjectKey,
            projectName: res.targetProjectName,
            expandIfCollapsed: true,
            highlightFlash: true,
          });
        } else if (res.targetWorkspaceId) {
          lastKnownWorkspaceId = res.targetWorkspaceId;
          focusWorkspaceInApp(
            res.targetWorkspaceId,
            res.targetProjectId,
            undefined,
            undefined,
            {
              projectKey: res.targetProjectKey,
              projectName: res.targetProjectName,
            },
          );
        }
      },
    });
  }

  // 7. Dynamically register Top-Right Workspace Header Button + Command Center (⌘K) Project Jump Items
  const headerButtons = new Map<string, PluginButtonRegistration>();
  const pinButtons = new Map<string, PluginButtonRegistration<PluginText>>();
  const pinButtonLastState = new Map<
    string,
    { pinned: boolean; visible: boolean; pending: boolean }
  >();
  const workspacePinnedById = new Map<string, boolean>();
  const workspacePinInFlight = createWorkspacePinInFlightGuard();
  const labelButtons = new Map<string, PluginButtonRegistration<PluginText>>();
  const labelButtonLastState = new Map<string, { count: number; visible: boolean }>();
  const moveButtons = new Map<string, PluginButtonRegistration<PluginText>>();
  const moveButtonLastVisible = new Map<string, boolean>();
  const workspaceAssignedLabelCounts = new Map<string, number>();
  const forkButtons = new Map<string, PluginButtonRegistration>();
  const swarmButtons = new Map<string, PluginButtonRegistration>();
  const workspaceSwarmPresence = new Map<string, WorkspaceSwarmPresence>();

  const readPlatformOS = (): string =>
    typeof Platform?.OS === "string" && Platform.OS ? Platform.OS : "web";

  const readViewportWidth = (): number | null => {
    try {
      const dim = Dimensions?.get?.("window");
      if (dim && typeof dim.width === "number" && Number.isFinite(dim.width) && dim.width > 0) {
        return dim.width;
      }
    } catch {
      // Ignore unavailable Dimensions in headless tests
    }
    const webWin = getWebWindow() as { innerWidth?: unknown } | null;
    if (
      webWin &&
      typeof webWin.innerWidth === "number" &&
      Number.isFinite(webWin.innerWidth) &&
      webWin.innerWidth > 0
    ) {
      return webWin.innerWidth;
    }
    return null;
  };

  const computeWorkspaceLabelsButtonVisible = (): boolean =>
    shouldShowWorkspaceLabelsHeaderButton({
      mode: getWorkspaceLabelsHeaderButtonMode(),
      platformOS: readPlatformOS(),
      viewportWidth: readViewportWidth(),
    });

  const getNormalizedAssignedLabelCount = (workspaceId: string): number => {
    const count = workspaceAssignedLabelCounts.get(workspaceId);
    return typeof count === "number" && Number.isInteger(count) && count > 0 ? count : 0;
  };

  const buildWorkspaceLabelsButtonTitle = (workspaceId: string) => {
    const count = getNormalizedAssignedLabelCount(workspaceId);
    if (count > 0) {
      return pluginTranslations.message("plugin.labelsButtonTitleWithCount", { count });
    }
    return pluginTranslations.message("plugin.labelsButtonTitle");
  };

  const updateLabelButtonIfChanged = (
    workspaceId: string,
    reg: PluginButtonRegistration<PluginText>,
    visibleOverride?: boolean,
  ) => {
    const count = getNormalizedAssignedLabelCount(workspaceId);
    const visible = visibleOverride ?? computeWorkspaceLabelsButtonVisible();
    const prev = labelButtonLastState.get(workspaceId);
    if (prev && prev.count === count && prev.visible === visible) {
      return;
    }
    labelButtonLastState.set(workspaceId, { count, visible });
    reg.update({
      title: buildWorkspaceLabelsButtonTitle(workspaceId),
      visible,
    });
  };

  const countUniqueAssignedLabels = (labels: readonly unknown[]): number => {
    const seen = new Set<string>();
    labels.forEach((raw) => {
      if (typeof raw !== "string") return;
      const clean = raw.trim().toLowerCase();
      if (clean) seen.add(clean);
    });
    return seen.size;
  };

  const syncWorkspaceLabelsBridgeStatus = (): boolean => {
    const mode = getWorkspaceLabelsHeaderButtonMode();
    const platformOS = readPlatformOS();
    const viewportWidth = readViewportWidth();
    const compactViewport =
      platformOS !== "web" ||
      (typeof viewportWidth === "number" &&
        Number.isFinite(viewportWidth) &&
        viewportWidth < PASEO_COMPACT_VIEWPORT_MAX_WIDTH);
    const visible = shouldShowWorkspaceLabelsHeaderButton({
      mode,
      platformOS,
      viewportWidth,
    });
    updateWorkspaceLabelsHeaderButtonStatus({
      mode,
      platformOS,
      viewportWidth,
      compactViewport,
      visible,
      registeredCount: labelButtons.size,
      lastSyncedAt: new Date().toISOString(),
    });
    return visible;
  };

  const syncAllLabelButtons = () => {
    if (lifetime.signal.aborted) return;
    const visible = syncWorkspaceLabelsBridgeStatus();
    Array.from(labelButtons.entries()).forEach(([workspaceId, reg]) => {
      updateLabelButtonIfChanged(workspaceId, reg, visible);
    });
  };

  const computeWorkspacePinButtonVisible = (): boolean =>
    shouldShowWorkspacePinHeaderButton({
      mode: getWorkspacePinHeaderButtonMode(),
      platformOS: readPlatformOS(),
      viewportWidth: readViewportWidth(),
    });

  const countPinnedWorkspaces = (): number => {
    let total = 0;
    workspacePinnedById.forEach((isPinned) => {
      if (isPinned) total += 1;
    });
    return total;
  };

  const syncWorkspacePinBridgeStatus = (lastActionSummary?: string | null): boolean => {
    const mode = getWorkspacePinHeaderButtonMode();
    const platformOS = readPlatformOS();
    const viewportWidth = readViewportWidth();
    const compactViewport =
      platformOS !== "web" ||
      (typeof viewportWidth === "number" &&
        Number.isFinite(viewportWidth) &&
        viewportWidth < PASEO_COMPACT_VIEWPORT_MAX_WIDTH);
    const visible = shouldShowWorkspacePinHeaderButton({
      mode,
      platformOS,
      viewportWidth,
    });
    updateWorkspacePinHeaderButtonStatus({
      mode,
      platformOS,
      viewportWidth,
      compactViewport,
      visible,
      registeredCount: pinButtons.size,
      pinnedCount: countPinnedWorkspaces(),
      lastSyncedAt: new Date().toISOString(),
      ...(lastActionSummary !== undefined ? { lastActionSummary } : {}),
    });
    return visible;
  };

  const updatePinButtonIfChanged = (
    workspaceId: string,
    reg: PluginButtonRegistration<PluginText>,
    visibleOverride?: boolean,
  ) => {
    const pinned = Boolean(workspacePinnedById.get(workspaceId));
    const pending = workspacePinInFlight.isInFlight(workspaceId);
    const visible = visibleOverride ?? computeWorkspacePinButtonVisible();
    const prev = pinButtonLastState.get(workspaceId);
    if (
      prev &&
      prev.pinned === pinned &&
      prev.visible === visible &&
      prev.pending === pending
    ) {
      return;
    }
    pinButtonLastState.set(workspaceId, { pinned, visible, pending });
    const presentation = resolveWorkspacePinButtonPresentation({ pinned, pending });
    reg.update({
      title: pluginTranslations.message(presentation.titleKey),
      icon: presentation.icon,
      visible,
      disabled: presentation.disabled,
    });
  };

  const syncAllPinButtons = () => {
    if (lifetime.signal.aborted) return;
    const visible = syncWorkspacePinBridgeStatus();
    Array.from(pinButtons.entries()).forEach(([workspaceId, reg]) => {
      updatePinButtonIfChanged(workspaceId, reg, visible);
    });
  };

  const computeWorkspaceMoveButtonVisible = (): boolean =>
    shouldShowWorkspaceMoveHeaderButton({
      mode: getWorkspaceMoveHeaderButtonMode(),
      platformOS: readPlatformOS(),
      viewportWidth: readViewportWidth(),
    });

  const syncWorkspaceMoveBridgeStatus = (lastActionSummary?: string | null): boolean => {
    const mode = getWorkspaceMoveHeaderButtonMode();
    const platformOS = readPlatformOS();
    const viewportWidth = readViewportWidth();
    const compactViewport =
      platformOS !== "web" ||
      (typeof viewportWidth === "number" &&
        Number.isFinite(viewportWidth) &&
        viewportWidth < PASEO_COMPACT_VIEWPORT_MAX_WIDTH);
    const visible = shouldShowWorkspaceMoveHeaderButton({
      mode,
      platformOS,
      viewportWidth,
    });
    updateWorkspaceMoveHeaderButtonStatus({
      mode,
      platformOS,
      viewportWidth,
      compactViewport,
      visible,
      registeredCount: moveButtons.size,
      lastSyncedAt: new Date().toISOString(),
      ...(lastActionSummary !== undefined ? { lastActionSummary } : {}),
    });
    return visible;
  };

  const updateMoveButtonIfChanged = (
    workspaceId: string,
    reg: PluginButtonRegistration<PluginText>,
    visibleOverride?: boolean,
  ) => {
    const visible = visibleOverride ?? computeWorkspaceMoveButtonVisible();
    if (moveButtonLastVisible.get(workspaceId) === visible) {
      return;
    }
    moveButtonLastVisible.set(workspaceId, visible);
    reg.update({ visible });
  };

  const syncAllMoveButtons = () => {
    if (lifetime.signal.aborted) return;
    const visible = syncWorkspaceMoveBridgeStatus();
    Array.from(moveButtons.entries()).forEach(([workspaceId, reg]) => {
      updateMoveButtonIfChanged(workspaceId, reg, visible);
    });
  };

  const toggleWorkspacePinFromHeader = async (
    workspaceId: string,
    explicitPinned?: boolean,
  ): Promise<void> => {
    const cleanId = workspaceId.trim();
    if (!cleanId || lifetime.signal.aborted) return;
    if (!workspacePinInFlight.tryAcquire(cleanId)) return;

    const currentPinned = Boolean(workspacePinnedById.get(cleanId));
    const nextPinned =
      typeof explicitPinned === "boolean" ? explicitPinned : !currentPinned;
    const existingBtn = pinButtons.get(cleanId);
    if (existingBtn) {
      updatePinButtonIfChanged(cleanId, existingBtn);
    }

    try {
      const res = await ownerSaver.savePin({
        workspaceId: cleanId,
        pinned: nextPinned,
      });
      if (lifetime.signal.aborted) return;
      const webWin = getWebWindow();
      if (res.ok) {
        workspacePinnedById.set(cleanId, res.pinned);
        const summary = res.pinned ? `Pinned ${cleanId}` : `Unpinned ${cleanId}`;
        syncWorkspacePinBridgeStatus(summary);
        if (webWin?.document) {
          showFinderNoticeToast(
            webWin.document,
            webWin,
            res.pinned ? "Pinned workspace" : "Unpinned workspace",
            false,
          );
        }
      } else {
        const errMsg = res.message || "Failed to update workspace pin";
        syncWorkspacePinBridgeStatus(`Error: ${errMsg}`);
        if (webWin?.document) {
          showFinderNoticeToast(webWin.document, webWin, errMsg, true);
        }
      }
    } catch (err) {
      if (lifetime.signal.aborted) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      syncWorkspacePinBridgeStatus(`Error: ${errMsg}`);
      const webWin = getWebWindow();
      if (webWin?.document) {
        showFinderNoticeToast(webWin.document, webWin, errMsg, true);
      }
    } finally {
      workspacePinInFlight.release(cleanId);
      if (!lifetime.signal.aborted) {
        const latestBtn = pinButtons.get(cleanId);
        if (latestBtn) {
          updatePinButtonIfChanged(cleanId, latestBtn);
        }
      }
    }
  };

  const updateSwarmHeaderButton = (workspaceId: string) => {
    const reg = swarmButtons.get(workspaceId);
    if (!reg) return;
    const info = workspaceSwarmPresence.get(workspaceId);
    if (!info) {
      reg.update({ visible: false });
      return;
    }
    const live = info.activeCount > 0;
    reg.update({
      visible: true,
      label: live ? `Swarm · Live` : `Swarm`,
      title: `${info.title} (${info.memberCount}m · ${info.postCount}p${live ? ` · ${info.activeCount} active` : ""})`,
    });
  };
  const projectCommandCleanups = new Map<string, () => void>();
  const workspaceToProjectMap = new Map<
    string,
    {
      projectId: string;
      projectKey: string | null;
      projectName: string;
    }
  >();
  const lifetime = new AbortController();
  let lastKnownWorkspaceId: string | undefined;
  let syncProjectsTimer: ReturnType<typeof setTimeout> | null = null;

  const updateWorkspaceProjectCache = (
    candidates: Array<{
      projectId: string;
      projectKey: string | null;
      projectName: string;
      primaryWorkspaceId: string | null;
      workspaceIds?: string[];
    }>,
  ) => {
    for (const cand of candidates) {
      const ids = cand.workspaceIds?.length
        ? cand.workspaceIds
        : cand.primaryWorkspaceId
          ? [cand.primaryWorkspaceId]
          : [];
      for (const wsId of ids) {
        if (wsId) {
          workspaceToProjectMap.set(wsId, {
            projectId: cand.projectId,
            projectKey: cand.projectKey,
            projectName: cand.projectName,
          });
        }
      }
    }
  };

  const clearProjectCommandItems = () => {
    for (const cleanup of projectCommandCleanups.values()) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors
      }
    }
    projectCommandCleanups.clear();
    projectCommandItemSigs.clear();
  };

  const projectCommandItemSigs = new Map<string, string>();
  const workspaceSyncSigById = new Map<string, string>();

  const computeWorkspaceProjectSyncSig = (ws: Record<string, unknown>): string =>
    `${String(ws.projectId ?? "")}|${String(ws.projectCustomName ?? "")}|${String(ws.projectDisplayName ?? "")}|${String(ws.title ?? "")}|${String(ws.name ?? "")}|${String(ws.pinnedAt ?? "")}|${String(ws.archivingAt ?? "")}|${ws.internal ? 1 : 0}|${ws.background ? 1 : 0}`;

  const syncCommandCenterProjectItems = async () => {
    if (lifetime.signal.aborted) return;
    const res = await client
      .rpc(quickJumpWorkspaceRpc, {
        action: "list",
        limit: 50,
        source: "command-center",
      })
      .catch(() => null);
    if (!res || lifetime.signal.aborted) return;
    updateWorkspaceProjectCache(res.candidates);
    setCachedQuickJumpCandidates(resolveClientServerScope(), res.candidates, "rpc");

    const jumpPrefs = readQuickJumpPreferences();
    if (!jumpPrefs.enableCommandCenterProjectItems) {
      clearProjectCommandItems();
      return;
    }

    const catalog = getCatalogForLocale(client.i18n.locale);
    const seenIds = new Set<string>();

    // Use `.forEach` (fresh function scope per candidate) instead of `for (const ...)` so
    // Hermes `eval()` on React Native mobile never shares one `candidate` slot across `onSelect`.
    res.candidates.forEach((candidate) => {
      const safeProjectId = String(candidate.projectId ?? "")
        .replace(/[^a-z0-9.-]/gi, "-")
        .toLowerCase();
      const itemId = `jump-project-${safeProjectId}`;
      seenIds.add(itemId);

      const itemTitle = `${catalog.commands.jumpToProjectPrefix} ${candidate.projectName} (${candidate.activeWorkspaceCount})`;
      const itemKeywords = extractProjectSearchKeywords(
        candidate.projectName,
        candidate.projectRootPath,
      );
      const nextSig = `${itemTitle}\u0000${itemKeywords.join("|")}\u0000${candidate.projectId}`;
      if (projectCommandCleanups.has(itemId) && projectCommandItemSigs.get(itemId) === nextSig) {
        return;
      }

      projectCommandCleanups.get(itemId)?.();

      const cleanup = client.addCommandCenterItem({
        id: itemId,
        title: itemTitle,
        icon: "FolderOpen",
        keywords: itemKeywords,
        context: "global",
        async onSelect({ rpc }) {
          const jumpRes = await rpc(quickJumpWorkspaceRpc, {
            action: "jump",
            projectId: candidate.projectId,
            source: "command-center",
          });
          if (!jumpRes.ok) return;
          if (jumpRes.jumpMode === "locate-sidebar") {
            locateProjectInSidebar({
              projectId: jumpRes.targetProjectId ?? candidate.projectId,
              projectKey: jumpRes.targetProjectKey ?? candidate.projectKey,
              projectName: jumpRes.targetProjectName ?? candidate.projectName,
              expandIfCollapsed: true,
              highlightFlash: true,
            });
          } else if (jumpRes.jumpMode === "new-workspace") {
            openNewWorkspaceInApp({
              projectId: jumpRes.targetProjectId ?? candidate.projectId,
              projectKey: jumpRes.targetProjectKey ?? candidate.projectKey,
              projectName: jumpRes.targetProjectName ?? candidate.projectName,
              projectDirectory: jumpRes.targetDirectory ?? candidate.projectRootPath,
            });
          } else if (jumpRes.targetWorkspaceId) {
            lastKnownWorkspaceId = jumpRes.targetWorkspaceId;
            focusWorkspaceInApp(
              jumpRes.targetWorkspaceId,
              jumpRes.targetProjectId ?? candidate.projectId,
              undefined,
              undefined,
              {
                projectKey: jumpRes.targetProjectKey ?? candidate.projectKey,
                projectName: jumpRes.targetProjectName ?? candidate.projectName,
              },
            );
          }
        },
      });

      if (typeof cleanup === "function") {
        projectCommandCleanups.set(itemId, cleanup);
        projectCommandItemSigs.set(itemId, nextSig);
      }
    });

    for (const [existingId, cleanup] of projectCommandCleanups.entries()) {
      if (!seenIds.has(existingId)) {
        try {
          cleanup();
        } catch {
          // Ignore
        }
        projectCommandCleanups.delete(existingId);
        projectCommandItemSigs.delete(existingId);
      }
    }
  };

  let syncProjectsInProgress = false;
  let syncProjectsPending = false;

  const runSyncCommandCenterProjectItems = async () => {
    if (syncProjectsInProgress) {
      syncProjectsPending = true;
      return;
    }
    syncProjectsInProgress = true;
    try {
      await syncCommandCenterProjectItems();
    } finally {
      syncProjectsInProgress = false;
      if (syncProjectsPending && !lifetime.signal.aborted) {
        syncProjectsPending = false;
        void runSyncCommandCenterProjectItems();
      }
    }
  };

  const scheduleCommandCenterProjectsSync = () => {
    if (lifetime.signal.aborted) return;
    if (syncProjectsTimer) {
      clearTimeout(syncProjectsTimer);
    }
    syncProjectsTimer = setTimeout(() => {
      void runSyncCommandCenterProjectItems();
    }, 1_500);
  };

  void runSyncCommandCenterProjectItems();

  const unregisterWorkspaceHeader = (workspaceId: string) => {
    headerButtons.get(workspaceId)?.remove();
    headerButtons.delete(workspaceId);
    pinButtons.get(workspaceId)?.remove();
    pinButtons.delete(workspaceId);
    pinButtonLastState.delete(workspaceId);
    workspacePinnedById.delete(workspaceId);
    workspacePinInFlight.release(workspaceId);
    labelButtons.get(workspaceId)?.remove();
    labelButtons.delete(workspaceId);
    labelButtonLastState.delete(workspaceId);
    workspaceAssignedLabelCounts.delete(workspaceId);
    moveButtons.get(workspaceId)?.remove();
    moveButtons.delete(workspaceId);
    moveButtonLastVisible.delete(workspaceId);
    forkButtons.get(workspaceId)?.remove();
    forkButtons.delete(workspaceId);
    swarmButtons.get(workspaceId)?.remove();
    swarmButtons.delete(workspaceId);
    syncWorkspacePinBridgeStatus();
    syncWorkspaceLabelsBridgeStatus();
    syncWorkspaceMoveBridgeStatus();
  };

  const registerWorkspaceHeader = (workspace: {
    id: string;
    archivingAt?: string | null;
    labels?: readonly string[] | null;
    pinnedAt?: string | number | null;
  }) => {
    if (lifetime.signal.aborted) return;
    const workspaceId = workspace.id;
    if (!workspaceId) return;
    if (workspace.archivingAt) {
      unregisterWorkspaceHeader(workspaceId);
      return;
    }
    lastKnownWorkspaceId = workspaceId;

    if ("pinnedAt" in workspace && workspace.pinnedAt !== undefined) {
      const nextPinned = isWorkspacePinnedValue(workspace.pinnedAt);
      const prevPinned = workspacePinnedById.get(workspaceId);
      workspacePinnedById.set(workspaceId, nextPinned);
      if (prevPinned !== nextPinned) {
        syncWorkspacePinBridgeStatus();
      }
    }

    if (Array.isArray(workspace.labels)) {
      workspaceAssignedLabelCounts.set(
        workspaceId,
        countUniqueAssignedLabels(workspace.labels),
      );
    }

    const existingPinBtn = pinButtons.get(workspaceId);
    if (existingPinBtn) {
      updatePinButtonIfChanged(workspaceId, existingPinBtn);
    }

    const existingLabelBtn = labelButtons.get(workspaceId);
    if (existingLabelBtn) {
      updateLabelButtonIfChanged(workspaceId, existingLabelBtn);
    }

    const existingMoveBtn = moveButtons.get(workspaceId);
    if (existingMoveBtn) {
      updateMoveButtonIfChanged(workspaceId, existingMoveBtn);
    }

    if (
      headerButtons.has(workspaceId) &&
      pinButtons.has(workspaceId) &&
      labelButtons.has(workspaceId) &&
      moveButtons.has(workspaceId) &&
      forkButtons.has(workspaceId) &&
      swarmButtons.has(workspaceId)
    ) {
      return;
    }
    if (!pinButtons.has(workspaceId)) {
      const initialPinned = Boolean(workspacePinnedById.get(workspaceId));
      const initialPending = workspacePinInFlight.isInFlight(workspaceId);
      const initialVisible = computeWorkspacePinButtonVisible();
      const initialPresentation = resolveWorkspacePinButtonPresentation({
        pinned: initialPinned,
        pending: initialPending,
      });
      pinButtons.set(
        workspaceId,
        client.addHeaderButton({
          id: "workspace-pin-btn",
          workspaceId,
          button: {
            title: pluginTranslations.message(initialPresentation.titleKey),
            icon: initialPresentation.icon,
            visible: initialVisible,
            disabled: initialPresentation.disabled,
            behavior: {
              kind: "action",
              onPress: () => toggleWorkspacePinFromHeader(workspaceId),
            },
          },
        }),
      );
      pinButtonLastState.set(workspaceId, {
        pinned: initialPinned,
        visible: initialVisible,
        pending: initialPending,
      });
      syncWorkspacePinBridgeStatus();
    }
    if (!labelButtons.has(workspaceId)) {
      const initialCount = getNormalizedAssignedLabelCount(workspaceId);
      const initialVisible = computeWorkspaceLabelsButtonVisible();
      labelButtons.set(
        workspaceId,
        client.addHeaderButton({
          id: "workspace-labels-btn",
          workspaceId,
          button: {
            title: buildWorkspaceLabelsButtonTitle(workspaceId),
            icon: "Tag",
            visible: initialVisible,
            behavior: {
              kind: "popover",
              Content: WorkspaceLabelsPopover,
            },
          },
        }),
      );
      labelButtonLastState.set(workspaceId, {
        count: initialCount,
        visible: initialVisible,
      });
      syncWorkspaceLabelsBridgeStatus();
    }
    if (!moveButtons.has(workspaceId)) {
      const initialVisible = computeWorkspaceMoveButtonVisible();
      moveButtons.set(
        workspaceId,
        client.addHeaderButton({
          id: "workspace-move-btn",
          workspaceId,
          button: {
            title: pluginTranslations.message("plugin.moveToProjectTitle"),
            icon: "FolderInput",
            visible: initialVisible,
            behavior: {
              kind: "popover",
              Content: WorkspaceMovePopover,
            },
          },
        }),
      );
      moveButtonLastVisible.set(workspaceId, initialVisible);
      syncWorkspaceMoveBridgeStatus();
    }
    if (!swarmButtons.has(workspaceId)) {
      const existingSwarm = workspaceSwarmPresence.get(workspaceId);
      const live = Boolean(existingSwarm && existingSwarm.activeCount > 0);
      swarmButtons.set(
        workspaceId,
        client.addHeaderButton({
          id: "swarm-header-btn",
          workspaceId,
          button: {
            title: existingSwarm
              ? `${existingSwarm.title} (${existingSwarm.memberCount}m · ${existingSwarm.postCount}p)`
              : "Open Antigravity Swarm Board",
            label: live ? "Swarm · Live" : "Swarm",
            icon: "Network",
            visible: Boolean(existingSwarm),
            behavior: {
              kind: "action",
              onPress: () => {
                const info = workspaceSwarmPresence.get(workspaceId);
                requestOpenSwarmWorkspacePanel({
                  tab: "swarm",
                  conversationId: info?.swarmId,
                  workspaceId,
                });
                client.openPanel("swarm-panel", { workspaceId, location: "workspace" });
              },
            },
          },
        }),
      );
    }
    if (!headerButtons.has(workspaceId)) {
      headerButtons.set(
        workspaceId,
        client.addHeaderButton({
          id: "finder-header-btn",
          workspaceId,
          button: {
            title: pluginTranslations.message("plugin.headerButtonTitle"),
            icon: "FolderOpen",
            behavior: {
              kind: "popover",
              Content: WorkspaceFinderPopover,
            },
          },
        }),
      );
    }
    if (!forkButtons.has(workspaceId)) {
      forkButtons.set(
        workspaceId,
        client.addHeaderButton({
          id: "fork-session-btn",
          workspaceId,
          button: {
            title: "Fork this session",
            icon: "Split",
            behavior: { kind: "popover", Content: ForkSessionPopover },
          },
        }),
      );
    }
  };

  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then(({ entries, subscription }) => {
      for (const ws of entries) {
        registerWorkspaceHeader(ws);
        workspaceSyncSigById.set(ws.id, computeWorkspaceProjectSyncSig(ws as unknown as Record<string, unknown>));
      }
      subscription.subscribe({
        snapshot: ({ entries: nextEntries }) => {
          workspaceSyncSigById.clear();
          for (const ws of nextEntries) {
            registerWorkspaceHeader(ws);
            workspaceSyncSigById.set(
              ws.id,
              computeWorkspaceProjectSyncSig(ws as unknown as Record<string, unknown>),
            );
          }
          scheduleCommandCenterProjectsSync();
        },
        update: (msg) => {
          if (msg.type === "workspace_update") {
            if (msg.payload.kind === "upsert") {
              const ws = msg.payload.workspace;
              registerWorkspaceHeader(ws);
              const nextSig = computeWorkspaceProjectSyncSig(ws as unknown as Record<string, unknown>);
              const prevSig = workspaceSyncSigById.get(ws.id);
              if (prevSig === nextSig) {
                return;
              }
              workspaceSyncSigById.set(ws.id, nextSig);
              scheduleCommandCenterProjectsSync();
              return;
            }
            const removedId = (msg.payload as { workspaceId?: string; id?: string }).workspaceId ??
              (msg.payload as { id?: string }).id;
            if (removedId) {
              unregisterWorkspaceHeader(removedId);
              workspaceSyncSigById.delete(removedId);
            }
          }
          scheduleCommandCenterProjectsSync();
        },
      });
      return undefined;
    })
    .catch(() => {});

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries }) => {
          for (const { agent } of entries) {
            if (agent.workspaceId) registerWorkspaceHeader({ id: agent.workspaceId });
          }
        },
        update: (msg) => {
          if (
            msg.type === "agent_update" &&
            msg.payload.kind === "upsert" &&
            msg.payload.agent.workspaceId
          ) {
            registerWorkspaceHeader({ id: msg.payload.agent.workspaceId });
          }
        },
      });
      return undefined;
    })
    .catch(() => {});

  // Top-level host settings bootstrap (outside startDomWriters) so iOS/Android mobile
  // clients receive header button visibility modes even without a DOM window.
  syncWorkspaceLabelsBridgeStatus();
  syncWorkspacePinBridgeStatus();
  syncWorkspaceMoveBridgeStatus();
  void client
    .rpc(settingsRpc(pluginSettings.id).read, {})
    .then((res) => {
      if (lifetime.signal.aborted || res.status !== "ready") return;
      const valuesRec = res.values as Record<string, unknown>;
      const rawLabelsMode = valuesRec.workspaceLabelsHeaderButtonMode;
      if (isWorkspaceLabelsHeaderButtonMode(rawLabelsMode)) {
        setWorkspaceLabelsHeaderButtonMode(rawLabelsMode, "host_settings", { onlyIfDefault: true });
      } else {
        syncWorkspaceLabelsBridgeStatus();
      }
      const rawPinMode = valuesRec.workspacePinHeaderButtonMode;
      if (isWorkspacePinHeaderButtonMode(rawPinMode)) {
        setWorkspacePinHeaderButtonMode(rawPinMode, "host_settings", { onlyIfDefault: true });
      } else {
        syncWorkspacePinBridgeStatus();
      }
      const rawMoveMode = valuesRec.workspaceMoveHeaderButtonMode;
      if (isWorkspaceMoveHeaderButtonMode(rawMoveMode)) {
        setWorkspaceMoveHeaderButtonMode(rawMoveMode, "host_settings", { onlyIfDefault: true });
      } else {
        syncWorkspaceMoveBridgeStatus();
      }
    })
    .catch(() => {
      if (!lifetime.signal.aborted) {
        syncWorkspaceLabelsBridgeStatus();
        syncWorkspacePinBridgeStatus();
        syncWorkspaceMoveBridgeStatus();
      }
    });

  const unsubscribeLabelsMode = subscribeWorkspaceLabelsMode(() => {
    syncAllLabelButtons();
  });

  const unsubscribePinMode = subscribeWorkspacePinMode(() => {
    syncAllPinButtons();
  });

  const unsubscribeMoveMode = subscribeWorkspaceMoveMode(() => {
    syncAllMoveButtons();
  });

  const onDimensionsChange = () => {
    syncAllLabelButtons();
    syncAllPinButtons();
    syncAllMoveButtons();
  };
  let dimensionsCleanup: (() => void) | null = null;
  try {
    if (typeof Dimensions?.addEventListener === "function") {
      const sub = Dimensions.addEventListener("change", onDimensionsChange) as unknown;
      dimensionsCleanup = () => {
        try {
          if (typeof sub === "function") {
            (sub as () => void)();
          } else if (sub && typeof (sub as { remove?: unknown }).remove === "function") {
            (sub as { remove: () => void }).remove();
          } else if (
            typeof (Dimensions as unknown as { removeEventListener?: unknown })
              .removeEventListener === "function"
          ) {
            (
              Dimensions as unknown as {
                removeEventListener: (type: string, listener: () => void) => void;
              }
            ).removeEventListener("change", onDimensionsChange);
          }
        } catch {
          // Ignore Dimensions listener cleanup errors
        }
      };
    } else {
      const webWin = getWebWindow() as {
        addEventListener?: (type: string, listener: () => void) => void;
        removeEventListener?: (type: string, listener: () => void) => void;
      } | null;
      if (webWin && typeof webWin.addEventListener === "function") {
        webWin.addEventListener("resize", onDimensionsChange);
        dimensionsCleanup = () => {
          try {
            webWin.removeEventListener?.("resize", onDimensionsChange);
          } catch {
            // Ignore resize listener cleanup errors
          }
        };
      }
    }
  } catch {
    // Ignore Dimensions listener registration errors
  }

  const unsubscribeAssignedLabels = subscribeWorkspaceAssignedLabels((payload) => {
    if (lifetime.signal.aborted) return;
    const count = countUniqueAssignedLabels(payload.assignedLabels);
    const cleanTarget = normalizeWorkspaceIdClean(payload.workspaceId);

    const matchedIds: string[] = [];
    if (payload.workspaceId && labelButtons.has(payload.workspaceId)) {
      matchedIds.push(payload.workspaceId);
    } else if (cleanTarget) {
      Array.from(labelButtons.keys()).forEach((wsId) => {
        if (normalizeWorkspaceIdClean(wsId) === cleanTarget) {
          matchedIds.push(wsId);
        }
      });
    }

    if (matchedIds.length > 0) {
      matchedIds.forEach((wsId) => {
        workspaceAssignedLabelCounts.set(wsId, count);
        const reg = labelButtons.get(wsId);
        if (reg) {
          updateLabelButtonIfChanged(wsId, reg);
        }
      });
    } else if (payload.workspaceId) {
      workspaceAssignedLabelCounts.set(payload.workspaceId, count);
    }

    const webWin = getWebWindow();
    if (webWin) {
      notifyHeaderLabelsUpdated(payload, webWin);
    }
  });

  // Host-scoped Swarm presence subscription & initial scan (drives official `client.addHeaderButton`).
  const unsubscribeSwarmPresence = subscribeWorkspaceSwarmPresence((presence) => {
    if (lifetime.signal.aborted) return;
    workspaceSwarmPresence.set(presence.workspaceId, presence);
    updateSwarmHeaderButton(presence.workspaceId);
  });

  // One lightweight FS scan on plugin load lights up the `Swarm` header button on every
  // workspace that already owns a native Antigravity swarm.
  void client
    .rpc(inspectSwarmWorkflowRpc, { action: "list_swarms", limit: 40 })
    .then((res) => {
      if (lifetime.signal.aborted || !res.ok) return;
      for (const sw of res.swarms) {
        if (!sw.paseoWorkspaceId) continue;
        workspaceSwarmPresence.set(sw.paseoWorkspaceId, {
          workspaceId: sw.paseoWorkspaceId,
          swarmId: sw.swarmId,
          title: sw.title,
          activeCount: sw.activeCount,
          memberCount: sw.memberCount,
          postCount: sw.postCount,
        });
        updateSwarmHeaderButton(sw.paseoWorkspaceId);
      }
    })
    .catch(() => {});

  const openRaceWorkspaceById = (wsId: string) => {
    const win = getWebWindow() as Window | null;
    if (!win || !wsId) return;
    const row = win.document?.querySelector<HTMLElement>(
      `[data-testid="sidebar-workspace-row-${wsId}"]`,
    );
    if (row) {
      row.click();
      return;
    }
    try {
      const m = win.location.pathname.match(/^(\/host\/[^/]+)/);
      const nextPath = m ? `${m[1]}/workspace/${encodeURIComponent(wsId)}` : `/workspace/${encodeURIComponent(wsId)}`;
      win.history.pushState({}, "", nextPath);
      win.dispatchEvent(new PopStateEvent("popstate"));
    } catch {
      // ignore navigation fallback error
    }
  };

  const raceModalOptions = {
    call: (input: Parameters<typeof openMultiModelRaceModal>[0]["call"] extends (arg: infer I) => unknown ? I : never) =>
      client.rpc(manageMultiModelRaceRpc, input),
    getLocale: () => client.i18n.locale,
    showToast: (msg: string, opts?: { variant?: "info" | "success" | "error" }) => {
      const win = getWebWindow();
      const doc = win?.document ?? null;
      if (doc && win) showFinderNoticeToast(doc, win, msg, opts?.variant === "error");
    },
    openWorkspace: openRaceWorkspaceById,
    win: getWebWindow() as Window | null,
  };

  const moveThreadListProjects = async (query?: string) => {
    const res = await client.rpc(quickJumpWorkspaceRpc, {
      action: "list",
      query,
      limit: 50,
      source: "quick-switcher",
    });
    if (!query) {
      setCachedQuickJumpCandidates(resolveClientServerScope(), res.candidates, "rpc");
    }
    return res.candidates;
  };

  const moveThreadOptions = {
    call: (input: Parameters<typeof openMoveThreadModal>[0]["call"] extends (arg: infer I) => unknown ? I : never) =>
      client.rpc(manageMoveThreadRpc, input),
    listProjects: moveThreadListProjects,
    getLocale: () => client.i18n.locale,
    getFallbackWorkspaceId: () => lastKnownWorkspaceId,
    win: getWebWindow(),
  };

  // 8. Window-global DOM writers — gated so at most ONE elected copy per window runs them (T-196, C1–C3, I1–I2).
  const clientBuildId = computeShortBuildHash(
    `${POWERPACK_WINDOW_PROTOCOL}:${POWERPACK_VERSION}:${contribute.toString()}`,
  );
  let windowLeader: WindowLeaderHandle | null = null;
  let domWritersCleanup: (() => void) | null = null;
  let domWritersEpoch = 0;
  let lastFailedInstallers: string[] = [];
  let activeSidebarConflictHandle: SidebarConflictHandle | null = null;
  let fallbackStateRecord: { mode: FlapRegistrationMode; error: string; instanceId: string } | null =
    null;
  let unsubscribePassiveTakeover: (() => void) | null = null;

  const startDomWriters = () => {
    if (domWritersCleanup || lifetime.signal.aborted) return;
    const epoch = ++domWritersEpoch;
    const activeWin = getWebWindow();
    const cleanups = new Map<string, () => void>();
    const failedInstallers: string[] = [];
    lastFailedInstallers = failedInstallers;

    const CLEANUP_ORDER = [
      "flap-ledger-reporter",
      "web-helpers",
      "schedule-runs",
      "swarm-workflow-bridge",
      "model-routing-schedules-btn",
      "voice-stt",
      "model-quick-switch",
      "project-picker-shortcut",
      "sidebar-grouping-shortcut",
      "sidebar-default-collapse",
      "sidebar-child-sessions",
      "sidebar-main-session-click",
      "settings-search",
      "smart-clipboard-copy",
      "markdown-doc-copy",
      "markdown-link",
      "markdown-table",
      "chart-width",
      "mermaid",
      "session-time",
      "quote-reply",
      "commit-origin",
      "session-ref-text",
      "entity-link",
      "subagents-tree",
      "session-lineage",
      "command-center-thread-search",
      "multi-model-race",
      "move-thread",
      "doc-preview",
      "media-player",
      "inline-chat-media-player",
      "image-zoom",
      "compaction-context",
      "intake-decisions",
      "quota-queue-guard",
      "new-workspace-dedupe",
      "send-ack-guard",
      "header-labels",
      "pin-title-prefix",
      "timeline-history-shield",
    ] as const;

    // Assign `domWritersCleanup` BEFORE running any installer so a partial-start failure
    // can ALWAYS be cleanly undone by `stopDomWriters()` (RA-H2, I1, I7).
    domWritersCleanup = () => {
      const seen = new Set<string>();
      const runOne = (id: string, fn: () => void) => {
        try {
          fn();
        } catch (err) {
          console.error(`[paseo-powerpack] cleanup "${id}" failed:`, err);
        }
      };
      for (const id of CLEANUP_ORDER) {
        const fn = cleanups.get(id);
        if (fn) {
          seen.add(id);
          runOne(id, fn);
        }
      }
      for (const [id, fn] of cleanups.entries()) {
        if (!seen.has(id)) runOne(id, fn);
      }
      cleanups.clear();
    };

    const runInstaller = (id: string, fn: () => (() => void) | void) => {
      try {
        const cleanup = fn();
        if (typeof cleanup === "function") {
          cleanups.set(id, cleanup);
        }
      } catch (err) {
        failedInstallers.push(id);
        console.error(`[paseo-powerpack] installer "${id}" failed:`, err);
        recordFlap(
          {
            module: "window-leader",
            surface: "start",
            kind: "selfcheck",
            writer: "self",
            detail: id,
          },
          (activeWin ?? undefined) as unknown as Window | undefined,
        );
      }
    };

    runInstaller("dom-bus-hook", () => {
      attachDomObserverBusGlobalHook(activeWin as never);
    });

    // 0. Install in-flight timeline wire sanitizer + zero-restart Antigravity session history shield
    runInstaller("timeline-wire-sanitizer", () => {
      installTimelineWireSanitizer(activeWin);
    });
    runInstaller("timeline-history-shield", () => {
      const shield = installAgentTimelineHistoryShield({
        win: activeWin,
        fetchReplayTimeline: ({ agentId, workspaceId }) =>
          client.rpc(manageAgentHistoryRpc, {
            action: "replay_timeline",
            agentId,
            workspaceId,
            source: "timeline-shield",
          }),
      });
      timelineHistoryShield = shield;
      return () => {
        shield.dispose();
        if (timelineHistoryShield === shield) {
          timelineHistoryShield = null;
        }
      };
    });

    // 1. Pre-associate image, document & media extensions with our file panels & materialize default inline rename prefs
    runInstaller("panel-associations", () => {
      syncImagePanelAssociations("file-inspector-finder", "image-inspector", true);
      syncDocumentPanelAssociations("file-inspector-finder", "doc-inspector", true);
      syncMediaPanelAssociations("file-inspector-finder", "media-player", true);
      syncInlineRenamePreferences({});
    });

    // 8. Extend Native Tab Context Menus In-Place + Chat File Link Menu + Option+Click + ⌘⇧R + Double-Click Inline Rename + F2 / ⌘⇧E / ⌘⇧L
    runInstaller("web-helpers", () => installDesktopRevealHelpers({
      isEnabled: () => true,
      getLocale: () => client.i18n.locale,
      getFallbackWorkspaceId: () => lastKnownWorkspaceId,
      onOpenTarget: async (
        path: string,
        target: OpenerTarget,
        explicitWorkspaceId?: string,
        projectNameHint?: string,
      ) => {
        const win = getWebWindow();
        const doc = win?.document ?? null;
        const activeWsId =
          explicitWorkspaceId ??
          (doc ? resolveCurrentActiveWorkspaceId(doc, win, lastKnownWorkspaceId) : undefined) ??
          lastKnownWorkspaceId;
        await client.rpc(openFileTargetRpc, {
          workspaceId: activeWsId,
          projectName: projectNameHint,
          path,
          target,
        });
      },
      onCopyPath: async (path: string) => {
        await copyText(path);
      },
      onFetchThreadMetadata: async (explicitWorkspaceId?: string) => {
        const res = await client.rpc(manageWorkspaceLabelsRpc, {
          action: "inspect",
          workspaceId: explicitWorkspaceId ?? lastKnownWorkspaceId,
        });
        if (!res.ok) return null;
        lastKnownWorkspaceId = res.workspaceId || lastKnownWorkspaceId;
        return {
          workspaceId: res.workspaceId,
          workspaceTitle: res.workspaceTitle,
          assignedLabels: res.assignedLabels,
          catalog: res.catalog,
        };
      },
      onRenameThread: async (
        newTitle: string | null,
        options?: {
          workspaceId?: string;
          agentId?: string;
          serverId?: string | null;
          source?:
            | "inline-sidebar"
            | "inline-header"
            | "inline-tab"
            | "f2-inline"
            | "slash-command"
            | "mark-done-shortcut"
            | "ui"
            | "agent-tool";
        },
      ) => {
        const targetWsId = options?.workspaceId ?? lastKnownWorkspaceId;
        if (newTitle) {
          const win = getWebWindow();
          const doc = win?.document ?? null;
          if (doc) {
            synchronizeWorkspaceTitleDom(doc, win, targetWsId, newTitle, {
              serverId: options?.serverId,
            });
          }
        }
        await ownerSaver.saveTitle({
          workspaceId: targetWsId,
          agentId: options?.agentId,
          title: newTitle,
          source: options?.source,
          explicitServerId: options?.serverId,
        });
      },
      onToggleLabel: async (
        labelName: string,
        color?: WorkspaceLabelColor,
        explicitWorkspaceId?: string,
      ) => {
        const res = await client.rpc(manageWorkspaceLabelsRpc, {
          action: "toggle",
          workspaceId: explicitWorkspaceId ?? lastKnownWorkspaceId,
          labelName,
          color,
        });
        if (!res.ok) return null;
        notifyHeaderLabelsUpdated(
          {
            workspaceId: res.workspaceId,
            assignedLabels: res.assignedLabels,
            catalog: res.catalog,
          },
          getWebWindow(),
        );
        return {
          workspaceId: res.workspaceId,
          workspaceTitle: res.workspaceTitle,
          assignedLabels: res.assignedLabels,
          catalog: res.catalog,
        };
      },
      onDeleteLabel: async (
        labelName: string,
        explicitWorkspaceId?: string,
      ) => {
        const res = await client.rpc(manageWorkspaceLabelsRpc, {
          action: "delete",
          workspaceId: explicitWorkspaceId ?? lastKnownWorkspaceId,
          labelName,
        });
        if (!res.ok) return null;
        notifyHeaderLabelsUpdated(
          {
            workspaceId: res.workspaceId,
            assignedLabels: res.assignedLabels,
            catalog: res.catalog,
          },
          getWebWindow(),
        );
        return {
          workspaceId: res.workspaceId,
          workspaceTitle: res.workspaceTitle,
          assignedLabels: res.assignedLabels,
          catalog: res.catalog,
        };
      },
      onDropFolders: async (paths: string[], options: { forceNew: boolean }) => {
        const res = await client.rpc(importFolderWorkspaceRpc, {
          paths,
          ...(options.forceNew ? { mode: "always-create" as const } : {}),
          source: "sidebar-drop",
        });
        if (res.disabled) {
          return null;
        }
        if (res.ok && res.primaryWorkspaceId) {
          lastKnownWorkspaceId = res.primaryWorkspaceId;
        }
        return {
          ok: res.ok,
          primaryWorkspaceId: res.primaryWorkspaceId,
          primaryProjectId: res.primaryProjectId,
          primaryWorkspaceName: res.primaryWorkspaceName,
          createdCount: res.createdCount,
          reusedCount: res.reusedCount,
          message: res.message,
        };
      },
      onListJumpProjects: async (query?: string) => {
        const res = await client.rpc(quickJumpWorkspaceRpc, {
          action: "list",
          query,
          limit: 50,
          source: "quick-switcher",
        });
        updateWorkspaceProjectCache(res.candidates);
        if (!query) {
          setCachedQuickJumpCandidates(resolveClientServerScope(), res.candidates, "rpc");
        }
        return res.candidates;
      },
      onResolveWorkspaceProject: async (workspaceId: string) => {
        const cached = workspaceToProjectMap.get(workspaceId);
        if (cached) return cached;
        const res = await client
          .rpc(quickJumpWorkspaceRpc, {
            action: "list",
            limit: 100,
            source: "command-center",
          })
          .catch(() => null);
        if (res?.candidates) {
          updateWorkspaceProjectCache(res.candidates);
        }
        return workspaceToProjectMap.get(workspaceId) ?? null;
      },
      onExecuteQuickJump: async (input: {
        projectId?: string;
        query?: string;
        jumpMode?: QuickJumpAction;
        source?: "quick-switcher";
      }) => {
        const res = await client.rpc(quickJumpWorkspaceRpc, {
          action: "jump",
          projectId: input.projectId,
          query: input.query,
          jumpMode: input.jumpMode,
          source: input.source ?? "quick-switcher",
        });
        if (res.ok && res.targetWorkspaceId) {
          lastKnownWorkspaceId = res.targetWorkspaceId;
        }
        return {
          ok: res.ok,
          jumpMode: res.jumpMode,
          targetWorkspaceId: res.targetWorkspaceId,
          targetProjectId: res.targetProjectId,
          targetProjectKey: res.targetProjectKey,
          targetProjectName: res.targetProjectName,
          message: res.message,
        };
      },
      onHealAgentHistory: async (workspaceId?: string) => {
        const res = await client.rpc(manageAgentHistoryRpc, {
          action: "heal",
          workspaceId: workspaceId ?? lastKnownWorkspaceId,
          source: "timeline-banner",
        });
        return {
          ok: res.ok,
          message: res.message,
        };
      },
      onArchiveWorkspace: async (workspaceId?: string, serverId?: string | null) => {
        const targetWsId = workspaceId ?? lastKnownWorkspaceId;
        return await ownerSaver.saveArchive({
          workspaceId: targetWsId,
          explicitServerId: serverId,
        });
      },
      onToggleWorkspacePin: async (
        workspaceId?: string,
        pinned?: boolean,
        serverId?: string | null,
      ) => {
        const targetWsId = workspaceId ?? lastKnownWorkspaceId;
        return await ownerSaver.savePin({
          workspaceId: targetWsId,
          pinned,
          explicitServerId: serverId,
        });
      },
    }));

    runInstaller("schedule-runs", () =>
      installDesktopScheduleRunsEnhancer({
        call: (def, input) => client.rpc(def as never, input as never) as never,
      }),
    );

    runInstaller("swarm-workflow-bridge", () =>
      installSwarmWorkflowDesktopBridge({
        onOpenSwarmPanel: (req) => {
          const win = getWebWindow();
          const doc = win?.document ?? null;
          const targetWsId =
            req?.workspaceId ??
            (doc ? resolveCurrentActiveWorkspaceId(doc, win) : null) ??
            lastKnownWorkspaceId;
          if (targetWsId) {
            client.openPanel("swarm-panel", { workspaceId: targetWsId, location: "workspace" });
          }
        },
      }),
    );

    runInstaller("voice-stt", () =>
      installDesktopVoiceSttEnhancer({
        call: (def, input) => client.rpc(def, input),
        getLocale: () => client.i18n.locale,
      }),
    );

    runInstaller("model-quick-switch", () => installModelQuickSwitch());

    let subharnessSlashAutoSyncEnabled = true;
    runInstaller("subharness-slash-sync", () => {
      configureSubharnessSlashCatalogSync({
        isEnabled: () => subharnessSlashAutoSyncEnabled,
        onFetchCatalog: (knownSignature?: string) =>
          client.rpc(listSlashAutocompleteCatalogRpc, {
            knownSignature,
          }),
        win: getWebWindow(),
      });
    });

    runInstaller("project-picker-shortcut", () => installProjectPickerShortcut());
    runInstaller("sidebar-grouping-shortcut", () => installSidebarGroupingShortcut());
    void client
      .rpc(settingsRpc(pluginSettings.id).read, {})
      .then((res) => {
        if (res.status === "ready" && !lifetime.signal.aborted && epoch === domWritersEpoch) {
          const v = res.values as Record<string, unknown>;
          if (typeof v.enableSubharnessSlashAutoSync === "boolean") {
            subharnessSlashAutoSyncEnabled = v.enableSubharnessSlashAutoSync;
            if (subharnessSlashAutoSyncEnabled) {
              void refreshSubharnessSlashCatalogNow({ force: false });
            }
          }
          syncInlineRenamePreferences({
            enableQuickRenameAndLabelShortcuts:
              typeof v.enableQuickRenameAndLabelShortcuts === "boolean"
                ? v.enableQuickRenameAndLabelShortcuts
                : undefined,
            inlineRenameShortcutPreset:
              typeof v.inlineRenameShortcutPreset === "string"
                ? (v.inlineRenameShortcutPreset as InlineRenameShortcutPreset)
                : undefined,
            inlineRenameCustomShortcut:
              typeof v.inlineRenameCustomShortcut === "string"
                ? v.inlineRenameCustomShortcut
                : undefined,
            inlineRenameKeepF2:
              typeof v.inlineRenameKeepF2 === "boolean" ? v.inlineRenameKeepF2 : undefined,
            enableLabelNumberShortcuts:
              typeof v.enableLabelNumberShortcuts === "boolean"
                ? v.enableLabelNumberShortcuts
                : undefined,
            labelNumberShortcutMode:
              v.labelNumberShortcutMode === "modifier-only" ||
              v.labelNumberShortcutMode === "empty-input"
                ? v.labelNumberShortcutMode
                : undefined,
            labelShortcutCombo:
              v.labelShortcutCombo === "cmd_l" ||
              v.labelShortcutCombo === "cmd_shift_l" ||
              v.labelShortcutCombo === "both"
                ? v.labelShortcutCombo
                : undefined,
          });
          syncHeaderLabelsPreferences({
            enabled:
              typeof v.showWorkspaceLabelsInHeader === "boolean"
                ? v.showWorkspaceLabelsInHeader
                : undefined,
          });
          if (isWorkspaceLabelsHeaderButtonMode(v.workspaceLabelsHeaderButtonMode)) {
            setWorkspaceLabelsHeaderButtonMode(
              v.workspaceLabelsHeaderButtonMode,
              "host_settings",
              { onlyIfDefault: true },
            );
          }
          if (isWorkspacePinHeaderButtonMode(v.workspacePinHeaderButtonMode)) {
            setWorkspacePinHeaderButtonMode(
              v.workspacePinHeaderButtonMode,
              "host_settings",
              { onlyIfDefault: true },
            );
          }
          if (isWorkspaceMoveHeaderButtonMode(v.workspaceMoveHeaderButtonMode)) {
            setWorkspaceMoveHeaderButtonMode(
              v.workspaceMoveHeaderButtonMode,
              "host_settings",
              { onlyIfDefault: true },
            );
          }
          syncProjectPickerShortcutPrefs({
            enabled: typeof v.enableProjectPickerShortcut === "boolean" ? v.enableProjectPickerShortcut : undefined,
            preset:
              typeof v.projectPickerShortcutPreset === "string"
                ? (v.projectPickerShortcutPreset as ProjectPickerShortcutPreset)
                : undefined,
            customShortcut:
              typeof v.projectPickerCustomShortcut === "string"
                ? v.projectPickerCustomShortcut
                : undefined,
            enableDigits:
              typeof v.enableProjectPickerQuickDigits === "boolean"
                ? v.enableProjectPickerQuickDigits
                : undefined,
            digitMode:
              v.projectPickerDigitMode === "modifier-only" ||
              v.projectPickerDigitMode === "empty-search"
                ? v.projectPickerDigitMode
                : undefined,
          });
          syncSidebarGroupingShortcutPrefs({
            enabled:
              typeof v.enableSidebarGroupingShortcuts === "boolean"
                ? v.enableSidebarGroupingShortcuts
                : undefined,
            preset:
              typeof v.sidebarGroupingPreset === "string"
                ? (v.sidebarGroupingPreset as SidebarGroupingPreset)
                : undefined,
            projectShortcut:
              typeof v.sidebarGroupingProjectShortcut === "string"
                ? v.sidebarGroupingProjectShortcut
                : undefined,
            statusShortcut:
              typeof v.sidebarGroupingStatusShortcut === "string"
                ? v.sidebarGroupingStatusShortcut
                : undefined,
            toggleOnRePress:
              typeof v.sidebarGroupingToggleOnRePress === "boolean"
                ? v.sidebarGroupingToggleOnRePress
                : undefined,
          });
          syncPinPrefixPrefs({
            enabled:
              typeof v.enablePinTitlePrefix === "boolean"
                ? v.enablePinTitlePrefix
                : undefined,
            prefix:
              typeof v.pinTitlePrefix === "string"
                ? v.pinTitlePrefix
                : undefined,
          });
          syncQuotaQueuePrefs({
            enabled:
              typeof v.enableQuotaQueueGuard === "boolean"
                ? v.enableQuotaQueueGuard
                : undefined,
            autoDrain:
              typeof v.quotaQueueAutoDrain === "boolean"
                ? v.quotaQueueAutoDrain
                : undefined,
          });
          syncChartWidthPreferences({
            enabled:
              typeof v.enableChartWidthResize === "boolean"
                ? v.enableChartWidthResize
                : undefined,
            antiCrushWideTables:
              typeof v.antiCrushWideTables === "boolean"
                ? v.antiCrushWideTables
                : undefined,
            columnReorderEnabled:
              typeof v.enableTableColumnReorder === "boolean"
                ? v.enableTableColumnReorder
                : undefined,
            defaultWidthMode:
              v.defaultChartWidthMode === "wide" || v.defaultChartWidthMode === "auto"
                ? v.defaultChartWidthMode
                : undefined,
          });
          syncMediaPlayerPrefs({
            autoAssociateMediaPanels:
              typeof v.autoAssociateMediaPanels === "boolean"
                ? v.autoAssociateMediaPanels
                : undefined,
            enableInlineChatMediaPlayer:
              typeof v.enableInlineChatMediaPlayer === "boolean"
                ? v.enableInlineChatMediaPlayer
                : undefined,
            enableAutoTranscode:
              typeof v.enableMediaAutoTranscode === "boolean"
                ? v.enableMediaAutoTranscode
                : undefined,
            autoplayOnTabOpen:
              typeof v.mediaAutoplayOnOpen === "boolean" ? v.mediaAutoplayOnOpen : undefined,
            defaultLoop: typeof v.mediaDefaultLoop === "boolean" ? v.mediaDefaultLoop : undefined,
            defaultPlaybackRate:
              v.mediaDefaultPlaybackRate !== undefined
                ? Number(v.mediaDefaultPlaybackRate) || 1
                : undefined,
          });
          syncMoveThreadPrefs({
            enabled:
              typeof v.enableMoveThreadShortcut === "boolean"
                ? v.enableMoveThreadShortcut
                : undefined,
            shortcutPreset:
              v.moveThreadShortcutPreset === "alt_m" ||
              v.moveThreadShortcutPreset === "cmd_ctrl_m" ||
              v.moveThreadShortcutPreset === "ctrl_shift_m" ||
              v.moveThreadShortcutPreset === "custom"
                ? (v.moveThreadShortcutPreset as MoveThreadShortcutPreset)
                : undefined,
            customShortcut:
              typeof v.moveThreadCustomShortcut === "string"
                ? v.moveThreadCustomShortcut
                : undefined,
            defaultMode:
              v.moveThreadDefaultMode === "move_cwd" || v.moveThreadDefaultMode === "project_only"
                ? (v.moveThreadDefaultMode as MoveThreadMode)
                : undefined,
            includeChildWorkspacesByDefault:
              typeof v.moveThreadIncludeChildWorkspaces === "boolean"
                ? v.moveThreadIncludeChildWorkspaces
                : undefined,
          });
        }
      })
      .catch(() => {});

    runInstaller("pin-title-prefix", () =>
      installPinTitlePrefixSync({
        win: getWebWindow() as Window | null,
        onApplyTitle: async (ctx) => {
          const win = getWebWindow();
          const doc = win?.document ?? null;
          if (doc && ctx.nextTitle) {
            synchronizeWorkspaceTitleDom(doc, win, ctx.workspaceId, ctx.nextTitle);
          }
          await ownerSaver.saveTitle({
            workspaceId: ctx.workspaceId,
            title: ctx.nextTitle,
            source: "pin-prefix",
            explicitServerId: ctx.serverId,
          });
        },
      }),
    );

    runInstaller("sidebar-default-collapse", () => installSidebarDefaultCollapse());

    runInstaller("sidebar-child-sessions", () => {
      const cleanup = installSidebarChildSessions(undefined, {
        // What this window's sidebar shows, so agents can read it (~/.paseo/file-inspector-finder/sidebar-lights.json).
        onLights: (report) => {
          void client.rpc(reportSidebarLightsRpc, report).catch(() => {});
        },
        manageChildSessions: (input) => client.rpc(manageChildSessionsRpc, input),
        getLocale: () => client.i18n.locale,
        showToast: (msg, opts) => {
          const win = getWebWindow();
          const doc = win?.document ?? null;
          if (doc && win) showFinderNoticeToast(doc, win, msg, opts?.variant === "error");
        },
        openRacePanel: () => {
          void openMultiModelRaceModal(raceModalOptions, { initialTab: "races" });
        },
        getStandDownOnConflict: () =>
          readStandDownOnLegacyConflictPref(getWebWindow() as Window | null),
        getLegacyPeerDetected: () =>
          getLegacyPeerState((getWebWindow() ?? undefined) as unknown as Window | undefined).detected,
        win: getWebWindow() as Window | null,
      });
      // D9 / D10: capture the sidebar handle immediately after installSidebarChildSessions returns
      // and publish it on the leader's registry entry so an older copy clobbering window.__paseoFinderSidebarChildSessions
      // can never blind Settings or getLegacyPeerState().
      const published = (
        activeWin as unknown as {
          __paseoFinderSidebarChildSessions?: SidebarConflictHandle | null;
        } | null
      )?.__paseoFinderSidebarChildSessions;
      const sidebarHandle: SidebarConflictHandle = {
        status:
          typeof published?.status === "function"
            ? published.status
            : getSidebarChildSessionsStatus,
        resumeNow:
          typeof cleanup?.resumeNow === "function"
            ? cleanup.resumeNow
            : typeof published?.resumeNow === "function"
              ? published.resumeNow
              : undefined,
      };
      activeSidebarConflictHandle = sidebarHandle;
      windowLeader?.setSidebarHandle(sidebarHandle);
      return () => {
        if (activeSidebarConflictHandle === sidebarHandle) {
          activeSidebarConflictHandle = null;
        }
        windowLeader?.setSidebarHandle(null);
        cleanup();
      };
    });

    runInstaller("sidebar-main-session-click", () =>
      installSidebarMainSessionClick(undefined, {
        win: getWebWindow() as Window | null,
      }),
    );

    runInstaller("settings-search", () =>
      installSettingsSearch({ getLocale: () => client.i18n.locale }),
    );

    runInstaller("smart-clipboard-copy", () => installSmartClipboardCopy());

    runInstaller("markdown-doc-copy", () =>
      installMarkdownDocCopy({
        getLocale: () => client.i18n.locale,
        getActiveWorkspaceId: () => {
          const win = getWebWindow();
          const doc = win?.document;
          return (doc ? resolveCurrentActiveWorkspaceId(doc, win) : null) ?? lastKnownWorkspaceId;
        },
        getWorkspaceRoot: (wsId) => lookupWorkspaceDirectoryInHostStore(wsId ?? lastKnownWorkspaceId),
        readMarkdownSource: async ({ filePath, workspaceId }) => {
          const activeWs = workspaceId ?? lastKnownWorkspaceId;
          const ownerWs = findOwningWorkspaceIdForPath(filePath).workspaceId ?? activeWs;
          return client.rpc(readMarkdownSourceRpc, {
            filePath,
            workspaceId: ownerWs,
            workspaceRoot: lookupWorkspaceDirectoryInHostStore(ownerWs),
          });
        },
        revealFileInFinder: async ({ filePath, workspaceId, target }) => {
          const activeWs = workspaceId ?? lastKnownWorkspaceId;
          const ownerWs = findOwningWorkspaceIdForPath(filePath).workspaceId ?? activeWs;
          return client.rpc(openFileTargetRpc, {
            workspaceId: ownerWs,
            workspaceRoot: lookupWorkspaceDirectoryInHostStore(ownerWs),
            path: filePath,
            target,
          });
        },
      }),
    );

    runInstaller("markdown-table", () => registerMarkdownTableEnhancer());

    runInstaller("markdown-link", () =>
      installMarkdownLinkNavigationEnhancer({
        resolveLinkRpc: (input) => client.rpc(resolveMarkdownLinkRpc, input),
        openDirectoryFallback: async (absPath, workspaceId) => {
          await client.rpc(openFileTargetRpc, {
            workspaceId,
            path: absPath,
            target: "finder-folder",
          });
        },
      }),
    );

    runInstaller("chart-width", () =>
      installChartWidthEnhancer({
        getLocale: () => client.i18n.locale,
        onReorderPreviewTable: async ({
          table,
          tableIndex,
          prevHeaders,
          firstRowCells,
          columnOrder,
        }) => {
          const win = getWebWindow();
          const doc = win?.document ?? (typeof document !== "undefined" ? document : null);
          if (!doc) return null;
          const activeWsId = resolveCurrentActiveWorkspaceId(doc as never, win) ?? undefined;
          const filePath = resolveActivePreviewFilePath(
            doc as unknown as Document,
            win,
            activeWsId,
            table,
          );
          if (!filePath || !/\.(md|mdx|markdown)$/i.test(filePath)) {
            return null;
          }
          const ownerWs = findOwningWorkspaceIdForPath(filePath).workspaceId ?? activeWsId;
          const workspaceRoot = lookupWorkspaceDirectoryInHostStore(ownerWs ?? activeWsId);
          const queueKey = `${ownerWs ?? "default"}:${filePath}`;
          return previewTableWrites.run(queueKey, () =>
            client.rpc(reorderMarkdownTableRpc, {
              filePath,
              workspaceId: ownerWs,
              workspaceRoot,
              tableIndex,
              expectedHeaders: prevHeaders,
              firstRowCells,
              columnOrder,
            }),
          );
        },
      }),
    );

    runInstaller("mermaid", () => installMermaidEnhancer({ getLocale: () => client.i18n.locale }));

    runInstaller("session-time", () => installDesktopSessionTimeEnhancer());

    runInstaller("quote-reply", () => installQuoteReply({ getLocale: () => client.i18n.locale }));

    runInstaller("commit-origin", () =>
      installCommitOriginPills({
        call: (def, input) => client.rpc(def as never, input as never) as never,
        getLocale: () => client.i18n.locale,
      }),
    );

    runInstaller("session-ref-text", () =>
      installSessionRefText({ getLocale: () => client.i18n.locale }),
    );

    runInstaller("entity-link", () =>
      installEntityLinkEnhancer({
        resolveEntities: (input) => client.rpc(resolveEntityRefsRpc, input),
        openEntityLink: (input) => client.rpc(openEntityLinkRpc, input),
        manageEntityLinks: (input) => client.rpc(manageEntityLinksRpc, input),
        resolveMarkdownLink: (input) => client.rpc(resolveMarkdownLinkRpc, input),
        openFileTarget: (input) => client.rpc(openFileTargetRpc, input),
        openCadenceId: (cadenceId) => openScheduleRunsByCadenceId(cadenceId),
        getLocale: () => client.i18n.locale,
      }),
    );

    runInstaller("subagents-tree", () =>
      installDesktopSubagentsTreeEnhancer({
        call: (def, input) => client.rpc(def as never, input as never) as never,
        getLocale: () => client.i18n.locale,
      }),
    );

    runInstaller("session-lineage", () =>
      installDesktopSessionLineageEnhancer({
        call: (def, input) => client.rpc(def as never, input as never) as never,
        getLocale: () => client.i18n.locale,
      }),
    );

    runInstaller("command-center-thread-search", () =>
      installCommandCenterThreadSearch(
        {
          call: (def, input) => client.rpc(def as never, input as never) as never,
          getLocale: () => client.i18n.locale,
          showToast: (msg, opts) => {
            const win = getWebWindow();
            const doc = win?.document ?? null;
            if (doc && win) showFinderNoticeToast(doc, win, msg, opts?.variant === "error");
          },
        },
        getWebWindow() as Window | null,
      ),
    );

    runInstaller("multi-model-race", () => installMultiModelRaceEnhancer(raceModalOptions));

    runInstaller("move-thread", () => installMoveThreadEnhancer(moveThreadOptions));

    runInstaller("doc-preview", () =>
      installDesktopDocPreviewEnhancer({
        getLocale: () => client.i18n.locale,
      }),
    );

    runInstaller("media-player", () => installMediaPlayerEnhancer(getWebWindow()));
    runInstaller("inline-chat-media-player", () => {
      const cleanup = installInlineChatMediaPlayer({
        inspectMedia: (input) => client.rpc(inspectMediaRpc, input),
        getLocale: () => client.i18n.locale,
      });
      const mediaBridge = (globalThis as unknown as {
        __paseoFinderMediaPlayer?: Record<string, unknown>;
      }).__paseoFinderMediaPlayer;
      if (mediaBridge && typeof mediaBridge === "object") {
        mediaBridge.inspect = (filePath: string) =>
          client.rpc(inspectMediaRpc, {
            workspaceId: lastKnownWorkspaceId,
            workspaceRoot: lookupWorkspaceDirectoryInHostStore(lastKnownWorkspaceId),
            path: filePath,
            includeWaveform: true,
            preparePlayable: true,
          });
        mediaBridge.openTab = (filePath: string, wsId?: string) =>
          openResolvedFileInPaseoWorkspace(filePath, {
            workspaceId: wsId ?? lastKnownWorkspaceId,
          });
      }
      return cleanup;
    });

    runInstaller("image-zoom", () =>
      installImageZoomEnhancer(getWebWindow() as Window | null),
    );

    runInstaller("compaction-context", () =>
      installCompactionAndContextEnhancer({
        win: getWebWindow() as Window | null,
        call: (def, input) => client.rpc(def, input),
        getLocale: () => client.i18n.locale,
      }),
    );

    runInstaller("intake-decisions", () =>
      installIntakeDecisionsEnhancer(
        getWebWindow(),
        (input) => client.rpc(manageIntakeDecisionsRpc, input),
      ),
    );

    runInstaller("quota-queue-guard", () =>
      installQuotaQueueGuard({
        win: getWebWindow() as Window | null,
        rpcCall: (input) => client.rpc(manageQuotaQueueRpc, input),
        getLocale: () => client.i18n.locale,
      }),
    );

    runInstaller("new-workspace-dedupe", () =>
      installNewWorkspaceDedupe({
        win: getWebWindow() as (Window & typeof globalThis) | null,
      }),
    );

    runInstaller("send-ack-guard", () => {
      const guard = installSendAckGuard({
        win: getWebWindow() as (Window & typeof globalThis) | null,
        verifyReceipt: (input) => client.rpc(verifySendReceiptRpc, input),
      });
      return () => guard.dispose();
    });

    runInstaller("header-labels", () =>
      installHeaderLabels({
        getLocale: () => client.i18n.locale,
        getFallbackWorkspaceId: () => lastKnownWorkspaceId,
        onOpenLabelsBar: () => triggerQuickThreadMetadataBar("labels"),
        onFetchWorkspaceLabels: async (explicitWorkspaceId) => {
          const res = await client.rpc(manageWorkspaceLabelsRpc, {
            action: "inspect",
            workspaceId: explicitWorkspaceId ?? lastKnownWorkspaceId,
          });
          if (!res.ok) return null;
          return {
            workspaceId: res.workspaceId,
            assignedLabels: res.assignedLabels,
            catalog: res.catalog,
          };
        },
      }),
    );

    runInstaller("model-routing-schedules-btn", () =>
      installModelRoutingSchedulesButton(
        (input) => client.rpc(manageModelRoutingRpc, input),
        getWebWindow(),
      ),
    );

    windowLeader?.captureOwnedGlobals();
    // Review A3 Item 10: always sync failedInstallers (including [] on clean start) to clear stale start failures.
    windowLeader?.setFailedInstallers(failedInstallers);

    // Item 9 + D20 (R5): Flap ledger reporter — 30 s change throttle, 5 min heartbeat (paused when hidden),
    // 30 s RPC timeout racing with late-answer ignore, non-silent RPC failure tracking & exponential backoff.
    let lastFlapSig = "";
    let lastFlapSentAtMs = 0;
    let flapReportInFlight = false;
    let flapReportSeq = 0;
    let activeFlapReportSeq = 0;
    let activeFlapTimeout: ReturnType<typeof setTimeout> | null = null;
    let flapConsecutiveFailures = 0;
    let flapNextRetryAtMs = 0;
    const mergeSidebarTelemetryCounts = (
      base: Record<string, number>,
      win: Window | null | undefined,
    ): Record<string, number> => {
      const sidebarCounts = getSidebarChildSessionsTelemetryCounts(win?.document ?? null);
      const mainClickStatus = getSidebarMainSessionClickStatus(win);
      return {
        ...base,
        [SIDEBAR_TELEMETRY_BLOCKS_ON_SCREEN_KEY]: sidebarCounts.blocksOnScreen,
        [SIDEBAR_TELEMETRY_TOGGLES_ON_SCREEN_KEY]: sidebarCounts.togglesOnScreen,
        [SIDEBAR_TELEMETRY_MAIN_CLICKS_CORRECTED_KEY]: mainClickStatus.correctedCount,
      };
    };

    const flushFlapLedger = () => {
      if (lifetime.signal.aborted || epoch !== domWritersEpoch) return;
      const leaderHandle = windowLeader;
      const agg = getFlapAggregate(activeWin as Window | null);
      const mergedEventCounts = mergeSidebarTelemetryCounts(
        agg.eventCounts,
        activeWin as Window | null,
      );
      let report: FlapReport;
      if (leaderHandle) {
        if (leaderHandle.getRole() !== "leader") return;
        const status = leaderHandle.probeLegacyPeer();
        const conflict = getSidebarConflictState(activeWin as Window | null);
        report = {
          instanceId: leaderHandle.instanceId,
          role: status.role,
          protocol: status.protocol,
          version: status.version,
          buildId: status.buildId,
          clientKind: detectClientKind(
            (activeWin as { navigator?: { userAgent?: string } } | null)?.navigator?.userAgent,
            activeWin,
          ),
          sidebarConflictMode: conflict?.mode ?? null,
          registeredCount: status.registered.length,
          legacyPeerDetected: status.legacyPeerDetected,
          evidence: status.evidence,
          failedInstallers: status.failedInstallers.slice(0, 16),
          bucketWindowMs: agg.bucketWindowMs,
          totalFlaps: agg.totalFlaps,
          last10mTotal: agg.last10mTotal,
          counts: agg.counts,
          last10mCounts: agg.last10mCounts,
          eventCounts: mergedEventCounts,
          last10mEventCounts: agg.last10mEventCounts,
          lastFlapAt: agg.lastFlapAt,
        };
      } else if (fallbackStateRecord?.mode === "fallback-single") {
        report = {
          instanceId: fallbackStateRecord.instanceId,
          role: "leader",
          protocol: POWERPACK_WINDOW_PROTOCOL,
          version: POWERPACK_VERSION,
          buildId: clientBuildId,
          clientKind: detectClientKind(
            (activeWin as { navigator?: { userAgent?: string } } | null)?.navigator?.userAgent,
            activeWin,
          ),
          sidebarConflictMode:
            activeSidebarConflictHandle?.status?.()?.conflict?.mode === "stood-down"
              ? "stood-down"
              : activeSidebarConflictHandle?.status?.()?.conflict?.mode === "active"
                ? "active"
                : null,
          registeredCount: 0,
          legacyPeerDetected: false,
          evidence: [],
          failedInstallers: lastFailedInstallers.slice(0, 16),
          registrationMode: fallbackStateRecord.mode,
          registrationError: fallbackStateRecord.error,
          bucketWindowMs: agg.bucketWindowMs,
          totalFlaps: agg.totalFlaps,
          last10mTotal: agg.last10mTotal,
          counts: agg.counts,
          last10mCounts: agg.last10mCounts,
          eventCounts: mergedEventCounts,
          last10mEventCounts: agg.last10mEventCounts,
          lastFlapAt: agg.lastFlapAt,
        };
      } else {
        return;
      }
      const sig = flapReportSignature(report);
      const nowMs = Date.now();
      if (
        !shouldSendFlapReport({
          sig,
          lastSentSig: lastFlapSig,
          lastSentAtMs: lastFlapSentAtMs,
          nowMs,
          inFlight: flapReportInFlight,
          consecutiveFailures: flapConsecutiveFailures,
          nextRetryAtMs: flapNextRetryAtMs,
        })
      ) {
        return;
      }
      const reqSeq = ++flapReportSeq;
      activeFlapReportSeq = reqSeq;
      flapReportInFlight = true;
      let settled = false;
      let reqTimeout: ReturnType<typeof setTimeout> | null = null;
      const clearReqTimeout = () => {
        if (reqTimeout !== null) {
          clearTimeout(reqTimeout);
          if (activeFlapTimeout === reqTimeout) {
            activeFlapTimeout = null;
          }
          reqTimeout = null;
        }
      };
      const recordFailure = (rpcErr: unknown) => {
        if (settled) return;
        settled = true;
        clearReqTimeout();
        if (activeFlapReportSeq === reqSeq) {
          flapReportInFlight = false;
        }
        const failAt = Date.now();
        flapConsecutiveFailures += 1;
        flapNextRetryAtMs = failAt + computeFlapReportBackoffMs(flapConsecutiveFailures);
        const safeErr = sanitizeRegistrationErrorFirstLine(rpcErr);
        console.error("[paseo-powerpack] flap ledger report failed:", safeErr);
        recordFlapReporterOutcome(activeWin as Window | null, {
          ok: false,
          atMs: failAt,
          error: rpcErr,
        });
      };
      reqTimeout = setTimeout(() => {
        recordFailure(new Error("report_flaps timed out"));
      }, FLAP_REPORT_RPC_TIMEOUT_MS);
      activeFlapTimeout = reqTimeout;
      void client
        .rpc(reportFlapLedgerRpc, report)
        .then((res) => {
          // D20 (R5): ignore late answers arriving after timeout or teardown
          if (settled || epoch !== domWritersEpoch || lifetime.signal.aborted) return;
          if (res && res.ok === false) {
            recordFailure(new Error("report_flaps returned ok=false"));
            return;
          }
          settled = true;
          clearReqTimeout();
          if (activeFlapReportSeq === reqSeq) {
            flapReportInFlight = false;
          }
          flapConsecutiveFailures = 0;
          flapNextRetryAtMs = 0;
          lastFlapSig = sig;
          lastFlapSentAtMs = Date.now();
          recordFlapReporterOutcome(activeWin as Window | null, { ok: true, atMs: lastFlapSentAtMs });
        })
        .catch((rpcErr) => {
          if (epoch !== domWritersEpoch || lifetime.signal.aborted) return;
          recordFailure(rpcErr);
        });
    };

    runInstaller("flap-ledger-reporter", () => {
      const interval = createVisibilityAwareInterval(
        "flap-ledger-reporter",
        flushFlapLedger,
        10_000,
        {
          win: activeWin as never,
          doc: activeWin?.document as never,
          shouldRun: () => epoch === domWritersEpoch && !lifetime.signal.aborted,
        },
      );
      // Emit one initial boot witness even when the Electron window is occluded
      // behind another app (visibilityState === "hidden"), while keeping ongoing
      // 10s polling paused until the window becomes visible.
      let bootFlapTimer: ReturnType<typeof setTimeout> | null =
        (activeWin?.document as Document | undefined)?.visibilityState === "hidden"
          ? setTimeout(() => {
              bootFlapTimer = null;
              if (
                epoch === domWritersEpoch &&
                !lifetime.signal.aborted &&
                lastFlapSentAtMs === 0 &&
                !flapReportInFlight
              ) {
                flushFlapLedger();
              }
            }, 1_500)
          : null;
      return () => {
        if (bootFlapTimer !== null) {
          clearTimeout(bootFlapTimer);
          bootFlapTimer = null;
        }
        if (activeFlapTimeout !== null) {
          clearTimeout(activeFlapTimeout);
          activeFlapTimeout = null;
        }
        interval.stop();
      };
    });
  };

  const stopDomWriters = () => {
    if (!domWritersCleanup) return;
    domWritersEpoch += 1;
    const cleanup = domWritersCleanup;
    domWritersCleanup = null;
    cleanup();
  };

  const sendFallbackLedgerReportNow = (
    webWin: ReturnType<typeof getWebWindow>,
    fb: { mode: FlapRegistrationMode; error: string; instanceId: string },
  ) => {
    try {
      const agg = getFlapAggregate(webWin as Window | null);
      const sidebarCounts = getSidebarChildSessionsTelemetryCounts(
        (webWin?.document ?? null) as Document | null,
      );
      const mainClickStatus = getSidebarMainSessionClickStatus(webWin as Window | null);
      const fallbackReport: FlapReport = {
        instanceId: fb.instanceId,
        role: fb.mode === "fallback-single" ? "leader" : "standby",
        protocol: POWERPACK_WINDOW_PROTOCOL,
        version: POWERPACK_VERSION,
        buildId: clientBuildId,
        clientKind: detectClientKind(
          (webWin as { navigator?: { userAgent?: string } } | null)?.navigator?.userAgent,
          webWin,
        ),
        sidebarConflictMode: null,
        registeredCount: 0,
        legacyPeerDetected: false,
        evidence: [],
        failedInstallers: lastFailedInstallers.slice(0, 16),
        registrationMode: fb.mode,
        registrationError: fb.error,
        bucketWindowMs: agg.bucketWindowMs,
        totalFlaps: agg.totalFlaps,
        last10mTotal: agg.last10mTotal,
        counts: agg.counts,
        last10mCounts: agg.last10mCounts,
        eventCounts: {
          ...agg.eventCounts,
          [SIDEBAR_TELEMETRY_BLOCKS_ON_SCREEN_KEY]: sidebarCounts.blocksOnScreen,
          [SIDEBAR_TELEMETRY_TOGGLES_ON_SCREEN_KEY]: sidebarCounts.togglesOnScreen,
          [SIDEBAR_TELEMETRY_MAIN_CLICKS_CORRECTED_KEY]: mainClickStatus.correctedCount,
        },
        last10mEventCounts: agg.last10mEventCounts,
        lastFlapAt: agg.lastFlapAt,
      };
      let fbSettled = false;
      let fbTimeout: ReturnType<typeof setTimeout> | null = null;
      const clearFbTimeout = () => {
        if (fbTimeout !== null) {
          clearTimeout(fbTimeout);
          fbTimeout = null;
        }
      };
      const recordFbFail = (rpcErr: unknown) => {
        if (fbSettled || lifetime.signal.aborted) return;
        fbSettled = true;
        clearFbTimeout();
        const safeErr = sanitizeRegistrationErrorFirstLine(rpcErr);
        console.error("[paseo-powerpack] fallback flap ledger report failed:", safeErr);
        recordFlapReporterOutcome(webWin as Window | null, {
          ok: false,
          atMs: Date.now(),
          error: rpcErr,
        });
      };
      fbTimeout = setTimeout(() => {
        recordFbFail(new Error("report_flaps timed out"));
      }, FLAP_REPORT_RPC_TIMEOUT_MS);
      void client
        .rpc(reportFlapLedgerRpc, fallbackReport)
        .then((res) => {
          if (fbSettled || lifetime.signal.aborted) return;
          if (res && res.ok === false) {
            recordFbFail(new Error("report_flaps fallback returned ok=false"));
            return;
          }
          fbSettled = true;
          clearFbTimeout();
          recordFlapReporterOutcome(webWin as Window | null, { ok: true, atMs: Date.now() });
        })
        .catch((rpcErr) => {
          recordFbFail(rpcErr);
        });
    } catch {
      // Never throw from fallback telemetry
    }
  };

  let stopLocalityWatch: (() => void) | null = null;

  const registerNormalLeader = (explicitId?: string): void => {
    const webWin = getWebWindow();
    const initialLocality = resolveOwnHostLocality(webWin);
    windowLeader = registerWindowLeader({
      win: webWin as Window | null,
      instanceId: explicitId,
      protocol: POWERPACK_WINDOW_PROTOCOL,
      version: POWERPACK_VERSION,
      hostLocality: initialLocality,
      buildId: clientBuildId,
      isAlive: () => !lifetime.signal.aborted,
      onRoleChange(role) {
        if (role === "leader") {
          startDomWriters();
        } else {
          stopDomWriters();
        }
      },
    });
    if (windowLeader.getRole() === "leader") {
      windowLeader.captureOwnedGlobals();
      if (activeSidebarConflictHandle) {
        windowLeader.setSidebarHandle(activeSidebarConflictHandle);
      }
      // Review A3 Item 10: always sync failedInstallers (including [] on clean start).
      windowLeader.setFailedInstallers(lastFailedInstallers);
    }
    stopLocalityWatch?.();
    stopLocalityWatch = null;
    if (initialLocality === "unknown" && !lifetime.signal.aborted) {
      const boundLeader = windowLeader;
      stopLocalityWatch = watchOwnHostLocalityHydration({
        win: webWin,
        signal: lifetime.signal,
        onResolved(locality) {
          if (lifetime.signal.aborted || windowLeader !== boundLeader) return;
          boundLeader.setHostLocality(locality);
        },
      });
    }
  };

  const armPassiveFallbackTakeover = (
    webWin: ReturnType<typeof getWebWindow>,
    fallbackId: string,
  ) => {
    if (unsubscribePassiveTakeover) return;
    let reentering = false;
    unsubscribePassiveTakeover = subscribeRegistryChangesDefensive(
      webWin as Window | null,
      () => {
        if (
          reentering ||
          lifetime.signal.aborted ||
          windowLeader ||
          !fallbackStateRecord ||
          fallbackStateRecord.instanceId !== fallbackId
        ) {
          return;
        }
        // D22 (R2 / X2): a `fallback-single` copy yields on its own when any live electable
        // registry leader appears (including an older build that does not know the fallback Map).
        if (fallbackStateRecord.mode === "fallback-single") {
          if (!hasLiveElectableRegistryEntry(webWin as Window | null, fallbackId)) {
            return;
          }
          reentering = true;
          try {
            stopDomWriters();
            fallbackStateRecord.mode = "fallback-passive";
            recordWindowFallbackRecord(webWin as Window | null, {
              ownerId: fallbackId,
              mode: "fallback-passive",
              error: fallbackStateRecord.error,
              isAlive: () => !lifetime.signal.aborted,
              stopWriters: () => {
                stopDomWriters();
                if (fallbackStateRecord?.instanceId === fallbackId) {
                  fallbackStateRecord.mode = "fallback-passive";
                }
              },
            });
          } finally {
            reentering = false;
          }
          return;
        }
        // F3 / D21: passive fallback copy takes over once no live leader or fallback-single writer remains.
        if (domWritersCleanup) {
          return;
        }
        if (hasLiveElectableLeader(webWin as Window | null, fallbackId)) {
          return;
        }
        reentering = true;
        try {
          // F3: original leader left -> try normal registration first; fall back to fallback-single if it still throws.
          registerNormalLeader(fallbackId);
          clearWindowFallbackRecordForOwner(webWin as Window | null, fallbackId);
          fallbackStateRecord = null;
          unsubscribePassiveTakeover?.();
          unsubscribePassiveTakeover = null;
        } catch (retryErr) {
          const partialRetryLeader = windowLeader as WindowLeaderHandle | null;
          if (partialRetryLeader) {
            try {
              partialRetryLeader.dispose();
            } catch {
              // Ignore
            }
            windowLeader = null;
          }
          stopDomWriters();
          const retryErrorLine = sanitizeRegistrationErrorFirstLine(retryErr);
          fallbackStateRecord = {
            mode: "fallback-single",
            error: retryErrorLine,
            instanceId: fallbackId,
          };
          recordWindowFallbackRecord(webWin as Window | null, {
            ownerId: fallbackId,
            mode: "fallback-single",
            error: retryErrorLine,
            isAlive: () => !lifetime.signal.aborted,
            stopWriters: () => {
              stopDomWriters();
              if (fallbackStateRecord?.instanceId === fallbackId) {
                fallbackStateRecord.mode = "fallback-passive";
              }
            },
          });
          startDomWriters();
          sendFallbackLedgerReportNow(webWin, fallbackStateRecord);
        } finally {
          reentering = false;
        }
      },
    );
  };

  try {
    registerNormalLeader();
  } catch (err) {
    // F4: if registerWindowLeader had succeeded before a post-registration step threw,
    // dispose the registered handle and stop writers FIRST so no orphaned leader remains.
    const partialLeader = windowLeader as WindowLeaderHandle | null;
    if (partialLeader) {
      try {
        partialLeader.dispose();
      } catch {
        // Ignore teardown errors during fallback
      }
      windowLeader = null;
    }
    stopDomWriters();

    // F1 / F2 / F3 / F7: single pure check for any live electable entry or fallback-single writer.
    const webWin = getWebWindow();
    const fallbackInstanceId = `pp-fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const otherLeaderActive = hasLiveElectableLeader(webWin as Window | null, fallbackInstanceId);
    const mode: FlapRegistrationMode = otherLeaderActive ? "fallback-passive" : "fallback-single";
    const errorLine = sanitizeRegistrationErrorFirstLine(err);
    fallbackStateRecord = { mode, error: errorLine, instanceId: fallbackInstanceId };
    console.error(`[paseo-powerpack] registerWindowLeader failed (${mode}):`, err);

    recordWindowFallbackRecord(webWin as Window | null, {
      ownerId: fallbackInstanceId,
      mode,
      error: errorLine,
      isAlive: () => !lifetime.signal.aborted,
      stopWriters: () => {
        stopDomWriters();
        if (fallbackStateRecord?.instanceId === fallbackInstanceId) {
          fallbackStateRecord.mode = "fallback-passive";
        }
      },
    });
    // F3: subscribe defensively so a passive copy (or a fallback-single later stopped by F2)
    // wakes up and takes over if the window's leader leaves.
    armPassiveFallbackTakeover(webWin, fallbackInstanceId);

    if (mode === "fallback-single") {
      startDomWriters();
    }
    sendFallbackLedgerReportNow(webWin, fallbackStateRecord);
  }

  client.addCommandCenterItem({
    id: "toggle-workspace-pin",
    title: pluginTranslations.message("commands.toggleWorkspacePin"),
    icon: "Pin",
    keywords: ["pin", "unpin", "top", "thread", "workspace", "置顶", "取消置顶"],
    context: "workspace",
    async onSelect({ workspace }) {
      await toggleWorkspacePinFromHeader(workspace.id);
    },
  });

  client.addSlashCommand({
    name: "pin",
    description: pluginTranslations.message("commands.pinSlashDescription"),
    argumentHint: pluginTranslations.message("commands.pinSlashHint"),
    context: "workspace",
    async onSubmit({ workspace, args }) {
      const explicitPinned = parsePinSlashArgument(args);
      await toggleWorkspacePinFromHeader(workspace.id, explicitPinned);
    },
  });

  client.addCommandCenterItem({
    id: "play-latest-media",
    title: pluginTranslations.message("commands.playLatestMedia"),
    icon: "Play",
    keywords: ["play", "audio", "video", "media", "mp3", "wav", "mp4", "mov", "播放", "音频", "视频"],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      const list = await rpc(listWorkspaceMediaRpc, {
        workspaceId: workspace.id,
        workspaceRoot: workspace.directory ?? undefined,
        mediaFilter: "media",
        limit: 1,
      });
      const latest = list.items[0];
      if (latest) {
        openResolvedFileInPaseoWorkspace(latest.absolutePath, {
          workspaceId: workspace.id,
          workspaceRelativePath: latest.relativePath,
        });
      }
    },
  });

  client.addSlashCommand({
    name: "play-media",
    description: pluginTranslations.message("commands.playMediaSlashDescription"),
    argumentHint: pluginTranslations.message("commands.playMediaSlashHint"),
    context: "workspace",
    async onSubmit({ args, workspace, rpc }) {
      const trimmed = args.trim();
      if (!trimmed) {
        const list = await rpc(listWorkspaceMediaRpc, {
          workspaceId: workspace.id,
          workspaceRoot: workspace.directory ?? undefined,
          mediaFilter: "media",
          limit: 1,
        });
        const latest = list.items[0];
        if (latest) {
          openResolvedFileInPaseoWorkspace(latest.absolutePath, {
            workspaceId: workspace.id,
            workspaceRelativePath: latest.relativePath,
          });
        }
        return;
      }
      const res = await rpc(inspectMediaRpc, {
        workspaceId: workspace.id,
        workspaceRoot: workspace.directory ?? undefined,
        path: trimmed,
        includeWaveform: false,
        preparePlayable: false,
      });
      if (res.ok && res.absolutePath) {
        openResolvedFileInPaseoWorkspace(res.absolutePath, {
          workspaceId: workspace.id,
          workspaceRelativePath: res.relativePath,
        });
      } else {
        openResolvedFileInPaseoWorkspace(trimmed, { workspaceId: workspace.id });
      }
    },
  });

  client.addCommandCenterItem({
    id: "refresh-context-window-meter",
    title: "Finder: Refresh Context Window Meter",
    icon: "Gauge",
    keywords: ["context", "compact", "tokens", "meter", "window", "usage"],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      const res = await rpc(inspectAntigravityContextRpc, {
        workspaceId: workspace.id,
        includeCompactionHistory: true,
      });
      const ctl = (globalThis as { __paseoFinderCompactionContext?: { refreshNow?: (ids?: string[]) => Promise<number> } })
        .__paseoFinderCompactionContext;
      if (ctl?.refreshNow && res.items.length > 0) {
        await ctl.refreshNow(res.items.map((i) => i.agentId));
      }
    },
  });

  client.addSlashCommand({
    name: "context-window",
    description: "Refresh live ContextWindowMeter and inspect /compact compaction telemetry",
    argumentHint: "",
    context: "workspace",
    async onSubmit({ workspace, rpc }) {
      const res = await rpc(inspectAntigravityContextRpc, {
        workspaceId: workspace.id,
        includeCompactionHistory: true,
      });
      const ctl = (globalThis as { __paseoFinderCompactionContext?: { refreshNow?: (ids?: string[]) => Promise<number> } })
        .__paseoFinderCompactionContext;
      if (ctl?.refreshNow && res.items.length > 0) {
        await ctl.refreshNow(res.items.map((i) => i.agentId));
      }
    },
  });

  client.addCommandCenterItem({
    id: "preview-latest-document",
    title: "Finder: Preview Latest Workspace Document",
    icon: "FileText",
    keywords: ["pdf", "docx", "xlsx", "pptx", "document", "preview", "compare"],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      const res = await rpc(listSiblingDocumentsRpc, {
        workspaceId: workspace.id,
        workspaceRoot: workspace.directory ?? undefined,
        limit: 4,
      });
      const first = res.items[0];
      if (first) {
        openWorkspaceFileTabsInSidePane(workspace.id, [first.relativePath || first.absolutePath]);
      }
    },
  });

  client.addSlashCommand({
    name: "preview-doc",
    description: "Open one or more PDF / Office documents in Paseo's side preview pane",
    argumentHint: "<path> [second-path ...]",
    context: "workspace",
    async onSubmit({ args, workspace, rpc }) {
      const tokens = args
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (tokens.length > 0) {
        openWorkspaceFileTabsInSidePane(workspace.id, tokens);
        return;
      }
      const res = await rpc(listSiblingDocumentsRpc, {
        workspaceId: workspace.id,
        workspaceRoot: workspace.directory ?? undefined,
        limit: 2,
      });
      const paths = res.items.slice(0, 2).map((i) => i.relativePath || i.absolutePath);
      if (paths.length > 0) {
        openWorkspaceFileTabsInSidePane(workspace.id, paths);
      }
    },
  });

  client.addCommandCenterItem({
    id: "group-sidebar-by-project",
    title: pluginTranslations.message("commands.groupByProject"),
    icon: "Folder",
    keywords: ["group", "grouping", "project", "sidebar", "shortcut"],
    context: "global",
    onSelect() {
      switchSidebarGrouping("project", { trigger: "project" });
    },
  });

  client.addCommandCenterItem({
    id: "group-sidebar-by-status",
    title: pluginTranslations.message("commands.groupByStatus"),
    icon: "CircleDashed",
    keywords: ["group", "grouping", "status", "sidebar", "shortcut"],
    context: "global",
    onSelect() {
      switchSidebarGrouping("status", { trigger: "status" });
    },
  });

  client.addCommandCenterItem({
    id: "toggle-sidebar-grouping",
    title: pluginTranslations.message("commands.toggleSidebarGrouping"),
    icon: "ArrowLeftRight",
    keywords: ["group", "grouping", "toggle", "project", "status", "sidebar"],
    context: "global",
    onSelect() {
      switchSidebarGrouping("toggle", { trigger: "toggle" });
    },
  });

  client.addSlashCommand({
    name: "group",
    description: pluginTranslations.message("commands.groupSlashDescription"),
    argumentHint: pluginTranslations.message("commands.groupSlashHint"),
    context: "workspace",
    onSubmit({ args }) {
      const normalized = args.trim().toLowerCase();
      if (normalized === "project" || normalized === "p" || normalized === "proj") {
        switchSidebarGrouping("project", { trigger: "project" });
      } else if (normalized === "status" || normalized === "s" || normalized === "stat") {
        switchSidebarGrouping("status", { trigger: "status" });
      } else {
        switchSidebarGrouping("toggle", { trigger: "toggle" });
      }
    },
  });

  client.addCommandCenterItem({
    id: "open-intake-decisions",
    title: pluginTranslations.message("commands.openIntakeDecisions"),
    icon: "CheckSquare",
    keywords: ["decision", "decisions", "approve", "blocked", "intake", "queue", "resume"],
    context: "global",
    onSelect({ rpc }) {
      void openIntakeDecisionsDrawer((input) => rpc(manageIntakeDecisionsRpc, input));
    },
  });

  client.addSlashCommand({
    name: "decisions",
    description: pluginTranslations.message("commands.decisionsSlashDescription"),
    argumentHint: pluginTranslations.message("commands.decisionsSlashHint"),
    context: "workspace",
    onSubmit({ args, rpc }) {
      const taskQuery = args.trim() || undefined;
      void openIntakeDecisionsDrawer(
        (input) => rpc(manageIntakeDecisionsRpc, input),
        taskQuery,
      );
    },
  });

  client.addCommandCenterItem({
    id: "sync-harness-model-catalogs",
    title: "Models: Sync & Live-Refresh Latest Models Across All Harnesses",
    icon: "RefreshCw",
    keywords: [
      "models",
      "catalog",
      "sync",
      "hydrogen",
      "gemini",
      "claude",
      "codex",
      "cursor",
      "模型",
      "同步",
      "刷新模型",
    ],
    context: "global",
    async onSelect({ rpc }) {
      await rpc(manageHarnessCatalogsRpc, { action: "sync" });
    },
  });

  client.addSlashCommand({
    name: "sync-models",
    description:
      "Discover and live-refresh latest models and profiles across all Paseo harnesses without restarting (/sync-models [status|sync|refresh])",
    argumentHint: "[status | sync | refresh]",
    context: "workspace",
    async onSubmit({ args, rpc }) {
      const raw = args.trim().toLowerCase();
      const action = raw === "status" ? "status" : raw === "refresh" ? "refresh" : "sync";
      await rpc(manageHarnessCatalogsRpc, { action });
    },
  });

  client.addCommandCenterItem({
    id: "sync-pin-prefixes",
    title: pluginTranslations.message("commands.syncPinPrefixes"),
    icon: "Pin",
    keywords: ["pin", "prefix", "title", "pinned", "置顶", "前缀"],
    context: "global",
    async onSelect() {
      await reconcileAllPinnedNow();
    },
  });

  client.addCommandCenterItem({
    id: "inspect-quota-queue",
    title: pluginTranslations.message("commands.inspectQuotaQueue"),
    icon: "Clock",
    keywords: ["quota", "queue", "429", "cooldown", "rate limit", "排队", "配额"],
    context: "global",
    async onSelect({ rpc }) {
      const res = await rpc(manageQuotaQueueRpc, {
        action: "status",
        source: "command-center",
      });
      const win = getWebWindow();
      if (win?.document) showFinderNoticeToast(win.document, win, res.message, !res.ok);
    },
  });

  client.addSlashCommand({
    name: "quota-queue",
    description: pluginTranslations.message("commands.quotaQueueSlashDescription"),
    argumentHint: "[status | check | drain | release | reset] [agentId]",
    context: "workspace",
    async onSubmit({ args, rpc }) {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const raw = (parts[0] ?? "").toLowerCase();
      const action =
        raw === "check"
          ? "check"
          : raw === "drain"
            ? "drain_one"
            : raw === "release"
              ? "release"
              : raw === "reset"
                ? "reset"
                : "status";
      const win = getWebWindow();
      const loc = win?.location as { pathname?: string; hash?: string } | undefined;
      const routeMatch = loc
        ? /\/agents?\/([a-zA-Z0-9_-]{6,})/.exec(`${loc.pathname ?? ""} ${loc.hash ?? ""}`)
        : null;
      let resolvedAgentId = (parts[1] ?? routeMatch?.[1] ?? "").trim();
      if (!resolvedAgentId && (action === "check" || action === "drain_one" || action === "release")) {
        const st = await rpc(manageQuotaQueueRpc, { action: "status", source: "slash-command" });
        if (st.entries.length > 0) {
          resolvedAgentId = st.entries[0].agentId;
        }
      }
      const res = await rpc(manageQuotaQueueRpc, {
        action,
        agentId: resolvedAgentId || undefined,
        triggerRecoveryIfReady: action === "check" || action === "drain_one",
        source: "slash-command",
      });
      reconcileQuotaQueueFromServer({ ...res, agentId: resolvedAgentId || undefined });
      if (win?.document) showFinderNoticeToast(win.document, win, res.message, !res.ok);
    },
  });

  client.addSlashCommand({
    name: "chart-width",
    description:
      "Adjust or reset Notion-style draggable Markdown table and Mermaid chart widths (/chart-width [wide | auto | reset | status])",
    argumentHint: "[wide | auto | reset | status]",
    context: "workspace",
    async onSubmit({ args }) {
      const arg = args.trim().toLowerCase();
      const win = getWebWindow();
      const doc = win?.document ?? null;
      if (arg === "reset" || arg === "clear") {
        const cleared = clearSavedChartLayouts(doc as unknown as Document | null);
        if (doc && win) {
          showFinderNoticeToast(doc, win, `Cleared ${cleared} saved chart layout(s)`);
        }
        return;
      }
      if (arg === "wide" || arg === "auto") {
        syncChartWidthPreferences({ defaultWidthMode: arg });
        if (doc && win) {
          showFinderNoticeToast(doc, win, `Chart default width mode: ${arg}`);
        }
        return;
      }
      const st = getChartWidthStatus();
      if (doc && win) {
        showFinderNoticeToast(
          doc,
          win,
          `Charts: ${st.tablesEnhanced} tables, ${st.mermaidsEnhanced} diagrams, ${st.savedLayoutsCount} saved`,
        );
      }
    },
  });

  client.addCommandCenterItem({
    id: "open-autofix-control",
    title: pluginTranslations.message("commands.openAutofixControl"),
    icon: "Wrench",
    keywords: [
      "autofix",
      "auto-fix",
      "sentry",
      "bug",
      "fix",
      "helium",
      "model",
      "routing",
      "runtime",
    ],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: AUTOFIX_SCREEN_ID, params: { tab: "autofix" } });
    },
  });

  client.addSlashCommand({
    name: "autofix",
    description: pluginTranslations.message("commands.autofixSlashDescription"),
    argumentHint: pluginTranslations.message("commands.autofixSlashHint"),
    context: "workspace",
    async onSubmit({ args, openScreen }) {
      const arg = args.trim().toLowerCase();
      const tab = arg === "routing" || arg === "models" ? "routing" : "autofix";
      openScreen({ screenId: AUTOFIX_SCREEN_ID, params: { tab } });
    },
  });

  client.addCommandCenterItem({
    id: "open-model-routing",
    title: pluginTranslations.message("commands.openModelRouting"),
    icon: "Sliders",
    keywords: [
      "model",
      "routing",
      "cadence",
      "schedule",
      "bug",
      "fix",
      "helium",
      "hydrogen",
      "flash",
      "default",
    ],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: AUTOFIX_SCREEN_ID, params: { tab: "routing" } });
    },
  });

  client.addSlashCommand({
    name: "model-routing",
    description: pluginTranslations.message(
      "commands.modelRoutingSlashDescription",
    ),
    argumentHint: pluginTranslations.message("commands.modelRoutingSlashHint"),
    context: "workspace",
    async onSubmit({ args, rpc }) {
      const arg = args.trim().toLowerCase();
      const win = getWebWindow();
      if (arg === "sync") {
        const res = await rpc(manageModelRoutingRpc, { action: "sync" });
        if (win?.document) showFinderNoticeToast(win.document, win, res.message, !res.ok);
        return;
      }
      if (arg === "reset") {
        const res = await rpc(manageModelRoutingRpc, {
          action: "reset",
          syncSchedules: true,
        });
        if (win?.document) showFinderNoticeToast(win.document, win, res.message, !res.ok);
        return;
      }
      void openModelRoutingDrawer((input) => rpc(manageModelRoutingRpc, input));
    },
  });

  client.addSlashCommand({
    name: "orchestrator",
    description: "Inspect, probe, or toggle native Antigravity Orchestrator plan-execute routing (/orchestrator [status | probe | live | native | proxy | reset])",
    argumentHint: "[status | probe | live | native | proxy | reset]",
    context: "workspace",
    async onSubmit({ args, rpc }) {
      const arg = args.trim().toLowerCase();
      const win = getWebWindow();
      let res;
      if (arg === "probe" || arg === "verify") {
        res = await rpc(manageOrchestratorHarnessRpc, { action: "probe" });
      } else if (arg === "live" || arg === "live-probe" || arg === "handoff") {
        res = await rpc(manageOrchestratorHarnessRpc, { action: "live_probe" });
      } else if (arg === "native" || arg === "proxy") {
        res = await rpc(manageOrchestratorHarnessRpc, { action: "set_route", route: arg });
      } else if (arg === "reset") {
        res = await rpc(manageOrchestratorHarnessRpc, { action: "reset" });
      } else {
        res = await rpc(manageOrchestratorHarnessRpc, { action: "status" });
      }
      if (win?.document) {
        const recent = res.recentSessions;
        const summary = `${res.message} · route=${res.route} · oauth=${res.nativeAuth.email || "none"} · audit=${recent.nativePlanExecute} native / ${recent.degradedByom} byom`;
        showFinderNoticeToast(win.document, win, summary, !res.ok);
      }
    },
  });

  client.addSlashCommand({
    name: "md-link",
    description:
      "Resolve and open a Markdown link or [[WikiLink]], or inspect link navigation status (/md-link [target | status | reset])",
    argumentHint: "[target | status | reset]",
    context: "workspace",
    async onSubmit({ args, workspace, rpc }) {
      const trimmed = args.trim();
      const win = getWebWindow();
      const doc = win?.document ?? null;
      if (!trimmed || trimmed.toLowerCase() === "status") {
        const st = getMarkdownLinkStatus();
        if (doc && win) {
          showFinderNoticeToast(
            doc,
            win,
            `Links: ${st.wikiLinksConvertedTotal} WikiLinks, ${st.domWikiLinksHealedTotal} healed, ${st.linksResolvedTotal} resolved`,
          );
        }
        return;
      }
      if (trimmed.toLowerCase() === "reset") {
        resetMarkdownLinkPreferences();
        if (doc && win) {
          showFinderNoticeToast(doc, win, "Restored document link defaults");
        }
        return;
      }
      const res = await rpc(resolveMarkdownLinkRpc, {
        rawLink: trimmed,
        workspaceId: workspace.id,
        workspaceRoot: workspace.directory ?? undefined,
      });
      if (res.kind === "web" && res.webUrl) {
        (win as { open?: (u: string, t: string, f: string) => unknown } | null)?.open?.(
          res.webUrl,
          "_blank",
          "noopener",
        );
        if (doc && win) {
          showFinderNoticeToast(doc, win, res.message);
        }
        return;
      }
      if (res.ok && res.resolvedPath) {
        if (res.kind === "directory") {
          await rpc(openFileTargetRpc, {
            workspaceId: workspace.id,
            workspaceRoot: workspace.directory ?? undefined,
            path: res.resolvedPath,
            target: "finder-folder",
          });
        } else {
          openResolvedFileInPaseoWorkspace(res.resolvedPath, {
            workspaceId: workspace.id,
            workspaceRelativePath: res.workspaceRelativePath,
            lineStart: res.lineStart,
            lineEnd: res.lineEnd,
            lineAnchor: res.lineAnchor ?? null,
            headingAnchor: res.headingAnchor,
          });
        }
        if (doc && win) {
          showFinderNoticeToast(doc, win, `Opened ${res.workspaceRelativePath ?? res.resolvedPath}`);
        }
      } else if (doc && win) {
        showFinderNoticeToast(doc, win, res.message, true);
      }
    },
  });

  client.addSlashCommand({
    name: "notion-link",
    description:
      "Resolve and open a Notion ID or URL, or inspect entity link status (/notion-link [id | status | clear | reset])",
    argumentHint: "[id | url | status | clear | reset]",
    context: "workspace",
    async onSubmit({ args, rpc }) {
      const trimmed = args.trim();
      const win = getWebWindow();
      const doc = win?.document ?? null;
      if (!trimmed || trimmed === "status") {
        const st = getEntityLinkStatus();
        const remote = await rpc(manageEntityLinksRpc, { action: "status" }).catch(() => null);
        if (doc && win) {
          showFinderNoticeToast(
            doc,
            win,
            `Entity Links: ${st.preferences.enabled ? "on" : "off"} · target=${st.preferences.notionOpenTarget} · highlights=${st.activePlainTextHighlights} · pills=${st.activeNotionPills} · cache=${remote?.cacheCount ?? st.serverCacheCount}`,
          );
        }
        return;
      }
      if (trimmed === "clear") {
        const res = await rpc(manageEntityLinksRpc, { action: "clear_cache" });
        if (doc && win) showFinderNoticeToast(doc, win, res.message);
        return;
      }
      if (trimmed === "reset") {
        resetEntityLinkPreferences();
        if (doc && win) showFinderNoticeToast(doc, win, "Entity link preferences reset");
        return;
      }
      const resolved = await rpc(resolveEntityRefsRpc, {
        tokens: [trimmed],
        source: "slash-command",
      });
      const hit = resolved.results[0];
      if (!hit || (hit.kind === "not_found" && !hit.webUrl)) {
        if (doc && win) showFinderNoticeToast(doc, win, `Not resolved: ${trimmed}`, true);
        return;
      }
      const st = getEntityLinkStatus();
      const openRes = await rpc(openEntityLinkRpc, {
        url: hit.webUrl ?? hit.desktopUrl ?? trimmed,
        target: st.preferences.notionOpenTarget,
        entityId: hit.compactId ?? undefined,
      });
      const fallbackOpened =
        !openRes.ok &&
        /^https?:\/\//i.test(openRes.openUrl) &&
        (await openExternalBrowserUrl(win, openRes.openUrl));
      if (doc && win) {
        showFinderNoticeToast(
          doc,
          win,
          `${hit.title ?? hit.canonicalId ?? trimmed} -> ${openRes.openUrl}`,
          !openRes.ok && !fallbackOpened,
        );
      }
    },
  });

  client.addSlashCommand({
    name: "swarm-board",
    description:
      "Open the live Antigravity Native Swarm Board (Overview · Board · Members · Graph · Hive)",
    argumentHint: "[conversationId]",
    context: "workspace",
    onSubmit({ args, openPanel }) {
      const cid = args.trim() || undefined;
      requestOpenSwarmWorkspacePanel({ tab: "swarm", conversationId: cid });
      openPanel("swarm-panel", { location: "workspace" });
    },
  });

  client.addCommandCenterItem({
    id: "finder-search-past-threads",
    title: "Finder: Search All Past, Archived & Cloud Threads",
    icon: "Search",
    keywords: [
      "search",
      "past",
      "thread",
      "history",
      "archived",
      "cloud",
      "transcript",
      "历史",
      "归档",
      "云端",
      "全文",
    ],
    context: "global",
    onSelect() {
      openPastThreadSearchDrawer("", getWebWindow() as unknown as Window | null);
    },
  });

  client.addSlashCommand({
    name: "search-threads",
    description:
      "Search across active, archived, transcript, external IDE/CLI, Claude/Codex, and cloud threads",
    argumentHint: "[query]",
    context: "workspace",
    onSubmit({ args }) {
      openPastThreadSearchDrawer(args.trim(), getWebWindow() as unknown as Window | null);
    },
  });

  client.addSlashCommand({
    name: "workflows",
    description:
      "Inspect Antigravity `/run-workflow` multi-agent runs, phases, logs & child conversations",
    argumentHint: "[conversationId]",
    context: "workspace",
    onSubmit({ args, openPanel }) {
      const cid = args.trim() || undefined;
      requestOpenSwarmWorkspacePanel({ tab: "workflows", conversationId: cid });
      openPanel("swarm-panel", { location: "workspace" });
    },
  });

  client.addCommandCenterItem({
    id: "multi-model-race",
    title: "Finder: Multi-Model Parallel Worktree Race (⇧⌘M)",
    icon: "GitFork",
    keywords: [
      "race",
      "multi-model",
      "parallel",
      "worktree",
      "compare",
      "fan-out",
      "赛马",
      "多模型",
      "并行",
    ],
    context: "global",
    onSelect() {
      const win = getWebWindow() as Window | null;
      const doc = win?.document ?? null;
      const ctx = doc && win ? extractCurrentWorkspaceAndAgent(doc, win) : { workspaceId: null, agentId: null };
      void openMultiModelRaceModal(raceModalOptions, {
        initialWorkspaceId: ctx.workspaceId ?? (lastKnownWorkspaceId || undefined),
        initialAgentId: ctx.agentId ?? undefined,
      });
    },
  });

  client.addSlashCommand({
    name: "race",
    description: "Launch 1 prompt across 2+ models/profiles in parallel isolated worktrees",
    argumentHint: "[prompt]",
    context: "workspace",
    onSubmit({ args, workspace }) {
      const win = getWebWindow() as Window | null;
      const doc = win?.document ?? null;
      const ctx = doc && win ? extractCurrentWorkspaceAndAgent(doc, win) : { workspaceId: null, agentId: null };
      void openMultiModelRaceModal(raceModalOptions, {
        initialPrompt: args.trim(),
        initialCwd: workspace.directory ?? undefined,
        initialWorkspaceId: workspace.id,
        initialAgentId: ctx.agentId ?? undefined,
      });
    },
  });

  client.addCommandCenterItem({
    id: "move-thread-to-project",
    title: pluginTranslations.message("commands.moveThreadToProject"),
    icon: "FolderInput",
    keywords: [
      "move",
      "thread",
      "workspace",
      "project",
      "folder",
      "reparent",
      "transfer",
      "移动",
      "项目",
      "文件夹",
      "会话",
    ],
    context: "workspace",
    onSelect({ workspace }) {
      setTimeout(() => {
        void openMoveThreadModal({
          ...moveThreadOptions,
          workspaceId: workspace.id,
          source: "command-center",
        });
      }, 60);
    },
  });

  client.addSlashCommand({
    name: "move-project",
    description: pluginTranslations.message("commands.moveThreadSlashDescription"),
    argumentHint: pluginTranslations.message("commands.moveThreadSlashHint"),
    context: "workspace",
    onSubmit({ args, workspace }) {
      void openMoveThreadModal({
        ...moveThreadOptions,
        workspaceId: workspace.id,
        initialQuery: args.trim(),
        source: "slash-command",
      });
    },
  });

  return () => {
    lifetime.abort();
    if (syncProjectsTimer) {
      clearTimeout(syncProjectsTimer);
    }
    clearProjectCommandItems();
    unsubscribePassiveTakeover?.();
    unsubscribePassiveTakeover = null;
    stopLocalityWatch?.();
    stopLocalityWatch = null;
    try {
      windowLeader?.dispose();
    } catch (err) {
      console.error("[paseo-powerpack] windowLeader dispose failed:", err);
    }
    // D21: stop this copy's writers BEFORE clearing its fallback record & notifying waiting passive copies.
    stopDomWriters();
    if (fallbackStateRecord) {
      const webWin = getWebWindow();
      const ownFallbackId = fallbackStateRecord.instanceId;
      fallbackStateRecord = null;
      clearWindowFallbackRecordForOwner(webWin as Window | null, ownFallbackId);
    }
    unsubscribeSwarmPresence();
    unsubscribeLabelsMode();
    unsubscribePinMode();
    unsubscribeMoveMode();
    unsubscribeAssignedLabels();
    dimensionsCleanup?.();
    dimensionsCleanup = null;
    uninstallSwarmLiveCard();
    disposeAutofixSidebarItem();
    disposeAutofixScreen();
    registerNativeMediaAudioBridge(null);
    uninstallClaudeWorkflowCard();
    for (const btn of headerButtons.values()) btn.remove();
    headerButtons.clear();
    Array.from(pinButtons.values()).forEach((btn) => {
      btn.remove();
    });
    pinButtons.clear();
    pinButtonLastState.clear();
    workspacePinnedById.clear();
    workspacePinInFlight.clear();
    syncWorkspacePinBridgeStatus();
    Array.from(labelButtons.values()).forEach((btn) => {
      btn.remove();
    });
    labelButtons.clear();
    labelButtonLastState.clear();
    workspaceAssignedLabelCounts.clear();
    syncWorkspaceLabelsBridgeStatus();
    Array.from(moveButtons.values()).forEach((btn) => {
      btn.remove();
    });
    moveButtons.clear();
    moveButtonLastVisible.clear();
    syncWorkspaceMoveBridgeStatus();
    for (const btn of forkButtons.values()) btn.remove();
    forkButtons.clear();
    for (const btn of swarmButtons.values()) btn.remove();
    swarmButtons.clear();
  };
}
