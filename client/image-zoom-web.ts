/// <reference lib="dom" />
import { createElement, type ComponentType } from "react";
import { Platform } from "react-native";
import {
  DEFAULT_IMAGE_MAX_SCALE,
  DEFAULT_IMAGE_MIN_SCALE,
  type ImageDoubleClickMode,
  type ImagePoint,
  type ImageSize,
  type ImageTransform,
  type ImageZoomInitialMode,
  type ImageZoomLimits,
  type ImageZoomWheelMode,
  clampImageTransform,
  computeDoubleClickTargetScale,
  computeFitScale,
  computeSteppedZoom,
  computeTwoFingerPinch,
  computeWheelZoomFactor,
  isImagePannable,
  panImageTransform,
  resolveEffectiveMinScale,
  resolveGestureScaleRatio,
  shouldWheelZoom,
  zoomImageAtPoint,
} from "../shared/image-zoom-math";
import { type MetroWindow, requireMetroExport } from "./metro-registry";
import { getWebWindow } from "./web";

export const IMAGE_ZOOM_PREFS_STORAGE_KEY = "paseo:finder-plugin:image-zoom-prefs";
export const IMAGE_ZOOM_STATUS_EVENT = "paseo:finder-image-zoom-status";

export interface ImageZoomPrefs {
  initialZoomMode: ImageZoomInitialMode;
  wheelZoomMode: ImageZoomWheelMode;
  doubleClickMode: ImageDoubleClickMode;
  minScale: number;
  maxScale: number;
  enhanceHostLightbox: boolean;
}

export const DEFAULT_IMAGE_ZOOM_PREFS: ImageZoomPrefs = {
  initialZoomMode: "fit",
  wheelZoomMode: "pinch-and-modifier",
  doubleClickMode: "toggle-fit-2x",
  minScale: DEFAULT_IMAGE_MIN_SCALE,
  maxScale: DEFAULT_IMAGE_MAX_SCALE,
  enhanceHostLightbox: true,
};

export interface ImageZoomRuntimeStatus {
  prefs: ImageZoomPrefs;
  activeViewports: number;
  pinchZoomCount: number;
  wheelZoomCount: number;
  panDragCount: number;
  doubleClickZoomCount: number;
  keyboardZoomCount: number;
  lightboxHookInstalled: boolean;
  lightboxHookModuleId: number | null;
}

const runtimeCounters = {
  activeViewports: 0,
  pinchZoomCount: 0,
  wheelZoomCount: 0,
  panDragCount: 0,
  doubleClickZoomCount: 0,
  keyboardZoomCount: 0,
  lightboxHookInstalled: false,
  lightboxHookModuleId: null as number | null,
};

function emitStatusChanged(): void {
  if (Platform.OS !== "web" || typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(IMAGE_ZOOM_STATUS_EVENT));
  } catch {
    // Ignore
  }
}

export function subscribeImageZoomStatus(listener: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") return () => {};
  window.addEventListener(IMAGE_ZOOM_STATUS_EVENT, listener);
  return () => window.removeEventListener(IMAGE_ZOOM_STATUS_EVENT, listener);
}

export function readImageZoomPrefs(storage?: Storage | null): ImageZoomPrefs {
  const targetStorage =
    storage ?? (Platform.OS === "web" && typeof window !== "undefined" ? window.localStorage : null);
  if (!targetStorage) return { ...DEFAULT_IMAGE_ZOOM_PREFS };
  try {
    const raw = targetStorage.getItem(IMAGE_ZOOM_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_IMAGE_ZOOM_PREFS };
    const parsed = JSON.parse(raw) as Partial<ImageZoomPrefs>;
    const minScale =
      typeof parsed.minScale === "number" && Number.isFinite(parsed.minScale)
        ? Math.min(1, Math.max(0.05, parsed.minScale))
        : DEFAULT_IMAGE_ZOOM_PREFS.minScale;
    const maxScale =
      typeof parsed.maxScale === "number" && Number.isFinite(parsed.maxScale)
        ? Math.min(16, Math.max(1.5, parsed.maxScale))
        : DEFAULT_IMAGE_ZOOM_PREFS.maxScale;
    return {
      initialZoomMode: parsed.initialZoomMode === "actual" ? "actual" : "fit",
      wheelZoomMode:
        parsed.wheelZoomMode === "always" ? "always" : "pinch-and-modifier",
      doubleClickMode:
        parsed.doubleClickMode === "reset-fit" ? "reset-fit" : "toggle-fit-2x",
      minScale,
      maxScale: Math.max(minScale + 0.5, maxScale),
      enhanceHostLightbox: parsed.enhanceHostLightbox !== false,
    };
  } catch {
    return { ...DEFAULT_IMAGE_ZOOM_PREFS };
  }
}

export function syncImageZoomPrefs(
  updates: Partial<ImageZoomPrefs>,
  storage?: Storage | null,
): ImageZoomPrefs {
  const targetStorage =
    storage ?? (Platform.OS === "web" && typeof window !== "undefined" ? window.localStorage : null);
  const current = readImageZoomPrefs(targetStorage);
  const next: ImageZoomPrefs = {
    ...current,
    ...updates,
  };
  if (targetStorage) {
    try {
      targetStorage.setItem(IMAGE_ZOOM_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage errors
    }
  }
  emitStatusChanged();
  return next;
}

export function resetImageZoomPrefs(storage?: Storage | null): ImageZoomPrefs {
  return syncImageZoomPrefs({ ...DEFAULT_IMAGE_ZOOM_PREFS }, storage);
}

export function getImageZoomRuntimeStatus(storage?: Storage | null): ImageZoomRuntimeStatus {
  return {
    prefs: readImageZoomPrefs(storage),
    activeViewports: runtimeCounters.activeViewports,
    pinchZoomCount: runtimeCounters.pinchZoomCount,
    wheelZoomCount: runtimeCounters.wheelZoomCount,
    panDragCount: runtimeCounters.panDragCount,
    doubleClickZoomCount: runtimeCounters.doubleClickZoomCount,
    keyboardZoomCount: runtimeCounters.keyboardZoomCount,
    lightboxHookInstalled: runtimeCounters.lightboxHookInstalled,
    lightboxHookModuleId: runtimeCounters.lightboxHookModuleId,
  };
}

export function runImageZoomWebSelfTest(): {
  ok: boolean;
  summary: string;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
} {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const nat: ImageSize = { width: 1600, height: 2000 };
  const vp: ImageSize = { width: 640, height: 760 };
  const fit = computeFitScale(nat, vp, 24, false);
  checks.push({
    name: "fit-scale",
    ok: fit > 0.3 && fit < 0.4,
    detail: `1600x2000 in 640x760 -> fit=${Math.round(fit * 100)}%`,
  });

  const limits: ImageZoomLimits = {
    minScale: resolveEffectiveMinScale(fit, DEFAULT_IMAGE_MIN_SCALE),
    maxScale: DEFAULT_IMAGE_MAX_SCALE,
  };

  // Verify focal point pixel remains anchored when zooming in and out
  const focal: ImagePoint = { x: 480, y: 220 };
  const startTransform: ImageTransform = { scale: 1.0, x: -20, y: 15 };
  const worldBefore = {
    x: (focal.x - vp.width / 2 - startTransform.x) / startTransform.scale,
    y: (focal.y - vp.height / 2 - startTransform.y) / startTransform.scale,
  };
  const zoomedIn = zoomImageAtPoint({
    transform: startTransform,
    nextScale: 2.0,
    focalPoint: focal,
    naturalSize: nat,
    viewportSize: vp,
    limits,
  });
  const worldAfter = {
    x: (focal.x - vp.width / 2 - zoomedIn.x) / zoomedIn.scale,
    y: (focal.y - vp.height / 2 - zoomedIn.y) / zoomedIn.scale,
  };
  const drift = Math.hypot(worldBefore.x - worldAfter.x, worldBefore.y - worldAfter.y);
  checks.push({
    name: "focal-point-zoom-anchor",
    ok: zoomedIn.scale === 2.0 && drift < 0.01,
    detail: `200% focal drift=${drift.toFixed(4)}px`,
  });

  // Verify trackpad pinch wheel zoom-in & zoom-out
  const pinchIn = computeWheelZoomFactor(-12, 0, true);
  const pinchOut = computeWheelZoomFactor(12, 0, true);
  checks.push({
    name: "trackpad-pinch-wheel",
    ok: pinchIn > 1.1 && pinchOut < 0.9,
    detail: `ctrl+wheel -12=${pinchIn.toFixed(3)}x, +12=${pinchOut.toFixed(3)}x`,
  });

  // Verify two-finger touch pinch midpoint & ratio
  const touchPinch = computeTwoFingerPinch(
    { x: 100, y: 200 },
    { x: 200, y: 200 },
    { x: 75, y: 210 },
    { x: 225, y: 210 },
  );
  checks.push({
    name: "two-finger-pinch",
    ok:
      Math.abs(touchPinch.scaleRatio - 1.5) < 0.01 &&
      touchPinch.panDelta.y === 10,
    detail: `ratio=${touchPinch.scaleRatio.toFixed(2)}x, panY=${touchPinch.panDelta.y}`,
  });

  // Verify WebKit gesturechange incremental ratio
  const safariRatio = resolveGestureScaleRatio(1.0, 1.35);
  checks.push({
    name: "webkit-gesture-scale",
    ok: Math.abs(safariRatio - 1.35) < 0.001,
    detail: `gesture scale 1.0->1.35 = ${safariRatio.toFixed(3)}x`,
  });

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    summary: `${checks.filter((c) => c.ok).length}/${checks.length} image zoom & gesture checks passed`,
    checks,
  };
}

export interface ZoomableImageViewportController {
  setScale: (nextScale: number, anchor?: ImagePoint) => void;
  stepZoom: (direction: "in" | "out") => void;
  zoomToFit: () => void;
  getState: () => { transform: ImageTransform; fitScale: number; isFit: boolean };
}

export interface BindZoomableImageViewportOptions {
  viewportTestId: string;
  stageTestId: string;
  naturalSize: ImageSize;
  initialMode?: ImageZoomInitialMode;
  wheelZoomMode?: ImageZoomWheelMode;
  doubleClickMode?: ImageDoubleClickMode;
  minScale?: number;
  maxScale?: number;
  onStateChange?: (state: {
    transform: ImageTransform;
    fitScale: number;
    isFit: boolean;
    pannable: boolean;
  }) => void;
  onControllerReady?: (controller: ZoomableImageViewportController | null) => void;
}

interface GestureLikeEvent extends Event {
  scale?: number;
  clientX?: number;
  clientY?: number;
}

function isEditableFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable='true']")) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function bindZoomableImageViewport(
  options: BindZoomableImageViewportOptions,
): () => void {
  if (Platform.OS !== "web" || typeof document === "undefined") {
    return () => {};
  }

  let disposed = false;
  let attachRaf = 0;
  let notifyRaf = 0;
  let notifyPending = false;
  let cleanupInner: (() => void) | null = null;

  const tryAttach = (attempt = 0) => {
    if (disposed) return;
    const el = document.querySelector(
      `[data-testid="${options.viewportTestId}"]`,
    ) as HTMLElement | null;
    const stage = document.querySelector(
      `[data-testid="${options.stageTestId}"]`,
    ) as HTMLElement | null;
    if (!el || !stage) {
      if (attempt < 20) {
        attachRaf = window.requestAnimationFrame(() => tryAttach(attempt + 1));
      }
      return;
    }

    runtimeCounters.activeViewports += 1;

    el.style.overflow = "hidden";
    el.style.position = "relative";
    el.style.display = "flex";
    el.style.alignItems = "center";
    el.style.justifyContent = "center";
    el.style.userSelect = "none";
    el.style.outline = "none";
    (el.style as unknown as Record<string, string>).touchAction = "none";
    (el.style as unknown as Record<string, string>).overscrollBehavior = "contain";
    if (!el.hasAttribute("tabindex")) {
      el.setAttribute("tabindex", "0");
    }

    stage.style.flexShrink = "0";
    stage.style.transformOrigin = "center center";
    stage.style.willChange = "transform";
    stage.style.userSelect = "none";
    (stage.style as unknown as Record<string, string>).webkitUserDrag = "none";

    const readViewportSize = (): ImageSize => ({
      width: Math.max(64, Math.round(el.clientWidth || 640)),
      height: Math.max(64, Math.round(el.clientHeight || 480)),
    });

    const prefs = readImageZoomPrefs();
    const initialMode = options.initialMode ?? prefs.initialZoomMode;
    const wheelMode = options.wheelZoomMode ?? prefs.wheelZoomMode;
    const dblClickMode = options.doubleClickMode ?? prefs.doubleClickMode;
    const configuredMin = options.minScale ?? prefs.minScale;
    const configuredMax = options.maxScale ?? prefs.maxScale;

    let viewportSize = readViewportSize();
    let fitScale = computeFitScale(options.naturalSize, viewportSize, 24, false);
    let limits: ImageZoomLimits = {
      minScale: resolveEffectiveMinScale(fitScale, configuredMin),
      maxScale: configuredMax,
    };
    let isFit = initialMode === "fit";
    let transform: ImageTransform = clampImageTransform(
      { scale: isFit ? fitScale : 1, x: 0, y: 0 },
      options.naturalSize,
      viewportSize,
      limits,
    );

    const activePointers = new Map<number, ImagePoint>();
    let dragPointerId: number | null = null;
    let dragging = false;
    let dragStartPoint: ImagePoint = { x: 0, y: 0 };
    let dragStartTransform: ImageTransform = transform;
    let prevPinchPair: [ImagePoint, ImagePoint] | null = null;
    let gestureLastScale: number | null = null;
    let hovered = false;

    const applyTransformDom = () => {
      const tx = Number(transform.x.toFixed(2));
      const ty = Number(transform.y.toFixed(2));
      const sc = Number(transform.scale.toFixed(5));
      stage.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${sc})`;
      const pannable = isImagePannable(transform.scale, options.naturalSize, viewportSize);
      el.style.cursor = dragging ? "grabbing" : pannable ? "grab" : "default";
    };

    const scheduleNotify = (immediate = false) => {
      const push = () => {
        notifyRaf = 0;
        notifyPending = false;
        if (disposed) return;
        options.onStateChange?.({
          transform: { ...transform },
          fitScale,
          isFit,
          pannable: isImagePannable(transform.scale, options.naturalSize, viewportSize),
        });
      };
      if (immediate) {
        if (notifyRaf) {
          window.cancelAnimationFrame(notifyRaf);
          notifyRaf = 0;
        }
        notifyPending = false;
        push();
        return;
      }
      if (!notifyPending) {
        notifyPending = true;
        notifyRaf = window.requestAnimationFrame(push);
      }
    };

    const commitTransform = (next: ImageTransform, nextFitFlag: boolean, immediateNotify = false) => {
      transform = clampImageTransform(next, options.naturalSize, viewportSize, limits);
      isFit = nextFitFlag;
      applyTransformDom();
      scheduleNotify(immediateNotify);
    };

    const zoomAt = (nextScale: number, anchor?: ImagePoint, immediateNotify = false) => {
      const vpCenter: ImagePoint = {
        x: viewportSize.width / 2,
        y: viewportSize.height / 2,
      };
      const next = zoomImageAtPoint({
        transform,
        nextScale,
        focalPoint: anchor ?? vpCenter,
        naturalSize: options.naturalSize,
        viewportSize,
        limits,
      });
      commitTransform(next, Math.abs(next.scale - fitScale) < 0.004 && next.x === 0 && next.y === 0, immediateNotify);
    };

    const zoomToFit = (immediateNotify = true) => {
      viewportSize = readViewportSize();
      fitScale = computeFitScale(options.naturalSize, viewportSize, 24, false);
      limits = {
        minScale: resolveEffectiveMinScale(fitScale, configuredMin),
        maxScale: configuredMax,
      };
      commitTransform({ scale: fitScale, x: 0, y: 0 }, true, immediateNotify);
    };

    const stepZoom = (direction: "in" | "out") => {
      const nextScale = computeSteppedZoom(transform.scale, direction, fitScale, limits);
      zoomAt(nextScale, undefined, true);
    };

    applyTransformDom();
    scheduleNotify(true);

    options.onControllerReady?.({
      setScale: (nextScale, anchor) => zoomAt(nextScale, anchor, true),
      stepZoom,
      zoomToFit: () => zoomToFit(true),
      getState: () => ({ transform: { ...transform }, fitScale, isFit }),
    });

    let resizeObs: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObs = new ResizeObserver(() => {
        if (disposed) return;
        viewportSize = readViewportSize();
        fitScale = computeFitScale(options.naturalSize, viewportSize, 24, false);
        limits = {
          minScale: resolveEffectiveMinScale(fitScale, configuredMin),
          maxScale: configuredMax,
        };
        if (isFit) {
          commitTransform({ scale: fitScale, x: 0, y: 0 }, true);
        } else {
          commitTransform(transform, false);
        }
      });
      resizeObs.observe(el);
    }

    const getFocalPoint = (clientX: number, clientY: number): ImagePoint => {
      const rect = el.getBoundingClientRect();
      return {
        x: clientX - rect.left,
        y: clientY - rect.top,
      };
    };

    const onWheel = (ev: WheelEvent) => {
      const isPinch = Boolean(ev.ctrlKey);
      if (shouldWheelZoom(ev, wheelMode)) {
        ev.preventDefault();
        ev.stopPropagation();
        const factor = computeWheelZoomFactor(ev.deltaY, ev.deltaMode, isPinch);
        if (factor === 1) return;
        if (isPinch) {
          runtimeCounters.pinchZoomCount += 1;
        } else {
          runtimeCounters.wheelZoomCount += 1;
        }
        zoomAt(transform.scale * factor, getFocalPoint(ev.clientX, ev.clientY));
        emitStatusChanged();
        return;
      }

      // Regular 2-finger trackpad scroll pans the image when zoomed past viewport
      if (isImagePannable(transform.scale, options.naturalSize, viewportSize)) {
        ev.preventDefault();
        ev.stopPropagation();
        const next = panImageTransform({
          transform,
          deltaX: -ev.deltaX,
          deltaY: -ev.deltaY,
          naturalSize: options.naturalSize,
          viewportSize,
          limits,
        });
        if (next.x !== transform.x || next.y !== transform.y) {
          runtimeCounters.panDragCount += 1;
          commitTransform(next, false);
        }
      }
    };

    const onGestureStart = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
      const g = ev as GestureLikeEvent;
      gestureLastScale = typeof g.scale === "number" && g.scale > 0 ? g.scale : 1;
    };

    const onGestureChange = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
      const g = ev as GestureLikeEvent;
      const rawScale = typeof g.scale === "number" && g.scale > 0 ? g.scale : 1;
      const ratio = resolveGestureScaleRatio(gestureLastScale ?? 1, rawScale);
      gestureLastScale = rawScale;
      if (Math.abs(ratio - 1) < 0.0005) return;
      runtimeCounters.pinchZoomCount += 1;
      const anchor =
        typeof g.clientX === "number" && typeof g.clientY === "number"
          ? getFocalPoint(g.clientX, g.clientY)
          : undefined;
      zoomAt(transform.scale * ratio, anchor);
      emitStatusChanged();
    };

    const onGestureEnd = (ev: Event) => {
      ev.preventDefault();
      gestureLastScale = null;
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType === "mouse" && ev.button !== 0 && ev.button !== 1) return;
      if (ev.target instanceof Element && ev.target.closest("button, input, select, textarea")) {
        return;
      }
      hovered = true;
      activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      try {
        el.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore synthetic pointer capture error
      }

      if (activePointers.size >= 2) {
        const pts = [...activePointers.values()];
        prevPinchPair = [pts[0], pts[1]];
        dragPointerId = null;
        dragging = false;
        return;
      }

      dragPointerId = ev.pointerId;
      dragging = false;
      dragStartPoint = { x: ev.clientX, y: ev.clientY };
      dragStartTransform = { ...transform };
      if (ev.button === 0 && typeof el.focus === "function") {
        try {
          el.focus({ preventScroll: true });
        } catch {
          el.focus();
        }
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!activePointers.has(ev.pointerId)) return;
      activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

      if (activePointers.size >= 2) {
        const pts = [...activePointers.values()];
        const nextPair: [ImagePoint, ImagePoint] = [pts[0], pts[1]];
        if (prevPinchPair) {
          const pinch = computeTwoFingerPinch(
            prevPinchPair[0],
            prevPinchPair[1],
            nextPair[0],
            nextPair[1],
          );
          const rect = el.getBoundingClientRect();
          const anchor = {
            x: pinch.midpoint.x - rect.left,
            y: pinch.midpoint.y - rect.top,
          };
          const panned = panImageTransform({
            transform,
            deltaX: pinch.panDelta.x,
            deltaY: pinch.panDelta.y,
            naturalSize: options.naturalSize,
            viewportSize,
            limits,
          });
          const zoomed = zoomImageAtPoint({
            transform: panned,
            nextScale: panned.scale * pinch.scaleRatio,
            focalPoint: anchor,
            naturalSize: options.naturalSize,
            viewportSize,
            limits,
          });
          runtimeCounters.pinchZoomCount += 1;
          commitTransform(zoomed, false);
        }
        prevPinchPair = nextPair;
        return;
      }

      if (dragPointerId === ev.pointerId) {
        const dx = ev.clientX - dragStartPoint.x;
        const dy = ev.clientY - dragStartPoint.y;
        if (!dragging) {
          if (Math.hypot(dx, dy) < 3) return;
          dragging = true;
          if (isImagePannable(transform.scale, options.naturalSize, viewportSize)) {
            runtimeCounters.panDragCount += 1;
          }
        }
        ev.preventDefault();
        const panned = panImageTransform({
          transform: dragStartTransform,
          deltaX: dx,
          deltaY: dy,
          naturalSize: options.naturalSize,
          viewportSize,
          limits,
        });
        commitTransform(panned, false);
      }
    };

    const onPointerUpOrCancel = (ev: PointerEvent) => {
      activePointers.delete(ev.pointerId);
      try {
        if (el.hasPointerCapture(ev.pointerId)) {
          el.releasePointerCapture(ev.pointerId);
        }
      } catch {
        // Ignore
      }
      if (activePointers.size < 2) {
        prevPinchPair = null;
      }
      if (activePointers.size === 1) {
        const [remainingId, remainingPt] = [...activePointers.entries()][0];
        dragPointerId = remainingId;
        dragStartPoint = remainingPt;
        dragStartTransform = { ...transform };
        dragging = false;
        applyTransformDom();
        return;
      }
      if (dragging) {
        emitStatusChanged();
      }
      dragPointerId = null;
      dragging = false;
      applyTransformDom();
    };

    const onDoubleClick = (ev: MouseEvent) => {
      if (ev.target instanceof Element && ev.target.closest("button, input, select, textarea")) {
        return;
      }
      ev.preventDefault();
      runtimeCounters.doubleClickZoomCount += 1;
      const targetScale = computeDoubleClickTargetScale(
        transform.scale,
        fitScale,
        limits.maxScale,
        dblClickMode,
      );
      if (Math.abs(targetScale - fitScale) < 0.004) {
        zoomToFit(true);
      } else {
        zoomAt(targetScale, getFocalPoint(ev.clientX, ev.clientY), true);
      }
      emitStatusChanged();
    };

    const onDragStart = (ev: DragEvent) => {
      ev.preventDefault();
    };

    const onMouseEnter = () => {
      hovered = true;
    };

    const onMouseLeave = () => {
      hovered = false;
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (isEditableFocusTarget(ev.target) || isEditableFocusTarget(document.activeElement)) {
        return;
      }
      const isViewportActive = hovered || document.activeElement === el || el.contains(document.activeElement);
      if (!isViewportActive) return;

      if (ev.key === "=" || ev.key === "+") {
        ev.preventDefault();
        runtimeCounters.keyboardZoomCount += 1;
        stepZoom("in");
        emitStatusChanged();
      } else if (ev.key === "-" || ev.key === "_") {
        ev.preventDefault();
        runtimeCounters.keyboardZoomCount += 1;
        stepZoom("out");
        emitStatusChanged();
      } else if (ev.key === "0") {
        ev.preventDefault();
        runtimeCounters.keyboardZoomCount += 1;
        zoomToFit(true);
        emitStatusChanged();
      } else if (ev.key === "1") {
        ev.preventDefault();
        runtimeCounters.keyboardZoomCount += 1;
        zoomAt(1, undefined, true);
        emitStatusChanged();
      } else if (
        (ev.key === "ArrowLeft" ||
          ev.key === "ArrowRight" ||
          ev.key === "ArrowUp" ||
          ev.key === "ArrowDown") &&
        isImagePannable(transform.scale, options.naturalSize, viewportSize)
      ) {
        ev.preventDefault();
        const step = 64;
        const dx = ev.key === "ArrowLeft" ? step : ev.key === "ArrowRight" ? -step : 0;
        const dy = ev.key === "ArrowUp" ? step : ev.key === "ArrowDown" ? -step : 0;
        const panned = panImageTransform({
          transform,
          deltaX: dx,
          deltaY: dy,
          naturalSize: options.naturalSize,
          viewportSize,
          limits,
        });
        commitTransform(panned, false, true);
      }
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart, { passive: false } as AddEventListenerOptions);
    el.addEventListener("gesturechange", onGestureChange, { passive: false } as AddEventListenerOptions);
    el.addEventListener("gestureend", onGestureEnd, { passive: false } as AddEventListenerOptions);
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUpOrCancel);
    el.addEventListener("pointercancel", onPointerUpOrCancel);
    el.addEventListener("dblclick", onDoubleClick);
    el.addEventListener("dragstart", onDragStart);
    el.addEventListener("mouseenter", onMouseEnter);
    el.addEventListener("mouseleave", onMouseLeave);
    window.addEventListener("keydown", onKeyDown);

    cleanupInner = () => {
      runtimeCounters.activeViewports = Math.max(0, runtimeCounters.activeViewports - 1);
      if (notifyRaf) {
        window.cancelAnimationFrame(notifyRaf);
        notifyRaf = 0;
      }
      resizeObs?.disconnect();
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
      el.removeEventListener("gestureend", onGestureEnd);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUpOrCancel);
      el.removeEventListener("pointercancel", onPointerUpOrCancel);
      el.removeEventListener("dblclick", onDoubleClick);
      el.removeEventListener("dragstart", onDragStart);
      el.removeEventListener("mouseenter", onMouseEnter);
      el.removeEventListener("mouseleave", onMouseLeave);
      window.removeEventListener("keydown", onKeyDown);
      options.onControllerReady?.(null);
      emitStatusChanged();
    };
  };

  tryAttach();

  return () => {
    disposed = true;
    if (attachRaf && typeof window !== "undefined") {
      window.cancelAnimationFrame(attachRaf);
    }
    cleanupInner?.();
  };
}

const HOOKED_MARKER = Symbol.for("paseo.finder.zoomableImageHooked");

function hookHostZoomableImage(win: MetroWindow | null | undefined): void {
  if (!win) return;
  const hit = requireMetroExport("ZoomableImage", win);
  if (!hit) return;
  const original = hit.exports.ZoomableImage as
    | (ComponentType<Record<string, unknown>> & { [HOOKED_MARKER]?: boolean })
    | undefined;
  if (typeof original !== "function") return;
  if (original[HOOKED_MARKER]) {
    runtimeCounters.lightboxHookInstalled = true;
    runtimeCounters.lightboxHookModuleId = hit.id;
    return;
  }

  const wrapped = function FinderZoomableImage(props: Record<string, unknown>) {
    const prefs = readImageZoomPrefs();
    if (!prefs.enhanceHostLightbox) {
      return createElement(original, props);
    }
    const nextMin =
      typeof props.minScale === "number"
        ? Math.min(props.minScale, 0.25)
        : 0.25;
    const nextMax =
      typeof props.maxScale === "number"
        ? Math.max(props.maxScale, prefs.maxScale)
        : prefs.maxScale;
    const nextWheel =
      props.wheelActivation ??
      (prefs.wheelZoomMode === "always" ? "always" : "always");
    return createElement(original, {
      ...props,
      minScale: nextMin,
      maxScale: nextMax,
      wheelActivation: nextWheel,
    });
  } as ComponentType<Record<string, unknown>> & { [HOOKED_MARKER]?: boolean };

  wrapped[HOOKED_MARKER] = true;
  Object.defineProperty(hit.exports, "ZoomableImage", {
    value: wrapped,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  runtimeCounters.lightboxHookInstalled = true;
  runtimeCounters.lightboxHookModuleId = hit.id;
}

/**
 * Installs global WebKit `gesture*` -> synthetic pinch `wheel` bridging for Paseo's built-in
 * `attachment-lightbox` / `image-file-preview` canvases, unlocks zoom-out (`minScale: 0.25`) on
 * `ZoomableImage`, and exposes `window.__paseoFinderImageZoom` for E2E & agent inspection.
 */
export function installImageZoomEnhancer(explicitWin?: Window | null): () => void {
  if (Platform.OS !== "web") return () => {};
  const win = (explicitWin ?? getWebWindow()) as (Window & MetroWindow) | null;
  if (!win || !win.document) return () => {};

  const doc = win.document;
  hookHostZoomableImage(win);

  const retryTimer = win.setTimeout(() => {
    if (!runtimeCounters.lightboxHookInstalled) {
      hookHostZoomableImage(win);
      emitStatusChanged();
    }
  }, 1500);

  let lastLightboxGestureScale: number | null = null;
  const findLightboxCanvas = (target: EventTarget | null): HTMLElement | null => {
    if (!(target instanceof Element)) return null;
    return target.closest(
      '[data-testid="attachment-lightbox-canvas"], [data-testid="image-file-preview-canvas"]',
    ) as HTMLElement | null;
  };

  const onDocGestureStart = (ev: Event) => {
    const canvas = findLightboxCanvas(ev.target);
    if (!canvas) return;
    ev.preventDefault();
    const g = ev as GestureLikeEvent;
    lastLightboxGestureScale = typeof g.scale === "number" && g.scale > 0 ? g.scale : 1;
  };

  const onDocGestureChange = (ev: Event) => {
    const canvas = findLightboxCanvas(ev.target);
    if (!canvas) return;
    ev.preventDefault();
    const g = ev as GestureLikeEvent;
    const rawScale = typeof g.scale === "number" && g.scale > 0 ? g.scale : 1;
    const ratio = resolveGestureScaleRatio(lastLightboxGestureScale ?? 1, rawScale);
    lastLightboxGestureScale = rawScale;
    if (Math.abs(ratio - 1) < 0.001) return;
    runtimeCounters.pinchZoomCount += 1;
    const synthDeltaY = -Math.log(ratio) / 0.01;
    const WheelCtor =
      (win as unknown as { WheelEvent?: typeof WheelEvent }).WheelEvent ??
      (typeof WheelEvent !== "undefined" ? WheelEvent : null);
    if (!WheelCtor) return;
    try {
      canvas.dispatchEvent(
        new WheelCtor("wheel", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          deltaY: synthDeltaY,
          deltaMode: 0,
          clientX: typeof g.clientX === "number" ? g.clientX : 0,
          clientY: typeof g.clientY === "number" ? g.clientY : 0,
        }),
      );
    } catch {
      // Ignore synthetic WheelEvent failure in restricted contexts
    }
  };

  const onDocGestureEnd = (ev: Event) => {
    if (!findLightboxCanvas(ev.target)) return;
    ev.preventDefault();
    lastLightboxGestureScale = null;
  };

  doc.addEventListener("gesturestart", onDocGestureStart, { capture: true, passive: false } as AddEventListenerOptions);
  doc.addEventListener("gesturechange", onDocGestureChange, { capture: true, passive: false } as AddEventListenerOptions);
  doc.addEventListener("gestureend", onDocGestureEnd, { capture: true, passive: false } as AddEventListenerOptions);

  (globalThis as Record<string, unknown>).__paseoFinderImageZoom = {
    status: () => getImageZoomRuntimeStatus(),
    selfTest: () => runImageZoomWebSelfTest(),
    setPrefs: (updates: Partial<ImageZoomPrefs>) => syncImageZoomPrefs(updates),
    resetPrefs: () => resetImageZoomPrefs(),
  };

  return () => {
    win.clearTimeout(retryTimer);
    doc.removeEventListener("gesturestart", onDocGestureStart, { capture: true });
    doc.removeEventListener("gesturechange", onDocGestureChange, { capture: true });
    doc.removeEventListener("gestureend", onDocGestureEnd, { capture: true });
  };
}
