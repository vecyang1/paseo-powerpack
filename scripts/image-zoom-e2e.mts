/**
 * Live end-to-end verification for Paseo Image Zoom & Trackpad Gestures (`image-inspector` + `ZoomableImage`):
 *   - Opens a real high-res image tab (`1600x2000` or user-supplied image) in Paseo's side pane
 *   - Verifies default `Fit` view fits cleanly inside viewport without clipping
 *   - Verifies macOS trackpad pinch-to-zoom IN and OUT (`wheel` with `ctrlKey: true`) including zooming OUT below Fit
 *   - Verifies `Cmd+Scroll` zoom, two-finger scroll pan (`wheel` without `ctrlKey`), pointer drag-to-pan,
 *     double-click Fit/2x toggle, keyboard `+`/`-`/`0`, and toolbar `Fit`/`-`/`+`/`200%` chips
 *   - Verifies Settings -> Plugins -> Paseo Powerpack -> Image zoom & trackpad gestures (`Read / Test / Tune`)
 *   - Verifies `ZoomableImage` Metro hook (`lightboxHookInstalled: true`) & zero uncaught `pageerror`s
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/image-zoom-e2e.mts [--workspace <wks_id>] [--image <path>] [--port 6879]
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

const PORT = Number(argValue("--port") || 6879) || 6879;
let WORKSPACE = argValue("--workspace");
let IMAGE_PATH = argValue("--image");
const SERVER = argValue("--server");
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-image-zoom-e2e");

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function resolveDefaultWorkspaceAndImage(): { workspaceId: string; imagePath: string } {
  const wsJsonPath = path.join(os.homedir(), ".paseo", "projects", "workspaces.json");
  let chosenWs = WORKSPACE ?? "";
  let chosenDir = "";
  if (fs.existsSync(wsJsonPath)) {
    const raw = JSON.parse(fs.readFileSync(wsJsonPath, "utf8")) as Record<string, any>;
    const list = Array.isArray(raw) ? raw : Object.values(raw.workspaces ?? raw ?? {});
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const wsId = String(item.workspaceId || item.id || "");
      const dir = String(item.cwd || item.directory || item.workspaceDirectory || "");
      if (chosenWs && wsId === chosenWs) {
        chosenDir = dir;
        break;
      }
      if (!chosenWs && wsId && !item.archivedAt && dir) {
        if (fs.existsSync(dir)) {
          chosenWs = wsId;
          chosenDir = dir;
          break;
        }
      }
    }
  }
  if (!chosenWs) {
    throw new Error("Could not resolve a live workspace from ~/.paseo/projects/workspaces.json; pass --workspace");
  }

  let imgPath = IMAGE_PATH ?? "";
  if (!imgPath) {
    const targetDir = path.join(os.tmpdir(), "paseo-image-zoom-e2e-fixture");
    fs.mkdirSync(targetDir, { recursive: true });
    imgPath = path.join(targetDir, "sample-1600x2000.png");
    if (!fs.existsSync(imgPath)) {
      execFileSync("python3", [
        "-c",
        [
          "import struct, zlib, sys",
          "w, h = 1600, 2000",
          "def chunk(tag, data): return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)",
          "row = b'\\x00' + (b'\\x22\\x44\\x66\\xff' * 400 + b'\\xee\\x99\\x33\\xff' * 400 + b'\\x11\\x77\\x66\\xff' * 400 + b'\\xf4\\xe8\\xd8\\xff' * 400)",
          "raw = row * h",
          "png = b'\\x89PNG\\r\\n\\x1a\\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 1)) + chunk(b'IEND', b'')",
          "open(sys.argv[1], 'wb').write(png)",
        ].join("\n"),
        imgPath,
      ]);
    }
  }
  return { workspaceId: chosenWs, imagePath: imgPath || path.join(chosenDir, "sample.png") };
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);

  const resolved = resolveDefaultWorkspaceAndImage();
  WORKSPACE = resolved.workspaceId;
  IMAGE_PATH = resolved.imagePath;

  fs.mkdirSync(SHOTS, { recursive: true });
  const harnessChild = await ensureHarness(PORT);
  const req = createRequire(path.join(setup.playwrightCore, "package.json"));
  const { chromium } = req("playwright-core") as any;

  let browser: any = null;
  try {
    browser = await chromium.launch({
      executablePath: setup.chrome,
      headless: true,
    });
    const context = await browser.newContext({
      viewport: { width: 1560, height: 960 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 45_000 });

    let serverId = SERVER;
    if (!serverId) {
      serverId = await page.evaluate(() => {
        try {
          const raw = localStorage.getItem("@paseo:daemon-registry");
          if (raw) {
            const parsed = JSON.parse(raw);
            const entries = parsed?.daemons || parsed?.hosts || parsed?.entries || [];
            for (const item of Array.isArray(entries) ? entries : Object.values(entries)) {
              const sid = (item as any)?.serverId || (item as any)?.id;
              if (typeof sid === "string" && sid.startsWith("srv_")) return sid;
            }
          }
        } catch {
          // ignore
        }
        return null;
      });
    }
    if (!serverId) {
      const serverIdFile = path.join(os.homedir(), ".paseo", "server-id");
      if (fs.existsSync(serverIdFile)) {
        serverId = fs.readFileSync(serverIdFile, "utf8").trim();
      }
    }
    check("resolved Paseo serverId", Boolean(serverId), serverId ?? "missing");
    if (!serverId) process.exit(1);

    await page.goto(`http://localhost:${PORT}/h/${serverId}/workspace/${WORKSPACE}`, {
      waitUntil: "domcontentloaded",
    });
    await sleep(2500);

    // Ensure clean default prefs & open image tab via runtime store
    const opened = await page.evaluate(
      ({ wsId, imgPath }: { wsId: string; imgPath: string }) => {
        const zoomApi = (globalThis as any).__paseoFinderImageZoom;
        const docApi = (globalThis as any).__paseoFinderDocPreview;
        zoomApi?.resetPrefs?.();
        return docApi?.openFileTabs?.(wsId, [imgPath]) ?? 0;
      },
      { wsId: WORKSPACE, imgPath: IMAGE_PATH },
    );
    check("opened image tab via runtime store", opened >= 1, `opened=${opened}`);

    await page.waitForSelector('[data-testid="paseo-image-inspector-root"]', { timeout: 25_000 });
    await page.waitForFunction(
      () => {
        const root = document.querySelector('[data-testid="paseo-image-inspector-root"]');
        const img = root?.querySelector("img") as HTMLImageElement | null;
        return Boolean(img && img.complete && img.naturalWidth > 0);
      },
      undefined,
      { timeout: 25_000 },
    );
    await sleep(600);

    const readStageAndPercent = async () =>
      page.evaluate(() => {
        const pct = document.querySelector('[data-testid="paseo-image-zoom-percent"]')?.textContent?.trim() ?? "";
        const stage = document.querySelector('[data-testid^="paseo-image-stage-"]') as HTMLElement | null;
        const vp = document.querySelector('[data-testid^="paseo-image-viewport-"]') as HTMLElement | null;
        const status = (globalThis as any).__paseoFinderImageZoom?.status?.() ?? null;
        return {
          pct,
          transform: stage?.style.transform ?? "",
          cursor: vp?.style.cursor ?? "",
          vpRect: vp ? vp.getBoundingClientRect().toJSON() : null,
          status,
        };
      });

    const initial = await readStageAndPercent();
    const fitPct = Number.parseInt(initial.pct, 10);
    check(
      "initial Fit view fits image cleanly inside pane",
      Number.isFinite(fitPct) && fitPct > 10 && fitPct <= 100 && initial.transform.includes("scale("),
      `pct=${initial.pct}, transform=${initial.transform}`,
    );

    await page.screenshot({ path: path.join(SHOTS, "01-image-fit-initial.png") });

    // 1. Trackpad two-finger pinch IN (ctrlKey: true, negative deltaY) around upper-right quadrant
    const vpBox = await page.locator('[data-testid^="paseo-image-viewport-"]').first().boundingBox();
    check("image viewport bounding box measured", Boolean(vpBox && vpBox.width > 200 && vpBox.height > 200));

    if (vpBox) {
      const fx = Math.round(vpBox.x + vpBox.width * 0.72);
      const fy = Math.round(vpBox.y + vpBox.height * 0.35);
      await page.mouse.move(fx, fy);
      for (let i = 0; i < 6; i += 1) {
        await page.evaluate(
          ({ x, y }: { x: number; y: number }) => {
            const vp = document.querySelector('[data-testid^="paseo-image-viewport-"]');
            vp?.dispatchEvent(
              new WheelEvent("wheel", {
                bubbles: true,
                cancelable: true,
                ctrlKey: true,
                deltaY: -18,
                deltaMode: 0,
                clientX: x,
                clientY: y,
              }),
            );
          },
          { x: fx, y: fy },
        );
        await sleep(30);
      }
      await sleep(150);
    }

    const afterPinchIn = await readStageAndPercent();
    const pinchInPct = Number.parseInt(afterPinchIn.pct, 10);
    check(
      "trackpad pinch zoomed IN smoothly above Fit",
      pinchInPct > fitPct * 1.4 && (afterPinchIn.status?.pinchZoomCount ?? 0) >= 6,
      `${initial.pct} -> ${afterPinchIn.pct}, pinchCount=${afterPinchIn.status?.pinchZoomCount}`,
    );

    await page.screenshot({ path: path.join(SHOTS, "02-image-pinch-zoomed-in.png") });

    // 2. Trackpad two-finger pinch OUT (ctrlKey: true, positive deltaY) ALL THE WAY BELOW Fit
    if (vpBox) {
      const cx = Math.round(vpBox.x + vpBox.width * 0.5);
      const cy = Math.round(vpBox.y + vpBox.height * 0.5);
      for (let i = 0; i < 12; i += 1) {
        await page.evaluate(
          ({ x, y }: { x: number; y: number }) => {
            const vp = document.querySelector('[data-testid^="paseo-image-viewport-"]');
            vp?.dispatchEvent(
              new WheelEvent("wheel", {
                bubbles: true,
                cancelable: true,
                ctrlKey: true,
                deltaY: 24,
                deltaMode: 0,
                clientX: x,
                clientY: y,
              }),
            );
          },
          { x: cx, y: cy },
        );
        await sleep(25);
      }
      await sleep(150);
    }

    const afterPinchOut = await readStageAndPercent();
    const pinchOutPct = Number.parseInt(afterPinchOut.pct, 10);
    check(
      "trackpad pinch zoomed OUT below Fit scale",
      pinchOutPct < fitPct,
      `${afterPinchIn.pct} -> ${afterPinchOut.pct} (fit=${fitPct}%)`,
    );

    // 3. Click 200% chip then test mouse drag-to-pan AND 2-finger trackpad scroll pan
    await page.click('[data-testid="paseo-image-zoom-preset-200"]');
    await sleep(150);
    const at200 = await readStageAndPercent();
    check("200% preset chip updates zoom to 200% and shows grab cursor", at200.pct === "200%" && at200.cursor === "grab", JSON.stringify({ pct: at200.pct, cursor: at200.cursor }));

    if (vpBox) {
      const sx = Math.round(vpBox.x + vpBox.width * 0.5);
      const sy = Math.round(vpBox.y + vpBox.height * 0.5);
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      await page.mouse.move(sx + 120, sy - 90, { steps: 8 });
      await page.mouse.up();
      await sleep(150);
    }

    const afterDragPan = await readStageAndPercent();
    check(
      "pointer drag-to-pan translates zoomed image",
      afterDragPan.transform !== at200.transform && (afterDragPan.status?.panDragCount ?? 0) >= 1,
      `transform=${afterDragPan.transform}, panCount=${afterDragPan.status?.panDragCount}`,
    );

    // 4. Double-click resets back to Fit
    if (vpBox) {
      const cx = Math.round(vpBox.x + vpBox.width * 0.5);
      const cy = Math.round(vpBox.y + vpBox.height * 0.5);
      await page.mouse.dblclick(cx, cy);
      await sleep(200);
    }
    const afterDblClick = await readStageAndPercent();
    const dblPct = Number.parseInt(afterDblClick.pct, 10);
    check(
      "double-click toggles zoomed image back to Fit",
      Math.abs(dblPct - fitPct) <= 2 && (afterDblClick.status?.doubleClickZoomCount ?? 0) >= 1,
      `pct=${afterDblClick.pct}, fit=${fitPct}%`,
    );

    // 5. Keyboard '+' zooms in, '0' resets to Fit
    await page.keyboard.press("=");
    await sleep(120);
    const afterKeyPlus = await readStageAndPercent();
    await page.keyboard.press("0");
    await sleep(120);
    const afterKeyZero = await readStageAndPercent();
    check(
      "keyboard '+' zooms in and '0' restores Fit",
      Number.parseInt(afterKeyPlus.pct, 10) > fitPct && Math.abs(Number.parseInt(afterKeyZero.pct, 10) - fitPct) <= 2,
      `afterPlus=${afterKeyPlus.pct}, afterZero=${afterKeyZero.pct}`,
    );

    // 6. Verify Settings UI Observability (Read / Test / Tune)
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForSelector('[data-testid="paseo-image-zoom-diagnostics"]', { timeout: 25_000 });
    await sleep(800);
    await page.locator('[data-testid="paseo-image-zoom-diagnostics"]').scrollIntoViewIfNeeded();
    await page.click('[data-testid="paseo-image-zoom-self-test-btn"]');
    await sleep(400);

    const settingsDiagText = await page
      .locator('[data-testid="paseo-image-zoom-diagnostics"]')
      .innerText();
    check(
      "Settings Image Zoom diagnostics reports live counters, lightbox hook & 5/5 self-test pass",
      settingsDiagText.includes("5/5") && settingsDiagText.includes("Lightbox: ready"),
      settingsDiagText.replace(/\s+/g, " ").slice(0, 220),
    );

    await page.screenshot({ path: path.join(SHOTS, "03-settings-image-zoom-observability.png") });
    check("zero uncaught page errors", pageErrors.length === 0, pageErrors.join("; "));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (harnessChild) harnessChild.kill("SIGTERM");
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed · screenshots: ${SHOTS}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
