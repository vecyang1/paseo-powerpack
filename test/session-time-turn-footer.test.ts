import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getFlapAggregate,
  resetDomObserverBusForTests,
  setFlapClockForTests,
  subscribeDomMutations,
  type DomMutationRecordLike,
} from "../client/dom-observer-bus";
import {
  TURN_SYNC_BACKOFF_ADJACENT_FRAME_MS,
  TURN_SYNC_BACKOFF_FRAME_RATE_MS,
  TURN_SYNC_BACKOFF_MS,
  TURN_SYNC_BACKOFF_QUIET_MS,
  TURN_SYNC_BACKOFF_STREAK_FRAMES,
  applyTurnButtonDomText,
  decorateSessionTimestampsDom,
  ensureSessionTimeStyles,
  extractTimestampFromReactFiber,
  installDesktopSessionTimeEnhancer,
  syncSessionTimePreferences,
  writeLeafElementText,
} from "../client/session-time-web";
import * as sessionTime from "../client/session-time-web";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Minimal DOM mock supporting real childNodes (text nodeType=3 & element nodeType=1)
// AND firstElementChild (catches R7 as well as R7b).
// ---------------------------------------------------------------------------

interface MiniTextNode {
  nodeType: 3;
  nodeValue: string;
  parentElement: MiniEl | null;
  readonly textContent: string;
}

class MiniEl {
  nodeType = 1 as const;
  tagName: string;
  id = "";
  attrs = new Map<string, string>();
  childNodes: Array<MiniEl | MiniTextNode> = [];
  parentElement: MiniEl | null = null;
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  textContentSets = 0;
  nodeValueSets = 0;
  setAttributeCalls: Array<{ name: string; value: string }> = [];

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      this.attrs.set(k, v);
      if (k === "id") this.id = v;
    }
  }

  get children(): MiniEl[] {
    return this.childNodes.filter((n): n is MiniEl => n.nodeType === 1);
  }

  get firstChild(): MiniEl | MiniTextNode | null {
    return this.childNodes[0] ?? null;
  }

  get firstElementChild(): MiniEl | null {
    return this.children[0] ?? null;
  }

  get lastElementChild(): MiniEl | null {
    const els = this.children;
    return els.length ? els[els.length - 1]! : null;
  }

  get textContent(): string {
    return this.childNodes
      .map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent))
      .join("");
  }

  set textContent(val: string) {
    this.textContentSets += 1;
    const text = String(val ?? "");
    const self = this;
    const textNode: MiniTextNode = {
      nodeType: 3,
      get nodeValue() {
        return this._v;
      },
      set nodeValue(next: string) {
        self.nodeValueSets += 1;
        this._v = next;
      },
      parentElement: this,
      get textContent() {
        return this._v;
      },
      _v: text,
    } as MiniTextNode & { _v: string };
    this.childNodes = text.length > 0 ? [textNode] : [];
  }

  appendTextNode(initial: string): MiniTextNode {
    const self = this;
    const textNode = {
      nodeType: 3 as const,
      _v: initial,
      get nodeValue() {
        return this._v;
      },
      set nodeValue(next: string) {
        self.nodeValueSets += 1;
        this._v = next;
      },
      parentElement: this as MiniEl | null,
      get textContent() {
        return this._v;
      },
    };
    this.childNodes.push(textNode);
    return textNode;
  }

  appendChild<T extends MiniEl>(child: T): T {
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.setAttributeCalls.push({ name, value });
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    if (name === "id" && this.id) return this.id;
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "id") this.id = "";
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn({});
  }

  querySelectorAll(selector: string): MiniEl[] {
    const out: MiniEl[] = [];
    const parts: string[] = [];
    let cur = "";
    let depth = 0;
    for (const ch of selector) {
      if (ch === "[") depth += 1;
      else if (ch === "]") depth = Math.max(0, depth - 1);
      if (ch === "," && depth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur.trim());
    const matchOne = (el: MiniEl, sel: string): boolean => {
      if (sel === '[dir="auto"]') return el.getAttribute("dir") === "auto";
      if (sel === '[data-testid="sidebar-workspace-timestamp"]') {
        return el.getAttribute("data-testid") === "sidebar-workspace-timestamp";
      }
      if (sel === '[data-testid="command-center-result-timestamp"]') {
        return el.getAttribute("data-testid") === "command-center-result-timestamp";
      }
      if (sel.includes('aria-label*=", ended "') && sel.includes('[role="button"]')) {
        const aria = el.getAttribute("aria-label") ?? "";
        return el.getAttribute("role") === "button" && aria.includes(", ended ");
      }
      if (sel.includes("data-paseo-turn-base-duration")) {
        return (
          el.getAttribute("role") === "button" &&
          el.getAttribute("data-paseo-turn-base-duration") !== null
        );
      }
      return false;
    };
    const walk = (node: MiniEl) => {
      for (const ch of node.children) {
        if (parts.some((p) => matchOne(ch, p))) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MiniEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function createMiniDoc() {
  const head = new MiniEl("head");
  const body = new MiniEl("body");
  const root = new MiniEl("html");
  root.appendChild(head);
  root.appendChild(body);
  const doc = {
    head,
    body,
    documentElement: root,
    createElement: (tag: string) => new MiniEl(tag),
    getElementById: (id: string) => {
      const find = (el: MiniEl): MiniEl | null => {
        if (el.id === id) return el;
        for (const c of el.children) {
          const hit = find(c);
          if (hit) return hit;
        }
        return null;
      };
      return find(root);
    },
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    querySelector: (sel: string) => root.querySelector(sel),
  };
  return { doc: doc as unknown as Document, head, body, root };
}

// ---------------------------------------------------------------------------
// Real CSS rule parser + selector evaluator for hover lock verification
// (evaluates EVERY rule in the stylesheet; catches R8 unscoped rules & L4 :first-child)
// ---------------------------------------------------------------------------

interface ParsedCssRule {
  selectors: string[];
  declarations: Record<string, string>;
}

function splitCssList(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let bracket = 0;
  let paren = 0;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && input[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    if (ch === "," && bracket === 0 && paren === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseStylesheetRules(css: string): ParsedCssRule[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: ParsedCssRule[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const selectors = splitCssList(m[1]!.trim());
    const declarations: Record<string, string> = {};
    for (const decl of m[2]!.split(";")) {
      const colon = decl.indexOf(":");
      if (colon <= 0) continue;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      const val = decl.slice(colon + 1).trim();
      if (prop && val) declarations[prop] = val;
    }
    rules.push({ selectors, declarations });
  }
  return rules;
}

function matchCompoundOnMiniEl(el: MiniEl, compound: string): boolean {
  let rest = compound.trim();
  if (!rest) return false;

  // Optional tag prefix
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith("[")) {
      const end = rest.indexOf("]");
      if (end < 0) return false;
      const inner = rest.slice(1, end);
      rest = rest.slice(end + 1);
      const eqIdx = inner.indexOf("=");
      if (eqIdx < 0) {
        if (el.getAttribute(inner.trim()) === null) return false;
      } else {
        const opChar = inner[eqIdx - 1];
        const isOp = opChar === "*" || opChar === "^" || opChar === "$";
        const attr = (isOp ? inner.slice(0, eqIdx - 1) : inner.slice(0, eqIdx)).trim();
        const rawVal = inner.slice(eqIdx + 1).trim();
        const val = rawVal.replace(/^["']|["']$/g, "");
        const actual = el.getAttribute(attr);
        if (actual === null) return false;
        if (opChar === "*") {
          if (!actual.includes(val)) return false;
        } else if (opChar === "^") {
          if (!actual.startsWith(val)) return false;
        } else if (opChar === "$") {
          if (!actual.endsWith(val)) return false;
        } else if (actual !== val) {
          return false;
        }
      }
      continue;
    }
    if (rest.startsWith(":first-child")) {
      rest = rest.slice(":first-child".length);
      const siblings = el.parentElement?.children ?? [];
      if (siblings[0] !== el) return false;
      continue;
    }
    if (rest.startsWith(":last-child")) {
      rest = rest.slice(":last-child".length);
      const siblings = el.parentElement?.children ?? [];
      if (siblings[siblings.length - 1] !== el) return false;
      continue;
    }
    if (rest.startsWith(":not(")) {
      let depth = 0;
      let closeIdx = -1;
      for (let i = 4; i < rest.length; i += 1) {
        if (rest[i] === "(") depth += 1;
        else if (rest[i] === ")") {
          depth -= 1;
          if (depth === 0) {
            closeIdx = i;
            break;
          }
        }
      }
      if (closeIdx < 0) return false;
      const innerSel = rest.slice(5, closeIdx).trim();
      rest = rest.slice(closeIdx + 1);
      // Supports simple & adjacent sibling selectors inside :not(...)
      if (matchesCssSelector(el, innerSel)) return false;
      continue;
    }
    // Unsupported pseudo/token -> conservatively do not match
    return false;
  }
  return true;
}

function tokenizeComplexSelector(selector: string): Array<{ type: "compound" | "comb"; value: string }> {
  const tokens: Array<{ type: "compound" | "comb"; value: string }> = [];
  let cur = "";
  let bracket = 0;
  let paren = 0;
  let quote: string | null = null;
  const flush = () => {
    if (cur.trim()) tokens.push({ type: "compound", value: cur.trim() });
    cur = "";
  };
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && selector[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    if (bracket === 0 && paren === 0 && (ch === ">" || ch === "+")) {
      flush();
      if (tokens.length && tokens[tokens.length - 1]!.type === "comb" && tokens[tokens.length - 1]!.value === " ") {
        tokens.pop();
      }
      tokens.push({ type: "comb", value: ch });
      continue;
    }
    if (bracket === 0 && paren === 0 && /\s/.test(ch)) {
      flush();
      if (tokens.length && tokens[tokens.length - 1]!.type === "compound") {
        tokens.push({ type: "comb", value: " " });
      }
      continue;
    }
    cur += ch;
  }
  flush();
  if (tokens.length && tokens[tokens.length - 1]!.type === "comb") tokens.pop();
  return tokens;
}

function matchesCssSelector(el: MiniEl, selector: string): boolean {
  const tokens = tokenizeComplexSelector(selector);
  if (tokens.length === 0) return false;

  const matchAt = (node: MiniEl, idx: number): boolean => {
    const tok = tokens[idx]!;
    if (tok.type !== "compound") return false;
    if (!matchCompoundOnMiniEl(node, tok.value)) return false;
    if (idx === 0) return true;
    const comb = tokens[idx - 1]!;
    const prevIdx = idx - 2;
    if (prevIdx < 0) return false;
    if (comb.value === ">") {
      return node.parentElement ? matchAt(node.parentElement, prevIdx) : false;
    }
    if (comb.value === "+") {
      const sibs = node.parentElement?.children ?? [];
      const pos = sibs.indexOf(node);
      if (pos <= 0) return false;
      return matchAt(sibs[pos - 1]!, prevIdx);
    }
    if (comb.value === " ") {
      let anc = node.parentElement;
      while (anc) {
        if (matchAt(anc, prevIdx)) return true;
        anc = anc.parentElement;
      }
      return false;
    }
    return false;
  };

  return matchAt(el, tokens.length - 1);
}

function computeEffectiveFooterProps(
  rules: ParsedCssRule[],
  span: MiniEl,
  inline: { opacity: string; visibility: string },
): { opacity: number; visibility: string; tabularNums: boolean } {
  let opacity = Number(inline.opacity);
  let visibility = inline.visibility;
  let tabularNums = false;
  const matchedOnEl = (target: MiniEl) => {
    for (const rule of rules) {
      if (rule.selectors.some((s) => matchesCssSelector(target, s))) {
        if (rule.declarations["font-variant-numeric"]?.includes("tabular-nums")) {
          tabularNums = true;
        }
        if (target === span) {
          const op = rule.declarations["opacity"];
          if (op && op.includes("!important")) {
            opacity = Number.parseFloat(op);
          }
          const vis = rule.declarations["visibility"];
          if (vis && vis.includes("!important")) {
            visibility = vis.replace(/\s*!important/i, "").trim();
          }
        }
      }
    }
  };
  if (span.parentElement) matchedOnEl(span.parentElement);
  matchedOnEl(span);
  return { opacity, visibility, tabularNums };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("turn-footer 1: decorateSessionTimestampsDom never mutates fiber memoCache (c(29) and c(30)) and read-only fallback reads both", () => {
  assert.equal(
    "syncTurnFooterFiberMemoCache" in sessionTime,
    false,
    "syncTurnFooterFiberMemoCache must stay deleted (Invariant I6)",
  );

  for (const slotCount of [29, 30]) {
    const { doc, body } = createMiniDoc();
    syncSessionTimePreferences({ enabled: true });
    const completedAt = new Date(2026, 10, 10, 9, 55, 33);
    const nowMs = new Date(2026, 10, 10, 10, 5, 33).getTime();

    const btn = new MiniEl("div", {
      role: "button",
      "aria-label": "Worked for 5m 50s, ended 9:55 AM",
    });
    const sizer = new MiniEl("div", { dir: "auto" });
    sizer.appendTextNode("Worked for 5m 50s");
    const overlay = new MiniEl("div", { dir: "auto" });
    overlay.appendTextNode("9:55 AM");
    btn.appendChild(sizer);
    btn.appendChild(overlay);
    body.appendChild(btn);

    const slots = new Array<unknown>(slotCount).fill(null);
    slots[2] = 350_000;
    slots[4] = "Worked for 5m 50s";
    slots[5] = completedAt;
    slots[6] = "9:55 AM";
    const sentinelActions = { $$typeof: Symbol.for("react.element"), type: "ActionsRow" };
    slots[19] = sentinelActions;
    const beforeSnapshot = [...slots];

    (btn as unknown as Record<string, unknown>).__reactFiber$test = {
      memoizedProps: {},
      return: {
        memoizedProps: {},
        updateQueue: { memoCache: { data: [slots] } },
        return: null,
      },
    };

    const extracted = extractTimestampFromReactFiber(btn as unknown as Element);
    assert.equal(extracted.durationMs, 350_000, `c(${slotCount}) read-only fallback durationMs`);
    assert.equal(
      extracted.completedAt?.getTime(),
      completedAt.getTime(),
      `c(${slotCount}) read-only fallback completedAt`,
    );

    decorateSessionTimestampsDom(doc, nowMs);

    assert.deepEqual(slots, beforeSnapshot, `c(${slotCount}) memoCache slots must never be mutated`);
    assert.equal(slots[19], sentinelActions, `c(${slotCount}) slot 19 actions JSX must remain untouched`);
    assert.equal(sizer.textContent, "Worked for 5m 50s · 09:55 (10m ago)");
    assert.equal(overlay.textContent, "Worked for 5m 50s · 09:55 (10m ago)");
    assert.equal(sizer.getAttribute("data-paseo-finder-desired-text"), "Worked for 5m 50s · 09:55 (10m ago)");
    assert.equal(sizer.getAttribute("data-paseo-finder-owner"), "session-time:turn-footer");
    assert.equal(overlay.getAttribute("data-paseo-finder-desired-text"), "Worked for 5m 50s · 09:55 (10m ago)");
    assert.equal(overlay.getAttribute("data-paseo-finder-owner"), "session-time:turn-footer");
  }
});

test("turn-footer 2: with 1 or 0 [dir=auto] spans, never assigns targetBtn.textContent or overwrites firstElementChild/children[0] (R7, R7b)", () => {
  // Case A: 1 [dir="auto"] span + sibling icon element -> updates only the span, preserves children
  const btnOne = new MiniEl("div", {
    role: "button",
    "data-paseo-turn-desired-text": "Worked for 5m 50s · 09:55 (10m ago)",
  });
  const onlySpan = new MiniEl("div", { dir: "auto" });
  onlySpan.appendTextNode("Worked for 5m 50s");
  const siblingIcon = new MiniEl("span", { "data-testid": "native-icon" });
  btnOne.appendChild(onlySpan);
  btnOne.appendChild(siblingIcon);

  const changedOne = applyTurnButtonDomText(btnOne as unknown as HTMLElement);
  assert.equal(changedOne, true);
  assert.equal(btnOne.textContentSets, 0, "must never assign textContent on button host");
  assert.equal(btnOne.children.length, 2, "React-owned children must survive");
  assert.equal(btnOne.firstElementChild, onlySpan, "firstElementChild identity preserved");
  assert.equal(btnOne.children[1], siblingIcon, "sibling child identity preserved");
  assert.equal(onlySpan.textContent, "Worked for 5m 50s · 09:55 (10m ago)");
  assert.equal(onlySpan.getAttribute("data-paseo-finder-desired-text"), "Worked for 5m 50s · 09:55 (10m ago)");
  assert.equal(onlySpan.getAttribute("data-paseo-finder-owner"), "session-time:turn-footer");

  // Case B: 0 [dir="auto"] spans -> skips cleanly, never touches targetBtn or firstElementChild/children[0]
  const btnZero = new MiniEl("div", {
    role: "button",
    "data-paseo-turn-desired-text": "Worked for 5m 50s · 09:55 (10m ago)",
  });
  const reactChild = new MiniEl("span", { "data-testid": "react-child" });
  reactChild.appendTextNode("Worked for 5m 50s");
  btnZero.appendChild(reactChild);
  assert.equal(btnZero.firstElementChild, reactChild, "test double must expose firstElementChild (catches R7)");

  const changedZero = applyTurnButtonDomText(btnZero as unknown as HTMLElement);
  assert.equal(changedZero, false, "0 [dir=auto] spans must skip");
  assert.equal(btnZero.textContentSets, 0, "must never assign textContent on button host");
  assert.equal(reactChild.textContentSets, 0, "must never assign firstElementChild/children[0].textContent");
  assert.equal(btnZero.firstElementChild, reactChild, "React child identity must survive intact");
  assert.equal(reactChild.textContent, "Worked for 5m 50s");

  // Case C: writeLeafElementText refuses to overwrite a React host with element children (Invariant I6)
  const hostWithChild = new MiniEl("div");
  hostWithChild.appendChild(new MiniEl("span"));
  assert.equal(writeLeafElementText(hostWithChild as unknown as HTMLElement, "oops"), false);
  assert.equal(hostWithChild.textContentSets, 0);
});

test("turn-footer 3: hover CSS covers decorated & undecorated enabled footers, adds tabular-nums, uses :not([dir=auto]+[dir=auto]) (L4), and rejects unscoped rules (R8)", () => {
  const { doc, head, body, root } = createMiniDoc();
  syncSessionTimePreferences({ enabled: true });
  ensureSessionTimeStyles(doc);
  decorateSessionTimestampsDom(doc, Date.now());

  const styleEl = head.children.find((c) => c.id === "paseo-finder-session-time-styles");
  assert.ok(styleEl, "session-time style element must be mounted");
  assert.equal(styleEl!.getAttribute("data-paseo-finder-injected"), "true", "style must be markOwned");
  assert.equal(styleEl!.getAttribute("data-paseo-finder-owner"), "session-time:style");
  assert.equal(styleEl!.getAttribute("data-paseo-finder-key"), "paseo-finder-session-time-styles");
  assert.equal(
    root.getAttribute("data-paseo-session-time"),
    "1",
    "root html element must carry data-paseo-session-time=\"1\" while session-time is enabled (RB-M3)",
  );

  const rules = parseStylesheetRules(styleEl!.textContent);
  assert.ok(rules.length >= 4, "parsed stylesheet must contain hover lock rules");

  const makeFooter = (opts: { decorated: boolean; leadingIcon?: boolean }) => {
    const btn = new MiniEl("div", {
      role: "button",
      "aria-label": "Worked for 5m 50s, ended 9:55 AM",
      ...(opts.decorated ? { "data-paseo-turn-desired-text": "Worked for 5m 50s · 09:55 (10m ago)" } : {}),
    });
    if (opts.leadingIcon) {
      btn.appendChild(new MiniEl("span", { "data-testid": "leading-icon" }));
    }
    const span0 = new MiniEl("div", { dir: "auto" });
    span0.appendTextNode("Worked for 5m 50s · 09:55 (10m ago)");
    const span1 = new MiniEl("div", { dir: "auto" });
    span1.appendTextNode("9:55 AM");
    btn.appendChild(span0);
    btn.appendChild(span1);
    body.appendChild(btn);
    return { btn, span0, span1 };
  };

  // 1. Decorated footer (with leading non-[dir="auto"] icon to prove L4 :not([dir="auto"] + [dir="auto"])!)
  const dec = makeFooter({ decorated: true, leadingIcon: true });
  const decHover0 = computeEffectiveFooterProps(rules, dec.span0, { opacity: "0", visibility: "visible" });
  const decHover1 = computeEffectiveFooterProps(rules, dec.span1, { opacity: "1", visibility: "visible" });
  assert.equal(decHover0.opacity, 1, "decorated first [dir=auto] stays opacity:1 on hover even after a leading icon (L4)");
  assert.equal(decHover1.visibility, "hidden", "decorated overlay [dir=auto] stays visibility:hidden on hover");
  assert.equal(decHover0.tabularNums, true, "decorated footer must apply font-variant-numeric: tabular-nums (RB-M3)");

  // 2. Undecorated freshly mounted footer while session-time is ENABLED (RB-M3): hover must STILL lock to span0
  const undecEnabled = makeFooter({ decorated: false, leadingIcon: true });
  const ueHover0 = computeEffectiveFooterProps(rules, undecEnabled.span0, { opacity: "0", visibility: "visible" });
  const ueHover1 = computeEffectiveFooterProps(rules, undecEnabled.span1, { opacity: "1", visibility: "visible" });
  assert.equal(ueHover0.opacity, 1, "undecorated footer under enabled root flag keeps primary span visible on hover (RB-M3)");
  assert.equal(ueHover1.visibility, "hidden", "undecorated footer under enabled root flag hides overlay span on hover (RB-M3)");

  // 3. Session-time DISABLED: root flag removed, undecorated footer keeps native Paseo hover (catches R8 unscoped rules!)
  syncSessionTimePreferences({ enabled: false });
  decorateSessionTimestampsDom(doc, Date.now());
  assert.equal(
    root.getAttribute("data-paseo-session-time"),
    null,
    "root html element must NOT carry data-paseo-session-time when session-time is disabled",
  );
  const undecDisabled = makeFooter({ decorated: false });
  const udHover0 = computeEffectiveFooterProps(rules, undecDisabled.span0, { opacity: "0", visibility: "visible" });
  const udHover1 = computeEffectiveFooterProps(rules, undecDisabled.span1, { opacity: "1", visibility: "visible" });
  assert.equal(udHover0.opacity, 0, "disabled session-time must NOT force opacity:1 on undecorated footer (R8)");
  assert.equal(
    udHover1.visibility,
    "visible",
    "disabled session-time must NOT hide native overlay span via any unscoped CSS rule (R8)",
  );

  // Restore enabled pref for subsequent tests
  syncSessionTimePreferences({ enabled: true });
});

test("turn-footer 4: sidebar timestamp updates via firstChild.nodeValue (characterData, 0 childList mutations) and stamps desired-text + owner", () => {
  const { doc, body } = createMiniDoc();
  syncSessionTimePreferences({ enabled: true });
  const enteredAt = new Date(2026, 10, 10, 9, 55, 0);
  const nowMs = new Date(2026, 10, 10, 10, 5, 0).getTime();

  const tsEl = new MiniEl("div", {
    "data-testid": "sidebar-workspace-timestamp",
    "data-paseo-entered-at": enteredAt.toISOString(),
  });
  const textNode = tsEl.appendTextNode("10m");
  body.appendChild(tsEl);

  const res = decorateSessionTimestampsDom(doc, nowMs);
  assert.equal(res.sidebarUpdated, 1);
  assert.equal(tsEl.textContentSets, 0, "must NOT assign el.textContent when single text node exists");
  assert.equal(tsEl.nodeValueSets, 1, "must write through firstChild.nodeValue (characterData)");
  assert.equal(tsEl.firstChild, textNode, "original text node identity must survive");
  assert.equal(textNode.nodeValue, "10m · 09:55");
  assert.equal(tsEl.getAttribute("data-paseo-finder-desired-text"), "10m · 09:55");
  assert.equal(tsEl.getAttribute("data-paseo-finder-owner"), "session-time:sidebar-timestamp");
  assert.equal(
    tsEl.getAttribute("data-paseo-finder-injected"),
    null,
    "React-owned timestamp must NOT carry data-paseo-finder-injected",
  );
});

test("turn-footer 5: ast-grep rule ts-no-react-memo-cache-writes flags writes (RED), allows read-only inspection, and passes repo (GREEN)", () => {
  const rulePath = path.join(PLUGIN_ROOT, "rules", "ast-grep", "ts-no-react-memo-cache-writes.yml");
  assert.ok(fs.existsSync(rulePath), `missing ast-grep rule: ${rulePath}`);

  const astGrepBin =
    ["/opt/homebrew/bin/ast-grep", "/opt/homebrew/bin/sg", "/usr/local/bin/ast-grep"].find((p) =>
      fs.existsSync(p),
    ) ?? "ast-grep";

  const scanRule = (targets: string[], cwd: string) => {
    const res = spawnSync(astGrepBin, ["scan", "--rule", rulePath, "--json", ...targets], {
      cwd,
      encoding: "utf8",
    });
    assert.ok(
      res.error == null && (res.status === 0 || res.status === 1),
      `INCONCLUSIVE: ast-grep failed (status=${res.status}, err=${res.error?.message ?? res.stderr})`,
    );
    return JSON.parse(res.stdout || "[]") as Array<{ ruleId?: string; file?: string }>;
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-memo-cache-sg-"));
  const tmpClient = path.join(tmpDir, "client");
  fs.mkdirSync(tmpClient, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(tmpClient, "bad-memo.ts"),
      [
        "export function poke(f: any, text: string) {",
        "  const data = f?.updateQueue?.memoCache?.data;",
        "  for (const slots of data) {",
        "    slots[4] = text;",
        "    slots[19] = null;",
        "  }",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmpClient, "good-memo.ts"),
      [
        "export function readOnly(f: any) {",
        "  const data = f?.updateQueue?.memoCache?.data;",
        "  if (!Array.isArray(data)) return null;",
        "  for (const slots of data) {",
        "    if (Array.isArray(slots) && slots.length >= 29) return slots[2];",
        "  }",
        "  return null;",
        "}",
      ].join("\n"),
    );

    const redHits = scanRule(["client/bad-memo.ts"], tmpDir);
    assert.ok(
      redHits.filter((h) => h.ruleId === "ts-no-react-memo-cache-writes").length >= 2,
      `RED proof must catch memoCache slot writes, got ${JSON.stringify(redHits)}`,
    );

    const negHits = scanRule(["client/good-memo.ts"], tmpDir);
    assert.equal(
      negHits.length,
      0,
      `Negative sample (read-only memoCache) must produce 0 hits, got ${JSON.stringify(negHits)}`,
    );

    const repoHits = scanRule(["client", "shared", "server", "index.server.ts", "index.client.tsx"], PLUGIN_ROOT);
    assert.equal(
      repoHits.length,
      0,
      `GREEN proof expected 0 memoCache writes across repo, got ${JSON.stringify(repoHits)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("turn-footer 6: installDesktopSessionTimeEnhancer sets root flag while enabled and clears data-paseo-session-time on dispose (RB2-T4 / N7b)", () => {
  const { doc, root } = createMiniDoc();
  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;
  const storageMap = new Map<string, string>();
  const fakeWin: any = {
    document: doc,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  };
  (doc as any).defaultView = fakeWin;
  (doc as any).visibilityState = "visible";
  (doc as any).hidden = false;
  (doc as any).addEventListener = () => {};
  (doc as any).removeEventListener = () => {};

  (globalThis as any).window = fakeWin;
  (globalThis as any).document = doc;
  try {
    syncSessionTimePreferences({ enabled: true });
    const dispose = installDesktopSessionTimeEnhancer();
    assert.equal(
      root.getAttribute("data-paseo-session-time"),
      "1",
      "enhancer must set data-paseo-session-time=\"1\" on root html while active",
    );
    dispose();
    assert.equal(
      root.getAttribute("data-paseo-session-time"),
      null,
      "dispose() must clear data-paseo-session-time from root html (RB2-T4 / N7b)",
    );
  } finally {
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
  }
});

test("turn-footer 7: D13 in-frame synchronous re-apply restores turn footer before first rAF, avoids redundant writes/scans, preserves native-refresh (0 flaps), and respects hidden/dispose", () => {
  resetDomObserverBusForTests();
  const { doc, body, root } = createMiniDoc();
  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;

  const storageMap = new Map<string, string>();
  const rafQueue = new Map<number, () => void>();
  let nextId = 1;
  const docListeners = new Map<string, Set<() => void>>();
  let observerCb: ((records?: DomMutationRecordLike[]) => void) | null = null;
  let queuedTakeRecords: DomMutationRecordLike[] = [];

  let textMutationHook: ((rec: DomMutationRecordLike) => void) | null = null;
  const attachTextHook = (el: MiniEl, hook: ((rec: DomMutationRecordLike) => void) | null) => {
    (el as any).__onTextMutate = hook;
  };
  const wrapTextNode = (parent: MiniEl, tn: MiniTextNode) => {
    const desc = Object.getOwnPropertyDescriptor(tn, "nodeValue");
    if (!desc?.get || !desc?.set) return;
    Object.defineProperty(tn, "nodeValue", {
      get: desc.get,
      set(next: string) {
        desc.set!.call(tn, next);
        const h = (parent as any).__onTextMutate as ((rec: DomMutationRecordLike) => void) | null;
        h?.({ type: "characterData", target: tn });
      },
      configurable: true,
    });
  };
  let observing = false;

  class ControllableMutationObserver {
    constructor(cb: (records?: DomMutationRecordLike[]) => void) {
      observerCb = cb;
    }
    observe() {
      observing = true;
    }
    disconnect() {
      observing = false;
      observerCb = null;
      queuedTakeRecords = [];
    }
    takeRecords() {
      const drained = queuedTakeRecords;
      queuedTakeRecords = [];
      return drained;
    }
  }
  textMutationHook = (rec: DomMutationRecordLike) => {
    if (observing) queuedTakeRecords.push(rec);
  };

  const emitMutations = (records: DomMutationRecordLike[]) => {
    observerCb?.(records);
  };
  const flushRaf = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, fn] of entries) fn();
    return entries.length;
  };

  const fakeWin: any = {
    document: doc,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    requestAnimationFrame: (cb: () => void) => {
      const id = nextId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    setTimeout: () => nextId++,
    clearTimeout: () => {},
    setInterval: () => nextId++,
    clearInterval: () => {},
    MutationObserver: ControllableMutationObserver,
  };

  (doc as any).defaultView = fakeWin;
  (doc as any).visibilityState = "visible";
  (doc as any).hidden = false;
  (doc as any).addEventListener = (type: string, fn: () => void) => {
    let s = docListeners.get(type);
    if (!s) {
      s = new Set();
      docListeners.set(type, s);
    }
    s.add(fn);
  };
  (doc as any).removeEventListener = (type: string, fn: () => void) => {
    docListeners.get(type)?.delete(fn);
  };

  // Mount an AssistantTurnFooter inside [data-testid="agent-timeline"] plus an unrelated streaming message
  const timeline = new MiniEl("div", { "data-testid": "agent-timeline" });
  const btn = new MiniEl("div", {
    role: "button",
    "aria-label": "Worked for 5m 50s, ended 2:27 PM",
  });
  const sizer = new MiniEl("span", { dir: "auto" });
  const sizerText = sizer.appendTextNode("Worked for 5m 50s");
  wrapTextNode(sizer, sizerText);
  attachTextHook(sizer, textMutationHook);
  const overlay = new MiniEl("span", { dir: "auto" });
  const overlayText = overlay.appendTextNode("2:27 PM");
  wrapTextNode(overlay, overlayText);
  attachTextHook(overlay, textMutationHook);
  btn.appendChild(sizer);
  btn.appendChild(overlay);
  timeline.appendChild(btn);

  const chatBubble = new MiniEl("div", { "data-testid": "assistant-message-body" });
  const chatText = chatBubble.appendTextNode("Streaming token");
  timeline.appendChild(chatBubble);
  body.appendChild(timeline);

  // Instrument doc.querySelectorAll to verify unrelated mutations do not trigger full-document scans
  const rawDocQsa = doc.querySelectorAll.bind(doc);
  let docQsaCalls = 0;
  (doc as any).querySelectorAll = (sel: string) => {
    docQsaCalls += 1;
    return rawDocQsa(sel);
  };

  (globalThis as any).window = fakeWin;
  (globalThis as any).document = doc;
  let scenariosRun = 0;
  try {
    syncSessionTimePreferences({ enabled: true, clockFormat: "24h" });
    const dispose = installDesktopSessionTimeEnhancer();
    try {
      const desiredText = btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      assert.ok(
        desiredText.startsWith("Worked for 5m 50s · "),
        `initial decoration should stamp desired text, got "${desiredText}"`,
      );
      assert.equal(sizer.textContent, desiredText);
      assert.equal(overlay.textContent, desiredText);

      // Scenario 1: Host rewrites turn-footer back to native text -> restored BEFORE first rAF callback executes!
      scenariosRun += 1;
      queuedTakeRecords = [];
      // Temporarily silence hook while simulating host rewrite so queuedTakeRecords captures ONLY subscriber's write
      attachTextHook(sizer, null);
      attachTextHook(overlay, null);
      sizerText.nodeValue = "Worked for 5m 50s";
      overlayText.nodeValue = "2:27 PM";
      attachTextHook(sizer, textMutationHook);
      attachTextHook(overlay, textMutationHook);
      const qsaBeforeHostRewrite = docQsaCalls;
      emitMutations([
        { type: "characterData", target: sizerText },
        { type: "characterData", target: overlayText },
      ]);
      // D28: subscriber's own writes filled queuedTakeRecords and were drained by bus takeRecords()
      assert.equal(queuedTakeRecords.length, 0, "bus takeRecords() must drain subscriber's queued writes");

      // CRITICAL D13 assertion: BEFORE flushRaf() runs, desired text is already back in DOM!
      assert.equal(
        sizer.textContent,
        desiredText,
        "turn-footer sizer must be restored synchronously BEFORE first animation frame (D13)",
      );
      assert.equal(
        overlay.textContent,
        desiredText,
        "turn-footer overlay must be restored synchronously BEFORE first animation frame (D13)",
      );
      assert.equal(
        docQsaCalls - qsaBeforeHostRewrite,
        0,
        "targeted sync re-apply must NOT scan the entire document with doc.querySelectorAll",
      );

      // D13.3: host rewrite + in-frame re-apply records 0 flaps and 1 native-refresh event (2 spans -> 2 native-refresh or >=1, 0 flaps)
      const agg = getFlapAggregate(fakeWin);
      assert.equal(agg.totalFlaps, 0, "in-frame host rewrite + sync re-apply must record 0 flaps");
      assert.ok(
        (agg.eventCounts["session-time|turn-footer|native-refresh|native"] ?? 0) >= 1,
        `expected native-refresh event for turn-footer, got ${JSON.stringify(agg.eventCounts)}`,
      );

      // Scenario 2: Same-content mutation produces ZERO writes (no redundant nodeValue/textContent/setAttribute)
      scenariosRun += 1;
      flushRaf();
      const sizerNvBefore = sizer.nodeValueSets;
      const sizerTcBefore = sizer.textContentSets;
      const sizerAttrBefore = sizer.setAttributeCalls.length;
      const overlayNvBefore = overlay.nodeValueSets;
      const btnAttrBefore = btn.setAttributeCalls.length;
      emitMutations([{ type: "characterData", target: sizerText }]);
      assert.equal(sizer.nodeValueSets, sizerNvBefore, "unchanged text must perform 0 nodeValue writes");
      assert.equal(sizer.textContentSets, sizerTcBefore, "unchanged text must perform 0 textContent writes");
      assert.equal(sizer.setAttributeCalls.length, sizerAttrBefore, "unchanged text must perform 0 span setAttribute calls");
      assert.equal(overlay.nodeValueSets, overlayNvBefore, "unchanged overlay must perform 0 nodeValue writes");
      assert.equal(btn.setAttributeCalls.length, btnAttrBefore, "unchanged button must perform 0 button setAttribute calls");

      // Scenario 3: Unrelated streaming message characterData performs 0 full-doc scans and 0 footer writes
      scenariosRun += 1;
      const qsaBeforeStream = docQsaCalls;
      chatText.nodeValue = "Streaming token 2";
      emitMutations([{ type: "characterData", target: chatText }]);
      assert.equal(docQsaCalls - qsaBeforeStream, 0, "unrelated streaming characterData must not run doc.querySelectorAll");
      assert.equal(sizer.nodeValueSets, sizerNvBefore, "unrelated streaming must not write turn footer");

      // Scenario 4: Static zero-layout-read check on client/session-time-web.ts (D13.5)
      scenariosRun += 1;
      const src = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "session-time-web.ts"), "utf8");
      const layoutReadPattern =
        /\b(?:offsetWidth|offsetHeight|clientWidth|clientHeight|scrollWidth|scrollHeight|getBoundingClientRect|getComputedStyle|offsetTop|offsetLeft|scrollTop|scrollLeft)\b/;
      assert.equal(
        layoutReadPattern.test(src),
        false,
        "client/session-time-web.ts must not perform layout-forcing reads in sync path (D13.5)",
      );

      // Scenario 5: Hidden document & dispose() skip sync re-apply safely (D13.6)
      scenariosRun += 1;
      (doc as any).visibilityState = "hidden";
      (doc as any).hidden = true;
      attachTextHook(sizer, null);
      sizerText.nodeValue = "Worked for 5m 50s";
      attachTextHook(sizer, textMutationHook);
      emitMutations([{ type: "characterData", target: sizerText }]);
      assert.equal(
        sizer.textContent,
        "Worked for 5m 50s",
        "hidden document must NOT synchronously re-apply turn footer (D13.6)",
      );

      // Return to visible -> catch-up on rAF restores
      (doc as any).visibilityState = "visible";
      (doc as any).hidden = false;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
      flushRaf();
      assert.equal(sizer.textContent, desiredText, "visible catch-up restores turn footer");

      // Dispose -> subsequent host rewrite is ignored cleanly
      dispose();
      assert.equal(root.getAttribute("data-paseo-session-time"), null);
      attachTextHook(sizer, null);
      sizerText.nodeValue = "Worked for 5m 50s";
      emitMutations([{ type: "characterData", target: sizerText }]);
      assert.equal(
        sizer.textContent,
        "Worked for 5m 50s",
        "disposed enhancer must not re-apply on late mutations (D13.6)",
      );

      console.log(`D13 session-time turn-footer scenarios run: ${scenariosRun}`);
      assert.equal(scenariosRun, 5);
    } finally {
      dispose();
    }
  } finally {
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    resetDomObserverBusForTests();
  }
});

test("turn-footer 8: D25 (W1 N=4/N=10 & 1000-burst query cap), D26 (W5 patchMetro once/frame), D28 (W3 X3 row replacement & X11 hidden with runWhenHidden peer)", () => {
  resetDomObserverBusForTests();
  const { doc, body } = createMiniDoc();
  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;

  const storageMap = new Map<string, string>();
  const rafQueue = new Map<number, () => void>();
  let nextId = 1;
  let observerCb: ((records?: DomMutationRecordLike[]) => void) | null = null;
  let queuedTakeRecords: DomMutationRecordLike[] = [];
  let observing = false;

  const wrapSpanForTakeRecords = (span: MiniEl, tn: MiniTextNode) => {
    const desc = Object.getOwnPropertyDescriptor(tn, "nodeValue");
    if (!desc?.get || !desc?.set) return;
    Object.defineProperty(tn, "nodeValue", {
      get: desc.get,
      set(next: string) {
        desc.set!.call(tn, next);
        if (observing && !(span as any).__hostMutating) {
          queuedTakeRecords.push({ type: "characterData", target: tn });
        }
      },
      configurable: true,
    });
  };
  const hostSetText = (span: MiniEl, tn: MiniTextNode, next: string) => {
    (span as any).__hostMutating = true;
    try {
      tn.nodeValue = next;
    } finally {
      (span as any).__hostMutating = false;
    }
  };

  class ControllableObserver {
    constructor(cb: (records?: DomMutationRecordLike[]) => void) {
      observerCb = cb;
    }
    observe() {
      observing = true;
    }
    disconnect() {
      observing = false;
      observerCb = null;
      queuedTakeRecords = [];
    }
    takeRecords() {
      const drained = queuedTakeRecords;
      queuedTakeRecords = [];
      return drained;
    }
  }
  const emitObs = (records: DomMutationRecordLike[]) => {
    observerCb?.(records);
  };

  let metroScanCalls = 0;
  const fakeWin: any = {
    document: doc,
    // Empty Metro module map via __r.getModules() so healthState.metroHookInstalled stays false, letting us count D26 scans
    __r: Object.assign(() => undefined, {
      getModules: () => {
        metroScanCalls += 1;
        return new Map();
      },
    }),
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    requestAnimationFrame: (cb: () => void) => {
      const id = nextId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    setTimeout: () => nextId++,
    clearTimeout: () => {},
    setInterval: () => nextId++,
    clearInterval: () => {},
    MutationObserver: ControllableObserver,
  };
  const flushRaf = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, fn] of entries) fn();
    return entries.length;
  };

  (doc as any).defaultView = fakeWin;
  (doc as any).visibilityState = "visible";
  (doc as any).hidden = false;
  (doc as any).addEventListener = () => {};
  (doc as any).removeEventListener = () => {};

  const timeline = new MiniEl("div", { "data-testid": "agent-timeline" });
  const btn = new MiniEl("div", {
    role: "button",
    "aria-label": "Worked for 5m 50s, ended 2:27 PM",
  });
  const sizer = new MiniEl("span", { dir: "auto" });
  const sizerText = sizer.appendTextNode("Worked for 5m 50s");
  wrapSpanForTakeRecords(sizer, sizerText);
  const overlay = new MiniEl("span", { dir: "auto" });
  const overlayText = overlay.appendTextNode("2:27 PM");
  wrapSpanForTakeRecords(overlay, overlayText);
  btn.appendChild(sizer);
  btn.appendChild(overlay);
  timeline.appendChild(btn);

  const chatBubble = new MiniEl("div", { "data-testid": "assistant-message-body" });
  const chatText = chatBubble.appendTextNode("tok0");
  timeline.appendChild(chatBubble);
  body.appendChild(timeline);

  const rawDocQsa = doc.querySelectorAll.bind(doc);
  let docQsaCalls = 0;
  (doc as any).querySelectorAll = (sel: string) => {
    docQsaCalls += 1;
    return rawDocQsa(sel);
  };

  (globalThis as any).window = fakeWin;
  (globalThis as any).document = doc;
  try {
    syncSessionTimePreferences({ enabled: true, clockFormat: "24h" });
    const dispose = installDesktopSessionTimeEnhancer();
    try {
      const desiredText = btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      assert.ok(desiredText.startsWith("Worked for 5m 50s · "));
      flushRaf();

      // (1) D25 W1 (N=4 and N=10) + D26 W5 (patchMetroSessionTimeModules at most once per frame)
      for (const n of [4, 10]) {
        const metroBefore = metroScanCalls;
        for (let i = 0; i < n; i += 1) {
          chatText.nodeValue = `tok-${n}-${i}`;
          emitObs([{ type: "characterData", target: chatText }]);
        }
        // D26: even with N unrelated callbacks before hook installs, Metro module scan runs <= 1 time in this frame
        assert.ok(
          metroScanCalls - metroBefore <= 1,
          `D26 (W5): patchMetroSessionTimeModules must run at most once per frame (ran ${metroScanCalls - metroBefore} times for N=${n})`,
        );

        hostSetText(sizer, sizerText, "Worked for 5m 50s");
        emitObs([{ type: "characterData", target: sizerText }]);
        assert.equal(
          sizer.textContent,
          desiredText,
          `D25 (W1, N=${n}): footer must still restore synchronously in microtask after ${n} unrelated streaming callbacks`,
        );
        assert.equal(
          getFlapAggregate(fakeWin).eventCounts["session-time|dom-bus|sync-cap|self"] ?? 0,
          0,
          `D25 (W1, N=${n}): must not record sync-cap`,
        );
        flushRaf();
      }

      // (2) D25 cost bound: 1000 unrelated callbacks in one frame -> bounded doc.querySelectorAll count (no wall-clock assertion)
      const qsaBeforeBurst = docQsaCalls;
      for (let i = 0; i < 1000; i += 1) {
        chatText.nodeValue = `burst-${i}`;
        emitObs([{ type: "characterData", target: chatText }]);
      }
      flushRaf();
      const qsaDuringBurst = docQsaCalls - qsaBeforeBurst;
      assert.ok(
        qsaDuringBurst <= 8,
        `D25 cost bound: 1000 unrelated callbacks in 1 frame must keep doc.querySelectorAll <= 8, got ${qsaDuringBurst}`,
      );

      // (3) D28 X3: whole button row replaced with a fresh native button -> decorated BEFORE first rAF
      const freshBtn = new MiniEl("div", {
        role: "button",
        "aria-label": "Worked for 2m 10s, ended 2:30 PM",
      });
      const freshSizer = new MiniEl("span", { dir: "auto" });
      const freshSizerText = freshSizer.appendTextNode("Worked for 2m 10s");
      wrapSpanForTakeRecords(freshSizer, freshSizerText);
      const freshOverlay = new MiniEl("span", { dir: "auto" });
      const freshOverlayText = freshOverlay.appendTextNode("2:30 PM");
      wrapSpanForTakeRecords(freshOverlay, freshOverlayText);
      freshBtn.appendChild(freshSizer);
      freshBtn.appendChild(freshOverlay);
      timeline.appendChild(freshBtn);

      emitObs([
        {
          type: "childList",
          target: timeline,
          addedNodes: [freshBtn],
          removedNodes: [btn],
        },
      ]);
      const freshDesired = freshBtn.getAttribute("data-paseo-turn-desired-text") ?? "";
      assert.ok(
        freshDesired.startsWith("Worked for 2m 10s · "),
        `D28 X3: replaced native button must be decorated synchronously before rAF, got "${freshDesired}"`,
      );
      assert.equal(freshSizer.textContent, freshDesired, "D28 X3: replaced button sizer decorated before rAF");
      assert.equal(freshOverlay.textContent, freshDesired, "D28 X3: replaced button overlay decorated before rAF");
      flushRaf();

      // (4) D28 X11: hidden page WITH a runWhenHidden peer still blocks session-time writes while hidden
      const peerSub = subscribeDomMutations("bg-keepalive-peer", () => {}, {
        doc: doc as any,
        win: fakeWin,
        characterData: true,
        runWhenHidden: true,
      });
      try {
        (doc as any).visibilityState = "hidden";
        (doc as any).hidden = true;
        hostSetText(freshSizer, freshSizerText, "Worked for 2m 10s");
        const nvBeforeHidden = freshSizer.nodeValueSets;
        emitObs([{ type: "characterData", target: freshSizerText }]);
        assert.equal(
          freshSizer.textContent,
          "Worked for 2m 10s",
          "D28 X11: session-time must NOT rewrite while hidden even when a runWhenHidden peer is subscribed",
        );
        assert.equal(freshSizer.nodeValueSets, nvBeforeHidden);
      } finally {
        peerSub.unsubscribe();
      }
    } finally {
      dispose();
    }
  } finally {
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    resetDomObserverBusForTests();
  }
});

/**
 * Fake frame source in which idle frames exist (review B5): `stepFrames(n)` advances both the
 * fake clock (`16 ms` per frame) and any due timers/rAFs even when the rAF queue is empty.
 */
function createIdleAwareFrameHarness(initialNowMs = 1_700_000_000_000) {
  let fakeNow = initialNowMs;
  setFlapClockForTests(() => fakeNow);

  const { doc, body, root } = createMiniDoc();
  const storageMap = new Map<string, string>();
  const rafQueue = new Map<number, () => void>();
  const timerQueue = new Map<number, { at: number; fn: () => void }>();
  let totalTimersScheduled = 0;
  let nextId = 1;
  let observerCb: ((records?: DomMutationRecordLike[]) => void) | null = null;
  let queuedTakeRecords: DomMutationRecordLike[] = [];
  let observing = false;

  const wrapSpan = (span: MiniEl, tn: MiniTextNode) => {
    const desc = Object.getOwnPropertyDescriptor(tn, "nodeValue");
    if (!desc?.get || !desc?.set) return;
    Object.defineProperty(tn, "nodeValue", {
      get: desc.get,
      set(next: string) {
        desc.set!.call(tn, next);
        if (observing && !(span as any).__externalMutating) {
          queuedTakeRecords.push({ type: "characterData", target: tn });
        }
      },
      configurable: true,
    });
  };
  const externalWrite = (span: MiniEl, tn: MiniTextNode, next: string) => {
    (span as any).__externalMutating = true;
    try {
      tn.nodeValue = next;
    } finally {
      (span as any).__externalMutating = false;
    }
  };

  class ControllableObserver {
    constructor(cb: (records?: DomMutationRecordLike[]) => void) {
      observerCb = cb;
    }
    observe() {
      observing = true;
    }
    disconnect() {
      observing = false;
      observerCb = null;
      queuedTakeRecords = [];
    }
    takeRecords() {
      const drained = queuedTakeRecords;
      queuedTakeRecords = [];
      return drained;
    }
  }
  const emitObs = (records: DomMutationRecordLike[]) => {
    observerCb?.(records);
  };

  const fakeWin: any = {
    document: doc,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    requestAnimationFrame: (cb: () => void) => {
      const id = nextId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    setTimeout: (fn: () => void, ms = 0) => {
      const id = nextId++;
      totalTimersScheduled += 1;
      timerQueue.set(id, { at: fakeNow + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (id: number) => {
      timerQueue.delete(id);
    },
    setInterval: () => nextId++,
    clearInterval: () => {},
    MutationObserver: ControllableObserver,
  };

  const fireDueTimers = () => {
    for (let guard = 0; guard < 1_000; guard += 1) {
      let nextKey = -1;
      let nextAt = Infinity;
      for (const [id, entry] of timerQueue.entries()) {
        if (entry.at <= fakeNow && entry.at < nextAt) {
          nextAt = entry.at;
          nextKey = id;
        }
      }
      if (nextKey < 0) break;
      const entry = timerQueue.get(nextKey);
      timerQueue.delete(nextKey);
      entry?.fn();
    }
  };

  const flushRafOnly = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, fn] of entries) fn();
    return entries.length;
  };

  /** Advances `count` real animation frames (including idle frames with 0 queued rAFs). */
  const stepFrames = (count = 1, frameMs = 16) => {
    for (let i = 0; i < count; i += 1) {
      fakeNow += frameMs;
      fireDueTimers();
      flushRafOnly();
    }
  };

  /** Advances fake clock by exact `ms`, firing due timers and one frame pass at each step. */
  const advanceMs = (ms: number) => {
    const target = fakeNow + ms;
    while (fakeNow < target) {
      const step = Math.min(16, target - fakeNow);
      fakeNow += step;
      fireDueTimers();
      flushRafOnly();
    }
  };

  /** Advances fake clock by exact `ms`, firing due timers WITHOUT flushing rAF yet (for boundary checks). */
  const advanceClockAndTimersOnly = (ms: number) => {
    fakeNow += ms;
    fireDueTimers();
  };

  (doc as any).defaultView = fakeWin;
  (doc as any).visibilityState = "visible";
  (doc as any).hidden = false;
  (doc as any).addEventListener = () => {};
  (doc as any).removeEventListener = () => {};

  return {
    doc,
    body,
    root,
    fakeWin,
    getNow: () => fakeNow,
    setNow: (ms: number) => {
      fakeNow = ms;
    },
    wrapSpan,
    externalWrite,
    emitObs,
    stepFrames,
    advanceMs,
    advanceClockAndTimersOnly,
    flushRafOnly,
    pendingRafCount: () => rafQueue.size,
    pendingTimerCount: () => timerQueue.size,
    totalTimersScheduled: () => totalTimersScheduled,
  };
}

test("turn-footer 9: D27 (amended v2) adjacent-time streak (40ms/41ms/same-ms/idle-clear), single pending fallback (T1), zero dropped restores, exact C1/C2/C3/Bb bounds, <=5 writes/500ms rate, and rAF+timer teardown (T3)", () => {
  resetDomObserverBusForTests();
  // Pin behavioral bounds with literal contract values (not imported constants) so mutations A1/A2/A3/C1/C2/C3 are caught behaviorally.
  assert.equal(typeof TURN_SYNC_BACKOFF_ADJACENT_FRAME_MS, "number");
  assert.equal(typeof TURN_SYNC_BACKOFF_STREAK_FRAMES, "number");
  assert.equal(typeof TURN_SYNC_BACKOFF_MS, "number");
  assert.equal(typeof TURN_SYNC_BACKOFF_QUIET_MS, "number");
  assert.equal(typeof TURN_SYNC_BACKOFF_FRAME_RATE_MS, "number");
  const streakK = 3;
  const backoffMs = 2_000;
  const quietMs = 1_500;
  const rateMs = 125;

  const h = createIdleAwareFrameHarness();
  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;

  const makeTurnBtn = (durationLabel: string, endedLabel: string) => {
    const b = new MiniEl("div", {
      role: "button",
      "aria-label": `${durationLabel}, ended ${endedLabel}`,
    });
    const sz = new MiniEl("span", { dir: "auto" });
    const szText = sz.appendTextNode(durationLabel);
    h.wrapSpan(sz, szText);
    const ov = new MiniEl("span", { dir: "auto" });
    const ovText = ov.appendTextNode(endedLabel);
    h.wrapSpan(ov, ovText);
    b.appendChild(sz);
    b.appendChild(ov);
    return { btn: b, sizer: sz, sizerText: szText, overlay: ov, overlayText: ovText };
  };

  const timeline = new MiniEl("div", { "data-testid": "agent-timeline" });
  const { btn, sizer, sizerText } = makeTurnBtn("Worked for 5m 50s", "2:27 PM");
  timeline.appendChild(btn);
  h.body.appendChild(timeline);

  (globalThis as any).window = h.fakeWin;
  (globalThis as any).document = h.doc;
  try {
    syncSessionTimePreferences({ enabled: true, clockFormat: "24h" });
    const dispose = installDesktopSessionTimeEnhancer();
    try {
      const desiredText = btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      assert.ok(desiredText.startsWith("Worked for 5m 50s · "));
      h.stepFrames(2);

      // (1) Bug 1 guard: 4 host rewrites separated by 300 ms, 1 s (with idle frames), and 60 s NEVER trigger sync-backoff,
      //     and every single one restores synchronously inside the microtask!
      for (const gapMs of [300, 1_000, 60_000]) {
        for (let r = 0; r < 4; r += 1) {
          h.advanceMs(gapMs);
          h.externalWrite(sizer, sizerText, "Worked for 5m 50s");
          h.emitObs([{ type: "characterData", target: sizerText }]);
          assert.equal(
            sizer.textContent,
            desiredText,
            `Bug 1 (gap=${gapMs}ms, rewrite #${r + 1}): must restore synchronously in microtask without backoff`,
          );
          h.stepFrames(1);
        }
      }
      let agg = getFlapAggregate(h.fakeWin);
      assert.equal(
        agg.eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0,
        0,
        "spaced host rewrites (300ms / 1s / 60s) must NEVER trigger sync-backoff|native",
      );
      assert.equal(
        agg.eventCounts["session-time|turn-footer|sync-backoff|foreign"] ?? 0,
        0,
        "session-time must NEVER emit sync-backoff|foreign in this landing",
      );

      // Advance idle frames to guarantee clean state before C1 streak test
      h.stepFrames(10);

      // (2) C1 (exact K=3 vs K=4 distinction) + Bug 2 (restore on entering backoff is NOT dropped):
      //     Frame 1 & Frame 2 adjacent (+16ms <= 40ms): restored in microtask, 0 sync-backoff.
      //     Frame 3 adjacent (+16ms): enters backoff (1 sync-backoff|native), NOT restored in microtask,
      //     and restored on the VERY NEXT frame (stepFrames(1)) — never dropped until the 30s scan!
      const altText = "Worked for 5m 50s · 2:27 PM (1m ago)";
      for (let f = 1; f < streakK; f += 1) {
        h.stepFrames(1);
        h.externalWrite(sizer, sizerText, altText);
        h.emitObs([{ type: "characterData", target: sizerText }]);
        assert.equal(
          sizer.textContent,
          desiredText,
          `C1: frame ${f} (< K=${streakK}) must still restore synchronously in microtask`,
        );
        assert.equal(
          getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0,
          0,
          `C1: frame ${f} (< K=${streakK}) must NOT enter backoff yet`,
        );
      }

      // Frame K (=3) adjacent: MUST enter backoff right here (kills C1: 3 -> 4!)
      h.stepFrames(1);
      h.externalWrite(sizer, sizerText, altText);
      h.emitObs([{ type: "characterData", target: sizerText }]);
      agg = getFlapAggregate(h.fakeWin);
      assert.equal(
        agg.eventCounts["session-time|turn-footer|sync-backoff|native"],
        1,
        `C1 / D27-v2: frame ${streakK} must enter backoff immediately with writer 'native', got ${JSON.stringify(agg.eventCounts)}`,
      );
      assert.equal(
        agg.eventCounts["session-time|turn-footer|sync-backoff|foreign"] ?? 0,
        0,
        "D27-v2: sync-backoff must carry writer 'native', never 'foreign'",
      );
      assert.equal(
        sizer.textContent,
        altText,
        "on entering backoff, microtask write is suspended (deferred to next frame)",
      );

      // Bug 2 assertion: advancing ONE frame MUST restore desiredText (never dropped!)
      h.stepFrames(1);
      assert.equal(
        sizer.textContent,
        desiredText,
        "Bug 2: the K-th restore on entering backoff MUST land on the very next frame (not dropped for 30s)",
      );

      // (3) Property: during backoff, continuous per-frame fighting over 500ms keeps our write rate
      //     <= 4–5 writes / 500ms, AND when the adversary stops inside a rate window, the trailing write lands
      //     within `rateMs + 16ms` (no dropped last rewrite!).
      let ourWritesIn500ms = 0;
      const start500 = h.getNow();
      for (let frame = 0; frame < 31 && h.getNow() - start500 < 500; frame += 1) {
        const beforeFrame = sizer.nodeValueSets;
        h.stepFrames(1);
        const writesDuringFrame = sizer.nodeValueSets - beforeFrame;
        const beforeExt = sizer.nodeValueSets;
        h.externalWrite(sizer, sizerText, altText);
        const afterExt = sizer.nodeValueSets;
        assert.equal(afterExt - beforeExt, 1);
        h.emitObs([{ type: "characterData", target: sizerText }]);
        h.flushRafOnly();
        ourWritesIn500ms += writesDuringFrame + (sizer.nodeValueSets - afterExt);
      }
      assert.ok(
        ourWritesIn500ms <= 5,
        `D27 property: during backoff, our write rate must be <= 5 per 500ms, got ${ourWritesIn500ms}`,
      );
      assert.ok(ourWritesIn500ms >= 1, "frame path must remain active during backoff");

      // Adversary writes one last time right inside a 125ms rate window and then STOPS completely.
      // Without any further mutations, advancing `rateMs + 16ms` MUST land our trailing restore!
      h.stepFrames(1);
      h.externalWrite(sizer, sizerText, altText);
      h.emitObs([{ type: "characterData", target: sizerText }]);
      h.advanceMs(rateMs + 16);
      assert.equal(
        sizer.textContent,
        desiredText,
        "Bug 2 trailing guarantee: last rewrite inside 125ms rate window MUST be restored within rateMs + 1 frame after adversary stops",
      );

      // (3b) B6 adjacency boundaries (A1: 40->20, A2: 40->60, A3: <= -> <, A4: same-ms, A5: idle-clear)
      // A1 + A3: exact 40 ms gaps count as adjacent -> 3rd rewrite enters backoff
      const adj40 = makeTurnBtn("Worked for 2m 10s", "2:25 PM");
      timeline.appendChild(adj40.btn);
      h.emitObs([{ type: "childList", target: timeline, addedNodes: [adj40.btn] }]);
      const desiredAdj40 = adj40.btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      h.flushRafOnly();
      const backoffBeforeAdj40 =
        getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0;
      h.externalWrite(adj40.sizer, adj40.sizerText, "Worked for 2m 10s");
      h.emitObs([{ type: "characterData", target: adj40.sizerText }]);
      assert.equal(adj40.sizer.textContent, desiredAdj40);
      h.flushRafOnly();
      h.advanceClockAndTimersOnly(40);
      h.externalWrite(adj40.sizer, adj40.sizerText, "Worked for 2m 10s");
      h.emitObs([{ type: "characterData", target: adj40.sizerText }]);
      assert.equal(adj40.sizer.textContent, desiredAdj40);
      h.flushRafOnly();
      h.advanceClockAndTimersOnly(40);
      h.externalWrite(adj40.sizer, adj40.sizerText, "Worked for 2m 10s");
      h.emitObs([{ type: "characterData", target: adj40.sizerText }]);
      assert.equal(
        getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0,
        backoffBeforeAdj40 + 1,
        "A1/A3: rewrites spaced by EXACTLY 40 ms must count as adjacent and enter backoff on #3",
      );
      assert.equal(adj40.sizer.textContent, "Worked for 2m 10s");
      h.stepFrames(1);
      assert.equal(adj40.sizer.textContent, desiredAdj40);

      // A2: exact 41 ms gaps do NOT count as adjacent -> 3 rewrites all restore in microtask, 0 backoff
      const adj41 = makeTurnBtn("Worked for 2m 11s", "2:25 PM");
      timeline.appendChild(adj41.btn);
      h.emitObs([{ type: "childList", target: timeline, addedNodes: [adj41.btn] }]);
      const desiredAdj41 = adj41.btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      h.flushRafOnly();
      const backoffBeforeAdj41 =
        getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0;
      for (let i = 0; i < 3; i += 1) {
        if (i > 0) h.advanceClockAndTimersOnly(41);
        h.externalWrite(adj41.sizer, adj41.sizerText, "Worked for 2m 11s");
        h.emitObs([{ type: "characterData", target: adj41.sizerText }]);
        assert.equal(
          adj41.sizer.textContent,
          desiredAdj41,
          `A2: rewrite #${i + 1} at 41 ms gap must restore synchronously in microtask`,
        );
        h.flushRafOnly();
      }
      assert.equal(
        getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0,
        backoffBeforeAdj41,
        "A2: rewrites spaced by 41 ms must NOT enter backoff",
      );

      // A4: 3 rewrites in the SAME millisecond do NOT increment streak -> 0 backoff
      const sameMsBtn = makeTurnBtn("Worked for 2m 12s", "2:25 PM");
      timeline.appendChild(sameMsBtn.btn);
      h.emitObs([{ type: "childList", target: timeline, addedNodes: [sameMsBtn.btn] }]);
      const desiredSameMs = sameMsBtn.btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      h.flushRafOnly();
      const backoffBeforeSameMs =
        getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0;
      for (let i = 0; i < 3; i += 1) {
        h.externalWrite(sameMsBtn.sizer, sameMsBtn.sizerText, "Worked for 2m 12s");
        h.emitObs([{ type: "characterData", target: sameMsBtn.sizerText }]);
        assert.equal(
          sameMsBtn.sizer.textContent,
          desiredSameMs,
          `A4: same-ms rewrite #${i + 1} must restore synchronously in microtask`,
        );
        h.flushRafOnly();
      }
      assert.equal(
        getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0,
        backoffBeforeSameMs,
        "A4: same-ms rewrites must NOT increment streak or trigger backoff",
      );

      // A5: idle clear (> 40 ms clean pass deletes stale streak state, preventing stale streak revival across wall-clock NTP step-back)
      const idleBtn = makeTurnBtn("Worked for 2m 13s", "2:25 PM");
      timeline.appendChild(idleBtn.btn);
      h.emitObs([{ type: "childList", target: timeline, addedNodes: [idleBtn.btn] }]);
      const desiredIdle = idleBtn.btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      h.flushRafOnly();
      const backoffBeforeIdle =
        getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0;
      const tIdle0 = h.getNow();
      h.externalWrite(idleBtn.sizer, idleBtn.sizerText, "Worked for 2m 13s");
      h.emitObs([{ type: "characterData", target: idleBtn.sizerText }]);
      h.flushRafOnly();
      h.advanceClockAndTimersOnly(16); // streak = 2 at tIdle0 + 16
      h.externalWrite(idleBtn.sizer, idleBtn.sizerText, "Worked for 2m 13s");
      h.emitObs([{ type: "characterData", target: idleBtn.sizerText }]);
      h.flushRafOnly();
      // Clean pass at +60ms (> 40ms) on the native button clears stale streak state
      h.advanceClockAndTimersOnly(60);
      h.emitObs([{ type: "childList", target: idleBtn.btn, addedNodes: [], removedNodes: [] }]);
      h.flushRafOnly();
      // Wall-clock NTP adjustment steps back to tIdle0 + 32 (within 40ms of the cleared tIdle0 + 16)
      h.setNow(tIdle0 + 32);
      h.externalWrite(idleBtn.sizer, idleBtn.sizerText, "Worked for 2m 13s");
      h.emitObs([{ type: "characterData", target: idleBtn.sizerText }]);
      assert.equal(
        idleBtn.sizer.textContent,
        desiredIdle,
        "A5: idle clear must delete stale streak state so a later rewrite restarts at 1",
      );
      assert.equal(
        getFlapAggregate(h.fakeWin).eventCounts["session-time|turn-footer|sync-backoff|native"] ?? 0,
        backoffBeforeIdle,
        "A5: idle clear must prevent stale streak from triggering backoff",
      );
      h.setNow(tIdle0 + 100);
      h.flushRafOnly();

      // (4) C2, C3, Bb exact boundary checks + T1 (single pending trailing timer per node):
      const b2 = makeTurnBtn("Worked for 4m 10s", "2:29 PM");
      timeline.appendChild(b2.btn);
      h.emitObs([{ type: "childList", target: timeline, addedNodes: [b2.btn] }]);
      const desired2 = b2.btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      assert.ok(desired2.startsWith("Worked for 4m 10s · "));
      h.stepFrames(5);

      const alt2 = "Worked for 4m 10s · 2:29 PM (1m ago)";
      for (let f = 0; f < streakK; f += 1) {
        h.stepFrames(1);
        h.externalWrite(b2.sizer, b2.sizerText, alt2);
        h.emitObs([{ type: "characterData", target: b2.sizerText }]);
      }
      const enterAt2 = h.getNow();
      // Next frame restores b2 via fallback
      h.stepFrames(1);
      assert.equal(b2.sizer.textContent, desired2);

      // T1: two rewrites inside the SAME 125ms rate window leave EXACTLY 1 pending timer and produce 1 trailing write
      assert.equal(h.pendingTimerCount(), 0);
      const timersBeforeT1 = h.totalTimersScheduled();
      h.advanceClockAndTimersOnly(16);
      h.externalWrite(b2.sizer, b2.sizerText, alt2);
      h.emitObs([{ type: "characterData", target: b2.sizerText }]);
      assert.equal(h.pendingTimerCount(), 1, "T1: first rewrite inside rate window arms 1 trailing timer");
      assert.equal(h.totalTimersScheduled(), timersBeforeT1 + 1);
      h.advanceClockAndTimersOnly(16); // still inside 125ms window
      h.externalWrite(b2.sizer, b2.sizerText, "Worked for 4m 10s");
      h.emitObs([{ type: "characterData", target: b2.sizerText }]);
      assert.equal(
        h.pendingTimerCount(),
        1,
        "T1: second rewrite inside the same rate window must NOT arm a second timer",
      );
      assert.equal(
        h.totalTimersScheduled(),
        timersBeforeT1 + 1,
        "T1: total timers scheduled must stay at +1 for two rewrites in one rate window",
      );
      const writesBeforeTrailing = b2.sizer.nodeValueSets;
      h.advanceMs(rateMs);
      assert.equal(b2.sizer.textContent, desired2);
      assert.equal(
        b2.sizer.nodeValueSets - writesBeforeTrailing,
        1,
        "T1: two rewrites inside one rate window must produce exactly 1 trailing write",
      );

      // C2 check: at `backoffMs - 1` ms after entering backoff, node MUST still be in backoff (microtask does NOT rewrite)!
      // (If C2 changes BACKOFF_MS 2000 -> 200, then at +1999ms > 200+1500 quiet period it would wrongly resume!)
      const toBackoffMinus1 = enterAt2 + backoffMs - 1 - h.getNow();
      h.advanceClockAndTimersOnly(toBackoffMinus1);
      h.externalWrite(b2.sizer, b2.sizerText, "Worked for 4m 10s");
      h.emitObs([{ type: "characterData", target: b2.sizerText }]);
      assert.equal(
        b2.sizer.textContent,
        "Worked for 4m 10s",
        "C2: at backoffMs - 1, node must STILL be in backoff (no microtask write-back)",
      );
      // Let trailing fallback restore it cleanly
      h.advanceMs(rateMs + 16);
      assert.equal(b2.sizer.textContent, desired2);

      // Now enter a clean backoff window on b3 to test C3 & Bb (quietMs = 1500 -> 0 or quiet condition removed)
      const b3 = makeTurnBtn("Worked for 3m 20s", "2:28 PM");
      timeline.appendChild(b3.btn);
      h.emitObs([{ type: "childList", target: timeline, addedNodes: [b3.btn] }]);
      const desired3 = b3.btn.getAttribute("data-paseo-turn-desired-text") ?? "";
      h.stepFrames(5);

      const alt3 = "Worked for 3m 20s · 2:28 PM (1m ago)";
      for (let f = 0; f < streakK; f += 1) {
        h.stepFrames(1);
        h.externalWrite(b3.sizer, b3.sizerText, alt3);
        h.emitObs([{ type: "characterData", target: b3.sizerText }]);
      }
      const enterAt3 = h.getNow();
      h.stepFrames(1);
      assert.equal(b3.sizer.textContent, desired3);

      // C3 & Bb check: backoff expired (+backoffMs + 100ms), BUT quietMs (1500ms) has NOT elapsed yet -> MUST stay in backoff!
      const toBeforeQuietEnd = enterAt3 + backoffMs + quietMs - 100 - h.getNow();
      h.advanceClockAndTimersOnly(toBeforeQuietEnd);
      h.externalWrite(b3.sizer, b3.sizerText, "Worked for 3m 20s");
      h.emitObs([{ type: "characterData", target: b3.sizerText }]);
      assert.equal(
        b3.sizer.textContent,
        "Worked for 3m 20s",
        "C3 & Bb: after backoff expires but BEFORE quietMs completes, node must STILL be in backoff",
      );
      const extendedAt3 = h.getNow();
      // Let trailing fallback restore b3
      h.advanceMs(rateMs + 16);
      assert.equal(b3.sizer.textContent, desired3);

      // Full backoff + full quiet period with ZERO conflicts -> backoff clears and microtask sync resumes!
      const toAfterFullQuiet = extendedAt3 + backoffMs + quietMs + 16 - h.getNow();
      h.advanceClockAndTimersOnly(toAfterFullQuiet);
      h.externalWrite(b3.sizer, b3.sizerText, "Worked for 3m 20s");
      h.emitObs([{ type: "characterData", target: b3.sizerText }]);
      assert.equal(
        b3.sizer.textContent,
        desired3,
        "D27 recovery: after full backoff + quiet period, synchronous microtask re-apply must resume before rAF",
      );

      // (5) T3 + T2 teardown: ensure BOTH a pending trailing timer AND a pending fallback rAF exist BEFORE dispose(),
      //     and BOTH drop to 0 on dispose()!
      h.stepFrames(1);
      for (let f = 0; f < streakK; f += 1) {
        h.stepFrames(1);
        h.externalWrite(b3.sizer, b3.sizerText, alt3);
        h.emitObs([{ type: "characterData", target: b3.sizerText }]);
      }
      // Step 1 frame so b3 executes its first fallback write, then rewrite inside 125ms to arm a pending trailing timer
      h.stepFrames(1);
      h.stepFrames(1);
      h.externalWrite(b3.sizer, b3.sizerText, alt3);
      h.emitObs([{ type: "characterData", target: b3.sizerText }]);

      // Also put a fresh button bRaf into backoff WITHOUT stepping a frame so a fallback rAF is pending!
      const bRaf = makeTurnBtn("Worked for 1m 45s", "2:26 PM");
      timeline.appendChild(bRaf.btn);
      h.emitObs([{ type: "childList", target: timeline, addedNodes: [bRaf.btn] }]);
      h.flushRafOnly();
      for (let f = 0; f < streakK; f += 1) {
        if (f > 0) h.advanceClockAndTimersOnly(16);
        h.externalWrite(bRaf.sizer, bRaf.sizerText, "Worked for 1m 45s");
        h.emitObs([{ type: "characterData", target: bRaf.sizerText }]);
        if (f < streakK - 1) h.flushRafOnly();
      }

      assert.ok(h.pendingTimerCount() >= 1, "T2: trailing timer must be pending before dispose()");
      assert.ok(h.pendingRafCount() >= 1, "T3: fallback rAF must be pending before dispose()");

      dispose();
      assert.equal(h.pendingTimerCount(), 0, "T2: dispose() must cancel all pending backoff trailing timers");
      assert.equal(h.pendingRafCount(), 0, "T3: dispose() must cancel all pending backoff rAF callbacks");
    } finally {
      dispose();
    }
  } finally {
    setFlapClockForTests(null);
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    resetDomObserverBusForTests();
  }
});

test("turn-footer 10: D27 (amended v2) session-time registers no classifier and attributes zero events to 'foreign' (own-format relative tick, compact hover, new duration, locale switch, 12h decoration -> all 'native')", () => {
  resetDomObserverBusForTests();
  const h = createIdleAwareFrameHarness();
  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;

  const timeline = new MiniEl("div", { "data-testid": "agent-timeline" });
  const btn = new MiniEl("div", {
    role: "button",
    "aria-label": "Worked for 5m 50s, ended 2:27 PM",
  });
  const sizer = new MiniEl("span", { dir: "auto" });
  const sizerText = sizer.appendTextNode("Worked for 5m 50s");
  h.wrapSpan(sizer, sizerText);
  const overlay = new MiniEl("span", { dir: "auto" });
  const overlayText = overlay.appendTextNode("2:27 PM");
  h.wrapSpan(overlay, overlayText);
  btn.appendChild(sizer);
  btn.appendChild(overlay);
  timeline.appendChild(btn);

  // Sidebar timestamp owned by session-time (reproduces B6 must-fix 1 Metro-patched relative-age tick)
  const sidebarTs = new MiniEl("span", {
    "data-paseo-finder-owner": "session-time:sidebar-timestamp",
    "data-paseo-finder-desired-text": "7h ago · 01:38",
  });
  const sidebarTsText = sidebarTs.appendTextNode("7h ago · 01:38");
  h.wrapSpan(sidebarTs, sidebarTsText);
  timeline.appendChild(sidebarTs);
  h.body.appendChild(timeline);

  (globalThis as any).window = h.fakeWin;
  (globalThis as any).document = h.doc;
  try {
    assert.equal(
      typeof (sessionTime as Record<string, unknown>).hasSessionTimeDecorationSignature,
      "undefined",
      "D27-v2: hasSessionTimeDecorationSignature must be removed rather than left unwired",
    );

    syncSessionTimePreferences({ enabled: true, clockFormat: "24h" });
    const dispose = installDesktopSessionTimeEnhancer();
    try {
      h.stepFrames(2);

      // 1) Host rewrites in this copy's own format with a different relative age (Metro-patched sidebar tick + footer age tick) -> MUST be "native"
      h.externalWrite(sidebarTs, sidebarTsText, "8h ago · 01:38");
      h.emitObs([{ type: "characterData", target: sidebarTsText }]);
      h.advanceMs(300);

      h.externalWrite(sizer, sizerText, "Worked for 5m 50s · 14:27 (2m ago)");
      h.emitObs([{ type: "characterData", target: sizerText }]);
      h.advanceMs(300);

      // 2) Host rewrites footer overlay to compact hover form -> MUST be "native"
      h.externalWrite(overlay, overlayText, "12/14 14:27:05 GMT+8");
      h.emitObs([{ type: "characterData", target: overlayText }]);
      h.advanceMs(300);

      // 3) Host updates duration + aria-label simultaneously -> MUST be "native"
      btn.setAttribute("aria-label", "Worked for 6m 1s, ended 2:28 PM");
      h.externalWrite(sizer, sizerText, "Worked for 6m 1s");
      h.emitObs([{ type: "characterData", target: sizerText }]);
      h.advanceMs(300);

      // 4) Host switches locale to Chinese native text -> MUST be "native"
      h.externalWrite(sizer, sizerText, "已工作 6分1秒");
      h.emitObs([{ type: "characterData", target: sizerText }]);
      h.advanceMs(300);

      // 5) 12-hour decorated format -> MUST also be "native" in this landing
      h.externalWrite(sizer, sizerText, "Worked for 6m 1s · 2:28 PM (1m ago)");
      h.emitObs([{ type: "characterData", target: sizerText }]);
      h.advanceMs(300);

      const agg = getFlapAggregate(h.fakeWin);
      assert.ok(
        (agg.eventCounts["session-time|sidebar-timestamp|native-refresh|native"] ?? 0) >= 1,
        `expected Metro-patched sidebar tick as native-refresh|native, got ${JSON.stringify(agg.eventCounts)}`,
      );
      assert.ok(
        (agg.eventCounts["session-time|turn-footer|native-refresh|native"] ?? 0) >= 5,
        `expected >= 5 turn-footer native-refresh|native events, got ${JSON.stringify(agg.eventCounts)}`,
      );

      const foreignEventKeys = Object.keys(agg.eventCounts).filter(
        (k) => k.startsWith("session-time|") && k.endsWith("|foreign"),
      );
      const foreignFlapKeys = Object.keys(agg.counts).filter(
        (k) => k.startsWith("session-time|") && k.endsWith("|foreign"),
      );
      assert.deepEqual(
        foreignEventKeys,
        [],
        `D27-v2: no session-time event key may carry '|foreign', got ${JSON.stringify(agg.eventCounts)}`,
      );
      assert.deepEqual(
        foreignFlapKeys,
        [],
        `D27-v2: no session-time flap key may carry '|foreign', got ${JSON.stringify(agg.counts)}`,
      );
    } finally {
      dispose();
    }
  } finally {
    setFlapClockForTests(null);
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    resetDomObserverBusForTests();
  }
});
