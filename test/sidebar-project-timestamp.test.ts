import assert from "node:assert/strict";
import test from "node:test";
import {
  computeSidebarProjectTimestampRightPx,
  decorateSchedulesDomOnDocument,
  type MinimalScheduleDomDocument,
  type MinimalScheduleDomElement,
} from "../client/schedule-runs-web";

class MockEl implements MinimalScheduleDomElement {
  id?: string;
  title?: string;
  textContent: string | null = "";
  style: Record<string, string> = {};
  parentElement: MinimalScheduleDomElement | null = null;
  children: MockEl[] = [];
  attrs = new Map<string, string>();
  rect?: { left: number; top?: number; right?: number; width: number; height?: number };

  constructor(testId?: string, rect?: { left: number; top?: number; right?: number; width: number; height?: number }) {
    if (testId) this.attrs.set("data-testid", testId);
    this.rect = rect;
  }

  get firstChild(): MinimalScheduleDomElement | null {
    return this.children[0] ?? null;
  }

  getBoundingClientRect() {
    const r = this.rect ?? { left: 0, top: 0, right: 0, width: 0, height: 0 };
    return {
      left: r.left,
      top: r.top ?? 0,
      width: r.width,
      height: r.height ?? 0,
      right: r.right ?? r.left + r.width,
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  matchesSelector(selector: string): boolean {
    const exact = /^\[data-testid="([^"]+)"\]$/.exec(selector);
    if (exact) return this.attrs.get("data-testid") === exact[1];
    const prefix = /^\[data-testid\^="([^"]+)"\]$/.exec(selector);
    if (prefix) return (this.attrs.get("data-testid") ?? "").startsWith(prefix[1]);
    return false;
  }

  querySelectorAll<T = MinimalScheduleDomElement>(selector: string): T[] {
    const out: T[] = [];
    for (const child of this.children) {
      if (child.matchesSelector(selector)) out.push(child as unknown as T);
      out.push(...child.querySelectorAll<T>(selector));
    }
    return out;
  }

  querySelector<T = MinimalScheduleDomElement>(selector: string): T | null {
    return this.querySelectorAll<T>(selector)[0] ?? null;
  }

  appendChild(child: MinimalScheduleDomElement): void {
    const mockChild = child as MockEl;
    mockChild.parentElement = this;
    this.children.push(mockChild);
  }

  insertBefore(newNode: MinimalScheduleDomElement, refNode: MinimalScheduleDomElement | null): void {
    const mockNew = newNode as MockEl;
    mockNew.parentElement = this;
    const idx = refNode ? this.children.indexOf(refNode as MockEl) : -1;
    if (idx >= 0) this.children.splice(idx, 0, mockNew);
    else this.children.push(mockNew);
  }

  addEventListener(): void {}
}

function makeDoc(rows: MockEl[]): MinimalScheduleDomDocument {
  const root = new MockEl();
  for (const r of rows) root.appendChild(r);
  return {
    getElementById: () => null,
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    createElement: () => new MockEl(),
  };
}

test("computeSidebarProjectTimestampRightPx keeps 10px when no trailing chevron exists", () => {
  const row = new MockEl("sidebar-project-row-cowork", { left: 12, right: 260, width: 248 });
  assert.equal(computeSidebarProjectTimestampRightPx(row), 10);
});

test("computeSidebarProjectTimestampRightPx clears Paseo 0.21+ trailing sidebar-group-chevron", () => {
  // Standard desktop chevron at right edge (left=236, right=252, width=16 in a row ending at 260)
  const row1 = new MockEl("sidebar-project-row-cowork", { left: 12, right: 260, width: 248 });
  row1.appendChild(new MockEl("sidebar-group-chevron", { left: 236, right: 252, width: 16 }));
  assert.equal(computeSidebarProjectTimestampRightPx(row1), 28);

  // Wider chevron / larger right inset (left=228 in a row ending at 260 -> 32 + 4 = 36)
  const row2 = new MockEl("sidebar-project-row-wide", { left: 12, right: 260, width: 248 });
  row2.appendChild(new MockEl("sidebar-group-chevron", { left: 228, right: 248, width: 20 }));
  assert.equal(computeSidebarProjectTimestampRightPx(row2), 36);

  // Pre-layout / unmeasured rects fallback -> 30px
  const row3 = new MockEl("sidebar-project-row-prelayout");
  row3.appendChild(new MockEl("sidebar-group-chevron"));
  assert.equal(computeSidebarProjectTimestampRightPx(row3), 30);
});

test("decorateSchedulesDomOnDocument positions project timestamp left of trailing chevron and updates once measured", () => {
  const nowMs = Date.parse("2026-12-14T03:47:00Z");
  const fiftyMinAgo = new Date(nowMs - 50 * 60_000).toISOString();

  const row = new MockEl("sidebar-project-row-cowork");
  const chevron = new MockEl("sidebar-group-chevron");
  row.appendChild(chevron);
  const doc = makeDoc([row]);

  const opts = {
    schedulesById: new Map(),
    totals: { totalSchedules: 0, schedulesWithRuns: 0, totalRuns: 0 },
    isZh: false,
    nowMs,
    projectLastActiveByKey: { cowork: fiftyMinAgo },
    onOpenDrawer: () => {},
    onRunNow: () => {},
  };

  // Pass 1 (pre-layout): falls back to 30px so it never overlaps the chevron
  const pass1 = decorateSchedulesDomOnDocument(doc, opts);
  assert.ok(pass1.domWrites > 0);
  const badge = row.querySelector<MockEl>('[data-testid="sidebar-project-timestamp-cowork"]');
  assert.ok(badge);
  assert.equal(badge.textContent, "50m");
  assert.equal(badge.style.right, "30px");

  // Pass 2 (same state): 0 DOM writes
  const pass2 = decorateSchedulesDomOnDocument(doc, opts);
  assert.equal(pass2.domWrites, 0);

  // Pass 3 (after layout settles with wider inset): updates right offset dynamically
  row.rect = { left: 12, right: 260, width: 248 };
  chevron.rect = { left: 226, right: 246, width: 20 };
  decorateSchedulesDomOnDocument(doc, opts);
  assert.equal(badge.style.right, "38px");

  // Pass 4 (stable again): 0 DOM writes
  const pass4 = decorateSchedulesDomOnDocument(doc, opts);
  assert.equal(pass4.domWrites, 0);
});
