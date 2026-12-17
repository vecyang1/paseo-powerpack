/// <reference lib="dom" />
import { createVisibilityAwareInterval } from "./dom-observer-bus";
import { findHostRuntimeModule, findQuotaSessionStore } from "./quota-queue-guard-web";
import { requireMetroExport, resolveExplicitWebWindow, type MetroWindow } from "./metro-registry";

export const NEW_WORKSPACE_SUBMIT_TESTIDS = [
  "workspace-create-submit",
  "new-workspace-launch-submit",
] as const;

export const NEW_WORKSPACE_SUBMIT_SELECTOR = NEW_WORKSPACE_SUBMIT_TESTIDS.map(
  (id) => `[data-testid="${id}"]`,
).join(", ");

const GLOBAL_BRIDGE_KEY = "__paseoFinderNewWorkspaceDedupe";
const PATCH_MARKER = "__paseoFinderNewWorkspaceDedupePatched";
export const CREATE_AGENT_PREFS_STORAGE_KEY = "@paseo:create-agent-preferences";
export const FLASH_HIGH_MIGRATION_SENTINEL_KEY = "paseo:finder-plugin:flash-high-pref-migrated-v1";
export const CANONICAL_DEFAULT_FLASH_MODEL = "gemini-4-hydrogen-high";

const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const POST_SUCCESS_COOLDOWN_MS = 1_500;
const INFLIGHT_RPC_TTL_MS = 30_000;

export interface NewWorkspaceDedupeReceipt {
  at: string;
  layer: "ui-capture" | "rpc-coalesce";
  fingerprint: string;
  action: "armed" | "blocked" | "coalesced" | "released" | "completed" | "failed";
  detail: string;
}

export interface NewWorkspaceDedupeStatus {
  installed: boolean;
  armed: boolean;
  armedFingerprint: string | null;
  blockedUiDuplicates: number;
  coalescedRpcCalls: number;
  hookedHostRuntime: boolean;
  hookedClientPrototypes: number;
  migratedLegacyModelFrom: string | null;
  recentReceipts: NewWorkspaceDedupeReceipt[];
}

export function isUnsupportedTieredAntigravityModel(modelId: unknown): boolean {
  const m = String(modelId ?? "").trim().toLowerCase();
  if (!m) return false;
  return m.includes("-tiered");
}

// Kept for backwards compatibility; `xhigh` is allowed now that Antigravity Tools >= 5.0.4-beta.15 (#3992) handles same-account fallback.
export function isUnsupportedXHighOrTieredAntigravityModel(modelId: unknown): boolean {
  return isUnsupportedTieredAntigravityModel(modelId);
}

export function isLegacyOrHeavyAntigravityModelPref(modelId: unknown): boolean {
  const m = String(modelId ?? "").trim().toLowerCase();
  if (!m) return false;
  return (
    isUnsupportedTieredAntigravityModel(m) ||
    m.includes("argon") ||
    m.includes("carbon") ||
    m.includes("3.8-flash") ||
    m.includes("3.5-flash")
  );
}

export function sanitizeCreateWorkspaceRequestModel(
  req: unknown,
  targetModel: string = CANONICAL_DEFAULT_FLASH_MODEL,
): string | null {
  if (!req || typeof req !== "object") return null;
  const r = req as Record<string, any>;
  const cfg =
    r.agent && typeof r.agent === "object" && r.agent.config && typeof r.agent.config === "object"
      ? (r.agent.config as Record<string, any>)
      : null;
  if (!cfg) return null;
  const prov = String(cfg.provider ?? "").trim().toLowerCase();
  if (prov && prov !== "antigravity") return null;
  const rawModel = String(cfg.model ?? "").trim();
  if (!isUnsupportedTieredAntigravityModel(rawModel)) return null;
  cfg.model = targetModel;
  return rawModel;
}

export function migrateLegacyDefaultModelPreferences(
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
  options: { force?: boolean; targetModel?: string } = {},
): { migrated: boolean; fromModel: string | null; toModel: string | null } {
  if (!storage) return { migrated: false, fromModel: null, toModel: null };
  const targetModel = options.targetModel ?? CANONICAL_DEFAULT_FLASH_MODEL;
  try {
    const raw = storage.getItem(CREATE_AGENT_PREFS_STORAGE_KEY);
    const existingSentinel = !options.force ? storage.getItem(FLASH_HIGH_MIGRATION_SENTINEL_KEY) : null;
    if (existingSentinel && raw) {
      try {
        const curParsed = JSON.parse(raw) as Record<string, any>;
        const curModel = curParsed?.providerPreferences?.antigravity?.model;
        const curProfile = curParsed?.agentProfileId;
        // Always heal broken `-tiered` even if `persistFormPreferences()` re-wrote it after sentinel creation
        if (
          !isUnsupportedTieredAntigravityModel(curModel) &&
          !isUnsupportedTieredAntigravityModel(curProfile)
        ) {
          const parsedSentinel = JSON.parse(existingSentinel) as { fromModel?: string | null };
          return { migrated: false, fromModel: parsedSentinel?.fromModel ?? null, toModel: null };
        }
      } catch {
        const parsedSentinel = JSON.parse(existingSentinel) as { fromModel?: string | null };
        return { migrated: false, fromModel: parsedSentinel?.fromModel ?? null, toModel: null };
      }
    } else if (existingSentinel && !raw) {
      const parsedSentinel = JSON.parse(existingSentinel) as { fromModel?: string | null };
      return { migrated: false, fromModel: parsedSentinel?.fromModel ?? null, toModel: null };
    }
    if (!raw) {
      return { migrated: false, fromModel: null, toModel: null };
    }
    let fromModel: string | null = null;
    let changed = false;
    const parsed = JSON.parse(raw) as Record<string, any>;
    if (parsed && typeof parsed === "object") {
      const agyPref = parsed.providerPreferences?.antigravity;
      if (agyPref && typeof agyPref === "object" && isLegacyOrHeavyAntigravityModelPref(agyPref.model)) {
        fromModel = String(agyPref.model);
        agyPref.model = targetModel;
        if (agyPref.thinkingByModel && typeof agyPref.thinkingByModel === "object" && fromModel in agyPref.thinkingByModel) {
          delete agyPref.thinkingByModel[fromModel];
        }
        changed = true;
      }
      if (typeof parsed.agentProfileId === "string" && isLegacyOrHeavyAntigravityModelPref(parsed.agentProfileId)) {
        delete parsed.agentProfileId;
        changed = true;
      }
      if (changed) {
        storage.setItem(CREATE_AGENT_PREFS_STORAGE_KEY, JSON.stringify(parsed));
      }
    }
    storage.setItem(
      FLASH_HIGH_MIGRATION_SENTINEL_KEY,
      JSON.stringify({ at: new Date().toISOString(), fromModel, toModel: changed ? targetModel : null }),
    );
    return { migrated: changed, fromModel, toModel: changed ? targetModel : null };
  } catch {
    return { migrated: false, fromModel: null, toModel: null };
  }
}

export interface InstallNewWorkspaceDedupeOptions {
  win?: (Window & typeof globalThis) | null;
  doc?: Document | null;
  lockTimeoutMs?: number;
  postSuccessCooldownMs?: number;
  now?: () => number;
}

interface ArmedUiSubmit {
  fingerprint: string;
  hrefAtStart: string;
  startedAtMs: number;
  submitBtn: Element | null;
  sawDisabled: boolean;
  errorSnapshot: string;
}

interface CoalescedRpcEntry {
  promise: Promise<unknown>;
  startedAtMs: number;
  settled: boolean;
  succeededAtMs: number | null;
}

export function normalizeCreateWorkspaceFingerprint(req: unknown): string | null {
  if (!req || typeof req !== "object") return null;
  const r = req as Record<string, any>;
  // Never interfere with background automation or explicit caller-agent workspace creation
  if (r.background === true || r.callerAgentId) return null;

  const src = r.source && typeof r.source === "object" ? (r.source as Record<string, any>) : {};
  const kind = String(src.kind ?? "").trim() || "directory";
  const dir = String(src.path ?? src.cwd ?? "").trim();
  const projectId = String(src.projectId ?? "").trim();
  const branchName = String(src.branchName ?? "").trim();
  const agent = r.agent && typeof r.agent === "object" ? (r.agent as Record<string, any>) : null;
  const cfg =
    agent?.config && typeof agent.config === "object"
      ? (agent.config as Record<string, any>)
      : {};
  const provider = String(cfg.provider ?? "").trim();
  const model = String(cfg.model ?? "").trim();
  const firstCtx =
    r.firstAgentContext && typeof r.firstAgentContext === "object"
      ? (r.firstAgentContext as Record<string, any>)
      : null;
  const prompt = String(agent?.initialPrompt ?? firstCtx?.prompt ?? "").trim();

  if (!dir && !projectId && !prompt) return null;
  return JSON.stringify([kind, dir, projectId, branchName, provider, model, prompt]);
}

function readWindowHref(win: Window | null | undefined): string {
  try {
    return `${win?.location?.pathname ?? ""}${win?.location?.search ?? ""}`;
  } catch {
    return "";
  }
}

function isPopupSuggestionOpen(doc: Document): boolean {
  const candidates = doc.querySelectorAll?.(
    '[role="listbox"], [role="menu"], [data-radix-popper-content-wrapper], [data-testid*="autocomplete"], [data-testid*="suggestion"], [data-testid*="command-menu"]',
  );
  if (!candidates || candidates.length === 0) return false;
  for (const el of Array.from(candidates)) {
    const html = el as HTMLElement;
    const style = (html as { style?: { display?: string; visibility?: string } }).style;
    if (style?.display === "none" || style?.visibility === "hidden") continue;
    if (el.getAttribute?.("aria-hidden") === "true") continue;
    return true;
  }
  return false;
}

function findVisibleSubmitButton(doc: Document): HTMLElement | null {
  for (const id of NEW_WORKSPACE_SUBMIT_TESTIDS) {
    const el = doc.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (el) return el;
  }
  return null;
}

function isElementDisabled(el: Element | null): boolean {
  if (!el) return false;
  if ((el as HTMLButtonElement).disabled === true) return true;
  if (el.getAttribute?.("aria-disabled") === "true") return true;
  if (el.hasAttribute?.("disabled")) return true;
  return false;
}

function readComposerPromptValue(root: ParentNode | null | undefined): string {
  if (!root || typeof root.querySelector !== "function") return "";
  const ta = root.querySelector<HTMLTextAreaElement>("textarea");
  if (ta && typeof ta.value === "string") return ta.value;
  const ce = root.querySelector<HTMLElement>('[contenteditable="true"], [role="textbox"]');
  if (ce) return ce.textContent ?? "";
  return "";
}

function isOnNewWorkspaceSurface(win: Window, doc: Document): boolean {
  const href = readWindowHref(win);
  if (href.includes("/new-workspace")) return true;
  return findVisibleSubmitButton(doc) !== null;
}

function readSurfaceErrorSignature(doc: Document): string {
  const errNodes = doc.querySelectorAll?.('[data-testid*="error"], [role="alert"]');
  if (!errNodes || errNodes.length === 0) return "";
  return Array.from(errNodes)
    .map((n) => (n.textContent ?? "").trim())
    .filter(Boolean)
    .slice(0, 3)
    .join("|");
}

function findEnclosingComposerContainer(
  target: Element,
  submitBtn: Element | null,
): Element | null {
  if (submitBtn) {
    let cur = submitBtn.parentElement;
    for (let depth = 0; cur && depth < 8; depth += 1, cur = cur.parentElement) {
      if (cur.contains?.(target) || cur.querySelector?.("textarea, [contenteditable='true']")) {
        if (cur.contains?.(target)) return cur;
      }
    }
  }
  return target.closest?.('[data-testid*="composer"]') ?? submitBtn?.parentElement ?? null;
}

export function wrapClientCreateWorkspace(
  client: Record<string, any> | null | undefined,
  options: {
    now?: () => number;
    postSuccessCooldownMs?: number;
    onCoalesced?: (fingerprint: string) => void;
    onSettled?: (fingerprint: string, ok: boolean) => void;
  } = {},
): (() => void) | null {
  if (!client || typeof client.createWorkspace !== "function") return null;
  const proto = Object.getPrototypeOf(client) as Record<string, any> | null;
  const targetObj =
    proto &&
    typeof proto.createWorkspace === "function" &&
    proto !== Object.prototype
      ? proto
      : client;

  const existing = targetObj[PATCH_MARKER] as
    | { restore?: () => void; inflight?: Map<string, CoalescedRpcEntry> }
    | undefined;
  if (existing) {
    return existing.restore ?? null;
  }

  const origCreateWorkspace = targetObj.createWorkspace as (
    this: unknown,
    req: unknown,
    reqId?: unknown,
  ) => Promise<any>;
  const nowFn = options.now ?? (() => Date.now());
  const postCooldown = options.postSuccessCooldownMs ?? POST_SUCCESS_COOLDOWN_MS;
  const inflight = new Map<string, CoalescedRpcEntry>();

  const wrapped = function (this: unknown, req: unknown, reqId?: unknown): Promise<any> {
    sanitizeCreateWorkspaceRequestModel(req);
    const fp = normalizeCreateWorkspaceFingerprint(req);
    if (!fp) {
      return origCreateWorkspace.call(this, req, reqId);
    }

    const clientScope =
      this && typeof (this as { serverId?: string }).serverId === "string"
        ? `${(this as { serverId: string }).serverId}::${fp}`
        : fp;
    const tNow = nowFn();
    const prev = inflight.get(clientScope);
    if (prev) {
      const stillInFlight = !prev.settled && tNow - prev.startedAtMs < INFLIGHT_RPC_TTL_MS;
      const inPostSuccessCooldown =
        prev.settled &&
        prev.succeededAtMs !== null &&
        tNow - prev.succeededAtMs < postCooldown;
      if (stillInFlight || inPostSuccessCooldown) {
        options.onCoalesced?.(fp);
        return prev.promise;
      }
      inflight.delete(clientScope);
    }

    const entry: CoalescedRpcEntry = {
      promise: Promise.resolve(null),
      startedAtMs: tNow,
      settled: false,
      succeededAtMs: null,
    };

    const p = Promise.resolve()
      .then(() => origCreateWorkspace.call(this, req, reqId))
      .then((res) => {
        entry.settled = true;
        if (res && !res.error && res.workspace) {
          entry.succeededAtMs = nowFn();
          options.onSettled?.(fp, true);
        } else {
          inflight.delete(clientScope);
          options.onSettled?.(fp, false);
        }
        return res;
      })
      .catch((err) => {
        entry.settled = true;
        inflight.delete(clientScope);
        options.onSettled?.(fp, false);
        throw err;
      });

    entry.promise = p;
    inflight.set(clientScope, entry);
    return p;
  };

  const restore = () => {
    if (targetObj.createWorkspace === wrapped) {
      targetObj.createWorkspace = origCreateWorkspace;
    }
    delete targetObj[PATCH_MARKER];
    inflight.clear();
  };

  targetObj.createWorkspace = wrapped;
  targetObj[PATCH_MARKER] = { restore, inflight };
  return restore;
}

export function installNewWorkspaceDedupe(
  options: InstallNewWorkspaceDedupeOptions = {},
): () => void {
  const targetWin = resolveExplicitWebWindow<Window & typeof globalThis>(options.win);
  const targetDoc =
    options.doc ?? targetWin?.document ?? (options.win === null ? null : typeof document !== "undefined" ? document : null);
  if (!targetWin || !targetDoc) {
    return () => {};
  }

  const nowFn = options.now ?? (() => Date.now());
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const postCooldownMs = options.postSuccessCooldownMs ?? POST_SUCCESS_COOLDOWN_MS;

  let armed: ArmedUiSubmit | null = null;
  let blockedUiDuplicates = 0;
  let coalescedRpcCalls = 0;
  let hookedHostRuntime = false;
  let disposed = false;
  const restoredProtos: Array<() => void> = [];
  const receipts: NewWorkspaceDedupeReceipt[] = [];

  const migResult = migrateLegacyDefaultModelPreferences(
    (() => {
      try {
        return targetWin.localStorage;
      } catch {
        return null;
      }
    })(),
  );
  let migratedLegacyModelFrom: string | null = migResult.fromModel;
  if (migResult.migrated) {
    try {
      const prefMod = requireMetroExport(
        "createAgentPreferencesService",
        targetWin as unknown as MetroWindow,
      );
      const svc = prefMod?.exports?.createAgentPreferencesService as
        | { update?: (updater: (cur: Record<string, any>) => Record<string, any>) => Promise<unknown> }
        | undefined;
      if (svc && typeof svc.update === "function") {
        void svc.update((cur) => {
          const agyPref = cur?.providerPreferences?.antigravity;
          if (!agyPref || !isLegacyOrHeavyAntigravityModelPref(agyPref.model)) return cur;
          const nextAgy = { ...agyPref, model: CANONICAL_DEFAULT_FLASH_MODEL };
          if (nextAgy.thinkingByModel && typeof nextAgy.thinkingByModel === "object") {
            const cleanedThinking = { ...nextAgy.thinkingByModel };
            delete cleanedThinking[String(agyPref.model)];
            nextAgy.thinkingByModel = cleanedThinking;
          }
          const next: Record<string, any> = {
            ...cur,
            providerPreferences: {
              ...(cur.providerPreferences ?? {}),
              antigravity: nextAgy,
            },
          };
          if (typeof next.agentProfileId === "string" && isLegacyOrHeavyAntigravityModelPref(next.agentProfileId)) {
            delete next.agentProfileId;
          }
          return next;
        });
      }
    } catch {
      // Non-fatal; localStorage is already updated for next hydration
    }
  }

  const pushReceipt = (
    layer: NewWorkspaceDedupeReceipt["layer"],
    action: NewWorkspaceDedupeReceipt["action"],
    fingerprint: string,
    detail: string,
  ) => {
    receipts.unshift({
      at: new Date(nowFn()).toISOString(),
      layer,
      action,
      fingerprint,
      detail,
    });
    if (receipts.length > 20) receipts.length = 20;
  };

  const clearArm = (reason: string) => {
    if (!armed) return;
    const prev = armed;
    armed = null;
    try {
      if (prev.submitBtn?.getAttribute?.("data-paseo-finder-submitting") === "true") {
        prev.submitBtn.removeAttribute("data-paseo-finder-submitting");
        if (prev.submitBtn.getAttribute("aria-busy") === "true") {
          prev.submitBtn.removeAttribute("aria-busy");
        }
      }
    } catch {
      // Ignore detached DOM node errors
    }
    pushReceipt("ui-capture", "released", prev.fingerprint, reason);
  };

  const hookClient = (clientObj: unknown) => {
    if (!clientObj || typeof clientObj !== "object") return;
    const restore = wrapClientCreateWorkspace(clientObj as Record<string, any>, {
      now: nowFn,
      postSuccessCooldownMs: postCooldownMs,
      onCoalesced: (fp) => {
        coalescedRpcCalls += 1;
        pushReceipt("rpc-coalesce", "coalesced", fp, "Coalesced duplicate createWorkspace RPC");
      },
      onSettled: (fp, ok) => {
        pushReceipt(
          "rpc-coalesce",
          ok ? "completed" : "failed",
          fp,
          ok ? "Workspace created" : "Workspace create failed; lock released",
        );
        if (!ok) {
          clearArm("rpc-failed");
        }
      },
    });
    if (restore && !restoredProtos.includes(restore)) {
      restoredProtos.push(restore);
    }
  };

  let origGetClient: ((serverId: string) => unknown) | null = null;
  let patchedProto: Record<string, any> | null = null;

  const ensureHostRuntimeHooked = () => {
    const mod = findHostRuntimeModule(targetWin as unknown as MetroWindow);
    const proto = mod?.HostRuntimeStore?.prototype as Record<string, any> | undefined;
    if (proto && typeof proto.getClient === "function" && !proto[PATCH_MARKER]) {
      origGetClient = proto.getClient as (serverId: string) => unknown;
      patchedProto = proto;
      proto.getClient = function (this: unknown, serverId: string) {
        const c = origGetClient!.call(this, serverId);
        if (c) hookClient(c);
        return c;
      };
      proto[PATCH_MARKER] = true;
      hookedHostRuntime = true;
    }

    try {
      const store =
        typeof mod?.getHostRuntimeStore === "function" ? mod.getHostRuntimeStore() : null;
      const ctrls = (store as { controllers?: Map<string, { getClient?: () => unknown }> } | null)
        ?.controllers;
      if (ctrls && typeof ctrls.values === "function") {
        for (const ctrl of ctrls.values()) {
          const c = ctrl?.getClient?.();
          if (c) hookClient(c);
        }
      }
    } catch {
      // Store may still be initializing
    }

    try {
      const sessStore = findQuotaSessionStore(targetWin as unknown as MetroWindow);
      const sessions = sessStore?.getState?.()?.sessions;
      if (sessions && typeof sessions === "object") {
        for (const slice of Object.values(sessions)) {
          if (slice?.client) hookClient(slice.client);
        }
      }
    } catch {
      // Ignore session store bootstrap errors
    }
  };

  ensureHostRuntimeHooked();

  const shouldHoldExistingArm = (nowMs: number): boolean => {
    if (!armed) return false;
    const currentHref = readWindowHref(targetWin);
    if (currentHref !== armed.hrefAtStart) {
      clearArm("navigated");
      return false;
    }
    if (nowMs - armed.startedAtMs >= lockTimeoutMs) {
      clearArm("timeout");
      return false;
    }
    const errSig = readSurfaceErrorSignature(targetDoc);
    if (errSig && errSig !== armed.errorSnapshot) {
      clearArm("surface-error");
      return false;
    }
    if (armed.submitBtn && (armed.submitBtn as { isConnected?: boolean }).isConnected === false) {
      armed.submitBtn = findVisibleSubmitButton(targetDoc);
    }
    if (armed.submitBtn) {
      const disabledNow = isElementDisabled(armed.submitBtn);
      if (disabledNow) {
        armed.sawDisabled = true;
      } else if (armed.sawDisabled) {
        clearArm("button-re-enabled");
        return false;
      }
    }
    return true;
  };

  const buildUiFingerprint = (submitBtn: Element | null, evTarget: Element): string => {
    const scope = findEnclosingComposerContainer(evTarget, submitBtn) ?? targetDoc;
    const prompt = readComposerPromptValue(scope).trim();
    return `${readWindowHref(targetWin)}::${prompt}`;
  };

  const handleSubmitAttempt = (
    ev: Event,
    kind: "click" | "enter",
    submitBtn: Element | null,
    targetEl: Element,
  ) => {
    ensureHostRuntimeHooked();
    const nowMs = nowFn();

    if (shouldHoldExistingArm(nowMs)) {
      blockedUiDuplicates += 1;
      if (typeof ev.preventDefault === "function") ev.preventDefault();
      if (typeof ev.stopPropagation === "function") ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === "function") ev.stopImmediatePropagation();
      pushReceipt(
        "ui-capture",
        "blocked",
        armed!.fingerprint,
        `Blocked duplicate ${kind} submit (${nowMs - armed!.startedAtMs}ms after initial submit)`,
      );
      return;
    }

    const fp = buildUiFingerprint(submitBtn, targetEl);
    armed = {
      fingerprint: fp,
      hrefAtStart: readWindowHref(targetWin),
      startedAtMs: nowMs,
      submitBtn,
      sawDisabled: isElementDisabled(submitBtn),
      errorSnapshot: readSurfaceErrorSignature(targetDoc),
    };
    try {
      if (submitBtn) {
        submitBtn.setAttribute("aria-busy", "true");
        submitBtn.setAttribute("data-paseo-finder-submitting", "true");
      }
    } catch {
      // Ignore synthetic element attribute failures
    }
    pushReceipt("ui-capture", "armed", fp, `Armed on ${kind}`);
  };

  const onClickCapture = (ev: Event) => {
    if (disposed) return;
    const target = ev.target as Element | null;
    if (!target || typeof target.closest !== "function") return;
    const submitBtn = target.closest(NEW_WORKSPACE_SUBMIT_SELECTOR);
    if (!submitBtn) return;
    handleSubmitAttempt(ev, "click", submitBtn, target);
  };

  const onKeyDownCapture = (ev: Event) => {
    if (disposed) return;
    const ke = ev as KeyboardEvent;
    if (ke.key !== "Enter" && ke.code !== "Enter") return;
    if (ke.shiftKey || ke.altKey || ke.metaKey || ke.ctrlKey || ke.isComposing) return;

    const target = (ke.target as Element | null) ?? targetDoc.activeElement;
    if (!target) return;
    const tag = (target.tagName ?? "").toUpperCase();
    const isInputBox =
      tag === "TEXTAREA" ||
      target.getAttribute?.("contenteditable") === "true" ||
      target.getAttribute?.("role") === "textbox";
    if (!isInputBox) return;
    if (!isOnNewWorkspaceSurface(targetWin, targetDoc)) return;
    if (isPopupSuggestionOpen(targetDoc)) return;

    const submitBtn = findVisibleSubmitButton(targetDoc);
    if (!submitBtn) return;
    handleSubmitAttempt(ev, "enter", submitBtn, target);
  };

  const onNavigation = () => {
    if (armed && readWindowHref(targetWin) !== armed.hrefAtStart) {
      clearArm("route-change");
    }
    ensureHostRuntimeHooked();
  };

  targetDoc.addEventListener("click", onClickCapture, true);
  targetDoc.addEventListener("keydown", onKeyDownCapture, true);
  targetWin.addEventListener?.("popstate", onNavigation);

  const pollTimer = createVisibilityAwareInterval(
    "new-workspace-dedupe:poll",
    () => {
      if (disposed) return;
      ensureHostRuntimeHooked();
      if (armed) {
        shouldHoldExistingArm(nowFn());
      }
    },
    1_000,
    {
      doc: targetDoc,
      win: targetWin,
      runWhenHidden: true,
      shouldRun: () => !disposed && (!hookedHostRuntime || Boolean(armed)),
    },
  );

  const getStatus = (): NewWorkspaceDedupeStatus => ({
    installed: !disposed,
    armed: Boolean(armed),
    armedFingerprint: armed?.fingerprint ?? null,
    blockedUiDuplicates,
    coalescedRpcCalls,
    hookedHostRuntime,
    hookedClientPrototypes: restoredProtos.length,
    migratedLegacyModelFrom,
    recentReceipts: [...receipts],
  });

  const g = globalThis as Record<string, unknown>;
  g[GLOBAL_BRIDGE_KEY] = {
    status: getStatus,
    reset: () => clearArm("manual-reset"),
    resetAntigravityModelToDefault: () => {
      try {
        const res = migrateLegacyDefaultModelPreferences(targetWin.localStorage, { force: true });
        migratedLegacyModelFrom = res.fromModel;
        return res;
      } catch {
        return { migrated: false, fromModel: null, toModel: null };
      }
    },
  };

  return () => {
    disposed = true;
    pollTimer.stop();
    targetDoc.removeEventListener("click", onClickCapture, true);
    targetDoc.removeEventListener("keydown", onKeyDownCapture, true);
    targetWin.removeEventListener?.("popstate", onNavigation);
    clearArm("disposed");
    if (patchedProto && origGetClient) {
      patchedProto.getClient = origGetClient;
      delete patchedProto[PATCH_MARKER];
    }
    for (const restore of restoredProtos.splice(0)) {
      restore();
    }
    delete g[GLOBAL_BRIDGE_KEY];
  };
}
