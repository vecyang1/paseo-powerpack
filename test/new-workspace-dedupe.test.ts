import assert from "node:assert/strict";
import test from "node:test";
import {
  CANONICAL_DEFAULT_FLASH_MODEL,
  CREATE_AGENT_PREFS_STORAGE_KEY,
  FLASH_HIGH_MIGRATION_SENTINEL_KEY,
  installNewWorkspaceDedupe,
  migrateLegacyDefaultModelPreferences,
  normalizeCreateWorkspaceFingerprint,
  sanitizeCreateWorkspaceRequestModel,
  wrapClientCreateWorkspace,
} from "../client/new-workspace-dedupe-web";

type MockListener = (ev: any) => void;

interface MockElement {
  tagName: string;
  attributes: Map<string, string>;
  children: MockElement[];
  parentElement: MockElement | null;
  value: string;
  textContent: string;
  disabled: boolean;
  isConnected: boolean;
  style: Record<string, string>;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  hasAttribute(k: string): boolean;
  removeAttribute(k: string): void;
  closest(sel: string): MockElement | null;
  contains(other: MockElement | null): boolean;
  querySelector(sel: string): MockElement | null;
  querySelectorAll(sel: string): MockElement[];
  appendChild(ch: MockElement): MockElement;
}

function makeMockHarness(initialHref = "/hosts/local/new-workspace?draftId=d1") {
  const captureListeners = new Map<string, Set<MockListener>>();
  const winListeners = new Map<string, Set<MockListener>>();
  let nowMs = 1_700_000_000_000;
  let currentPathname = initialHref.split("?")[0]!;
  let currentSearch = initialHref.includes("?") ? `?${initialHref.split("?")[1]}` : "";

  function matchSimpleSelector(el: MockElement, sel: string): boolean {
    for (const rawPart of sel.split(",")) {
      const p = rawPart.trim();
      if (!p) continue;
      if (p === "textarea" && el.tagName === "TEXTAREA") return true;
      const containsMatch = p.match(/^\[([a-zA-Z0-9_-]+)\*="([^"]+)"\]$/);
      if (containsMatch) {
        const val = el.getAttribute(containsMatch[1]!) ?? "";
        if (val.includes(containsMatch[2]!)) return true;
        continue;
      }
      const eqMatch = p.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
      if (eqMatch) {
        if (el.getAttribute(eqMatch[1]!) === eqMatch[2]) return true;
        continue;
      }
    }
    return false;
  }

  function makeEl(tag: string, attrs: Record<string, string> = {}): MockElement {
    const attrMap = new Map<string, string>(Object.entries(attrs));
    const el: MockElement = {
      tagName: tag.toUpperCase(),
      attributes: attrMap,
      children: [],
      parentElement: null,
      value: "",
      textContent: "",
      disabled: false,
      isConnected: true,
      style: {},
      setAttribute(k, v) {
        attrMap.set(k, String(v));
      },
      getAttribute(k) {
        return attrMap.get(k) ?? null;
      },
      hasAttribute(k) {
        return attrMap.has(k);
      },
      removeAttribute(k) {
        attrMap.delete(k);
      },
      closest(sel) {
        let cur: MockElement | null = el;
        while (cur) {
          if (matchSimpleSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const hits: MockElement[] = [];
        const walk = (node: MockElement) => {
          for (const ch of node.children) {
            if (matchSimpleSelector(ch, sel)) hits.push(ch);
            walk(ch);
          }
        };
        walk(el);
        return hits;
      },
      appendChild(ch) {
        ch.parentElement = el;
        el.children.push(ch);
        return ch;
      },
    };
    return el;
  }

  const root = makeEl("div");
  const composer = makeEl("div", { "data-testid": "composer" });
  const textarea = makeEl("textarea");
  textarea.value = "Analyze Paseo dual session";
  const submitBtn = makeEl("button", { "data-testid": "workspace-create-submit" });
  const submitIcon = makeEl("span");
  submitBtn.appendChild(submitIcon);
  composer.appendChild(textarea);
  composer.appendChild(submitBtn);
  root.appendChild(composer);

  const doc = {
    body: root,
    activeElement: textarea,
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    addEventListener(type: string, fn: MockListener, capture?: boolean) {
      if (capture) {
        if (!captureListeners.has(type)) captureListeners.set(type, new Set());
        captureListeners.get(type)!.add(fn);
      }
    },
    removeEventListener(type: string, fn: MockListener, capture?: boolean) {
      if (capture) {
        captureListeners.get(type)?.delete(fn);
      }
    },
  } as unknown as Document;

  const win = {
    document: doc,
    location: {
      get pathname() {
        return currentPathname;
      },
      get search() {
        return currentSearch;
      },
    },
    addEventListener(type: string, fn: MockListener) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: MockListener) {
      winListeners.get(type)?.delete(fn);
    },
  } as unknown as Window & typeof globalThis;

  function dispatchClick(target: MockElement = submitIcon) {
    let defaultPrevented = false;
    let stopped = false;
    const ev = {
      target,
      defaultPrevented: false,
      preventDefault() {
        defaultPrevented = true;
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      stopImmediatePropagation() {
        stopped = true;
      },
    };
    for (const fn of captureListeners.get("click") ?? []) {
      fn(ev);
    }
    return { defaultPrevented, stopped };
  }

  function dispatchKeyDown(key: string, opts: { shiftKey?: boolean; isComposing?: boolean } = {}) {
    let defaultPrevented = false;
    let stopped = false;
    const ev = {
      key,
      code: key,
      target: textarea,
      shiftKey: Boolean(opts.shiftKey),
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: Boolean(opts.isComposing),
      defaultPrevented: false,
      preventDefault() {
        defaultPrevented = true;
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      stopImmediatePropagation() {
        stopped = true;
      },
    };
    for (const fn of captureListeners.get("keydown") ?? []) {
      fn(ev);
    }
    return { defaultPrevented, stopped };
  }

  function navigate(href: string) {
    currentPathname = href.split("?")[0]!;
    currentSearch = href.includes("?") ? `?${href.split("?")[1]}` : "";
    for (const fn of winListeners.get("popstate") ?? []) {
      fn({});
    }
  }

  return {
    win,
    doc,
    root,
    textarea,
    submitBtn,
    submitIcon,
    makeEl,
    dispatchClick,
    dispatchKeyDown,
    navigate,
    advanceTime: (ms: number) => {
      nowMs += ms;
    },
    now: () => nowMs,
  };
}

test("1. new-workspace-dedupe blocks duplicate rapid click & Enter in capture phase and unlocks on navigation or popup", () => {
  const h = makeMockHarness();
  const cleanup = installNewWorkspaceDedupe({
    win: h.win,
    doc: h.doc,
    now: h.now,
    lockTimeoutMs: 5_000,
  });

  try {
    // 1. First click passes (arms lock + marks aria-busy)
    const first = h.dispatchClick(h.submitIcon);
    assert.equal(first.defaultPrevented, false);
    assert.equal(h.submitBtn.getAttribute("aria-busy"), "true");

    // 2. Rapid duplicate click 100ms later (before React sets disabled) is blocked
    h.advanceTime(100);
    const secondClick = h.dispatchClick(h.submitBtn);
    assert.equal(secondClick.defaultPrevented, true);
    assert.equal(secondClick.stopped, true);

    // 3. Duplicate Enter immediately after is also blocked
    h.advanceTime(50);
    const dupEnter = h.dispatchKeyDown("Enter");
    assert.equal(dupEnter.defaultPrevented, true);

    const g = globalThis as Record<string, any>;
    const st1 = g.__paseoFinderNewWorkspaceDedupe.status();
    assert.equal(st1.blockedUiDuplicates, 2);
    assert.equal(st1.armed, true);

    // 4. Navigating to the newly created workspace releases the lock
    h.navigate("/hosts/local/workspaces/wks_123");
    assert.equal(g.__paseoFinderNewWorkspaceDedupe.status().armed, false);

    // 5. Opening a new-workspace page later allows Shift+Enter and [role="listbox"] Enter freely
    h.navigate("/hosts/local/new-workspace?draftId=d2");
    assert.equal(h.dispatchKeyDown("Enter", { shiftKey: true }).defaultPrevented, false);
    assert.equal(g.__paseoFinderNewWorkspaceDedupe.status().armed, false);

    const popup = h.makeEl("div", { role: "listbox" });
    h.root.appendChild(popup);
    assert.equal(h.dispatchKeyDown("Enter").defaultPrevented, false);
    assert.equal(
      g.__paseoFinderNewWorkspaceDedupe.status().armed,
      false,
      "Enter selecting a slash/mention listbox item must not arm submit lock",
    );
    popup.parentElement = null;
    h.root.children.pop();

    // 6. Real Enter submit arms, and timeout unlocks after lockTimeoutMs
    assert.equal(h.dispatchKeyDown("Enter").defaultPrevented, false);
    assert.equal(h.dispatchKeyDown("Enter").defaultPrevented, true);
    h.advanceTime(5_100);
    assert.equal(
      h.dispatchKeyDown("Enter").defaultPrevented,
      false,
      "Lock expires after lockTimeoutMs for manual retry",
    );
  } finally {
    cleanup();
  }
});

test("2. wrapClientCreateWorkspace coalesces twin RPC calls across distinct idempotencyKeys and releases on failure", async () => {
  let nowMs = 1_700_000_000_000;
  let underlyingCalls = 0;
  let coalescedCount = 0;
  let shouldFail = false;

  class MockSessionClient {
    serverId = "local";
    async createWorkspace(req: Record<string, any>) {
      underlyingCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (shouldFail) {
        return { error: "Simulated daemon failure" };
      }
      return {
        workspace: { id: `wks_${underlyingCalls}` },
        agent: { id: `ag_${underlyingCalls}` },
        requestKey: req.idempotencyKey,
      };
    }
  }

  const client = new MockSessionClient();
  const restore = wrapClientCreateWorkspace(client, {
    now: () => nowMs,
    postSuccessCooldownMs: 1_500,
    onCoalesced: () => {
      coalescedCount += 1;
    },
  });
  assert.ok(restore);

  try {
    const baseReq = {
      source: { kind: "directory", path: "/Users/test/repo", projectId: "proj_1" },
      agent: {
        initialPrompt: "Check quota routing",
        config: { provider: "antigravity", model: "gemini-4-hydrogen-high" },
      },
    };

    // Two concurrent UI submits 10ms apart with DIFFERENT draft idempotencyKeys
    const [r1, r2] = await Promise.all([
      client.createWorkspace({ ...baseReq, idempotencyKey: "draft_msg_1001" }),
      client.createWorkspace({ ...baseReq, idempotencyKey: "draft_msg_1002" }),
    ]);

    assert.equal(underlyingCalls, 1, "twin createWorkspace RPCs coalesced into 1 wire call");
    assert.equal(coalescedCount, 1);
    assert.equal(r1.workspace?.id, "wks_1");
    assert.equal(r2.workspace?.id, "wks_1");

    // Different prompt or past cooldown creates cleanly
    nowMs += 2_000;
    const r3 = await client.createWorkspace({
      ...baseReq,
      idempotencyKey: "draft_msg_1003",
    });
    assert.equal(underlyingCalls, 2);
    assert.equal(r3.workspace?.id, "wks_2");

    // Failed createWorkspace immediately releases lock for retry
    nowMs += 2_000;
    shouldFail = true;
    const failed = await client.createWorkspace({
      ...baseReq,
      agent: { ...baseReq.agent, initialPrompt: "Retryable task" },
      idempotencyKey: "draft_msg_1004",
    });
    assert.equal(failed.error, "Simulated daemon failure");
    shouldFail = false;
    const retried = await client.createWorkspace({
      ...baseReq,
      agent: { ...baseReq.agent, initialPrompt: "Retryable task" },
      idempotencyKey: "draft_msg_1005",
    });
    assert.equal(retried.workspace?.id, "wks_4");

    // Background automation requests must never be coalesced
    assert.equal(
      normalizeCreateWorkspaceFingerprint({ ...baseReq, background: true }),
      null,
    );
  } finally {
    restore?.();
  }
});

test("3. migrateLegacyDefaultModelPreferences heals sticky heavy/tiered defaults once while preserving user xhigh choice", () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };

  store.set(
    CREATE_AGENT_PREFS_STORAGE_KEY,
    JSON.stringify({
      provider: "antigravity",
      providerPreferences: {
        antigravity: { model: "gemini-4-argon-high", mode: "full-access" },
      },
    }),
  );

  const first = migrateLegacyDefaultModelPreferences(mockStorage);
  assert.equal(first.migrated, true);
  assert.equal(first.fromModel, "gemini-4-argon-high");
  assert.equal(first.toModel, CANONICAL_DEFAULT_FLASH_MODEL);
  assert.ok(store.has(FLASH_HIGH_MIGRATION_SENTINEL_KEY));
  const afterFirst = JSON.parse(store.get(CREATE_AGENT_PREFS_STORAGE_KEY)!);
  assert.equal(afterFirst.providerPreferences.antigravity.model, "gemini-4-hydrogen-high");
  assert.equal(afterFirst.providerPreferences.antigravity.mode, "full-access");

  // User intentionally switches to Hydrogen XHigh later -> sentinel & sanitizer preserve user's xhigh choice
  afterFirst.providerPreferences.antigravity.model = "gemini-4-hydrogen-xhigh";
  store.set(CREATE_AGENT_PREFS_STORAGE_KEY, JSON.stringify(afterFirst));
  const second = migrateLegacyDefaultModelPreferences(mockStorage);
  assert.equal(second.migrated, false);
  assert.equal(
    JSON.parse(store.get(CREATE_AGENT_PREFS_STORAGE_KEY)!).providerPreferences.antigravity.model,
    "gemini-4-hydrogen-xhigh",
  );

  // If Paseo's in-memory `persistFormPreferences()` writes broken `-tiered` back after sentinel creation,
  // migrateLegacyDefaultModelPreferences still heals it to Flash High immediately!
  afterFirst.providerPreferences.antigravity.model = "gemini-4-hydrogen-tiered-xhigh";
  store.set(CREATE_AGENT_PREFS_STORAGE_KEY, JSON.stringify(afterFirst));
  const healedTiered = migrateLegacyDefaultModelPreferences(mockStorage);
  assert.equal(healedTiered.migrated, true);
  assert.equal(healedTiered.fromModel, "gemini-4-hydrogen-tiered-xhigh");
  assert.equal(
    JSON.parse(store.get(CREATE_AGENT_PREFS_STORAGE_KEY)!).providerPreferences.antigravity.model,
    "gemini-4-hydrogen-high",
  );

  // Explicit force reset restores Flash High
  afterFirst.providerPreferences.antigravity.model = "gemini-4-carbon-high";
  store.set(CREATE_AGENT_PREFS_STORAGE_KEY, JSON.stringify(afterFirst));
  const forced = migrateLegacyDefaultModelPreferences(mockStorage, { force: true });
  assert.equal(forced.migrated, true);
  assert.equal(
    JSON.parse(store.get(CREATE_AGENT_PREFS_STORAGE_KEY)!).providerPreferences.antigravity.model,
    "gemini-4-hydrogen-high",
  );
});

test("4. sanitizeCreateWorkspaceRequestModel and wrapClientCreateWorkspace preserve hydrogen-xhigh while healing -tiered", async () => {
  const xhighReq = {
    source: { kind: "directory", path: "/tmp/p-xhigh" },
    agent: {
      config: { provider: "antigravity", model: "gemini-4-hydrogen-xhigh", modeId: "full-access" },
      initialPrompt: "Check xhigh",
    },
  };
  assert.equal(sanitizeCreateWorkspaceRequestModel(xhighReq), null);
  assert.equal(xhighReq.agent.config.model, "gemini-4-hydrogen-xhigh");

  const tieredReq = {
    source: { kind: "directory", path: "/tmp/p-tiered" },
    agent: {
      config: { provider: "antigravity", model: "gemini-4-hydrogen-tiered-xhigh", modeId: "full-access" },
      initialPrompt: "Check tiered",
    },
  };
  assert.equal(sanitizeCreateWorkspaceRequestModel(tieredReq), "gemini-4-hydrogen-tiered-xhigh");
  assert.equal(tieredReq.agent.config.model, "gemini-4-hydrogen-high");

  const forwardedModels: string[] = [];
  const client = {
    serverId: "srv_xhigh",
    async createWorkspace(req: any) {
      forwardedModels.push(String(req?.agent?.config?.model ?? ""));
      return { workspace: { id: "wks_xhigh" } };
    },
  };
  const restore = wrapClientCreateWorkspace(client);
  try {
    await client.createWorkspace({
      source: { kind: "directory", path: "/tmp/p-rpc-xhigh" },
      agent: {
        config: { provider: "antigravity", model: "gemini-4-hydrogen-xhigh", modeId: "full-access" },
        initialPrompt: "Run xhigh",
      },
    });
    assert.deepEqual(forwardedModels, ["gemini-4-hydrogen-xhigh"]);
  } finally {
    restore?.();
  }
});
