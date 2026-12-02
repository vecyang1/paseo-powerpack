/**
 * Canonical DOM isolation & Escape-interrupt guard primitives for `file-inspector-finder` overlays.
 *
 * Solves two recurring Paseo host coupling traps (`T-110`, `T-130` / `D-072`):
 * 1. `MutationObserver` Amplification: 15+ plugin enhancers observe `document.body` (`{ childList: true, subtree: true }`).
 *    Without stamping plugin overlays/tooltips/toasts with `data-paseo-finder-injected="true"` and short-circuiting
 *    `isPluginInternalMutationBatch(mutations)`, typing or hovering in one plugin surface wakes all 15+ observers
 *    across 30k–80k host DOM nodes.
 * 2. Global `Escape -> agent.interrupt` Leak (`T-110`): Paseo's root `window` capture keydown listener registers
 *    before plugins and cancels running agents on `Escape` unless `document.querySelector(":popover-open")` is non-null.
 *    Interactive modals/drawers mounted via `mountPluginModalPopover` satisfy `:popover-open` automatically.
 */

export const PLUGIN_INJECTED_ATTR = "data-paseo-finder-injected";
export const PLUGIN_INJECTED_SELECTOR = '[data-paseo-finder-injected="true"]';

interface MinimalStyleShape {
  margin?: string;
  border?: string;
  width?: string;
  height?: string;
}

interface MinimalAttrElement {
  nodeType?: number;
  parentElement?: unknown;
  style?: MinimalStyleShape;
  getAttribute?(name: string): string | null;
  setAttribute?(name: string, value: string): void;
  closest?(selector: string): unknown;
  showPopover?(): void;
  hidePopover?(): void;
  remove?(): void;
}

interface MinimalMutationRecordLike {
  target?: unknown;
  addedNodes?: ArrayLike<unknown>;
  removedNodes?: ArrayLike<unknown>;
}

function asAttrElement(node: unknown): MinimalAttrElement | null {
  return node && typeof node === "object" ? (node as MinimalAttrElement) : null;
}

function isInsidePluginInjectedSubtree(node: unknown): boolean {
  let cur = asAttrElement(node);
  if (!cur) return false;
  // Text/Comment nodes (nodeType 3/8): climb to parentElement first
  if (cur.nodeType !== undefined && cur.nodeType !== 1) {
    cur = asAttrElement(cur.parentElement);
  }
  if (!cur) return false;
  if (typeof cur.getAttribute === "function" && cur.getAttribute(PLUGIN_INJECTED_ATTR) === "true") {
    return true;
  }
  if (typeof cur.closest === "function") {
    try {
      if (cur.closest(PLUGIN_INJECTED_SELECTOR)) return true;
    } catch {
      // Fall through to parentElement walk for minimal test DOMs
    }
  }
  let walk = asAttrElement(cur.parentElement);
  for (let depth = 0; walk && depth < 32; depth += 1) {
    if (
      typeof walk.getAttribute === "function" &&
      walk.getAttribute(PLUGIN_INJECTED_ATTR) === "true"
    ) {
      return true;
    }
    walk = asAttrElement(walk.parentElement);
  }
  return false;
}

function isDetachedPluginInjectedElement(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as MinimalAttrElement;
  if (el.nodeType !== undefined && el.nodeType !== 1) return false;
  return typeof el.getAttribute === "function" && el.getAttribute(PLUGIN_INJECTED_ATTR) === "true";
}

/**
 * Returns `true` iff `mutations` is non-empty and EVERY mutation record originated strictly inside
 * a plugin-owned `[data-paseo-finder-injected="true"]` subtree (or added/removed a top-level
 * `[data-paseo-finder-injected="true"]` node directly on `document.body`).
 *
 * Host DOM `MutationObserver` callbacks should begin with:
 *   `if (isPluginInternalMutationBatch(mutations)) return;`
 */
export function isPluginInternalMutationBatch(
  mutations: ArrayLike<MinimalMutationRecordLike> | null | undefined,
): boolean {
  if (!mutations || mutations.length === 0) return false;
  for (let i = 0; i < mutations.length; i += 1) {
    const m = mutations[i];
    if (!m) return false;
    if (isInsidePluginInjectedSubtree(m.target)) {
      continue;
    }
    // Direct mount/unmount on `document.body`: check if all added & removed nodes are themselves
    // top-level `[data-paseo-finder-injected="true"]` elements.
    const added = m.addedNodes;
    const removed = m.removedNodes;
    const addedLen = added ? added.length : 0;
    const removedLen = removed ? removed.length : 0;
    if (addedLen === 0 && removedLen === 0) {
      return false;
    }
    for (let a = 0; a < addedLen; a += 1) {
      if (!isDetachedPluginInjectedElement(added![a])) return false;
    }
    for (let r = 0; r < removedLen; r += 1) {
      if (!isDetachedPluginInjectedElement(removed![r])) return false;
    }
  }
  return true;
}

/**
 * Marks any plugin-created floating overlay, menu, tooltip, or toast so `document.body`
 * `MutationObserver`s ignore its mount/update/unmount lifecycle.
 */
export function markPluginInjected<T extends MinimalAttrElement>(el: T): T {
  el.setAttribute?.(PLUGIN_INJECTED_ATTR, "true");
  return el;
}

/**
 * Stamps `data-paseo-finder-injected="true"` + `popover="manual"` (with UA `:popover-open` margin/border
 * neutralized), appends `el` to `hostBody` if provided, and promotes it into the top-layer `:popover-open`
 * state so `Escape` closes the overlay without firing Paseo's global `agent.interrupt` listener.
 */
export function mountPluginModalPopover<T extends MinimalAttrElement>(
  el: T,
  hostBody?: { appendChild?(child: T): unknown } | null,
): T {
  el.setAttribute?.(PLUGIN_INJECTED_ATTR, "true");
  el.setAttribute?.("popover", "manual");
  if (el.style) {
    if (!el.style.margin) el.style.margin = "0";
    if (!el.style.border) el.style.border = "none";
    if (!el.style.width) el.style.width = "100vw";
    if (!el.style.height) el.style.height = "100vh";
  }
  hostBody?.appendChild?.(el);
  try {
    el.showPopover?.();
  } catch {
    // Environments without Popover API support degrade cleanly to fixed z-index positioning.
  }
  return el;
}

/**
 * Cleanly hides `:popover-open` state before removing `el` from the DOM.
 */
export function unmountPluginModalPopover(el: MinimalAttrElement | null | undefined): void {
  if (!el) return;
  try {
    el.hidePopover?.();
  } catch {
    // Ignore if not currently open or unsupported
  }
  el.remove?.();
}
