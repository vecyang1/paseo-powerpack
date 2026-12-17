/// <reference lib="dom" />
import { Platform } from "react-native";
import {
  type InspectMediaResponse,
  SUPPORTED_MEDIA_EXTENSIONS,
  clampPlaybackRate,
  classifyMediaExtension,
  convertSrtToVtt,
  formatMediaDuration,
  inferMediaMimeType,
  normalizeWaveformPeaks,
  parseByteRangeHeader,
} from "../shared/media-player-contracts";
import { requireMetroExport } from "./metro-registry";
import { syncPaseoThemeCssVariables } from "./theme-web";
import { getWebWindow } from "./web";

export const MEDIA_PLAYER_PREFS_STORAGE_KEY = "paseo:finder-plugin:media-player-prefs";
export const MEDIA_PLAYER_TELEMETRY_STORAGE_KEY = "paseo:finder-plugin:media-player-telemetry";
export const MEDIA_PLAYER_STATUS_EVENT = "paseo:finder-media-player-status";

export interface MediaPlayerPrefs {
  autoAssociateMediaPanels: boolean;
  enableInlineChatMediaPlayer: boolean;
  enableAutoTranscode: boolean;
  autoplayOnTabOpen: boolean;
  defaultLoop: boolean;
  defaultPlaybackRate: number;
  defaultVolume: number;
}

export const DEFAULT_MEDIA_PLAYER_PREFS: MediaPlayerPrefs = {
  autoAssociateMediaPanels: true,
  enableInlineChatMediaPlayer: true,
  enableAutoTranscode: true,
  autoplayOnTabOpen: false,
  defaultLoop: false,
  defaultPlaybackRate: 1,
  defaultVolume: 0.9,
};

export interface MediaPlaybackReceipt {
  at: string;
  fileName: string;
  mediaKind: string;
  transport: string;
  durationSec: number | null;
  ok: boolean;
  note?: string;
}

export interface MediaPlayerRuntimeStatus {
  prefs: MediaPlayerPrefs;
  associatedCount: number;
  assistantExtensionHooked: boolean;
  activeTabPlayers: number;
  activeInlinePlayers: number;
  playCount: number;
  seekCount: number;
  lastPlayedFile: string | null;
  lastTransport: string | null;
  receipts: MediaPlaybackReceipt[];
}

export interface MountedWebMediaState {
  ready: boolean;
  playing: boolean;
  ended: boolean;
  currentTime: number;
  duration: number;
  bufferedEnd: number;
  volume: number;
  muted: boolean;
  playbackRate: number;
  loop: boolean;
  hasAudio: boolean;
  naturalWidth: number;
  naturalHeight: number;
  activeTransport: "loopback-range" | "blob-url" | "direct-url" | "fallback";
  error: string | null;
}

export interface MountedWebMediaController {
  play(): Promise<void>;
  pause(): void;
  togglePlay(): Promise<void>;
  seekTo(seconds: number): void;
  skipBy(deltaSeconds: number): void;
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
  toggleMute(): void;
  setPlaybackRate(rate: number): void;
  setLoop(loop: boolean): void;
  requestFullscreen(): void;
  togglePictureInPicture(): Promise<void>;
  getSnapshot(): MountedWebMediaState;
}

const runtimeStats = {
  assistantExtensionHooked: false,
  activeTabPlayers: 0,
  activeInlinePlayers: 0,
  playCount: 0,
  seekCount: 0,
  lastPlayedFile: null as string | null,
  lastTransport: null as string | null,
  receipts: [] as MediaPlaybackReceipt[],
};

let telemetryHydrated = false;

function hydrateTelemetryFromSession(): void {
  if (telemetryHydrated || Platform.OS !== "web" || typeof window === "undefined") return;
  telemetryHydrated = true;
  try {
    const raw = window.sessionStorage?.getItem(MEDIA_PLAYER_TELEMETRY_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<typeof runtimeStats>;
    if (typeof parsed.playCount === "number" && parsed.playCount > runtimeStats.playCount) {
      runtimeStats.playCount = parsed.playCount;
    }
    if (typeof parsed.seekCount === "number" && parsed.seekCount > runtimeStats.seekCount) {
      runtimeStats.seekCount = parsed.seekCount;
    }
    if (typeof parsed.lastPlayedFile === "string" && !runtimeStats.lastPlayedFile) {
      runtimeStats.lastPlayedFile = parsed.lastPlayedFile;
    }
    if (typeof parsed.lastTransport === "string" && !runtimeStats.lastTransport) {
      runtimeStats.lastTransport = parsed.lastTransport;
    }
    if (Array.isArray(parsed.receipts) && runtimeStats.receipts.length === 0) {
      runtimeStats.receipts = parsed.receipts.slice(0, 20);
    }
  } catch {
    // Ignore storage read failure
  }
}

function persistTelemetryToSession(): void {
  if (Platform.OS !== "web" || typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(
      MEDIA_PLAYER_TELEMETRY_STORAGE_KEY,
      JSON.stringify({
        playCount: runtimeStats.playCount,
        seekCount: runtimeStats.seekCount,
        lastPlayedFile: runtimeStats.lastPlayedFile,
        lastTransport: runtimeStats.lastTransport,
        receipts: runtimeStats.receipts.slice(0, 20),
      }),
    );
  } catch {
    // Ignore storage quota failure
  }
}

let currentActivePauseFn: (() => void) | null = null;
let installedEnhancer = false;

export function claimExclusiveMediaFocus(pauseThisPlayer: () => void): void {
  if (currentActivePauseFn && currentActivePauseFn !== pauseThisPlayer) {
    try {
      currentActivePauseFn();
    } catch {
      // Ignore pause error from unmounted element
    }
  }
  currentActivePauseFn = pauseThisPlayer;
}

export function releaseMediaFocus(pauseThisPlayer: () => void): void {
  if (currentActivePauseFn === pauseThisPlayer) {
    currentActivePauseFn = null;
  }
}

export function adjustActiveInlinePlayerCount(delta: number): void {
  runtimeStats.activeInlinePlayers = Math.max(0, runtimeStats.activeInlinePlayers + delta);
  emitMediaStatusChanged();
}

export function recordMediaPlaybackReceipt(entry: Omit<MediaPlaybackReceipt, "at">): void {
  hydrateTelemetryFromSession();
  if (entry.ok) {
    runtimeStats.playCount += 1;
    runtimeStats.lastPlayedFile = entry.fileName;
    runtimeStats.lastTransport = entry.transport;
  }
  runtimeStats.receipts.unshift({
    at: new Date().toISOString(),
    ...entry,
  });
  if (runtimeStats.receipts.length > 20) {
    runtimeStats.receipts.length = 20;
  }
  persistTelemetryToSession();
  emitMediaStatusChanged();
}

function emitMediaStatusChanged(): void {
  if (Platform.OS !== "web" || typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(MEDIA_PLAYER_STATUS_EVENT));
  } catch {
    // Ignore
  }
}

export function subscribeMediaPlayerStatus(listener: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") return () => {};
  window.addEventListener(MEDIA_PLAYER_STATUS_EVENT, listener);
  return () => window.removeEventListener(MEDIA_PLAYER_STATUS_EVENT, listener);
}

export function readMediaPlayerPrefs(storage?: Storage | null): MediaPlayerPrefs {
  const targetStorage =
    storage ?? (Platform.OS === "web" && typeof window !== "undefined" ? window.localStorage : null);
  if (!targetStorage) return { ...DEFAULT_MEDIA_PLAYER_PREFS };
  try {
    const raw = targetStorage.getItem(MEDIA_PLAYER_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MEDIA_PLAYER_PREFS };
    const parsed = JSON.parse(raw) as Partial<MediaPlayerPrefs>;
    return {
      autoAssociateMediaPanels: parsed.autoAssociateMediaPanels !== false,
      enableInlineChatMediaPlayer: parsed.enableInlineChatMediaPlayer !== false,
      enableAutoTranscode: parsed.enableAutoTranscode !== false,
      autoplayOnTabOpen: parsed.autoplayOnTabOpen === true,
      defaultLoop: parsed.defaultLoop === true,
      defaultPlaybackRate: clampPlaybackRate(Number(parsed.defaultPlaybackRate ?? 1)),
      defaultVolume:
        typeof parsed.defaultVolume === "number" && Number.isFinite(parsed.defaultVolume)
          ? Math.max(0, Math.min(1, parsed.defaultVolume))
          : DEFAULT_MEDIA_PLAYER_PREFS.defaultVolume,
    };
  } catch {
    return { ...DEFAULT_MEDIA_PLAYER_PREFS };
  }
}

export function syncMediaPlayerPrefs(
  updates: Partial<MediaPlayerPrefs>,
  storage?: Storage | null,
): MediaPlayerPrefs {
  const targetStorage =
    storage ?? (Platform.OS === "web" && typeof window !== "undefined" ? window.localStorage : null);
  const current = readMediaPlayerPrefs(targetStorage);
  const next: MediaPlayerPrefs = {
    ...current,
    ...updates,
    defaultPlaybackRate: clampPlaybackRate(
      updates.defaultPlaybackRate ?? current.defaultPlaybackRate,
    ),
    defaultVolume: Math.max(
      0,
      Math.min(1, updates.defaultVolume ?? current.defaultVolume),
    ),
  };
  if (targetStorage) {
    try {
      targetStorage.setItem(MEDIA_PLAYER_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage error
    }
  }
  if (updates.autoAssociateMediaPanels !== undefined) {
    syncMediaPanelAssociations(
      "file-inspector-finder",
      "media-player",
      next.autoAssociateMediaPanels,
      targetStorage,
    );
  }
  emitMediaStatusChanged();
  return next;
}

export function resetMediaPlayerPrefs(storage?: Storage | null): MediaPlayerPrefs {
  return syncMediaPlayerPrefs({ ...DEFAULT_MEDIA_PLAYER_PREFS }, storage);
}

export function syncMediaPanelAssociations(
  pluginId: string,
  panelId: string,
  enabled: boolean,
  explicitStorage?: Storage | null,
): number {
  const storage =
    explicitStorage ??
    (Platform.OS === "web" ? (getWebWindow()?.localStorage as Storage | undefined) ?? null : null);
  if (!storage) return 0;

  const targetId = `plugin:${pluginId}/${panelId}`;
  const candidateKeys = ["@paseo:app-settings", "@paseo:settings", "paseo:app-settings"];
  let associatedCount = 0;

  try {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.includes("settings") && !candidateKeys.includes(k)) {
        candidateKeys.push(k);
      }
    }
    let matchedAnySettingsKey = false;
    for (const key of candidateKeys) {
      const raw = storage.getItem(key);
      if (!raw) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      matchedAnySettingsKey = true;
      const assoc =
        parsed.filePanelAssociations && typeof parsed.filePanelAssociations === "object"
          ? { ...(parsed.filePanelAssociations as Record<string, string>) }
          : {};
      let changed = false;
      for (const ext of SUPPORTED_MEDIA_EXTENSIONS) {
        const selectorKey = `ext:${ext}`;
        if (enabled) {
          if (!assoc[selectorKey]) {
            assoc[selectorKey] = targetId;
            changed = true;
          }
        } else if (assoc[selectorKey] === targetId) {
          delete assoc[selectorKey];
          changed = true;
        }
      }
      if (changed) {
        parsed.filePanelAssociations = assoc;
        storage.setItem(key, JSON.stringify(parsed));
      }
    }

    if (!matchedAnySettingsKey && enabled) {
      const assoc: Record<string, string> = {};
      for (const ext of SUPPORTED_MEDIA_EXTENSIONS) {
        assoc[`ext:${ext}`] = targetId;
      }
      storage.setItem("@paseo:app-settings", JSON.stringify({ filePanelAssociations: assoc }));
    }

    const primaryRaw = storage.getItem("@paseo:app-settings");
    if (primaryRaw) {
      const parsed = JSON.parse(primaryRaw) as { filePanelAssociations?: Record<string, string> };
      const map = parsed.filePanelAssociations ?? {};
      for (const ext of SUPPORTED_MEDIA_EXTENSIONS) {
        if (map[`ext:${ext}`] === targetId) associatedCount += 1;
      }
    }
  } catch {
    // Non-fatal
  }
  return associatedCount;
}

export function getMediaPlayerRuntimeStatus(storage?: Storage | null): MediaPlayerRuntimeStatus {
  hydrateTelemetryFromSession();
  const prefs = readMediaPlayerPrefs(storage);
  let associatedCount = 0;
  const targetStorage =
    storage ?? (Platform.OS === "web" && typeof window !== "undefined" ? window.localStorage : null);
  if (targetStorage) {
    try {
      const raw = targetStorage.getItem("@paseo:app-settings");
      if (raw) {
        const parsed = JSON.parse(raw) as { filePanelAssociations?: Record<string, string> };
        const assoc = parsed.filePanelAssociations ?? {};
        for (const ext of SUPPORTED_MEDIA_EXTENSIONS) {
          if (assoc[`ext:${ext}`] === "plugin:file-inspector-finder/media-player") {
            associatedCount += 1;
          }
        }
      }
    } catch {
      // ignore
    }
  }
  const liveInlineCount =
    Platform.OS === "web" && typeof document !== "undefined"
      ? document.querySelectorAll('[data-testid="paseo-finder-inline-media-card"]').length
      : runtimeStats.activeInlinePlayers;

  return {
    prefs,
    associatedCount,
    assistantExtensionHooked: runtimeStats.assistantExtensionHooked,
    activeTabPlayers: runtimeStats.activeTabPlayers,
    activeInlinePlayers: liveInlineCount,
    playCount: runtimeStats.playCount,
    seekCount: runtimeStats.seekCount,
    lastPlayedFile: runtimeStats.lastPlayedFile,
    lastTransport: runtimeStats.lastTransport,
    receipts: [...runtimeStats.receipts],
  };
}

/**
 * Adds audio & video extensions into Paseo's `ASSISTANT_FILE_EXTENSIONS` set via Metro export
 * lookup (`client/metro-registry.ts`, zero `window.__c()` calls) so inline code like `` `clip.mp4` ``
 * or `` `voice.mp3` `` becomes directly clickable in chat turns.
 */
export function installAssistantMediaExtensionHook(winOverride?: unknown): boolean {
  if (Platform.OS !== "web") return false;
  const win = (winOverride ?? getWebWindow()) as Window | null;
  if (!win) return false;
  try {
    const hit = requireMetroExport("ASSISTANT_FILE_EXTENSIONS", win as never);
    const setObj = hit?.exports?.ASSISTANT_FILE_EXTENSIONS;
    if (setObj && typeof (setObj as Set<string>).add === "function") {
      for (const ext of SUPPORTED_MEDIA_EXTENSIONS) {
        (setObj as Set<string>).add(ext);
      }
      runtimeStats.assistantExtensionHooked = true;
      return true;
    }
  } catch {
    // Metro module not initialized yet
  }
  return false;
}

export function isLoopbackStreamReachable(
  winOverride?: { location?: { hostname?: string; protocol?: string } } | null,
): boolean {
  const win = winOverride ?? (Platform.OS === "web" && typeof window !== "undefined" ? window : null);
  const proto = (win?.location?.protocol ?? "").toLowerCase();
  const host = (win?.location?.hostname ?? "").toLowerCase();
  if (!host || proto === "paseo:" || proto === "file:") return true;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "app";
}

export async function retypeBlobUrlWithMediaMime(
  blobUrl: string,
  targetMimeType: string,
): Promise<{ url: string; revoke: () => void }> {
  if (
    Platform.OS !== "web" ||
    typeof fetch !== "function" ||
    typeof URL === "undefined" ||
    !blobUrl.startsWith("blob:")
  ) {
    return { url: blobUrl, revoke: () => {} };
  }
  try {
    const res = await fetch(blobUrl);
    const buf = await res.arrayBuffer();
    const typedBlob = new Blob([buf], { type: targetMimeType || "application/octet-stream" });
    const typedUrl = URL.createObjectURL(typedBlob);
    return {
      url: typedUrl,
      revoke: () => {
        try {
          URL.revokeObjectURL(typedUrl);
        } catch {
          // ignore
        }
      },
    };
  } catch {
    return { url: blobUrl, revoke: () => {} };
  }
}

export function isMediaElementInDom(el: Element | null): boolean {
  if (!el) return false;
  return Boolean(el.closest('[data-paseo-media-stage="true"]'));
}

export interface MountWebMediaOptions {
  hostTestId: string;
  rootTestId?: string;
  mediaKind: "audio" | "video";
  streamUrl: string | null;
  fallbackBlobUrl: string | null;
  mimeType: string;
  fileName: string;
  subtitles?: Array<{ label: string; language: string; trackUrl: string }>;
  autoplay?: boolean;
  defaultRate?: number;
  defaultVolume?: number;
  defaultLoop?: boolean;
  onStateChange: (state: MountedWebMediaState) => void;
  onControllerReady?: (ctrl: MountedWebMediaController | null) => void;
}

export function mountWebMediaElement(options: MountWebMediaOptions): () => void {
  if (Platform.OS !== "web" || typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let cleanupFns: Array<() => void> = [];
  let createdBlobRevoke: (() => void) | null = null;
  let triedBlobFallback = false;

  const state: MountedWebMediaState = {
    ready: false,
    playing: false,
    ended: false,
    currentTime: 0,
    duration: 0,
    bufferedEnd: 0,
    volume: Math.max(0, Math.min(1, options.defaultVolume ?? 0.9)),
    muted: false,
    playbackRate: clampPlaybackRate(options.defaultRate ?? 1),
    loop: Boolean(options.defaultLoop),
    hasAudio: options.mediaKind === "audio",
    naturalWidth: 0,
    naturalHeight: 0,
    activeTransport:
      options.streamUrl && isLoopbackStreamReachable() ? "loopback-range" : "blob-url",
    error: null,
  };

  const emitState = () => {
    if (!disposed) {
      options.onStateChange({ ...state });
    }
  };

  const tryMount = (attemptsLeft: number) => {
    if (disposed) return;
    const host = document.querySelector(`[data-testid="${options.hostTestId}"]`) as HTMLElement | null;
    if (!host) {
      if (attemptsLeft > 0) {
        retryTimer = setTimeout(() => tryMount(attemptsLeft - 1), 40);
      }
      return;
    }

    syncPaseoThemeCssVariables(document, window);
    host.replaceChildren();

    const mediaEl = document.createElement(options.mediaKind === "video" ? "video" : "audio") as
      | HTMLVideoElement
      | HTMLAudioElement;
    mediaEl.setAttribute("data-testid", `paseo-media-element-${options.mediaKind}`);
    mediaEl.setAttribute("data-paseo-finder-injected", "true");
    mediaEl.preload = "metadata";
    mediaEl.loop = state.loop;
    mediaEl.volume = state.volume;
    mediaEl.muted = state.muted;
    mediaEl.playbackRate = state.playbackRate;

    if (options.mediaKind === "video") {
      const videoEl = mediaEl as HTMLVideoElement;
      videoEl.playsInline = true;
      videoEl.style.width = "100%";
      videoEl.style.height = "100%";
      videoEl.style.maxHeight = "100%";
      videoEl.style.maxWidth = "100%";
      videoEl.style.objectFit = "contain";
      videoEl.style.display = "block";
      videoEl.style.backgroundColor = "#000000";
      videoEl.style.borderRadius = "6px";
      videoEl.style.outline = "none";
      if (options.subtitles && options.subtitles.length > 0) {
        for (let i = 0; i < options.subtitles.length; i += 1) {
          const sub = options.subtitles[i]!;
          const track = document.createElement("track");
          track.kind = "subtitles";
          track.label = sub.label;
          track.srclang = sub.language;
          track.src = sub.trackUrl;
          if (i === 0) track.default = true;
          videoEl.appendChild(track);
        }
      }
    } else {
      mediaEl.style.display = "none";
    }

    const useLoopback = Boolean(options.streamUrl && isLoopbackStreamReachable());
    const initialSrc = useLoopback ? options.streamUrl! : options.fallbackBlobUrl ?? options.streamUrl ?? "";
    state.activeTransport = useLoopback ? "loopback-range" : "blob-url";

    const pauseThis = () => {
      try {
        if (!mediaEl.paused) {
          mediaEl.pause();
        }
      } catch {
        // ignore
      }
    };

    const assignInitialSource = async () => {
      if (disposed) return;
      if (!useLoopback && options.fallbackBlobUrl) {
        const mime = inferMediaMimeType(options.fileName) || options.mimeType;
        const retyped = await retypeBlobUrlWithMediaMime(options.fallbackBlobUrl, mime);
        if (disposed) {
          retyped.revoke();
          return;
        }
        createdBlobRevoke = retyped.revoke;
        mediaEl.src = retyped.url;
      } else {
        mediaEl.src = initialSrc;
      }
      if (options.autoplay) {
        claimExclusiveMediaFocus(pauseThis);
        void mediaEl.play().catch(() => {});
      }
    };

    const syncFromElement = () => {
      state.playing = !mediaEl.paused && !mediaEl.ended;
      state.ended = mediaEl.ended;
      state.currentTime = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
      state.duration =
        Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : state.duration;
      state.volume = mediaEl.volume;
      state.muted = mediaEl.muted;
      state.playbackRate = mediaEl.playbackRate;
      state.loop = mediaEl.loop;
      if (mediaEl.buffered && mediaEl.buffered.length > 0) {
        state.bufferedEnd = mediaEl.buffered.end(mediaEl.buffered.length - 1);
      }
      if (options.mediaKind === "video") {
        const v = mediaEl as HTMLVideoElement;
        if (v.videoWidth > 0 && v.videoHeight > 0) {
          state.naturalWidth = v.videoWidth;
          state.naturalHeight = v.videoHeight;
        }
      }
      emitState();
    };

    const onLoadedMeta = () => {
      state.ready = true;
      state.error = null;
      syncFromElement();
    };

    const onPlay = () => {
      claimExclusiveMediaFocus(pauseThis);
      recordMediaPlaybackReceipt({
        fileName: options.fileName,
        mediaKind: options.mediaKind,
        transport: state.activeTransport,
        durationSec: state.duration > 0 ? state.duration : null,
        ok: true,
      });
      syncFromElement();
    };

    const onPauseOrEnded = () => {
      if (mediaEl.ended) {
        releaseMediaFocus(pauseThis);
      }
      syncFromElement();
    };

    const onError = () => {
      if (!triedBlobFallback && options.fallbackBlobUrl && useLoopback) {
        triedBlobFallback = true;
        state.activeTransport = "fallback";
        const mime = inferMediaMimeType(options.fileName) || options.mimeType;
        void retypeBlobUrlWithMediaMime(options.fallbackBlobUrl, mime).then((retyped) => {
          if (disposed) {
            retyped.revoke();
            return;
          }
          createdBlobRevoke?.();
          createdBlobRevoke = retyped.revoke;
          mediaEl.src = retyped.url;
          mediaEl.load();
          emitState();
        });
        return;
      }
      const code = mediaEl.error?.code;
      state.error = code
        ? `Media decode error (code ${code})`
        : "Media playback failed for this format";
      state.playing = false;
      recordMediaPlaybackReceipt({
        fileName: options.fileName,
        mediaKind: options.mediaKind,
        transport: state.activeTransport,
        durationSec: null,
        ok: false,
        note: state.error,
      });
      emitState();
    };

    mediaEl.addEventListener("loadedmetadata", onLoadedMeta);
    mediaEl.addEventListener("canplay", onLoadedMeta);
    mediaEl.addEventListener("timeupdate", syncFromElement);
    mediaEl.addEventListener("durationchange", syncFromElement);
    mediaEl.addEventListener("progress", syncFromElement);
    mediaEl.addEventListener("volumechange", syncFromElement);
    mediaEl.addEventListener("ratechange", syncFromElement);
    mediaEl.addEventListener("play", onPlay);
    mediaEl.addEventListener("pause", onPauseOrEnded);
    mediaEl.addEventListener("ended", onPauseOrEnded);
    mediaEl.addEventListener("error", onError);

    host.appendChild(mediaEl);
    runtimeStats.activeTabPlayers += 1;
    emitMediaStatusChanged();

    const controller: MountedWebMediaController = {
      play: async () => {
        claimExclusiveMediaFocus(pauseThis);
        try {
          await mediaEl.play();
        } catch (err) {
          state.error = err instanceof Error ? err.message : String(err);
          emitState();
        }
      },
      pause: () => {
        mediaEl.pause();
      },
      togglePlay: async () => {
        if (mediaEl.paused || mediaEl.ended) {
          await controller.play();
        } else {
          controller.pause();
        }
      },
      seekTo: (seconds: number) => {
        hydrateTelemetryFromSession();
        const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : state.duration;
        const clamped = Math.max(0, dur > 0 ? Math.min(dur, seconds) : seconds);
        mediaEl.currentTime = clamped;
        runtimeStats.seekCount += 1;
        persistTelemetryToSession();
        syncFromElement();
      },
      skipBy: (deltaSeconds: number) => {
        controller.seekTo((Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0) + deltaSeconds);
      },
      setVolume: (vol: number) => {
        const clamped = Math.max(0, Math.min(1, vol));
        mediaEl.volume = clamped;
        if (clamped > 0 && mediaEl.muted) {
          mediaEl.muted = false;
        }
        syncFromElement();
      },
      setMuted: (muted: boolean) => {
        mediaEl.muted = muted;
        syncFromElement();
      },
      toggleMute: () => {
        mediaEl.muted = !mediaEl.muted;
        syncFromElement();
      },
      setPlaybackRate: (rate: number) => {
        mediaEl.playbackRate = clampPlaybackRate(rate);
        syncFromElement();
      },
      setLoop: (loop: boolean) => {
        mediaEl.loop = loop;
        syncFromElement();
      },
      requestFullscreen: () => {
        if (options.mediaKind === "video" && typeof mediaEl.requestFullscreen === "function") {
          void mediaEl.requestFullscreen().catch(() => {});
        }
      },
      togglePictureInPicture: async () => {
        if (options.mediaKind !== "video") return;
        const v = mediaEl as HTMLVideoElement & {
          requestPictureInPicture?: () => Promise<unknown>;
        };
        const docWithPip = document as Document & {
          pictureInPictureElement?: Element | null;
          exitPictureInPicture?: () => Promise<void>;
        };
        try {
          if (docWithPip.pictureInPictureElement === v && typeof docWithPip.exitPictureInPicture === "function") {
            await docWithPip.exitPictureInPicture();
          } else if (typeof v.requestPictureInPicture === "function") {
            await v.requestPictureInPicture();
          }
        } catch {
          // ignore PiP unavailable
        }
      },
      getSnapshot: () => ({ ...state }),
    };

    const rootEl =
      (options.rootTestId
        ? (host.closest(`[data-testid="${options.rootTestId}"]`) as HTMLElement | null)
        : null) ??
      (options.rootTestId
        ? (document.querySelector(`[data-testid="${options.rootTestId}"]`) as HTMLElement | null)
        : null) ??
      host;
    const onVideoClick = () => {
      if (options.mediaKind === "video") {
        void controller.togglePlay();
      }
    };
    const onVideoDblClick = () => {
      if (options.mediaKind === "video") {
        controller.requestFullscreen();
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      const active = document.activeElement;
      if (!active || !rootEl || (active !== rootEl && !rootEl.contains(active))) return;
      if (rootEl.getClientRects().length === 0) return;
      const tag = active.tagName.toLowerCase();
      if (tag === "input" || tag === "textarea" || (active as HTMLElement).isContentEditable) return;
      if (ev.code === "Space" || ev.key === "k" || ev.key === "K") {
        ev.preventDefault();
        void controller.togglePlay();
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        controller.skipBy(-5);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        controller.skipBy(5);
      } else if (ev.key === "j" || ev.key === "J") {
        ev.preventDefault();
        controller.skipBy(-10);
      } else if (ev.key === "l" || ev.key === "L") {
        ev.preventDefault();
        controller.skipBy(10);
      } else if (ev.key === "m" || ev.key === "M") {
        ev.preventDefault();
        controller.toggleMute();
      } else if ((ev.key === "f" || ev.key === "F") && options.mediaKind === "video") {
        ev.preventDefault();
        controller.requestFullscreen();
      }
    };

    mediaEl.addEventListener("click", onVideoClick);
    mediaEl.addEventListener("dblclick", onVideoDblClick);
    window.addEventListener("keydown", onKeyDown);

    options.onControllerReady?.(controller);
    void assignInitialSource();

    cleanupFns.push(() => {
      runtimeStats.activeTabPlayers = Math.max(0, runtimeStats.activeTabPlayers - 1);
      releaseMediaFocus(pauseThis);
      options.onControllerReady?.(null);
      window.removeEventListener("keydown", onKeyDown);
      mediaEl.removeEventListener("click", onVideoClick);
      mediaEl.removeEventListener("dblclick", onVideoDblClick);
      mediaEl.removeEventListener("loadedmetadata", onLoadedMeta);
      mediaEl.removeEventListener("canplay", onLoadedMeta);
      mediaEl.removeEventListener("timeupdate", syncFromElement);
      mediaEl.removeEventListener("durationchange", syncFromElement);
      mediaEl.removeEventListener("progress", syncFromElement);
      mediaEl.removeEventListener("volumechange", syncFromElement);
      mediaEl.removeEventListener("ratechange", syncFromElement);
      mediaEl.removeEventListener("play", onPlay);
      mediaEl.removeEventListener("pause", onPauseOrEnded);
      mediaEl.removeEventListener("ended", onPauseOrEnded);
      mediaEl.removeEventListener("error", onError);
      try {
        mediaEl.pause();
        mediaEl.removeAttribute("src");
        mediaEl.load();
      } catch {
        // ignore
      }
      host.replaceChildren();
      createdBlobRevoke?.();
      createdBlobRevoke = null;
      emitMediaStatusChanged();
    });
  };

  tryMount(10);

  return () => {
    disposed = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    for (const fn of cleanupFns) fn();
    cleanupFns = [];
  };
}

export function runMediaPlayerWebSelfTest(): {
  ok: boolean;
  summary: string;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
} {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

  const extOk =
    classifyMediaExtension("voice.mp3") === "audio" &&
    classifyMediaExtension("demo.mov") === "video" &&
    classifyMediaExtension("index.ts") === null &&
    classifyMediaExtension("script.mts") === null;
  checks.push({
    name: "media-extensions",
    ok: extOk,
    detail: `${SUPPORTED_MEDIA_EXTENSIONS.length} formats (.ts/.mts excluded)`,
  });

  const mimeOk =
    inferMediaMimeType("podcast.m4a") === "audio/mp4" &&
    inferMediaMimeType("clip.webm") === "video/webm" &&
    inferMediaMimeType("track.flac") === "audio/flac";
  checks.push({
    name: "mime-inference",
    ok: mimeOk,
    detail: "m4a/webm/flac",
  });

  const r1 = parseByteRangeHeader("bytes=100-199", 500);
  const r2 = parseByteRangeHeader("bytes=900-1000", 500);
  checks.push({
    name: "range-206-math",
    ok: r1.kind === "partial" && r1.start === 100 && r1.end === 199 && r2.kind === "unsatisfiable",
    detail: "100-199/500 & 416 guard",
  });

  const peaks = normalizeWaveformPeaks([0.2, 0.8, 0.4, 1.0], 24);
  checks.push({
    name: "waveform-peaks",
    ok: peaks.length === 24 && Math.max(...peaks) === 1,
    detail: `${peaks.length} bars`,
  });

  const vtt = convertSrtToVtt("1\n00:00:00,500 --> 00:00:02,000\nHi");
  checks.push({
    name: "subtitle-srt-vtt",
    ok: vtt.startsWith("WEBVTT") && vtt.includes("00:00:00.500 --> 00:00:02.000"),
    detail: formatMediaDuration(125),
  });

  const passCount = checks.filter((c) => c.ok).length;
  return {
    ok: passCount === checks.length,
    summary: `${passCount}/${checks.length} checks passed (${SUPPORTED_MEDIA_EXTENSIONS.length} media formats)`,
    checks,
  };
}

export function installMediaPlayerEnhancer(winOverride?: unknown): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return () => {};
  }
  const win = (winOverride ?? getWebWindow()) as Window | null;
  if (!win) return () => {};

  const prefs = readMediaPlayerPrefs(win.localStorage);
  if (prefs.autoAssociateMediaPanels) {
    syncMediaPanelAssociations("file-inspector-finder", "media-player", true, win.localStorage);
  }
  installAssistantMediaExtensionHook(win);
  const retryTimer = setTimeout(() => {
    installAssistantMediaExtensionHook(win);
  }, 1200);
  installedEnhancer = true;

  (globalThis as Record<string, unknown>).__paseoFinderMediaPlayer = {
    installed: installedEnhancer,
    status: () => getMediaPlayerRuntimeStatus(),
    selfTest: () => runMediaPlayerWebSelfTest(),
    setPrefs: (next: Partial<MediaPlayerPrefs>) => syncMediaPlayerPrefs(next),
    resetPrefs: () => resetMediaPlayerPrefs(),
    inspect: null as null | ((path: string) => Promise<InspectMediaResponse>),
  };

  return () => {
    clearTimeout(retryTimer);
  };
}
