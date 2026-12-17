/**
 * Shared DOM identifier contract and coexistence helpers for Round-2 Wave-5 surfaces
 * (T-196): `session-lineage-web.ts`, `schedule-runs-web.ts`, and `quota-queue-guard-web.ts`.
 *
 * Every Wave-5 DOM id/testid prefix and coexistence stylesheet id lives here as a single
 * SSOT so client modules, E2E scripts, and unit tests share one constant per name (E1).
 *
 * Naming invariants:
 * - All new `data-testid` / `id` values preserve the `paseo-finder-` prefix so legacy
 *   `900c50c` inline mention scanning (`[data-testid^="paseo-finder-"]`) skips them.
 * - None of the new cadence badge prefixes start with `sidebar-workspace-cadence-badge-`,
 *   `workspace-header-cadence-badge-`, or `sidebar-`, so legacy prefix queries in `900c50c`
 *   never match or delete Wave-5 badges.
 */

import { escapeCssAttrValue } from "./subagents-tree-dom";

// ---------------------------------------------------------------------------
// E1: Wave-5 owned identifiers (never queried, removed, or cleared by 900c50c)
// ---------------------------------------------------------------------------

/** Referenced/System-Prompt session lineage bar mounted above composer/header. */
export const SESSION_LINEAGE_BAR_TESTID = "paseo-finder-session-lineage-v2-bar";
export const SESSION_LINEAGE_COEXISTENCE_STYLE_ID = "paseo-finder-session-lineage-coexistence-style";

/** Left-sidebar and workspace-header cadence badges (never match legacy prefixes). */
export const SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX = "paseo-finder-cadence-sidebar-badge-";
export const WORKSPACE_HEADER_CADENCE_BADGE_PREFIX = "paseo-finder-cadence-header-badge-";
export const SCHEDULE_RUNS_COEXISTENCE_STYLE_ID = "paseo-finder-schedule-runs-coexistence-style";

/** Quota-queue hold banner mounted above the queued-message composer track. */
export const QUOTA_QUEUE_BANNER_ID = "paseo-finder-quota-queue-v2-banner";
export const QUOTA_QUEUE_COEXISTENCE_STYLE_ID = "paseo-finder-quota-queue-coexistence-style";

/** E9: Collision-free inline chat pill attributes, CSS vars, and stylesheet IDs. */
export const COMMIT_PILL_V2_ATTR = "data-paseo-finder-commit-v2-pill";
export const COMMIT_PILL_V2_META_ATTR = "data-paseo-finder-commit-v2-meta";
export const COMMIT_PILL_V2_BOUND_ATTR = "data-paseo-finder-commit-v2-bound";
export const COMMIT_PILL_V2_CHECKED_ATTR = "data-paseo-finder-commit-v2-checked";
export const COMMIT_PILL_V2_DOT_VAR = "--paseo-finder-commit-v2-dot";
export const COMMIT_PILL_V2_STYLE_ID = "paseo-finder-commit-v2-pill-style";
export const COMMIT_PILL_V2_TESTID_PREFIX = "paseo-finder-commit-v2-pill-";

export const ENTITY_LINK_V2_STYLE_ID = "paseo-finder-entity-link-v2-style";
export const ENTITY_PILL_V2_CHECKED_ATTR = "data-paseo-finder-entity-v2-checked";
export const ENTITY_PILL_V2_DOT_VAR = "--paseo-finder-entity-v2-dot";

export const NOTION_PILL_V2_ATTR = "data-paseo-finder-notion-v2-pill";
export const NOTION_PILL_V2_META_ATTR = "data-paseo-finder-notion-v2-meta";
export const NOTION_PILL_V2_BOUND_ATTR = "data-paseo-finder-notion-v2-bound";
export const NOTION_PILL_V2_TESTID_PREFIX = "paseo-finder-notion-v2-pill-";

export const CADENCE_PILL_V2_ATTR = "data-paseo-finder-cadence-v2-pill";
export const CADENCE_PILL_V2_META_ATTR = "data-paseo-finder-cadence-v2-meta";
export const CADENCE_PILL_V2_BOUND_ATTR = "data-paseo-finder-cadence-v2-bound";
export const CADENCE_PILL_V2_TESTID_PREFIX = "paseo-finder-cadence-v2-pill-";

export const GITHUB_REPO_PILL_V2_ATTR = "data-paseo-finder-github-repo-v2-pill";
export const GITHUB_REPO_PILL_V2_META_ATTR = "data-paseo-finder-github-repo-v2-meta";
export const GITHUB_REPO_PILL_V2_BOUND_ATTR = "data-paseo-finder-github-repo-v2-bound";
export const GITHUB_REPO_PILL_V2_TESTID_PREFIX = "paseo-finder-github-repo-v2-pill-";

// ---------------------------------------------------------------------------
// Legacy reference constants (read-only for E3 CSS hide, skip-selectors, E8 sweep)
// NEVER pass these to setAttribute / element creation in the new client!
// ---------------------------------------------------------------------------

export const LEGACY_SESSION_LINEAGE_BAR_TESTID = "paseo-finder-session-lineage-bar";
export const LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX = "sidebar-workspace-cadence-badge-";
export const LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX = "workspace-header-cadence-badge-";
export const LEGACY_QUOTA_QUEUE_BANNER_ID = "paseo-finder-quota-queue-banner";
export const LEGACY_COMMIT_PILL_ATTR = "data-vec-commit-pill";
export const LEGACY_NOTION_PILL_ATTR = "data-vec-notion-pill";
export const LEGACY_CADENCE_PILL_ATTR = "data-vec-cadence-pill";
export const LEGACY_GITHUB_REPO_PILL_ATTR = "data-vec-github-repo-pill";

// ---------------------------------------------------------------------------
// E4: Flap recorder identifiers
// ---------------------------------------------------------------------------

export const SESSION_LINEAGE_FLAP_MODULE = "session-lineage";
export const SESSION_LINEAGE_BAR_FLAP_SURFACE = "lineage-bar";

export const SCHEDULE_RUNS_FLAP_MODULE = "schedule-runs";
export const SCHEDULE_RUNS_SIDEBAR_BADGE_FLAP_SURFACE = "sidebar-cadence-badge";
export const SCHEDULE_RUNS_HEADER_BADGE_FLAP_SURFACE = "header-cadence-badge";

export const QUOTA_QUEUE_FLAP_MODULE = "quota-queue-guard";
export const QUOTA_QUEUE_BANNER_FLAP_SURFACE = "hold-banner";

export const COMMIT_ORIGIN_FLAP_MODULE = "commit-origin";
export const COMMIT_ORIGIN_PILL_FLAP_SURFACE = "commit-pill";

export const ENTITY_LINK_FLAP_MODULE = "entity-link";
export const ENTITY_LINK_PILL_FLAP_SURFACE = "entity-pill";

export const LEGACY_COEXISTENCE_FOREIGN_REMOVE_DETAIL = "foreign-remove";

/** Per-node marker stamped on orphaned pre-Wave-5 (`51dd19be`) header cadence badges (E15 G1). */
export const LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR =
  "data-paseo-finder-cadence-header-upgrade-orphan";

// ---------------------------------------------------------------------------
// E3: CSS-only duplicate hiding (never mutates or removes legacy DOM nodes)
// ---------------------------------------------------------------------------

/**
 * Hides a duplicate legacy `[data-testid="paseo-finder-session-lineage-bar"]`
 * strictly while our Wave-5 lineage bar is mounted in the current window.
 */
export function buildSessionLineageCoexistenceCss(hasMountedBar: boolean): string {
  if (!hasMountedBar) return "";
  return `[data-testid="${LEGACY_SESSION_LINEAGE_BAR_TESTID}"]{display:none !important;}`;
}

export interface ScheduleRunsCoexistenceCssInput {
  mountedSidebarWorkspaceIds: readonly string[];
  hasMountedHeaderBadge: boolean;
  /** Per-node marked pre-Wave-5 (`51dd19be`) header cadence badge orphans (E15 G1). */
  hasMarkedHeaderOrphan?: boolean;
}

/**
 * Hides duplicate legacy sidebar cadence badges strictly for workspace rows where
 * Wave-5 has mounted its own badge, hides duplicate legacy header cadence badges
 * while Wave-5 has mounted its own header badge, and hides only individually marked
 * pre-Wave-5 header badge orphans so remote sessions keep their own legacy badge visible.
 *
 * Rows without a Wave-5 badge keep any legacy badge visible untouched.
 */
export function buildScheduleRunsCoexistenceCss(input: ScheduleRunsCoexistenceCssInput): string {
  const rules: string[] = [];
  const uniqueWs = Array.from(
    new Set(
      (input.mountedSidebarWorkspaceIds ?? [])
        .map((w) => String(w ?? "").trim())
        .filter(Boolean),
    ),
  ).sort();
  for (const ws of uniqueWs) {
    const escaped = escapeCssAttrValue(`${LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}${ws}`);
    rules.push(`[data-testid="${escaped}"]{display:none !important;}`);
  }
  if (input.hasMountedHeaderBadge) {
    rules.push(
      `[data-testid^="${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"]{display:none !important;}`,
    );
  }
  if (input.hasMarkedHeaderOrphan) {
    rules.push(
      `[data-testid^="${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"][${LEGACY_HEADER_CADENCE_UPGRADE_ORPHAN_ATTR}]{display:none !important;}`,
    );
  }
  return rules.join("\n");
}

export interface SharedChatPillAttributes {
  testId: string;
  role: string;
  tabIndex: number;
  title: string;
}

/**
 * E10 + E15 (G2): Ensures shared identification and accessibility attributes on a v2
 * chat pill before skipping an unchanged pass, without causing ping-pong with an older copy.
 *
 * - Missing `data-testid`, `role`, `tabindex`, or `title` are always restored (e.g. after
 *   the older copy stops/disposes and strips those shared attributes).
 * - If `title` was overwritten by an older copy (e.g. remote unattributed hover text),
 *   corrects it back to `expected.title` (legacy only writes `title` when its own isolated
 *   checked signature changes, so writing once converges with 0 idle rewrites).
 * - Writes only when the current attribute value actually differs.
 */
export function ensureSharedChatPillAttributes(
  code: {
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    setAttribute(name: string, value: string): void;
    tabIndex: number;
    title: string;
  },
  expected: SharedChatPillAttributes,
  legacyPillPresent: boolean,
): void {
  if (!code.hasAttribute("data-testid")) {
    code.setAttribute("data-testid", expected.testId);
  } else if (!legacyPillPresent && code.getAttribute("data-testid") !== expected.testId) {
    code.setAttribute("data-testid", expected.testId);
  }
  if (!code.hasAttribute("role")) {
    code.setAttribute("role", expected.role);
  } else if (!legacyPillPresent && code.getAttribute("role") !== expected.role) {
    code.setAttribute("role", expected.role);
  }
  if (!code.hasAttribute("tabindex")) {
    code.tabIndex = expected.tabIndex;
    if (!code.hasAttribute("tabindex")) {
      code.setAttribute("tabindex", String(expected.tabIndex));
    }
  } else if (!legacyPillPresent && code.getAttribute("tabindex") !== String(expected.tabIndex)) {
    code.tabIndex = expected.tabIndex;
    if (code.getAttribute("tabindex") !== String(expected.tabIndex)) {
      code.setAttribute("tabindex", String(expected.tabIndex));
    }
  }
  if (expected.title && code.title !== expected.title) {
    code.title = expected.title;
  }
}

/**
 * Hides a duplicate legacy `#paseo-finder-quota-queue-banner` strictly while our
 * Wave-5 hold banner is mounted.
 */
export function buildQuotaQueueCoexistenceCss(hasMountedBanner: boolean): string {
  if (!hasMountedBanner) return "";
  return `#${LEGACY_QUOTA_QUEUE_BANNER_ID}{display:none !important;}`;
}

// ---------------------------------------------------------------------------
// E8: Safe in-place upgrade detection (distinguishes 51dd19be from 900c50c)
// ---------------------------------------------------------------------------

export interface MinimalQuotaBannerElement {
  id?: string;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
  querySelector?(selector: string): unknown;
}

/**
 * Distinguishes a stopped pre-Wave-5 (`51dd19be` / `b2ed353`) quota-queue hold banner
 * from a live remote `900c50c` banner.
 *
 * `51dd19be` stamps `data-paseo-banner-sig` on the banner root and mounts `[data-role="actions"]`
 * and `[data-role="send-one"]` children (`client/quota-queue-guard-web.ts:518-563`).
 * `900c50c` (`legacy-900c50c/client/quota-queue-guard-web.ts:449-483`) mounts only
 * `[data-role="status"]` and `[data-role="check"]` with NO `data-paseo-banner-sig`,
 * NO `[data-role="actions"]`, and NO `[data-role="send-one"]`.
 *
 * Returns true ONLY when `51dd19be`-exclusive markers are present, so live `900c50c`
 * banners are NEVER deleted on startup.
 */
export function isStoppedPreWave5QuotaQueueBanner(
  el: MinimalQuotaBannerElement | null | undefined,
): boolean {
  if (!el) return false;
  const id = el.id ?? el.getAttribute?.("id") ?? "";
  if (id !== LEGACY_QUOTA_QUEUE_BANNER_ID) return false;
  if (el.hasAttribute?.("data-paseo-banner-sig")) return true;
  if (el.getAttribute?.("data-paseo-banner-sig")) return true;
  if (el.querySelector?.('[data-role="actions"], [data-role="send-one"]')) {
    return true;
  }
  return false;
}
