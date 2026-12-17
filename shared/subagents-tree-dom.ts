/**
 * Shared DOM identifier contract and coexistence helpers for `client/subagents-tree-web.ts` (T-196 Wave 5).
 *
 * Every node, stylesheet id, and marker attribute created by the left sidebar subagents
 * block, the composer pill bar, inline subagent chips, and callout controls lives here as a
 * single SSOT so client code, e2e scripts, and unit tests share one constant per name (E1).
 *
 * All new `data-testid` values preserve the `paseo-finder-` prefix so legacy `900c50c`
 * inline role-mention scanning (`[data-testid^="paseo-finder-"]`) continues to ignore our
 * plugin nodes, while never matching any exact selector or attribute that `900c50c` removes,
 * clears, or hides.
 */

// ---------------------------------------------------------------------------
// E1: Wave-5 owned identifiers (never queried, removed, or cleared by 900c50c)
// ---------------------------------------------------------------------------

/** Left sidebar "Subagents (N)" / Swarm block root container. */
export const SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID = "paseo-finder-subagents-tree-block";
export const SUBAGENTS_LEFT_SIDEBAR_TOGGLE_TESTID = "paseo-finder-subagents-tree-toggle";
export const SUBAGENTS_LEFT_SIDEBAR_HEADER_DOT_TESTID = "paseo-finder-subagents-tree-header-dot";
export const SUBAGENTS_LEFT_SIDEBAR_BOARD_BTN_TESTID = "paseo-finder-subagents-tree-board-btn";
export const SUBAGENTS_LEFT_SIDEBAR_ROOT_TESTID = "paseo-finder-subagents-tree-root";
export const SUBAGENTS_LEFT_SIDEBAR_ITEM_TESTID_PREFIX = "paseo-finder-subagents-tree-item-";
export const SUBAGENTS_LEFT_SIDEBAR_MORE_TESTID = "paseo-finder-subagents-tree-more";
export const SUBAGENTS_LEFT_SIDEBAR_LESS_TESTID = "paseo-finder-subagents-tree-less";
export const SUBAGENTS_LEFT_SIDEBAR_WS_ATTR = "data-paseo-finder-subagents-ws";

/** Composer penetrated subagents pill bar & controls. */
export const SUBAGENTS_COMPOSER_BAR_TESTID = "paseo-finder-subagents-composer-bar";
export const SUBAGENTS_COMPOSER_LINEAGE_ROW_TESTID = "paseo-finder-subagents-composer-lineage-row";
export const SUBAGENTS_COMPOSER_ROOT_CRUMB_TESTID = "paseo-finder-subagents-composer-crumb-root";
export const SUBAGENTS_COMPOSER_NODE_CRUMB_PREFIX = "paseo-finder-subagents-composer-crumb-";
export const SUBAGENTS_COMPOSER_STEP_UP_TESTID = "paseo-finder-subagents-composer-step-up";
export const SUBAGENTS_COMPOSER_PILLS_ROW_TESTID = "paseo-finder-subagents-composer-pills";
export const SUBAGENTS_COMPOSER_PILL_PREFIX = "paseo-finder-subagents-composer-pill-";
export const SUBAGENTS_COMPOSER_PILL_MODEL_TESTID = "paseo-finder-subagents-composer-pill-model";
export const SUBAGENTS_COMPOSER_PILL_MORE_TESTID = "paseo-finder-subagents-composer-pill-more";
export const SUBAGENTS_COMPOSER_BOARD_BTN_TESTID = "paseo-finder-subagents-composer-board-btn";
export const SUBAGENTS_COMPOSER_RESTORE_BTN_TESTID = "paseo-finder-subagents-composer-restore-btn";
export const SUBAGENTS_COMPOSER_ARCHIVE_BTN_TESTID = "paseo-finder-subagents-composer-archive-btn";
export const SUBAGENTS_COMPOSER_SIDEBAR_BTN_TESTID = "paseo-finder-subagents-composer-sidebar-btn";

/** Marker attribute used with our stylesheet to hide native L1 pill while our unified bar is mounted. */
export const SUBAGENTS_NATIVE_TRACK_SUPPRESS_ATTR = "data-paseo-finder-subagents-v2-suppressed";
export const SUBAGENTS_NATIVE_PILL_DONE_DOT_TESTID = "paseo-finder-subagents-v2-native-done-dot";

/** Inline tool-call badge subagent chip & metadata attributes (E6: isolates from 900c50c idle removal). */
export const SUBAGENTS_INLINE_CHIP_TESTID = "paseo-finder-subagents-v2-inline-chip";
export const SUBAGENTS_INLINE_NESTED_CHIP_PREFIX = "paseo-finder-subagents-v2-inline-nested-";
export const SUBAGENTS_INLINE_KIND_ATTR = "data-paseo-finder-subagents-v2-kind";
export const SUBAGENTS_INLINE_CID_ATTR = "data-paseo-finder-subagents-v2-cid";

/** Bottom parent-agent callout controls & marker attributes. */
export const SUBAGENTS_CALLOUT_OPEN_ROOT_TESTID = "paseo-finder-subagents-v2-callout-open-root";
export const SUBAGENTS_CALLOUT_PARENT_CID_ATTR = "data-paseo-finder-subagents-v2-parent-cid";
export const SUBAGENTS_CALLOUT_PARENT_AGENT_ATTR = "data-paseo-finder-subagents-v2-parent-agent";
export const SUBAGENTS_CALLOUT_WORKSPACE_ATTR = "data-paseo-finder-subagents-v2-workspace-id";
export const SUBAGENTS_BYPASS_INTERCEPT_ATTR = "data-paseo-finder-subagents-v2-bypass-intercept";

/** Dedicated stylesheet id for E3 CSS-only deduplication & native pill suppression. */
export const SUBAGENTS_TREE_COEXISTENCE_STYLE_ID = "paseo-finder-subagents-tree-coexistence-style";

// ---------------------------------------------------------------------------
// Legacy reference constants (read-only for E2 adjacency, E3 CSS hide, E8 stop sweep)
// NEVER pass these to setAttribute / element creation in the new client!
// ---------------------------------------------------------------------------

export const LEGACY_LEFT_SIDEBAR_BLOCK_TESTID = "paseo-finder-left-sidebar-subagents";
export const LEGACY_COMPOSER_BAR_TESTID = "paseo-finder-subagents-bar";
export const LEGACY_INLINE_CHIP_TESTID = "paseo-finder-inline-subagent-chip";
export const LEGACY_CALLOUT_OPEN_ROOT_TESTID = "paseo-finder-callout-open-root";
export const LEGACY_NATIVE_PILL_DONE_DOT_TESTID = "paseo-finder-native-pill-done-dot";
/** Per-node marker stamped on orphaned pre-Wave-5 (`51dd19be`) nodes found at upgrade time (E15 G1). */
export const SUBAGENTS_UPGRADE_ORPHAN_ATTR = "data-paseo-finder-subagents-upgrade-orphan";
export const LEGACY_SUPPRESSED_TRACK_ATTR = "data-vec-suppressed-by-unified-bar";

// ---------------------------------------------------------------------------
// E4: Flap recorder identifiers
// ---------------------------------------------------------------------------

export const SUBAGENTS_FLAP_MODULE = "subagents-tree";
export const SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE = "left-sidebar-block";
export const SUBAGENTS_COMPOSER_BAR_FLAP_SURFACE = "composer-pill-bar";
export const SUBAGENTS_FOREIGN_REMOVE_DETAIL = "foreign-remove";

export interface MinimalSiblingElement {
  parentElement: unknown;
  previousElementSibling: MinimalSiblingElement | null;
  className?: string;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
}

/**
 * E2 (No position fight): Returns true when `block` sits directly after `row`, or is
 * separated from `row` only by one or more legacy `[data-testid="paseo-finder-left-sidebar-subagents"]`
 * blocks inside the same parent element. The new copy accepts an old block between its row
 * and its own block and never removes or re-inserts its block for that reason.
 */
export function isLeftSidebarBlockAcceptableAfterRow(
  row: MinimalSiblingElement | null | undefined,
  block: MinimalSiblingElement | null | undefined,
): boolean {
  if (!row || !block || !row.parentElement || block.parentElement !== row.parentElement) {
    return false;
  }
  let cur: MinimalSiblingElement | null = block.previousElementSibling;
  let guard = 0;
  while (cur && guard < 16) {
    if (cur === row) return true;
    const tid = cur.getAttribute?.("data-testid") ?? "";
    if (tid === LEGACY_LEFT_SIDEBAR_BLOCK_TESTID) {
      cur = cur.previousElementSibling;
      guard += 1;
      continue;
    }
    return false;
  }
  return false;
}

/**
 * Escapes a string value for safe inclusion inside a double-quoted CSS attribute selector.
 */
export function escapeCssAttrValue(raw: string): string {
  return String(raw ?? "")
    .replace(/[\r\n\f\0]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

export interface SubagentsCoexistenceCssInput {
  mountedLeftSidebarWorkspaceIds: readonly string[];
  hasMountedComposerBar: boolean;
  /** True while any native subagents track header carries `SUBAGENTS_NATIVE_TRACK_SUPPRESS_ATTR="1"` (prevents F8 flash on Clear). */
  hasSuppressedNativeTrack?: boolean;
  hasMountedInlineChips?: boolean;
  /** True while Wave-5 native pill done dot is mounted (prevents F1 double green dots). */
  hasMountedNativeDoneDot?: boolean;
  /** True while Wave-5 parent-callout open-root button is mounted (prevents F7 duplicate button). */
  hasMountedCalloutOpenRoot?: boolean;
  /** Per-node marked pre-Wave-5 (`51dd19be`) upgrade orphans (E15 G1: hides ONLY marked nodes). */
  hasMarkedLegacyInlineChips?: boolean;
  hasMarkedLegacyCalloutOpenRoot?: boolean;
  hasMarkedLegacyNativeDoneDot?: boolean;
}

/**
 * E3 (No doubles): Builds the stylesheet text that hides duplicate legacy `900c50c`
 * blocks strictly on rows/surfaces where the new copy renders its own UI, without ever
 * mutating or removing any DOM node owned by the old copy.
 *
 * Legacy blocks on workspaces NOT in `mountedLeftSidebarWorkspaceIds` remain visible.
 */
export function buildSubagentsCoexistenceCss(input: SubagentsCoexistenceCssInput): string {
  const rules: string[] = [];

  const uniqueWs = Array.from(
    new Set(
      (input.mountedLeftSidebarWorkspaceIds ?? [])
        .map((w) => String(w ?? "").trim())
        .filter(Boolean),
    ),
  ).sort();

  for (const ws of uniqueWs) {
    const escaped = escapeCssAttrValue(ws);
    rules.push(
      `[data-testid="${LEGACY_LEFT_SIDEBAR_BLOCK_TESTID}"][data-workspace-id="${escaped}"]{display:none !important;}`,
    );
  }

  if (input.hasMountedComposerBar) {
    rules.push(`[data-testid="${LEGACY_COMPOSER_BAR_TESTID}"]{display:none !important;}`);
  }

  if (input.hasMountedComposerBar || input.hasSuppressedNativeTrack) {
    rules.push(`[${SUBAGENTS_NATIVE_TRACK_SUPPRESS_ATTR}="1"]{display:none !important;}`);
  }

  if (input.hasMountedInlineChips) {
    rules.push(
      `[data-testid="tool-call-badge"]:has([data-testid="${SUBAGENTS_INLINE_CHIP_TESTID}"]) [data-testid="${LEGACY_INLINE_CHIP_TESTID}"]{display:none !important;}`,
    );
  }
  if (input.hasMarkedLegacyInlineChips) {
    rules.push(
      `[data-testid="${LEGACY_INLINE_CHIP_TESTID}"][${SUBAGENTS_UPGRADE_ORPHAN_ATTR}]{display:none !important;}`,
    );
  }

  if (input.hasMountedNativeDoneDot) {
    rules.push(
      `[data-testid="subagents-track-header"]:has([data-testid="${SUBAGENTS_NATIVE_PILL_DONE_DOT_TESTID}"]) [data-testid="${LEGACY_NATIVE_PILL_DONE_DOT_TESTID}"]{display:none !important;}`,
    );
  }
  if (input.hasMarkedLegacyNativeDoneDot) {
    rules.push(
      `[data-testid="${LEGACY_NATIVE_PILL_DONE_DOT_TESTID}"][${SUBAGENTS_UPGRADE_ORPHAN_ATTR}]{display:none !important;}`,
    );
  }

  if (input.hasMountedCalloutOpenRoot) {
    rules.push(
      `[data-testid="parent-agent-callout"]:has([data-testid="${SUBAGENTS_CALLOUT_OPEN_ROOT_TESTID}"]) [data-testid="${LEGACY_CALLOUT_OPEN_ROOT_TESTID}"]{display:none !important;}`,
    );
  }
  if (input.hasMarkedLegacyCalloutOpenRoot) {
    rules.push(
      `[data-testid="${LEGACY_CALLOUT_OPEN_ROOT_TESTID}"][${SUBAGENTS_UPGRADE_ORPHAN_ATTR}]{display:none !important;}`,
    );
  }

  return rules.join("\n");
}

/**
 * E8 (Upgrade in place from `51dd19be` / `b2ed353`):
 * Build `51dd19be` mounts left sidebar blocks with `class="pff-tree-block"`,
 * `data-paseo-finder-injected="true"`, and `data-tree-kind`, and does not remove them in
 * its frozen `dispose()`. Legacy `900c50c` sets NONE of those three markers.
 *
 * Returns true strictly for orphaned `51dd19be` blocks so Wave 5 removes them once on
 * startup without ever touching a live `900c50c` node (preserving E3).
 */
export function isStoppedPreWave5LeftSidebarBlock(
  el: Pick<MinimalSiblingElement, "className" | "getAttribute" | "hasAttribute"> | null | undefined,
): boolean {
  if (!el) return false;
  if (el.getAttribute?.("data-testid") !== LEGACY_LEFT_SIDEBAR_BLOCK_TESTID) return false;
  const cls = typeof el.className === "string" ? el.className : el.getAttribute?.("class") ?? "";
  if (cls.split(/\s+/).includes("pff-tree-block")) return true;
  if (el.getAttribute?.("data-paseo-finder-injected") === "true") return true;
  if (el.hasAttribute?.("data-tree-kind") || el.getAttribute?.("data-tree-kind") !== null) {
    return true;
  }
  return false;
}

/**
 * E8: Distinguishes an orphaned `51dd19be` composer bar (`data-render-sig` has 8 colon-separated
 * fields including `swarmMeta?.phase`) from a live `900c50c` composer bar (7 colon-separated
 * fields). Never matches a `900c50c` bar.
 */
export function isStoppedPreWave5ComposerBar(
  el: Pick<MinimalSiblingElement, "getAttribute"> | null | undefined,
): boolean {
  if (!el) return false;
  if (el.getAttribute?.("data-testid") !== LEGACY_COMPOSER_BAR_TESTID) return false;
  if (el.getAttribute?.("data-paseo-finder-injected") === "true") return true;
  const sig = el.getAttribute?.("data-render-sig") ?? "";
  if (!sig) return false;
  // 900c50c format: `${agentId}:${activeCidKey}:${total}:${running}:${steps}:${allDone}:${zh}` (7 parts)
  // 51dd19be format: `${agentId}:${activeCidKey}:${total}:${running}:${phase}:${steps}:${allDone}:${zh}` (8 parts)
  const parts = sig.split(":");
  if (parts.length !== 8) return false;
  const last = parts[7];
  const secondLast = parts[6];
  return (last === "true" || last === "false") && (secondLast === "true" || secondLast === "false");
}
