import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  getFlapAggregate,
  resetDomObserverBusForTests,
} from "../client/dom-observer-bus";
import {
  installDesktopSubagentsTreeEnhancer,
  type SubagentsTreeWebClient,
} from "../client/subagents-tree-web";
import {
  COMMIT_PILL_ATTR,
  createCommitOriginState,
  enhanceCommitOriginPills,
  installCommitOriginPills,
  type CommitOriginWebClient,
} from "../client/commit-origin-web";
import {
  GITHUB_REPO_PILL_ATTR,
  installEntityLinkEnhancer,
  type EntityLinkWebClient,
} from "../client/entity-link-web";
import {
  decorateSchedulesDomOnDocument,
  getCadenceMountedTrackerSizeForTesting,
  type MinimalScheduleDomDocument,
} from "../client/schedule-runs-web";
import { MONITORED_FLAP_SURFACES } from "../shared/flap-report";
import {
  COMMIT_ORIGIN_FLAP_MODULE,
  COMMIT_ORIGIN_PILL_FLAP_SURFACE,
  ENTITY_LINK_FLAP_MODULE,
  ENTITY_LINK_PILL_FLAP_SURFACE,
  LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
  SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
} from "../shared/legacy-coexistence-dom";
import {
  LEGACY_CALLOUT_OPEN_ROOT_TESTID,
  LEGACY_INLINE_CHIP_TESTID,
  LEGACY_LEFT_SIDEBAR_BLOCK_TESTID,
  SUBAGENTS_COMPOSER_ARCHIVE_BTN_TESTID,
  SUBAGENTS_FLAP_MODULE,
  SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE,
  SUBAGENTS_NATIVE_PILL_DONE_DOT_TESTID,
} from "../shared/subagents-tree-dom";
import type { ScheduleRunsSummary } from "../shared/schedule-runs-contracts";
import type { SubagentAgentTree } from "../shared/contracts";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

export function resolveLegacy900Dir(): string | null {
  const candidates = [
    process.env.PASEO_LEGACY_900C50C_DIR,
    path.resolve(PLUGIN_ROOT, "..", "legacy-900c50c"),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "client", "subagents-tree-web.ts"))) {
      return dir;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Self-contained zero-dependency DOM fake with CSS visibility evaluation,
// real capture/bubble event dispatch, TreeWalker, and MutationObserver so real
// `legacy-900c50c` modules can run directly alongside current `w5` modules.
// ---------------------------------------------------------------------------

interface MutationRecLike {
  type: "childList" | "attributes";
  target: R3Node;
  addedNodes: R3Node[];
  removedNodes: R3Node[];
  attributeName: string | null;
}

export class R3Event {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly button: number;
  target: R3Node | null = null;
  currentTarget: unknown = null;
  defaultPrevented = false;
  propagationStopped = false;
  immediatePropagationStopped = false;

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      key?: string;
      metaKey?: boolean;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      button?: number;
    } = {},
  ) {
    this.type = type;
    this.bubbles = init.bubbles ?? true;
    this.cancelable = init.cancelable ?? true;
    this.key = init.key ?? "";
    this.metaKey = Boolean(init.metaKey);
    this.ctrlKey = Boolean(init.ctrlKey);
    this.shiftKey = Boolean(init.shiftKey);
    this.altKey = Boolean(init.altKey);
    this.button = init.button ?? 0;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this.propagationStopped = true;
  }
  stopImmediatePropagation(): void {
    this.propagationStopped = true;
    this.immediatePropagationStopped = true;
  }
}

class R3Node {
  nodeType = 1;
  parentElement: R3Element | null = null;
  nodeValue: string | null = null;
  get parentNode(): R3Element | null {
    return this.parentElement;
  }
  get isConnected(): boolean {
    let cur: R3Node | null = this;
    while (cur) {
      if (cur instanceof R3Element && cur.tagName === "HTML") return true;
      cur = cur.parentElement;
    }
    return false;
  }
}

class R3Text extends R3Node {
  constructor(text: string) {
    super();
    this.nodeType = 3;
    this.nodeValue = text;
  }
  get textContent(): string {
    return this.nodeValue ?? "";
  }
  set textContent(v: string) {
    this.nodeValue = v;
  }
}

interface ListenerEntry {
  fn: (ev: R3Event) => void;
  capture: boolean;
}

class R3Element extends R3Node {
  readonly tagName: string;
  readonly ownerDocument: R3Document;
  readonly children: R3Element[] = [];
  readonly childNodes: R3Node[] = [];
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, ListenerEntry[]>();
  readonly styleProps: Record<string, string> = {};
  readonly style: Record<string, unknown>;
  type = "";
  hidden = false;
  onclick: ((ev: R3Event) => void) | null = null;

  constructor(tagName: string, doc: R3Document) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    const props = this.styleProps;
    const self = this;
    this.style = new Proxy(props as Record<string, unknown>, {
      get(target, prop: string) {
        if (prop === "setProperty") {
          return (k: string, v: string) => {
            target[k] = String(v ?? "");
            self.ownerDocument._notifyAttr(self, "style");
          };
        }
        if (prop === "removeProperty") {
          return (k: string) => {
            delete target[k];
            self.ownerDocument._notifyAttr(self, "style");
          };
        }
        if (prop === "getPropertyValue") {
          return (k: string) => String(target[k] ?? "");
        }
        if (prop === "cssText") {
          return Object.entries(target)
            .map(([k, v]) => `${k}:${v}`)
            .join(";");
        }
        return target[prop] ?? "";
      },
      set(target, prop: string, val: unknown) {
        if (prop === "cssText") {
          for (const k of Object.keys(target)) delete target[k];
          for (const part of String(val ?? "").split(";")) {
            const idx = part.indexOf(":");
            if (idx > 0) {
              const k = part.slice(0, idx).trim();
              const v = part.slice(idx + 1).trim();
              if (k) target[k] = v;
            }
          }
          self.ownerDocument._notifyAttr(self, "style");
          return true;
        }
        target[prop] = String(val ?? "");
        self.ownerDocument._notifyAttr(self, "style");
        return true;
      },
    });
  }

  get title(): string {
    return this.attrs.get("title") ?? "";
  }
  set title(v: string) {
    this.setAttribute("title", String(v ?? ""));
  }
  get tabIndex(): number {
    const raw = this.attrs.get("tabindex");
    if (raw === undefined) return -1;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : -1;
  }
  set tabIndex(v: number) {
    this.setAttribute("tabindex", String(v));
  }
  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.setAttribute("id", v);
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", v);
  }
  get dataset(): Record<string, string | undefined> {
    const el = this;
    return new Proxy(
      {},
      {
        get(_t, p: string) {
          const attr = "data-" + p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          return el.attrs.get(attr);
        },
        set(_t, p: string, v: string) {
          const attr = "data-" + p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
          el.setAttribute(attr, String(v));
          return true;
        },
      },
    );
  }
  get firstChild(): R3Node | null {
    return this.childNodes[0] ?? null;
  }
  get firstElementChild(): R3Element | null {
    return this.children[0] ?? null;
  }
  get previousElementSibling(): R3Element | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] ?? null : null;
  }
  get nextElementSibling(): R3Element | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 ? this.parentElement.children[idx + 1] ?? null : null;
  }
  get nextSibling(): R3Node | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.childNodes.indexOf(this);
    return idx >= 0 ? this.parentElement.childNodes[idx + 1] ?? null : null;
  }
  get textContent(): string {
    let out = "";
    for (const c of this.childNodes) {
      if (c instanceof R3Text) out += c.nodeValue ?? "";
      else if (c instanceof R3Element) out += c.textContent;
    }
    return out;
  }
  set textContent(v: string | null) {
    const removed = [...this.childNodes];
    for (const c of removed) c.parentElement = null;
    this.children.length = 0;
    this.childNodes.length = 0;
    const added: R3Node[] = [];
    if (v) {
      const t = new R3Text(String(v));
      t.parentElement = this;
      this.childNodes.push(t);
      added.push(t);
    }
    if (removed.length > 0 || added.length > 0) {
      this.ownerDocument._notifyChildList(this, added, removed);
    }
  }
  get innerText(): string {
    return this.textContent;
  }
  get innerHTML(): string {
    return this.textContent;
  }
  set innerHTML(v: string) {
    this.textContent = v;
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  setAttribute(name: string, value: string): void {
    const next = String(value);
    const prev = this.attrs.get(name);
    if (prev === next) return;
    this.attrs.set(name, next);
    this.ownerDocument._notifyAttr(this, name);
  }
  removeAttribute(name: string): void {
    if (!this.attrs.has(name)) return;
    this.attrs.delete(name);
    this.ownerDocument._notifyAttr(this, name);
  }
  toggleAttribute(name: string, force?: boolean): boolean {
    const shouldHave = force !== undefined ? Boolean(force) : !this.hasAttribute(name);
    if (shouldHave) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return shouldHave;
  }

  private detachChild(node: R3Node): void {
    if (node.parentElement) {
      const p = node.parentElement;
      const ci = p.childNodes.indexOf(node);
      if (ci >= 0) p.childNodes.splice(ci, 1);
      if (node instanceof R3Element) {
        const ei = p.children.indexOf(node);
        if (ei >= 0) p.children.splice(ei, 1);
      }
      node.parentElement = null;
      p.ownerDocument._notifyChildList(p, [], [node]);
    }
  }

  appendChild<T extends R3Node>(child: T): T {
    this.detachChild(child);
    child.parentElement = this;
    this.childNodes.push(child);
    if (child instanceof R3Element) this.children.push(child);
    this.ownerDocument._notifyChildList(this, [child], []);
    return child;
  }

  append(...nodes: Array<R3Node | string>): void {
    for (const n of nodes) {
      this.appendChild(typeof n === "string" ? new R3Text(n) : n);
    }
  }

  insertBefore<T extends R3Node>(newNode: T, refNode: R3Node | null): T {
    if (!refNode) return this.appendChild(newNode);
    this.detachChild(newNode);
    newNode.parentElement = this;
    const ci = this.childNodes.indexOf(refNode);
    if (ci >= 0) this.childNodes.splice(ci, 0, newNode);
    else this.childNodes.push(newNode);
    if (newNode instanceof R3Element) {
      const refEl =
        refNode instanceof R3Element
          ? refNode
          : (this.childNodes.slice(ci + 1).find((n) => n instanceof R3Element) as R3Element | undefined);
      const ei = refEl ? this.children.indexOf(refEl) : -1;
      if (ei >= 0) this.children.splice(ei, 0, newNode);
      else this.children.push(newNode);
    }
    this.ownerDocument._notifyChildList(this, [newNode], []);
    return newNode;
  }

  insertAdjacentElement(pos: "beforebegin" | "afterend" | "afterbegin" | "beforeend", el: R3Element): R3Element | null {
    if (pos === "afterend") {
      if (!this.parentElement) return null;
      return this.parentElement.insertBefore(el, this.nextSibling);
    }
    if (pos === "beforebegin") {
      if (!this.parentElement) return null;
      return this.parentElement.insertBefore(el, this);
    }
    if (pos === "afterbegin") return this.insertBefore(el, this.firstChild);
    return this.appendChild(el);
  }

  replaceChildren(...nodes: Array<R3Node | string>): void {
    const removed = [...this.childNodes];
    for (const c of removed) c.parentElement = null;
    this.children.length = 0;
    this.childNodes.length = 0;
    if (removed.length > 0) this.ownerDocument._notifyChildList(this, [], removed);
    this.append(...nodes);
  }

  replaceWith(next: R3Element): void {
    if (!this.parentElement) return;
    const p = this.parentElement;
    p.insertBefore(next, this);
    this.remove();
  }

  remove(): void {
    this.detachChild(this);
  }

  matches(selector: string): boolean {
    return matchesSelectorList(this, selector);
  }

  closest(selector: string): R3Element | null {
    let cur: R3Element | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): R3Element | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): R3Element[] {
    const out: R3Element[] = [];
    const walk = (el: R3Element) => {
      for (const ch of el.children) {
        if (matchesSelectorList(ch, selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  addEventListener(type: string, fn: (ev: R3Event) => void, opt?: boolean | { capture?: boolean }): void {
    const capture = typeof opt === "boolean" ? opt : Boolean(opt?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((x) => x.fn === fn && x.capture === capture)) {
      list.push({ fn, capture });
      this.listeners.set(type, list);
    }
  }

  removeEventListener(type: string, fn: (ev: R3Event) => void, opt?: boolean | { capture?: boolean }): void {
    const capture = typeof opt === "boolean" ? opt : Boolean(opt?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((x) => x.fn === fn && x.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(ev: R3Event): boolean {
    ev.target = this;
    const pathEls: R3Element[] = [];
    let cur: R3Element | null = this;
    while (cur) {
      pathEls.push(cur);
      cur = cur.parentElement;
    }
    const doc = this.ownerDocument;
    // Capture phase: document -> ancestors -> target
    const runList = (targetObj: unknown, list: ListenerEntry[] | undefined, capture: boolean) => {
      if (!list) return;
      for (const entry of [...list]) {
        if (entry.capture !== capture) continue;
        if (ev.immediatePropagationStopped) return;
        ev.currentTarget = targetObj;
        entry.fn(ev);
      }
    };
    runList(doc, doc.listeners.get(ev.type), true);
    for (let i = pathEls.length - 1; i >= 0 && !ev.propagationStopped; i -= 1) {
      runList(pathEls[i], pathEls[i]!.listeners.get(ev.type), true);
    }
    // Target + Bubble phase: target -> ancestors -> document
    for (let i = 0; i < pathEls.length && !ev.propagationStopped; i += 1) {
      const node = pathEls[i]!;
      runList(node, node.listeners.get(ev.type), false);
      if (i === 0 && !ev.immediatePropagationStopped && ev.type === "click" && typeof node.onclick === "function") {
        ev.currentTarget = node;
        node.onclick(ev);
      }
      if (!ev.bubbles) break;
    }
    if (ev.bubbles && !ev.propagationStopped) {
      runList(doc, doc.listeners.get(ev.type), false);
    }
    return !ev.defaultPrevented;
  }

  click(): void {
    this.dispatchEvent(new R3Event("click", { bubbles: true, cancelable: true }));
  }

  getBoundingClientRect() {
    const vis = isElementVisiblyShown(this.ownerDocument, this);
    return vis
      ? { width: 120, height: 24, top: 10, left: 10, right: 130, bottom: 34, x: 10, y: 10 }
      : { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0 };
  }

  getClientRects() {
    return isElementVisiblyShown(this.ownerDocument, this) ? [this.getBoundingClientRect()] : [];
  }
}

function splitTopLevel(str: string, sep: string): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote: string | null = null;
  let cur = "";
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && str[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen -= 1;
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket -= 1;
    if (depthParen === 0 && depthBracket === 0 && ch === sep) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function matchesSimpleCompound(el: R3Element, rawCompound: string): boolean {
  let s = rawCompound.trim();
  if (!s) return false;

  // Handle :has(...) pseudo-classes
  while (s.includes(":has(")) {
    const idx = s.indexOf(":has(");
    let depth = 0;
    let end = -1;
    for (let i = idx + 4; i < s.length; i += 1) {
      if (s[i] === "(") depth += 1;
      else if (s[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    const inner = s.slice(idx + 5, end).trim();
    const hasMatch = Boolean(el.querySelector(inner));
    if (!hasMatch) return false;
    s = (s.slice(0, idx) + s.slice(end + 1)).trim();
  }

  // Handle :not(...)
  while (s.includes(":not(")) {
    const idx = s.indexOf(":not(");
    let depth = 0;
    let end = -1;
    for (let i = idx + 4; i < s.length; i += 1) {
      if (s[i] === "(") depth += 1;
      else if (s[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    const inner = s.slice(idx + 5, end).trim();
    if (matchesSelectorList(el, inner)) return false;
    s = (s.slice(0, idx) + s.slice(end + 1)).trim();
  }

  // Attribute selectors [...]
  const attrRe = /\[([^\]=^$*]+)(?:([\^$*]?)=["']?([^"'\]]*)["']?)?(?:\s+[iI])?\]/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(s)) !== null) {
    const attrName = m[1]!.trim();
    const op = m[2] ?? "";
    const expected = m[3];
    const has = el.hasAttribute(attrName);
    if (expected === undefined) {
      if (!has) return false;
    } else {
      const actual = el.getAttribute(attrName);
      if (actual === null) return false;
      if (op === "^") {
        if (!actual.startsWith(expected)) return false;
      } else if (op === "$") {
        if (!actual.endsWith(expected)) return false;
      } else if (op === "*") {
        if (!actual.includes(expected)) return false;
      } else if (actual !== expected) {
        return false;
      }
    }
  }
  s = s.replace(attrRe, "").trim();

  // `:hover` is false in static fake DOM unless overridden by a test
  if (/:hover\b/i.test(s)) return false;
  // Strip remaining pseudo-elements that do not match static querySelector
  s = s.replace(/::?[a-z-]+(?:\([^)]*\))?/gi, "").trim();

  // ID selectors
  const idMatch = s.match(/#([a-zA-Z0-9_-]+)/g);
  if (idMatch) {
    for (const part of idMatch) {
      if (el.id !== part.slice(1)) return false;
    }
    s = s.replace(/#[a-zA-Z0-9_-]+/g, "").trim();
  }

  // Class selectors
  const clsMatch = s.match(/\.([a-zA-Z0-9_-]+)/g);
  if (clsMatch) {
    const clsSet = new Set(el.className.split(/\s+/).filter(Boolean));
    for (const part of clsMatch) {
      if (!clsSet.has(part.slice(1))) return false;
    }
    s = s.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
  }

  if (s && s !== "*") {
    if (el.tagName !== s.toUpperCase()) return false;
  }
  return true;
}

function tokenizeCombinatorSelector(sel: string): Array<{ comb: " " | ">"; compound: string }> {
  const tokens: Array<{ comb: " " | ">"; compound: string }> = [];
  let depthP = 0;
  let depthB = 0;
  let quote: string | null = null;
  let cur = "";
  let nextComb: " " | ">" = " ";
  for (let i = 0; i < sel.length; i += 1) {
    const ch = sel[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && sel[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depthP += 1;
    else if (ch === ")") depthP -= 1;
    else if (ch === "[") depthB += 1;
    else if (ch === "]") depthB -= 1;

    if (depthP === 0 && depthB === 0) {
      if (ch === ">") {
        if (cur.trim()) {
          tokens.push({ comb: nextComb, compound: cur.trim() });
          cur = "";
        }
        nextComb = ">";
        continue;
      }
      if (/\s/.test(ch)) {
        if (cur.trim()) {
          tokens.push({ comb: nextComb, compound: cur.trim() });
          cur = "";
          nextComb = " ";
        }
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) tokens.push({ comb: nextComb, compound: cur.trim() });
  return tokens;
}

function matchesSelectorList(el: R3Element, selector: string): boolean {
  for (const part of splitTopLevel(selector, ",")) {
    const tokens = tokenizeCombinatorSelector(part);
    if (tokens.length === 0) continue;
    const matchFrom = (node: R3Element | null, idx: number): boolean => {
      if (!node) return false;
      const tok = tokens[idx]!;
      if (!matchesSimpleCompound(node, tok.compound)) return false;
      if (idx === 0) return true;
      if (tok.comb === ">") {
        return matchFrom(node.parentElement, idx - 1);
      }
      let anc = node.parentElement;
      while (anc) {
        if (matchFrom(anc, idx - 1)) return true;
        anc = anc.parentElement;
      }
      return false;
    };
    if (matchFrom(el, tokens.length - 1)) return true;
  }
  return false;
}

/**
 * Evaluates whether `el` is visible under both inline styles and active `<style>` rules
 * containing `display: none` (supports descendant selectors and `:has(...)`).
 */
export function isElementVisiblyShown(doc: R3Document, el: R3Element): boolean {
  if (!el.isConnected) return false;
  const hiddenSelectors: string[] = [];
  for (const st of doc.querySelectorAll("style")) {
    const css = st.textContent ?? "";
    for (const m of css.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
      const sel = (m[1] ?? "").trim();
      const body = (m[2] ?? "").toLowerCase();
      if (/display\s*:\s*none\b/.test(body) && sel && !sel.startsWith("@")) {
        hiddenSelectors.push(sel);
      }
    }
  }
  let cur: R3Element | null = el;
  while (cur) {
    if (cur.hidden) return false;
    if ((cur.styleProps.display ?? "").trim().toLowerCase() === "none") return false;
    for (const sel of hiddenSelectors) {
      if (matchesSelectorList(cur, sel)) return false;
    }
    cur = cur.parentElement;
  }
  return true;
}

interface ActiveObserver {
  cb: (records: MutationRecLike[], obs: R3MutationObserver) => void;
  target: R3Node;
  opts: { childList?: boolean; subtree?: boolean; attributes?: boolean };
  queue: MutationRecLike[];
  scheduled: boolean;
}

class R3MutationObserver {
  private readonly doc: R3Document;
  private readonly entry: ActiveObserver;

  constructor(doc: R3Document, cb: (records: MutationRecLike[], obs: R3MutationObserver) => void) {
    this.doc = doc;
    this.entry = { cb, target: doc.documentElement, opts: {}, queue: [], scheduled: false };
  }

  observe(target: R3Node, opts: { childList?: boolean; subtree?: boolean; attributes?: boolean } = {}): void {
    this.entry.target = target;
    this.entry.opts = opts;
    this.doc._observers.add(this.entry);
  }

  disconnect(): void {
    this.doc._observers.delete(this.entry);
    this.entry.queue.length = 0;
  }

  takeRecords(): MutationRecLike[] {
    const out = [...this.entry.queue];
    this.entry.queue.length = 0;
    return out;
  }
}

class R3Document {
  readonly documentElement: R3Element;
  readonly head: R3Element;
  readonly body: R3Element;
  readonly listeners = new Map<string, ListenerEntry[]>();
  readonly _observers = new Set<ActiveObserver>();
  hidden = false;
  visibilityState = "visible";

  constructor() {
    this.documentElement = new R3Element("html", this);
    this.head = new R3Element("head", this);
    this.body = new R3Element("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): R3Element {
    return new R3Element(tag, this);
  }
  createTextNode(text: string): R3Text {
    return new R3Text(text);
  }
  getElementById(id: string): R3Element | null {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(selector: string): R3Element | null {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string): R3Element[] {
    return this.documentElement.querySelectorAll(selector);
  }
  addEventListener(type: string, fn: (ev: R3Event) => void, opt?: boolean | { capture?: boolean }): void {
    const capture = typeof opt === "boolean" ? opt : Boolean(opt?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((x) => x.fn === fn && x.capture === capture)) {
      list.push({ fn, capture });
      this.listeners.set(type, list);
    }
  }
  removeEventListener(type: string, fn: (ev: R3Event) => void, opt?: boolean | { capture?: boolean }): void {
    const capture = typeof opt === "boolean" ? opt : Boolean(opt?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((x) => x.fn === fn && x.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }
  createTreeWalker(root: R3Element, whatToShow = 4) {
    const nodes: R3Node[] = [];
    const walk = (el: R3Element) => {
      for (const ch of el.childNodes) {
        if (whatToShow === 4 && ch.nodeType === 3) nodes.push(ch);
        else if (whatToShow === 1 && ch.nodeType === 1) nodes.push(ch);
        if (ch instanceof R3Element) walk(ch);
      }
    };
    walk(root);
    let idx = -1;
    return {
      nextNode: () => {
        idx += 1;
        return nodes[idx] ?? null;
      },
    };
  }

  private _isWithin(target: R3Node, root: R3Node): boolean {
    if (target === root) return true;
    let cur = target.parentElement;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  private _emit(rec: MutationRecLike): void {
    for (const obs of this._observers) {
      if (rec.type === "childList" && !obs.opts.childList) continue;
      if (rec.type === "attributes" && !obs.opts.attributes) continue;
      const hit = obs.opts.subtree ? this._isWithin(rec.target, obs.target) : rec.target === obs.target;
      if (!hit) continue;
      obs.queue.push(rec);
      if (!obs.scheduled) {
        obs.scheduled = true;
        queueMicrotask(() => {
          obs.scheduled = false;
          if (!this._observers.has(obs) || obs.queue.length === 0) return;
          const batch = obs.queue.splice(0, obs.queue.length);
          obs.cb(batch, undefined as unknown as R3MutationObserver);
        });
      }
    }
  }

  _notifyChildList(target: R3Element, addedNodes: R3Node[], removedNodes: R3Node[]): void {
    this._emit({ type: "childList", target, addedNodes, removedNodes, attributeName: null });
  }
  _notifyAttr(target: R3Element, attributeName: string): void {
    this._emit({ type: "attributes", target, addedNodes: [], removedNodes: [], attributeName });
  }
}

export function makeR3Env(pathname = "/workspaces/ws-alpha/agents/agent-alpha") {
  const doc = new R3Document();
  const storageMap = new Map<string, string>();
  const winListeners = new Map<string, ListenerEntry[]>();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { language: "en-US" },
    location: { pathname, href: `http://localhost${pathname}` },
    localStorage: {
      get length() {
        return storageMap.size;
      },
      clear: () => storageMap.clear(),
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: (el: R3Element) => ({
      display: isElementVisiblyShown(doc, el) ? (el.styleProps.display || "block") : "none",
      visibility: "visible",
      opacity: "1",
      backgroundColor: "rgb(255, 255, 255)",
      color: "rgb(17, 17, 17)",
    }),
    requestAnimationFrame: (cb: () => void) => {
      return setTimeout(cb, 0);
    },
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      clearTimeout(id);
    },
    addEventListener: (type: string, fn: (ev: R3Event) => void, opt?: boolean | { capture?: boolean }) => {
      const capture = typeof opt === "boolean" ? opt : Boolean(opt?.capture);
      const list = winListeners.get(type) ?? [];
      list.push({ fn, capture });
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (ev: R3Event) => void, opt?: boolean | { capture?: boolean }) => {
      const capture = typeof opt === "boolean" ? opt : Boolean(opt?.capture);
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.findIndex((x) => x.fn === fn && x.capture === capture);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent: (ev: R3Event) => {
      const list = [...(winListeners.get(ev.type) ?? [])];
      for (const entry of list) entry.fn(ev);
      return true;
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  const MutationObserverCtor = class extends R3MutationObserver {
    constructor(cb: (records: MutationRecLike[], obs: R3MutationObserver) => void) {
      super(doc, cb);
    }
  };
  win.MutationObserver = MutationObserverCtor;
  return { doc, win: win as unknown as Window & Record<string, unknown>, MutationObserverCtor };
}

export async function withR3Globals<T>(
  env: ReturnType<typeof makeR3Env>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  const keys = [
    "window",
    "document",
    "MutationObserver",
    "NodeFilter",
    "Element",
    "HTMLElement",
    "Node",
    "Event",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
  ];
  for (const k of keys) saved[k] = g[k];
  g.window = env.win;
  g.document = env.doc;
  g.MutationObserver = env.MutationObserverCtor;
  g.NodeFilter = { SHOW_TEXT: 4, SHOW_ELEMENT: 1 };
  g.Element = R3Element;
  g.HTMLElement = R3Element;
  g.Node = R3Node;
  g.Event = R3Event;
  g.requestAnimationFrame = env.win.requestAnimationFrame;
  g.cancelAnimationFrame = env.win.cancelAnimationFrame;
  g.getComputedStyle = env.win.getComputedStyle;
  try {
    return await fn();
  } finally {
    resetDomObserverBusForTests();
    for (const k of keys) {
      if (saved[k] === undefined) delete g[k];
      else g[k] = saved[k];
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(pred: () => boolean, timeoutMs = 4_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await sleep(stepMs);
  }
  if (!pred()) {
    throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
  }
}

export function makeSampleTree(): SubagentAgentTree {
  return {
    agentId: "agent-alpha",
    workspaceId: "local:ws-alpha",
    workspaceName: "Session A",
    title: "Session A",
    cwd: "/workspace/sample",
    model: "gemini-4-neon",
    agentStatus: "running",
    archived: false,
    rootConversationId: "conv-root-0001",
    rootStepCount: 1,
    rootToolCallCount: 1,
    rootLastMessagePreview: "",
    updatedAt: new Date().toISOString(),
    subagentSummary: {
      total: 2,
      running: 1,
      completed: 1,
      failed: 0,
      maxDepth: 1,
      totalSubagentSteps: 9,
    },
    rootTimersAndTasks: [],
    rootTimeline: [],
    flatSubagents: [
      {
        conversationId: "sub-conv-1111aaaa",
        parentConversationId: "conv-root-0001",
        depth: 1,
        role: "Researcher",
        subAgentType: "research",
        promptPreview: "check",
        status: "running",
        badge: "running",
        stepCount: 4,
        toolCallCount: 2,
        lastToolName: "read",
        lastMessagePreview: "",
        lastErrorText: "",
        updatedAt: new Date().toISOString(),
        mtimeAgeSeconds: 5,
        transcriptPath: "",
        nestedSubagentCount: 0,
        nestedRunningCount: 0,
        timersAndTasks: [],
      },
      {
        conversationId: "sub-conv-2222bbbb",
        parentConversationId: "conv-root-0001",
        depth: 1,
        role: "Verifier",
        subAgentType: "research",
        promptPreview: "verify",
        status: "completed",
        badge: "completed",
        stepCount: 5,
        toolCallCount: 2,
        lastToolName: "test",
        lastMessagePreview: "",
        lastErrorText: "",
        updatedAt: new Date().toISOString(),
        mtimeAgeSeconds: 5,
        transcriptPath: "",
        nestedSubagentCount: 0,
        nestedRunningCount: 0,
        timersAndTasks: [],
      },
    ],
  };
}

// ===========================================================================
// F1 (RED -> GREEN): Real legacy-900c50c + w5 must render ONLY 1 visible green
// done dot on the native subagents pill, and dispose() must remove our dot.
// ===========================================================================

test("R3-F1: real legacy-900c50c + w5 native subagents pill shows strictly 1 visible done dot and dispose removes own dot", async (t) => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) {
    console.log("已跳过: R3-F1 (legacy-900c50c 目录不存在)");
    t.skip("已跳过: legacy-900c50c 目录不存在");
    return;
  }
  const legacyMod = (await import(
    pathToFileURL(path.join(legacyDir, "client", "subagents-tree-web.ts")).href
  )) as {
    installDesktopSubagentsTreeEnhancer: typeof installDesktopSubagentsTreeEnhancer;
  };

  const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
  const track = env.doc.createElement("div");
  track.setAttribute("data-testid", "subagents-track");
  const header = env.doc.createElement("div");
  header.setAttribute("data-testid", "subagents-track-header");
  const labelRow = env.doc.createElement("div");
  const labelText = env.doc.createElement("span");
  labelText.textContent = "2 subagents";
  labelRow.appendChild(labelText);
  header.appendChild(labelRow);
  const archiveBtn = env.doc.createElement("button");
  archiveBtn.setAttribute("data-testid", "subagents-track-archive-finished");
  archiveBtn.textContent = "x";
  track.appendChild(header);
  track.appendChild(archiveBtn);
  const noise = env.doc.createElement("div");
  env.doc.body.appendChild(track);
  env.doc.body.appendChild(noise);

  const emptyClient: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async () => ({ ok: true, action: "tree", trees: [] })) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const disposeNew = installDesktopSubagentsTreeEnhancer(emptyClient);
    const disposeLegacy = legacyMod.installDesktopSubagentsTreeEnhancer(emptyClient);
    try {
      await waitUntil(
        () =>
          Boolean(env.doc.querySelector(`[data-testid="${SUBAGENTS_NATIVE_PILL_DONE_DOT_TESTID}"]`)) &&
          Boolean(env.doc.querySelector('[data-testid="paseo-finder-native-pill-done-dot"]')),
        3_000,
      );
      noise.textContent = "tick";
      await sleep(80);

      const newDots = env.doc.querySelectorAll(`[data-testid="${SUBAGENTS_NATIVE_PILL_DONE_DOT_TESTID}"]`);
      const oldDots = env.doc.querySelectorAll('[data-testid="paseo-finder-native-pill-done-dot"]');
      const visibleDots = [...newDots, ...oldDots].filter((el) => isElementVisiblyShown(env.doc, el));

      assert.equal(newDots.length, 1, "new copy must mount 1 done dot");
      assert.equal(oldDots.length, 1, "real legacy 900c50c copy must have mounted its old done dot");
      assert.equal(
        visibleDots.length,
        1,
        `expected strictly 1 visible done dot on native pill (got ${visibleDots.length}: new=${newDots.filter((e) => isElementVisiblyShown(env.doc, e)).length}, old=${oldDots.filter((e) => isElementVisiblyShown(env.doc, e)).length})`,
      );
      assert.equal(
        isElementVisiblyShown(env.doc, newDots[0]!),
        true,
        "new copy done dot must be the visible one",
      );
      assert.equal(
        isElementVisiblyShown(env.doc, oldDots[0]!),
        false,
        "legacy 900c50c done dot must be hidden via CSS without removing it",
      );
      assert.equal(oldDots[0]!.isConnected, true, "legacy 900c50c done dot must NOT be removed from DOM");
    } finally {
      disposeNew();
      disposeLegacy();
    }
    assert.equal(
      env.doc.querySelectorAll(`[data-testid="${SUBAGENTS_NATIVE_PILL_DONE_DOT_TESTID}"]`).length,
      0,
      "dispose() must remove our own Wave-5 native done dot",
    );
  });
});

// ===========================================================================
// F2 (RED -> GREEN): Whole-list rebuild by host app (new row DOM node for the
// same workspaceId) must record 0 foreign-remove flaps; real removal records 1.
// ===========================================================================

test("R3-F2: whole-list rebuild replacing row nodes records 0 foreign-remove flaps; true foreign removal records 1", async () => {
  const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
  const list = env.doc.createElement("div");
  list.id = "list";
  const rowA = env.doc.createElement("div");
  rowA.setAttribute("data-testid", "sidebar-workspace-row-local:ws-alpha");
  rowA.setAttribute("aria-selected", "true");
  rowA.textContent = "Session A";
  const rowB = env.doc.createElement("div");
  rowB.setAttribute("data-testid", "sidebar-workspace-row-local:ws-beta");
  rowB.textContent = "Session B";
  list.appendChild(rowA);
  list.appendChild(rowB);
  const activeTab = env.doc.createElement("div");
  activeTab.setAttribute("data-testid", "workspace-tab-agent_agent-alpha");
  activeTab.setAttribute("aria-selected", "true");
  env.doc.body.appendChild(activeTab);

  env.doc.body.appendChild(list);

  const tree = makeSampleTree();
  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async () => ({ ok: true, action: "tree", trees: [tree] })) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await waitUntil(
        () => Boolean(env.doc.querySelector(`[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"]`)),
        3_000,
      );
      assert.equal(getFlapAggregate(env.win).totalFlaps, 0, "initial mount must have 0 flaps");

      // Host app rebuilds the entire sidebar list with brand-new row nodes (same workspaceId)
      const freshList = env.doc.createElement("div");
      freshList.id = "list";
      const freshRowB = env.doc.createElement("div");
      freshRowB.setAttribute("data-testid", "sidebar-workspace-row-local:ws-beta");
      freshRowB.textContent = "Session B";
      const freshRowA = env.doc.createElement("div");
      freshRowA.setAttribute("data-testid", "sidebar-workspace-row-local:ws-alpha");
      freshRowA.setAttribute("aria-selected", "true");
      freshRowA.textContent = "Session A";
      freshList.appendChild(freshRowB);
      freshList.appendChild(freshRowA);
      list.replaceWith(freshList);

      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);
      await waitUntil(
        () =>
          freshRowA.nextElementSibling?.getAttribute("data-testid") ===
          SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        3_000,
      );

      const afterRebuild = getFlapAggregate(env.win);
      assert.equal(
        afterRebuild.counts[`${SUBAGENTS_FLAP_MODULE}|${SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE}|remove|foreign`] ?? 0,
        0,
        `whole-list rebuild must NOT record foreign-remove flap (got ${JSON.stringify(afterRebuild.counts)})`,
      );
      assert.equal(afterRebuild.totalFlaps, 0, "whole-list rebuild must record 0 total flaps");

      // Now simulate a REAL foreign removal while freshRowA stays connected
      const mountedBlock = freshRowA.nextElementSibling;
      assert.ok(mountedBlock);
      mountedBlock.remove();
      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);
      await waitUntil(
        () =>
          (getFlapAggregate(env.win).counts[
            `${SUBAGENTS_FLAP_MODULE}|${SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE}|remove|foreign`
          ] ?? 0) >= 1,
        3_000,
      );
      assert.equal(
        getFlapAggregate(env.win).counts[
          `${SUBAGENTS_FLAP_MODULE}|${SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE}|remove|foreign`
        ],
        1,
        "true foreign removal while same row stays connected must still record 1 flap",
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// E9 / E10 (RED -> GREEN): Real legacy-900c50c + w5 commit pills
// ===========================================================================

test("R3-E9/E10-commit: real legacy-900c50c (unattributed & both-known) never strips commit pill, installs own style, navigates once, and stops attr ping-pong", async (t) => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) {
    console.log("已跳过: R3-E9/E10-commit (legacy-900c50c 目录不存在)");
    t.skip("已跳过: legacy-900c50c 目录不存在");
    return;
  }
  const legacyMod = (await import(
    pathToFileURL(path.join(legacyDir, "client", "commit-origin-web.ts")).href
  )) as {
    installCommitOriginPills: typeof installCommitOriginPills;
  };

  const baseResult = {
    sha: "abc1234",
    fullSha: "abc1234567890",
    repoPath: null,
    repoName: "sample-repo",
    subject: "fix pill stability",
    committedAt: new Date().toISOString(),
    candidatesChecked: 2,
    unreadableSessions: 0,
    firstMentionAt: null,
    lagSeconds: 5,
    mentioningSessions: 1,
    evidenceStrength: "strong" as const,
    evidence: "matched",
    origin: null,
  };
  const originSession = {
    agentId: "11111111-1111-4111-8111-111111111111",
    shortId: "1111111",
    agentTitle: "Origin Session",
    workspaceTitle: "Origin Session",
    workspaceId: "wks_origin_1",
    provider: "claude",
    model: "claude-opus-5-5",
    status: "idle",
  };

  // Scenario A: legacy starts first (creates old stylesheet) and returns unattributed; new returns attributed
  {
    const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
    const msg = env.doc.createElement("div");
    msg.setAttribute("data-testid", "assistant-message");
    const p = env.doc.createElement("p");
    const code = env.doc.createElement("code");
    code.textContent = "abc1234";
    p.appendChild(code);
    msg.appendChild(p);
    const noise = env.doc.createElement("div");
    env.doc.body.appendChild(msg);
    env.doc.body.appendChild(noise);

    const mkClient = (status: "attributed" | "unattributed"): CommitOriginWebClient => ({
      getLocale: () => "en",
      call: (async () => ({
        ok: true,
        results: [
          {
            ...baseResult,
            status,
            origin: status === "attributed" ? originSession : null,
          },
        ],
      })) as unknown as CommitOriginWebClient["call"],
    });

    await withR3Globals(env, async () => {
      const disposeLegacy = legacyMod.installCommitOriginPills(mkClient("unattributed"));
      const disposeNew = installCommitOriginPills(mkClient("attributed"));
      try {
        await waitUntil(() => code.hasAttribute(COMMIT_PILL_ATTR), 3_000);

        // Verify our own stylesheet rules for COMMIT_PILL_ATTR were installed even though legacy created its sheet first
        const styleTexts = env.doc.querySelectorAll("style").map((s) => s.textContent ?? "").join("\n");
        assert.ok(
          styleTexts.includes(`code[${COMMIT_PILL_ATTR}]`),
          `new commit pill stylesheet must style code[${COMMIT_PILL_ATTR}] even when legacy created its stylesheet first`,
        );

        let dropCount = 0;
        const obs = new env.MutationObserverCtor(() => {
          if (!code.hasAttribute(COMMIT_PILL_ATTR)) dropCount += 1;
        });
        obs.observe(code, { attributes: true });

        // Trigger multiple DOM noise ticks so legacy's observer rescans repeatedly
        for (let i = 0; i < 4; i += 1) {
          noise.textContent = `noise-${i}`;
          await sleep(160);
        }
        obs.disconnect();

        assert.equal(code.hasAttribute(COMMIT_PILL_ATTR), true, "commit pill must remain present after legacy rescans");
        assert.equal(dropCount, 0, `commit pill must drop 0 times while legacy returns unattributed (got ${dropCount})`);
      } finally {
        disposeNew();
        disposeLegacy();
      }
    });
  }

  // Scenario B: both copies know the commit (legacy installed first); click navigates once, 0 shared-attr ping-pong
  {
    const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
    const msg = env.doc.createElement("div");
    msg.setAttribute("data-testid", "assistant-message");
    const code = env.doc.createElement("code");
    code.textContent = "abc1234";
    msg.appendChild(code);
    const noise = env.doc.createElement("div");
    env.doc.body.appendChild(msg);
    env.doc.body.appendChild(noise);

    let pushStateCalls = 0;
    (env.win as Record<string, unknown>).history = {
      pushState: () => {
        pushStateCalls += 1;
      },
    };
    const mkKnown = (): CommitOriginWebClient => ({
      getLocale: () => "en",
      call: (async () => ({
        ok: true,
        results: [{ ...baseResult, status: "attributed", origin: originSession }],
      })) as unknown as CommitOriginWebClient["call"],
    });

    await withR3Globals(env, async () => {
      const disposeLegacy = legacyMod.installCommitOriginPills(mkKnown());
      const disposeNew = installCommitOriginPills(mkKnown());
      try {
        await waitUntil(
          () => code.hasAttribute(COMMIT_PILL_ATTR) && code.hasAttribute("data-vec-commit-pill"),
          3_000,
        );
        await sleep(300);

        let attrWrites = 0;
        const obs = new env.MutationObserverCtor((recs) => {
          attrWrites += recs.length;
        });
        obs.observe(code, { attributes: true });
        for (let i = 0; i < 3; i += 1) {
          noise.textContent = `steady-${i}`;
          await sleep(160);
        }
        obs.disconnect();
        assert.equal(attrWrites, 0, `both-known commit pill must have 0 idle attr rewrites (got ${attrWrites})`);

        code.click();
        assert.equal(pushStateCalls, 1, `clicking doubly-decorated commit pill must navigate strictly once (got ${pushStateCalls})`);
      } finally {
        disposeNew();
        disposeLegacy();
      }
    });
  }
});

// ===========================================================================
// E9 / E10 (RED -> GREEN): Real legacy-900c50c + w5 entity GitHub repo pills
// ===========================================================================

test("R3-E9/E10-entity: real legacy-900c50c (not_found & both-known) never strips GitHub pill, installs own style, opens once, and stops attr ping-pong", async (t) => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) {
    console.log("已跳过: R3-E9/E10-entity (legacy-900c50c 目录不存在)");
    t.skip("已跳过: legacy-900c50c 目录不存在");
    return;
  }
  const legacyMod = (await import(
    pathToFileURL(path.join(legacyDir, "client", "entity-link-web.ts")).href
  )) as {
    installEntityLinkEnhancer: typeof installEntityLinkEnhancer;
  };

  const makeClient = (known: boolean, onOpen: () => void): EntityLinkWebClient => ({
    getLocale: () => "en",
    openEntityLink: async (input) => {
      onOpen();
      return {
        ok: true,
        openUrl: input.url,
        openedVia: "server-open",
        notionAppInstalled: false,
        message: "ok",
      };
    },
    resolveEntities: async (input) => {
      const toks = (input as { tokens?: Array<string | { token?: string; raw?: string }> }).tokens ?? [];
      const results = toks.map((item) => {
        const token = typeof item === "string" ? item : (item.token ?? item.raw ?? "");
        return {
          token,
          kind: known ? ("github_repo" as const) : ("not_found" as const),
          canonicalId: known ? token : null,
          title: known ? token : null,
          compactId: null,
          parentLabel: null,
          icon: null,
          webUrl: known ? `https://github.com/${token}` : null,
          notionSoUrl: null,
          desktopUrl: null,
          source: known ? ("github_api" as const) : ("not_found" as const),
          checkedAt: new Date().toISOString(),
        };
      });
      return {
        ok: true,
        results,
        notionTokenConfigured: false,
        notionAppInstalled: false,
        githubTokenConfigured: true,
        cacheCount: 0,
        githubCacheCount: known ? 1 : 0,
        durationMs: 1,
      };
    },
  });

  // Scenario A: legacy starts first and returns not_found; new returns verified github_repo
  {
    const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
    const msg = env.doc.createElement("div");
    msg.setAttribute("data-testid", "assistant-message");
    const code = env.doc.createElement("code");
    code.textContent = "acme/widget";
    msg.appendChild(code);
    const noise = env.doc.createElement("div");
    env.doc.body.appendChild(msg);
    env.doc.body.appendChild(noise);

    await withR3Globals(env, async () => {
      const disposeLegacy = legacyMod.installEntityLinkEnhancer(makeClient(false, () => {}));
      const disposeNew = installEntityLinkEnhancer(makeClient(true, () => {}));
      try {
        await waitUntil(() => code.hasAttribute(GITHUB_REPO_PILL_ATTR), 3_000);

        const styleTexts = env.doc.querySelectorAll("style").map((s) => s.textContent ?? "").join("\n");
        assert.ok(
          styleTexts.includes(`code[${GITHUB_REPO_PILL_ATTR}]`),
          `new entity stylesheet must style code[${GITHUB_REPO_PILL_ATTR}] even when legacy created its stylesheet first`,
        );

        let dropCount = 0;
        const obs = new env.MutationObserverCtor(() => {
          if (!code.hasAttribute(GITHUB_REPO_PILL_ATTR)) dropCount += 1;
        });
        obs.observe(code, { attributes: true });

        for (let i = 0; i < 4; i += 1) {
          noise.textContent = `gh-noise-${i}`;
          await sleep(160);
        }
        obs.disconnect();

        assert.equal(code.hasAttribute(GITHUB_REPO_PILL_ATTR), true, "GitHub repo pill must remain present when legacy returns not_found");
        assert.equal(dropCount, 0, `GitHub repo pill must drop 0 times when legacy returns not_found (got ${dropCount})`);
      } finally {
        disposeNew();
        disposeLegacy();
      }
    });
  }

  // Scenario B: both copies know acme/shared-repo (fresh token, not cached from Scenario A; legacy installed first); 1 click -> 1 open, 0 idle attr rewrites
  {
    const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
    const msg = env.doc.createElement("div");
    msg.setAttribute("data-testid", "assistant-message");
    const code = env.doc.createElement("code");
    code.textContent = "acme/shared-repo";
    msg.appendChild(code);
    const noise = env.doc.createElement("div");
    env.doc.body.appendChild(msg);
    env.doc.body.appendChild(noise);

    let newOpens = 0;
    let legacyOpens = 0;
    await withR3Globals(env, async () => {
      const disposeLegacy = legacyMod.installEntityLinkEnhancer(makeClient(true, () => { legacyOpens += 1; }));
      const disposeNew = installEntityLinkEnhancer(makeClient(true, () => { newOpens += 1; }));
      try {
        await waitUntil(
          () => code.hasAttribute(GITHUB_REPO_PILL_ATTR) && code.hasAttribute("data-vec-github-repo-pill"),
          3_000,
        );
        assert.equal(code.hasAttribute("data-vec-github-repo-pill"), true, "legacy must also decorate acme/shared-repo in Scenario B");
        assert.equal(code.hasAttribute(GITHUB_REPO_PILL_ATTR), true, "new copy must decorate acme/shared-repo in Scenario B");
        await sleep(300);

        let attrWrites = 0;
        const obs = new env.MutationObserverCtor((recs) => {
          attrWrites += recs.length;
        });
        obs.observe(code, { attributes: true });
        for (let i = 0; i < 3; i += 1) {
          noise.textContent = `gh-steady-${i}`;
          await sleep(160);
        }
        obs.disconnect();
        assert.equal(attrWrites, 0, `both-known GitHub pill must have 0 idle attr rewrites (got ${attrWrites})`);

        code.click();
        await sleep(30);
        assert.equal(newOpens, 1, `new copy must handle click once (got ${newOpens})`);
        assert.equal(legacyOpens, 0, `legacy copy listener must be suppressed on doubly-decorated pill (got ${legacyOpens})`);
      } finally {
        disposeNew();
        disposeLegacy();
      }
    });
  }
});

// ===========================================================================
// E11: Flap recorder coverage for commit-origin:commit-pill and entity-link:entity-pill
// ===========================================================================

test("R3-E11: recorder counts foreign removal on same connected element+text for commit & entity pills, ignores text reuse and own removal", async () => {
  assert.ok(MONITORED_FLAP_SURFACES.includes(`${COMMIT_ORIGIN_FLAP_MODULE}:${COMMIT_ORIGIN_PILL_FLAP_SURFACE}`));
  assert.ok(MONITORED_FLAP_SURFACES.includes(`${ENTITY_LINK_FLAP_MODULE}:${ENTITY_LINK_PILL_FLAP_SURFACE}`));

  // 1. Commit pill foreign removal vs text reuse vs own removal
  {
    const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
    const msg = env.doc.createElement("div");
    msg.setAttribute("data-testid", "assistant-message");
    const code = env.doc.createElement("code");
    code.textContent = "abc1234";
    msg.appendChild(code);
    env.doc.body.appendChild(msg);

    const state = createCommitOriginState();
    const originSession = {
      agentId: "22222222-2222-4222-8222-222222222222",
      shortId: "2222222",
      agentTitle: "Origin",
      workspaceTitle: "Origin",
      workspaceId: "wks_origin_2",
      projectId: null,
      projectName: null,
      provider: "claude",
      model: "claude-opus-5-5",
      status: "idle",
    };
    const mkDone = (sha: string, status: "attributed" | "unattributed") => ({
      kind: "done" as const,
      at: Date.now(),
      result: {
        sha,
        fullSha: `${sha}000000`,
        repoPath: null,
        repoName: "repo",
        subject: "s",
        committedAt: new Date().toISOString(),
        candidatesChecked: 1,
        unreadableSessions: 0,
        firstMentionAt: null,
        lagSeconds: 1,
        mentioningSessions: 1,
        evidenceStrength: "strong" as const,
        evidence: "e",
        status,
        origin: status === "attributed" ? originSession : null,
      },
    });
    state.cache.set("abc1234", mkDone("abc1234", "attributed"));
    state.cache.set("def5678", mkDone("def5678", "attributed"));

    await withR3Globals(env, () => {
      enhanceCommitOriginPills(state, env.doc as unknown as Document, env.win, "en");
      assert.equal(code.hasAttribute(COMMIT_PILL_ATTR), true);
      assert.equal(getFlapAggregate(env.win).totalFlaps, 0);

      // Foreign removal while same connected element keeps text "abc1234" -> 1 flap
      code.removeAttribute(COMMIT_PILL_ATTR);
      enhanceCommitOriginPills(state, env.doc as unknown as Document, env.win, "en");
      assert.equal(
        getFlapAggregate(env.win).counts[`${COMMIT_ORIGIN_FLAP_MODULE}|${COMMIT_ORIGIN_PILL_FLAP_SURFACE}|remove|foreign`],
        1,
      );

      // React reuses the same <code> element for a different hash and drops attr -> 0 additional flaps
      code.textContent = "def5678";
      code.removeAttribute(COMMIT_PILL_ATTR);
      enhanceCommitOriginPills(state, env.doc as unknown as Document, env.win, "en");
      assert.equal(
        getFlapAggregate(env.win).counts[`${COMMIT_ORIGIN_FLAP_MODULE}|${COMMIT_ORIGIN_PILL_FLAP_SURFACE}|remove|foreign`],
        1,
      );

      // Own removal when status becomes unattributed -> 0 additional flaps
      state.cache.set("def5678", mkDone("def5678", "unattributed"));
      enhanceCommitOriginPills(state, env.doc as unknown as Document, env.win, "en");
      assert.equal(code.hasAttribute(COMMIT_PILL_ATTR), false);
      assert.equal(
        getFlapAggregate(env.win).counts[`${COMMIT_ORIGIN_FLAP_MODULE}|${COMMIT_ORIGIN_PILL_FLAP_SURFACE}|remove|foreign`],
        1,
      );
    });
  }

  // 2. Entity pill foreign removal vs own dispose
  {
    const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
    const msg = env.doc.createElement("div");
    msg.setAttribute("data-testid", "assistant-message");
    const code = env.doc.createElement("code");
    code.textContent = "acme/widget";
    msg.appendChild(code);
    env.doc.body.appendChild(msg);

    const client: EntityLinkWebClient = {
      getLocale: () => "en",
      openEntityLink: async (input) => ({
        ok: true,
        openUrl: input.url,
        openedVia: "server-open",
        notionAppInstalled: false,
        message: "ok",
      }),
      resolveEntities: async () => ({
        ok: true,
        results: [
          {
            token: "acme/widget",
            kind: "github_repo",
            canonicalId: "acme/widget",
            title: "acme/widget",
            compactId: null,
            parentLabel: null,
            icon: null,
            webUrl: "https://github.com/acme/widget",
            notionSoUrl: null,
            desktopUrl: null,
            source: "github_api" as const,
            checkedAt: new Date().toISOString(),
          },
        ],
        notionTokenConfigured: false,
        notionAppInstalled: false,
        githubTokenConfigured: true,
        cacheCount: 0,
        githubCacheCount: 1,
        durationMs: 1,
      }),
    };

    await withR3Globals(env, async () => {
      const dispose = installEntityLinkEnhancer(client);
      try {
        await waitUntil(() => code.hasAttribute(GITHUB_REPO_PILL_ATTR), 3_000);
        assert.equal(getFlapAggregate(env.win).totalFlaps, 0);

        code.removeAttribute(GITHUB_REPO_PILL_ATTR);
        (globalThis as unknown as Record<string, { scanNow?: () => void }>).__paseoFinderEntityLinks?.scanNow?.();
        assert.equal(
          getFlapAggregate(env.win).counts[`${ENTITY_LINK_FLAP_MODULE}|${ENTITY_LINK_PILL_FLAP_SURFACE}|remove|foreign`],
          1,
        );
      } finally {
        dispose();
      }
      assert.equal(
        getFlapAggregate(env.win).counts[`${ENTITY_LINK_FLAP_MODULE}|${ENTITY_LINK_PILL_FLAP_SURFACE}|remove|foreign`],
        1,
        "own dispose must not add flaps",
      );
    });
  }
});

// ===========================================================================
// E13: F6 (sticky hide for orphaned cadence badge), F7 (sticky hide for
// orphaned inline chip & callout button), F8 (0 native pill flash on Clear),
// F10 (prune removed rows from cadence tracker)
// ===========================================================================

test("R3-E13-F6/F10: orphaned legacy cadence badge stays hidden when schedule disappears and removed rows are pruned from tracker", async () => {
  const env = makeR3Env("/workspace/local:ws-f6");
  const rowA = env.doc.createElement("div");
  rowA.setAttribute("data-testid", "sidebar-workspace-row-local:ws-f6");
  const wrapA = env.doc.createElement("div");
  const oldBadgeA = env.doc.createElement("span");
  oldBadgeA.setAttribute("data-testid", `${LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}ws-f6`);
  const titleA = env.doc.createElement("span");
  titleA.textContent = "Job F6";
  wrapA.appendChild(oldBadgeA);
  wrapA.appendChild(titleA);
  rowA.appendChild(wrapA);
  env.doc.body.appendChild(rowA);

  const sched = {
    id: "sched_f6",
    name: "Job F6",
    source: "paseo",
    status: "active",
    cron: "0 * * * *",
    nextRunAt: "2026-12-15T06:00:00.000Z",
    lastRunAt: "2026-12-15T05:00:00.000Z",
    lastRunStatus: "completed",
    runCount: 1,
    runs: [
      {
        id: "r1",
        status: "succeeded",
        startedAt: "2026-12-15T05:00:00.000Z",
        workspaceId: "ws-f6",
        workspaceName: "Job F6",
      },
    ],
  } as unknown as ScheduleRunsSummary;

  await withR3Globals(env, () => {
    const run = (hasSched: boolean) =>
      decorateSchedulesDomOnDocument(env.doc as unknown as MinimalScheduleDomDocument, {
        schedulesById: new Map(),
        totals: { totalSchedules: hasSched ? 1 : 0, schedulesWithRuns: hasSched ? 1 : 0, totalRuns: hasSched ? 1 : 0 },
        isZh: false,
        win: env.win,
        nowMs: Date.parse("2026-12-15T05:05:00.000Z"),
        onOpenDrawer: () => {},
        findCadenceForWorkspace: (wsId) => (hasSched && wsId === "ws-f6" ? sched : null),
      });

    run(true);
    assert.ok(rowA.querySelector(`[data-testid="${SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}ws-f6"]`));
    assert.equal(isElementVisiblyShown(env.doc, oldBadgeA), false, "old badge hidden while Wave-5 mounted");
    assert.equal(getCadenceMountedTrackerSizeForTesting(env.doc as unknown as MinimalScheduleDomDocument), 1);

    // F6: schedule deleted -> new badge removed, old orphaned badge MUST stay hidden
    run(false);
    assert.equal(rowA.querySelector(`[data-testid="${SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}ws-f6"]`), null);
    assert.equal(isElementVisiblyShown(env.doc, oldBadgeA), false, "F6: orphaned legacy badge must NOT reappear when schedule is deleted");

    // F10: re-mount then remove rowA from DOM -> tracker entry must be pruned to 0
    run(true);
    assert.equal(getCadenceMountedTrackerSizeForTesting(env.doc as unknown as MinimalScheduleDomDocument), 1);
    rowA.remove();
    run(true);
    assert.equal(
      getCadenceMountedTrackerSizeForTesting(env.doc as unknown as MinimalScheduleDomDocument),
      0,
      "F10: tracker must prune entries for removed sidebar rows",
    );
  });
});

test("R3-E13-F7/F8: orphaned 51dd19be callout button & inline chip stay hidden after upgrade, and clicking Clear keeps native pill hidden (0 flash)", async () => {
  const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");

  // Orphaned 51dd19be artifacts present at startup (F7)
  const list = env.doc.createElement("div");
  const rowA = env.doc.createElement("div");
  rowA.setAttribute("data-testid", "sidebar-workspace-row-local:ws-alpha");
  rowA.setAttribute("aria-selected", "true");
  const orphaned51Block = env.doc.createElement("div");
  orphaned51Block.className = "pff-tree-block";
  orphaned51Block.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  orphaned51Block.setAttribute("data-paseo-finder-injected", "true");
  list.appendChild(rowA);
  list.appendChild(orphaned51Block);

  const badge = env.doc.createElement("div");
  badge.setAttribute("data-testid", "tool-call-badge");
  const oldChip = env.doc.createElement("span");
  oldChip.setAttribute("data-testid", LEGACY_INLINE_CHIP_TESTID);
  badge.appendChild(oldChip);

  const callout = env.doc.createElement("div");
  callout.setAttribute("data-testid", "parent-agent-callout");
  const oldOpenRoot = env.doc.createElement("button");
  oldOpenRoot.setAttribute("data-testid", LEGACY_CALLOUT_OPEN_ROOT_TESTID);
  callout.appendChild(oldOpenRoot);

  // Native subagents track + composer for F8 Clear test
  const track = env.doc.createElement("div");
  track.setAttribute("data-testid", "subagents-track");
  const nativeHeader = env.doc.createElement("div");
  nativeHeader.setAttribute("data-testid", "subagents-track-header");
  nativeHeader.textContent = "2 subagents";
  const nativeArchiveBtn = env.doc.createElement("button");
  nativeArchiveBtn.setAttribute("data-testid", "subagents-track-archive-finished");
  let nativeArchiveClicked = false;
  nativeArchiveBtn.addEventListener("click", () => {
    nativeArchiveClicked = true;
    // Simulate Paseo removing the native track asynchronously 40ms later
    setTimeout(() => track.remove(), 40);
  });
  track.appendChild(nativeHeader);
  track.appendChild(nativeArchiveBtn);

  const composerWrap = env.doc.createElement("div");
  const composer = env.doc.createElement("div");
  composer.setAttribute("data-testid", "agent-composer");
  composerWrap.appendChild(composer);

  const activeTab = env.doc.createElement("div");
  activeTab.setAttribute("data-testid", "workspace-tab-agent_agent-alpha");
  activeTab.setAttribute("aria-selected", "true");
  env.doc.body.appendChild(activeTab);

  env.doc.body.appendChild(list);
  env.doc.body.appendChild(badge);
  env.doc.body.appendChild(callout);
  env.doc.body.appendChild(track);
  env.doc.body.appendChild(composerWrap);

  const tree = makeSampleTree();
  tree.agentStatus = "idle";
  tree.subagentSummary = { ...tree.subagentSummary, running: 0, completed: 2 };
  tree.flatSubagents = tree.flatSubagents.map((s) => ({ ...s, status: "completed" as const }));

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async () => ({ ok: true, action: "tree", trees: [tree] })) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      // F7: orphaned 51dd19be block removed and orphaned chip + callout button hidden immediately
      assert.equal(orphaned51Block.isConnected, false, "orphaned 51dd19be block swept");
      assert.equal(isElementVisiblyShown(env.doc, oldChip), false, "F7: orphaned 51dd19be inline chip must stay hidden");
      assert.equal(isElementVisiblyShown(env.doc, oldOpenRoot), false, "F7: orphaned 51dd19be callout open-root button must stay hidden");

      await waitUntil(
        () => Boolean(env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_ARCHIVE_BTN_TESTID}"]`)),
        3_000,
      );
      const clearBtn = env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_ARCHIVE_BTN_TESTID}"]`);
      assert.ok(clearBtn, "Clear finished button must mount");

      // F8: click Clear and sample visibility continuously until native track is removed
      clearBtn.click();
      let visibleSamples = 0;
      for (let i = 0; i < 12; i += 1) {
        if (track.isConnected && isElementVisiblyShown(env.doc, nativeHeader)) {
          visibleSamples += 1;
        }
        await sleep(10);
      }
      assert.equal(nativeArchiveClicked, true, "native archive button must be triggered");
      assert.equal(visibleSamples, 0, `F8: native subagents pill must NEVER flash visible after Clear (got ${visibleSamples} visible samples)`);
    } finally {
      dispose();
    }
  });
});
