export type ImageZoomWheelMode = "pinch-and-modifier" | "always";
export type ImageZoomInitialMode = "fit" | "actual";
export type ImageDoubleClickMode = "toggle-fit-2x" | "reset-fit";

export interface ImageSize {
  width: number;
  height: number;
}

export interface ImagePoint {
  x: number;
  y: number;
}

export interface ImageTransform {
  scale: number;
  x: number;
  y: number;
}

export interface ImageZoomLimits {
  minScale: number;
  maxScale: number;
}

export const DEFAULT_IMAGE_MIN_SCALE = 0.1;
export const DEFAULT_IMAGE_MAX_SCALE = 8;
export const IMAGE_ZOOM_PRESETS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
export const IMAGE_TOOLBAR_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

export const IDENTITY_IMAGE_TRANSFORM: ImageTransform = {
  scale: 1,
  x: 0,
  y: 0,
};

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function computeFitScale(
  naturalSize: ImageSize,
  viewportSize: ImageSize,
  padding = 24,
  allowUpscale = false,
): number {
  if (
    !Number.isFinite(naturalSize.width) ||
    !Number.isFinite(naturalSize.height) ||
    naturalSize.width <= 0 ||
    naturalSize.height <= 0 ||
    !Number.isFinite(viewportSize.width) ||
    !Number.isFinite(viewportSize.height) ||
    viewportSize.width <= 0 ||
    viewportSize.height <= 0
  ) {
    return 1;
  }
  const availW = Math.max(32, viewportSize.width - padding * 2);
  const availH = Math.max(32, viewportSize.height - padding * 2);
  const raw = Math.min(availW / naturalSize.width, availH / naturalSize.height);
  const capped = allowUpscale ? raw : Math.min(1, raw);
  return Math.max(0.05, Number(capped.toFixed(4)));
}

export function resolveEffectiveMinScale(
  fitScale: number,
  configuredMinScale = DEFAULT_IMAGE_MIN_SCALE,
): number {
  const safeConfigured = clampNumber(configuredMinScale, 0.05, 1);
  const safeFit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  return Math.min(safeConfigured, Math.max(0.05, Number((safeFit * 0.25).toFixed(4))));
}

export function clampImageTransform(
  transform: ImageTransform,
  naturalSize: ImageSize,
  viewportSize: ImageSize,
  limits: ImageZoomLimits,
): ImageTransform {
  const minS = Math.max(0.02, limits.minScale);
  const maxS = Math.max(minS, limits.maxScale);
  const scale = clampNumber(transform.scale, minS, maxS);

  const natW = Math.max(1, naturalSize.width);
  const natH = Math.max(1, naturalSize.height);
  const vpW = Math.max(1, viewportSize.width);
  const vpH = Math.max(1, viewportSize.height);

  const maxOffsetX = Math.max(0, (natW * scale - vpW) / 2);
  const maxOffsetY = Math.max(0, (natH * scale - vpH) / 2);

  const x = maxOffsetX <= 0.5 ? 0 : clampNumber(transform.x, -maxOffsetX, maxOffsetX);
  const y = maxOffsetY <= 0.5 ? 0 : clampNumber(transform.y, -maxOffsetY, maxOffsetY);

  return { scale, x, y };
}

export function zoomImageAtPoint(input: {
  transform: ImageTransform;
  nextScale: number;
  focalPoint: ImagePoint;
  naturalSize: ImageSize;
  viewportSize: ImageSize;
  limits: ImageZoomLimits;
}): ImageTransform {
  const minS = Math.max(0.02, input.limits.minScale);
  const maxS = Math.max(minS, input.limits.maxScale);
  const nextScale = clampNumber(input.nextScale, minS, maxS);
  const currentScale =
    Number.isFinite(input.transform.scale) && input.transform.scale > 0
      ? input.transform.scale
      : 1;

  const centerX = input.viewportSize.width / 2;
  const centerY = input.viewportSize.height / 2;

  const imgRelX = (input.focalPoint.x - centerX - input.transform.x) / currentScale;
  const imgRelY = (input.focalPoint.y - centerY - input.transform.y) / currentScale;

  const nextX = input.focalPoint.x - centerX - imgRelX * nextScale;
  const nextY = input.focalPoint.y - centerY - imgRelY * nextScale;

  return clampImageTransform(
    { scale: nextScale, x: nextX, y: nextY },
    input.naturalSize,
    input.viewportSize,
    input.limits,
  );
}

export function panImageTransform(input: {
  transform: ImageTransform;
  deltaX: number;
  deltaY: number;
  naturalSize: ImageSize;
  viewportSize: ImageSize;
  limits: ImageZoomLimits;
}): ImageTransform {
  return clampImageTransform(
    {
      scale: input.transform.scale,
      x: input.transform.x + input.deltaX,
      y: input.transform.y + input.deltaY,
    },
    input.naturalSize,
    input.viewportSize,
    input.limits,
  );
}

export function isImagePannable(
  scale: number,
  naturalSize: ImageSize,
  viewportSize: ImageSize,
): boolean {
  return (
    naturalSize.width * scale > viewportSize.width + 1 ||
    naturalSize.height * scale > viewportSize.height + 1
  );
}

export function normalizeWheelDeltaY(deltaY: number, deltaMode = 0): number {
  if (!Number.isFinite(deltaY)) return 0;
  if (deltaMode === 1) return deltaY * 16;
  if (deltaMode === 2) return deltaY * 120;
  return deltaY;
}

export function computeWheelZoomFactor(
  deltaY: number,
  deltaMode = 0,
  isPinchCtrl = false,
): number {
  const normalized = normalizeWheelDeltaY(deltaY, deltaMode);
  if (normalized === 0) return 1;
  const sensitivity = isPinchCtrl ? 0.012 : 0.0038;
  const factor = Math.exp(-normalized * sensitivity);
  return clampNumber(factor, 0.68, 1.45);
}

export function shouldWheelZoom(
  ev: { ctrlKey?: boolean; metaKey?: boolean },
  mode: ImageZoomWheelMode,
): boolean {
  if (mode === "always") return true;
  return Boolean(ev.ctrlKey || ev.metaKey);
}

export function computeTwoFingerPinch(
  prevA: ImagePoint,
  prevB: ImagePoint,
  nextA: ImagePoint,
  nextB: ImagePoint,
): {
  midpoint: ImagePoint;
  panDelta: ImagePoint;
  scaleRatio: number;
} {
  const prevMid = { x: (prevA.x + prevB.x) / 2, y: (prevA.y + prevB.y) / 2 };
  const nextMid = { x: (nextA.x + nextB.x) / 2, y: (nextA.y + nextB.y) / 2 };
  const prevDist = Math.hypot(prevA.x - prevB.x, prevA.y - prevB.y);
  const nextDist = Math.hypot(nextA.x - nextB.x, nextA.y - nextB.y);
  const scaleRatio =
    prevDist > 1 && nextDist > 1 ? clampNumber(nextDist / prevDist, 0.5, 2) : 1;

  return {
    midpoint: nextMid,
    panDelta: {
      x: nextMid.x - prevMid.x,
      y: nextMid.y - prevMid.y,
    },
    scaleRatio,
  };
}

export function resolveGestureScaleRatio(
  prevGestureScale: number,
  nextGestureScale: number,
): number {
  if (
    !Number.isFinite(prevGestureScale) ||
    !Number.isFinite(nextGestureScale) ||
    prevGestureScale <= 0 ||
    nextGestureScale <= 0
  ) {
    return 1;
  }
  return clampNumber(nextGestureScale / prevGestureScale, 0.5, 2);
}

export function computeDoubleClickTargetScale(
  currentScale: number,
  fitScale: number,
  maxScale: number,
  mode: ImageDoubleClickMode,
): number {
  if (mode === "reset-fit") return fitScale;
  const tolerance = Math.max(0.03, fitScale * 0.08);
  if (currentScale <= fitScale + tolerance) {
    const target = Math.max(fitScale * 2, fitScale < 0.5 ? 1 : fitScale * 2);
    return Math.min(maxScale, target);
  }
  return fitScale;
}

export function computeSteppedZoom(
  currentScale: number,
  direction: "in" | "out",
  fitScale: number,
  limits: ImageZoomLimits,
): number {
  const candidates = new Set<number>([
    ...IMAGE_ZOOM_PRESETS,
    Number(fitScale.toFixed(4)),
    limits.minScale,
    limits.maxScale,
  ]);
  const sorted = [...candidates]
    .filter((v) => v >= limits.minScale - 0.001 && v <= limits.maxScale + 0.001)
    .sort((a, b) => a - b);

  const eps = Math.max(0.015, currentScale * 0.03);
  if (direction === "in") {
    for (const step of sorted) {
      if (step > currentScale + eps) return step;
    }
    return clampNumber(currentScale * 1.25, limits.minScale, limits.maxScale);
  }
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i] < currentScale - eps) return sorted[i];
  }
  return clampNumber(currentScale * 0.8, limits.minScale, limits.maxScale);
}
