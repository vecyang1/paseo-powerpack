import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SUPPORTED_IMAGE_EXTENSIONS } from "../shared/contracts";
import { SUPPORTED_DOCUMENT_EXTENSIONS } from "../shared/doc-preview-contracts";
import {
  SUPPORTED_AUDIO_EXTENSIONS,
  SUPPORTED_MEDIA_EXTENSIONS,
  SUPPORTED_VIDEO_EXTENSIONS,
  classifyMediaExtension,
  convertSrtToVtt,
  formatMediaDuration,
  inferMediaMimeType,
  needsFfmpegTranscode,
  normalizeWaveformPeaks,
  parseByteRangeHeader,
} from "../shared/media-player-contracts";
import {
  MEDIA_TRANSCODE_CACHE_ROOT,
  disposeMediaStreamingServer,
  handleInspectMedia,
  handleManageMediaPlayer,
  handleReadMediaChunk,
  parseWavMetadataAndPeaks,
} from "../server/media-player-handlers";
import { handleListWorkspaceMedia } from "../server/handlers";
import {
  readMediaPlayerPrefs,
  resetMediaPlayerPrefs,
  runMediaPlayerWebSelfTest,
  syncMediaPanelAssociations,
  syncMediaPlayerPrefs,
} from "../client/media-player-web";
import { extractInlineChatMediaTarget } from "../client/media-chat-inline-web";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function createMockContext(workspaceDirs: string[]) {
  return {
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    settings: { get: async () => ({}) },
    storage: {} as never,
    secrets: {} as never,
    paseo: {
      workspaces: {
        ref: (id: string) => ({
          id,
          directory: workspaceDirs[0] ?? os.tmpdir(),
          setTitle: async () => {},
          current: () => ({ id, workspaceDirectory: workspaceDirs[0] ?? os.tmpdir() }),
          refresh: async () => ({ id, workspaceDirectory: workspaceDirs[0] ?? os.tmpdir() }),
        }),
        list: async () => ({
          entries: workspaceDirs.map((dir, idx) => ({ id: `ws_${idx}`, workspaceDirectory: dir })),
        }),
      },
    } as never,
  };
}

function createSyntheticWavBuffer(durationSec = 0.5, sampleRate = 8000): Buffer {
  const numSamples = Math.max(1, Math.floor(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 14000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

function findFfmpeg(): string | null {
  for (const cand of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    if (fsSync.existsSync(cand)) return cand;
  }
  return null;
}

test("Media extensions have zero overlap with code, image, or document extensions", () => {
  const codeExts = ["ts", "mts", "cts", "js", "mjs", "cjs", "jsx", "tsx", "md", "mdx", "json", "py", "sh", "html", "css"];
  const mediaSet = new Set<string>(SUPPORTED_MEDIA_EXTENSIONS);

  for (const ext of codeExts) {
    assert.equal(mediaSet.has(ext), false, `code extension .${ext} must not be claimed as media`);
    assert.equal(classifyMediaExtension(`src/app.${ext}`), null);
  }
  for (const imgExt of SUPPORTED_IMAGE_EXTENSIONS) {
    assert.equal(mediaSet.has(imgExt), false, `image extension .${imgExt} must not overlap`);
  }
  for (const docExt of SUPPORTED_DOCUMENT_EXTENSIONS) {
    assert.equal(mediaSet.has(docExt), false, `doc extension .${docExt} must not overlap`);
  }

  assert.equal(SUPPORTED_AUDIO_EXTENSIONS.includes("mp3"), true);
  assert.equal(SUPPORTED_AUDIO_EXTENSIONS.includes("wav"), true);
  assert.equal(SUPPORTED_VIDEO_EXTENSIONS.includes("mp4"), true);
  assert.equal(SUPPORTED_VIDEO_EXTENSIONS.includes("mov"), true);
});

test("Pure helpers: MIME inference, transcode routing, Range parsing, waveform & SRT->VTT", () => {
  assert.equal(classifyMediaExtension("voice.mp3"), "audio");
  assert.equal(classifyMediaExtension("clip.MOV?foo=1"), "video");
  assert.equal(inferMediaMimeType("track.wav"), "audio/wav");
  assert.equal(inferMediaMimeType("clip.webm"), "video/webm");
  assert.equal(inferMediaMimeType("song.flac"), "audio/flac");

  assert.equal(needsFfmpegTranscode({ extension: "mp3" }), false);
  assert.equal(needsFfmpegTranscode({ extension: "mp4", videoCodec: "h264", audioCodec: "aac" }), false);
  assert.equal(needsFfmpegTranscode({ extension: "mkv", videoCodec: "h264", audioCodec: "aac" }), true);
  assert.equal(needsFfmpegTranscode({ extension: "mov", videoCodec: "prores", audioCodec: "pcm_s16le" }), true);
  assert.equal(needsFfmpegTranscode({ extension: "wma" }), true);

  assert.equal(formatMediaDuration(0), "0:00");
  assert.equal(formatMediaDuration(65), "1:05");
  assert.equal(formatMediaDuration(3662), "1:01:02");

  const full = parseByteRangeHeader(undefined, 1000);
  assert.deepEqual(full, { kind: "full" });
  const r1 = parseByteRangeHeader("bytes=0-99", 1000);
  assert.deepEqual(r1, { kind: "partial", start: 0, end: 99 });
  const r2 = parseByteRangeHeader("bytes=900-", 1000);
  assert.deepEqual(r2, { kind: "partial", start: 900, end: 999 });
  const r3 = parseByteRangeHeader("bytes=-128", 1000);
  assert.deepEqual(r3, { kind: "partial", start: 872, end: 999 });
  const r4 = parseByteRangeHeader("bytes=2000-2500", 1000);
  assert.deepEqual(r4, { kind: "unsatisfiable" });

  const peaks = normalizeWaveformPeaks([0, 0.2, 0.8, 0.4, 1, 0.1], 16);
  assert.equal(peaks.length, 16);
  assert.equal(Math.max(...peaks), 1);
  assert.ok(Math.min(...peaks) >= 0.08);

  const vtt = convertSrtToVtt("1\n00:00:01,250 --> 00:00:03,500\nSample line");
  assert.ok(vtt.startsWith("WEBVTT"));
  assert.ok(vtt.includes("00:00:01.250 --> 00:00:03.500"));
});

test("Server media engine streams HTTP 206 Partial Content, SRT->VTT subtitles, WAV peaks, and ffmpeg transcode", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-media-unit-"));
  t.after(async () => {
    await disposeMediaStreamingServer();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const wavPath = path.join(tmpDir, "tone.wav");
  const wavBytes = createSyntheticWavBuffer(0.6, 8000);
  await fs.writeFile(wavPath, wavBytes);

  const srtPath = path.join(tmpDir, "demo.en.srt");
  await fs.writeFile(srtPath, "1\n00:00:00,000 --> 00:00:00,800\nHello Paseo\n", "utf-8");

  const mp4Path = path.join(tmpDir, "demo.mp4");
  const mkvPath = path.join(tmpDir, "legacy.mkv");
  const ffmpeg = findFfmpeg();
  if (ffmpeg) {
    execFileSync(ffmpeg, [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=#20744A:s=320x180:d=0.6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.6",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      mp4Path,
    ]);
    execFileSync(ffmpeg, [
      "-y",
      "-v",
      "error",
      "-i",
      mp4Path,
      "-c",
      "copy",
      mkvPath,
    ]);
  }

  const wavMeta = await parseWavMetadataAndPeaks(wavPath, 32, true);
  assert.ok(wavMeta);
  assert.equal(wavMeta.sampleRate, 8000);
  assert.equal(wavMeta.channels, 1);
  assert.ok((wavMeta.durationSec ?? 0) > 0.45 && (wavMeta.durationSec ?? 0) < 0.75);
  assert.equal(wavMeta.waveformPeaks.length, 32);

  const ctx = createMockContext([tmpDir]) as never;
  const inspectedWav = await handleInspectMedia(
    { path: "tone.wav", includeWaveform: true, waveformBins: 32 },
    ctx,
  );
  assert.equal(inspectedWav.ok, true);
  assert.equal(inspectedWav.mediaKind, "audio");
  assert.equal(inspectedWav.mimeType, "audio/wav");
  assert.ok(inspectedWav.streamUrl?.startsWith("http://127.0.0.1:"));
  assert.equal(inspectedWav.waveformPeaks.length, 32);

  // Verify real HTTP 206 Partial Content Range response
  const rangeRes = await fetch(inspectedWav.streamUrl!, {
    headers: { Range: "bytes=0-63" },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
  assert.equal(rangeRes.headers.get("content-range"), `bytes 0-63/${wavBytes.length}`);
  const partialBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(partialBuf.length, 64);
  assert.equal(partialBuf.equals(wavBytes.subarray(0, 64)), true);

  // Verify 416 Range Not Satisfiable
  const oobRes = await fetch(inspectedWav.streamUrl!, {
    headers: { Range: `bytes=${wavBytes.length + 100}-${wavBytes.length + 200}` },
  });
  assert.equal(oobRes.status, 416);

  // Verify chunk RPC (mobile/remote transport)
  const chunkRes = await handleReadMediaChunk(
    { path: wavPath, offset: 44, length: 1024 },
    ctx,
  );
  assert.equal(chunkRes.ok, true);
  assert.equal(chunkRes.chunkLength, 1024);
  assert.equal(Buffer.from(chunkRes.base64, "base64").equals(wavBytes.subarray(44, 1068)), true);

  if (ffmpeg) {
    const inspectedMp4 = await handleInspectMedia({ path: "demo.mp4" }, ctx);
    assert.equal(inspectedMp4.ok, true);
    assert.equal(inspectedMp4.mediaKind, "video");
    assert.equal(inspectedMp4.width, 320);
    assert.equal(inspectedMp4.height, 180);
    assert.equal(inspectedMp4.subtitles.length, 1);
    const vttRes = await fetch(inspectedMp4.subtitles[0]!.trackUrl);
    assert.equal(vttRes.status, 200);
    const vttBody = await vttRes.text();
    assert.ok(vttBody.startsWith("WEBVTT"));
    assert.ok(vttBody.includes("Hello Paseo"));

    // Verify MKV auto-transcode & cache reuse
    const mkvFirst = await handleInspectMedia({ path: "legacy.mkv", preparePlayable: true }, ctx);
    assert.equal(mkvFirst.ok, true);
    assert.equal(mkvFirst.transcoded, true);
    const mkvPlayRes = await fetch(mkvFirst.streamUrl!, { headers: { Range: "bytes=0-15" } });
    assert.equal(mkvPlayRes.status, 206);
    assert.equal(mkvPlayRes.headers.get("content-type"), "video/mp4");

    const mkvSecond = await handleInspectMedia({ path: "legacy.mkv", preparePlayable: true }, ctx);
    assert.equal(mkvSecond.transcodeStatus, "cached");
    assert.ok(mkvFirst.siblingMedia.some((s) => s.fileName === "tone.wav"));
  }

  // Verify workspace media filtering across audio / video / media
  const audioList = await handleListWorkspaceMedia({ mediaFilter: "audio" }, ctx);
  assert.equal(audioList.items.some((i) => i.fileName === "tone.wav"), true);
  assert.equal(audioList.items.some((i) => i.fileName === "demo.mp4"), false);

  if (ffmpeg) {
    const videoList = await handleListWorkspaceMedia({ mediaFilter: "video" }, ctx);
    assert.equal(videoList.items.some((i) => i.fileName === "demo.mp4"), true);
    assert.equal(videoList.items.some((i) => i.fileName === "tone.wav"), false);
  }

  const statusRes = await handleManageMediaPlayer({ action: "status" }, ctx);
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.streamServerReady, true);

  const selfRes = await handleManageMediaPlayer({ action: "self_test" }, ctx);
  assert.equal(selfRes.ok, true);
  assert.ok((selfRes.selfTestChecks?.length ?? 0) >= 5);

  await handleManageMediaPlayer({ action: "clear_cache" }, ctx);
  assert.equal(fsSync.existsSync(MEDIA_TRANSCODE_CACHE_ROOT), false);
});

test("Client preferences, panel associations, inline link classifier, and React Native purity guard", () => {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      store.set(k, v);
    },
    removeItem: (k) => {
      store.delete(k);
    },
  };

  store.set(
    "@paseo:app-settings",
    JSON.stringify({ filePanelAssociations: { "ext:png": "plugin:file-inspector-finder/image-inspector" } }),
  );
  const count = syncMediaPanelAssociations("file-inspector-finder", "media-player", true, mockStorage);
  assert.equal(count, SUPPORTED_MEDIA_EXTENSIONS.length);
  const savedSettings = JSON.parse(store.get("@paseo:app-settings")!);
  assert.equal(savedSettings.filePanelAssociations["ext:png"], "plugin:file-inspector-finder/image-inspector");
  assert.equal(savedSettings.filePanelAssociations["ext:mp3"], "plugin:file-inspector-finder/media-player");
  assert.equal(savedSettings.filePanelAssociations["ext:mp4"], "plugin:file-inspector-finder/media-player");
  assert.equal(savedSettings.filePanelAssociations["ext:ts"], undefined);

  const prefs = syncMediaPlayerPrefs({ autoplayOnTabOpen: true, defaultPlaybackRate: 1.5 }, mockStorage);
  assert.equal(prefs.autoplayOnTabOpen, true);
  assert.equal(prefs.defaultPlaybackRate, 1.5);
  assert.equal(readMediaPlayerPrefs(mockStorage).defaultPlaybackRate, 1.5);
  const reset = resetMediaPlayerPrefs(mockStorage);
  assert.equal(reset.autoplayOnTabOpen, false);
  assert.equal(reset.defaultPlaybackRate, 1);

  assert.equal(extractInlineChatMediaTarget("assets/podcast.mp3")?.mediaKind, "audio");
  assert.equal(extractInlineChatMediaTarget("https://cdn.example.com/demo.mp4")?.isExternalHttp, true);
  assert.equal(extractInlineChatMediaTarget("src/App.tsx"), null);
  assert.equal(extractInlineChatMediaTarget("src/handler.ts"), null);

  const webSelf = runMediaPlayerWebSelfTest();
  assert.equal(webSelf.ok, true);

  // Mobile compatibility guard: React Native client panels must not touch DOM globals or raw HTML media tags
  for (const rel of ["client/media-panel.tsx", "client/media-settings-section.tsx"]) {
    const src = fsSync.readFileSync(path.join(PLUGIN_ROOT, rel), "utf8");
    assert.equal(/\b(?:window|document|localStorage|navigator)\b\./.test(src), false, `${rel} leaked DOM global`);
    assert.equal(/<(?:audio|video)\b/i.test(src), false, `${rel} used raw HTML media tag`);
  }
});
