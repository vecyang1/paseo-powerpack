import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_IMAGE_MAX_SCALE,
  DEFAULT_IMAGE_MIN_SCALE,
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
import {
  DEFAULT_IMAGE_ZOOM_PREFS,
  bindZoomableImageViewport,
  getImageZoomRuntimeStatus,
  installImageZoomEnhancer,
  readImageZoomPrefs,
  resetImageZoomPrefs,
  runImageZoomWebSelfTest,
  syncImageZoomPrefs,
} from "../client/image-zoom-web";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  } as Storage;
}

class FakeDomElement {
  readonly testId: string;
  clientWidth = 640;
  clientHeight = 800;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Set<(ev: any) => void>>();
  capturedPointers = new Set<number>();

  constructor(testId: string) {
    this.testId = testId;
    this.attrs.set("data-testid", testId);
  }

  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  getBoundingClientRect() {
    return {
      left: 100,
      top: 50,
      width: this.clientWidth,
      height: this.clientHeight,
      right: 100 + this.clientWidth,
      bottom: 50 + this.clientHeight,
    };
  }
  addEventListener(type: string, fn: (ev: any) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (ev: any) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: any) {
    ev.target = ev.target ?? this;
    ev.currentTarget = this;
    ev.preventDefault = ev.preventDefault ?? (() => {
      ev.defaultPrevented = true;
    });
    ev.stopPropagation = ev.stopPropagation ?? (() => {});
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) {
      fn(ev);
    }
    return true;
  }
  setPointerCapture(id: number) {
    this.capturedPointers.add(id);
  }
  hasPointerCapture(id: number) {
    return this.capturedPointers.has(id);
  }
  releasePointerCapture(id: number) {
    this.capturedPointers.delete(id);
  }
  focus() {}
  contains(node: unknown) {
    return node === this;
  }
  closest(selector: string) {
    if (selector.includes(this.testId)) return this;
    return null;
  }
}

test("ImageZoom 1: fit scale, min scale unlock, focal-point invariance & pan clamping", () => {
  const nat = { width: 1600, height: 2000 };
  const vp = { width: 640, height: 760 };
  const fit = computeFitScale(nat, vp, 24, false);
  // availW = 592, availH = 712 => min(592/1600=0.37, 712/2000=0.356) = 0.356
  assert.equal(fit, 0.356);

  // Small image never upscales beyond 100% on initial fit
  assert.equal(computeFitScale({ width: 200, height: 150 }, vp, 24, false), 1);

  const minS = resolveEffectiveMinScale(fit, DEFAULT_IMAGE_MIN_SCALE);
  assert.ok(minS < fit, "effective minScale always permits zooming out past fitScale");

  const limits = { minScale: minS, maxScale: DEFAULT_IMAGE_MAX_SCALE };
  const focal = { x: 460, y: 210 };
  const initial = { scale: 1, x: -40, y: 25 };

  const worldXBefore = (focal.x - vp.width / 2 - initial.x) / initial.scale;
  const worldYBefore = (focal.y - vp.height / 2 - initial.y) / initial.scale;

  const zoomedIn = zoomImageAtPoint({
    transform: initial,
    nextScale: 2.5,
    focalPoint: focal,
    naturalSize: nat,
    viewportSize: vp,
    limits,
  });
  assert.equal(zoomedIn.scale, 2.5);
  const worldXAfterIn = (focal.x - vp.width / 2 - zoomedIn.x) / zoomedIn.scale;
  const worldYAfterIn = (focal.y - vp.height / 2 - zoomedIn.y) / zoomedIn.scale;
  assert.ok(Math.hypot(worldXBefore - worldXAfterIn, worldYBefore - worldYAfterIn) < 0.001);

  // Zooming out clamps to bounds and centers when smaller than viewport
  const zoomedOut = zoomImageAtPoint({
    transform: zoomedIn,
    nextScale: 0.2,
    focalPoint: focal,
    naturalSize: nat,
    viewportSize: vp,
    limits,
  });
  assert.equal(zoomedOut.scale, 0.2);
  assert.equal(zoomedOut.x, 0);
  assert.equal(zoomedOut.y, 0);

  const clampedPan = clampImageTransform(
    { scale: 1, x: 99999, y: -99999 },
    nat,
    vp,
    limits,
  );
  assert.equal(clampedPan.x, (1600 - 640) / 2);
  assert.equal(clampedPan.y, -(2000 - 760) / 2);
  assert.equal(isImagePannable(1, nat, vp), true);
  assert.equal(isImagePannable(0.2, nat, vp), false);
});

test("ImageZoom 2: wheel, trackpad pinch, two-finger touch pinch, WebKit gesture & double-click math", () => {
  assert.ok(computeWheelZoomFactor(-15, 0, true) > 1.15);
  assert.ok(computeWheelZoomFactor(15, 0, true) < 0.85);
  assert.equal(computeWheelZoomFactor(0, 0, true), 1);

  // Line mode wheel normalization
  assert.ok(computeWheelZoomFactor(-3, 1, false) > 1.05);

  assert.equal(shouldWheelZoom({ ctrlKey: true, metaKey: false }, "pinch-and-modifier"), true);
  assert.equal(shouldWheelZoom({ ctrlKey: false, metaKey: true }, "pinch-and-modifier"), true);
  assert.equal(shouldWheelZoom({ ctrlKey: false, metaKey: false }, "pinch-and-modifier"), false);
  assert.equal(shouldWheelZoom({ ctrlKey: false, metaKey: false }, "always"), true);

  const pinch = computeTwoFingerPinch(
    { x: 100, y: 200 },
    { x: 200, y: 200 },
    { x: 50, y: 220 },
    { x: 250, y: 220 },
  );
  assert.equal(pinch.scaleRatio, 2);
  assert.deepEqual(pinch.midpoint, { x: 150, y: 220 });
  assert.deepEqual(pinch.panDelta, { x: 0, y: 20 });

  assert.equal(Number(resolveGestureScaleRatio(1, 1.4).toFixed(3)), 1.4);
  assert.equal(resolveGestureScaleRatio(0, 1.4), 1);

  assert.equal(computeDoubleClickTargetScale(0.356, 0.356, 8, "toggle-fit-2x"), 1);
  assert.equal(computeDoubleClickTargetScale(1.5, 0.356, 8, "toggle-fit-2x"), 0.356);
  assert.equal(computeDoubleClickTargetScale(1.5, 0.356, 8, "reset-fit"), 0.356);

  const nextIn = computeSteppedZoom(0.356, "in", 0.356, { minScale: 0.1, maxScale: 8 });
  assert.equal(nextIn, 0.5);
  const nextOut = computeSteppedZoom(0.356, "out", 0.356, { minScale: 0.1, maxScale: 8 });
  assert.equal(nextOut, 0.25);
});

test("ImageZoom 3: preferences persistence, reset & web self-test", () => {
  const storage = createMemoryStorage();
  assert.deepEqual(readImageZoomPrefs(storage), DEFAULT_IMAGE_ZOOM_PREFS);

  syncImageZoomPrefs(
    {
      initialZoomMode: "actual",
      wheelZoomMode: "always",
      doubleClickMode: "reset-fit",
      enhanceHostLightbox: false,
    },
    storage,
  );
  const updated = readImageZoomPrefs(storage);
  assert.equal(updated.initialZoomMode, "actual");
  assert.equal(updated.wheelZoomMode, "always");
  assert.equal(updated.doubleClickMode, "reset-fit");
  assert.equal(updated.enhanceHostLightbox, false);

  resetImageZoomPrefs(storage);
  assert.deepEqual(readImageZoomPrefs(storage), DEFAULT_IMAGE_ZOOM_PREFS);

  const selfTest = runImageZoomWebSelfTest();
  assert.equal(selfTest.ok, true, selfTest.summary);
});

test("ImageZoom 4: bindZoomableImageViewport handles pinch wheel, pan wheel, WebKit gesture, 2-finger touch, drag, dblclick & keyboard", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    Element: g.Element,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  };

  const vpEl = new FakeDomElement("vp-test");
  const stageEl = new FakeDomElement("stage-test");
  const winListeners = new Map<string, Set<(ev: any) => void>>();
  let nextRaf = 1;

  const fakeWin = {
    localStorage: createMemoryStorage(),
    addEventListener(type: string, fn: (ev: any) => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: any) {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    },
    requestAnimationFrame(cb: () => void) {
      cb();
      return nextRaf++;
    },
    cancelAnimationFrame() {},
  };

  g.Element = FakeDomElement;
  g.window = fakeWin;
  g.requestAnimationFrame = fakeWin.requestAnimationFrame;
  g.cancelAnimationFrame = fakeWin.cancelAnimationFrame;
  g.document = {
    activeElement: vpEl,
    querySelector(sel: string) {
      if (sel.includes("vp-test")) return vpEl;
      if (sel.includes("stage-test")) return stageEl;
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  let controller: any = null;
  let lastState: any = null;

  const cleanup = bindZoomableImageViewport({
    viewportTestId: "vp-test",
    stageTestId: "stage-test",
    naturalSize: { width: 1600, height: 2000 },
    initialMode: "fit",
    wheelZoomMode: "pinch-and-modifier",
    doubleClickMode: "toggle-fit-2x",
    onStateChange: (s) => {
      lastState = s;
    },
    onControllerReady: (ctrl) => {
      controller = ctrl;
    },
  });

  try {
    assert.ok(controller);
    const fitScale = lastState.fitScale;
    assert.equal(lastState.isFit, true);
    assert.ok(stageEl.style.transform.includes(`scale(${fitScale})`));

    // 1. Trackpad pinch zoom IN (ctrlKey: true, deltaY < 0)
    vpEl.dispatchEvent({ type: "wheel", ctrlKey: true, deltaY: -40, deltaMode: 0, clientX: 420, clientY: 300 });
    assert.ok(lastState.transform.scale > fitScale * 1.3, "trackpad pinch zoomed in");

    // 2. Trackpad pinch zoom OUT below fit scale (ctrlKey: true, deltaY > 0)
    vpEl.dispatchEvent({ type: "wheel", ctrlKey: true, deltaY: 180, deltaMode: 0, clientX: 420, clientY: 300 });
    assert.ok(lastState.transform.scale < fitScale, "trackpad pinch zoomed out past fit");

    // 3. WebKit gesturechange zoom in
    vpEl.dispatchEvent({ type: "gesturestart", scale: 1, clientX: 420, clientY: 300 });
    vpEl.dispatchEvent({ type: "gesturechange", scale: 3, clientX: 420, clientY: 300 });
    vpEl.dispatchEvent({ type: "gestureend", scale: 3 });
    assert.ok(lastState.transform.scale > 0.6, "WebKit gesturechange zoomed in");

    // 4. Set to 200% and pan via 2-finger trackpad scroll (no ctrlKey)
    controller.setScale(2);
    const beforePanX = lastState.transform.x;
    const beforePanY = lastState.transform.y;
    vpEl.dispatchEvent({ type: "wheel", ctrlKey: false, deltaX: 50, deltaY: 80, deltaMode: 0, clientX: 420, clientY: 300 });
    assert.ok(Math.abs((lastState.transform.x - beforePanX) + 50) < 0.01);
    assert.ok(Math.abs((lastState.transform.y - beforePanY) + 80) < 0.01);

    // 5. Mouse drag pan
    const beforeDragX = lastState.transform.x;
    const beforeDragY = lastState.transform.y;
    vpEl.dispatchEvent({ type: "pointerdown", pointerId: 1, pointerType: "mouse", button: 0, clientX: 200, clientY: 200 });
    vpEl.dispatchEvent({ type: "pointermove", pointerId: 1, pointerType: "mouse", clientX: 240, clientY: 230 });
    vpEl.dispatchEvent({ type: "pointerup", pointerId: 1, pointerType: "mouse", clientX: 240, clientY: 230 });
    assert.ok(Math.abs((lastState.transform.x - beforeDragX) - 40) < 0.01);
    assert.ok(Math.abs((lastState.transform.y - beforeDragY) - 30) < 0.01);

    // 6. Two-finger touch pinch
    const scaleBeforeTouch = lastState.transform.scale;
    vpEl.dispatchEvent({ type: "pointerdown", pointerId: 10, pointerType: "touch", clientX: 200, clientY: 250 });
    vpEl.dispatchEvent({ type: "pointerdown", pointerId: 11, pointerType: "touch", clientX: 300, clientY: 250 });
    vpEl.dispatchEvent({ type: "pointermove", pointerId: 10, pointerType: "touch", clientX: 150, clientY: 250 });
    vpEl.dispatchEvent({ type: "pointermove", pointerId: 11, pointerType: "touch", clientX: 350, clientY: 250 });
    vpEl.dispatchEvent({ type: "pointerup", pointerId: 10, pointerType: "touch", clientX: 150, clientY: 250 });
    vpEl.dispatchEvent({ type: "pointerup", pointerId: 11, pointerType: "touch", clientX: 350, clientY: 250 });
    assert.ok(lastState.transform.scale > scaleBeforeTouch * 1.4, "2-finger pointer pinch scaled up");

    // 7. Double-click resets to Fit, double-click again zooms to 2x/100%
    vpEl.dispatchEvent({ type: "dblclick", clientX: 420, clientY: 300 });
    assert.equal(lastState.isFit, true);
    vpEl.dispatchEvent({ type: "dblclick", clientX: 420, clientY: 300 });
    assert.equal(lastState.transform.scale, 1);

    // 8. Keyboard shortcuts ('0' fits, '+' zooms in, '-' zooms out)
    fakeWin.dispatchEvent({ type: "keydown", key: "0", target: vpEl, preventDefault() {} });
    assert.equal(lastState.isFit, true);
    fakeWin.dispatchEvent({ type: "keydown", key: "+", target: vpEl, preventDefault() {} });
    assert.ok(lastState.transform.scale > fitScale);
    fakeWin.dispatchEvent({ type: "keydown", key: "-", target: vpEl, preventDefault() {} });
    assert.ok(Math.abs(lastState.transform.scale - fitScale) < 0.01);

    const status = getImageZoomRuntimeStatus(fakeWin.localStorage);
    assert.ok(status.pinchZoomCount >= 3);
    assert.ok(status.panDragCount >= 2);
    assert.ok(status.doubleClickZoomCount >= 2);
    assert.ok(status.keyboardZoomCount >= 3);
  } finally {
    cleanup();
    g.window = saved.window;
    g.document = saved.document;
    g.Element = saved.Element;
    g.requestAnimationFrame = saved.requestAnimationFrame;
    g.cancelAnimationFrame = saved.cancelAnimationFrame;
  }
});

test("ImageZoom 5: installImageZoomEnhancer hooks ZoomableImage minScale=0.25 without calling __c and bridges WebKit gestures", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, Element: g.Element };

  const renderedProps: Array<Record<string, unknown>> = [];
  const registry = new Map<number, any>();
  for (let id = 0; id < 60; id++) registry.set(id, { isInitialized: true, publicModule: { exports: {} } });
  const origZoomableImage = (props: Record<string, unknown>) => {
    renderedProps.push(props);
    return { type: "OriginalZoomableImage", props };
  };
  registry.set(12, { isInitialized: true, publicModule: { exports: { ZoomableImage: origZoomableImage } } });

  const canvasEl = new FakeDomElement("attachment-lightbox-canvas");
  const dispatchedWheels: any[] = [];
  canvasEl.addEventListener("wheel", (ev) => dispatchedWheels.push(ev));

  const docListeners = new Map<string, Set<(ev: any) => void>>();
  const fakeDoc = {
    querySelector: () => null,
    addEventListener(type: string, fn: (ev: any) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: any) {
      for (const fn of [...(docListeners.get(ev.type) ?? [])]) fn(ev);
    },
  };

  class FakeWheelEvent {
    type: string;
    ctrlKey: boolean;
    deltaY: number;
    clientX: number;
    clientY: number;
    constructor(type: string, init: Record<string, unknown>) {
      this.type = type;
      this.ctrlKey = Boolean(init.ctrlKey);
      this.deltaY = Number(init.deltaY ?? 0);
      this.clientX = Number(init.clientX ?? 0);
      this.clientY = Number(init.clientY ?? 0);
    }
  }

  const fakeWin = {
    document: fakeDoc,
    localStorage: createMemoryStorage(),
    WheelEvent: FakeWheelEvent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    __c: () => {
      throw new Error("__c must never be called");
    },
    __r: (id: number) => registry.get(id)?.publicModule?.exports ?? {},
  };

  g.Element = FakeDomElement;
  g.window = fakeWin;
  g.document = fakeDoc;

  const cleanup = installImageZoomEnhancer(fakeWin as unknown as Window);
  try {
    const hooked = registry.get(12).publicModule.exports.ZoomableImage;
    const res = hooked({ uri: "file:///tmp/a.png", testID: "attachment-lightbox" });
    assert.equal(res.props.minScale, 0.25, "ZoomableImage minScale unlocked to 0.25");

    const st = getImageZoomRuntimeStatus(fakeWin.localStorage);
    assert.equal(st.lightboxHookInstalled, true);
    assert.equal(st.lightboxHookModuleId, 12);

    fakeDoc.dispatchEvent({ type: "gesturestart", target: canvasEl, scale: 1, clientX: 250, clientY: 250, preventDefault() {} });
    fakeDoc.dispatchEvent({ type: "gesturechange", target: canvasEl, scale: 1.5, clientX: 250, clientY: 250, preventDefault() {} });
    fakeDoc.dispatchEvent({ type: "gestureend", target: canvasEl, scale: 1.5, preventDefault() {} });

    assert.equal(dispatchedWheels.length, 1);
    assert.equal(dispatchedWheels[0].ctrlKey, true);
    assert.ok(dispatchedWheels[0].deltaY < 0, "positive gesture scale bridges to negative ctrl+wheel deltaY");
  } finally {
    cleanup();
    g.window = saved.window;
    g.document = saved.document;
    g.Element = saved.Element;
  }
});
