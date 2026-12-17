/// <reference lib="dom" />
import { Platform } from "react-native";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  type MediaKind,
  classifyMediaExtension,
  formatMediaDuration,
  inspectMediaRpc,
} from "../shared/media-player-contracts";
import { subscribeDomMutations } from "./dom-observer-bus";
import { markPluginInjected } from "./dom-overlay-guard";
import { isChineseLocale } from "./i18n";
import { openResolvedFileInPaseoWorkspace } from "./markdown-link-web";
import {
  adjustActiveInlinePlayerCount,
  claimExclusiveMediaFocus,
  isLoopbackStreamReachable,
  readMediaPlayerPrefs,
  recordMediaPlaybackReceipt,
  releaseMediaFocus,
} from "./media-player-web";
import { syncPaseoThemeCssVariables } from "./theme-web";
import { cleanExtractedFilePath, getWebWindow, resolveCurrentActiveWorkspaceId } from "./web";

const STYLE_ID = "paseo-finder-inline-media-style";
const BOUND_ATTR = "data-paseo-finder-media-bound";
const INLINE_WRAP_ATTR = "data-paseo-finder-media-inline";

const SVG_PLAY =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg>';
const SVG_PAUSE =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
const SVG_EXTERNAL =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';

const INLINE_MEDIA_CSS = `
span[${INLINE_WRAP_ATTR}] {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  vertical-align: middle;
  margin-left: 6px;
}
.paseo-finder-media-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--paseo-finder-border, #e4e4e7);
  background: var(--paseo-finder-surface-2, #f4f4f5);
  color: var(--paseo-finder-fg, #1a1a1e);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
}
.paseo-finder-media-trigger:hover {
  border-color: var(--paseo-finder-accent, #20744A);
}
.paseo-finder-media-trigger[data-playing="true"] {
  border-color: var(--paseo-finder-accent, #20744A);
  background: var(--paseo-finder-surface-1, #fafafa);
}
.paseo-finder-media-inline-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
  margin-bottom: 4px;
  padding: 10px 12px;
  max-width: 520px;
  border-radius: 8px;
  border: 1px solid var(--paseo-finder-border, #e4e4e7);
  background: var(--paseo-finder-surface-1, #fafafa);
  color: var(--paseo-finder-fg, #1a1a1e);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
.paseo-finder-media-inline-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.paseo-finder-media-inline-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 500;
  color: var(--paseo-finder-fg, #1a1a1e);
}
.paseo-finder-media-inline-time {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--paseo-finder-fg-muted, #71717a);
  white-space: nowrap;
}
.paseo-finder-media-inline-scrub {
  flex: 1;
  height: 5px;
  border-radius: 99px;
  background: var(--paseo-finder-surface-3, #e4e4e7);
  cursor: pointer;
  overflow: hidden;
  position: relative;
}
.paseo-finder-media-inline-fill {
  height: 100%;
  width: 0%;
  background: var(--paseo-finder-accent, #20744A);
  border-radius: 99px;
  pointer-events: none;
}
.paseo-finder-media-inline-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--paseo-finder-border, #e4e4e7);
  background: var(--paseo-finder-surface-0, #ffffff);
  color: var(--paseo-finder-fg, #1a1a1e);
  font-size: 11.5px;
  cursor: pointer;
}
.paseo-finder-media-inline-btn:hover {
  border-color: var(--paseo-finder-accent, #20744A);
}
.paseo-finder-media-inline-video {
  width: 100%;
  max-height: 280px;
  border-radius: 6px;
  background: #000000;
  display: block;
}
`;

export interface InlineChatMediaTarget {
  rawTarget: string;
  mediaKind: MediaKind;
  isExternalHttp: boolean;
  displayName: string;
}

export function extractInlineChatMediaTarget(
  rawHrefOrText: string | null | undefined,
): InlineChatMediaTarget | null {
  const trimmed = (rawHrefOrText ?? "").trim();
  if (!trimmed || trimmed.length > 512) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const kind = classifyMediaExtension(u.pathname);
      if (!kind || kind === "unknown") return null;
      const base = u.pathname.split("/").filter(Boolean).pop() ?? trimmed;
      return {
        rawTarget: trimmed,
        mediaKind: kind,
        isExternalHttp: true,
        displayName: decodeURIComponent(base),
      };
    } catch {
      return null;
    }
  }

  const cleaned = cleanExtractedFilePath(trimmed);
  if (!cleaned || /\s/.test(cleaned) && !cleaned.includes("/") && !cleaned.includes("\\")) {
    return null;
  }
  const withoutAnchor = cleaned.split("#")[0] ?? cleaned;
  const kind = classifyMediaExtension(withoutAnchor);
  if (!kind || kind === "unknown") return null;
  const base = withoutAnchor.split(/[/\\]/).filter(Boolean).pop() ?? withoutAnchor;
  return {
    rawTarget: withoutAnchor,
    mediaKind: kind,
    isExternalHttp: false,
    displayName: base,
  };
}

export interface InstallInlineChatMediaOptions {
  inspectMedia: (
    input: RpcInput<typeof inspectMediaRpc>,
  ) => Promise<RpcOutput<typeof inspectMediaRpc>>;
  getLocale?: () => string;
}

export function installInlineChatMediaPlayer(
  options: InstallInlineChatMediaOptions,
): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  const doc = document;
  const win = window;
  syncPaseoThemeCssVariables(doc, win);

  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = INLINE_MEDIA_CSS;
    (doc.head ?? doc.documentElement)?.appendChild(style);
  }

  let disposed = false;
  let rafId: number | null = null;
  const activeElementStops = new Set<() => void>();
  const mountedInlineNodes = new Set<Element>();

  const getZh = () => isChineseLocale(options.getLocale?.() ?? win.navigator?.language);

  const openInTab = (resolvedOrRaw: string, relativePath?: string | null) => {
    const wsId = resolveCurrentActiveWorkspaceId(doc as never, win as never) ?? undefined;
    openResolvedFileInPaseoWorkspace(resolvedOrRaw, {
      workspaceId: wsId,
      workspaceRelativePath: relativePath ?? null,
    });
  };

  const buildPlayableCard = (
    target: InlineChatMediaTarget,
    hostContainer: HTMLElement,
    triggerBtn?: HTMLButtonElement,
  ) => {
    syncPaseoThemeCssVariables(doc, win);
    const zh = getZh();
    const card = doc.createElement("div");
    card.className = "paseo-finder-media-inline-card";
    card.setAttribute("data-testid", "paseo-finder-inline-media-card");
    markPluginInjected(card);

    const row = doc.createElement("div");
    row.className = "paseo-finder-media-inline-row";

    const playBtn = doc.createElement("button");
    playBtn.type = "button";
    playBtn.className = "paseo-finder-media-inline-btn";
    playBtn.setAttribute("data-testid", "paseo-finder-inline-media-play-toggle");
    playBtn.setAttribute("aria-label", zh ? "播放或暂停" : "Play or pause");
    playBtn.innerHTML = SVG_PLAY;

    const titleEl = doc.createElement("div");
    titleEl.className = "paseo-finder-media-inline-title";
    titleEl.textContent = target.displayName;

    const scrubWrap = doc.createElement("div");
    scrubWrap.className = "paseo-finder-media-inline-scrub";
    scrubWrap.setAttribute("data-testid", "paseo-finder-inline-media-scrub");
    const scrubFill = doc.createElement("div");
    scrubFill.className = "paseo-finder-media-inline-fill";
    scrubWrap.appendChild(scrubFill);

    const timeEl = doc.createElement("span");
    timeEl.className = "paseo-finder-media-inline-time";
    timeEl.textContent = "0:00 / 0:00";

    row.appendChild(playBtn);
    row.appendChild(titleEl);
    row.appendChild(timeEl);

    let tabBtn: HTMLButtonElement | null = null;
    if (!target.isExternalHttp) {
      tabBtn = doc.createElement("button");
      tabBtn.type = "button";
      tabBtn.className = "paseo-finder-media-inline-btn";
      tabBtn.setAttribute("data-testid", "paseo-finder-inline-media-open-tab");
      tabBtn.innerHTML = `${SVG_EXTERNAL}<span>${zh ? "标签页" : "Tab"}</span>`;
      row.appendChild(tabBtn);
    }

    card.appendChild(row);
    card.appendChild(scrubWrap);

    const mediaTag = target.mediaKind === "video" ? "video" : "audio";
    const mediaEl = doc.createElement(mediaTag) as HTMLAudioElement | HTMLVideoElement;
    mediaEl.setAttribute("data-testid", `paseo-finder-inline-${mediaTag}`);
    mediaEl.preload = "metadata";
    if (target.mediaKind === "video") {
      mediaEl.className = "paseo-finder-media-inline-video";
      (mediaEl as HTMLVideoElement).playsInline = true;
    } else {
      mediaEl.style.display = "none";
    }
    card.appendChild(mediaEl);

    let resolvedAbsPath = target.rawTarget;
    let resolvedRelPath: string | null = null;
    let loaded = false;
    let loading = false;

    const pauseSelf = () => {
      if (!mediaEl.paused) mediaEl.pause();
    };

    const stopAndCleanup = () => {
      releaseMediaFocus(pauseSelf);
      try {
        mediaEl.pause();
        mediaEl.removeAttribute("src");
        mediaEl.load();
      } catch {
        // ignore
      }
    };
    activeElementStops.add(stopAndCleanup);

    const updateUi = () => {
      const playing = !mediaEl.paused && !mediaEl.ended;
      playBtn.innerHTML = playing ? SVG_PAUSE : SVG_PLAY;
      if (triggerBtn) {
        triggerBtn.innerHTML = `${playing ? SVG_PAUSE : SVG_PLAY}<span>${
          playing ? (zh ? "暂停" : "Pause") : zh ? "播放" : "Play"
        }</span>`;
        triggerBtn.setAttribute("data-playing", playing ? "true" : "false");
      }
      const cur = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
      const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : 0;
      timeEl.textContent = `${formatMediaDuration(cur)} / ${formatMediaDuration(dur)}`;
      const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
      scrubFill.style.width = `${pct.toFixed(1)}%`;
    };

    mediaEl.addEventListener("loadedmetadata", updateUi);
    mediaEl.addEventListener("timeupdate", updateUi);
    mediaEl.addEventListener("play", () => {
      claimExclusiveMediaFocus(pauseSelf);
      recordMediaPlaybackReceipt({
        fileName: target.displayName,
        mediaKind: target.mediaKind,
        transport: target.isExternalHttp ? "external-http" : "inline-chat-range",
        durationSec: Number.isFinite(mediaEl.duration) ? mediaEl.duration : null,
        ok: true,
      });
      updateUi();
    });
    mediaEl.addEventListener("pause", updateUi);
    mediaEl.addEventListener("ended", () => {
      releaseMediaFocus(pauseSelf);
      updateUi();
    });
    mediaEl.addEventListener("error", () => {
      timeEl.textContent = zh ? "无法解码" : "Decode error";
      playBtn.innerHTML = SVG_PLAY;
      recordMediaPlaybackReceipt({
        fileName: target.displayName,
        mediaKind: target.mediaKind,
        transport: target.isExternalHttp ? "external-http" : "inline-chat-range",
        durationSec: null,
        ok: false,
        note: "Inline decode error",
      });
    });

    const loadSourceAndPlay = async () => {
      if (loading || disposed) return;
      if (loaded) {
        if (mediaEl.paused || mediaEl.ended) {
          claimExclusiveMediaFocus(pauseSelf);
          await mediaEl.play().catch(() => {});
        } else {
          mediaEl.pause();
        }
        return;
      }

      loading = true;
      timeEl.textContent = zh ? "加载中..." : "Loading...";
      try {
        if (target.isExternalHttp) {
          mediaEl.src = target.rawTarget;
          loaded = true;
        } else {
          const wsId = resolveCurrentActiveWorkspaceId(doc as never, win as never) ?? undefined;
          const res = await options.inspectMedia({
            workspaceId: wsId,
            path: target.rawTarget,
            includeWaveform: false,
            preparePlayable: readMediaPlayerPrefs(win.localStorage).enableAutoTranscode,
          });
          if (!res.ok || !res.streamUrl || !isLoopbackStreamReachable(win)) {
            timeEl.textContent = res.error ?? (zh ? "未找到" : "Unavailable");
            loading = false;
            return;
          }
          resolvedAbsPath = res.absolutePath;
          resolvedRelPath = res.relativePath;
          mediaEl.src = res.streamUrl;
          loaded = true;
        }
        claimExclusiveMediaFocus(pauseSelf);
        await mediaEl.play().catch(() => {});
      } catch {
        timeEl.textContent = zh ? "加载失败" : "Load failed";
      } finally {
        loading = false;
        updateUi();
      }
    };

    playBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void loadSourceAndPlay();
    });

    if (tabBtn) {
      tabBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openInTab(resolvedAbsPath, resolvedRelPath);
      });
    }

    scrubWrap.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const rect = scrubWrap.getBoundingClientRect();
      const dur = Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;
      if (rect.width > 0 && dur > 0) {
        const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        mediaEl.currentTime = ratio * dur;
        updateUi();
      }
    });

    if (hostContainer.parentElement) {
      hostContainer.insertAdjacentElement("afterend", card);
    } else {
      hostContainer.appendChild(card);
    }
    mountedInlineNodes.add(card);
    adjustActiveInlinePlayerCount(1);

    return {
      card,
      toggle: loadSourceAndPlay,
      isPlaying: () => !mediaEl.paused && !mediaEl.ended,
    };
  };

  const attachTriggerPill = (
    anchorOrCode: HTMLElement,
    target: InlineChatMediaTarget,
  ) => {
    const zh = getZh();
    const wrap = doc.createElement("span");
    wrap.setAttribute(INLINE_WRAP_ATTR, "true");
    markPluginInjected(wrap);

    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "paseo-finder-media-trigger";
    btn.setAttribute("data-testid", "paseo-finder-inline-media-btn");
    btn.setAttribute("data-media-kind", target.mediaKind);
    btn.setAttribute("data-playing", "false");
    btn.innerHTML = `${SVG_PLAY}<span>${zh ? "播放" : "Play"}</span>`;

    let expanded: ReturnType<typeof buildPlayableCard> | null = null;
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (!expanded) {
        const hostBlock =
          (anchorOrCode.closest("p, li, td, th, blockquote, div") as HTMLElement | null) ??
          anchorOrCode;
        expanded = buildPlayableCard(target, hostBlock, btn);
      }
      void expanded.toggle();
    });

    wrap.appendChild(btn);
    anchorOrCode.insertAdjacentElement("afterend", wrap);
    mountedInlineNodes.add(wrap);
  };

  const scanDocument = () => {
    if (disposed) return;
    const prefs = readMediaPlayerPrefs(win.localStorage);
    if (!prefs.enableInlineChatMediaPlayer) return;
    syncPaseoThemeCssVariables(doc, win);

    const roots = doc.querySelectorAll<HTMLElement>(
      '[data-testid="assistant-message"], [data-testid="user-message"], [data-testid="markdown-preview-frame"]',
    );
    for (let r = 0; r < roots.length; r += 1) {
      const root = roots[r]!;
      const rect = root.getBoundingClientRect?.();
      if (rect && rect.width === 0 && rect.height === 0) continue;

      const anchors = root.querySelectorAll<HTMLAnchorElement>("a[href]");
      for (let i = 0; i < anchors.length; i += 1) {
        const a = anchors[i]!;
        if (a.hasAttribute(BOUND_ATTR)) continue;
        if (a.closest('[data-paseo-finder-injected="true"], pre')) continue;
        a.setAttribute(BOUND_ATTR, "1");
        const href = (a.getAttribute("href") ?? "").trim();
        const target =
          extractInlineChatMediaTarget(href) ??
          extractInlineChatMediaTarget((a.textContent ?? "").trim());
        if (!target) continue;
        attachTriggerPill(a, target);
      }

      const codes = root.querySelectorAll<HTMLElement>("code");
      for (let i = 0; i < codes.length; i += 1) {
        const code = codes[i]!;
        if (code.hasAttribute(BOUND_ATTR)) continue;
        if (code.closest('a, pre, [data-paseo-finder-injected="true"]')) continue;
        code.setAttribute(BOUND_ATTR, "1");
        const target = extractInlineChatMediaTarget(code.textContent);
        if (!target || target.isExternalHttp) continue;
        attachTriggerPill(code, target);
      }

      const imgs = root.querySelectorAll<HTMLImageElement>("img");
      for (let i = 0; i < imgs.length; i += 1) {
        const img = imgs[i]!;
        if (img.hasAttribute(BOUND_ATTR)) continue;
        if (img.closest('[data-paseo-finder-injected="true"]')) continue;
        img.setAttribute(BOUND_ATTR, "1");
        const src = img.getAttribute("src") ?? "";
        const alt = img.getAttribute("alt") ?? "";
        const target =
          extractInlineChatMediaTarget(src) ?? extractInlineChatMediaTarget(alt);
        if (!target) continue;
        if (img.complete && img.naturalWidth === 0) {
          img.style.display = "none";
        }
        const hostBlock = (img.parentElement as HTMLElement | null) ?? img;
        buildPlayableCard(target, hostBlock);
      }

      const mdImgs = root.querySelectorAll<HTMLElement>("[data-paseo-markdown-src]");
      for (let i = 0; i < mdImgs.length; i += 1) {
        const el = mdImgs[i]!;
        if (el.hasAttribute(BOUND_ATTR)) continue;
        if (el.closest('[data-paseo-finder-injected="true"]')) continue;
        el.setAttribute(BOUND_ATTR, "1");
        const target =
          extractInlineChatMediaTarget(el.getAttribute("data-paseo-markdown-src")) ??
          extractInlineChatMediaTarget(el.getAttribute("data-paseo-markdown-alt"));
        if (!target) continue;
        const hostBlock =
          (el.closest("p, li, td, th, blockquote, div") as HTMLElement | null) ?? el;
        buildPlayableCard(target, hostBlock);
      }

      const sourceHolders = Array.from(
        root.querySelectorAll<HTMLElement>("[data-paseo-markdown-image-sources]"),
      );
      if (root.hasAttribute("data-paseo-markdown-image-sources")) {
        sourceHolders.unshift(root);
      } else {
        const ancestor = root.closest<HTMLElement>("[data-paseo-markdown-image-sources]");
        if (ancestor) sourceHolders.unshift(ancestor);
      }
      for (let i = 0; i < sourceHolders.length; i += 1) {
        const holder = sourceHolders[i]!;
        const rawJson = holder.getAttribute("data-paseo-markdown-image-sources") ?? "";
        if (!rawJson || holder.getAttribute(BOUND_ATTR) === rawJson) continue;
        holder.setAttribute(BOUND_ATTR, rawJson);
        try {
          const parsed = JSON.parse(rawJson) as Record<string, string>;
          for (const [k, v] of Object.entries(parsed)) {
            const target = extractInlineChatMediaTarget(v) ?? extractInlineChatMediaTarget(k);
            if (!target) continue;
            if (root.querySelector(`[data-paseo-finder-media-name="${target.displayName}"]`)) {
              continue;
            }
            const cardHost = doc.createElement("span");
            root.appendChild(cardHost);
            const built = buildPlayableCard(target, cardHost);
            built.card.setAttribute("data-paseo-finder-media-name", target.displayName);
            cardHost.remove();
          }
        } catch {
          // Ignore malformed JSON attribute
        }
      }
    }
  };

  const scheduleScan = () => {
    if (rafId !== null || disposed) return;
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      scanDocument();
    });
  };

  scanDocument();

  const domSub = subscribeDomMutations(
    "media-chat-inline",
    () => {
      scheduleScan();
    },
    {
      doc,
      win,
      addedNodesOnly: true,
      minIntervalMs: 150,
    },
  );

  return () => {
    disposed = true;
    if (rafId !== null) {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    domSub.unsubscribe();
    for (const stopFn of activeElementStops) stopFn();
    activeElementStops.clear();
    let removedCards = 0;
    for (const node of mountedInlineNodes) {
      if (node.classList?.contains("paseo-finder-media-inline-card")) {
        removedCards += 1;
      }
      node.remove?.();
    }
    mountedInlineNodes.clear();
    if (removedCards > 0) {
      adjustActiveInlinePlayerCount(-removedCards);
    }
  };
}
