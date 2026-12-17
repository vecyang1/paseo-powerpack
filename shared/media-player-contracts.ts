import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Supported audio file extensions (zero overlap with code, Markdown, image, or doc extensions).
 */
export const SUPPORTED_AUDIO_EXTENSIONS = [
  "mp3",
  "wav",
  "m4a",
  "aac",
  "ogg",
  "opus",
  "flac",
  "wma",
  "aiff",
  "aif",
  "caf",
  "m4b",
  "m4r",
  "amr",
  "weba",
  "mpga",
  "mid",
  "midi",
] as const;

/**
 * Supported video file extensions.
 * Note: `.ts` (TypeScript) and `.mts` (ESM TypeScript) are intentionally omitted to avoid
 * shadowing source code tabs in `builtin:source`. Use `.m2ts` / `.mp4` / `.mov` / `.mkv`.
 */
export const SUPPORTED_VIDEO_EXTENSIONS = [
  "mp4",
  "m4v",
  "mov",
  "webm",
  "mkv",
  "avi",
  "ogv",
  "mpg",
  "mpeg",
  "m2ts",
  "flv",
  "wmv",
  "3gp",
  "3g2",
] as const;

export const SUPPORTED_MEDIA_EXTENSIONS = [
  ...SUPPORTED_AUDIO_EXTENSIONS,
  ...SUPPORTED_VIDEO_EXTENSIONS,
] as const;

export const SUPPORTED_SUBTITLE_EXTENSIONS = ["vtt", "srt"] as const;

export const AUDIO_EXTENSION_SET = new Set<string>(SUPPORTED_AUDIO_EXTENSIONS);
export const VIDEO_EXTENSION_SET = new Set<string>(SUPPORTED_VIDEO_EXTENSIONS);
export const MEDIA_EXTENSION_SET = new Set<string>(SUPPORTED_MEDIA_EXTENSIONS);

const EXTENSION_MIME_MAP: Record<string, string> = {
  mp3: "audio/mpeg",
  mpga: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  m4b: "audio/mp4",
  m4r: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  wma: "audio/x-ms-wma",
  aiff: "audio/aiff",
  aif: "audio/aiff",
  caf: "audio/x-caf",
  amr: "audio/amr",
  weba: "audio/webm",
  mid: "audio/midi",
  midi: "audio/midi",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  m2ts: "video/mp2t",
  flv: "video/x-flv",
  wmv: "video/x-ms-wmv",
  "3gp": "video/3gpp",
  "3g2": "video/3gpp2",
  vtt: "text/vtt; charset=utf-8",
  srt: "text/vtt; charset=utf-8",
};

const CHROMIUM_NATIVE_AUDIO_EXTS = new Set<string>([
  "mp3",
  "mpga",
  "wav",
  "m4a",
  "m4b",
  "m4r",
  "aac",
  "ogg",
  "opus",
  "flac",
  "weba",
]);

const CHROMIUM_NATIVE_VIDEO_EXTS = new Set<string>(["mp4", "m4v", "webm", "ogv", "mov"]);

const FFMPEG_TRANSCODE_VIDEO_CODECS = new Set<string>([
  "prores",
  "dnxhd",
  "cfhd",
  "mjpeg",
  "rawvideo",
  "wmv1",
  "wmv2",
  "wmv3",
  "vc1",
  "msmpeg4v3",
  "mpeg2video",
  "mpeg1video",
  "flv1",
  "rv40",
]);

const FFMPEG_TRANSCODE_AUDIO_CODECS = new Set<string>([
  "ac3",
  "eac3",
  "dts",
  "truehd",
  "wmav1",
  "wmav2",
  "wmapro",
  "amr_nb",
  "amr_wb",
  "pcm_s16be",
  "pcm_s24be",
  "pcm_s32be",
  "pcm_f32be",
]);

export type MediaKind = "audio" | "video" | "unknown";

export const MediaKindSchema = z.enum(["audio", "video", "unknown"]);

export const MediaPlaybackRateSchema = z.enum(["0.5", "0.75", "1", "1.25", "1.5", "2"]);
export type MediaPlaybackRateOption = z.infer<typeof MediaPlaybackRateSchema>;

export const MEDIA_PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function extractMediaExtension(pathOrExt: string | null | undefined): string {
  const clean = (pathOrExt ?? "").trim().split(/[?#]/)[0] ?? "";
  if (!clean) return "";
  if (!clean.includes(".") && !clean.includes("/") && !clean.includes("\\")) {
    return clean.toLowerCase();
  }
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return "";
  return clean.slice(dot + 1).toLowerCase();
}

export function classifyMediaExtension(pathOrExt: string | null | undefined): MediaKind | null {
  const ext = extractMediaExtension(pathOrExt);
  if (!ext) return null;
  if (AUDIO_EXTENSION_SET.has(ext)) return "audio";
  if (VIDEO_EXTENSION_SET.has(ext)) return "video";
  return null;
}

export function isSupportedMediaPath(pathOrExt: string | null | undefined): boolean {
  return classifyMediaExtension(pathOrExt) !== null;
}

export function inferMediaMimeType(pathOrExt: string | null | undefined): string {
  const ext = extractMediaExtension(pathOrExt);
  return EXTENSION_MIME_MAP[ext] ?? "application/octet-stream";
}

export function needsFfmpegTranscode(input: {
  extension: string;
  videoCodec?: string | null;
  audioCodec?: string | null;
}): boolean {
  const ext = extractMediaExtension(input.extension);
  if (!ext) return false;
  if (AUDIO_EXTENSION_SET.has(ext)) {
    if (!CHROMIUM_NATIVE_AUDIO_EXTS.has(ext)) {
      return ext !== "mid" && ext !== "midi";
    }
    const ac = (input.audioCodec ?? "").toLowerCase();
    return Boolean(ac && FFMPEG_TRANSCODE_AUDIO_CODECS.has(ac));
  }
  if (VIDEO_EXTENSION_SET.has(ext)) {
    if (!CHROMIUM_NATIVE_VIDEO_EXTS.has(ext)) {
      return true;
    }
    const vc = (input.videoCodec ?? "").toLowerCase();
    const ac = (input.audioCodec ?? "").toLowerCase();
    if (vc && FFMPEG_TRANSCODE_VIDEO_CODECS.has(vc)) return true;
    if (ac && FFMPEG_TRANSCODE_AUDIO_CODECS.has(ac)) return true;
    return false;
  }
  return false;
}

export function formatMediaDuration(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "0:00";
  }
  const totalSec = Math.floor(seconds);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (hrs > 0) {
    return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
  }
  return `${mins}:${pad2(secs)}`;
}

export function normalizeWaveformPeaks(
  samples: readonly number[],
  barCount = 64,
): number[] {
  const safeBars = Math.max(8, Math.min(160, Math.round(barCount)));
  if (!samples || samples.length === 0) {
    return Array.from({ length: safeBars }, () => 0.14);
  }
  const buckets = new Array<number>(safeBars).fill(0);
  const step = samples.length / safeBars;
  let globalMax = 0;

  for (let i = 0; i < safeBars; i += 1) {
    const startIdx = Math.floor(i * step);
    const endIdx = Math.max(startIdx + 1, Math.min(samples.length, Math.floor((i + 1) * step)));
    let peak = 0;
    for (let j = startIdx; j < endIdx; j += 1) {
      const mag = Math.abs(Number(samples[j]) || 0);
      if (mag > peak) peak = mag;
    }
    buckets[i] = peak;
    if (peak > globalMax) globalMax = peak;
  }

  if (globalMax <= 0) {
    return Array.from({ length: safeBars }, () => 0.14);
  }
  return buckets.map((v) => {
    const normalized = v / globalMax;
    return Math.round(Math.max(0.08, Math.min(1, normalized)) * 1000) / 1000;
  });
}

export type ByteRangeParseResult =
  | { kind: "full" }
  | { kind: "partial"; start: number; end: number }
  | { kind: "unsatisfiable" };

/**
 * Parses an HTTP RFC 9110 `Range: bytes=...` header against a known byte length.
 */
export function parseByteRangeHeader(
  rangeHeader: string | null | undefined,
  totalBytes: number,
): ByteRangeParseResult {
  if (!rangeHeader || !rangeHeader.trim()) {
    return { kind: "full" };
  }
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return { kind: "unsatisfiable" };
  }
  const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) {
    return { kind: "full" };
  }
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (!rawStart && !rawEnd) {
    return { kind: "unsatisfiable" };
  }

  if (!rawStart) {
    const suffixLen = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return { kind: "unsatisfiable" };
    }
    const clampedLen = Math.min(totalBytes, suffixLen);
    return {
      kind: "partial",
      start: Math.max(0, totalBytes - clampedLen),
      end: totalBytes - 1,
    };
  }

  const start = Number.parseInt(rawStart, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalBytes) {
    return { kind: "unsatisfiable" };
  }
  if (!rawEnd) {
    return {
      kind: "partial",
      start,
      end: totalBytes - 1,
    };
  }
  const requestedEnd = Number.parseInt(rawEnd, 10);
  if (!Number.isFinite(requestedEnd) || requestedEnd < start) {
    return { kind: "unsatisfiable" };
  }
  return {
    kind: "partial",
    start,
    end: Math.min(totalBytes - 1, requestedEnd),
  };
}

export function convertSrtToVtt(srtText: string): string {
  const clean = (srtText ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!clean) return "WEBVTT\n\n";
  if (/^WEBVTT\b/i.test(clean)) return `${clean}\n`;
  const normalized = clean.replace(
    /(\d{2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}),(\d{3})/g,
    "$1.$2 --> $3.$4",
  );
  return `WEBVTT\n\n${normalized}\n`;
}

export function clampPlaybackRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.max(0.25, Math.min(4, Math.round(rate * 100) / 100));
}

export const MediaSubtitleTrackSchema = z.object({
  id: z.string(),
  label: z.string(),
  language: z.string(),
  fileName: z.string(),
  trackUrl: z.string(),
});

export type MediaSubtitleTrack = z.infer<typeof MediaSubtitleTrackSchema>;

export const MediaSiblingEntrySchema = z.object({
  fileName: z.string(),
  relativePath: z.string(),
  absolutePath: z.string(),
  extension: z.string(),
  mediaKind: MediaKindSchema,
});

export type MediaSiblingEntry = z.infer<typeof MediaSiblingEntrySchema>;

export const InspectMediaResponseSchema = z.object({
  ok: z.boolean(),
  exists: z.boolean(),
  absolutePath: z.string(),
  relativePath: z.string(),
  fileName: z.string(),
  extension: z.string(),
  mediaKind: MediaKindSchema,
  mimeType: z.string(),
  sizeBytes: z.number(),
  sizeFormatted: z.string(),
  durationSec: z.number().nullable(),
  durationFormatted: z.string(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  audioCodec: z.string().nullable(),
  videoCodec: z.string().nullable(),
  sampleRate: z.number().nullable(),
  channels: z.number().nullable(),
  bitrateKbps: z.number().nullable(),
  fps: z.number().nullable(),
  streamUrl: z.string().nullable(),
  directStreamUrl: z.string().nullable(),
  transcoded: z.boolean(),
  transcodeStatus: z.enum(["native", "transcoded", "cached", "unavailable"]),
  probeEngine: z.enum(["ffprobe", "afinfo", "header", "extension"]),
  waveformPeaks: z.array(z.number()),
  subtitles: z.array(MediaSubtitleTrackSchema),
  siblingMedia: z.array(MediaSiblingEntrySchema),
  durationMs: z.number(),
  error: z.string().nullable(),
});

export type InspectMediaResponse = z.infer<typeof InspectMediaResponseSchema>;

export const inspectMediaRpc = defineRpc({
  name: "finder.inspect_media",
  input: z.object({
    workspaceId: z.string().optional(),
    workspaceRoot: z.string().optional(),
    path: z.string().min(1),
    includeWaveform: z.boolean().optional(),
    waveformBins: z.number().int().min(16).max(128).optional(),
    preparePlayable: z.boolean().optional(),
  }),
  output: InspectMediaResponseSchema,
});

export const readMediaChunkRpc = defineRpc({
  name: "finder.read_media_chunk",
  input: z.object({
    workspaceId: z.string().optional(),
    workspaceRoot: z.string().optional(),
    path: z.string().min(1),
    offset: z.number().int().min(0).default(0),
    length: z.number().int().min(1024).max(4 * 1024 * 1024).default(1024 * 1024),
  }),
  output: z.object({
    ok: z.boolean(),
    absolutePath: z.string(),
    mimeType: z.string(),
    offset: z.number(),
    chunkLength: z.number(),
    totalBytes: z.number(),
    eof: z.boolean(),
    base64: z.string(),
    error: z.string().nullable(),
  }),
});

export const MediaSelfTestCheckSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  detail: z.string(),
});

export const manageMediaPlayerRpc = defineRpc({
  name: "finder.manage_media_player",
  input: z.object({
    action: z.enum(["status", "probe", "clear_cache", "self_test"]).default("status"),
    path: z.string().optional(),
    workspaceId: z.string().optional(),
    workspaceRoot: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: z.enum(["status", "probe", "clear_cache", "self_test"]),
    streamServerReady: z.boolean(),
    streamPort: z.number().nullable(),
    ffmpegAvailable: z.boolean(),
    ffprobeAvailable: z.boolean(),
    afinfoAvailable: z.boolean(),
    ffmpegPath: z.string().nullable(),
    ffprobePath: z.string().nullable(),
    supportedAudioCount: z.number(),
    supportedVideoCount: z.number(),
    supportedTotalCount: z.number(),
    activeTokensCount: z.number(),
    cacheDir: z.string(),
    cacheFileCount: z.number(),
    cacheBytesFormatted: z.string(),
    transcodeCount: z.number(),
    probeResult: InspectMediaResponseSchema.optional(),
    selfTestChecks: z.array(MediaSelfTestCheckSchema).optional(),
    message: z.string(),
    durationMs: z.number(),
  }),
});
