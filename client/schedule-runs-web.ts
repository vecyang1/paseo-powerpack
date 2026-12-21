/// <reference lib="dom" />
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  type ScheduleRunArtifactFile,
  type ScheduleRunArtifactMetric,
  type ScheduleRunEntry,
  type ScheduleRunsSummary,
  inspectScheduleRunsRpc,
  openScheduleRunSessionRpc,
} from "../shared/schedule-runs-contracts";
import { openFileTargetRpc } from "../shared/contracts";
import {
  type ScheduleFilterFacet,
  type ScheduleRunFilterFacet,
  buildHostWorkspacePathname,
  classifyScheduleRunSource,
  isOutputAlreadyInTranscript,
  isScheduleCandidateFailed,
  isScheduleCandidateRunning,
  isWritebackOnlyText,
  matchesScheduleFilter,
  matchesScheduleRunFilter,
  parseWorkspaceIdAndServerHint,
} from "../shared/schedule-filter";
import {
  createVisibilityAwareInterval,
  recordFlap,
  subscribeDomMutations,
  type DomMutationSubscription,
} from "./dom-observer-bus";
import {
  markPluginInjected,
  mountPluginModalPopover,
  unmountPluginModalPopover,
} from "./dom-overlay-guard";
import { isChineseLocale } from "./i18n";
import {
  openWorkspaceTargetTabViaStore,
  resolveActiveServerId,
} from "./session-lineage-web";
import { formatRelativeWithLocalTime } from "./session-time-web";
import { type PaseoThemeTokens } from "../shared/paseo-theme";
import { syncPaseoThemeCssVariables } from "./theme-web";
import {
  findSidebarRowTitleElement,
  parseSidebarWorkspaceRowTestId,
  type MinimalElement,
} from "./web";
import {
  getMetroModuleMap,
  requireMetroExport,
  type MetroWindow,
} from "./metro-registry";
import {
  LEGACY_COEXISTENCE_FOREIGN_REMOVE_DETAIL,
  LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR,
  LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
  LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
  SCHEDULE_RUNS_COEXISTENCE_STYLE_ID,
  SCHEDULE_RUNS_FLAP_MODULE,
  SCHEDULE_RUNS_HEADER_BADGE_FLAP_SURFACE,
  SCHEDULE_RUNS_SIDEBAR_BADGE_FLAP_SURFACE,
  SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
  WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
  buildScheduleRunsCoexistenceCss,
  type ScheduleRunsCoexistenceCssInput,
} from "../shared/legacy-coexistence-dom";

interface CadenceMountedTracker {
  sidebarBadges: Map<string, { node: MinimalScheduleDomElement; rowEl: MinimalScheduleDomElement }>;
  headerBadge: {
    node: MinimalScheduleDomElement;
    headerParent: MinimalScheduleDomElement;
    badgeTestId: string;
  } | null;
  /** F6 (E13): Legacy sidebar cadence badges observed on Wave-5-decorated rows stay hidden until window reload. */
  stickyHiddenLegacySidebarWs: Set<string>;
  /** E15 (G1): Per-node fingerprints for marked pre-Wave-5 header cadence badge orphans. */
  markedHeaderOrphans: WeakMap<object, string>;
}

const cadenceMountedTrackerByDoc = new WeakMap<object, CadenceMountedTracker>();

function getCadenceMountedTracker(doc: MinimalScheduleDomDocument): CadenceMountedTracker {
  let tracker = cadenceMountedTrackerByDoc.get(doc as unknown as object);
  if (!tracker) {
    tracker = {
      sidebarBadges: new Map(),
      headerBadge: null,
      stickyHiddenLegacySidebarWs: new Set(),
      markedHeaderOrphans: new WeakMap(),
    };
    cadenceMountedTrackerByDoc.set(doc as unknown as object, tracker);
  }
  return tracker;
}

function computeLegacyHeaderCadenceOrphanFingerprint(el: MinimalScheduleDomElement): string {
  const testId = el.getAttribute("data-testid") ?? "";
  const text = (el.textContent ?? "").trim();
  return `${testId}|${text}`;
}

function reconcileLegacyHeaderOrphanMarks(
  doc: MinimalScheduleDomDocument,
  tracker: CadenceMountedTracker,
): boolean {
  let hasMarked = false;
  const marked = doc.querySelectorAll<MinimalScheduleDomElement>(
    `[${LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR}]`,
  );
  for (let i = 0; i < marked.length; i += 1) {
    const el = marked[i];
    if (!el) continue;
    const testId = el.getAttribute("data-testid") ?? "";
    const expectedFp = tracker.markedHeaderOrphans.get(el as unknown as object);
    if (
      !expectedFp ||
      !testId.startsWith(LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX) ||
      computeLegacyHeaderCadenceOrphanFingerprint(el) !== expectedFp
    ) {
      el.removeAttribute?.(LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR);
      tracker.markedHeaderOrphans.delete(el as unknown as object);
      continue;
    }
    hasMarked = true;
  }
  return hasMarked;
}

export function getCadenceMountedTrackerSizeForTesting(
  doc: MinimalScheduleDomDocument,
): number {
  return cadenceMountedTrackerByDoc.get(doc as unknown as object)?.sidebarBadges.size ?? 0;
}

function syncScheduleRunsCoexistenceStyle(
  doc: MinimalScheduleDomDocument,
  input: ScheduleRunsCoexistenceCssInput,
): void {
  const css = buildScheduleRunsCoexistenceCss(input);
  const existing = doc.getElementById(SCHEDULE_RUNS_COEXISTENCE_STYLE_ID);
  if (!css) {
    existing?.remove?.();
    return;
  }
  const styleEl = existing ?? doc.createElement("style");
  if (!existing) {
    styleEl.id = SCHEDULE_RUNS_COEXISTENCE_STYLE_ID;
    styleEl.setAttribute("data-finder-runs-injected", "true");
    styleEl.setAttribute("data-paseo-finder-injected", "true");
    const host =
      doc.head ?? doc.querySelector("head") ?? doc.documentElement ?? doc.body ?? null;
    host?.appendChild(styleEl);
  }
  if (styleEl.textContent !== css) {
    styleEl.textContent = css;
  }
}

const sessionStoreCache = new WeakMap<
  object,
  { getState?: () => { sessions?: Record<string, unknown> } }
>();

function findSessionStore(
  win?: Window | null,
): { getState?: () => { sessions?: Record<string, unknown> } } | null {
  const w = win ?? (typeof window !== "undefined" ? window : null);
  if (!w) return null;
  const cached = sessionStoreCache.get(w as object);
  if (cached) return cached;

  // 1. Live Metro module registry in Paseo production Electron window
  try {
    const metroMap = getMetroModuleMap(w as unknown as MetroWindow);
    if (metroMap && typeof metroMap.values === "function") {
      for (const m of metroMap.values()) {
        const store = m?.isInitialized ? m.publicModule?.exports?.useSessionStore : null;
        if (store && typeof (store as { getState?: unknown }).getState === "function") {
          const typedStore = store as { getState: () => { sessions?: Record<string, unknown> } };
          sessionStoreCache.set(w as object, typedStore);
          return typedStore;
        }
      }
    }
  } catch {
    // Fallback if metro-registry lookup throws
  }

  // 2. Safe requireMetroExport factory lookup (supports uninitialized modules)
  try {
    const hit = requireMetroExport("useSessionStore", w as unknown as MetroWindow);
    const store = hit?.exports?.useSessionStore;
    if (store && typeof (store as { getState?: unknown }).getState === "function") {
      const typedStore = store as { getState: () => { sessions?: Record<string, unknown> } };
      sessionStoreCache.set(w as object, typedStore);
      return typedStore;
    }
  } catch {
    // Ignore require error
  }

  // 2. Fallback to __r.getModules or __metroModules (mocked / dev environments)
  const anyW = w as unknown as {
    __r?: {
      getModules?: () => Record<
        string,
        {
          isInitialized?: boolean;
          publicModule?: { exports?: { useSessionStore?: unknown } };
        }
      >;
    };
    __metroModules?: Record<
      string,
      {
        isInitialized?: boolean;
        publicModule?: { exports?: { useSessionStore?: unknown } };
      }
    >;
  };
  const mods = anyW.__r?.getModules?.() ?? anyW.__metroModules;
  if (!mods) return null;
  for (const m of Object.values(mods)) {
    const store = m?.isInitialized ? m.publicModule?.exports?.useSessionStore : null;
    if (store && typeof (store as { getState?: unknown }).getState === "function") {
      return store as { getState: () => { sessions?: Record<string, unknown> } };
    }
  }
  return null;
}

export interface ScheduleRunsWebClient {
  call<
    TDef extends
      | typeof inspectScheduleRunsRpc
      | typeof openScheduleRunSessionRpc
      | typeof openFileTargetRpc,
  >(
    def: TDef,
    input: RpcInput<TDef>,
  ): Promise<RpcOutput<TDef>>;
}

interface ScheduleRunsCopy {
  allRunsBtn: string;
  runsPillPrefix: string;
  viewRunsMenu: string;
  drawerBreadcrumbRoot: string;
  drawerTitleAllRuns: string;
  drawerSubtitleAllRuns: string;
  runNowBtn: string;
  runningNowToast: string;
  keepOpenToggleOn: string;
  keepOpenToggleOff: string;
  settingsHeading: string;
  scheduleLabel: string;
  workspaceLabel: string;
  modelLabel: string;
  archivePolicyLabel: string;
  archivePolicyTrue: string;
  archivePolicyFalse: string;
  instructionsHeading: string;
  showAllPrompt: string;
  collapsePrompt: string;
  runsHeading: string;
  noRunsYet: string;
  openConversationBtn: string;
  openLinkedSessionBtn: string;
  openingConversationBtn: string;
  restoringConversationBtn: string;
  openingConversationToast: string;
  openFailedPrefix: string;
  openFileFailedPrefix: string;
  previewTimelineBtn: string;
  loadingPreviewBtn: string;
  hideTimelineBtn: string;
  showRawMarkersBtn: string;
  hideRawMarkersBtn: string;
  foldedMarkersSuffix: string;
  showPromptBtn: string;
  hidePromptBtn: string;
  showReportBtn: string;
  hideReportBtn: string;
  reportHeading: string;
  noChatTranscriptNote: string;
  filterOnlyWithRuns: string;
  filterAllSchedules: string;
  searchPlaceholder: string;
  tableFilterPlaceholder: string;
  tableFilterClear: string;
  facetAll: string;
  facetRunning: string;
  facetFailed: string;
  facetWithRuns: string;
  noMatchingSchedules: string;
  clearFilterBtn: string;
  runFacetAll: string;
  runFacetSessions: string;
  runFacetFailed: string;
  runSearchPlaceholder: string;
  noMatchingRuns: string;
  statusActive: string;
  statusPaused: string;
  standbyBadge: string;
  archivedBadge: string;
  activeWorkspaceBadge: string;
  sourceSnapshotBadge: string;
  sourceSidecarBadge: string;
  sourceReceiptBadge: string;
  sourceNoSessionBadge: string;
  closeBtn: string;
}

const COPY_EN: ScheduleRunsCopy = {
  allRunsBtn: "All Runs",
  runsPillPrefix: "Runs",
  viewRunsMenu: "View runs & conversation history",
  drawerBreadcrumbRoot: "Schedules",
  drawerTitleAllRuns: "Schedule Runs & Execution History",
  drawerSubtitleAllRuns:
    "Browse schedule run history, inspect outputs, or jump directly into any run conversation.",
  runNowBtn: "Run Now",
  runningNowToast: "Triggered schedule run in Paseo",
  keepOpenToggleOn: "Archive on finish: ON",
  keepOpenToggleOff: "Keep workspace open: ON",
  settingsHeading: "Settings",
  scheduleLabel: "Schedule",
  workspaceLabel: "Workspace",
  modelLabel: "Model",
  archivePolicyLabel: "Workspace retention",
  archivePolicyTrue: "Archive on finish (auto-unarchives on click)",
  archivePolicyFalse: "Keep open in sidebar",
  instructionsHeading: "Instructions",
  showAllPrompt: "Show all",
  collapsePrompt: "Show less",
  runsHeading: "Runs",
  noRunsYet: "No recorded runs for this schedule yet. Click 'Run Now' to trigger one.",
  openConversationBtn: "Open Conversation ↗",
  openLinkedSessionBtn: "Open Linked Session ↗",
  openingConversationBtn: "Opening...",
  restoringConversationBtn: "Restoring...",
  openingConversationToast: "Restoring & opening run workspace...",
  openFailedPrefix: "Could not open session",
  openFileFailedPrefix: "Could not open file",
  previewTimelineBtn: "Preview Chat & Output",
  loadingPreviewBtn: "Loading...",
  hideTimelineBtn: "Hide Preview",
  showRawMarkersBtn: "Show raw markers",
  hideRawMarkersBtn: "Hide raw markers",
  foldedMarkersSuffix: "markers",
  showPromptBtn: "Show prompt",
  hidePromptBtn: "Collapse prompt",
  showReportBtn: "Show report",
  hideReportBtn: "Hide report",
  reportHeading: "Cadence Artifact",
  noChatTranscriptNote: "No chat transcript recorded for this run.",
  filterOnlyWithRuns: "With Runs",
  filterAllSchedules: "All Schedules",
  searchPlaceholder: "Search schedules, models, or run outputs...",
  tableFilterPlaceholder: "Filter schedules...",
  tableFilterClear: "Clear filter",
  facetAll: "All",
  facetRunning: "Running",
  facetFailed: "Failed",
  facetWithRuns: "With runs",
  noMatchingSchedules: "No schedules match this filter.",
  clearFilterBtn: "Clear filter",
  runFacetAll: "All",
  runFacetSessions: "Sessions",
  runFacetFailed: "Failed",
  runSearchPlaceholder: "Filter runs...",
  noMatchingRuns: "No runs match this filter.",
  statusActive: "Active",
  statusPaused: "Paused",
  standbyBadge: "Standby Twin",
  archivedBadge: "Archived · Auto-restores",
  activeWorkspaceBadge: "Active in Sidebar",
  sourceSnapshotBadge: "State snapshot",
  sourceSidecarBadge: "Sidecar run",
  sourceReceiptBadge: "Receipt",
  sourceNoSessionBadge: "No session",
  closeBtn: "Close (Esc)",
};

const COPY_ZH: ScheduleRunsCopy = {
  allRunsBtn: "全部运行记录",
  runsPillPrefix: "运行",
  viewRunsMenu: "查看运行历史与会话详情",
  drawerBreadcrumbRoot: "定时任务",
  drawerTitleAllRuns: "定时任务运行历史",
  drawerSubtitleAllRuns:
    "查看所有定时任务的历史运行记录、执行耗时与输出摘要，点击即可预览或进入对应会话。",
  runNowBtn: "立即运行",
  runningNowToast: "已触发立即运行该定时任务",
  keepOpenToggleOn: "完成后自动归档：开启",
  keepOpenToggleOff: "常驻侧边栏：开启",
  settingsHeading: "调度配置",
  scheduleLabel: "执行周期",
  workspaceLabel: "工作目录",
  modelLabel: "执行模型",
  archivePolicyLabel: "会话保留策略",
  archivePolicyTrue: "完成后归档，点击进入对话时自动恢复",
  archivePolicyFalse: "完成后保留在左侧边栏",
  instructionsHeading: "任务指令",
  showAllPrompt: "展开全部",
  collapsePrompt: "收起指令",
  runsHeading: "历史运行记录",
  noRunsYet: "该定时任务尚无历史运行记录，可点击右上角「立即运行」触发。",
  openConversationBtn: "进入对话 ↗",
  openLinkedSessionBtn: "进入关联会话 ↗",
  openingConversationBtn: "正在打开...",
  restoringConversationBtn: "正在恢复...",
  openingConversationToast: "正在恢复并打开该次运行的工作区会话...",
  openFailedPrefix: "无法打开会话",
  openFileFailedPrefix: "无法打开文件",
  previewTimelineBtn: "预览对话与输出",
  loadingPreviewBtn: "加载中...",
  hideTimelineBtn: "收起预览",
  showRawMarkersBtn: "显示原始标记",
  hideRawMarkersBtn: "隐藏原始标记",
  foldedMarkersSuffix: "条标记",
  showPromptBtn: "展开指令",
  hidePromptBtn: "收起指令",
  showReportBtn: "展开报告",
  hideReportBtn: "收起报告",
  reportHeading: "周期产出报告",
  noChatTranscriptNote: "此次运行无对话记录。",
  filterOnlyWithRuns: "仅看有运行记录",
  filterAllSchedules: "全部定时任务",
  searchPlaceholder: "搜索任务名称、工作区、模型或输出内容...",
  tableFilterPlaceholder: "筛选定时任务...",
  tableFilterClear: "清除筛选",
  facetAll: "全部",
  facetRunning: "运行中",
  facetFailed: "失败",
  facetWithRuns: "有记录",
  noMatchingSchedules: "没有匹配当前筛选条件的定时任务。",
  clearFilterBtn: "清除筛选",
  runFacetAll: "全部",
  runFacetSessions: "有会话",
  runFacetFailed: "失败",
  runSearchPlaceholder: "筛选运行记录...",
  noMatchingRuns: "没有匹配的运行记录。",
  statusActive: "运行中",
  statusPaused: "已暂停",
  standbyBadge: "灾备孪生",
  archivedBadge: "已归档 · 点击自动恢复",
  activeWorkspaceBadge: "侧边栏活跃",
  sourceSnapshotBadge: "状态快照",
  sourceSidecarBadge: "历史运行",
  sourceReceiptBadge: "打卡回执",
  sourceNoSessionBadge: "无会话",
  closeBtn: "关闭",
};

function isZhLocale(): boolean {
  if (typeof navigator !== "undefined" && navigator.language) {
    return isChineseLocale(navigator.language);
  }
  return false;
}

function getCopy(): ScheduleRunsCopy {
  return isZhLocale() ? COPY_ZH : COPY_EN;
}

function formatRelativeIso(iso: string | null): string {
  if (!iso) return "-";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const formatted = formatRelativeWithLocalTime(iso, { compact: false });
  if (formatted.label) return formatted.label;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function formatShortTimestamp(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

const EN_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const EN_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function formatAntigravityRunTimestamp(
  iso: string | null | undefined,
  options?: { nowMs?: number; isZh?: boolean; emptyLabel?: string },
): string {
  const isZh = options?.isZh ?? false;
  const empty = options?.emptyLabel ?? (isZh ? "—" : "—");
  if (!iso) return empty;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date(options?.nowMs ?? Date.now());

  const startOfTarget = new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
  ).getTime();
  const startOfNow = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const diffDays = Math.round((startOfTarget - startOfNow) / 86_400_000);

  const rawHours = d.getHours();
  const mins = String(d.getMinutes()).padStart(2, "0");
  const timePart = isZh
    ? `${String(rawHours).padStart(2, "0")}:${mins}`
    : `${rawHours % 12 || 12}:${mins} ${rawHours >= 12 ? "PM" : "AM"}`;

  if (diffDays === 0) {
    return isZh ? `今天 ${timePart}` : `Today ${timePart}`;
  }
  if (diffDays === 1) {
    return isZh ? `明天 ${timePart}` : `Tomorrow ${timePart}`;
  }
  if (diffDays === -1) {
    return isZh ? `昨天 ${timePart}` : `Yesterday ${timePart}`;
  }
  if (Math.abs(diffDays) <= 6) {
    const wd = d.getDay();
    return isZh
      ? `${ZH_WEEKDAYS[wd]} ${timePart}`
      : `${EN_WEEKDAYS[wd]} ${timePart}`;
  }
  return isZh
    ? `${d.getMonth() + 1}月${d.getDate()}日 ${timePart}`
    : `${EN_MONTHS[d.getMonth()]} ${d.getDate()}, ${timePart}`;
}

export function formatCompactSidebarAge(
  iso: string | null | undefined,
  nowMs?: number,
): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor(((nowMs ?? Date.now()) - ts) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 14) return `${diffDays}d`;
  return `${Math.floor(diffDays / 7)}w`;
}

export function parseTimestampMs(val: unknown): number | null {
  if (val == null) return null;
  if (val instanceof Date) {
    const t = val.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return null;
    return val < 1e11 ? Math.floor(val * 1000) : Math.floor(val);
  }
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) return null;
    const num = Number(s);
    if (Number.isFinite(num) && /^\d{10,13}$/.test(s)) {
      return num < 1e11 ? num * 1000 : num;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function normalizeStoreTimestamp(val: unknown): string | null {
  if (val == null) return null;
  if (val instanceof Date) {
    const t = val.getTime();
    return Number.isFinite(t) ? val.toISOString() : null;
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return null;
    const epochMs = val < 1e11 ? Math.floor(val * 1000) : Math.floor(val);
    return new Date(epochMs).toISOString();
  }
  if (typeof val === "string") {
    const s = val.trim();
    if (!s) return null;
    const num = Number(s);
    if (Number.isFinite(num) && /^\d{10,13}$/.test(s)) {
      const epochMs = num < 1e11 ? num * 1000 : num;
      return new Date(epochMs).toISOString();
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : s;
  }
  return null;
}

export function findRunningCadenceElapsedSec(
  sched:
    | {
        runs?: Array<{
          status?: string | null;
          workspaceId?: string | null;
          startedAt?: unknown;
        } | null> | null;
      }
    | null
    | undefined,
  cleanWorkspaceId?: string | null,
  nowMs?: number,
): number | null {
  if (!sched || !Array.isArray(sched.runs)) return null;
  const currentMs = nowMs ?? Date.now();
  if (cleanWorkspaceId) {
    for (let i = 0; i < sched.runs.length; i += 1) {
      const r = sched.runs[i];
      if (!r) continue;
      const rWsId = r.workspaceId
        ? r.workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim()
        : "";
      if (r.status === "running" && rWsId === cleanWorkspaceId && r.startedAt != null) {
        const ts = parseTimestampMs(r.startedAt);
        if (ts != null && ts <= currentMs) {
          return Math.max(0, Math.floor((currentMs - ts) / 1000));
        }
      }
    }
  }
  for (let i = 0; i < sched.runs.length; i += 1) {
    const r = sched.runs[i];
    if (r && r.status === "running" && r.startedAt != null) {
      const ts = parseTimestampMs(r.startedAt);
      if (ts != null && ts <= currentMs) {
        return Math.max(0, Math.floor((currentMs - ts) / 1000));
      }
    }
  }
  return null;
}

export function formatRunningCadenceElapsed(
  sec: number | null | undefined,
  isZh: boolean = false,
): string {
  if (sec == null || sec < 0) return "";
  if (sec < 60) {
    return isZh ? `${sec}秒` : `${sec}s`;
  }
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) {
    if (remSec === 0) {
      return isZh ? `${min}分钟` : `${min}m`;
    }
    return isZh ? `${min}分${remSec}秒` : `${min}m ${remSec}s`;
  }
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (remMin === 0) {
    return isZh ? `${hr}小时` : `${hr}h`;
  }
  return isZh ? `${hr}小时${remMin}分` : `${hr}h ${remMin}m`;
}

const SCHEDULE_RUNS_STORAGE_KEY = "paseo:finder-plugin:schedule-runs-config";
const CIRCUIT_BREAKER_WINDOW_MS = 1000;
const CIRCUIT_BREAKER_MAX_WRITE_PASSES = 25;
const FETCH_RETRY_COOLDOWN_MS = 5000;

export interface ScheduleRunsPreferences {
  enabled: boolean;
  collapseDuplicateMarkers: boolean;
  enrichCadenceArtifacts: boolean;
  autoReconcileTimeline: boolean;
  sourceBadge: "plugin-settings" | "localStorage" | "default";
}

export interface ScheduleRunNavigationReceipt {
  at: string;
  ok: boolean;
  source:
    | "metro-navigate-workspace"
    | "metro-navigate-agent"
    | "history-push"
    | "sidebar-click"
    | "failed";
  serverId: string;
  workspaceId: string;
  agentId: string | null;
  targetPath: string;
  error?: string;
}

export interface ScheduleRunsDomHealthSnapshot {
  enabled: boolean;
  collapseDuplicateMarkers: boolean;
  enrichCadenceArtifacts: boolean;
  autoReconcileTimeline: boolean;
  sourceBadge: "plugin-settings" | "localStorage" | "default";
  observerConnected: boolean;
  circuitBreakerTripped: boolean;
  circuitBreakerReason: string | null;
  circuitBreakerTrippedAtIso: string | null;
  totalPasses: number;
  writePasses: number;
  skippedNoOpPasses: number;
  totalDomWrites: number;
  ignoredSelfMutationBatches: number;
  lastPassDurationMs: number;
  lastDecoratedRowCount: number;
  lastCadenceBadgeCount: number;
  lastRewrittenStandbyTitleCount: number;
  cachedScheduleCount: number;
  cachedTotalRuns: number;
  lastFetchIso: string | null;
  filterQuery: string;
  filterFacet: ScheduleFilterFacet;
  visibleScheduleCount: number;
  totalScheduleRowCount: number;
  lastNavigation: ScheduleRunNavigationReceipt | null;
}

export interface ScheduleRunsDomSelfTestResult {
  ok: boolean;
  pass1DomWrites: number;
  pass2DomWrites: number;
  pass3DomWrites: number;
  simulatedObserverCallbacks: number;
  infiniteLoopPrevented: boolean;
  durationMs: number;
  summary: string;
}

let cachedSchedulesById = new Map<string, ScheduleRunsSummary>();
let cachedWorkspaceScheduleMap: Record<
  string,
  { scheduleId: string; scheduleName: string; isRunning: boolean; runStatus: string }
> = {};
let cachedProjectLastActiveByKey: Record<string, string> = {};
let cachedTotals = {
  totalSchedules: 0,
  schedulesWithRuns: 0,
  totalRuns: 0,
  succeededRuns: 0,
  failedRuns: 0,
  runningRuns: 0,
};
let lastFetchMs = 0;
let lastFetchAttemptMs = 0;
let inflightFetch: Promise<void> | null = null;
let activeDrawerCleanup: (() => void) | null = null;
let globalOpenScheduleRunsDrawer:
  | ((scheduleId?: string | null) => Promise<void>)
  | null = null;
let globalReconnectAndRefreshEnhancer: (() => void) | null = null;
let globalCleanupInjectedScheduleNodes: (() => void) | null = null;
let globalApplySchedulesFilter:
  | ((query: string, facet?: ScheduleFilterFacet) => void)
  | null = null;

let activeScheduleRunsClient: ScheduleRunsWebClient | null = null;
let activeShowToast: ((msg: string) => void) | null = null;

let activeSchedulesFilterQuery = "";
let activeSchedulesFilterFacet: ScheduleFilterFacet = "all";
let lastFilteredVisibleCount = 0;
let lastFilteredTotalCount = 0;
let lastNavigationReceipt: ScheduleRunNavigationReceipt | null = null;

export const GENERIC_CHAT_TITLES = new Set([
  "untitled",
  "new workspace",
  "new session",
  "new chat",
  "general discussion",
  "chat",
  "conversation",
  "main",
  "scratch",
  "notes",
]);

export const CADENCE_TIMER_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
  '<circle cx="8" cy="9.5" r="5.5"/>' +
  '<path d="M8 7v2.5l1.8 1.2"/>' +
  '<path d="M6.5 1.5h3"/>' +
  '<path d="M8 1.5v2"/>' +
  "</svg>";

const RAW_STANDBY_TITLE_RE = /^\[ag-standby(?:\s+slug=([^\s\]]*))?/i;
const BARE_HEX_SCHEDULE_ID_RE = /^[0-9a-f]{8}$/i;

/**
 * Formats a clean human-readable display title when Paseo's provisional workspace/header title
 * fell back to the raw machine marker `[ag-standby slug=<slug> sha=<sha>]`.
 * Returns `null` for any normal or user-renamed title so human titles are never altered.
 */
export function formatCadenceDisplayTitle(
  rawTitle: string | null | undefined,
  scheduleName?: string | null,
  standbySlug?: string | null,
): string | null {
  const raw = (rawTitle ?? "").trim();
  if (!raw) return null;
  const match = RAW_STANDBY_TITLE_RE.exec(raw);
  if (!match) return null;

  const cleanedScheduleName = (scheduleName ?? "")
    .trim()
    .replace(/^ag\s*[·•:-]\s*/i, "")
    .trim();
  if (
    cleanedScheduleName &&
    !BARE_HEX_SCHEDULE_ID_RE.test(cleanedScheduleName) &&
    !RAW_STANDBY_TITLE_RE.test(cleanedScheduleName)
  ) {
    return cleanedScheduleName;
  }

  const slug = (standbySlug ?? match[1] ?? "").replace(/\.{3}$|…$/, "").trim();
  if (slug && slug.length >= 2) {
    return slug;
  }
  return null;
}

export function matchScheduleTitleOrSlug(
  cleanTitle: string,
  scheduleName?: string | null,
  standbySlug?: string | null,
  prompt?: string | null,
): boolean {
  if (!cleanTitle) return false;
  const rawT = cleanTitle.trim().toLowerCase();
  if (!rawT) return false;

  // Immediately reject user intake / chat sessions unless explicit CAD/standby
  const hasExplicitCadenceMarker = /\[ag-standby\s+slug=|CAD-\d{8}/i.test(cleanTitle);
  if (!hasExplicitCadenceMarker) {
    const strippedPrefix = rawT.replace(/^(?:d|done:?|✓)\s+/i, "");
    if (
      strippedPrefix.startsWith("intake ·") ||
      strippedPrefix.startsWith("intake:") ||
      strippedPrefix.startsWith("intake ")
    ) {
      return false;
    }
  }

  // 1. Normalize workspace title: strip status / action prefixes
  // e.g. "d ", "done: ", "✓ ", "Run ", "Running ", "Execute ", "AG · ", "AG: "
  const t = rawT
    .replace(/^(?:d|done:?|✓)\s+/i, "")
    .replace(/^[\s★⭐️✨⚡️🔥📌🏷️✓•·-]+\s*/i, "")
    .replace(/^(?:run(?:ning)?|execute)\s+/i, "")
    .replace(/^ag\s*[·•:-]\s*/i, "")
    .trim();
  if (!t) return false;

  if (GENERIC_CHAT_TITLES.has(t) || GENERIC_CHAT_TITLES.has(rawT)) {
    return false;
  }

  const tClean = t.replace(/\.{3}$|…$/, "").trim();
  const promptSlugMatch =
    !standbySlug && prompt ? /\[ag-standby\s+slug=([^\s\]]+)/i.exec(prompt) : null;
  const effectiveStandbySlug = standbySlug || promptSlugMatch?.[1] || null;

  // 2. Extract Cadence Card ID if present (e.g. "CAD-20260925-mac-morning-speed-watch" or "CAD-20260925")
  const cadIdMatch = /(?:CAD-\d{8}-[a-z0-9-]+|CAD-\d{8})/i.exec(cleanTitle);
  if (cadIdMatch && (effectiveStandbySlug || scheduleName)) {
    const cadId = cadIdMatch[0].toLowerCase();
    if (
      (effectiveStandbySlug &&
        (cadId.includes(effectiveStandbySlug.toLowerCase()) ||
          effectiveStandbySlug.toLowerCase().includes(cadId))) ||
      (scheduleName && scheduleName.toLowerCase().includes(cadId))
    ) {
      return true;
    }
  }

  // 3. Standby slug explicit in title: [ag-standby slug=xxx] or space-normalized slug
  if (effectiveStandbySlug) {
    const slug = effectiveStandbySlug.trim().toLowerCase();
    const explicitStandbyMatch = /\[ag-standby\s+slug=([^\s\]]+)/i.exec(cleanTitle);
    if (explicitStandbyMatch && explicitStandbyMatch[1]?.toLowerCase() === slug) {
      return true;
    }
    if (t === slug || rawT === slug || tClean === slug) {
      return true;
    }
    const slugWords = slug.replace(/[-_]+/g, " ").trim();
    if (slugWords.length >= 4) {
      if (
        tClean === slugWords ||
        tClean.startsWith(`${slugWords} `) ||
        tClean.startsWith(`${slugWords}…`) ||
        ((t.endsWith("…") || t.endsWith("...")) &&
          slugWords.startsWith(tClean) &&
          tClean.length >= 8)
      ) {
        return true;
      }
    }
  }

  // 4. Normalize schedule name
  if (scheduleName) {
    const rawS = scheduleName.trim().toLowerCase();
    const s = rawS
      .replace(/^(?:d|done:?|✓)\s+/i, "")
      .replace(/^[\s★⭐️✨⚡️🔥📌🏷️✓•·-]+\s*/i, "")
      .replace(/^ag\s*[·•:-]\s*/i, "")
      .replace(/^[\s★⭐️✨⚡️🔥📌🏷️✓•·-]+\s*/i, "")
      .replace(/^(?:run(?:ning)?|execute)\s+/i, "")
      .replace(/^(?:antigravity|agy)\s+/i, "")
      .trim();

    // Exact matches
    if (t === s || rawT === rawS || tClean === s) return true;

    // Strip trailing parentheticals: e.g. "(Every 30 Minutes)", "(CAD-...)", "(Asia/Shanghai)"
    const sBeforeParen = s.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const tBeforeParen = t.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const tCleanBeforeParen = tClean.replace(/\s*\([^)]*\)\s*$/, "").trim();

    if (
      sBeforeParen.length >= 5 &&
      (t === sBeforeParen ||
        rawT === sBeforeParen ||
        tBeforeParen === sBeforeParen ||
        tCleanBeforeParen === sBeforeParen ||
        tBeforeParen === s)
    ) {
      return true;
    }

    // Stem matching with ellipsis
    if (t.endsWith("…") || t.endsWith("...")) {
      const stem = tCleanBeforeParen;
      if (stem.length >= 8 && (s.startsWith(stem) || sBeforeParen.startsWith(stem))) {
        return true;
      }
    }

    // Explicit "Run <ScheduleName> [scheduled|cadence|health] check"
    if (rawT.startsWith("run ") || rawT.startsWith("running ") || rawT.startsWith("execute ")) {
      const normalizeJoiners = (val: string) =>
        val
          .replace(/[&/+—–-]+/g, " ")
          .replace(/\s+/g, " ")
          .trim();
      const tCheck = normalizeJoiners(
        tBeforeParen
          .replace(/\s+mac-speed$/, "")
          .replace(
            /[\s—–-]+(?:scheduled\s+check|cadence\s+check|health\s+check|standby\s+check|scheduled\s+health\s+check|diagnosis(?:\s+and\s+(?:clean(?:up)?|self-heal))?|check)\b.*$/i,
            "",
          )
          .replace(/\s+mac-speed$/, ""),
      );
      const tCore = normalizeJoiners(
        tCheck
          .replace(/\.{3}$|…$/, "")
          .replace(
            /[\s—–-]+(?:sentinel|monitor|watch|audit|cadence|sync|scanner|digest)\b.*$/i,
            "",
          ),
      );
      const sCheck = normalizeJoiners(
        sBeforeParen.replace(
          /[\s—–-]+(?:sentinel|monitor|watch|audit|cadence|sync|scanner|digest)\b.*$/i,
          "",
        ),
      );
      if (tCore.length >= 6 && sCheck.length >= 6) {
        if (
          tCheck === sCheck ||
          tCore === sCheck ||
          (sCheck.startsWith(tCore) && tCore.length >= 6) ||
          (tCheck.startsWith(sCheck) && sCheck.length >= 6)
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

export function matchesWorkspaceNameWithStem(a: string, b: string): boolean {
  if (!a || !b) return false;
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (GENERIC_CHAT_TITLES.has(normA) || GENERIC_CHAT_TITLES.has(normB)) return false;

  const hasEllipsisA = /[. …]{2,}$|[…]/.test(normA);
  const hasEllipsisB = /[. …]{2,}$|[…]/.test(normB);
  const stemA = normA.replace(/[. …]+$/, "").trim();
  const stemB = normB.replace(/[. …]+$/, "").trim();
  if (GENERIC_CHAT_TITLES.has(stemA) || GENERIC_CHAT_TITLES.has(stemB)) return false;
  if (normA === normB) return true;

  if (hasEllipsisA && stemA.length >= 6) {
    if (normB.startsWith(stemA) || stemB.startsWith(stemA)) return true;
  }
  if (hasEllipsisB && stemB.length >= 6) {
    if (normA.startsWith(stemB) || stemA.startsWith(stemB)) return true;
  }

  if (stemA.length >= 10 && stemA.includes(" ") && normB.startsWith(stemA + " ")) {
    return true;
  }
  if (stemB.length >= 10 && stemB.includes(" ") && normA.startsWith(stemB + " ")) {
    return true;
  }

  return false;
}

interface StoreAgentMeta {
  scheduleId: string | null;
  scheduleNameLabel: string | null;
  standbySlug: string | null;
  agentId: string | null;
  isRunning: boolean;
  agentStartedAt: string | null;
  explicitStatus: string | null;
  isExplicitNonCadence: boolean;
}

function findStoreAgentMeta(
  win: Window | null,
  cleanId: string,
): StoreAgentMeta | null {
  if (!cleanId) return null;
  const sessionStore = findSessionStore(win);
  if (!sessionStore || typeof sessionStore.getState !== "function") return null;
  try {
    const sessions = sessionStore.getState()?.sessions ?? {};
    let scheduleId: string | null = null;
    let scheduleNameLabel: string | null = null;
    let standbySlug: string | null = null;
    let agentId: string | null = null;
    let isRunning = false;
    let turnStartedAt: string | null = null;
    let createdAt: string | null = null;
    let explicitStatus: string | null = null;
    let sawMatchingAgent = false;
    let sawExplicitNonCadence = false;

    for (const session of Object.values(sessions)) {
      const rawAgents = (session as Record<string, unknown> | undefined)?.agents;
      const rawDetails = (session as Record<string, unknown> | undefined)?.agentDetails;
      const agents: Array<Record<string, unknown>> = [];
      if (rawAgents) {
        if (rawAgents instanceof Map) {
          agents.push(...(rawAgents.values() as Iterable<Record<string, unknown>>));
        } else if (typeof rawAgents === "object") {
          agents.push(...(Object.values(rawAgents) as Array<Record<string, unknown>>));
        }
      }
      if (rawDetails) {
        if (rawDetails instanceof Map) {
          agents.push(...(rawDetails.values() as Iterable<Record<string, unknown>>));
        } else if (typeof rawDetails === "object") {
          agents.push(...(Object.values(rawDetails) as Array<Record<string, unknown>>));
        }
      }
      for (const a of agents) {
        if (!a) continue;
        const aWid = String(a.workspaceId ?? "")
          .replace(/^(?:local|srv_[^:]+):/, "")
          .trim();
        if (aWid !== cleanId) continue;
        sawMatchingAgent = true;
        if (!agentId && typeof a.id === "string" && a.id.trim()) {
          agentId = a.id.trim();
        }
        const labels = a.labels as Record<string, string> | undefined;
        const sid = labels?.["paseo.schedule-id"]?.trim();
        if (sid && !scheduleId) {
          scheduleId = sid;
        }
        const sName = labels?.["paseo.schedule-name"]?.trim();
        if (sName && !scheduleNameLabel) {
          scheduleNameLabel = sName;
        }
        const aTitle = String(a.title ?? "");
        const sm = /\[ag-standby\s+slug=(?<slug>[^\s\]]+)/i.exec(aTitle);
        if (sm?.groups?.slug && !standbySlug) {
          standbySlug = sm.groups.slug;
        }
        const isArchived = Boolean(
          a.archivedAt ||
            (typeof a.status === "string" && a.status.toLowerCase() === "archived"),
        );
        const turnObj = (a.turn ?? a.activeTurn) as
          | { phase?: unknown; startedAt?: unknown }
          | undefined;
        const statusStr = typeof a.status === "string" ? a.status.trim() : "";
        if (statusStr) explicitStatus = statusStr;
        const agentRunning =
          !isArchived &&
          (turnObj?.phase === "open" ||
            statusStr === "running" ||
            statusStr === "busy" ||
            statusStr === "initializing");
        if (agentRunning) {
          isRunning = true;
          const rawTurnStart =
            turnObj?.startedAt ??
            (a.activeTurn as Record<string, unknown> | undefined)?.startedAt;
          const normalizedTurnStart = normalizeStoreTimestamp(rawTurnStart);
          if (normalizedTurnStart) {
            turnStartedAt = normalizedTurnStart;
          }
        }
        if (!createdAt) {
          const normalizedCreated = normalizeStoreTimestamp(a.createdAt ?? a.startedAt);
          if (normalizedCreated) {
            createdAt = normalizedCreated;
          }
        }
        if (labels?.["relation-kind"] === "intake-routed" || (!sid && !sm)) {
          sawExplicitNonCadence = true;
        }
      }
    }

    if (!sawMatchingAgent) return null;
    const isCadence = Boolean(scheduleId || standbySlug);
    return {
      scheduleId,
      scheduleNameLabel,
      standbySlug,
      agentId,
      isRunning,
      agentStartedAt: isRunning ? (turnStartedAt ?? createdAt) : null,
      explicitStatus,
      isExplicitNonCadence: !isCadence && sawExplicitNonCadence,
    };
  } catch {
    return null;
  }
}

function enrichScheduleWithRunningState<T extends ResolvedCadenceSchedule>(
  sched: T,
  cleanId: string,
  forceRunning: boolean,
  storeMeta: StoreAgentMeta | null,
): T {
  const isRunning = forceRunning || Boolean(storeMeta?.isRunning);
  if (!isRunning) return sched;
  const existingRuns = Array.isArray(sched.runs) ? sched.runs : [];
  const hasRunningWithStartedAt = existingRuns.some(
    (r) =>
      r &&
      r.status === "running" &&
      Boolean(r.startedAt) &&
      (!cleanId ||
        !r.workspaceId ||
        r.workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim() === cleanId),
  );
  let nextRuns = existingRuns;
  if (storeMeta?.agentStartedAt) {
    if (!hasRunningWithStartedAt) {
      const syntheticRun: ScheduleRunEntry = {
        id: `store-${storeMeta.agentId ?? sched.id}`,
        scheduleId: sched.id,
        scheduleName: sched.name || sched.id,
        status: "running",
        scheduledFor: storeMeta.agentStartedAt,
        startedAt: storeMeta.agentStartedAt,
        endedAt: null,
        durationMs: null,
        durationFormatted: "running…",
        agentId: storeMeta.agentId ?? null,
        workspaceId: cleanId || null,
        workspaceName: null,
        isArchived: false,
        output: "",
        outputPreview: "",
        error: null,
      };
      nextRuns = [syntheticRun, ...existingRuns];
    } else {
      nextRuns = existingRuns.map((r) => {
        if (
          r &&
          r.status === "running" &&
          !r.startedAt &&
          (!cleanId ||
            !r.workspaceId ||
            r.workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim() === cleanId)
        ) {
          return { ...r, startedAt: storeMeta.agentStartedAt };
        }
        return r;
      });
    }
  }
  return {
    ...sched,
    runningRuns: Math.max(1, sched.runningRuns ?? 0),
    lastRunStatus: "running",
    runs: nextRuns,
  };
}

export function findCadenceScheduleForWorkspace(
  workspaceId?: string | null,
  workspaceTitle?: string | null,
  winOverride?: Window | null,
): ScheduleRunsSummary | null {
  if (!workspaceId && !workspaceTitle) return null;
  const cleanId = (workspaceId ?? "").replace(/^(?:local|srv_[^:]+):/, "").trim();
  const cleanTitle = (workspaceTitle ?? "").trim().toLowerCase();
  const win = winOverride ?? (typeof window !== "undefined" ? window : null);
  const storeMeta = cleanId ? findStoreAgentMeta(win, cleanId) : null;

  // 1. Direct O(1) workspaceScheduleMap lookup (cached from server RPC)
  const meta =
    (cleanId && cachedWorkspaceScheduleMap[cleanId]) ||
    (workspaceId && cachedWorkspaceScheduleMap[workspaceId]) ||
    null;
  if (meta) {
    const full = cachedSchedulesById.get(meta.scheduleId);
    if (full) {
      return enrichScheduleWithRunningState(full, cleanId, meta.isRunning, storeMeta);
    }
    const baseMeta = {
      id: meta.scheduleId,
      name: meta.scheduleName,
      status: "active",
      runningRuns: meta.isRunning ? 1 : 0,
      lastRunStatus: meta.isRunning ? "running" : meta.runStatus,
      runs: [],
    } as unknown as ScheduleRunsSummary;
    return enrichScheduleWithRunningState(baseMeta, cleanId, meta.isRunning, storeMeta);
  }

  // 2. Real-time in-memory store lookup via useSessionStore (Paseo Metro store)
  if (storeMeta) {
    if (storeMeta.scheduleId) {
      const full = cachedSchedulesById.get(storeMeta.scheduleId);
      if (full) {
        return enrichScheduleWithRunningState(full, cleanId, false, storeMeta);
      }
      const provisionalName =
        storeMeta.scheduleNameLabel ||
        (storeMeta.standbySlug ? `AG · ${storeMeta.standbySlug}` : storeMeta.scheduleId);
      const provisional = {
        id: storeMeta.scheduleId,
        name: provisionalName,
        standbySlug: storeMeta.standbySlug,
        status: "active",
        runningRuns: storeMeta.isRunning ? 1 : 0,
        lastRunStatus: storeMeta.isRunning ? "running" : "succeeded",
        runs: [],
      } as unknown as ScheduleRunsSummary;
      return enrichScheduleWithRunningState(provisional, cleanId, false, storeMeta);
    }
    if (storeMeta.standbySlug) {
      const slug = storeMeta.standbySlug;
      for (const s of cachedSchedulesById.values()) {
        if (s.standbySlug === slug || s.prompt?.includes(`slug=${slug}`)) {
          return enrichScheduleWithRunningState(s, cleanId, false, storeMeta);
        }
      }
      const provisional = {
        id: slug,
        name: storeMeta.scheduleNameLabel || `AG · ${slug}`,
        standbySlug: slug,
        status: "active",
        runningRuns: storeMeta.isRunning ? 1 : 0,
        lastRunStatus: storeMeta.isRunning ? "running" : "succeeded",
        runs: [],
      } as unknown as ScheduleRunsSummary;
      return enrichScheduleWithRunningState(provisional, cleanId, false, storeMeta);
    }
    if (storeMeta.isExplicitNonCadence) {
      return null;
    }
  }

  // 3. Scan cached schedules by id, run.workspaceId, or run.workspaceName
  for (const sched of cachedSchedulesById.values()) {
    if (cleanId && (sched.id === cleanId || sched.id.replace(/^sched_/, "") === cleanId)) {
      return sched;
    }
    if (sched.runs) {
      for (let i = 0; i < sched.runs.length; i += 1) {
        const r = sched.runs[i];
        if (cleanId && r?.workspaceId && r.workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim() === cleanId) {
          return sched;
        }
        if (
          cleanTitle &&
          cleanTitle.length >= 6 &&
          !GENERIC_CHAT_TITLES.has(cleanTitle) &&
          r?.workspaceName &&
          matchesWorkspaceNameWithStem(cleanTitle, r.workspaceName)
        ) {
          return sched;
        }
      }
    }
    if (cleanTitle && matchScheduleTitleOrSlug(cleanTitle, sched.name, sched.standbySlug, sched.prompt)) {
      return sched;
    }
  }
  return null;
}

export function showDefaultCadenceToast(msg: string): void {
  if (typeof document === "undefined" || !document.body) return;
  const setTimer =
    typeof globalThis.setTimeout === "function"
      ? globalThis.setTimeout
      : typeof window !== "undefined" && typeof window.setTimeout === "function"
        ? window.setTimeout
        : null;
  const clearTimer =
    typeof globalThis.clearTimeout === "function"
      ? globalThis.clearTimeout
      : typeof window !== "undefined" && typeof window.clearTimeout === "function"
        ? window.clearTimeout
        : null;

  const theme =
    typeof window !== "undefined" ? syncPaseoThemeCssVariables(document, window) : null;
  let toastEl = document.getElementById("paseo-finder-cadence-toast");
  if (!toastEl) {
    toastEl = document.createElement("div");
    toastEl.id = "paseo-finder-cadence-toast";
    toastEl.setAttribute("data-testid", "paseo-finder-cadence-toast");
    toastEl.setAttribute("data-finder-runs-injected", "true");
    Object.assign(toastEl.style, {
      position: "fixed",
      bottom: "24px",
      right: "24px",
      zIndex: "99999",
      padding: "8px 14px",
      borderRadius: "8px",
      fontSize: "12px",
      fontWeight: "500",
      pointerEvents: "none",
      transition: "opacity 180ms ease, transform 180ms ease",
      opacity: "0",
      transform: "translateY(8px)",
    });
    markPluginInjected(toastEl);
    document.body.appendChild(toastEl);
  }
  toastEl.style.backgroundColor = theme ? theme.surface2 : "var(--paseo-finder-surface-2, #f4f4f5)";
  toastEl.style.color = theme ? theme.foreground : "var(--paseo-finder-fg, #18181b)";
  toastEl.style.border = `1px solid ${theme ? theme.border : "var(--paseo-finder-border, #e4e4e7)"}`;
  toastEl.style.boxShadow = theme ? theme.shadowLg : "0 8px 24px rgba(0, 0, 0, 0.14)";
  toastEl.textContent = msg;
  toastEl.style.opacity = "1";
  toastEl.style.transform = "translateY(0)";
  const timerKey = "__toast_timer";
  const holder = toastEl as unknown as Record<string, ReturnType<typeof setTimeout> | undefined>;
  if (holder[timerKey] && clearTimer) clearTimer(holder[timerKey] as never);
  if (setTimer) {
    holder[timerKey] = setTimer(() => {
      if (toastEl) {
        toastEl.style.opacity = "0";
        toastEl.style.transform = "translateY(8px)";
      }
    }, 2600);
  }
}

export async function triggerRunScheduleNow(
  scheduleId: string,
  clientOverride?: ScheduleRunsWebClient,
  showToastOverride?: (msg: string) => void,
): Promise<{ ok: boolean; message: string }> {
  const activeClient = clientOverride ?? activeScheduleRunsClient;
  if (!activeClient) {
    return { ok: false, message: "Schedule client is not initialized" };
  }
  const isZh = isChineseLocale();
  try {
    const res = await activeClient.call(openScheduleRunSessionRpc, {
      action: "run-now",
      scheduleId,
      dryRun: false,
    });
    const toast = showToastOverride ?? activeShowToast ?? showDefaultCadenceToast;
    const msg = isZh
      ? `已触发节奏 "${res.scheduleName || scheduleId}" 立即运行`
      : (res.message || `Triggered run for schedule ${scheduleId}`);
    toast(msg);
    setTimeout(() => {
      void refreshScheduleCache(activeClient, true);
    }, 1500);
    return { ok: res.ok, message: msg };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const toast = showToastOverride ?? activeShowToast ?? showDefaultCadenceToast;
    const errText = isZh ? `触发节奏运行失败: ${errMsg}` : `Run failed: ${errMsg}`;
    toast(errText);
    return { ok: false, message: errMsg };
  }
}

let activePrefsSourceBadge: "plugin-settings" | "localStorage" | "default" =
  "default";
const domHealthState = {
  observerConnected: false,
  circuitBreakerTripped: false,
  circuitBreakerReason: null as string | null,
  circuitBreakerTrippedAtIso: null as string | null,
  totalPasses: 0,
  writePasses: 0,
  skippedNoOpPasses: 0,
  totalDomWrites: 0,
  ignoredSelfMutationBatches: 0,
  lastPassDurationMs: 0,
  lastDecoratedRowCount: 0,
  lastCadenceBadgeCount: 0,
  lastRewrittenStandbyTitleCount: 0,
  recentWriteTimestampsMs: [] as number[],
};

const DEFAULT_SCHEDULE_RUNS_PREFS: Omit<ScheduleRunsPreferences, "sourceBadge"> = {
  enabled: true,
  collapseDuplicateMarkers: true,
  enrichCadenceArtifacts: true,
  autoReconcileTimeline: true,
};

export function readScheduleRunsPreferences(
  storageOverride?: Pick<Storage, "getItem"> | null,
): ScheduleRunsPreferences {
  const storage =
    storageOverride ??
    (typeof window !== "undefined" ? window.localStorage : null);
  if (!storage) {
    return { ...DEFAULT_SCHEDULE_RUNS_PREFS, sourceBadge: activePrefsSourceBadge };
  }
  try {
    const raw = storage.getItem(SCHEDULE_RUNS_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_SCHEDULE_RUNS_PREFS, sourceBadge: activePrefsSourceBadge };
    }
    const parsed = JSON.parse(raw) as Partial<ScheduleRunsPreferences>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
      collapseDuplicateMarkers:
        typeof parsed.collapseDuplicateMarkers === "boolean"
          ? parsed.collapseDuplicateMarkers
          : true,
      enrichCadenceArtifacts:
        typeof parsed.enrichCadenceArtifacts === "boolean"
          ? parsed.enrichCadenceArtifacts
          : true,
      autoReconcileTimeline:
        typeof parsed.autoReconcileTimeline === "boolean"
          ? parsed.autoReconcileTimeline
          : true,
      sourceBadge: parsed.sourceBadge ?? "localStorage",
    };
  } catch {
    return { ...DEFAULT_SCHEDULE_RUNS_PREFS, sourceBadge: activePrefsSourceBadge };
  }
}

export function syncScheduleRunsPreferences(
  enabledOrPatch:
    | boolean
    | Partial<Omit<ScheduleRunsPreferences, "sourceBadge">>,
  sourceBadge: "plugin-settings" | "localStorage" | "default" = "plugin-settings",
  storageOverride?: Pick<Storage, "setItem" | "getItem"> | null,
): ScheduleRunsPreferences {
  const prev = readScheduleRunsPreferences(storageOverride);
  const patch =
    typeof enabledOrPatch === "boolean"
      ? { enabled: enabledOrPatch }
      : enabledOrPatch;
  const next: ScheduleRunsPreferences = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
    collapseDuplicateMarkers:
      typeof patch.collapseDuplicateMarkers === "boolean"
        ? patch.collapseDuplicateMarkers
        : prev.collapseDuplicateMarkers,
    enrichCadenceArtifacts:
      typeof patch.enrichCadenceArtifacts === "boolean"
        ? patch.enrichCadenceArtifacts
        : prev.enrichCadenceArtifacts,
    autoReconcileTimeline:
      typeof patch.autoReconcileTimeline === "boolean"
        ? patch.autoReconcileTimeline
        : prev.autoReconcileTimeline,
    sourceBadge,
  };
  activePrefsSourceBadge = sourceBadge;
  const storage =
    storageOverride ??
    (typeof window !== "undefined" ? window.localStorage : null);
  if (storage) {
    try {
      storage.setItem(SCHEDULE_RUNS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
  }
  if (!next.enabled) {
    globalCleanupInjectedScheduleNodes?.();
  } else {
    globalReconnectAndRefreshEnhancer?.();
  }
  return next;
}

export function resetScheduleRunsPreferences(
  storageOverride?: Pick<Storage, "setItem" | "getItem"> | null,
): ScheduleRunsPreferences {
  return syncScheduleRunsPreferences(
    { ...DEFAULT_SCHEDULE_RUNS_PREFS },
    "default",
    storageOverride,
  );
}

export function getScheduleRunsDomHealthSnapshot(): ScheduleRunsDomHealthSnapshot {
  const prefs = readScheduleRunsPreferences();
  return {
    enabled: prefs.enabled,
    collapseDuplicateMarkers: prefs.collapseDuplicateMarkers,
    enrichCadenceArtifacts: prefs.enrichCadenceArtifacts,
    autoReconcileTimeline: prefs.autoReconcileTimeline,
    sourceBadge: prefs.sourceBadge,
    observerConnected: domHealthState.observerConnected,
    circuitBreakerTripped: domHealthState.circuitBreakerTripped,
    circuitBreakerReason: domHealthState.circuitBreakerReason,
    circuitBreakerTrippedAtIso: domHealthState.circuitBreakerTrippedAtIso,
    totalPasses: domHealthState.totalPasses,
    writePasses: domHealthState.writePasses,
    skippedNoOpPasses: domHealthState.skippedNoOpPasses,
    totalDomWrites: domHealthState.totalDomWrites,
    ignoredSelfMutationBatches: domHealthState.ignoredSelfMutationBatches,
    lastPassDurationMs: domHealthState.lastPassDurationMs,
    lastDecoratedRowCount: domHealthState.lastDecoratedRowCount,
    lastCadenceBadgeCount: domHealthState.lastCadenceBadgeCount,
    lastRewrittenStandbyTitleCount: domHealthState.lastRewrittenStandbyTitleCount,
    cachedScheduleCount: cachedSchedulesById.size,
    cachedTotalRuns: cachedTotals.totalRuns,
    lastFetchIso: lastFetchMs > 0 ? new Date(lastFetchMs).toISOString() : null,
    filterQuery: activeSchedulesFilterQuery,
    filterFacet: activeSchedulesFilterFacet,
    visibleScheduleCount: lastFilteredVisibleCount,
    totalScheduleRowCount: lastFilteredTotalCount,
    lastNavigation: lastNavigationReceipt,
  };
}

export function getLastScheduleNavigationReceipt(): ScheduleRunNavigationReceipt | null {
  return lastNavigationReceipt;
}

export function resetScheduleRunsDomCircuitBreaker(): ScheduleRunsDomHealthSnapshot {
  domHealthState.circuitBreakerTripped = false;
  domHealthState.circuitBreakerReason = null;
  domHealthState.circuitBreakerTrippedAtIso = null;
  domHealthState.recentWriteTimestampsMs = [];
  globalReconnectAndRefreshEnhancer?.();
  return getScheduleRunsDomHealthSnapshot();
}

export function setTextContentIfChanged(
  el: { textContent: string | null },
  nextText: string,
): boolean {
  if (el.textContent === nextText) {
    return false;
  }
  el.textContent = nextText;
  return true;
}

function isInjectedScheduleRunsNode(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const current = node as {
    id?: string;
    parentNode?: unknown;
    parentElement?: unknown;
    getAttribute?: (name: string) => string | null;
  };
  let cursor: typeof current | null = current;
  let depth = 0;
  while (cursor && depth < 10) {
    if (
      cursor.id === "paseo-finder-all-runs-toolbar" ||
      cursor.id === "paseo-finder-all-runs-summary" ||
      cursor.id === "paseo-finder-schedules-model-routing-btn" ||
      cursor.id === "paseo-finder-schedules-filter-input" ||
      cursor.id === "paseo-finder-schedules-filter-empty" ||
      cursor.id === "paseo-finder-schedules-col-header" ||
      cursor.id === "paseo-finder-schedule-runs-drawer" ||
      cursor.id === "paseo-finder-sidebar-ts-style" ||
      cursor.id === "paseo-finder-cadence-toast"
    ) {
      return true;
    }
    if (typeof cursor.getAttribute === "function") {
      if (cursor.getAttribute("data-finder-runs-injected") === "true") {
        return true;
      }
      const tid = cursor.getAttribute("data-testid") ?? "";
      if (
        tid === "schedules-all-runs-btn" ||
        tid === "schedules-model-routing-btn" ||
        tid === "schedules-col-header" ||
        tid === "schedule-runs-drawer" ||
        tid === "paseo-finder-cadence-toast" ||
        tid.startsWith("schedules-filter-") ||
        tid.startsWith("schedule-runs-pill-") ||
        tid.startsWith("schedule-time-cols-") ||
        tid.startsWith("schedule-next-run-col-") ||
        tid.startsWith("schedule-last-run-col-") ||
        tid.startsWith("sidebar-project-timestamp-") ||
        tid.startsWith(SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX) ||
        tid.startsWith(LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX) ||
        tid.startsWith("sidebar-workspace-cadence-title-") ||
        tid.startsWith(WORKSPACE_HEADER_CADENCE_BADGE_PREFIX) ||
        tid.startsWith(LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX) ||
        tid.startsWith("workspace-header-cadence-title-") ||
        tid.startsWith("schedule-menu-runs-")
      ) {
        return true;
      }
    }
    cursor = (cursor.parentElement ?? cursor.parentNode ?? null) as
      | typeof current
      | null;
    depth += 1;
  }
  return false;
}

export function isSelfInjectedMutationBatch(
  records: ArrayLike<{
    target?: unknown;
    addedNodes?: ArrayLike<unknown>;
    removedNodes?: ArrayLike<unknown>;
  }>,
): boolean {
  if (!records || records.length === 0) return true;
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec) continue;
    if (isInjectedScheduleRunsNode(rec.target)) {
      continue;
    }
    const addedLen = rec.addedNodes?.length ?? 0;
    const removedLen = rec.removedNodes?.length ?? 0;
    if (addedLen === 0 && removedLen === 0) {
      return false;
    }
    for (let a = 0; a < addedLen; a += 1) {
      if (!isInjectedScheduleRunsNode(rec.addedNodes?.[a])) {
        return false;
      }
    }
    for (let r = 0; r < removedLen; r += 1) {
      if (!isInjectedScheduleRunsNode(rec.removedNodes?.[r])) {
        return false;
      }
    }
  }
  return true;
}

export interface MinimalScheduleDomElement {
  id?: string;
  type?: string;
  title?: string;
  className?: string;
  value?: string;
  placeholder?: string;
  hidden?: boolean;
  isConnected?: boolean;
  innerHTML?: string;
  textContent: string | null;
  style: Record<string, string>;
  firstChild?: MinimalScheduleDomElement | null;
  nextElementSibling?: MinimalScheduleDomElement | null;
  parentElement?: MinimalScheduleDomElement | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute?(name: string): void;
  hasAttribute(name: string): boolean;
  querySelector<T = MinimalScheduleDomElement>(selector: string): T | null;
  querySelectorAll?<T = MinimalScheduleDomElement>(selector: string): ArrayLike<T>;
  closest?<T = MinimalScheduleDomElement>(selector: string): T | null;
  appendChild(child: MinimalScheduleDomElement): void;
  insertBefore(
    newNode: MinimalScheduleDomElement,
    refNode: MinimalScheduleDomElement | null,
  ): void;
  remove?(): void;
  getBoundingClientRect?(): {
    left: number;
    top: number;
    width: number;
    height: number;
    right?: number;
  };
  focus?(): void;
  select?(): void;
  blur?(): void;
  addEventListener(
    type: string,
    listener: (ev: {
      key?: string;
      altKey?: boolean;
      metaKey?: boolean;
      ctrlKey?: boolean;
      isComposing?: boolean;
      preventDefault(): void;
      stopPropagation(): void;
    }) => void,
    useCapture?: boolean,
  ): void;
}

export interface MinimalScheduleDomDocument {
  activeElement?: unknown;
  head?: MinimalScheduleDomElement | null;
  documentElement?: MinimalScheduleDomElement | null;
  body?: MinimalScheduleDomElement | null;
  createElement(tag: string): MinimalScheduleDomElement;
  getElementById(id: string): MinimalScheduleDomElement | null;
  querySelector<T = MinimalScheduleDomElement>(selector: string): T | null;
  querySelectorAll<T = MinimalScheduleDomElement>(
    selector: string,
  ): ArrayLike<T>;
}

export function isHeaderElementVisible(
  el: MinimalScheduleDomElement | null | undefined,
  win?: Window | null,
): boolean {
  if (!el) return false;
  const selfHiddenForCadenceTitle =
    el.getAttribute?.("data-finder-cadence-raw-title") === "1";
  const visibilityTarget = selfHiddenForCadenceTitle
    ? (el.parentElement?.querySelector<MinimalScheduleDomElement>(
        '[data-testid^="workspace-header-cadence-title-"]',
      ) ?? el.parentElement)
    : el;
  if (!visibilityTarget) return false;

  const rectFn = (visibilityTarget as unknown as {
    getBoundingClientRect?: () => { width: number; height: number } | null;
  }).getBoundingClientRect;
  if (typeof rectFn === "function") {
    try {
      const rect = rectFn.call(visibilityTarget);
      if (rect && rect.width === 0 && rect.height === 0) {
        return false;
      }
    } catch {
      // Ignore in synthetic test DOMs
    }
  }
  let cur: MinimalScheduleDomElement | null | undefined = visibilityTarget;
  let depth = 0;
  // Walk up to 28 levels because Expo Router / React Navigation NativeScreen wraps
  // CompactHeader -> ScreenTitle 12-18 levels deep inside `<div hidden style="display: none">`.
  while (cur && depth < 28) {
    depth += 1;
    const style = cur.style;
    if (
      style &&
      (style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0")
    ) {
      return false;
    }
    const ariaHidden = cur.getAttribute?.("aria-hidden");
    if (ariaHidden === "true") return false;
    if (cur.hasAttribute?.("hidden")) return false;
    if (typeof cur.getAttribute === "function" && cur.getAttribute("hidden") !== null) {
      return false;
    }
    if ((cur as unknown as { hidden?: boolean }).hidden === true) return false;

    const htmlEl = cur as unknown as HTMLElement;
    if (
      typeof win?.getComputedStyle === "function" &&
      htmlEl &&
      (htmlEl as unknown as { nodeType?: number }).nodeType === 1
    ) {
      try {
        const cs = win.getComputedStyle(htmlEl);
        if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) {
          return false;
        }
      } catch {
        // Ignore in synthetic test DOMs
      }
    }
    cur = cur.parentElement;
  }
  return true;
}

export function findVisibleHeaderTitleElement(
  doc: MinimalScheduleDomDocument,
  win?: Window | null,
): MinimalScheduleDomElement | null {
  if (typeof doc.querySelectorAll === "function") {
    const all = doc.querySelectorAll<MinimalScheduleDomElement>(
      '[data-testid="workspace-header-title"]',
    );
    if (all && all.length > 0) {
      // Iterate from last to first so in React Navigation stack transitions,
      // the newly pushed active screen (last in DOM order) wins over outgoing kept-alive screens.
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const el = all[i];
        if (el && isHeaderElementVisible(el, win)) {
          return el;
        }
      }
      return null;
    }
  }
  const fallback = doc.querySelector<MinimalScheduleDomElement>(
    '[data-testid="workspace-header-title"]',
  );
  if (fallback && isHeaderElementVisible(fallback, win)) {
    return fallback;
  }
  return null;
}

export type ScheduleRowSummarySlice = Pick<
  ScheduleRunsSummary,
  "id" | "name" | "totalRuns" | "lastRunStatus"
> &
  Partial<
    Pick<
      ScheduleRunsSummary,
      "lastRunAt" | "nextRunAt" | "status" | "runs" | "runningRuns" | "standbySlug"
    >
  >;

export type ResolvedCadenceSchedule = {
  id: string;
  name?: string;
  standbySlug?: string | null;
  status?: string;
  lastRunStatus?: string | null;
  runningRuns?: number;
  runs?: Array<Partial<ScheduleRunEntry>>;
};

export interface DecorateSchedulesDomOptions {
  schedulesById: ReadonlyMap<string, ScheduleRowSummarySlice | ScheduleRunsSummary>;
  totals: {
    totalSchedules: number;
    schedulesWithRuns: number;
    totalRuns: number;
  };
  isZh: boolean;
  win?: Window | null;
  theme?: PaseoThemeTokens;
  nowMs?: number;
  projectLastActiveByKey?: Record<string, string>;
  filterQuery?: string;
  filterFacet?: ScheduleFilterFacet;
  onFilterChange?: (query: string, facet: ScheduleFilterFacet) => void;
  onOpenDrawer: (scheduleId: string | null) => void;
  onRunNow?: (scheduleId: string) => Promise<unknown> | void;
  findCadenceForWorkspace?: (
    workspaceId?: string | null,
    workspaceTitle?: string | null,
  ) => ResolvedCadenceSchedule | null;
}

function resolveCadenceSchedule(
  cleanWorkspaceId: string,
  rowTitle: string,
  options: DecorateSchedulesDomOptions,
): ResolvedCadenceSchedule | null {
  const normWsId = (cleanWorkspaceId ?? "").replace(/^(?:local|srv_[^:]+):/, "").trim();
  if (options.findCadenceForWorkspace) {
    const custom = options.findCadenceForWorkspace(normWsId, rowTitle);
    if (custom) return custom;
  }
  const fromCacheOrStore = findCadenceScheduleForWorkspace(normWsId, rowTitle);
  if (fromCacheOrStore) {
    const richer = options.schedulesById.get(fromCacheOrStore.id);
    if (richer) {
      const storeMeta = normWsId
        ? findStoreAgentMeta(typeof window !== "undefined" ? window : null, normWsId)
        : null;
      const hasRunningStart = (runs?: Array<Partial<ScheduleRunEntry>>) =>
        Boolean(runs?.some((r) => r?.status === "running" && Boolean(r?.startedAt)));
      const mergedRuns = hasRunningStart(richer.runs)
        ? richer.runs
        : hasRunningStart(fromCacheOrStore.runs)
          ? [...(fromCacheOrStore.runs ?? []), ...(richer.runs ?? [])]
          : Array.isArray(richer.runs) && richer.runs.length > 0
            ? richer.runs
            : fromCacheOrStore.runs;
      const mergedBase: ResolvedCadenceSchedule = {
        id: richer.id ?? fromCacheOrStore.id,
        name: richer.name || fromCacheOrStore.name,
        standbySlug: richer.standbySlug ?? fromCacheOrStore.standbySlug ?? null,
        status: richer.status ?? fromCacheOrStore.status,
        lastRunStatus: fromCacheOrStore.lastRunStatus ?? richer.lastRunStatus,
        runningRuns: Math.max(
          fromCacheOrStore.runningRuns ?? 0,
          richer.runningRuns ?? 0,
        ),
        runs: mergedRuns,
      };
      const isRunningNow =
        Boolean(mergedBase.runningRuns && mergedBase.runningRuns > 0) ||
        mergedBase.lastRunStatus === "running";
      return isRunningNow
        ? enrichScheduleWithRunningState(mergedBase, normWsId, isRunningNow, storeMeta)
        : mergedBase;
    }
    return fromCacheOrStore;
  }

  const cleanTitle = rowTitle.trim().toLowerCase();
  const storeMeta = normWsId
    ? findStoreAgentMeta(typeof window !== "undefined" ? window : null, normWsId)
    : null;
  for (const [id, sched] of options.schedulesById.entries()) {
    const fullSched = sched as Partial<ScheduleRunsSummary>;
    if (
      normWsId &&
      (id === normWsId ||
        fullSched.id === normWsId ||
        id.replace(/^sched_/, "") === normWsId)
    ) {
      const base = { id: fullSched.id ?? id, name: fullSched.name ?? id, ...fullSched };
      return enrichScheduleWithRunningState(base, normWsId, false, storeMeta);
    }
    if (Array.isArray(fullSched.runs)) {
      for (let i = 0; i < fullSched.runs.length; i += 1) {
        const r = fullSched.runs[i];
        if (normWsId && r?.workspaceId && r.workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim() === normWsId) {
          const base = { id: fullSched.id ?? id, name: fullSched.name ?? id, ...fullSched };
          return enrichScheduleWithRunningState(base, normWsId, false, storeMeta);
        }
        if (
          cleanTitle &&
          cleanTitle.length >= 6 &&
          !GENERIC_CHAT_TITLES.has(cleanTitle) &&
          r?.workspaceName &&
          matchesWorkspaceNameWithStem(cleanTitle, r.workspaceName)
        ) {
          const base = { id: fullSched.id ?? id, name: fullSched.name ?? id, ...fullSched };
          return enrichScheduleWithRunningState(base, normWsId, false, storeMeta);
        }
      }
    }
    if (cleanTitle && matchScheduleTitleOrSlug(cleanTitle, fullSched.name, fullSched.standbySlug, fullSched.prompt)) {
      const base = { id: fullSched.id ?? id, name: fullSched.name ?? id, ...fullSched };
      return enrichScheduleWithRunningState(base, normWsId, false, storeMeta);
    }
  }
  return null;
}

export function ensurePaseoSidebarTimestampSetting(
  storageOverride?: Pick<Storage, "getItem" | "setItem"> | null,
): boolean {
  const storage =
    storageOverride ??
    (typeof window !== "undefined" ? window.localStorage : null);
  if (!storage) return false;
  const HEALED_KEY = "paseo:finder-plugin:healed-sidebar-trailing-v1";
  try {
    if (storage.getItem(HEALED_KEY) === "1") return false;
    const raw = storage.getItem("paseo:app-settings");
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && parsed.sidebarWorkspaceTrailing === "diff") {
      parsed.sidebarWorkspaceTrailing = "timestamp";
      storage.setItem("paseo:app-settings", JSON.stringify(parsed));
      storage.setItem(HEALED_KEY, "1");
      return true;
    }
    storage.setItem(HEALED_KEY, "1");
    return false;
  } catch {
    return false;
  }
}

export function setCachedSchedulesForTesting(
  map: Map<string, ScheduleRunsSummary>,
  workspaceScheduleMap?: Record<
    string,
    { scheduleId: string; scheduleName: string; isRunning: boolean; runStatus: string }
  >,
): void {
  cachedSchedulesById = map;
  if (workspaceScheduleMap) {
    cachedWorkspaceScheduleMap = workspaceScheduleMap;
  }
}

export function resetScheduleRunsCacheForTesting(): void {
  cachedSchedulesById = new Map();
  cachedWorkspaceScheduleMap = {};
  cachedProjectLastActiveByKey = {};
  cachedTotals = {
    totalSchedules: 0,
    schedulesWithRuns: 0,
    totalRuns: 0,
    succeededRuns: 0,
    failedRuns: 0,
    runningRuns: 0,
  };
  lastFetchMs = 0;
  lastFetchAttemptMs = 0;
  activeSchedulesFilterQuery = "";
  activeSchedulesFilterFacet = "all";
  lastFilteredVisibleCount = 0;
  lastFilteredTotalCount = 0;
  lastNavigationReceipt = null;
}

const FILTER_SEARCH_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<circle cx="11" cy="11" r="8"/>' +
  '<path d="m21 21-4.34-4.34"/>' +
  "</svg>";

const FILTER_CLEAR_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M18 6 6 18"/>' +
  '<path d="m6 6 12 12"/>' +
  "</svg>";

function isMacHostPlatform(): boolean {
  if (typeof navigator === "undefined") return true;
  const plat = navigator.platform ?? "";
  const ua = navigator.userAgent ?? "";
  return /Mac|iPhone|iPad/i.test(plat) || /Mac OS/i.test(ua);
}

function setFilteredOutAttr(
  el: MinimalScheduleDomElement,
  hidden: boolean,
): boolean {
  const cur = el.getAttribute("data-finder-schedule-filtered-out") === "1";
  if (cur === hidden) return false;
  if (hidden) {
    el.setAttribute("data-finder-schedule-filtered-out", "1");
  } else if (typeof el.removeAttribute === "function") {
    el.removeAttribute("data-finder-schedule-filtered-out");
  } else {
    el.setAttribute("data-finder-schedule-filtered-out", "0");
  }
  return true;
}

function resolveScheduleRowsCardElement(
  tableEl: MinimalScheduleDomElement | null,
  firstRow: MinimalScheduleDomElement | null | undefined,
): MinimalScheduleDomElement | null {
  if (!tableEl || !firstRow) return null;
  let cur: MinimalScheduleDomElement | null | undefined = firstRow.parentElement;
  let depth = 0;
  while (cur && depth < 6) {
    if (cur.parentElement === tableEl) {
      return cur;
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return firstRow.parentElement ?? null;
}

function resolveScheduleRowHideTarget(
  row: MinimalScheduleDomElement,
  rowsCardEl: MinimalScheduleDomElement | null,
): MinimalScheduleDomElement {
  if (!rowsCardEl) return row;
  let cur: MinimalScheduleDomElement = row;
  let depth = 0;
  while (cur.parentElement && cur.parentElement !== rowsCardEl && depth < 4) {
    cur = cur.parentElement;
    depth += 1;
  }
  return cur;
}

function ensurePaseoCadenceStyles(doc: MinimalScheduleDomDocument): boolean {
  const hoverStyle = doc.getElementById("paseo-finder-sidebar-ts-style");
  if (!hoverStyle && typeof document !== "undefined" && doc === (document as unknown)) {
    const headEl = document.head ?? document.body;
    if (headEl) {
      const styleEl = document.createElement("style");
      styleEl.id = "paseo-finder-sidebar-ts-style";
      styleEl.setAttribute("data-finder-runs-injected", "true");
      markPluginInjected(styleEl);
      styleEl.textContent = `
[data-testid^="sidebar-project-row-"]:hover [data-testid^="sidebar-project-timestamp-"] {
  opacity: 0 !important;
}
[data-finder-schedule-filtered-out="1"] {
  display: none !important;
}
[data-finder-cadence-raw-title="1"] {
  display: none !important;
}
#paseo-finder-all-runs-toolbar {
  position: sticky;
  top: 0;
  z-index: 12;
  backdrop-filter: blur(8px);
}
.pfsf-field {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 220px;
  min-width: 180px;
  max-width: 380px;
  padding: 5px 10px;
  border-radius: 8px;
  background: var(--paseo-finder-surface-0, #ffffff);
  border: 1px solid var(--paseo-finder-border, #e4e4e7);
  color: var(--paseo-finder-fg-muted, #71717a);
  transition: border-color 120ms ease, background-color 120ms ease;
}
.pfsf-field:focus-within {
  border-color: var(--paseo-finder-border-accent, #a1a1aa);
  background: var(--paseo-finder-surface-2, #f4f4f5);
}
.pfsf-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  padding: 0;
  height: 20px;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  color: var(--paseo-finder-fg, #18181b);
}
.pfsf-input::placeholder {
  color: var(--paseo-finder-fg-muted, #71717a);
  opacity: 1;
}
.pfsf-kbd {
  flex: 0 0 auto;
  font-size: 11px;
  line-height: 16px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid var(--paseo-finder-border, #e4e4e7);
  color: var(--paseo-finder-fg-muted, #71717a);
  user-select: none;
}
.pfsf-clear {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--paseo-finder-fg-muted, #71717a);
  cursor: pointer;
}
.pfsf-clear:hover {
  color: var(--paseo-finder-fg, #18181b);
  background: var(--paseo-finder-surface-2, #f4f4f5);
}
.pfsf-facets {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.pfsf-facet {
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--paseo-finder-border, #e4e4e7);
  background: var(--paseo-finder-surface-0, #ffffff);
  color: var(--paseo-finder-fg-muted, #71717a);
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.pfsf-facet:hover {
  color: var(--paseo-finder-fg, #18181b);
  background: var(--paseo-finder-surface-2, #f4f4f5);
}
.pfsf-facet[aria-pressed="true"] {
  background: var(--paseo-finder-primary, #18181b);
  border-color: var(--paseo-finder-primary, #18181b);
  color: var(--paseo-finder-primary-fg, #ffffff);
  font-weight: 600;
}
@keyframes paseoCadenceBadgeBreathe {
  0%, 100% {
    opacity: 0.65;
    transform: scale(0.96);
  }
  50% {
    opacity: 1;
    transform: scale(1.06);
  }
}
[data-testid^="${SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}"][data-running="true"],
[data-testid^="${WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"][data-running="true"] {
  animation: paseoCadenceBadgeBreathe 2s ease-in-out infinite;
}
`;
      headEl.appendChild(styleEl);
      return true;
    }
  }
  return false;
}

function setRawCadenceTitleHiddenAttr(
  el: MinimalScheduleDomElement | null | undefined,
  hidden: boolean,
): boolean {
  if (!el) return false;
  const cur = el.getAttribute("data-finder-cadence-raw-title") === "1";
  if (cur === hidden) return false;
  if (hidden) {
    el.setAttribute("data-finder-cadence-raw-title", "1");
  } else if (typeof el.removeAttribute === "function") {
    el.removeAttribute("data-finder-cadence-raw-title");
  } else {
    el.setAttribute("data-finder-cadence-raw-title", "0");
  }
  return true;
}

function syncCadenceCleanDisplayTitle(
  doc: MinimalScheduleDomDocument,
  titleEl: MinimalScheduleDomElement | null | undefined,
  containerEl: MinimalScheduleDomElement | null | undefined,
  testId: string,
  cleanTitle: string | null,
  tooltipText: string,
  themeKey: string,
  isHeader: boolean,
): { domWrites: number; rewritten: boolean } {
  let domWrites = 0;
  const parent = titleEl?.parentElement ?? containerEl ?? null;
  const existing = parent?.querySelector<MinimalScheduleDomElement>(
    `[data-testid="${testId}"]`,
  ) ?? null;

  if (!cleanTitle || !titleEl || !parent) {
    if (setRawCadenceTitleHiddenAttr(titleEl, false)) {
      domWrites += 1;
    }
    if (existing) {
      existing.remove?.();
      domWrites += 1;
    }
    return { domWrites, rewritten: false };
  }

  if (setRawCadenceTitleHiddenAttr(titleEl, true)) {
    domWrites += 1;
  }

  let displayEl = existing;
  if (!displayEl) {
    displayEl = doc.createElement("span");
    displayEl.setAttribute("data-testid", testId);
    displayEl.setAttribute("data-finder-runs-injected", "true");
    if (typeof Element !== "undefined" && (displayEl as unknown) instanceof Element) {
      markPluginInjected(displayEl as unknown as Element);
    }
    parent.insertBefore(displayEl, titleEl.nextElementSibling ?? null);
    domWrites += 1;
  }

  const sig = `${themeKey}:${cleanTitle}:${tooltipText}:${isHeader ? "h" : "s"}`;
  if (displayEl.getAttribute("data-finder-cadence-title-sig") !== sig) {
    displayEl.setAttribute("data-finder-cadence-title-sig", sig);
    setTextContentIfChanged(displayEl, cleanTitle);
    displayEl.title = tooltipText;
    const stylePatch: Record<string, string> = {
      display: "block",
      flex: isHeader ? "0 1 auto" : "1 1 auto",
      minWidth: "0",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      userSelect: "none",
    };
    try {
      if (
        typeof window !== "undefined" &&
        typeof window.getComputedStyle === "function" &&
        typeof Element !== "undefined" &&
        (titleEl as unknown) instanceof Element
      ) {
        const cs = window.getComputedStyle(titleEl as unknown as Element);
        if (cs) {
          if (cs.fontSize) stylePatch.fontSize = cs.fontSize;
          if (cs.fontWeight) stylePatch.fontWeight = cs.fontWeight;
          if (cs.lineHeight) stylePatch.lineHeight = cs.lineHeight;
          if (cs.fontFamily) stylePatch.fontFamily = cs.fontFamily;
          if (cs.color) stylePatch.color = cs.color;
          if (cs.letterSpacing) stylePatch.letterSpacing = cs.letterSpacing;
        }
      }
    } catch {
      // Ignore computed style failures in synthetic test DOMs
    }
    Object.assign(displayEl.style, stylePatch);
    domWrites += 1;
  }

  return { domWrites, rewritten: true };
}

/**
 * Computes the `right` pixel inset for `sidebar-project-timestamp-<viewKey>`.
 *
 * Paseo 0.21+ renders a persistent trailing collapse chevron (`[data-testid="sidebar-group-chevron"]`)
 * on the right edge of `sidebar-project-row-*` alongside a hover-revealed `+` button to its left.
 * Placing the badge at a hardcoded `right: 10px` paints it directly on top of that chevron; when a
 * trailing chevron is present, shift the badge to its left (inside the unhovered `+` slot).
 */
export function computeSidebarProjectTimestampRightPx(
  projRow: MinimalScheduleDomElement,
): number {
  const trailingChevron = projRow.querySelector<MinimalScheduleDomElement>(
    '[data-testid="sidebar-group-chevron"]',
  );
  if (!trailingChevron) {
    return 10;
  }
  const rowRect = projRow.getBoundingClientRect?.();
  const chevRect = trailingChevron.getBoundingClientRect?.();
  if (
    rowRect &&
    chevRect &&
    rowRect.width > 0 &&
    chevRect.width > 0
  ) {
    const rowRight =
      typeof rowRect.right === "number" ? rowRect.right : rowRect.left + rowRect.width;
    if (rowRight >= chevRect.left) {
      return Math.max(28, Math.ceil(rowRight - chevRect.left + 4));
    }
  }
  return 30;
}

export function decorateSchedulesDomOnDocument(
  doc: MinimalScheduleDomDocument,
  options: DecorateSchedulesDomOptions,
): { rowCount: number; domWrites: number; cadenceBadgeCount: number; rewrittenStandbyTitleCount: number } {
  if (options.schedulesById && options.schedulesById.size > 0) {
    for (const [id, s] of options.schedulesById.entries()) {
      cachedSchedulesById.set(id, s as ScheduleRunsSummary);
    }
  }
  const copy = options.isZh ? COPY_ZH : COPY_EN;
  const theme = options.theme;
  const themeKey = theme?.name ?? "default";
  const nowMs = options.nowMs ?? Date.now();
  const minuteBucket = Math.floor(nowMs / 60_000);
  const elapsedBucket = Math.floor(nowMs / 15_000);
  let domWrites = 0;
  let cadenceBadgeCount = 0;
  let rewrittenStandbyTitleCount = 0;
  const targetWin = options.win ?? (typeof window !== "undefined" ? window : null);
  const tracker = getCadenceMountedTracker(doc);
  const mountedSidebarWorkspaceIds: string[] = [];
  let hasMountedHeaderBadge = false;

  if (ensurePaseoCadenceStyles(doc)) {
    domWrites += 1;
  }

  // Decorate left-sidebar project folder rows (`sidebar-project-row-<viewKey>`) with compact relative age (`18h`, `2d`)
  const projMap = options.projectLastActiveByKey;
  if (projMap && Object.keys(projMap).length > 0) {
    const projectRows = doc.querySelectorAll<MinimalScheduleDomElement>(
      '[data-testid^="sidebar-project-row-"]',
    );
    if (projectRows && projectRows.length > 0) {
      for (let p = 0; p < projectRows.length; p += 1) {
        const projRow = projectRows[p];
        if (!projRow) continue;
        const projTestId = projRow.getAttribute("data-testid") ?? "";
        const viewKey = projTestId.replace(/^sidebar-project-row-/, "").trim();
        if (!viewKey) continue;
        const iso = projMap[viewKey] ?? null;
        const ageText = formatCompactSidebarAge(iso, nowMs);
        if (!ageText) continue;

        let tsBadge = projRow.querySelector<MinimalScheduleDomElement>(
          `[data-testid="sidebar-project-timestamp-${viewKey}"]`,
        );
        if (!tsBadge) {
          tsBadge = doc.createElement("span");
          tsBadge.setAttribute(
            "data-testid",
            `sidebar-project-timestamp-${viewKey}`,
          );
          tsBadge.setAttribute("data-finder-runs-injected", "true");
          if (!projRow.style.position) {
            projRow.style.position = "relative";
          }
          projRow.appendChild(tsBadge);
          domWrites += 1;
        }
        const rightOffsetPx = computeSidebarProjectTimestampRightPx(projRow);
        const projSig = `${themeKey}:${minuteBucket}:${ageText}:${rightOffsetPx}`;
        if (tsBadge.getAttribute("data-finder-proj-ts-sig") !== projSig) {
          tsBadge.setAttribute("data-finder-proj-ts-sig", projSig);
          if (setTextContentIfChanged(tsBadge, ageText)) {
            domWrites += 1;
          }
          tsBadge.title = iso
            ? `${formatAntigravityRunTimestamp(iso, { nowMs, isZh: options.isZh })} (${iso})`
            : ageText;
          Object.assign(tsBadge.style, {
            position: "absolute",
            right: `${rightOffsetPx}px`,
            top: "50%",
            transform: "translateY(-50%)",
            fontSize: "12px",
            lineHeight: "20px",
            fontWeight: "400",
            color: theme ? theme.foregroundMuted : "#9ca3af",
            opacity: "0.75",
            pointerEvents: "none",
            userSelect: "none",
            transition: "opacity 120ms ease",
          });
        }
      }
    }
  }

  // Decorate left-sidebar workspace rows with small stopwatch/clock cadence badge
  const seenSidebarWsIds = new Set<string>();
  const workspaceRows = doc.querySelectorAll<MinimalScheduleDomElement>(
    '[data-testid^="sidebar-workspace-row-"]',
  );
  if (workspaceRows && workspaceRows.length > 0) {
    for (let w = 0; w < workspaceRows.length; w += 1) {
      const rowEl = workspaceRows[w];
      if (!rowEl) continue;
      const testId = rowEl.getAttribute("data-testid") ?? "";
      const parsed = parseSidebarWorkspaceRowTestId(testId);
      if (!parsed?.workspaceId) continue;
      const cleanWorkspaceId = parsed.workspaceId;
      seenSidebarWsIds.add(cleanWorkspaceId);
      const titleEl = findSidebarRowTitleElement(
        rowEl as unknown as MinimalElement,
        parsed.workspaceKey,
      ) as MinimalScheduleDomElement | null;
      const rowTitleText = (titleEl?.textContent ?? "").trim();

      const sched = resolveCadenceSchedule(
        cleanWorkspaceId,
        rowTitleText,
        options,
      );

      const existingBadge = rowEl.querySelector<MinimalScheduleDomElement>(
        `[data-testid="${SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}${cleanWorkspaceId}"]`,
      );

      if (!sched) {
        tracker.sidebarBadges.delete(cleanWorkspaceId);
        if (existingBadge) {
          existingBadge.remove?.();
          domWrites += 1;
        }
        const cleaned = syncCadenceCleanDisplayTitle(
          doc,
          titleEl,
          rowEl,
          `sidebar-workspace-cadence-title-${cleanWorkspaceId}`,
          null,
          "",
          themeKey,
          false,
        );
        domWrites += cleaned.domWrites;
        continue;
      }

      // E4: Detect unexpected external removal while the same rowEl stays connected
      const prevSidebarEntry = tracker.sidebarBadges.get(cleanWorkspaceId);
      if (
        prevSidebarEntry &&
        prevSidebarEntry.rowEl === rowEl &&
        rowEl.isConnected !== false &&
        (!existingBadge ||
          (existingBadge !== prevSidebarEntry.node && prevSidebarEntry.node.isConnected === false))
      ) {
        recordFlap(
          {
            module: SCHEDULE_RUNS_FLAP_MODULE,
            surface: SCHEDULE_RUNS_SIDEBAR_BADGE_FLAP_SURFACE,
            kind: "remove",
            writer: "foreign",
            detail: LEGACY_COEXISTENCE_FOREIGN_REMOVE_DETAIL,
          },
          targetWin ?? undefined,
        );
        tracker.sidebarBadges.delete(cleanWorkspaceId);
      }

      cadenceBadgeCount += 1;

      const isInWorkingGroup = Boolean(
        rowEl.closest?.('[data-testid*="working"]') ||
        rowEl.closest?.('[data-testid^="sidebar-status-group-rows-working"]') ||
        rowEl.closest?.('[data-testid*="running"]') ||
        rowEl.closest?.('[data-testid^="sidebar-status-group-rows-running"]') ||
        (rowEl.parentElement &&
          ((rowEl.parentElement.getAttribute("data-testid") ?? "").includes("working") ||
           (rowEl.parentElement.getAttribute("data-testid") ?? "").includes("running"))) ||
        rowEl.querySelector?.('[data-testid*="status-indicator-running"]') ||
        rowEl.querySelector?.('[data-testid="project-status-badge"][aria-label*="Working" i]') ||
        rowEl.querySelector?.('[data-testid="project-status-badge"][aria-label*="Running" i]') ||
        rowEl.querySelector?.('[data-testid="project-status-badge"][aria-label*="工作中"]') ||
        rowEl.querySelector?.('[data-testid="project-status-badge"][aria-label*="进行中"]') ||
        rowEl.querySelector?.('[role="status"][aria-label*="Working" i]') ||
        rowEl.querySelector?.('[role="status"][aria-label*="Running" i]') ||
        rowEl.querySelector?.('[role="status"][aria-label*="工作中"]') ||
        rowEl.querySelector?.('[role="status"][aria-label*="进行中"]'),
      );

      const metaForWs =
        (cleanWorkspaceId && cachedWorkspaceScheduleMap[cleanWorkspaceId]) ||
        (testId && cachedWorkspaceScheduleMap[testId]) ||
        null;
      const rowStoreMeta = cleanWorkspaceId
        ? findStoreAgentMeta(typeof window !== "undefined" ? window : null, cleanWorkspaceId)
        : null;
      const isWorkspaceExplicitlyFinished =
        metaForWs &&
        !metaForWs.isRunning &&
        metaForWs.runStatus &&
        metaForWs.runStatus !== "running" &&
        !isInWorkingGroup &&
        !rowStoreMeta?.isRunning;

      const isRunning = isWorkspaceExplicitlyFinished
        ? false
        : Boolean(
            isInWorkingGroup ||
            rowStoreMeta?.isRunning ||
            (metaForWs && metaForWs.isRunning) ||
            (!metaForWs &&
              ((sched.runningRuns && sched.runningRuns > 0) ||
                sched.lastRunStatus === "running")),
          );
      const runningElapsedSec = isRunning
        ? findRunningCadenceElapsedSec(sched, cleanWorkspaceId, nowMs)
        : null;
      const runningElapsedText = formatRunningCadenceElapsed(
        runningElapsedSec,
        options.isZh,
      );
      const schedStatus = sched.status ?? "active";
      const lastStatus = sched.lastRunStatus ?? "none";
      const schedDisplayName = (sched.name ?? "").trim();
      const cadenceSig = `${cleanWorkspaceId}:${sched.id}:${schedDisplayName}:${themeKey}:${schedStatus}:${lastStatus}:${isRunning ? 1 : 0}:${options.isZh ? "zh" : "en"}:${runningElapsedText ? `${elapsedBucket}:${runningElapsedText}` : "no-elapsed"}`;

      let badge = existingBadge;
      if (!badge) {
        badge = doc.createElement("span");
        badge.setAttribute(
          "data-testid",
          `${SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}${cleanWorkspaceId}`,
        );
        badge.setAttribute("data-finder-runs-injected", "true");
        badge.setAttribute("data-paseo-finder-injected", "true");
        badge.setAttribute("role", "button");
        badge.setAttribute("tabindex", "0");
        if (titleEl && titleEl.parentElement) {
          titleEl.parentElement.insertBefore(badge, titleEl);
        } else {
          rowEl.appendChild(badge);
        }
        domWrites += 1;
      }
      tracker.sidebarBadges.set(cleanWorkspaceId, { node: badge, rowEl });
      mountedSidebarWorkspaceIds.push(cleanWorkspaceId);
      if (
        rowEl.querySelector(
          `[data-testid="${LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}${cleanWorkspaceId}"]`,
        )
      ) {
        tracker.stickyHiddenLegacySidebarWs.add(cleanWorkspaceId);
      }

      if (badge.getAttribute("data-finder-cadence-sig") !== cadenceSig) {
        badge.setAttribute("data-finder-cadence-sig", cadenceSig);
        if (!badge.hasAttribute("data-finder-svg-mounted")) {
          badge.innerHTML = CADENCE_TIMER_SVG;
          badge.setAttribute("data-finder-svg-mounted", "1");
        }
        const schedName = schedDisplayName || sched.id || "Cadence";
        badge.title = options.isZh
          ? (isRunning
              ? `定时任务节奏: ${schedName} (运行中${runningElapsedText ? ` · 已耗时 ${runningElapsedText}` : ""}) · 单击查看运行记录，Alt+单击立即运行`
              : `定时任务节奏: ${schedName} · 单击查看运行记录，Alt+单击立即运行`)
          : (isRunning
              ? `Cadence: ${schedName} (Running${runningElapsedText ? ` · ${runningElapsedText} elapsed` : ""}) · Click to view history, Alt+Click to run now`
              : `Cadence: ${schedName} · Click to view history, Alt+Click to run now`);
        badge.setAttribute("data-running", isRunning ? "true" : "false");
        Object.assign(badge.style, {
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: "13px",
          height: "13px",
          marginRight: "4px",
          flexShrink: "0",
          alignSelf: "center",
          verticalAlign: "middle",
          cursor: "pointer",
          userSelect: "none",
          transformOrigin: "center",
          color: isRunning
            ? (theme?.statusSuccess ?? ((theme?.colorScheme ?? "light") === "light" ? "#059669" : "#10b981"))
            : (theme?.foregroundMuted ?? "#9ca3af"),
          opacity: isRunning ? "1" : "0.75",
          animation: isRunning
            ? "paseoCadenceBadgeBreathe 2s ease-in-out infinite"
            : "none",
          transition: "opacity 120ms ease, color 120ms ease, transform 120ms ease",
        });
        domWrites += 1;
      }

      if (!badge.hasAttribute("data-finder-cadence-bound")) {
        badge.setAttribute("data-finder-cadence-bound", "1");
        badge.addEventListener("mouseenter", () => {
          badge.style.opacity = "1";
        });
        badge.addEventListener("mouseleave", () => {
          const currentlyRunning = badge.getAttribute("data-running") === "true";
          badge.style.opacity = currentlyRunning ? "1" : "0.75";
        });
        const stopEv = (e: unknown) => {
          const me = e as {
            stopPropagation?: () => void;
            preventDefault?: () => void;
          };
          me.stopPropagation?.();
          me.preventDefault?.();
        };
        badge.addEventListener("pointerdown", stopEv);
        badge.addEventListener("mousedown", stopEv);
        badge.addEventListener("click", (e) => {
          const me = e as {
            stopPropagation?: () => void;
            preventDefault?: () => void;
            altKey?: boolean;
          };
          me.stopPropagation?.();
          me.preventDefault?.();
          if (me.altKey) {
            if (options.onRunNow) {
              void options.onRunNow(sched.id);
            }
          } else {
            options.onOpenDrawer(sched.id);
          }
        });
        badge.addEventListener("keydown", (e) => {
          const ke = e as {
            key?: string;
            stopPropagation?: () => void;
            preventDefault?: () => void;
            altKey?: boolean;
          };
          if (ke.key === "Enter" || ke.key === " ") {
            ke.stopPropagation?.();
            ke.preventDefault?.();
            if (ke.altKey) {
              if (options.onRunNow) {
                void options.onRunNow(sched.id);
              }
            } else {
              options.onOpenDrawer(sched.id);
            }
          }
        });
        domWrites += 1;
      }

      const cleanRowTitle = formatCadenceDisplayTitle(
        rowTitleText,
        schedDisplayName,
        sched.standbySlug,
      );
      const rowTitleSync = syncCadenceCleanDisplayTitle(
        doc,
        titleEl,
        rowEl,
        `sidebar-workspace-cadence-title-${cleanWorkspaceId}`,
        cleanRowTitle,
        cleanRowTitle ? `${cleanRowTitle} · ${rowTitleText}` : "",
        themeKey,
        false,
      );
      domWrites += rowTitleSync.domWrites;
      if (rowTitleSync.rewritten) {
        rewrittenStandbyTitleCount += 1;
      }
    }
  }

  // F10 (E13): Prune sidebar badge tracker entries whose workspace row is no longer in the document.
  for (const [wsKey, entry] of Array.from(tracker.sidebarBadges.entries())) {
    if (!seenSidebarWsIds.has(wsKey) || entry.rowEl.isConnected === false) {
      tracker.sidebarBadges.delete(wsKey);
    }
  }

  // Also decorate top active workspace header title (`workspace-header-title`) with cadence badge
  const headerTitleEl = findVisibleHeaderTitleElement(doc);
  if (headerTitleEl && headerTitleEl.parentElement) {
    const rawHeaderTitle = (headerTitleEl.textContent ?? "").trim();
    let activeWsId = "";
    if (typeof window !== "undefined") {
      const match = (window.location?.pathname ?? "").match(/\/workspace\/([^/?#]+)/);
      if (match?.[1]) {
        try {
          activeWsId = decodeURIComponent(match[1]).replace(/^(?:local|srv_[^:]+):/, "").trim();
        } catch {
          activeWsId = match[1].replace(/^(?:local|srv_[^:]+):/, "").trim();
        }
      }
    }
    if (!activeWsId) {
      const selectedRow = doc.querySelector<MinimalScheduleDomElement>(
        '[data-testid^="sidebar-workspace-row-"][aria-selected="true"]',
      );
      if (selectedRow) {
        const selTid = selectedRow.getAttribute("data-testid") ?? "";
        const parsed = parseSidebarWorkspaceRowTestId(selTid);
        if (parsed?.workspaceId) {
          activeWsId = parsed.workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim();
        }
      }
    }

    const sched = resolveCadenceSchedule(activeWsId, rawHeaderTitle, options);
    const existingHeaderBadge = headerTitleEl.parentElement.querySelector<MinimalScheduleDomElement>(
      `[data-testid^="${WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"]`,
    );

    const existingHeaderTitleEl = headerTitleEl.parentElement.querySelector<MinimalScheduleDomElement>(
      '[data-testid^="workspace-header-cadence-title-"]',
    );

    if (!sched) {
      tracker.headerBadge = null;
      if (existingHeaderBadge) {
        existingHeaderBadge.remove?.();
        domWrites += 1;
      }
      if (existingHeaderTitleEl) {
        existingHeaderTitleEl.remove?.();
        domWrites += 1;
      }
      if (setRawCadenceTitleHiddenAttr(headerTitleEl, false)) {
        domWrites += 1;
      }
    } else {
      const isHeaderActiveTurnRunning = Boolean(
        doc.querySelector?.('[data-testid="agent-turn-stop"]') ||
        doc.querySelector?.('button[aria-label*="Stop" i]') ||
        doc.querySelector?.('[role="button"][aria-label*="Stop" i]') ||
        doc.querySelector?.('[role="button"][aria-label*="Canceling" i]') ||
        doc.querySelector?.('[role="button"][aria-label*="停止"]') ||
        doc.querySelector?.('[data-testid="turn-status-running"]') ||
        (doc.querySelector?.('[data-testid^="sidebar-workspace-row-"][aria-selected="true"]')?.closest?.('[data-testid*="working"]')) ||
        (doc.querySelector?.('[data-testid^="sidebar-workspace-row-"][aria-selected="true"]')?.closest?.('[data-testid*="running"]')) ||
        (doc.querySelector?.('[data-testid^="sidebar-workspace-row-"][aria-selected="true"]')?.querySelector?.('[data-testid*="status-indicator-running"]')) ||
        (doc.querySelector?.('[data-testid^="sidebar-workspace-row-"][aria-selected="true"]')?.querySelector?.('[data-testid="project-status-badge"][aria-label*="Working" i]')) ||
        (doc.querySelector?.('[data-testid^="sidebar-workspace-row-"][aria-selected="true"]')?.querySelector?.('[data-testid="project-status-badge"][aria-label*="Running" i]')) ||
        (doc.querySelector?.('[data-testid^="sidebar-workspace-row-"][aria-selected="true"]')?.querySelector?.('[data-testid="project-status-badge"][aria-label*="工作中"]')) ||
        (doc.querySelector?.('[data-testid^="sidebar-workspace-row-"][aria-selected="true"]')?.querySelector?.('[data-testid="project-status-badge"][aria-label*="进行中"]')),
      );

      const metaForHeaderWs =
        (activeWsId && cachedWorkspaceScheduleMap[activeWsId]) || null;
      const headerStoreMeta = activeWsId
        ? findStoreAgentMeta(typeof window !== "undefined" ? window : null, activeWsId)
        : null;
      const isHeaderWsExplicitlyFinished =
        metaForHeaderWs &&
        !metaForHeaderWs.isRunning &&
        metaForHeaderWs.runStatus &&
        metaForHeaderWs.runStatus !== "running" &&
        !isHeaderActiveTurnRunning &&
        !headerStoreMeta?.isRunning;

      const isRunning = isHeaderWsExplicitlyFinished
        ? false
        : Boolean(
            isHeaderActiveTurnRunning ||
            headerStoreMeta?.isRunning ||
            (metaForHeaderWs && metaForHeaderWs.isRunning) ||
            (!metaForHeaderWs &&
              ((sched.runningRuns && sched.runningRuns > 0) ||
                sched.lastRunStatus === "running")),
          );
      const headerRunningElapsedSec = isRunning
        ? findRunningCadenceElapsedSec(sched, activeWsId, nowMs)
        : null;
      const headerRunningElapsedText = formatRunningCadenceElapsed(
        headerRunningElapsedSec,
        options.isZh,
      );
      const schedStatus = sched.status ?? "active";
      const lastStatus = sched.lastRunStatus ?? "none";
      const schedDisplayName = (sched.name ?? "").trim();
      const badgeTestId = `${WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}${sched.id}`;
      const headerCadenceSig = `${sched.id}:${schedDisplayName}:${themeKey}:${schedStatus}:${lastStatus}:${isRunning ? 1 : 0}:${options.isZh ? "zh" : "en"}:${headerRunningElapsedText ? `${elapsedBucket}:${headerRunningElapsedText}` : "no-elapsed"}`;

      // E4: Detect unexpected external removal while the same header container stays connected
      if (
        tracker.headerBadge &&
        tracker.headerBadge.headerParent === headerTitleEl.parentElement &&
        headerTitleEl.parentElement.isConnected !== false &&
        tracker.headerBadge.badgeTestId === badgeTestId &&
        (!existingHeaderBadge ||
          (existingHeaderBadge !== tracker.headerBadge.node &&
            tracker.headerBadge.node.isConnected === false))
      ) {
        recordFlap(
          {
            module: SCHEDULE_RUNS_FLAP_MODULE,
            surface: SCHEDULE_RUNS_HEADER_BADGE_FLAP_SURFACE,
            kind: "remove",
            writer: "foreign",
            detail: LEGACY_COEXISTENCE_FOREIGN_REMOVE_DETAIL,
          },
          targetWin ?? undefined,
        );
        tracker.headerBadge = null;
      }

      let badge = existingHeaderBadge;
      if (!badge || badge.getAttribute("data-testid") !== badgeTestId) {
        tracker.headerBadge = null;
        if (badge) {
          badge.remove?.();
          domWrites += 1;
        }
        badge = doc.createElement("span");
        badge.setAttribute("data-testid", badgeTestId);
        badge.setAttribute("data-finder-runs-injected", "true");
        badge.setAttribute("data-paseo-finder-injected", "true");
        badge.setAttribute("role", "button");
        badge.setAttribute("tabindex", "0");
        headerTitleEl.parentElement.insertBefore(badge, headerTitleEl);
        domWrites += 1;
      }
      tracker.headerBadge = {
        node: badge,
        headerParent: headerTitleEl.parentElement,
        badgeTestId,
      };
      hasMountedHeaderBadge = true;
      // E15 (G1): Mark each specific pre-Wave-5 legacy header cadence badge observed alongside
      // our mounted badge with our own attribute (never a window-wide hide), so remote sessions
      // where the new copy has no schedule keep their own freshly created legacy badge visible.
      const legacyHeaderNodes =
        typeof headerTitleEl.parentElement.querySelectorAll === "function"
          ? Array.from(
              headerTitleEl.parentElement.querySelectorAll<MinimalScheduleDomElement>(
                `[data-testid^="${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"]`,
              ),
            )
          : (() => {
              const single = headerTitleEl.parentElement.querySelector<MinimalScheduleDomElement>(
                `[data-testid^="${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"]`,
              );
              return single ? [single] : [];
            })();
      for (const legacyHeaderNode of legacyHeaderNodes) {
        if (!legacyHeaderNode) continue;
        tracker.markedHeaderOrphans.set(
          legacyHeaderNode as unknown as object,
          computeLegacyHeaderCadenceOrphanFingerprint(legacyHeaderNode),
        );
        if (legacyHeaderNode.getAttribute(LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR) !== "1") {
          legacyHeaderNode.setAttribute(LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR, "1");
        }
      }

      if (badge.getAttribute("data-finder-header-cadence-sig") !== headerCadenceSig) {
        badge.setAttribute("data-finder-header-cadence-sig", headerCadenceSig);
        if (!badge.hasAttribute("data-finder-svg-mounted")) {
          badge.innerHTML = CADENCE_TIMER_SVG;
          badge.setAttribute("data-finder-svg-mounted", "1");
        }
        const schedName = schedDisplayName || sched.id || "Cadence";
        badge.title = options.isZh
          ? (isRunning
              ? `定时任务节奏: ${schedName} (运行中${headerRunningElapsedText ? ` · 已耗时 ${headerRunningElapsedText}` : ""}) · 单击查看运行记录，Alt+单击立即运行`
              : `定时任务节奏: ${schedName} · 单击查看运行记录，Alt+单击立即运行`)
          : (isRunning
              ? `Cadence: ${schedName} (Running${headerRunningElapsedText ? ` · ${headerRunningElapsedText} elapsed` : ""}) · Click to view history, Alt+Click to run now`
              : `Cadence: ${schedName} · Click to view history, Alt+Click to run now`);
        badge.setAttribute("data-running", isRunning ? "true" : "false");
        Object.assign(badge.style, {
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: "15px",
          height: "15px",
          marginRight: "6px",
          flexShrink: "0",
          verticalAlign: "middle",
          cursor: "pointer",
          userSelect: "none",
          transformOrigin: "center",
          color: isRunning
            ? (theme?.statusSuccess ?? ((theme?.colorScheme ?? "light") === "light" ? "#059669" : "#10b981"))
            : (theme?.foregroundMuted ?? "#9ca3af"),
          opacity: isRunning ? "1" : "0.85",
          animation: isRunning
            ? "paseoCadenceBadgeBreathe 2s ease-in-out infinite"
            : "none",
          transition: "opacity 120ms ease, color 120ms ease, transform 120ms ease",
        });
        domWrites += 1;
      }

      if (!badge.hasAttribute("data-finder-cadence-bound")) {
        badge.setAttribute("data-finder-cadence-bound", "1");
        badge.addEventListener("mouseenter", () => {
          badge.style.opacity = "1";
        });
        badge.addEventListener("mouseleave", () => {
          const currentlyRunning = badge.getAttribute("data-running") === "true";
          badge.style.opacity = currentlyRunning ? "1" : "0.85";
        });
        const stopEv = (e: unknown) => {
          const me = e as {
            stopPropagation?: () => void;
            preventDefault?: () => void;
          };
          me.stopPropagation?.();
          me.preventDefault?.();
        };
        badge.addEventListener("pointerdown", stopEv);
        badge.addEventListener("mousedown", stopEv);
        badge.addEventListener("click", (e) => {
          const me = e as {
            stopPropagation?: () => void;
            preventDefault?: () => void;
            altKey?: boolean;
          };
          me.stopPropagation?.();
          me.preventDefault?.();
          if (me.altKey) {
            if (options.onRunNow) {
              void options.onRunNow(sched.id);
            }
          } else {
            options.onOpenDrawer(sched.id);
          }
        });
        badge.addEventListener("keydown", (e) => {
          const ke = e as {
            key?: string;
            stopPropagation?: () => void;
            preventDefault?: () => void;
            altKey?: boolean;
          };
          if (ke.key === "Enter" || ke.key === " ") {
            ke.stopPropagation?.();
            ke.preventDefault?.();
            if (ke.altKey) {
              if (options.onRunNow) {
                void options.onRunNow(sched.id);
              }
            } else {
              options.onOpenDrawer(sched.id);
            }
          }
        });
        domWrites += 1;
      }

      const headerTitleTestId = `workspace-header-cadence-title-${sched.id}`;
      if (
        existingHeaderTitleEl &&
        existingHeaderTitleEl.getAttribute("data-testid") !== headerTitleTestId
      ) {
        existingHeaderTitleEl.remove?.();
        domWrites += 1;
      }
      const cleanHeaderTitle = formatCadenceDisplayTitle(
        rawHeaderTitle,
        schedDisplayName,
        sched.standbySlug,
      );
      const headerTitleSync = syncCadenceCleanDisplayTitle(
        doc,
        headerTitleEl,
        headerTitleEl.parentElement,
        headerTitleTestId,
        cleanHeaderTitle,
        cleanHeaderTitle ? `${cleanHeaderTitle} · ${rawHeaderTitle}` : "",
        themeKey,
        true,
      );
      domWrites += headerTitleSync.domWrites;
      if (headerTitleSync.rewritten) {
        rewrittenStandbyTitleCount += 1;
      }
    }
  }

  // E3 + F6 + E15 (G1): CSS-only hiding of duplicate legacy cadence badges on decorated surfaces;
  // per-node orphan marking ensures only observed pre-Wave-5 header badges stay hidden when
  // local schedules disappear, while remote sessions' legacy header badges remain visible.
  const hasMarkedHeaderOrphan = reconcileLegacyHeaderOrphanMarks(doc, tracker);
  syncScheduleRunsCoexistenceStyle(doc, {
    mountedSidebarWorkspaceIds: [
      ...mountedSidebarWorkspaceIds,
      ...Array.from(tracker.stickyHiddenLegacySidebarWs),
    ],
    hasMountedHeaderBadge,
    hasMarkedHeaderOrphan,
  });

  const rows = doc.querySelectorAll<MinimalScheduleDomElement>(
    '[data-testid^="schedule-row-"]',
  );
  if (!rows || rows.length === 0) {
    lastFilteredVisibleCount = 0;
    lastFilteredTotalCount = 0;
    return { rowCount: 0, domWrites, cadenceBadgeCount, rewrittenStandbyTitleCount };
  }

  const activeQuery = options.filterQuery ?? "";
  const activeFacet: ScheduleFilterFacet = options.filterFacet ?? "all";
  const hasActiveFilter = activeQuery.trim().length > 0 || activeFacet !== "all";

  // Mount `#paseo-finder-all-runs-toolbar` safely inside `[data-testid="schedules-table"]`
  // (never via `tableEl.parentElement.insertBefore`, which collides with host sibling reconciliation
  // when toggling Active <-> Ended filter tabs).
  const tableEl = doc.querySelector<MinimalScheduleDomElement>(
    '[data-testid="schedules-table"]',
  );
  const rowsCardEl = resolveScheduleRowsCardElement(tableEl, rows[0]);

  let runningMatchTotal = 0;
  let failedMatchTotal = 0;
  let visibleRowCount = 0;
  let firstVisibleScheduleId: string | null = null;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const testId = row.getAttribute("data-testid") ?? "";
    const scheduleId = testId.replace(/^schedule-row-/, "").trim();
    if (!scheduleId) continue;

    const summary = options.schedulesById.get(scheduleId) as
      | Partial<ScheduleRunsSummary>
      | undefined;
    const candidate = {
      id: scheduleId,
      name: summary?.name ?? null,
      status: summary?.status ?? null,
      standbySlug: summary?.standbySlug ?? null,
      cronExpression: summary?.cronExpression ?? null,
      timezone: summary?.timezone ?? null,
      provider: summary?.provider ?? null,
      model: summary?.model ?? null,
      cwd: summary?.cwd ?? null,
      promptPreview: summary?.promptPreview ?? null,
      totalRuns: summary?.totalRuns ?? 0,
      failedRuns: summary?.failedRuns ?? 0,
      runningRuns: summary?.runningRuns ?? 0,
      lastRunStatus: summary?.lastRunStatus ?? null,
      latestRunPreview: summary?.runs?.[0]?.outputPreview ?? null,
      domText: row.textContent ?? "",
    };
    if (isScheduleCandidateRunning(candidate)) runningMatchTotal += 1;
    if (isScheduleCandidateFailed(candidate)) failedMatchTotal += 1;

    const matched = hasActiveFilter
      ? matchesScheduleFilter(candidate, { query: activeQuery, facet: activeFacet })
      : true;
    const hideTarget = resolveScheduleRowHideTarget(row, rowsCardEl);
    if (setFilteredOutAttr(hideTarget, !matched)) {
      domWrites += 1;
    }
    if (matched) {
      visibleRowCount += 1;
      if (!firstVisibleScheduleId) firstVisibleScheduleId = scheduleId;
    }
  }

  lastFilteredVisibleCount = visibleRowCount;
  lastFilteredTotalCount = rows.length;

  let toolbar = doc.getElementById("paseo-finder-all-runs-toolbar");
  if (tableEl && !toolbar) {
    toolbar = doc.createElement("div");
    toolbar.id = "paseo-finder-all-runs-toolbar";
    toolbar.setAttribute("data-testid", "schedules-filter-toolbar");
    toolbar.setAttribute("data-finder-runs-injected", "true");
    markPluginInjected(toolbar as unknown as HTMLElement);
    Object.assign(toolbar.style, {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "8px 10px",
      padding: "8px 12px",
      marginBottom: "8px",
      backgroundColor: theme ? theme.surface1 : "rgba(16, 185, 129, 0.07)",
      border: theme
        ? `1px solid ${theme.border}`
        : "1px solid rgba(16, 185, 129, 0.24)",
      borderRadius: "8px",
    });

    const leftGroup = doc.createElement("div");
    leftGroup.setAttribute("data-finder-runs-injected", "true");
    Object.assign(leftGroup.style, {
      display: "flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "8px",
      flex: "1 1 320px",
      minWidth: "0",
    });

    const searchField = doc.createElement("label");
    searchField.className = "pfsf-field";
    searchField.setAttribute("data-testid", "schedules-filter-field");
    searchField.setAttribute("data-finder-runs-injected", "true");

    const searchIcon = doc.createElement("span");
    searchIcon.setAttribute("data-finder-runs-injected", "true");
    searchIcon.innerHTML = FILTER_SEARCH_ICON_SVG;
    Object.assign(searchIcon.style, {
      display: "inline-flex",
      alignItems: "center",
      flexShrink: "0",
    });
    searchField.appendChild(searchIcon);

    const filterInput = doc.createElement("input");
    filterInput.id = "paseo-finder-schedules-filter-input";
    filterInput.type = "text";
    filterInput.className = "pfsf-input";
    filterInput.placeholder = copy.tableFilterPlaceholder;
    filterInput.value = activeQuery;
    filterInput.setAttribute("data-testid", "schedules-filter-input");
    filterInput.setAttribute("data-finder-runs-injected", "true");
    filterInput.setAttribute("aria-label", copy.tableFilterPlaceholder);
    filterInput.setAttribute("autocomplete", "off");
    filterInput.setAttribute("spellcheck", "false");
    searchField.appendChild(filterInput);

    const kbdHint = doc.createElement("span");
    kbdHint.className = "pfsf-kbd";
    kbdHint.setAttribute("data-testid", "schedules-filter-kbd");
    kbdHint.setAttribute("data-finder-runs-injected", "true");
    kbdHint.setAttribute("aria-hidden", "true");
    kbdHint.textContent = isMacHostPlatform() ? "⌘F" : "Ctrl F";
    searchField.appendChild(kbdHint);

    const clearBtn = doc.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "pfsf-clear";
    clearBtn.setAttribute("data-testid", "schedules-filter-clear");
    clearBtn.setAttribute("data-finder-runs-injected", "true");
    clearBtn.setAttribute("aria-label", copy.tableFilterClear);
    clearBtn.innerHTML = FILTER_CLEAR_ICON_SVG;
    clearBtn.style.display = "none";
    searchField.appendChild(clearBtn);

    leftGroup.appendChild(searchField);

    const facetsWrap = doc.createElement("div");
    facetsWrap.className = "pfsf-facets";
    facetsWrap.setAttribute("data-testid", "schedules-filter-facets");
    facetsWrap.setAttribute("data-finder-runs-injected", "true");

    const facetIds: ScheduleFilterFacet[] = ["all", "running", "failed", "with-runs"];
    for (const facetId of facetIds) {
      const fBtn = doc.createElement("button");
      fBtn.type = "button";
      fBtn.className = "pfsf-facet";
      fBtn.setAttribute("data-testid", `schedules-filter-facet-${facetId}`);
      fBtn.setAttribute("data-finder-facet", facetId);
      fBtn.setAttribute("data-finder-runs-injected", "true");
      fBtn.setAttribute("aria-pressed", facetId === activeFacet ? "true" : "false");
      fBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const holder = toolbar as unknown as {
          __onFilterChange?: (q: string, f: ScheduleFilterFacet) => void;
        };
        const curInput = doc.getElementById("paseo-finder-schedules-filter-input");
        const curQ = (curInput?.value ?? activeSchedulesFilterQuery).toString();
        holder.__onFilterChange?.(curQ, facetId);
      });
      facetsWrap.appendChild(fBtn);
    }
    leftGroup.appendChild(facetsWrap);
    toolbar.appendChild(leftGroup);

    const rightGroup = doc.createElement("div");
    rightGroup.setAttribute("data-finder-runs-injected", "true");
    Object.assign(rightGroup.style, {
      display: "flex",
      alignItems: "center",
      gap: "10px",
      flexShrink: "0",
    });

    const summaryText = doc.createElement("span");
    summaryText.id = "paseo-finder-all-runs-summary";
    summaryText.setAttribute("data-testid", "schedules-filter-count");
    summaryText.setAttribute("data-finder-runs-injected", "true");
    Object.assign(summaryText.style, {
      fontSize: "12px",
      whiteSpace: "nowrap",
      color: theme ? theme.foregroundMuted : "#d1d5db",
    });
    rightGroup.appendChild(summaryText);

    const allBtn = doc.createElement("button");
    allBtn.type = "button";
    allBtn.setAttribute("data-testid", "schedules-all-runs-btn");
    allBtn.setAttribute("data-finder-runs-injected", "true");
    allBtn.textContent = `${copy.allRunsBtn} (${options.totals.totalRuns}) ⌘⇧H`;
    Object.assign(allBtn.style, {
      background: theme ? theme.primary : "rgba(16, 185, 129, 0.18)",
      border: theme
        ? `1px solid ${theme.primary}`
        : "1px solid rgba(16, 185, 129, 0.45)",
      color: theme ? theme.primaryForeground : "#6ee7b7",
      borderRadius: "6px",
      padding: "5px 10px",
      fontSize: "12px",
      fontWeight: "600",
      cursor: "pointer",
      whiteSpace: "nowrap",
    });
    allBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const holder = toolbar as unknown as {
        __onOpenDrawer?: (sid: string | null) => void;
      };
      (holder.__onOpenDrawer ?? options.onOpenDrawer)(null);
    });
    rightGroup.appendChild(allBtn);
    toolbar.appendChild(rightGroup);

    filterInput.addEventListener("input", () => {
      const holder = toolbar as unknown as {
        __onFilterChange?: (q: string, f: ScheduleFilterFacet) => void;
        __activeFacet?: ScheduleFilterFacet;
      };
      const nextVal = (filterInput.value ?? "").toString();
      holder.__onFilterChange?.(nextVal, holder.__activeFacet ?? activeSchedulesFilterFacet);
    });
    filterInput.addEventListener("keydown", (e) => {
      const holder = toolbar as unknown as {
        __onFilterChange?: (q: string, f: ScheduleFilterFacet) => void;
        __onOpenDrawer?: (sid: string | null) => void;
        __firstVisibleId?: string | null;
        __visibleCount?: number;
      };
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const curVal = (filterInput.value ?? "").toString();
        if (curVal || activeSchedulesFilterFacet !== "all") {
          filterInput.value = "";
          holder.__onFilterChange?.("", "all");
        } else {
          filterInput.blur?.();
        }
      } else if (e.key === "Enter" && !e.isComposing) {
        const curVal = (filterInput.value ?? "").toString().trim();
        const openFirst =
          Boolean(holder.__firstVisibleId) &&
          (Boolean(e.metaKey || e.ctrlKey) ||
            (curVal.length > 0 && holder.__visibleCount === 1));
        if (openFirst && holder.__firstVisibleId) {
          e.preventDefault();
          e.stopPropagation();
          (holder.__onOpenDrawer ?? options.onOpenDrawer)(holder.__firstVisibleId);
        }
      }
    });
    clearBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const holder = toolbar as unknown as {
        __onFilterChange?: (q: string, f: ScheduleFilterFacet) => void;
      };
      filterInput.value = "";
      holder.__onFilterChange?.("", activeSchedulesFilterFacet);
      filterInput.focus?.();
    });

    tableEl.insertBefore(toolbar, tableEl.firstChild ?? null);
    domWrites += 1;
  }

  if (toolbar) {
    const holder = toolbar as unknown as {
      __onFilterChange?: (q: string, f: ScheduleFilterFacet) => void;
      __onOpenDrawer?: (sid: string | null) => void;
      __activeFacet?: ScheduleFilterFacet;
      __firstVisibleId?: string | null;
      __visibleCount?: number;
    };
    holder.__onFilterChange = options.onFilterChange;
    holder.__onOpenDrawer = options.onOpenDrawer;
    holder.__activeFacet = activeFacet;
    holder.__firstVisibleId = firstVisibleScheduleId;
    holder.__visibleCount = visibleRowCount;

    const toolbarSig = [
      options.isZh ? "zh" : "en",
      themeKey,
      options.totals.totalSchedules,
      options.totals.schedulesWithRuns,
      options.totals.totalRuns,
      activeQuery,
      activeFacet,
      visibleRowCount,
      rows.length,
      runningMatchTotal,
      failedMatchTotal,
    ].join(":");

    if (toolbar.getAttribute("data-finder-toolbar-sig") !== toolbarSig) {
      toolbar.setAttribute("data-finder-toolbar-sig", toolbarSig);
      if (theme) {
        toolbar.style.backgroundColor = theme.surface1;
        toolbar.style.border = `1px solid ${theme.border}`;
      }

      const filterInputEl = doc.getElementById("paseo-finder-schedules-filter-input");
      if (filterInputEl) {
        if (filterInputEl.placeholder !== copy.tableFilterPlaceholder) {
          filterInputEl.placeholder = copy.tableFilterPlaceholder;
          filterInputEl.setAttribute("aria-label", copy.tableFilterPlaceholder);
        }
        if (
          doc.activeElement !== filterInputEl &&
          (filterInputEl.value ?? "") !== activeQuery
        ) {
          filterInputEl.value = activeQuery;
        }
      }

      const clearBtnEl = toolbar.querySelector<MinimalScheduleDomElement>(
        '[data-testid="schedules-filter-clear"]',
      );
      if (clearBtnEl) {
        clearBtnEl.style.display = activeQuery.length > 0 ? "inline-flex" : "none";
      }
      const kbdEl = toolbar.querySelector<MinimalScheduleDomElement>(
        '[data-testid="schedules-filter-kbd"]',
      );
      if (kbdEl) {
        kbdEl.style.display = activeQuery.length > 0 ? "none" : "inline-block";
      }

      const facetDefs: Array<{
        id: ScheduleFilterFacet;
        label: string;
        visible: boolean;
      }> = [
        { id: "all", label: copy.facetAll, visible: true },
        {
          id: "running",
          label: runningMatchTotal > 0 ? `${copy.facetRunning} (${runningMatchTotal})` : copy.facetRunning,
          visible: runningMatchTotal > 0 || activeFacet === "running",
        },
        {
          id: "failed",
          label: failedMatchTotal > 0 ? `${copy.facetFailed} (${failedMatchTotal})` : copy.facetFailed,
          visible: failedMatchTotal > 0 || activeFacet === "failed",
        },
        { id: "with-runs", label: copy.facetWithRuns, visible: true },
      ];
      for (const fd of facetDefs) {
        const fBtn = toolbar.querySelector<MinimalScheduleDomElement>(
          `[data-testid="schedules-filter-facet-${fd.id}"]`,
        );
        if (!fBtn) continue;
        fBtn.setAttribute("aria-pressed", activeFacet === fd.id ? "true" : "false");
        fBtn.style.display = fd.visible ? "inline-flex" : "none";
        if (setTextContentIfChanged(fBtn, fd.label)) {
          domWrites += 1;
        }
      }

      const summaryEl = doc.getElementById("paseo-finder-all-runs-summary");
      if (summaryEl) {
        if (theme) {
          summaryEl.style.color = theme.foregroundMuted;
        }
        const totalDisplay = Math.max(rows.length, options.totals.totalSchedules);
        const nextSummary = hasActiveFilter
          ? options.isZh
            ? `显示 ${visibleRowCount} / ${rows.length} 个任务`
            : `${visibleRowCount} of ${rows.length} schedules`
          : options.isZh
            ? `${totalDisplay} 个任务 · ${options.totals.totalRuns} 次运行`
            : `${totalDisplay} schedules · ${options.totals.totalRuns} runs`;
        if (setTextContentIfChanged(summaryEl, nextSummary)) {
          domWrites += 1;
        }
      }

      const allBtnEl = doc.querySelector<MinimalScheduleDomElement>(
        '[data-testid="schedules-all-runs-btn"]',
      );
      if (allBtnEl) {
        if (theme) {
          allBtnEl.style.background = theme.primary;
          allBtnEl.style.border = `1px solid ${theme.primary}`;
          allBtnEl.style.color = theme.primaryForeground;
        }
        const nextBtnText = `${copy.allRunsBtn} (${options.totals.totalRuns}) ⌘⇧H`;
        if (setTextContentIfChanged(allBtnEl, nextBtnText)) {
          domWrites += 1;
        }
      }
    }
  }

  // Mount Antigravity-style column header (`Scheduled` | `Next run` | `Last run` | `Status & Runs`)
  let colHeader = doc.getElementById("paseo-finder-schedules-col-header");
  if (tableEl && !colHeader) {
    colHeader = doc.createElement("div");
    colHeader.id = "paseo-finder-schedules-col-header";
    colHeader.setAttribute("data-testid", "schedules-col-header");
    colHeader.setAttribute("data-finder-runs-injected", "true");
    markPluginInjected(colHeader as unknown as HTMLElement);
    Object.assign(colHeader.style, {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      padding: "6px 14px",
      marginBottom: "4px",
      fontSize: "11px",
      fontWeight: "600",
      letterSpacing: "0.02em",
      color: theme ? theme.foregroundMuted : "#9ca3af",
      borderBottom: theme
        ? `1px solid ${theme.border}`
        : "1px solid rgba(156, 163, 175, 0.16)",
      userSelect: "none",
    });

    const leftColLabel = doc.createElement("span");
    leftColLabel.id = "paseo-finder-col-header-scheduled";
    leftColLabel.setAttribute("data-finder-runs-injected", "true");
    Object.assign(leftColLabel.style, {
      flex: "1",
      minWidth: "0",
    });
    colHeader.appendChild(leftColLabel);

    const rightColsGroup = doc.createElement("div");
    rightColsGroup.setAttribute("data-finder-runs-injected", "true");
    Object.assign(rightColsGroup.style, {
      display: "flex",
      alignItems: "center",
      gap: "12px",
      flexShrink: "0",
    });

    const nextColLabel = doc.createElement("span");
    nextColLabel.id = "paseo-finder-col-header-next";
    nextColLabel.setAttribute("data-finder-runs-injected", "true");
    Object.assign(nextColLabel.style, {
      width: "140px",
      textAlign: "left",
    });
    rightColsGroup.appendChild(nextColLabel);

    const lastColLabel = doc.createElement("span");
    lastColLabel.id = "paseo-finder-col-header-last";
    lastColLabel.setAttribute("data-finder-runs-injected", "true");
    Object.assign(lastColLabel.style, {
      width: "140px",
      textAlign: "left",
    });
    rightColsGroup.appendChild(lastColLabel);

    const statusColLabel = doc.createElement("span");
    statusColLabel.id = "paseo-finder-col-header-status";
    statusColLabel.setAttribute("data-finder-runs-injected", "true");
    Object.assign(statusColLabel.style, {
      width: "184px",
      textAlign: "right",
      paddingRight: "4px",
    });
    rightColsGroup.appendChild(statusColLabel);

    colHeader.appendChild(rightColsGroup);
    // Insert right before the rows card element inside `schedules-table`
    if (rowsCardEl && rowsCardEl.parentElement === tableEl) {
      tableEl.insertBefore(colHeader, rowsCardEl);
    } else {
      tableEl.appendChild(colHeader);
    }
    domWrites += 1;
  } else if (
    tableEl &&
    colHeader &&
    rowsCardEl &&
    rowsCardEl.parentElement === tableEl &&
    "nextElementSibling" in colHeader &&
    colHeader.nextElementSibling !== undefined &&
    colHeader.nextElementSibling !== rowsCardEl
  ) {
    tableEl.insertBefore(colHeader, rowsCardEl);
    domWrites += 1;
  }

  const isEmptyFiltered = hasActiveFilter && visibleRowCount === 0;
  if (colHeader) {
    if (setFilteredOutAttr(colHeader, isEmptyFiltered)) {
      domWrites += 1;
    }
    const colHeaderSig = `${options.isZh ? "zh" : "en"}:${themeKey}`;
    if (colHeader.getAttribute("data-finder-col-header-sig") !== colHeaderSig) {
      colHeader.setAttribute("data-finder-col-header-sig", colHeaderSig);
      if (theme) {
        colHeader.style.color = theme.foregroundMuted;
        colHeader.style.borderBottom = `1px solid ${theme.border}`;
      }
      const schedLbl = doc.getElementById("paseo-finder-col-header-scheduled");
      const nextLbl = doc.getElementById("paseo-finder-col-header-next");
      const lastLbl = doc.getElementById("paseo-finder-col-header-last");
      const statusLbl = doc.getElementById("paseo-finder-col-header-status");
      if (
        schedLbl &&
        setTextContentIfChanged(
          schedLbl,
          options.isZh ? "定时任务" : "Scheduled",
        )
      ) {
        domWrites += 1;
      }
      if (
        nextLbl &&
        setTextContentIfChanged(nextLbl, options.isZh ? "下次运行" : "Next run")
      ) {
        domWrites += 1;
      }
      if (
        lastLbl &&
        setTextContentIfChanged(lastLbl, options.isZh ? "上次运行" : "Last run")
      ) {
        domWrites += 1;
      }
      if (
        statusLbl &&
        setTextContentIfChanged(
          statusLbl,
          options.isZh ? "状态与历史" : "Status & Runs",
        )
      ) {
        domWrites += 1;
      }
    }
  }

  if (rowsCardEl) {
    if (setFilteredOutAttr(rowsCardEl, isEmptyFiltered)) {
      domWrites += 1;
    }
  }

  // Zero-match empty state banner inside schedules-table
  let emptyEl = doc.getElementById("paseo-finder-schedules-filter-empty");
  if (tableEl && isEmptyFiltered) {
    if (!emptyEl) {
      emptyEl = doc.createElement("div");
      emptyEl.id = "paseo-finder-schedules-filter-empty";
      emptyEl.setAttribute("data-testid", "schedules-filter-empty");
      emptyEl.setAttribute("data-finder-runs-injected", "true");
      markPluginInjected(emptyEl as unknown as HTMLElement);
      Object.assign(emptyEl.style, {
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "10px",
        padding: "32px 16px",
        marginTop: "4px",
        borderRadius: "8px",
        border: theme ? `1px solid ${theme.border}` : "1px solid rgba(156, 163, 175, 0.25)",
        backgroundColor: theme ? theme.surface1 : "transparent",
        color: theme ? theme.foregroundMuted : "#9ca3af",
        fontSize: "13px",
      });
      const msgSpan = doc.createElement("span");
      msgSpan.id = "paseo-finder-schedules-filter-empty-msg";
      msgSpan.setAttribute("data-finder-runs-injected", "true");
      emptyEl.appendChild(msgSpan);

      const resetBtn = doc.createElement("button");
      resetBtn.type = "button";
      resetBtn.id = "paseo-finder-schedules-filter-empty-clear";
      resetBtn.setAttribute("data-testid", "schedules-filter-empty-clear");
      resetBtn.setAttribute("data-finder-runs-injected", "true");
      Object.assign(resetBtn.style, {
        padding: "5px 12px",
        borderRadius: "6px",
        fontSize: "12px",
        fontWeight: "500",
        cursor: "pointer",
        backgroundColor: theme ? theme.surface2 : "transparent",
        border: theme ? `1px solid ${theme.border}` : "1px solid currentColor",
        color: theme ? theme.foreground : "inherit",
      });
      resetBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const holder = emptyEl as unknown as {
          __onFilterChange?: (q: string, f: ScheduleFilterFacet) => void;
        };
        const inp = doc.getElementById("paseo-finder-schedules-filter-input");
        if (inp) inp.value = "";
        holder.__onFilterChange?.("", "all");
        inp?.focus?.();
      });
      emptyEl.appendChild(resetBtn);
      tableEl.appendChild(emptyEl);
      domWrites += 1;
    }
    const emptyHolder = emptyEl as unknown as {
      __onFilterChange?: (q: string, f: ScheduleFilterFacet) => void;
    };
    emptyHolder.__onFilterChange = options.onFilterChange;
    if (setFilteredOutAttr(emptyEl, false)) {
      domWrites += 1;
    }
    const emptySig = `${options.isZh ? "zh" : "en"}:${themeKey}:${activeQuery}:${activeFacet}`;
    if (emptyEl.getAttribute("data-finder-empty-sig") !== emptySig) {
      emptyEl.setAttribute("data-finder-empty-sig", emptySig);
      const msgEl = doc.getElementById("paseo-finder-schedules-filter-empty-msg");
      const resetEl = doc.getElementById("paseo-finder-schedules-filter-empty-clear");
      const qDisplay = activeQuery.trim();
      const emptyMsg = qDisplay
        ? options.isZh
          ? `没有匹配「${qDisplay}」的定时任务`
          : `No schedules match "${qDisplay}"`
        : copy.noMatchingSchedules;
      if (msgEl && setTextContentIfChanged(msgEl, emptyMsg)) {
        domWrites += 1;
      }
      if (resetEl && setTextContentIfChanged(resetEl, copy.clearFilterBtn)) {
        domWrites += 1;
      }
    }
  } else if (emptyEl) {
    if (setFilteredOutAttr(emptyEl, true)) {
      domWrites += 1;
    }
  }

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const testId = row.getAttribute("data-testid") ?? "";
    const scheduleId = testId.replace(/^schedule-row-/, "").trim();
    if (!scheduleId) continue;

    if (!row.hasAttribute("data-finder-runs-bound")) {
      row.setAttribute("data-finder-runs-bound", "1");
      row.addEventListener(
        "click",
        (e) => {
          if (e.altKey) {
            e.preventDefault();
            e.stopPropagation();
            options.onOpenDrawer(scheduleId);
          }
        },
        true,
      );
      domWrites += 1;
    }

    const summary = options.schedulesById.get(scheduleId);
    const runCount = summary?.totalRuns ?? 0;
    const lastStatus = summary?.lastRunStatus ?? "none";
    const nextRunIso = summary?.nextRunAt ?? null;
    const lastRunIso = summary?.lastRunAt ?? null;
    const schedStatus = summary?.status ?? "active";

    const kebab = row.querySelector<MinimalScheduleDomElement>(
      `[data-testid="schedule-kebab-${scheduleId}"]`,
    );
    const trailingGroup =
      kebab && kebab.parentElement && kebab.parentElement !== row
        ? kebab.parentElement
        : null;

    let timeCols = row.querySelector<MinimalScheduleDomElement>(
      `[data-testid="schedule-time-cols-${scheduleId}"]`,
    );
    if (!timeCols) {
      timeCols = doc.createElement("div");
      timeCols.setAttribute("data-testid", `schedule-time-cols-${scheduleId}`);
      timeCols.setAttribute("data-finder-runs-injected", "true");
      Object.assign(timeCols.style, {
        display: "flex",
        alignItems: "center",
        gap: "12px",
        flexShrink: "0",
        marginRight: "4px",
      });

      const nextCol = doc.createElement("span");
      nextCol.setAttribute(
        "data-testid",
        `schedule-next-run-col-${scheduleId}`,
      );
      nextCol.setAttribute("data-finder-runs-injected", "true");
      Object.assign(nextCol.style, {
        width: "140px",
        fontSize: "13px",
        lineHeight: "18px",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        textAlign: "left",
      });
      timeCols.appendChild(nextCol);

      const lastCol = doc.createElement("span");
      lastCol.setAttribute(
        "data-testid",
        `schedule-last-run-col-${scheduleId}`,
      );
      lastCol.setAttribute("data-finder-runs-injected", "true");
      Object.assign(lastCol.style, {
        width: "140px",
        fontSize: "13px",
        lineHeight: "18px",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        textAlign: "left",
        cursor: "pointer",
      });
      lastCol.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        options.onOpenDrawer(scheduleId);
      });
      timeCols.appendChild(lastCol);

      if (trailingGroup) {
        trailingGroup.style.minWidth = "184px";
        trailingGroup.style.justifyContent = "flex-end";
        row.insertBefore(timeCols, trailingGroup);
      } else if (kebab && kebab.parentElement === row) {
        row.insertBefore(timeCols, kebab);
      } else {
        row.appendChild(timeCols);
      }
      domWrites += 1;
    }

    const timeColsSig = `${options.isZh ? "zh" : "en"}:${themeKey}:${minuteBucket}:${schedStatus}:${nextRunIso ?? ""}:${lastRunIso ?? ""}`;
    if (timeCols.getAttribute("data-finder-time-cols-sig") !== timeColsSig) {
      timeCols.setAttribute("data-finder-time-cols-sig", timeColsSig);
      const nextColEl = timeCols.querySelector<MinimalScheduleDomElement>(
        `[data-testid="schedule-next-run-col-${scheduleId}"]`,
      );
      const lastColEl = timeCols.querySelector<MinimalScheduleDomElement>(
        `[data-testid="schedule-last-run-col-${scheduleId}"]`,
      );
      if (nextColEl) {
        const nextText =
          schedStatus === "paused" && !nextRunIso
            ? options.isZh
              ? "已暂停"
              : "Paused"
            : formatAntigravityRunTimestamp(nextRunIso, {
                nowMs,
                isZh: options.isZh,
                emptyLabel: "—",
              });
        if (setTextContentIfChanged(nextColEl, nextText)) {
          domWrites += 1;
        }
        nextColEl.title = nextRunIso
          ? `Next run: ${nextText} (${nextRunIso})`
          : nextText;
        nextColEl.style.color = theme ? theme.foregroundMuted : "#9ca3af";
      }
      if (lastColEl) {
        const lastText = formatAntigravityRunTimestamp(lastRunIso, {
          nowMs,
          isZh: options.isZh,
          emptyLabel: options.isZh ? "从未运行" : "Never run",
        });
        if (setTextContentIfChanged(lastColEl, lastText)) {
          domWrites += 1;
        }
        lastColEl.title = lastRunIso
          ? `Last run: ${lastText} (${formatRelativeIso(lastRunIso)} · ${lastRunIso})`
          : lastText;
        lastColEl.style.color = theme
          ? lastRunIso
            ? theme.foreground
            : theme.foregroundMuted
          : lastRunIso
            ? "#e5e7eb"
            : "#9ca3af";
      }
    }

    let pill = row.querySelector<MinimalScheduleDomElement>(
      `[data-testid="schedule-runs-pill-${scheduleId}"]`,
    );
    if (!pill) {
      pill = doc.createElement("button");
      pill.type = "button";
      pill.setAttribute("data-testid", `schedule-runs-pill-${scheduleId}`);
      pill.setAttribute("data-finder-runs-injected", "true");
      pill.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        options.onOpenDrawer(scheduleId);
      });

      if (kebab && kebab.parentElement) {
        kebab.parentElement.insertBefore(pill, kebab);
      } else {
        row.appendChild(pill);
      }
      domWrites += 1;
    }

    const pillSig = `${options.isZh ? "zh" : "en"}:${themeKey}:${runCount}:${lastStatus}`;
    if (pill.getAttribute("data-finder-pill-sig") !== pillSig) {
      pill.setAttribute("data-finder-pill-sig", pillSig);
      const hasRuns = runCount > 0;
      const isFailed = lastStatus === "failed";
      const nextPillText = `${copy.runsPillPrefix} (${runCount})`;
      if (setTextContentIfChanged(pill, nextPillText)) {
        domWrites += 1;
      }
      pill.title = hasRuns
        ? `Click to inspect ${runCount} run(s) and open conversation`
        : "Click to inspect schedule & run history";
      Object.assign(pill.style, {
        marginRight: "8px",
        padding: "3px 9px",
        borderRadius: "999px",
        fontSize: "11px",
        fontWeight: hasRuns ? "600" : "500",
        cursor: "pointer",
        flexShrink: "0",
        border: theme
          ? `1px solid ${isFailed ? theme.statusDanger : theme.border}`
          : isFailed
            ? "1px solid rgba(239, 68, 68, 0.5)"
            : hasRuns
              ? "1px solid rgba(16, 185, 129, 0.45)"
              : "1px solid rgba(156, 163, 175, 0.22)",
        backgroundColor: theme
          ? theme.surface2
          : isFailed
            ? "rgba(239, 68, 68, 0.14)"
            : hasRuns
              ? "rgba(16, 185, 129, 0.14)"
              : "rgba(31, 36, 34, 0.7)",
        color: theme
          ? isFailed
            ? theme.statusDanger
            : hasRuns
              ? theme.foreground
              : theme.foregroundMuted
          : isFailed
            ? "#fca5a5"
            : hasRuns
              ? "#6ee7b7"
              : "#9ca3af",
      });
    }
  }

  // Inject "View runs (N)" into any open schedule kebab menu (`schedule-menu-edit-<id>`)
  const editMenuItem = doc.querySelector<MinimalScheduleDomElement>(
    '[data-testid^="schedule-menu-edit-"]',
  );
  if (editMenuItem && editMenuItem.parentElement) {
    const editTestId = editMenuItem.getAttribute("data-testid") ?? "";
    const scheduleId = editTestId.replace(/^schedule-menu-edit-/, "").trim();
    const menuContainer = editMenuItem.parentElement;
    if (scheduleId) {
      let runsItem = menuContainer.querySelector<MinimalScheduleDomElement>(
        `[data-testid="schedule-menu-runs-${scheduleId}"]`,
      );
      const summary = options.schedulesById.get(scheduleId);
      const count = summary?.totalRuns ?? 0;
      const expectedText = `${copy.viewRunsMenu} (${count})`;
      if (!runsItem) {
        runsItem = doc.createElement("div");
        runsItem.setAttribute("data-testid", `schedule-menu-runs-${scheduleId}`);
        runsItem.setAttribute("data-finder-runs-injected", "true");
        runsItem.textContent = expectedText;
        Object.assign(runsItem.style, {
          padding: "8px 12px",
          fontSize: "13px",
          color: theme ? theme.foreground : "#6ee7b7",
          fontWeight: "500",
          cursor: "pointer",
          borderBottom: `1px solid ${theme ? theme.borderAccent : "rgba(255,255,255,0.06)"}`,
        });
        runsItem.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          options.onOpenDrawer(scheduleId);
        });
        menuContainer.insertBefore(runsItem, editMenuItem);
        domWrites += 1;
      } else if (setTextContentIfChanged(runsItem, expectedText)) {
        domWrites += 1;
      }
    }
  }

  return {
    rowCount: rows.length,
    domWrites,
    cadenceBadgeCount,
    rewrittenStandbyTitleCount,
  };
}

export function runScheduleRunsDomIdempotencySelfTest(): ScheduleRunsDomSelfTestResult {
  const started = Date.now();
  let observerTriggerCount = 0;

  // Build a W3C-accurate synthetic DOM where setting `.textContent = x` ALWAYS triggers a
  // `childList` mutation (the exact browser behavior that previously caused an infinite loop).
  interface SimNode extends MinimalScheduleDomElement {
    childrenList: SimNode[];
  }
  const pendingMutations: Array<{
    target: SimNode;
    addedNodes: SimNode[];
    removedNodes: SimNode[];
  }> = [];

  const makeNode = (
    tag: string,
    attrs: Record<string, string> = {},
  ): SimNode => {
    const attrMap = new Map<string, string>(Object.entries(attrs));
    let rawText: string | null = "";
    const node: SimNode = {
      id: attrs.id,
      style: {},
      childrenList: [],
      parentElement: null,
      get firstChild() {
        return node.childrenList[0] ?? null;
      },
      get textContent() {
        return rawText;
      },
      set textContent(val: string | null) {
        rawText = val;
        // W3C spec: assigning textContent replaces child Text nodes -> emits childList mutation!
        const syntheticTextChild = {
          getAttribute: () => null,
          parentElement: node,
        } as unknown as SimNode;
        pendingMutations.push({
          target: node,
          addedNodes: [syntheticTextChild],
          removedNodes: [],
        });
      },
      getAttribute: (n) => (n === "id" ? node.id ?? null : attrMap.get(n) ?? null),
      setAttribute: (n, v) => {
        if (n === "id") node.id = v;
        attrMap.set(n, v);
      },
      hasAttribute: (n) => (n === "id" ? Boolean(node.id) : attrMap.has(n)),
      appendChild: (c) => {
        const simChild = c as SimNode;
        simChild.parentElement = node;
        node.childrenList.push(simChild);
        pendingMutations.push({
          target: node,
          addedNodes: [simChild],
          removedNodes: [],
        });
      },
      insertBefore: (newNode, refNode) => {
        const simNew = newNode as SimNode;
        simNew.parentElement = node;
        const idx = refNode ? node.childrenList.indexOf(refNode as SimNode) : -1;
        if (idx >= 0) {
          node.childrenList.splice(idx, 0, simNew);
        } else {
          node.childrenList.push(simNew);
        }
        pendingMutations.push({
          target: node,
          addedNodes: [simNew],
          removedNodes: [],
        });
      },
      addEventListener: () => {},
      querySelector: <T = MinimalScheduleDomElement>(sel: string): T | null => {
        const all = queryAll(node, sel);
        return (all[0] as unknown as T) ?? null;
      },
    };
    return node;
  };

  const matchesSelector = (el: SimNode, selector: string): boolean => {
    const s = selector.trim();
    const exact = s.match(/^\[data-testid="([^"]+)"\]$/);
    if (exact) return el.getAttribute("data-testid") === exact[1];
    const prefix = s.match(/^\[data-testid\^="([^"]+)"\]$/);
    if (prefix) return (el.getAttribute("data-testid") ?? "").startsWith(prefix[1]);
    return false;
  };

  const queryAll = (root: SimNode, selector: string): SimNode[] => {
    const parts = selector.split(",");
    const out: SimNode[] = [];
    const visit = (cur: SimNode) => {
      for (const p of parts) {
        if (matchesSelector(cur, p)) {
          out.push(cur);
          break;
        }
      }
      for (const ch of cur.childrenList) visit(ch);
    };
    visit(root);
    return out;
  };

  const findById = (root: SimNode, id: string): SimNode | null => {
    if (root.id === id) return root;
    for (const ch of root.childrenList) {
      const hit = findById(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  const body = makeNode("body");
  const sidebarProj = makeNode("div", {
    "data-testid": "sidebar-project-row-proj_alpha",
  });
  body.appendChild(sidebarProj);
  const table = makeNode("div", { "data-testid": "schedules-table" });
  const card = makeNode("div");
  for (const id of ["sched_alpha", "sched_beta", "sched_gamma"]) {
    const row = makeNode("div", { "data-testid": `schedule-row-${id}` });
    const actions = makeNode("div");
    const kebab = makeNode("button", { "data-testid": `schedule-kebab-${id}` });
    actions.appendChild(kebab);
    row.appendChild(actions);
    card.appendChild(row);
  }
  table.appendChild(card);
  body.appendChild(table);
  pendingMutations.length = 0;

  const simDoc: MinimalScheduleDomDocument = {
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => findById(body, id),
    querySelector: (sel) => (queryAll(body, sel)[0] as never) ?? null,
    querySelectorAll: (sel) => queryAll(body, sel) as never,
  };

  const schedulesMap = new Map<string, ScheduleRunsSummary>([
    [
      "sched_alpha",
      {
        id: "sched_alpha",
        name: "Alpha Cadence",
        status: "active",
        isStandbyTwin: false,
        standbySlug: null,
        cronExpression: "0 9 * * *",
        timezone: "Asia/Shanghai",
        cwd: "/tmp",
        provider: "claude",
        model: "sonnet",
        modeId: "full-access",
        archiveOnFinish: true,
        prompt: "run alpha",
        promptPreview: "run alpha",
        totalRuns: 5,
        succeededRuns: 5,
        failedRuns: 0,
        runningRuns: 0,
        lastRunAt: new Date(started - 3600_000).toISOString(),
        lastRunStatus: "succeeded",
        nextRunAt: new Date(started + 3600_000).toISOString(),
        runs: [],
      },
    ],
  ]);

  const opts: DecorateSchedulesDomOptions = {
    schedulesById: schedulesMap,
    projectLastActiveByKey: {
      proj_alpha: new Date(started - 7200_000).toISOString(),
    },
    totals: { totalSchedules: 3, schedulesWithRuns: 1, totalRuns: 5 },
    isZh: false,
    nowMs: started,
    onOpenDrawer: () => {},
  };

  const pass1 = decorateSchedulesDomOnDocument(simDoc, opts);
  const firstBatchSelfOnly = isSelfInjectedMutationBatch(pendingMutations);
  // Drain via simulated takeRecords()
  pendingMutations.length = 0;

  // Simulate observer loop up to 20 iterations if non-self mutations keep appearing
  let pass2Writes = -1;
  let pass3Writes = -1;
  for (let step = 0; step < 20; step += 1) {
    const res = decorateSchedulesDomOnDocument(simDoc, opts);
    if (step === 0) pass2Writes = res.domWrites;
    if (step === 1) pass3Writes = res.domWrites;
    if (pendingMutations.length > 0 && !isSelfInjectedMutationBatch(pendingMutations)) {
      observerTriggerCount += 1;
      pendingMutations.length = 0;
    } else {
      pendingMutations.length = 0;
      if (step >= 1) break;
    }
  }

  const ok =
    pass1.rowCount === 3 &&
    pass1.domWrites > 0 &&
    pass2Writes === 0 &&
    pass3Writes === 0 &&
    observerTriggerCount === 0 &&
    Boolean(firstBatchSelfOnly || pass2Writes === 0);

  const durationMs = Date.now() - started;
  return {
    ok,
    pass1DomWrites: pass1.domWrites,
    pass2DomWrites: pass2Writes,
    pass3DomWrites: pass3Writes,
    simulatedObserverCallbacks: observerTriggerCount,
    infiniteLoopPrevented: observerTriggerCount === 0 && pass2Writes === 0,
    durationMs,
    summary: ok
      ? `PASS (${durationMs}ms): pass1=${pass1.domWrites} writes -> pass2=${pass2Writes} writes -> pass3=${pass3Writes} writes · 0 self-loop callbacks`
      : `FAIL: pass1=${pass1.domWrites}, pass2=${pass2Writes}, pass3=${pass3Writes}, observerLoops=${observerTriggerCount}`,
  };
}

export function triggerScheduleRunsDrawer(scheduleId?: string | null): void {
  if (globalOpenScheduleRunsDrawer) {
    void globalOpenScheduleRunsDrawer(scheduleId);
  }
}

export function resolveCachedScheduleByCadenceId(
  cadenceId: string,
): ScheduleRunsSummary | null {
  const needle = cadenceId.trim().toLowerCase();
  if (!needle) return null;
  const dateMatch = /^cad-(\d{8})(?:-(.+))?$/.exec(needle);
  const dateTag = dateMatch ? `cad-${dateMatch[1]}` : "";
  const slug = dateMatch?.[2] ?? needle.replace(/^cad-\d{8}-?/, "");
  const slugTokens = slug
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2);
  let fallbackMatch: ScheduleRunsSummary | null = null;
  for (const sched of cachedSchedulesById.values()) {
    const promptLower = `${sched.prompt ?? ""} ${sched.promptPreview ?? ""}`.toLowerCase();
    const nameLower = (sched.name ?? "").toLowerCase();
    const standbySlug = (sched.standbySlug ?? "").toLowerCase();
    if (promptLower.includes(needle) || nameLower.includes(needle)) {
      if (!sched.isStandbyTwin) return sched;
      fallbackMatch ??= sched;
      continue;
    }
    if (slug && slug.length >= 4 && (standbySlug === slug || nameLower.includes(slug))) {
      if (!sched.isStandbyTwin) return sched;
      fallbackMatch ??= sched;
    }
  }
  if (!fallbackMatch && dateTag && slugTokens.length >= 2) {
    for (const sched of cachedSchedulesById.values()) {
      const haystack = `${sched.standbySlug ?? ""} ${sched.name ?? ""} ${sched.prompt ?? ""} ${sched.promptPreview ?? ""}`.toLowerCase();
      if (!haystack.includes(dateTag)) continue;
      if (slugTokens.every((tok) => haystack.includes(tok))) {
        if (!sched.isStandbyTwin) return sched;
        fallbackMatch ??= sched;
      }
    }
  }
  return fallbackMatch;
}

export async function openScheduleRunsByCadenceId(
  cadenceId: string,
): Promise<{ matched: boolean; scheduleId: string | null; scheduleName: string | null }> {
  let matched = resolveCachedScheduleByCadenceId(cadenceId);
  if (!matched && activeScheduleRunsClient) {
    await refreshScheduleCache(activeScheduleRunsClient, true);
    matched = resolveCachedScheduleByCadenceId(cadenceId);
  }
  if (matched && globalOpenScheduleRunsDrawer) {
    await globalOpenScheduleRunsDrawer(matched.id);
    return { matched: true, scheduleId: matched.id, scheduleName: matched.name };
  }
  return { matched: false, scheduleId: null, scheduleName: null };
}

function resolveScheduleNavigationServerId(
  cleanWsId: string,
  agentId: string | null,
  serverHint: string | null,
  win: Window,
  doc?: Document | null,
): string {
  if (serverHint) return serverHint;

  // 1. Live Paseo session store via canonical resolveActiveServerId
  try {
    const fromStore = resolveActiveServerId(win, {
      workspaceId: cleanWsId,
      agentId,
    });
    if (fromStore && fromStore !== "local") {
      return fromStore;
    }
    // Check if "local" is actually a registered session key
    const sessionStore = findSessionStore(win);
    const sessions = sessionStore?.getState?.()?.sessions;
    if (sessions && Object.prototype.hasOwnProperty.call(sessions, "local")) {
      return "local";
    }
  } catch {
    // Fall through to DOM / pathname lookup
  }

  // 2. Live sidebar workspace row testId prefix (e.g. sidebar-workspace-row-srv_xxx:wks_yyy)
  const targetDoc = doc ?? win.document;
  if (targetDoc && typeof targetDoc.querySelector === "function") {
    const matchingRow = targetDoc.querySelector<HTMLElement>(
      `[data-testid^="sidebar-workspace-row-"][data-testid$=":${cleanWsId}"]`,
    );
    const anyRow =
      matchingRow ??
      targetDoc.querySelector<HTMLElement>('[data-testid^="sidebar-workspace-row-"]');
    const tid = anyRow?.getAttribute?.("data-testid") ?? "";
    const parsed = parseSidebarWorkspaceRowTestId(tid);
    if (parsed?.serverId) {
      return parsed.serverId;
    }
  }

  // 3. Current pathname `/h/<serverId>/...`
  const pathMatch = (win.location?.pathname ?? "").match(/^\/h\/([^/?#]+)/);
  if (pathMatch?.[1]) {
    try {
      return decodeURIComponent(pathMatch[1]);
    } catch {
      return pathMatch[1];
    }
  }

  return "local";
}

function resolveMetroNavigateToWorkspace(
  win: Window,
):
  | ((arg: {
      serverId: string;
      workspaceId: string;
      target?: { kind: "agent"; agentId: string };
    }) => unknown)
  | null {
  try {
    const metroMap = getMetroModuleMap(win as unknown as MetroWindow);
    if (metroMap && typeof metroMap.values === "function") {
      for (const m of metroMap.values()) {
        const fn = m?.isInitialized ? m.publicModule?.exports?.navigateToWorkspace : null;
        if (typeof fn === "function") {
          return fn as (arg: {
            serverId: string;
            workspaceId: string;
            target?: { kind: "agent"; agentId: string };
          }) => unknown;
        }
      }
    }
    const hit = requireMetroExport("navigateToWorkspace", win as unknown as MetroWindow);
    const fn = hit?.exports?.navigateToWorkspace;
    if (typeof fn === "function") {
      return fn as (arg: {
        serverId: string;
        workspaceId: string;
        target?: { kind: "agent"; agentId: string };
      }) => unknown;
    }
  } catch {
    // Fall through
  }
  return null;
}

function resolveMetroNavigateToAgent(
  win: Window,
):
  | ((arg: {
      serverId: string;
      agentId: string;
      workspaceId?: string;
      pin?: boolean;
    }) => unknown)
  | null {
  try {
    const metroMap = getMetroModuleMap(win as unknown as MetroWindow);
    if (metroMap && typeof metroMap.values === "function") {
      for (const m of metroMap.values()) {
        const fn = m?.isInitialized ? m.publicModule?.exports?.navigateToAgent : null;
        if (typeof fn === "function") {
          return fn as (arg: {
            serverId: string;
            agentId: string;
            workspaceId?: string;
            pin?: boolean;
          }) => unknown;
        }
      }
    }
    const hit = requireMetroExport("navigateToAgent", win as unknown as MetroWindow);
    const fn = hit?.exports?.navigateToAgent;
    if (typeof fn === "function") {
      return fn as (arg: {
        serverId: string;
        agentId: string;
        workspaceId?: string;
        pin?: boolean;
      }) => unknown;
    }
  } catch {
    // Fall through
  }
  return null;
}

export function navigateToPaseoWorkspace(
  workspaceId: string,
  agentId?: string | null,
  options?: {
    serverId?: string | null;
    win?: Window | null;
    doc?: Document | null;
  },
): ScheduleRunNavigationReceipt {
  const win = options?.win ?? (typeof window !== "undefined" ? window : null);
  const parsed = parseWorkspaceIdAndServerHint(workspaceId);
  const cleanWsId = parsed.workspaceId;
  const cleanAgentId = (agentId ?? "").trim() || null;

  if (!win || !cleanWsId) {
    const failed: ScheduleRunNavigationReceipt = {
      at: new Date().toISOString(),
      ok: false,
      source: "failed",
      serverId: options?.serverId?.trim() || parsed.serverHint || "local",
      workspaceId: cleanWsId,
      agentId: cleanAgentId,
      targetPath: "",
      error: !win ? "window unavailable" : "empty workspaceId",
    };
    lastNavigationReceipt = failed;
    return failed;
  }

  const doc = options?.doc ?? win.document;
  const serverId =
    options?.serverId?.trim() ||
    resolveScheduleNavigationServerId(cleanWsId, cleanAgentId, parsed.serverHint, win, doc);
  const targetPath = buildHostWorkspacePathname(serverId, cleanWsId);

  let source: ScheduleRunNavigationReceipt["source"] = "failed";
  let navError: string | undefined;

  // 1. Primary path: Paseo's native Metro navigateToWorkspace({ serverId, workspaceId, target })
  //    Handles both active and freshly-unarchived workspaces (including deferOpenTab).
  const metroNavigateWs = resolveMetroNavigateToWorkspace(win);
  if (metroNavigateWs) {
    try {
      metroNavigateWs({
        serverId,
        workspaceId: cleanWsId,
        ...(cleanAgentId ? { target: { kind: "agent" as const, agentId: cleanAgentId } } : {}),
      });
      source = "metro-navigate-workspace";
    } catch (err) {
      navError = err instanceof Error ? err.message : String(err);
    }
  }

  // 2. Secondary Metro path: navigateToAgent when targeting a known agentId
  if (source === "failed" && cleanAgentId) {
    const metroNavigateAgent = resolveMetroNavigateToAgent(win);
    if (metroNavigateAgent) {
      try {
        metroNavigateAgent({
          serverId,
          agentId: cleanAgentId,
          workspaceId: cleanWsId,
          pin: true,
        });
        source = "metro-navigate-agent";
      } catch (err) {
        navError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // 3. Fallback path: Expo Router host-scoped route `/h/<serverId>/workspace/<workspaceId>`
  if (source === "failed") {
    try {
      win.history.pushState({}, "", targetPath);
      const PopStateCtor =
        (win as unknown as { PopStateEvent?: typeof PopStateEvent }).PopStateEvent ??
        (typeof PopStateEvent === "function" ? PopStateEvent : null);
      if (typeof PopStateCtor === "function") {
        win.dispatchEvent(new PopStateCtor("popstate"));
      }
      source = "history-push";
    } catch (err) {
      navError = err instanceof Error ? err.message : String(err);
      try {
        win.location.pathname = targetPath;
        source = "history-push";
      } catch {
        // leave failed
      }
    }
  }

  // Ensure the agent tab is focused in multi-agent workspaces
  if (cleanAgentId) {
    try {
      openWorkspaceTargetTabViaStore(
        {
          workspaceId: cleanWsId,
          parentAgentId: cleanAgentId,
          subagentId: null,
        },
        win,
      );
    } catch {
      // Best-effort tab focus
    }
  }

  // Post-navigation settlement: sidebar fallback click (using real `sidebar-workspace-row-*` testId)
  // and agent tab click once mounted.
  const scheduleTimer =
    typeof win.setTimeout === "function" ? win.setTimeout.bind(win) : setTimeout;
  if (doc && typeof doc.querySelector === "function") {
    scheduleTimer(() => {
      const curPath = win.location?.pathname ?? "";
      const onTarget =
        curPath.endsWith(`/workspace/${cleanWsId}`) ||
        curPath.endsWith(`/workspace/${encodeURIComponent(cleanWsId)}`);
      if (!onTarget) {
        const wsRow =
          doc.querySelector<HTMLElement>(
            `[data-testid="sidebar-workspace-row-${serverId}:${cleanWsId}"]`,
          ) ??
          doc.querySelector<HTMLElement>(
            `[data-testid^="sidebar-workspace-row-"][data-testid$=":${cleanWsId}"]`,
          );
        if (wsRow) {
          const clickTarget = wsRow.querySelector<HTMLElement>("a") ?? wsRow;
          clickTarget.click();
        }
      }
      if (cleanAgentId) {
        scheduleTimer(() => {
          const tabEl = doc.querySelector<HTMLElement>(
            `[data-testid="workspace-tab-agent_${cleanAgentId}"]`,
          );
          if (tabEl && tabEl.getAttribute("aria-selected") !== "true") {
            tabEl.click();
          }
        }, 220);
      }
    }, 140);
  }

  const receipt: ScheduleRunNavigationReceipt = {
    at: new Date().toISOString(),
    ok: source !== "failed",
    source,
    serverId,
    workspaceId: cleanWsId,
    agentId: cleanAgentId,
    targetPath,
    ...(navError && source === "failed" ? { error: navError } : {}),
  };
  lastNavigationReceipt = receipt;
  return receipt;
}

async function refreshScheduleCache(
  client: ScheduleRunsWebClient,
  force = false,
): Promise<void> {
  const now = Date.now();
  if (!force) {
    if (now - lastFetchMs < 15_000 && cachedSchedulesById.size > 0) {
      return;
    }
    if (now - lastFetchAttemptMs < FETCH_RETRY_COOLDOWN_MS) {
      return;
    }
  }
  if (inflightFetch) {
    return inflightFetch;
  }
  lastFetchAttemptMs = now;
  inflightFetch = (async () => {
    try {
      const prefs = readScheduleRunsPreferences();
      const res = await client.call(inspectScheduleRunsRpc, {
        onlyWithRuns: false,
        includeWorkspaceNames: false,
        maxRunsPerSchedule: 2,
        compactSummary: true,
        collapseDuplicateMarkers: prefs.collapseDuplicateMarkers,
      });
      if (res.ok) {
        const nextMap = new Map<string, ScheduleRunsSummary>();
        for (const item of res.schedules) {
          nextMap.set(item.id, item);
        }
        cachedSchedulesById = nextMap;
        cachedWorkspaceScheduleMap = res.workspaceScheduleMap ?? {};
        cachedProjectLastActiveByKey = res.projectLastActiveByKey ?? {};
        cachedTotals = {
          totalSchedules: res.totalSchedules,
          schedulesWithRuns: res.schedulesWithRuns,
          totalRuns: res.totalRuns,
          succeededRuns: res.succeededRuns,
          failedRuns: res.failedRuns,
          runningRuns: res.runningRuns,
        };
        lastFetchMs = Date.now();
      }
    } catch {
      // Ignore transient RPC error; cooldown guards against retry storm
    } finally {
      inflightFetch = null;
    }
  })();
  return inflightFetch;
}

export function installDesktopScheduleRunsEnhancer(
  client: ScheduleRunsWebClient,
  showToast?: (msg: string) => void,
): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  const openDrawer = async (initialScheduleId?: string | null) => {
    if (activeDrawerCleanup) {
      activeDrawerCleanup();
      activeDrawerCleanup = null;
    }

    const copy = getCopy();
    const theme = syncPaseoThemeCssVariables(document, window);
    let currentScheduleId: string | null = initialScheduleId?.trim() || null;
    let onlyWithRuns = !currentScheduleId;
    let searchQuery = "";
    let promptExpanded = false;
    let showRawMarkers = !readScheduleRunsPreferences().collapseDuplicateMarkers;
    const expandedRunPreviews = new Map<string, ExpandedRunPreviewState>();

    const backdrop = document.createElement("div");
    backdrop.id = "paseo-finder-schedule-runs-drawer";
    backdrop.setAttribute("data-testid", "schedule-runs-drawer");
    backdrop.setAttribute("data-finder-runs-injected", "true");
    Object.assign(backdrop.style, {
      position: "fixed",
      inset: "0",
      zIndex: "99998",
      backgroundColor: theme.backdrop,
      backdropFilter: "blur(4px)",
      display: "flex",
      justifyContent: "flex-end",
      alignItems: "stretch",
      fontFamily:
        "-apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', Roboto, sans-serif",
    });

    const panel = document.createElement("div");
    Object.assign(panel.style, {
      width: "min(760px, 92vw)",
      height: "100%",
      backgroundColor: theme.surface0,
      borderLeft: `1px solid ${theme.border}`,
      display: "flex",
      flexDirection: "column",
      color: theme.foreground,
      boxShadow: theme.shadowLg,
      overflow: "hidden",
    });
    backdrop.appendChild(panel);

    const headerBar = document.createElement("div");
    Object.assign(headerBar.style, {
      padding: "14px 20px",
      borderBottom: `1px solid ${theme.borderAccent}`,
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "12px",
      backgroundColor: theme.surface1,
    });
    panel.appendChild(headerBar);

    const bodyScroll = document.createElement("div");
    Object.assign(bodyScroll.style, {
      flex: "1",
      overflowY: "auto",
      padding: "18px 20px 28px",
      display: "flex",
      flexDirection: "column",
      gap: "16px",
      backgroundColor: theme.surface0,
    });
    panel.appendChild(bodyScroll);

    const closeDrawer = () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unmountPluginModalPopover(backdrop);
      if (activeDrawerCleanup === closeDrawer) {
        activeDrawerCleanup = null;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeDrawer();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeDrawer();
    });
    activeDrawerCleanup = closeDrawer;
    mountPluginModalPopover(backdrop, document.body);

    const renderSingleScheduleView = async (scheduleId: string) => {
      headerBar.innerHTML = "";
      bodyScroll.innerHTML = "";

      const leftNav = document.createElement("div");
      Object.assign(leftNav.style, {
        display: "flex",
        alignItems: "center",
        gap: "8px",
        minWidth: "0",
        flex: "1",
      });

      const backLink = document.createElement("button");
      backLink.type = "button";
      backLink.textContent = copy.drawerBreadcrumbRoot;
      Object.assign(backLink.style, {
        background: "transparent",
        border: "none",
        color: theme.foregroundMuted,
        fontSize: "13px",
        cursor: "pointer",
        padding: "4px 6px",
        borderRadius: "6px",
      });
      backLink.addEventListener("click", () => {
        currentScheduleId = null;
        void renderOverview();
      });
      leftNav.appendChild(backLink);

      const sep = document.createElement("span");
      sep.textContent = "›";
      sep.style.color = theme.foregroundExtraMuted;
      leftNav.appendChild(sep);

      const titleSpan = document.createElement("span");
      titleSpan.textContent = scheduleId;
      Object.assign(titleSpan.style, {
        fontSize: "15px",
        fontWeight: "600",
        color: theme.foreground,
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
      });
      leftNav.appendChild(titleSpan);
      headerBar.appendChild(leftNav);

      const rightControls = document.createElement("div");
      Object.assign(rightControls.style, {
        display: "flex",
        alignItems: "center",
        gap: "8px",
      });

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = "×";
      closeBtn.title = copy.closeBtn;
      Object.assign(closeBtn.style, {
        background: theme.surface2,
        border: `1px solid ${theme.border}`,
        color: theme.foregroundMuted,
        borderRadius: "6px",
        padding: "5px 10px",
        fontSize: "12px",
        cursor: "pointer",
      });
      closeBtn.addEventListener("click", closeDrawer);
      rightControls.appendChild(closeBtn);
      headerBar.appendChild(rightControls);

      const drawerPrefs = readScheduleRunsPreferences();
      const res = await client.call(inspectScheduleRunsRpc, {
        scheduleId,
        onlyWithRuns: false,
        includeWorkspaceNames: true,
        maxRunsPerSchedule: 100,
        collapseDuplicateMarkers: !showRawMarkers,
        enrichCadenceArtifacts: drawerPrefs.enrichCadenceArtifacts,
      });
      const foldedDupCount =
        res.coverage?.foldedDuplicateRuns ??
        (res.schedules[0]?.runs ?? []).reduce(
          (acc, item) => acc + (item.foldedMarkers?.length ?? 0),
          0,
        );
      const sched = res.schedules[0] ?? cachedSchedulesById.get(scheduleId);
      if (!sched) {
        const empty = document.createElement("div");
        empty.textContent = `Schedule ${scheduleId} not found.`;
        empty.style.color = theme.foregroundMuted;
        bodyScroll.appendChild(empty);
        return;
      }
      cachedSchedulesById.set(sched.id, sched);
      titleSpan.textContent = sched.name;

      // Action buttons in header: Keep Open toggle + Run Now
      const archiveBtn = document.createElement("button");
      archiveBtn.type = "button";
      archiveBtn.setAttribute("data-testid", `schedule-runs-archive-toggle-${sched.id}`);
      const updateArchiveBtnLabel = (archiveOnFinish: boolean) => {
        archiveBtn.textContent = archiveOnFinish
          ? copy.keepOpenToggleOn
          : copy.keepOpenToggleOff;
        archiveBtn.style.borderColor = archiveOnFinish ? theme.border : theme.statusSuccess;
        archiveBtn.style.color = archiveOnFinish ? theme.foregroundMuted : theme.statusSuccess;
      };
      Object.assign(archiveBtn.style, {
        background: theme.surface2,
        border: `1px solid ${theme.border}`,
        borderRadius: "6px",
        padding: "5px 10px",
        fontSize: "11px",
        cursor: "pointer",
      });
      updateArchiveBtnLabel(sched.archiveOnFinish);
      archiveBtn.addEventListener("click", async () => {
        const nextVal = !sched.archiveOnFinish;
        const toggled = await client.call(openScheduleRunSessionRpc, {
          action: "toggle-archive-on-finish",
          scheduleId: sched.id,
          archiveOnFinish: nextVal,
          dryRun: false,
        });
        if (toggled.ok && typeof toggled.archiveOnFinish === "boolean") {
          sched.archiveOnFinish = toggled.archiveOnFinish;
          updateArchiveBtnLabel(sched.archiveOnFinish);
          showToast?.(toggled.message);
          void renderSingleScheduleView(sched.id);
        }
      });
      rightControls.insertBefore(archiveBtn, closeBtn);

      const runNowBtn = document.createElement("button");
      runNowBtn.type = "button";
      runNowBtn.setAttribute("data-testid", `schedule-runs-run-now-${sched.id}`);
      runNowBtn.textContent = copy.runNowBtn;
      Object.assign(runNowBtn.style, {
        background: theme.primary,
        border: `1px solid ${theme.primary}`,
        color: theme.primaryForeground,
        borderRadius: "6px",
        padding: "5px 11px",
        fontSize: "12px",
        fontWeight: "600",
        cursor: "pointer",
      });
      runNowBtn.addEventListener("click", async () => {
        runNowBtn.disabled = true;
        runNowBtn.style.opacity = "0.6";
        try {
          const triggered = await client.call(openScheduleRunSessionRpc, {
            action: "run-now",
            scheduleId: sched.id,
            dryRun: false,
          });
          showToast?.(triggered.message || copy.runningNowToast);
          setTimeout(() => {
            void refreshScheduleCache(client, true).then(() =>
              renderSingleScheduleView(sched.id),
            );
          }, 1500);
        } finally {
          runNowBtn.disabled = false;
          runNowBtn.style.opacity = "1";
        }
      });
      rightControls.insertBefore(runNowBtn, closeBtn);

      // Settings Card (Paseo native card style)
      const settingsCard = document.createElement("div");
      Object.assign(settingsCard.style, {
        background: theme.surface1,
        border: `1px solid ${theme.border}`,
        borderRadius: "8px",
        padding: "14px 16px",
        display: "flex",
        flexDirection: "column",
        gap: "10px",
      });

      const settingsHeader = document.createElement("div");
      Object.assign(settingsHeader.style, {
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
      });
      const settingsTitle = document.createElement("span");
      settingsTitle.textContent = copy.settingsHeading;
      Object.assign(settingsTitle.style, {
        fontSize: "11px",
        fontWeight: "600",
        color: theme.foregroundMuted,
        textTransform: "uppercase",
        letterSpacing: "0.5px",
      });
      settingsHeader.appendChild(settingsTitle);

      const statusBadge = document.createElement("span");
      statusBadge.textContent =
        sched.status === "active"
          ? copy.statusActive
          : sched.isStandbyTwin
            ? `${copy.statusPaused} · ${copy.standbyBadge}`
            : copy.statusPaused;
      Object.assign(statusBadge.style, {
        fontSize: "11px",
        fontWeight: "600",
        padding: "2px 8px",
        borderRadius: "999px",
        backgroundColor: theme.surface2,
        border: `1px solid ${theme.border}`,
        color: sched.status === "active" ? theme.statusSuccess : theme.foregroundMuted,
      });
      settingsHeader.appendChild(statusBadge);
      settingsCard.appendChild(settingsHeader);

      const addSettingRow = (label: string, val: string) => {
        const row = document.createElement("div");
        Object.assign(row.style, {
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: "16px",
          fontSize: "13px",
        });
        const l = document.createElement("span");
        l.textContent = label;
        l.style.color = theme.foregroundMuted;
        l.style.flexShrink = "0";
        const v = document.createElement("span");
        v.textContent = val;
        Object.assign(v.style, {
          color: theme.foreground,
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
          fontSize: "12px",
          textAlign: "right",
          wordBreak: "break-all",
        });
        row.appendChild(l);
        row.appendChild(v);
        settingsCard.appendChild(row);
      };

      addSettingRow(
        copy.scheduleLabel,
        `${sched.cronExpression} (${sched.timezone})`,
      );
      addSettingRow(copy.workspaceLabel, sched.cwd || "-");
      addSettingRow(copy.modelLabel, `${sched.provider}/${sched.model}`);
      addSettingRow(
        copy.archivePolicyLabel,
        sched.archiveOnFinish ? copy.archivePolicyTrue : copy.archivePolicyFalse,
      );
      bodyScroll.appendChild(settingsCard);

      // Instructions Card
      const instCard = document.createElement("div");
      Object.assign(instCard.style, {
        background: theme.surface1,
        border: `1px solid ${theme.border}`,
        borderRadius: "8px",
        padding: "14px 16px",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      });
      const instHeader = document.createElement("div");
      Object.assign(instHeader.style, {
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
      });
      const instTitle = document.createElement("span");
      instTitle.textContent = copy.instructionsHeading;
      Object.assign(instTitle.style, {
        fontSize: "11px",
        fontWeight: "600",
        color: theme.foregroundMuted,
        textTransform: "uppercase",
        letterSpacing: "0.5px",
      });
      instHeader.appendChild(instTitle);

      const togglePromptBtn = document.createElement("button");
      togglePromptBtn.type = "button";
      togglePromptBtn.textContent = promptExpanded
        ? copy.collapsePrompt
        : copy.showAllPrompt;
      Object.assign(togglePromptBtn.style, {
        background: "transparent",
        border: "none",
        color: theme.foreground,
        fontSize: "12px",
        fontWeight: "500",
        cursor: "pointer",
      });
      instHeader.appendChild(togglePromptBtn);
      instCard.appendChild(instHeader);

      const promptBox = document.createElement("pre");
      promptBox.textContent = promptExpanded ? sched.prompt : sched.promptPreview;
      Object.assign(promptBox.style, {
        margin: "0",
        fontSize: "12px",
        lineHeight: "1.5",
        color: theme.foregroundMuted,
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        maxHeight: promptExpanded ? "320px" : "76px",
        overflowY: "auto",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      togglePromptBtn.addEventListener("click", () => {
        promptExpanded = !promptExpanded;
        promptBox.textContent = promptExpanded
          ? sched.prompt
          : sched.promptPreview;
        promptBox.style.maxHeight = promptExpanded ? "320px" : "76px";
        togglePromptBtn.textContent = promptExpanded
          ? copy.collapsePrompt
          : copy.showAllPrompt;
      });
      instCard.appendChild(promptBox);
      bodyScroll.appendChild(instCard);

      // Runs Section + Filter Bar
      const runsHeaderRow = document.createElement("div");
      Object.assign(runsHeaderRow.style, {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "8px",
        marginTop: "4px",
      });
      const runsTitle = document.createElement("div");
      runsTitle.textContent = `${copy.runsHeading} (${sched.totalRuns})`;
      Object.assign(runsTitle.style, {
        fontSize: "13px",
        fontWeight: "600",
        color: theme.foreground,
      });
      runsHeaderRow.appendChild(runsTitle);
      bodyScroll.appendChild(runsHeaderRow);

      if (sched.runs.length === 0) {
        const emptyRuns = document.createElement("div");
        emptyRuns.textContent = copy.noRunsYet;
        Object.assign(emptyRuns.style, {
          padding: "24px 16px",
          background: theme.surface1,
          border: `1px dashed ${theme.border}`,
          borderRadius: "8px",
          color: theme.foregroundMuted,
          fontSize: "13px",
          textAlign: "center",
        });
        bodyScroll.appendChild(emptyRuns);
        return;
      }

      let runFilterFacet: ScheduleRunFilterFacet = "all";
      let runFilterQuery = "";
      const sessionRunCount = sched.runs.filter((r) => Boolean(r.workspaceId)).length;
      const failedRunCount = sched.runs.filter((r) => r.status === "failed").length;

      const runsList = document.createElement("div");
      runsList.setAttribute("data-testid", "schedule-runs-drawer-list");
      Object.assign(runsList.style, {
        display: "flex",
        flexDirection: "column",
        gap: "10px",
      });

      const renderRunCards = () => {
        runsList.innerHTML = "";
        const filteredRuns = sched.runs.filter((run) =>
          matchesScheduleRunFilter(run, {
            query: runFilterQuery,
            facet: runFilterFacet,
          }),
        );
        runsTitle.textContent =
          runFilterQuery.trim() || runFilterFacet !== "all"
            ? `${copy.runsHeading} (${filteredRuns.length} / ${sched.totalRuns})`
            : `${copy.runsHeading} (${sched.totalRuns})`;

        if (filteredRuns.length === 0) {
          const emptyFiltered = document.createElement("div");
          emptyFiltered.textContent = copy.noMatchingRuns;
          Object.assign(emptyFiltered.style, {
            padding: "20px 16px",
            background: theme.surface1,
            border: `1px dashed ${theme.border}`,
            borderRadius: "8px",
            color: theme.foregroundMuted,
            fontSize: "12px",
            textAlign: "center",
          });
          runsList.appendChild(emptyFiltered);
          return;
        }

        for (const run of filteredRuns) {
          runsList.appendChild(
            buildRunCardElement(
              run,
              copy,
              client,
              theme,
              expandedRunPreviews,
              sched.cwd,
              showToast ?? activeShowToast ?? showDefaultCadenceToast,
              closeDrawer,
            ),
          );
        }
      };

      if (sched.runs.length > 2 || foldedDupCount > 0 || showRawMarkers) {
        const runFilterRow = document.createElement("div");
        runFilterRow.setAttribute("data-testid", "schedule-runs-drawer-filter-bar");
        Object.assign(runFilterRow.style, {
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "6px",
        });

        const runSearch = document.createElement("input");
        runSearch.type = "search";
        runSearch.placeholder = copy.runSearchPlaceholder;
        runSearch.setAttribute("data-testid", "schedule-runs-drawer-search");
        Object.assign(runSearch.style, {
          flex: "1 1 180px",
          minWidth: "150px",
          background: theme.surface1,
          border: `1px solid ${theme.border}`,
          borderRadius: "6px",
          padding: "5px 10px",
          color: theme.foreground,
          fontSize: "12px",
        });
        runSearch.addEventListener("input", () => {
          runFilterQuery = runSearch.value;
          renderRunCards();
        });
        runFilterRow.appendChild(runSearch);

        const runFacetDefs: Array<{
          id: ScheduleRunFilterFacet;
          label: string;
          show: boolean;
        }> = [
          { id: "all", label: `${copy.runFacetAll} (${sched.runs.length})`, show: true },
          {
            id: "sessions",
            label: `${copy.runFacetSessions} (${sessionRunCount})`,
            show: sessionRunCount > 0 && sessionRunCount < sched.runs.length,
          },
          {
            id: "failed",
            label: `${copy.runFacetFailed} (${failedRunCount})`,
            show: failedRunCount > 0,
          },
        ];

        const facetBtns: Array<{ id: ScheduleRunFilterFacet; el: HTMLButtonElement }> = [];
        const syncFacetStyles = () => {
          for (const item of facetBtns) {
            const active = item.id === runFilterFacet;
            item.el.setAttribute("aria-pressed", active ? "true" : "false");
            item.el.style.background = active ? theme.primary : theme.surface1;
            item.el.style.borderColor = active ? theme.primary : theme.border;
            item.el.style.color = active ? theme.primaryForeground : theme.foregroundMuted;
            item.el.style.fontWeight = active ? "600" : "500";
          }
        };

        for (const fd of runFacetDefs) {
          if (!fd.show) continue;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = fd.label;
          btn.setAttribute("data-testid", `schedule-runs-drawer-facet-${fd.id}`);
          Object.assign(btn.style, {
            borderRadius: "6px",
            padding: "5px 9px",
            fontSize: "11px",
            cursor: "pointer",
            border: `1px solid ${theme.border}`,
          });
          btn.addEventListener("click", () => {
            runFilterFacet = fd.id;
            syncFacetStyles();
            renderRunCards();
          });
          facetBtns.push({ id: fd.id, el: btn });
          runFilterRow.appendChild(btn);
        }
        syncFacetStyles();

        if (foldedDupCount > 0 || showRawMarkers) {
          const rawToggleBtn = document.createElement("button");
          rawToggleBtn.type = "button";
          rawToggleBtn.setAttribute("data-testid", "schedule-runs-drawer-raw-markers-toggle");
          rawToggleBtn.setAttribute("aria-pressed", showRawMarkers ? "true" : "false");
          rawToggleBtn.textContent = showRawMarkers
            ? copy.hideRawMarkersBtn
            : `${copy.showRawMarkersBtn} (+${foldedDupCount})`;
          Object.assign(rawToggleBtn.style, {
            borderRadius: "6px",
            padding: "5px 9px",
            fontSize: "11px",
            cursor: "pointer",
            background: showRawMarkers ? theme.surface2 : theme.surface1,
            border: `1px solid ${showRawMarkers ? theme.borderAccent : theme.border}`,
            color: showRawMarkers ? theme.foreground : theme.foregroundMuted,
            fontWeight: showRawMarkers ? "600" : "500",
          });
          rawToggleBtn.addEventListener("click", () => {
            showRawMarkers = !showRawMarkers;
            void renderSingleScheduleView(sched.id);
          });
          runFilterRow.appendChild(rawToggleBtn);
        }

        bodyScroll.appendChild(runFilterRow);
      }

      renderRunCards();
      bodyScroll.appendChild(runsList);
    };

    const renderOverview = async () => {
      headerBar.innerHTML = "";
      bodyScroll.innerHTML = "";

      const titleCol = document.createElement("div");
      Object.assign(titleCol.style, {
        display: "flex",
        flexDirection: "column",
        gap: "2px",
      });
      const hTitle = document.createElement("div");
      hTitle.textContent = copy.drawerTitleAllRuns;
      Object.assign(hTitle.style, {
        fontSize: "15px",
        fontWeight: "600",
        color: theme.foreground,
      });
      const hSub = document.createElement("div");
      hSub.textContent = copy.drawerSubtitleAllRuns;
      Object.assign(hSub.style, {
        fontSize: "12px",
        color: theme.foregroundMuted,
      });
      titleCol.appendChild(hTitle);
      titleCol.appendChild(hSub);
      headerBar.appendChild(titleCol);

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = "×";
      closeBtn.title = copy.closeBtn;
      Object.assign(closeBtn.style, {
        background: theme.surface2,
        border: `1px solid ${theme.border}`,
        color: theme.foregroundMuted,
        borderRadius: "6px",
        padding: "5px 10px",
        fontSize: "12px",
        cursor: "pointer",
      });
      closeBtn.addEventListener("click", closeDrawer);
      headerBar.appendChild(closeBtn);

      await refreshScheduleCache(client, true);

      // Filter bar
      const filterRow = document.createElement("div");
      Object.assign(filterRow.style, {
        display: "flex",
        alignItems: "center",
        gap: "8px",
        flexWrap: "wrap",
      });

      const searchInput = document.createElement("input");
      searchInput.type = "search";
      searchInput.placeholder = copy.searchPlaceholder;
      searchInput.value = searchQuery;
      Object.assign(searchInput.style, {
        flex: "1",
        minWidth: "220px",
        background: theme.surface1,
        border: `1px solid ${theme.border}`,
        borderRadius: "6px",
        padding: "7px 12px",
        color: theme.foreground,
        fontSize: "13px",
      });
      filterRow.appendChild(searchInput);

      const withRunsBtn = document.createElement("button");
      withRunsBtn.type = "button";
      withRunsBtn.textContent = `${copy.filterOnlyWithRuns} (${cachedTotals.schedulesWithRuns})`;
      Object.assign(withRunsBtn.style, {
        background: onlyWithRuns ? theme.primary : theme.surface1,
        border: `1px solid ${onlyWithRuns ? theme.primary : theme.border}`,
        color: onlyWithRuns ? theme.primaryForeground : theme.foregroundMuted,
        borderRadius: "6px",
        padding: "6px 12px",
        fontSize: "12px",
        fontWeight: onlyWithRuns ? "600" : "500",
        cursor: "pointer",
      });
      withRunsBtn.addEventListener("click", () => {
        onlyWithRuns = true;
        void renderOverview();
      });
      filterRow.appendChild(withRunsBtn);

      const allSchedBtn = document.createElement("button");
      allSchedBtn.type = "button";
      allSchedBtn.textContent = `${copy.filterAllSchedules} (${cachedTotals.totalSchedules})`;
      Object.assign(allSchedBtn.style, {
        background: !onlyWithRuns ? theme.primary : theme.surface1,
        border: `1px solid ${!onlyWithRuns ? theme.primary : theme.border}`,
        color: !onlyWithRuns ? theme.primaryForeground : theme.foregroundMuted,
        borderRadius: "6px",
        padding: "6px 12px",
        fontSize: "12px",
        fontWeight: !onlyWithRuns ? "600" : "500",
        cursor: "pointer",
      });
      allSchedBtn.addEventListener("click", () => {
        onlyWithRuns = false;
        void renderOverview();
      });
      filterRow.appendChild(allSchedBtn);
      bodyScroll.appendChild(filterRow);

      const listContainer = document.createElement("div");
      Object.assign(listContainer.style, {
        display: "flex",
        flexDirection: "column",
        gap: "10px",
      });
      bodyScroll.appendChild(listContainer);

      const renderFilteredList = () => {
        listContainer.innerHTML = "";
        const items = Array.from(cachedSchedulesById.values()).filter((s) =>
          matchesScheduleFilter(
            {
              id: s.id,
              name: s.name,
              status: s.status,
              standbySlug: s.standbySlug,
              cronExpression: s.cronExpression,
              timezone: s.timezone,
              provider: s.provider,
              model: s.model,
              cwd: s.cwd,
              promptPreview: s.promptPreview,
              totalRuns: s.totalRuns,
              failedRuns: s.failedRuns,
              runningRuns: s.runningRuns,
              lastRunStatus: s.lastRunStatus,
              latestRunPreview: s.runs.map((r) => r.outputPreview).join(" "),
            },
            {
              query: searchQuery,
              facet: onlyWithRuns ? "with-runs" : "all",
            },
          ),
        );

        for (const s of items) {
          const card = document.createElement("div");
          card.setAttribute("data-testid", `schedule-runs-overview-item-${s.id}`);
          Object.assign(card.style, {
            background: theme.surface1,
            border: `1px solid ${theme.border}`,
            borderRadius: "8px",
            padding: "12px 14px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            cursor: "pointer",
          });
          card.addEventListener("click", () => {
            currentScheduleId = s.id;
            void renderSingleScheduleView(s.id);
          });

          const top = document.createElement("div");
          Object.assign(top.style, {
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "10px",
          });
          const nameEl = document.createElement("span");
          nameEl.textContent = s.name;
          Object.assign(nameEl.style, {
            fontSize: "13px",
            fontWeight: "600",
            color: theme.foreground,
          });
          top.appendChild(nameEl);

          const countBadge = document.createElement("span");
          countBadge.textContent = `${copy.runsPillPrefix} (${s.totalRuns}) ›`;
          Object.assign(countBadge.style, {
            fontSize: "11px",
            fontWeight: "600",
            padding: "2px 8px",
            borderRadius: "999px",
            backgroundColor: theme.surface2,
            border: `1px solid ${theme.borderAccent}`,
            color: s.totalRuns > 0 ? theme.foreground : theme.foregroundMuted,
          });
          top.appendChild(countBadge);
          card.appendChild(top);

          const meta = document.createElement("div");
          meta.textContent = `${s.cronExpression} · ${s.provider}/${s.model} · ${
            s.lastRunAt ? `Last: ${formatRelativeIso(s.lastRunAt)}` : "Never run"
          }`;
          Object.assign(meta.style, {
            fontSize: "11px",
            color: theme.foregroundMuted,
          });
          card.appendChild(meta);

          if (s.runs[0]) {
            const latestPreview = document.createElement("div");
            latestPreview.textContent = s.runs[0].outputPreview;
            Object.assign(latestPreview.style, {
              fontSize: "12px",
              color: theme.foregroundMuted,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            });
            card.appendChild(latestPreview);
          }

          listContainer.appendChild(card);
        }
      };

      searchInput.addEventListener("input", () => {
        searchQuery = searchInput.value;
        renderFilteredList();
      });

      renderFilteredList();
    };

    if (currentScheduleId) {
      await renderSingleScheduleView(currentScheduleId);
    } else {
      await renderOverview();
    }
  };

  globalOpenScheduleRunsDrawer = openDrawer;
  activeScheduleRunsClient = client;
  activeShowToast = showToast ?? null;

  let domSub: DomMutationSubscription | null = null;
  let rafId: number | null = null;
  let fallbackTimerId: number | null = null;
  let isDecorating = false;

  const removeInjectedScheduleNodes = () => {
    cadenceMountedTrackerByDoc.delete(document as unknown as object);
    document
      .querySelectorAll('[data-finder-schedule-filtered-out]')
      .forEach((el) => el.removeAttribute("data-finder-schedule-filtered-out"));
    document
      .querySelectorAll('[data-finder-cadence-raw-title]')
      .forEach((el) => el.removeAttribute("data-finder-cadence-raw-title"));
    document
      .querySelectorAll(
        `#paseo-finder-all-runs-toolbar, #paseo-finder-schedules-filter-empty, #paseo-finder-schedules-col-header, #paseo-finder-sidebar-ts-style, #${SCHEDULE_RUNS_COEXISTENCE_STYLE_ID}, #paseo-finder-cadence-toast, [data-testid^="schedule-runs-pill-"], [data-testid^="schedule-time-cols-"], [data-testid^="sidebar-project-timestamp-"], [data-testid^="${SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}"], [data-testid^="sidebar-workspace-cadence-title-"], [data-testid^="${WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"], [data-testid^="workspace-header-cadence-title-"], [data-testid^="schedule-menu-runs-"]`,
      )
      .forEach((el) => el.remove());
    domSub?.takeRecords();
  };

  ensurePaseoSidebarTimestampSetting();

  // Coalesced, idempotent, circuit-breaker-guarded Schedules DOM decoration.
  // Never mutates `.textContent` unconditionally inside a synchronous MutationObserver microtask!
  const decorateSchedulesDom = () => {
    if (isDecorating) return;
    const prefs = readScheduleRunsPreferences();
    if (!prefs.enabled || domHealthState.circuitBreakerTripped) {
      return;
    }

    const rowsProbe = document.querySelector('[data-testid^="schedule-row-"]');
    const sidebarProbe = document.querySelector(
      '[data-testid^="sidebar-project-row-"]',
    );
    const workspaceProbe = document.querySelector(
      '[data-testid^="sidebar-workspace-row-"]',
    );
    const headerProbe = document.querySelector(
      '[data-testid="workspace-header-title"]',
    );
    if (!rowsProbe && !sidebarProbe && !workspaceProbe && !headerProbe) {
      domHealthState.lastDecoratedRowCount = 0;
      return;
    }

    const startedMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    isDecorating = true;
    try {
      const theme = syncPaseoThemeCssVariables(document, window);
      const { rowCount, domWrites, cadenceBadgeCount, rewrittenStandbyTitleCount } =
        decorateSchedulesDomOnDocument(
        document as unknown as MinimalScheduleDomDocument,
        {
          schedulesById: cachedSchedulesById,
          projectLastActiveByKey: cachedProjectLastActiveByKey,
          totals: {
            totalSchedules: cachedTotals.totalSchedules,
            schedulesWithRuns: cachedTotals.schedulesWithRuns,
            totalRuns: cachedTotals.totalRuns,
          },
          isZh: isZhLocale(),
          theme,
          filterQuery: activeSchedulesFilterQuery,
          filterFacet: activeSchedulesFilterFacet,
          onFilterChange: (nextQuery, nextFacet) => {
            activeSchedulesFilterQuery = nextQuery;
            activeSchedulesFilterFacet = nextFacet;
            decorateSchedulesDom();
          },
          onOpenDrawer: (scheduleId) => {
            void openDrawer(scheduleId);
          },
          onRunNow: (scheduleId) => {
            void triggerRunScheduleNow(scheduleId, client, showToast);
          },
        },
      );

      const elapsedMs =
        (typeof performance !== "undefined" ? performance.now() : Date.now()) -
        startedMs;
      domHealthState.totalPasses += 1;
      domHealthState.lastPassDurationMs = Math.round(elapsedMs * 100) / 100;
      domHealthState.lastDecoratedRowCount = rowCount;
      domHealthState.lastCadenceBadgeCount = cadenceBadgeCount;
      domHealthState.lastRewrittenStandbyTitleCount = rewrittenStandbyTitleCount;

      if (domWrites > 0) {
        domHealthState.writePasses += 1;
        domHealthState.totalDomWrites += domWrites;
        const now = Date.now();
        domHealthState.recentWriteTimestampsMs.push(now);
        domHealthState.recentWriteTimestampsMs =
          domHealthState.recentWriteTimestampsMs.filter(
            (ts) => now - ts <= CIRCUIT_BREAKER_WINDOW_MS,
          );
        if (
          domHealthState.recentWriteTimestampsMs.length >
          CIRCUIT_BREAKER_MAX_WRITE_PASSES
        ) {
          domHealthState.circuitBreakerTripped = true;
          domHealthState.circuitBreakerTrippedAtIso = new Date(
            now,
          ).toISOString();
          domHealthState.circuitBreakerReason = `Exceeded ${CIRCUIT_BREAKER_MAX_WRITE_PASSES} DOM write passes within ${CIRCUIT_BREAKER_WINDOW_MS}ms; auto-disconnected observer to prevent UI freeze.`;
          domSub?.unsubscribe();
          domSub = null;
          domHealthState.observerConnected = false;
          console.warn(
            "[file-inspector-finder] Schedule Runs DOM circuit breaker tripped:",
            domHealthState.circuitBreakerReason,
          );
          return;
        }
      } else {
        domHealthState.skippedNoOpPasses += 1;
      }

      if (
        cachedSchedulesById.size === 0 &&
        !inflightFetch &&
        Date.now() - lastFetchAttemptMs >= FETCH_RETRY_COOLDOWN_MS
      ) {
        void refreshScheduleCache(client, false).then(() => {
          scheduleDecoratePass();
        });
      }
    } finally {
      // Drain any MutationRecords produced by our own DOM injections so we never re-trigger ourselves
      domSub?.takeRecords();
      isDecorating = false;
    }
  };

  const scheduleDecoratePass = () => {
    if (rafId !== null || fallbackTimerId !== null) return;
    if (domHealthState.circuitBreakerTripped) return;
    if (!readScheduleRunsPreferences().enabled) return;

    if (typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        decorateSchedulesDom();
      });
    } else {
      fallbackTimerId = window.setTimeout(() => {
        fallbackTimerId = null;
        decorateSchedulesDom();
      }, 16);
    }
  };

  const connectObserverIfEnabled = () => {
    if (!document.body) return;
    if (!readScheduleRunsPreferences().enabled) {
      domSub?.unsubscribe();
      domSub = null;
      domHealthState.observerConnected = false;
      return;
    }
    if (domHealthState.circuitBreakerTripped) {
      return;
    }
    if (!domSub) {
      domSub = subscribeDomMutations(
        "schedule-runs",
        (ctx) => {
          if (isDecorating) return;
          if (
            !ctx.fromVisibilityCatchup &&
            !ctx.truncated &&
            ctx.records.length > 0 &&
            isSelfInjectedMutationBatch(ctx.records as unknown as MutationRecord[])
          ) {
            domHealthState.ignoredSelfMutationBatches += 1;
            return;
          }
          scheduleDecoratePass();
        },
        {
          doc: document,
          win: window,
          childListOnly: true,
          ignoreSelectors: '[data-testid="agent-timeline"],[data-testid="agent-composer"]',
          minIntervalMs: 150,
        },
      );
      domHealthState.observerConnected = true;
    }
  };

  globalCleanupInjectedScheduleNodes = () => {
    if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (fallbackTimerId !== null) {
      window.clearTimeout(fallbackTimerId);
      fallbackTimerId = null;
    }
    domSub?.unsubscribe();
    domSub = null;
    domHealthState.observerConnected = false;
    removeInjectedScheduleNodes();
  };

  globalReconnectAndRefreshEnhancer = () => {
    connectObserverIfEnabled();
    void refreshScheduleCache(client, true).then(() => {
      scheduleDecoratePass();
    });
    scheduleDecoratePass();
  };

  globalApplySchedulesFilter = (query: string, facet?: ScheduleFilterFacet) => {
    activeSchedulesFilterQuery = query;
    if (facet) {
      activeSchedulesFilterFacet = facet;
    }
    const inp = document.getElementById(
      "paseo-finder-schedules-filter-input",
    ) as HTMLInputElement | null;
    if (inp && inp.value !== query) {
      inp.value = query;
    }
    decorateSchedulesDom();
  };

  const isEditableTarget = (target: EventTarget | null): boolean => {
    const el = target as HTMLElement | null;
    if (!el || typeof el.tagName !== "string") return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    if (el.isContentEditable) return true;
    return Boolean(el.closest?.('[contenteditable="true"], .monaco-editor, .cm-editor, .xterm'));
  };

  const onGlobalShortcut = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "h") {
      e.preventDefault();
      e.stopPropagation();
      void openDrawer(null);
      return;
    }
    const onSchedulesPage =
      (window.location?.pathname ?? "").toLowerCase().includes("/schedules") &&
      !activeDrawerCleanup;
    if (!onSchedulesPage) return;

    const filterInput = document.getElementById(
      "paseo-finder-schedules-filter-input",
    ) as HTMLInputElement | null;
    if (!filterInput || !filterInput.isConnected) return;

    const isFindShortcut =
      e.key.toLowerCase() === "f" &&
      !e.altKey &&
      !e.shiftKey &&
      (isMacHostPlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
    const isSlashShortcut =
      e.key === "/" &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !isEditableTarget(e.target);

    if (isFindShortcut || isSlashShortcut) {
      e.preventDefault();
      e.stopPropagation();
      filterInput.focus();
      filterInput.select();
    }
  };
  window.addEventListener("keydown", onGlobalShortcut, true);

  // Expose runtime observability & programmatic control bridge (`能读 / 能试 / 能调`)
  const winAny = window as unknown as Record<string, unknown>;
  winAny.__paseoFinderScheduleRuns = {
    status: () => getScheduleRunsDomHealthSnapshot(),
    setFilter: (query: string, facet?: ScheduleFilterFacet) => {
      globalApplySchedulesFilter?.(query, facet);
      return getScheduleRunsDomHealthSnapshot();
    },
    clearFilter: () => {
      globalApplySchedulesFilter?.("", "all");
      return getScheduleRunsDomHealthSnapshot();
    },
    openDrawer: (scheduleId?: string | null) => openDrawer(scheduleId),
    navigate: (workspaceId: string, agentId?: string | null) =>
      navigateToPaseoWorkspace(workspaceId, agentId),
    selfTest: () => runScheduleRunsDomIdempotencySelfTest(),
    resetCircuitBreaker: () => resetScheduleRunsDomCircuitBreaker(),
  };

  connectObserverIfEnabled();
  scheduleDecoratePass();
  const interval = createVisibilityAwareInterval(
    "schedule-runs:dom-decorate",
    () => {
      decorateSchedulesDom();
    },
    3_000,
    {
      doc: document,
      win: window,
      shouldRun: () =>
        readScheduleRunsPreferences().enabled && !domHealthState.circuitBreakerTripped,
    },
  );
  const cachePollInterval = createVisibilityAwareInterval(
    "schedule-runs:cache-poll",
    () => {
      void refreshScheduleCache(client, false).then(() => scheduleDecoratePass());
    },
    30_000,
    {
      doc: document,
      win: window,
      catchUpOnVisible: false,
      shouldRun: () =>
        readScheduleRunsPreferences().enabled && !domHealthState.circuitBreakerTripped,
    },
  );
  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.hidden) {
      return;
    }
    if (readScheduleRunsPreferences().enabled && !domHealthState.circuitBreakerTripped) {
      void refreshScheduleCache(client, false).then(() => scheduleDecoratePass());
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  void refreshScheduleCache(client, true).then(() => scheduleDecoratePass());

  return () => {
    window.removeEventListener("keydown", onGlobalShortcut, true);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (fallbackTimerId !== null) {
      window.clearTimeout(fallbackTimerId);
      fallbackTimerId = null;
    }
    domSub?.unsubscribe();
    domSub = null;
    domHealthState.observerConnected = false;
    interval.stop();
    cachePollInterval.stop();
    if (activeDrawerCleanup) activeDrawerCleanup();
    cadenceMountedTrackerByDoc.delete(document as unknown as object);
    document
      .querySelectorAll(`[${LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR}]`)
      .forEach((el) => el.removeAttribute(LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR));
    document
      .querySelectorAll(
        `#${SCHEDULE_RUNS_COEXISTENCE_STYLE_ID}, [data-testid^="${SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}"], [data-testid^="${WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"]`,
      )
      .forEach((el) => el.remove());
    globalOpenScheduleRunsDrawer = null;
    globalReconnectAndRefreshEnhancer = null;
    globalCleanupInjectedScheduleNodes = null;
    globalApplySchedulesFilter = null;
    activeScheduleRunsClient = null;
    activeShowToast = null;
    delete (window as unknown as Record<string, unknown>).__paseoFinderScheduleRuns;
  };
}

function resolveRunSourceLabel(
  run: ScheduleRunEntry,
  copy: ScheduleRunsCopy,
): string {
  switch (classifyScheduleRunSource(run)) {
    case "active-workspace":
      return copy.activeWorkspaceBadge;
    case "archived-workspace":
      return copy.archivedBadge;
    case "state-snapshot":
      return copy.sourceSnapshotBadge;
    case "sidecar-run":
      return copy.sourceSidecarBadge;
    case "receipt":
      return copy.sourceReceiptBadge;
    case "no-workspace":
      return copy.sourceNoSessionBadge;
  }
}

function isWorkspaceLoadedActiveInSessionStore(
  rawWorkspaceId: string | null | undefined,
  win?: Window | null,
): boolean {
  if (!rawWorkspaceId) return false;
  const cleanId = parseWorkspaceIdAndServerHint(rawWorkspaceId).workspaceId;
  if (!cleanId) return false;
  const store = findSessionStore(win);
  const sessions = store?.getState?.()?.sessions;
  if (!sessions) return false;
  for (const sess of Object.values(sessions)) {
    const wsMap = (sess as { workspaces?: Map<string, { archivedAt?: string | null }> } | undefined)
      ?.workspaces;
    if (!wsMap || typeof wsMap.get !== "function") continue;
    const hit = wsMap.get(cleanId);
    if (hit && !hit.archivedAt) {
      return true;
    }
  }
  return false;
}

interface ExpandedRunPreviewState {
  timelineEntries: Array<{ role: string; text: string; timestamp: string | null }>;
  resolutionSource: string | null;
  artifactReport: string | null;
  artifactMetrics: ScheduleRunArtifactMetric[];
  artifactFiles: ScheduleRunArtifactFile[];
  substantiveSummary: string | null;
  linkedWorkspaceId: string | null;
  linkedAgentId: string | null;
  linkedConversationId: string | null;
  rawOutput: string;
  rawError: string | null;
}

function triggerPostOpenTimelineReconcile(
  workspaceId: string | null | undefined,
  agentId: string | null | undefined,
): void {
  if (!agentId || typeof window === "undefined") return;
  if (!readScheduleRunsPreferences().autoReconcileTimeline) return;
  const winAny = window as unknown as {
    setTimeout?: typeof setTimeout;
    __paseoFinderTimelineHistoryShield?: {
      reconcileAgentNow?: (aid?: string, wid?: string) => Promise<number>;
    };
  };
  const scheduleTimer =
    typeof winAny.setTimeout === "function" ? winAny.setTimeout.bind(window) : setTimeout;
  scheduleTimer(() => {
    try {
      void winAny.__paseoFinderTimelineHistoryShield?.reconcileAgentNow?.(
        agentId,
        workspaceId ?? undefined,
      );
    } catch {
      // Best-effort post-unarchive timeline heal
    }
  }, 280);
}

function createArtifactFilePillsRow(
  runId: string,
  files: ReadonlyArray<ScheduleRunArtifactFile>,
  scheduleCwd: string,
  client: ScheduleRunsWebClient,
  theme: PaseoThemeTokens,
  copy: ScheduleRunsCopy,
  showToast?: (msg: string) => void,
): HTMLElement {
  const row = document.createElement("div");
  row.setAttribute("data-testid", `schedule-run-files-${runId}`);
  Object.assign(row.style, {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
  });
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("data-testid", `schedule-run-file-${runId}-${i}`);
    btn.textContent = file.label;
    btn.title = file.path;
    Object.assign(btn.style, {
      background: theme.surface2,
      border: `1px solid ${theme.border}`,
      color: theme.foreground,
      borderRadius: "6px",
      padding: "3px 8px",
      fontSize: "11px",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      cursor: "pointer",
      maxWidth: "240px",
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
    });
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const target = ev.altKey ? "finder-reveal" : "system-default";
      void client
        .call(openFileTargetRpc, {
          workspaceRoot: scheduleCwd || undefined,
          path: file.path,
          target,
        })
        .then((res) => {
          if (!res.ok) {
            showToast?.(`${copy.openFileFailedPrefix}: ${res.message}`);
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          showToast?.(`${copy.openFileFailedPrefix}: ${msg}`);
        });
    });
    row.appendChild(btn);
  }
  return row;
}

function createArtifactMetricsRow(
  runId: string,
  metrics: ReadonlyArray<ScheduleRunArtifactMetric>,
  theme: PaseoThemeTokens,
): HTMLElement {
  const row = document.createElement("div");
  row.setAttribute("data-testid", `schedule-run-metrics-${runId}`);
  Object.assign(row.style, {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
  });
  for (const m of metrics) {
    const chip = document.createElement("span");
    chip.textContent = `${m.label}: ${m.value}`;
    Object.assign(chip.style, {
      fontSize: "11px",
      color: theme.foregroundMuted,
      backgroundColor: theme.surface2,
      border: `1px solid ${theme.border}`,
      borderRadius: "6px",
      padding: "2px 7px",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
    });
    row.appendChild(chip);
  }
  return row;
}

function buildRunCardElement(
  run: ScheduleRunEntry,
  copy: ScheduleRunsCopy,
  client: ScheduleRunsWebClient,
  theme: PaseoThemeTokens,
  expandedRunPreviews: Map<string, ExpandedRunPreviewState>,
  scheduleCwd: string,
  showToast?: (msg: string) => void,
  closeDrawer?: () => void,
): HTMLElement {
  const card = document.createElement("div");
  card.setAttribute("data-testid", `schedule-run-card-${run.id}`);
  Object.assign(card.style, {
    background: theme.surface1,
    border: `1px solid ${theme.border}`,
    borderRadius: "8px",
    padding: "12px 14px",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  });

  const topRow = document.createElement("div");
  Object.assign(topRow.style, {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "10px",
    flexWrap: "wrap",
  });

  const leftInfo = document.createElement("div");
  Object.assign(leftInfo.style, {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minWidth: "0",
    flex: "1",
  });

  const statusBadge = document.createElement("span");
  const isOk = run.status === "succeeded";
  const isFail = run.status === "failed";
  statusBadge.textContent = isOk ? "•" : isFail ? "!" : "·";
  Object.assign(statusBadge.style, {
    width: "20px",
    height: "20px",
    borderRadius: "999px",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: "11px",
    fontWeight: "700",
    backgroundColor: theme.surface2,
    border: `1px solid ${theme.borderAccent}`,
    color: isOk ? theme.statusSuccess : isFail ? theme.statusDanger : theme.statusDotRunning,
    flexShrink: "0",
  });
  leftInfo.appendChild(statusBadge);

  const openTargetWorkspaceId = run.workspaceId ?? run.linkedWorkspaceId ?? null;
  const openTargetAgentId = run.agentId ?? run.linkedAgentId ?? null;
  const isLinkedSessionOnly = !run.workspaceId && Boolean(run.linkedWorkspaceId);

  const runTitle = document.createElement("span");
  runTitle.textContent =
    run.workspaceName || `${run.scheduleName} · #${run.id.slice(0, 8)}`;
  Object.assign(runTitle.style, {
    fontSize: "13px",
    fontWeight: "600",
    color: theme.foreground,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    cursor: openTargetWorkspaceId ? "pointer" : "default",
  });
  leftInfo.appendChild(runTitle);
  topRow.appendChild(leftInfo);

  const rightBtns = document.createElement("div");
  Object.assign(rightBtns.style, {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  });

  const errorBanner = document.createElement("div");
  errorBanner.setAttribute("data-testid", `schedule-run-error-${run.id}`);
  Object.assign(errorBanner.style, {
    display: "none",
    fontSize: "12px",
    lineHeight: "1.45",
    color: theme.statusDanger,
    backgroundColor: theme.surface0,
    border: `1px solid ${theme.statusDanger}`,
    borderRadius: "6px",
    padding: "7px 10px",
  });

  const hasCollapsedPreviewText = Boolean(
    run.error || run.artifactSummary || run.output || run.outputPreview,
  );
  const outBox = hasCollapsedPreviewText ? document.createElement("div") : null;
  if (outBox) {
    outBox.setAttribute("data-testid", `schedule-run-output-${run.id}`);
    Object.assign(outBox.style, {
      fontSize: "12px",
      lineHeight: "1.5",
      color: run.error ? theme.statusDanger : theme.foregroundMuted,
      backgroundColor: theme.surface0,
      border: `1px solid ${theme.borderAccent}`,
      borderRadius: "6px",
      padding: "8px 10px",
      overflow: "hidden",
      textOverflow: "ellipsis",
    });
  }

  const collapsedMetricsRow =
    run.artifactMetrics && run.artifactMetrics.length > 0
      ? createArtifactMetricsRow(run.id, run.artifactMetrics, theme)
      : null;
  const collapsedFilesRow =
    run.artifactFiles && run.artifactFiles.length > 0
      ? createArtifactFilePillsRow(
          run.id,
          run.artifactFiles.slice(0, 4),
          scheduleCwd,
          client,
          theme,
          copy,
          showToast,
        )
      : null;

  const timelineSlot = document.createElement("div");
  timelineSlot.setAttribute("data-testid", `schedule-run-timeline-${run.id}`);
  Object.assign(timelineSlot.style, {
    display: "none",
    flexDirection: "column",
    gap: "8px",
    marginTop: "4px",
    paddingTop: "8px",
    borderTop: `1px solid ${theme.borderAccent}`,
  });

  const previewBtn = document.createElement("button");
  previewBtn.type = "button";
  previewBtn.setAttribute("data-testid", `schedule-run-preview-${run.id}`);
  Object.assign(previewBtn.style, {
    background: theme.surface2,
    border: `1px solid ${theme.border}`,
    color: theme.foregroundMuted,
    borderRadius: "6px",
    padding: "4px 9px",
    fontSize: "11px",
    cursor: "pointer",
  });

  const syncInlineTimelineView = () => {
    const preview = expandedRunPreviews.get(run.id);
    const expanded = Boolean(preview);
    previewBtn.textContent = expanded
      ? copy.hideTimelineBtn
      : copy.previewTimelineBtn;

    const hasChat = Boolean(preview && preview.timelineEntries.length > 0);
    const hasArtifactReport = Boolean(preview?.artifactReport);
    const hasArtifactFiles = Boolean(preview && preview.artifactFiles.length > 0);
    const hasArtifactMetrics = Boolean(preview && preview.artifactMetrics.length > 0);

    // Avoid duplicating identical output text in both `outBox` and `timelineSlot`
    const outputDupedInChat =
      expanded && preview
        ? isOutputAlreadyInTranscript(run.error || run.output, preview.timelineEntries)
        : false;
    const hideOutBox =
      expanded &&
      Boolean(
        outputDupedInChat ||
          (hasArtifactReport && (run.outputQuality === "stub" || run.outputQuality === "empty")) ||
          (hasChat && run.outputQuality === "writeback-only"),
      );

    if (outBox) {
      outBox.style.display = hideOutBox ? "none" : "block";
      const preferredCollapsedText =
        run.error ||
        (run.outputQuality === "writeback-only" && run.artifactSummary
          ? run.artifactSummary
          : run.outputPreview);
      const preferredExpandedText =
        preview?.rawError ||
        run.error ||
        (run.outputQuality === "writeback-only" && preview?.substantiveSummary
          ? preview.substantiveSummary
          : preview?.rawOutput || run.output || run.artifactSummary || run.outputPreview);
      outBox.textContent = expanded ? preferredExpandedText : preferredCollapsedText;
      outBox.style.whiteSpace = expanded ? "pre-wrap" : "nowrap";
    }
    if (collapsedMetricsRow) {
      collapsedMetricsRow.style.display = expanded && hasArtifactMetrics ? "none" : "flex";
    }
    if (collapsedFilesRow) {
      collapsedFilesRow.style.display = expanded && hasArtifactFiles ? "none" : "flex";
    }

    timelineSlot.innerHTML = "";
    if (!expanded || !preview) {
      timelineSlot.style.display = "none";
      return;
    }
    timelineSlot.style.display = "flex";

    // 1. Structured Cadence Artifact Card (metrics + report + clickable file links)
    if (hasArtifactReport || hasArtifactFiles || hasArtifactMetrics) {
      const artifactBox = document.createElement("div");
      artifactBox.setAttribute("data-testid", `schedule-run-artifact-${run.id}`);
      Object.assign(artifactBox.style, {
        backgroundColor: theme.surface0,
        border: `1px solid ${theme.border}`,
        borderRadius: "6px",
        padding: "10px 12px",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      });

      const artHeader = document.createElement("div");
      Object.assign(artHeader.style, {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "8px",
      });
      const artTitle = document.createElement("span");
      artTitle.textContent = copy.reportHeading;
      Object.assign(artTitle.style, {
        fontSize: "10px",
        fontWeight: "700",
        letterSpacing: "0.04em",
        textTransform: "uppercase",
        color: theme.foregroundMuted,
      });
      artHeader.appendChild(artTitle);

      let reportPre: HTMLPreElement | null = null;
      if (hasArtifactReport) {
        let reportOpen = !hasChat;
        reportPre = document.createElement("pre");
        reportPre.setAttribute("data-testid", `schedule-run-report-${run.id}`);
        reportPre.textContent = preview.artifactReport ?? "";
        Object.assign(reportPre.style, {
          margin: "0",
          fontSize: "12px",
          lineHeight: "1.5",
          color: theme.foreground,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: "320px",
          overflowY: "auto",
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
          display: reportOpen ? "block" : "none",
        });
        if (hasChat) {
          const toggleReportBtn = document.createElement("button");
          toggleReportBtn.type = "button";
          toggleReportBtn.textContent = copy.showReportBtn;
          Object.assign(toggleReportBtn.style, {
            background: "transparent",
            border: "none",
            color: theme.foregroundMuted,
            fontSize: "11px",
            cursor: "pointer",
            padding: "0",
          });
          toggleReportBtn.addEventListener("click", () => {
            reportOpen = !reportOpen;
            if (reportPre) reportPre.style.display = reportOpen ? "block" : "none";
            toggleReportBtn.textContent = reportOpen ? copy.hideReportBtn : copy.showReportBtn;
          });
          artHeader.appendChild(toggleReportBtn);
        }
      }
      artifactBox.appendChild(artHeader);

      if (hasArtifactMetrics) {
        artifactBox.appendChild(createArtifactMetricsRow(run.id, preview.artifactMetrics, theme));
      }
      if (hasArtifactFiles) {
        artifactBox.appendChild(
          createArtifactFilePillsRow(
            run.id,
            preview.artifactFiles,
            scheduleCwd,
            client,
            theme,
            copy,
            showToast,
          ),
        );
      }
      if (reportPre) {
        artifactBox.appendChild(reportPre);
      }
      timelineSlot.appendChild(artifactBox);
    }

    // 2. Conversation Timeline Messages (never synthesize a duplicate stub bubble!)
    if (hasChat) {
      const hasSubstantiveAssistant = preview.timelineEntries.some(
        (m) => m.role === "assistant" && !isWritebackOnlyText(m.text),
      );
      for (const msg of preview.timelineEntries) {
        const isTrailingWriteback =
          hasSubstantiveAssistant && msg.role === "assistant" && isWritebackOnlyText(msg.text);
        const bubble = document.createElement("div");
        Object.assign(bubble.style, {
          backgroundColor: theme.surface0,
          border: `1px solid ${theme.borderAccent}`,
          borderRadius: "6px",
          padding: "8px 10px",
          fontSize: "12px",
          lineHeight: "1.5",
          color: theme.foreground,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: "260px",
          overflowY: "auto",
          opacity: isTrailingWriteback ? "0.72" : "1",
        });
        const roleHeader = document.createElement("div");
        Object.assign(roleHeader.style, {
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          marginBottom: "4px",
        });
        const roleLabel = document.createElement("span");
        roleLabel.textContent = `${msg.role.toUpperCase()}${
          msg.timestamp ? ` · ${formatShortTimestamp(msg.timestamp)}` : ""
        }`;
        Object.assign(roleLabel.style, {
          fontSize: "10px",
          fontWeight: "700",
          color: msg.role === "user" ? theme.statusDotRunning : theme.statusSuccess,
        });
        roleHeader.appendChild(roleLabel);

        const body = document.createElement("div");
        const isLongUserPrompt = msg.role === "user" && msg.text.length > 300;
        if (isLongUserPrompt) {
          let promptOpen = false;
          const shortText = `${msg.text.slice(0, 260).trimEnd()}…`;
          body.textContent = shortText;
          const togglePrompt = document.createElement("button");
          togglePrompt.type = "button";
          togglePrompt.textContent = copy.showPromptBtn;
          Object.assign(togglePrompt.style, {
            background: "transparent",
            border: "none",
            color: theme.foregroundMuted,
            fontSize: "11px",
            cursor: "pointer",
            padding: "0",
          });
          togglePrompt.addEventListener("click", () => {
            promptOpen = !promptOpen;
            body.textContent = promptOpen ? msg.text : shortText;
            togglePrompt.textContent = promptOpen ? copy.hidePromptBtn : copy.showPromptBtn;
          });
          roleHeader.appendChild(togglePrompt);
        } else {
          body.textContent = msg.text;
        }
        bubble.appendChild(roleHeader);
        bubble.appendChild(body);
        timelineSlot.appendChild(bubble);
      }
    } else if (!hasArtifactReport && !hasArtifactFiles) {
      // No transcript and no disk artifact: expand outBox in-place and show one concise muted note
      const note = document.createElement("div");
      note.setAttribute("data-testid", `schedule-run-empty-note-${run.id}`);
      note.textContent = copy.noChatTranscriptNote;
      Object.assign(note.style, {
        fontSize: "11px",
        color: theme.foregroundMuted,
        padding: "2px 2px",
      });
      timelineSlot.appendChild(note);
    }
  };

  previewBtn.addEventListener("click", async () => {
    if (expandedRunPreviews.has(run.id)) {
      expandedRunPreviews.delete(run.id);
      syncInlineTimelineView();
      return;
    }
    previewBtn.disabled = true;
    previewBtn.textContent = copy.loadingPreviewBtn;
    try {
      const res = await client.call(openScheduleRunSessionRpc, {
        action: "preview-timeline",
        scheduleId: run.scheduleId,
        runId: run.id,
        workspaceId: openTargetWorkspaceId ?? undefined,
        agentId: openTargetAgentId ?? undefined,
        dryRun: true,
      });
      expandedRunPreviews.set(run.id, {
        timelineEntries: res.timelineEntries,
        resolutionSource: res.resolutionSource ?? null,
        artifactReport: res.artifactReport ?? null,
        artifactMetrics: res.artifactMetrics ?? run.artifactMetrics ?? [],
        artifactFiles:
          res.artifactFiles && res.artifactFiles.length > 0
            ? res.artifactFiles
            : (run.artifactFiles ?? []),
        substantiveSummary: res.substantiveSummary ?? run.artifactSummary ?? null,
        linkedWorkspaceId: res.linkedWorkspaceId ?? run.linkedWorkspaceId ?? null,
        linkedAgentId: res.linkedAgentId ?? run.linkedAgentId ?? null,
        linkedConversationId: res.linkedConversationId ?? run.linkedConversationId ?? null,
        rawOutput: res.output || run.output,
        rawError: res.error ?? run.error,
      });
      syncInlineTimelineView();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorBanner.textContent = msg;
      errorBanner.style.display = "block";
      previewBtn.textContent = copy.previewTimelineBtn;
    } finally {
      previewBtn.disabled = false;
    }
  });
  rightBtns.appendChild(previewBtn);

  let triggerOpenRun: (() => Promise<void>) | null = null;
  if (openTargetWorkspaceId) {
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.setAttribute(
      "data-testid",
      isLinkedSessionOnly
        ? `schedule-run-open-linked-${run.id}`
        : `schedule-run-open-${run.id}`,
    );
    const defaultOpenLabel = isLinkedSessionOnly
      ? copy.openLinkedSessionBtn
      : copy.openConversationBtn;
    openBtn.textContent = defaultOpenLabel;
    Object.assign(openBtn.style, {
      background: theme.primary,
      border: `1px solid ${theme.primary}`,
      color: theme.primaryForeground,
      borderRadius: "6px",
      padding: "4px 10px",
      fontSize: "11px",
      fontWeight: "600",
      cursor: "pointer",
    });

    triggerOpenRun = async () => {
      if (openBtn.disabled) return;
      errorBanner.style.display = "none";

      // 0ms fast path: if workspace is already loaded & active (not archived) in Paseo's live session store,
      // navigate immediately and schedule post-open timeline reconciliation if enabled.
      if (
        openTargetWorkspaceId &&
        !run.isArchived &&
        !isLinkedSessionOnly &&
        isWorkspaceLoadedActiveInSessionStore(
          openTargetWorkspaceId,
          typeof window !== "undefined" ? window : null,
        )
      ) {
        closeDrawer?.();
        const receipt = navigateToPaseoWorkspace(openTargetWorkspaceId, openTargetAgentId);
        triggerPostOpenTimelineReconcile(openTargetWorkspaceId, openTargetAgentId);
        if (!receipt.ok && receipt.error) {
          showToast?.(`${copy.openFailedPrefix}: ${receipt.error}`);
        }
        return;
      }

      openBtn.disabled = true;
      openBtn.textContent = run.isArchived
        ? copy.restoringConversationBtn
        : copy.openingConversationBtn;
      showToast?.(copy.openingConversationToast);
      try {
        const res = await client.call(openScheduleRunSessionRpc, {
          action: "open-run",
          scheduleId: run.scheduleId,
          runId: run.id,
          workspaceId: openTargetWorkspaceId,
          agentId: openTargetAgentId ?? undefined,
          includeTimeline: false,
          dryRun: false,
        });
        if (!res.ok) {
          const reason = res.error || res.message || copy.openFailedPrefix;
          errorBanner.textContent = `${copy.openFailedPrefix}: ${reason}`;
          errorBanner.style.display = "block";
          showToast?.(`${copy.openFailedPrefix}: ${reason}`);
          if (res.timelineEntries.length > 0 || res.artifactReport) {
            expandedRunPreviews.set(run.id, {
              timelineEntries: res.timelineEntries,
              resolutionSource: res.resolutionSource ?? null,
              artifactReport: res.artifactReport ?? null,
              artifactMetrics: res.artifactMetrics ?? run.artifactMetrics ?? [],
              artifactFiles: res.artifactFiles ?? run.artifactFiles ?? [],
              substantiveSummary: res.substantiveSummary ?? run.artifactSummary ?? null,
              linkedWorkspaceId: res.linkedWorkspaceId ?? run.linkedWorkspaceId ?? null,
              linkedAgentId: res.linkedAgentId ?? run.linkedAgentId ?? null,
              linkedConversationId: res.linkedConversationId ?? run.linkedConversationId ?? null,
              rawOutput: res.output || run.output,
              rawError: res.error ?? run.error,
            });
            syncInlineTimelineView();
          }
          return;
        }
        const targetWs = res.workspaceId ?? openTargetWorkspaceId;
        const targetAid = res.agentId ?? openTargetAgentId;
        if (targetWs) {
          closeDrawer?.();
          const receipt = navigateToPaseoWorkspace(targetWs, targetAid);
          triggerPostOpenTimelineReconcile(targetWs, targetAid);
          if (!receipt.ok && receipt.error) {
            showToast?.(`${copy.openFailedPrefix}: ${receipt.error}`);
          }
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        errorBanner.textContent = `${copy.openFailedPrefix}: ${reason}`;
        errorBanner.style.display = "block";
        showToast?.(`${copy.openFailedPrefix}: ${reason}`);
      } finally {
        openBtn.disabled = false;
        openBtn.textContent = defaultOpenLabel;
      }
    };

    openBtn.addEventListener("click", () => {
      void triggerOpenRun?.();
    });
    runTitle.addEventListener("click", () => {
      void triggerOpenRun?.();
    });
    rightBtns.appendChild(openBtn);
  }

  topRow.appendChild(rightBtns);
  card.appendChild(topRow);

  // Sub-metadata line + optional folded markers chip
  const subRow = document.createElement("div");
  subRow.setAttribute("data-testid", `schedule-run-meta-${run.id}`);
  Object.assign(subRow.style, {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    flexWrap: "wrap",
    fontSize: "11px",
    color: theme.foregroundMuted,
  });
  const sourceLabel = resolveRunSourceLabel(run, copy);
  const metaTextSpan = document.createElement("span");
  metaTextSpan.textContent = `${formatShortTimestamp(run.startedAt)} (${formatRelativeIso(
    run.startedAt,
  )}) · ${run.durationFormatted} · ${run.workspaceId ?? "-"} · ${sourceLabel}`;
  subRow.appendChild(metaTextSpan);

  let foldedBox: HTMLElement | null = null;
  if (run.foldedMarkers && run.foldedMarkers.length > 0) {
    const markerBtn = document.createElement("button");
    markerBtn.type = "button";
    markerBtn.setAttribute("data-testid", `schedule-run-folded-${run.id}`);
    markerBtn.textContent = `+${run.foldedMarkers.length} ${copy.foldedMarkersSuffix}`;
    Object.assign(markerBtn.style, {
      background: theme.surface2,
      border: `1px solid ${theme.border}`,
      color: theme.foregroundMuted,
      borderRadius: "999px",
      padding: "1px 7px",
      fontSize: "10px",
      cursor: "pointer",
    });
    foldedBox = document.createElement("div");
    foldedBox.setAttribute("data-testid", `schedule-run-folded-list-${run.id}`);
    Object.assign(foldedBox.style, {
      display: "none",
      flexDirection: "column",
      gap: "4px",
      padding: "6px 8px",
      borderRadius: "6px",
      backgroundColor: theme.surface0,
      border: `1px solid ${theme.border}`,
      fontSize: "11px",
      color: theme.foregroundMuted,
    });
    for (const m of run.foldedMarkers) {
      const mLine = document.createElement("div");
      mLine.textContent = `${m.kind} · ${formatShortTimestamp(m.timestamp)} · ${m.summary}`;
      foldedBox.appendChild(mLine);
    }
    markerBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!foldedBox) return;
      foldedBox.style.display = foldedBox.style.display === "none" ? "flex" : "none";
    });
    subRow.appendChild(markerBtn);
  }
  card.appendChild(subRow);
  if (foldedBox) {
    card.appendChild(foldedBox);
  }

  card.appendChild(errorBanner);
  if (outBox) {
    card.appendChild(outBox);
  }
  if (collapsedMetricsRow) {
    card.appendChild(collapsedMetricsRow);
  }
  if (collapsedFilesRow) {
    card.appendChild(collapsedFilesRow);
  }
  card.appendChild(timelineSlot);
  syncInlineTimelineView();

  return card;
}
