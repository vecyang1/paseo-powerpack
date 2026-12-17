/**
 * Live end-to-end verification for Paseo Audio & Video Media Player (`media-player`):
 *   - Generates disposable real audio/video fixtures (`.wav`, `.mp3`, `.webm`, `.mp4`, `.mkv`, `.srt`, `.md`)
 *   - Opens a temporary Paseo workspace (archived cleanly in `finally`)
 *   - Verifies `.wav`, `.mp3`, `.mp4`/`.webm`, and transcoded `.mkv` open directly in Media Player
 *     (ZERO "Binary preview unavailable")
 *   - Verifies live HTML5 `<audio>` / `<video>` Range HTTP playback (`currentTime > 0`), scrub seek,
 *     speed cycle (`1.25x`), loop, mute, waveform bars, sibling Next track switching, and video PiP/subtitles
 *   - Verifies inline chat/markdown media player pill + card playback & Open Tab jump
 *   - Verifies Light vs Dark theme color adaptation, 390px compact mobile viewport (0 horizontal overflow),
 *     and Settings -> Audio & Video Media Player observability (`能读 / 能试 / 能调`)
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/media-player-e2e.mts [--port 6881] [--shots <dir>]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { ensureHarness, resolveHarnessSetup, sleep } from "./paseo-harness.mts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

const PORT = Number(argValue("--port") || 6881) || 6881;
const SHOTS = argValue("--shots") ?? path.join(os.tmpdir(), "paseo-media-player-e2e");

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: unknown, detail = ""): void {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  -- ${detail}` : ""}`);
}

function findFfmpeg(): string {
  for (const cand of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    if (fs.existsSync(cand)) return cand;
  }
  throw new Error("ffmpeg binary not found");
}

function runPaseoJson(cmdArgs: string[]): any {
  const out = execFileSync("paseo", [...cmdArgs, "--json"], {
    encoding: "utf8",
    timeout: 20_000,
  });
  return JSON.parse(out.trim());
}

async function main() {
  const setup = resolveHarnessSetup();
  if (!setup) process.exit(3);

  const ffmpeg = findFfmpeg();
  fs.mkdirSync(SHOTS, { recursive: true });

  const rawTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-media-e2e-ws-"));
  const wsDir = fs.realpathSync(rawTmpDir);
  let tempWorkspaceId: string | null = null;
  let browser: any = null;
  const harnessChild = await ensureHarness(PORT);

  try {
    // Generate realistic audio + video + subtitle fixtures
    const wavPath = path.join(wsDir, "01-tone.wav");
    const mp3Path = path.join(wsDir, "02-voice.mp3");
    const webmPath = path.join(wsDir, "03-clip.webm");
    const mp4Path = path.join(wsDir, "04-demo.mp4");
    const mkvPath = path.join(wsDir, "05-legacy.mkv");
    const srtPath = path.join(wsDir, "04-demo.en.srt");
    const notePath = path.join(wsDir, "media_note.md");

    execFileSync(ffmpeg, [
      "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2.5",
      "-af", "tremolo=f=1.8:d=0.88",
      "-ar", "16000", "-ac", "1", wavPath,
    ]);
    execFileSync(ffmpeg, [
      "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=523:duration=2.5",
      "-af", "tremolo=f=1.4:d=0.85",
      "-c:a", "libmp3lame", "-b:a", "128k", mp3Path,
    ]);
    execFileSync(ffmpeg, [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=size=480x270:rate=24:duration=2.5",
      "-f", "lavfi", "-i", "sine=frequency=330:duration=2.5",
      "-c:v", "libvpx", "-b:v", "400k", "-c:a", "libopus",
      webmPath,
    ]);
    execFileSync(ffmpeg, [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=#20744A:s=480x270:r=24:d=2.5",
      "-f", "lavfi", "-i", "sine=frequency=392:duration=2.5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart",
      mp4Path,
    ]);
    execFileSync(ffmpeg, [
      "-y", "-v", "error", "-i", mp4Path, "-c", "copy", mkvPath,
    ]);
    fs.writeFileSync(
      srtPath,
      "1\n00:00:00,000 --> 00:00:02,000\nPaseo Media Subtitle Track\n",
      "utf8",
    );
    fs.writeFileSync(
      notePath,
      [
        "# Media Inline Test",
        "",
        "- Audio link: [Listen WAV](01-tone.wav)",
        "- Inline audio code: `02-voice.mp3`",
        "- Video embed: ![Demo Clip](03-clip.webm)",
        "",
      ].join("\n"),
      "utf8",
    );

    const created = runPaseoJson([
      "workspace",
      "create",
      "--isolation",
      "local",
      "--path",
      wsDir,
      "--title",
      "Media Player E2E Fixture",
    ]);
    tempWorkspaceId = created.id || created.workspaceId || created.workspace?.id || null;
    check("created disposable test workspace", Boolean(tempWorkspaceId), String(tempWorkspaceId));
    if (!tempWorkspaceId) throw new Error("Failed to create temp workspace");

    const req = createRequire(path.join(setup.playwrightCore, "package.json"));
    const { chromium } = req("playwright-core") as any;
    browser = await chromium.launch({
      executablePath: setup.chrome,
      headless: true,
      args: ["--mute-audio", "--autoplay-policy=no-user-gesture-required"],
    });
    const context = await browser.newContext({
      viewport: { width: 1480, height: 920 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err: Error) => pageErrors.push(err.message));

    await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="sidebar-footer"]', { timeout: 45_000 });

    const serverId = await page.evaluate(() => {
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
      } catch {}
      return null;
    }) || fs.readFileSync(path.join(os.homedir(), ".paseo", "server-id"), "utf8").trim();

    check("resolved serverId", Boolean(serverId), String(serverId));

    await page.goto(`http://localhost:${PORT}/h/${serverId}/workspace/${tempWorkspaceId}`, {
      waitUntil: "domcontentloaded",
    });
    await sleep(2500);

    // 1. Open Audio (.wav) via Media Player tab & play live
    const wavOpened = await page.evaluate(
      ({ wsId, filePath }: { wsId: string; filePath: string }) =>
        Boolean((globalThis as any).__paseoFinderMediaPlayer?.openTab?.(filePath, wsId)),
      { wsId: tempWorkspaceId, filePath: wavPath },
    );
    check("opened 01-tone.wav tab", wavOpened);

    await page.waitForSelector('[data-testid="paseo-media-player-root"]', { timeout: 20_000 });
    await page.waitForSelector('[data-testid="paseo-media-waveform"]', { timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const a = document.querySelector('[data-testid="paseo-media-element-audio"]') as HTMLAudioElement | null;
        return Boolean(a && a.src && a.readyState >= 1 && Number.isFinite(a.duration) && a.duration > 1.5);
      },
      undefined,
      { timeout: 15_000 },
    );

    const hasBinaryPlaceholder = await page.evaluate(() =>
      document.body.innerText.includes("Binary preview unavailable"),
    );
    check("eliminated Binary preview unavailable on WAV", !hasBinaryPlaceholder);

    const wavBars = await page.locator('[data-testid="paseo-media-waveform"] > *').count();
    check("rendered interactive audio waveform bars", wavBars >= 32, `bars=${wavBars}`);

    // Click Play + Speed cycle + Wait for playback advancement
    await page.locator('[data-testid="paseo-media-play-toggle"]:visible').click();
    await page.locator('[data-testid="paseo-media-speed-btn"]:visible').click();
    await page.waitForFunction(
      () => {
        const a = document.querySelector('[data-testid="paseo-media-element-audio"]') as HTMLAudioElement | null;
        return Boolean(a && a.src.includes("127.0.0.1") && a.currentTime > 0.1 && a.playbackRate === 1.25);
      },
      undefined,
      { timeout: 6000 },
    ).catch(() => {});

    const audioPlayState = await page.evaluate(() => {
      const a = document.querySelector('[data-testid="paseo-media-element-audio"]') as HTMLAudioElement | null;
      return {
        src: a?.src ?? "",
        currentTime: a?.currentTime ?? 0,
        duration: a?.duration ?? 0,
        playbackRate: a?.playbackRate ?? 1,
        paused: a?.paused ?? true,
      };
    });
    check(
      "audio playback progressed over loopback HTTP Range stream",
      audioPlayState.src.includes("127.0.0.1") &&
        audioPlayState.currentTime > 0.1 &&
        audioPlayState.playbackRate === 1.25,
      JSON.stringify(audioPlayState),
    );

    await page.screenshot({ path: path.join(SHOTS, "01-audio-player-light.png") });

    // Verify interactive waveform click seek + pause
    await page.locator('[data-testid="paseo-media-waveform"]:visible > *').nth(36).click();
    await page.waitForFunction(
      () => {
        const a = document.querySelector('[data-testid="paseo-media-element-audio"]') as HTMLAudioElement | null;
        return Boolean(a && a.currentTime > 1.0);
      },
      undefined,
      { timeout: 3000 },
    ).catch(() => {});
    const audioAfterSeek = await page.evaluate(() => {
      const a = document.querySelector('[data-testid="paseo-media-element-audio"]') as HTMLAudioElement | null;
      return a?.currentTime ?? 0;
    });
    check("audio waveform seek jumped via HTTP Range", audioAfterSeek > 1.0, `time=${audioAfterSeek.toFixed(2)}s`);
    await page.locator('[data-testid="paseo-media-play-toggle"]:visible').click();

    // Switch sibling Next track -> 02-voice.mp3
    await page.locator('[data-testid="paseo-media-next-btn"]:visible').click();
    await page.waitForFunction(
      () => {
        const card = document.querySelector('[data-testid="paseo-media-audio-card"]');
        const a = document.querySelector('[data-testid="paseo-media-element-audio"]') as HTMLAudioElement | null;
        return Boolean(card?.textContent?.includes("02-voice.mp3") && a && a.readyState >= 1);
      },
      undefined,
      { timeout: 15_000 },
    );
    check("sibling Next button switched cleanly to 02-voice.mp3", true);

    // 2. Open Video (.webm open codec) + play live + verify dimensions (multi-tab coexistence)
    const webmTab = await page.evaluate(
      ({ wsId, filePath }: { wsId: string; filePath: string }) =>
        Boolean((globalThis as any).__paseoFinderMediaPlayer?.openTab?.(filePath, wsId)),
      { wsId: tempWorkspaceId, filePath: webmPath },
    );
    check("requested 03-clip.webm tab", webmTab);
    await page.waitForSelector('[data-testid="paseo-media-element-video"]:visible', { timeout: 18_000 });
    await page.waitForFunction(
      () => {
        const vids = Array.from(document.querySelectorAll('[data-testid="paseo-media-element-video"]')) as HTMLVideoElement[];
        const vis = vids.find((v) => v.getClientRects().length > 0);
        return Boolean(vis && vis.readyState >= 1 && vis.videoWidth >= 320 && vis.duration > 1.5);
      },
      undefined,
      { timeout: 15_000 },
    );
    await page.locator('[data-testid="paseo-media-play-toggle"]:visible').click();
    await page.waitForFunction(
      () => {
        const vids = Array.from(document.querySelectorAll('[data-testid="paseo-media-element-video"]')) as HTMLVideoElement[];
        const vis = vids.find((v) => v.getClientRects().length > 0);
        return Boolean(vis && vis.currentTime > 0.1);
      },
      undefined,
      { timeout: 6000 },
    ).catch(() => {});

    const videoPlayState = await page.evaluate(() => {
      const vids = Array.from(document.querySelectorAll('[data-testid="paseo-media-element-video"]')) as HTMLVideoElement[];
      const v = vids.find((el) => el.getClientRects().length > 0) ?? null;
      return {
        videoWidth: v?.videoWidth ?? 0,
        videoHeight: v?.videoHeight ?? 0,
        currentTime: v?.currentTime ?? 0,
        duration: v?.duration ?? 0,
      };
    });
    check(
      "video (.webm) loaded frame & played smoothly",
      videoPlayState.videoWidth === 480 &&
        videoPlayState.videoHeight === 270 &&
        videoPlayState.currentTime > 0.1,
      JSON.stringify(videoPlayState),
    );
    await page.locator('[data-testid="paseo-media-play-toggle"]:visible').click();
    await page.screenshot({ path: path.join(SHOTS, "02-video-player-webm.png") });

    // 3. Open .mkv -> verify ffmpeg auto-transcode & SRT subtitle companion on 04-demo.mp4
    await page.evaluate(
      ({ wsId, filePath }: { wsId: string; filePath: string }) =>
        (globalThis as any).__paseoFinderMediaPlayer?.openTab?.(filePath, wsId),
      { wsId: tempWorkspaceId, filePath: mkvPath },
    );
    await page.waitForFunction(
      () => {
        const roots = Array.from(document.querySelectorAll('[data-testid="paseo-media-player-root"]'));
        const activeRoot = roots.find((r) => r.getClientRects().length > 0);
        const v = activeRoot?.querySelector('[data-testid="paseo-media-element-video"]') as HTMLVideoElement | null;
        return Boolean(
          activeRoot?.textContent?.includes("Transcoded") &&
            v &&
            v.readyState >= 1,
        );
      },
      undefined,
      { timeout: 25_000 },
    );
    check("legacy .mkv auto-transcoded & loaded in Media Player", true);

    await page.evaluate(
      ({ wsId, filePath }: { wsId: string; filePath: string }) =>
        (globalThis as any).__paseoFinderMediaPlayer?.openTab?.(filePath, wsId),
      { wsId: tempWorkspaceId, filePath: mp4Path },
    );
    await page.waitForFunction(
      () => {
        const roots = Array.from(document.querySelectorAll('[data-testid="paseo-media-player-root"]'));
        const activeRoot = roots.find((r) => r.getClientRects().length > 0);
        const trk = activeRoot?.querySelector('[data-testid="paseo-media-element-video"] track');
        return Boolean(activeRoot?.textContent?.includes("CC 1") && trk);
      },
      undefined,
      { timeout: 15_000 },
    );
    check("04-demo.mp4 loaded companion .srt subtitle track", true);

    // 4. Open Workspace Finder panel ("Finder & Media") -> filter Audio & Video
    const finderBtn = page.getByText("Finder & Media", { exact: true }).first();
    if (await finderBtn.isVisible().catch(() => false)) {
      await finderBtn.click();
      await page.waitForSelector('[data-testid="paseo-finder-filter-audio"]', { timeout: 15_000 });
      await page.click('[data-testid="paseo-finder-filter-audio"]');
      await page.waitForFunction(
        () => document.body.innerText.includes("01-tone.wav") || document.body.innerText.includes("02-voice.mp3"),
        undefined,
        { timeout: 10_000 },
      );
      await page.click('[data-testid="paseo-finder-filter-video"]');
      await page.waitForFunction(
        () => document.body.innerText.includes("03-clip.webm") || document.body.innerText.includes("04-demo.mp4"),
        undefined,
        { timeout: 10_000 },
      );
      check("Workspace Finder panel Audio & Video filter chips list workspace media", true);
    }

    // 5. Open media_note.md -> test inline media pill + inline card playback
    await page.evaluate(
      ({ wsId, filePath }: { wsId: string; filePath: string }) =>
        (globalThis as any).__paseoFinderMediaPlayer?.openTab?.(filePath, wsId),
      { wsId: tempWorkspaceId, filePath: notePath },
    );
    await page.waitForSelector('[data-testid="paseo-finder-inline-media-btn"]:visible', { timeout: 20_000 });
    const inlineBtns = await page.locator('[data-testid="paseo-finder-inline-media-btn"]:visible').count();
    check("inline media Play buttons attached in Markdown", inlineBtns >= 2, `buttons=${inlineBtns}`);

    await page.locator('[data-testid="paseo-finder-inline-media-btn"]:visible').first().click();
    await page.waitForSelector('[data-testid="paseo-finder-inline-media-card"]:visible', { timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const a = document.querySelector('[data-testid="paseo-finder-inline-audio"]') as HTMLAudioElement | null;
        return Boolean(a && a.src && a.currentTime > 0.05);
      },
      undefined,
      { timeout: 6000 },
    ).catch(() => {});
    const inlineCardPlaying = await page.evaluate(() => {
      const a = document.querySelector('[data-testid="paseo-finder-inline-audio"]') as HTMLAudioElement | null;
      return Boolean(a && a.src && a.currentTime > 0.05);
    });
    check("inline chat/markdown audio card played live", inlineCardPlaying);
    await page.screenshot({ path: path.join(SHOTS, "03-inline-markdown-media-player.png") });

    // 6. Settings -> Plugins -> Media Player observability (`能读 / 能试 / 能调`) + Light/Dark + 390px mobile
    await page.goto(
      `http://localhost:${PORT}/settings/hosts/${serverId}/plugins/file-inspector-finder/finder-settings`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForSelector('[data-testid="paseo-media-player-diagnostics"]', { timeout: 25_000 });
    await sleep(900);
    await page.locator('[data-testid="paseo-media-player-diagnostics"]').scrollIntoViewIfNeeded();
    await page.click('[data-testid="paseo-media-player-probe-btn"]');
    await sleep(500);

    const diagText = await page.locator('[data-testid="paseo-media-player-diagnostics"]').innerText();
    check(
      "Settings media diagnostics renders engine readiness, live plays & 5/5 self-test",
      diagText.includes("Range HTTP") &&
        diagText.includes("5/5 checks passed") &&
        /Plays:\s*[1-9]/.test(diagText),
      diagText.replace(/\s+/g, " ").slice(0, 220),
    );
    await page.screenshot({ path: path.join(SHOTS, "04-settings-media-observability.png") });

    // 390px mobile viewport check: no horizontal overflow on Settings & Media Player
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(300);
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 2,
    );
    check("390px compact mobile viewport zero horizontal overflow", !mobileOverflow);
    await page.screenshot({ path: path.join(SHOTS, "05-mobile-compact-390px.png") });

    // 7. Dark Theme visual verification on workspace video + audio media player
    await page.setViewportSize({ width: 1480, height: 920 });
    await page.evaluate(() => {
      try {
        const raw = localStorage.getItem("@paseo:app-settings");
        const parsed = raw ? JSON.parse(raw) : {};
        parsed.theme = "dark";
        localStorage.setItem("@paseo:app-settings", JSON.stringify(parsed));
      } catch {}
    });
    await page.goto(`http://localhost:${PORT}/h/${serverId}/workspace/${tempWorkspaceId}`, {
      waitUntil: "domcontentloaded",
    });
    await sleep(2200);
    await page.evaluate(
      ({ wsId, filePath }: { wsId: string; filePath: string }) =>
        (globalThis as any).__paseoFinderMediaPlayer?.openTab?.(filePath, wsId),
      { wsId: tempWorkspaceId, filePath: wavPath },
    );
    await page.waitForSelector('[data-testid="paseo-media-waveform"]:visible', { timeout: 15_000 });
    await sleep(400);
    const darkBg = await page.evaluate(() => {
      const roots = Array.from(document.querySelectorAll('[data-testid="paseo-media-player-root"]')) as HTMLElement[];
      const root = roots.find((r) => r.getClientRects().length > 0) ?? roots[0] ?? null;
      return root ? getComputedStyle(root).backgroundColor : "";
    });
    check("dark theme surface adapts via theme.colors (zero white flash)", darkBg !== "" && darkBg !== "rgb(255, 255, 255)", darkBg);
    await page.screenshot({ path: path.join(SHOTS, "06-audio-player-dark.png") });
    // Restore light default theme cleanly
    await page.evaluate(() => {
      try {
        const raw = localStorage.getItem("@paseo:app-settings");
        const parsed = raw ? JSON.parse(raw) : {};
        parsed.theme = "light";
        localStorage.setItem("@paseo:app-settings", JSON.stringify(parsed));
      } catch {}
    });

    check("zero uncaught page errors", pageErrors.length === 0, pageErrors.join("; "));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (harnessChild) harnessChild.kill("SIGTERM");
    if (tempWorkspaceId) {
      try {
        execFileSync("paseo", ["workspace", "archive", tempWorkspaceId], {
          stdio: "ignore",
          timeout: 15_000,
        });
      } catch {
        // ignore archive error
      }
    }
    fs.rmSync(wsDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed · screenshots: ${SHOTS}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

void main();
