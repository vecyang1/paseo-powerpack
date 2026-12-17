import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  type InspectMediaResponse,
  type MediaSiblingEntry,
  type MediaSubtitleTrack,
  SUPPORTED_AUDIO_EXTENSIONS,
  SUPPORTED_MEDIA_EXTENSIONS,
  SUPPORTED_VIDEO_EXTENSIONS,
  classifyMediaExtension,
  convertSrtToVtt,
  formatMediaDuration,
  inferMediaMimeType,
  inspectMediaRpc,
  manageMediaPlayerRpc,
  needsFfmpegTranscode,
  normalizeWaveformPeaks,
  parseByteRangeHeader,
  readMediaChunkRpc,
} from "../shared/media-player-contracts";
import {
  listAllWorkspaceDirectories,
  resolveBestPath,
  resolveWorkspaceDirectory,
} from "./handlers";

export const MEDIA_TRANSCODE_CACHE_ROOT = path.join(
  os.tmpdir(),
  "paseo-media-player-cache",
);

const MAX_TOKENS = 256;
const MAX_PROBE_CACHE = 128;

interface RegisteredMediaToken {
  token: string;
  absPath: string;
  mimeType: string;
  fileName: string;
  isSrtSubtitle?: boolean;
  createdAtMs: number;
}

interface ProbeCacheEntry {
  key: string;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  audioCodec: string | null;
  videoCodec: string | null;
  sampleRate: number | null;
  channels: number | null;
  bitrateKbps: number | null;
  fps: number | null;
  probeEngine: "ffprobe" | "afinfo" | "header" | "extension";
  waveformPeaks: number[];
}

const tokenByKey = new Map<string, RegisteredMediaToken>();
const tokenById = new Map<string, RegisteredMediaToken>();
const probeCache = new Map<string, ProbeCacheEntry>();
const transcodeInFlight = new Map<string, Promise<string | null>>();

let streamHttpServer: http.Server | null = null;
let streamHttpPort: number | null = null;
let streamServerStarting: Promise<number | null> | null = null;
let totalTranscodes = 0;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function resolveBinary(names: string[]): string | null {
  const dirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
  ];
  for (const name of names) {
    for (const dir of dirs) {
      if (!dir) continue;
      const full = path.join(dir, name);
      try {
        fsSync.accessSync(full, fsSync.constants.X_OK);
        return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function resolveTools() {
  return {
    ffmpeg: resolveBinary(["ffmpeg"]),
    ffprobe: resolveBinary(["ffprobe"]),
    afinfo: process.platform === "darwin" ? resolveBinary(["afinfo"]) : null,
  };
}

function registerStreamToken(
  absPath: string,
  mimeType: string,
  options?: { isSrtSubtitle?: boolean },
): RegisteredMediaToken {
  const cacheKey = `${options?.isSrtSubtitle ? "srt" : "media"}:${absPath}:${mimeType}`;
  const existing = tokenByKey.get(cacheKey);
  if (existing && tokenById.has(existing.token)) {
    return existing;
  }

  while (tokenById.size >= MAX_TOKENS) {
    const oldestKey = tokenById.keys().next().value;
    if (!oldestKey) break;
    const oldEntry = tokenById.get(oldestKey);
    tokenById.delete(oldestKey);
    if (oldEntry) {
      const k = `${oldEntry.isSrtSubtitle ? "srt" : "media"}:${oldEntry.absPath}:${oldEntry.mimeType}`;
      if (tokenByKey.get(k)?.token === oldEntry.token) {
        tokenByKey.delete(k);
      }
    }
  }

  const token = crypto.randomBytes(16).toString("hex");
  const entry: RegisteredMediaToken = {
    token,
    absPath,
    mimeType,
    fileName: path.basename(absPath),
    isSrtSubtitle: options?.isSrtSubtitle,
    createdAtMs: Date.now(),
  };
  tokenByKey.set(cacheKey, entry);
  tokenById.set(token, entry);
  return entry;
}

function writeCorsHeaders(res: http.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type");
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Accept-Ranges, Content-Range, Content-Length, Content-Type",
  );
  res.setHeader("Cache-Control", "no-store");
}

async function handleStreamHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  writeCorsHeaders(res);

  const method = (req.method ?? "GET").toUpperCase();
  if (method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }

  const rawUrl = req.url ?? "/";
  const pathname = rawUrl.split("?")[0] ?? "/";
  if (pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        port: streamHttpPort,
        tokens: tokenById.size,
      }),
    );
    return;
  }

  const match = pathname.match(/^\/(media|subtitles)\/([a-f0-9]{16,64})(?:\/.*)?$/i);
  if (!match) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const routeKind = match[1]!.toLowerCase();
  const token = match[2]!.toLowerCase();
  const entry = tokenById.get(token);
  if (!entry) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Unknown or expired media token");
    return;
  }

  if (routeKind === "subtitles") {
    try {
      const rawSub = await fs.readFile(entry.absPath, "utf-8");
      const vttBody = entry.isSrtSubtitle ? convertSrtToVtt(rawSub) : rawSub;
      const buf = Buffer.from(vttBody, "utf-8");
      res.writeHead(200, {
        "Content-Type": "text/vtt; charset=utf-8",
        "Content-Length": String(buf.length),
        "Accept-Ranges": "none",
      });
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(buf);
      }
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Subtitle unreadable");
    }
    return;
  }

  let stat: fsSync.Stats;
  try {
    stat = await fs.stat(entry.absPath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end("Not a file");
      return;
    }
  } catch {
    res.writeHead(404);
    res.end("File unavailable");
    return;
  }

  const totalBytes = stat.size;
  const parsedRange = parseByteRangeHeader(
    typeof req.headers.range === "string" ? req.headers.range : undefined,
    totalBytes,
  );

  if (parsedRange.kind === "unsatisfiable") {
    res.writeHead(416, {
      "Content-Range": `bytes */${totalBytes}`,
      "Accept-Ranges": "bytes",
    });
    res.end();
    return;
  }

  if (parsedRange.kind === "partial") {
    const chunkLen = parsedRange.end - parsedRange.start + 1;
    res.writeHead(206, {
      "Content-Type": entry.mimeType,
      "Content-Length": String(chunkLen),
      "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${totalBytes}`,
      "Accept-Ranges": "bytes",
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = fsSync.createReadStream(entry.absPath, {
      start: parsedRange.start,
      end: parsedRange.end,
    });
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    req.on("close", () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    "Content-Type": entry.mimeType,
    "Content-Length": String(totalBytes),
    "Accept-Ranges": "bytes",
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  const fullStream = fsSync.createReadStream(entry.absPath);
  fullStream.on("error", () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  req.on("close", () => fullStream.destroy());
  fullStream.pipe(res);
}

export async function ensureMediaStreamingServer(): Promise<number | null> {
  if (streamHttpPort !== null && streamHttpServer?.listening) {
    return streamHttpPort;
  }
  if (streamServerStarting) {
    return streamServerStarting;
  }

  streamServerStarting = new Promise<number | null>((resolve) => {
    const server = http.createServer((req, res) => {
      void handleStreamHttpRequest(req, res);
    });
    server.once("error", () => {
      streamServerStarting = null;
      resolve(null);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object" && typeof addr.port === "number") {
        streamHttpServer = server;
        streamHttpPort = addr.port;
        server.unref?.();
        streamServerStarting = null;
        resolve(addr.port);
      } else {
        try {
          server.close();
        } catch {
          // ignore
        }
        streamServerStarting = null;
        resolve(null);
      }
    });
  });

  return streamServerStarting;
}

export async function disposeMediaStreamingServer(): Promise<void> {
  tokenById.clear();
  tokenByKey.clear();
  probeCache.clear();
  transcodeInFlight.clear();
  streamServerStarting = null;
  const server = streamHttpServer;
  streamHttpServer = null;
  streamHttpPort = null;
  if (!server) return;
  await new Promise<void>((resolve) => {
    try {
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

export function getMediaStreamingServerPort(): number | null {
  return streamHttpPort;
}

/**
 * Pure Node WAV (RIFF PCM) header reader so `.wav` files resolve instant metadata and peaks
 * even if `ffprobe`/`ffmpeg` are absent.
 */
export async function parseWavMetadataAndPeaks(
  absPath: string,
  waveformBins = 64,
  includePeaks = false,
): Promise<{
  durationSec: number | null;
  sampleRate: number | null;
  channels: number | null;
  audioCodec: string | null;
  bitrateKbps: number | null;
  waveformPeaks: number[];
} | null> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(absPath, "r");
    const header = Buffer.alloc(65536);
    const { bytesRead } = await fh.read(header, 0, header.length, 0);
    if (bytesRead < 36) return null;
    if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE") {
      return null;
    }

    let offset = 12;
    let audioFormat = 1;
    let channels: number | null = null;
    let sampleRate: number | null = null;
    let byteRate = 0;
    let bitsPerSample = 16;
    let dataSize = 0;
    let dataOffset = -1;

    while (offset + 8 <= bytesRead) {
      const chunkId = header.toString("ascii", offset, offset + 4);
      const chunkSize = header.readUInt32LE(offset + 4);
      const chunkBodyOffset = offset + 8;
      if (chunkId === "fmt " && chunkBodyOffset + 16 <= bytesRead) {
        audioFormat = header.readUInt16LE(chunkBodyOffset);
        channels = header.readUInt16LE(chunkBodyOffset + 2);
        sampleRate = header.readUInt32LE(chunkBodyOffset + 4);
        byteRate = header.readUInt32LE(chunkBodyOffset + 8);
        bitsPerSample = header.readUInt16LE(chunkBodyOffset + 14);
      } else if (chunkId === "data") {
        dataOffset = chunkBodyOffset;
        dataSize = chunkSize;
        break;
      }
      offset = chunkBodyOffset + chunkSize + (chunkSize % 2);
    }

    if (!sampleRate || !channels) return null;
    const effectiveByteRate =
      byteRate > 0 ? byteRate : sampleRate * channels * Math.max(1, bitsPerSample / 8);
    const durationSec =
      dataSize > 0 && effectiveByteRate > 0 ? Math.round((dataSize / effectiveByteRate) * 1000) / 1000 : null;
    const bitrateKbps = effectiveByteRate > 0 ? Math.round((effectiveByteRate * 8) / 1000) : null;
    const audioCodec = audioFormat === 3 ? `pcm_f${bitsPerSample}le` : `pcm_s${bitsPerSample}le`;

    let waveformPeaks: number[] = [];
    if (includePeaks && dataOffset >= 0 && dataSize > 0 && bitsPerSample === 16) {
      const maxRead = Math.min(dataSize, 2 * 1024 * 1024);
      const pcmBuf = Buffer.alloc(maxRead);
      const res = await fh.read(pcmBuf, 0, maxRead, dataOffset);
      const frameStep = Math.max(1, Math.floor(res.bytesRead / 2 / 4096));
      const samples: number[] = [];
      for (let i = 0; i + 1 < res.bytesRead; i += 2 * frameStep) {
        samples.push(Math.abs(pcmBuf.readInt16LE(i)) / 32768);
      }
      waveformPeaks = normalizeWaveformPeaks(samples, waveformBins);
    }

    return {
      durationSec,
      sampleRate,
      channels,
      audioCodec,
      bitrateKbps,
      waveformPeaks,
    };
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

function parseFrameRate(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

async function extractWaveformWithFfmpeg(
  ffmpegBin: string,
  absPath: string,
  waveformBins = 64,
): Promise<number[]> {
  return new Promise<number[]>((resolve) => {
    const proc = spawn(
      ffmpegBin,
      [
        "-v",
        "error",
        "-i",
        absPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "2000",
        "-f",
        "s16le",
        "-t",
        "180",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    const chunks: Buffer[] = [];
    let collectedBytes = 0;
    const MAX_PCM_BYTES = 1024 * 1024;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (collectedBytes < 4) {
        resolve([]);
        return;
      }
      const joined = Buffer.concat(chunks, collectedBytes);
      const count = Math.floor(joined.length / 2);
      const stride = Math.max(1, Math.floor(count / 2400));
      const samples: number[] = [];
      for (let i = 0; i < count; i += stride) {
        samples.push(Math.abs(joined.readInt16LE(i * 2)) / 32768);
      }
      resolve(normalizeWaveformPeaks(samples, waveformBins));
    };

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish();
    }, 3500);

    proc.stdout?.on("data", (chunk: Buffer) => {
      if (collectedBytes >= MAX_PCM_BYTES) return;
      const take = chunk.subarray(0, MAX_PCM_BYTES - collectedBytes);
      chunks.push(take);
      collectedBytes += take.length;
    });
    proc.once("error", finish);
    proc.once("close", finish);
  });
}

async function probeMediaMetadata(
  absPath: string,
  ext: string,
  sizeBytes: number,
  mtimeMs: number,
  options: { includeWaveform: boolean; waveformBins: number },
): Promise<ProbeCacheEntry> {
  const cacheKey = `${absPath}:${mtimeMs}:${sizeBytes}:${options.waveformBins}`;
  const cached = probeCache.get(cacheKey);
  if (cached && (!options.includeWaveform || cached.waveformPeaks.length > 0)) {
    return cached;
  }

  const tools = resolveTools();
  let durationSec: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let audioCodec: string | null = null;
  let videoCodec: string | null = null;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let bitrateKbps: number | null = null;
  let fps: number | null = null;
  let probeEngine: "ffprobe" | "afinfo" | "header" | "extension" = "extension";
  let waveformPeaks: number[] = [];

  // Run metadata probe and WAV/ffmpeg waveform extraction concurrently so RPC latency stays low.
  const ffprobePromise = tools.ffprobe
    ? execCommand(
        tools.ffprobe,
        [
          "-v",
          "quiet",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          absPath,
        ],
        { timeout: 3500 },
      ).catch(() => null)
    : Promise.resolve(null);

  const wavPromise =
    ext === "wav"
      ? parseWavMetadataAndPeaks(absPath, options.waveformBins, options.includeWaveform)
      : Promise.resolve(null);

  const ffmpegWavePromise =
    options.includeWaveform && ext !== "wav" && tools.ffmpeg
      ? extractWaveformWithFfmpeg(tools.ffmpeg, absPath, options.waveformBins)
      : Promise.resolve<number[]>([]);

  const [ffprobeOut, wavOut, ffmpegWaveOut] = await Promise.all([
    ffprobePromise,
    wavPromise,
    ffmpegWavePromise,
  ]);

  if (ffprobeOut?.stdout) {
    try {
      const parsed = JSON.parse(ffprobeOut.stdout) as {
        format?: { duration?: string; bit_rate?: string };
        streams?: Array<{
          codec_type?: string;
          codec_name?: string;
          width?: number;
          height?: number;
          sample_rate?: string;
          channels?: number;
          bit_rate?: string;
          duration?: string;
          avg_frame_rate?: string;
        }>;
      };
      probeEngine = "ffprobe";
      const fmtDur = parsed.format?.duration ? Number(parsed.format.duration) : NaN;
      if (Number.isFinite(fmtDur) && fmtDur > 0) {
        durationSec = Math.round(fmtDur * 1000) / 1000;
      }
      const fmtBitrate = parsed.format?.bit_rate ? Number(parsed.format.bit_rate) : NaN;
      if (Number.isFinite(fmtBitrate) && fmtBitrate > 0) {
        bitrateKbps = Math.round(fmtBitrate / 1000);
      }
      for (const s of parsed.streams ?? []) {
        if (s.codec_type === "video" && !videoCodec) {
          videoCodec = s.codec_name ?? null;
          if (typeof s.width === "number" && s.width > 0) width = s.width;
          if (typeof s.height === "number" && s.height > 0) height = s.height;
          fps = parseFrameRate(s.avg_frame_rate);
        } else if (s.codec_type === "audio" && !audioCodec) {
          audioCodec = s.codec_name ?? null;
          const sr = s.sample_rate ? Number(s.sample_rate) : NaN;
          if (Number.isFinite(sr) && sr > 0) sampleRate = Math.round(sr);
          if (typeof s.channels === "number" && s.channels > 0) channels = s.channels;
          if (bitrateKbps === null && s.bit_rate) {
            const sb = Number(s.bit_rate);
            if (Number.isFinite(sb) && sb > 0) bitrateKbps = Math.round(sb / 1000);
          }
        }
        if (durationSec === null && s.duration) {
          const sd = Number(s.duration);
          if (Number.isFinite(sd) && sd > 0) durationSec = Math.round(sd * 1000) / 1000;
        }
      }
    } catch {
      // Fallback below
    }
  }

  if (wavOut) {
    if (durationSec === null) {
      probeEngine = "header";
      durationSec = wavOut.durationSec;
    }
    sampleRate = sampleRate ?? wavOut.sampleRate;
    channels = channels ?? wavOut.channels;
    audioCodec = audioCodec ?? wavOut.audioCodec;
    bitrateKbps = bitrateKbps ?? wavOut.bitrateKbps;
    if (wavOut.waveformPeaks.length > 0) {
      waveformPeaks = wavOut.waveformPeaks;
    }
  } else if (ffmpegWaveOut.length > 0) {
    waveformPeaks = ffmpegWaveOut;
  }

  if (durationSec === null && tools.afinfo) {
    try {
      const { stdout } = await execCommand(tools.afinfo, [absPath], { timeout: 2500 });
      const durM = stdout.match(/estimated duration:\s*([\d.]+)\s*sec/i);
      const rateM = stdout.match(/(\d+)\s*Hz/i);
      const chM = stdout.match(/(\d+)\s*ch/i);
      const bitM = stdout.match(/bit rate:\s*(\d+)\s*bits/i);
      if (durM) {
        const d = Number(durM[1]);
        if (Number.isFinite(d) && d > 0) {
          durationSec = Math.round(d * 1000) / 1000;
          probeEngine = "afinfo";
        }
      }
      if (!sampleRate && rateM) sampleRate = Number(rateM[1]);
      if (!channels && chM) channels = Number(chM[1]);
      if (!bitrateKbps && bitM) bitrateKbps = Math.round(Number(bitM[1]) / 1000);
    } catch {
      // ignore
    }
  }

  if (options.includeWaveform && waveformPeaks.length === 0) {
    waveformPeaks = normalizeWaveformPeaks([], options.waveformBins);
  }

  const entry: ProbeCacheEntry = {
    key: cacheKey,
    durationSec,
    width,
    height,
    audioCodec,
    videoCodec,
    sampleRate,
    channels,
    bitrateKbps,
    fps,
    probeEngine,
    waveformPeaks,
  };

  while (probeCache.size >= MAX_PROBE_CACHE) {
    const oldest = probeCache.keys().next().value;
    if (!oldest) break;
    probeCache.delete(oldest);
  }
  probeCache.set(cacheKey, entry);
  return entry;
}

async function ensureTranscodedPlayablePath(input: {
  ffmpegBin: string;
  absPath: string;
  extension: string;
  mediaKind: "audio" | "video" | "unknown";
  videoCodec: string | null;
  audioCodec: string | null;
  mtimeMs: number;
  sizeBytes: number;
}): Promise<{ outPath: string | null; mimeType: string | null; fromCache: boolean }> {
  const outExt = input.mediaKind === "video" ? "mp4" : "m4a";
  const outMime = input.mediaKind === "video" ? "video/mp4" : "audio/mp4";
  const hash = crypto
    .createHash("sha256")
    .update(`${input.absPath}:${input.mtimeMs}:${input.sizeBytes}:v1`)
    .digest("hex")
    .slice(0, 24);
  const outPath = path.join(MEDIA_TRANSCODE_CACHE_ROOT, `${hash}.${outExt}`);

  try {
    const st = await fs.stat(outPath);
    if (st.isFile() && st.size > 0) {
      return { outPath, mimeType: outMime, fromCache: true };
    }
  } catch {
    // not cached yet
  }

  const inFlight = transcodeInFlight.get(hash);
  if (inFlight) {
    const resolved = await inFlight;
    return {
      outPath: resolved,
      mimeType: resolved ? outMime : null,
      fromCache: false,
    };
  }

  const job = (async (): Promise<string | null> => {
    await fs.mkdir(MEDIA_TRANSCODE_CACHE_ROOT, { recursive: true });
    const tmpOut = `${outPath}.part.${process.pid}.${outExt}`;
    const args: string[] = ["-y", "-v", "error", "-i", input.absPath];
    if (input.mediaKind === "video") {
      const vc = (input.videoCodec ?? "").toLowerCase();
      const canCopyVideo = vc === "h264" || vc === "vp9" || vc === "av1";
      args.push(
        ...(canCopyVideo
          ? ["-c:v", "copy"]
          : ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"]),
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-movflags",
        "+faststart",
      );
    } else {
      args.push("-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart");
    }
    args.push(tmpOut);

    try {
      await execCommand(input.ffmpegBin, args, { timeout: 60_000 });
      await fs.rename(tmpOut, outPath);
      totalTranscodes += 1;
      return outPath;
    } catch {
      await fs.rm(tmpOut, { force: true }).catch(() => {});
      return null;
    } finally {
      transcodeInFlight.delete(hash);
    }
  })();

  transcodeInFlight.set(hash, job);
  const resolved = await job;
  return {
    outPath: resolved,
    mimeType: resolved ? outMime : null,
    fromCache: false,
  };
}

async function discoverCompanionSubtitles(
  absMediaPath: string,
  port: number,
): Promise<MediaSubtitleTrack[]> {
  const dir = path.dirname(absMediaPath);
  const baseName = path.basename(absMediaPath);
  const stem = baseName.replace(/\.[^.]+$/, "");
  if (!stem) return [];

  let entries: fsSync.Dirent[] = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const tracks: MediaSubtitleTrack[] = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const lower = ent.name.toLowerCase();
    if (!lower.endsWith(".vtt") && !lower.endsWith(".srt")) continue;
    const subStem = ent.name.replace(/\.(?:vtt|srt)$/i, "");
    if (subStem !== stem && !subStem.startsWith(`${stem}.`)) continue;
    const fullPath = path.join(dir, ent.name);
    const isSrt = lower.endsWith(".srt");
    const suffixPart = subStem.length > stem.length ? subStem.slice(stem.length + 1) : "default";
    const tokenEntry = registerStreamToken(fullPath, "text/vtt; charset=utf-8", {
      isSrtSubtitle: isSrt,
    });
    tracks.push({
      id: tokenEntry.token.slice(0, 12),
      label: suffixPart === "default" ? "Subtitles" : suffixPart.toUpperCase(),
      language: suffixPart === "default" ? "en" : suffixPart.toLowerCase(),
      fileName: ent.name,
      trackUrl: `http://127.0.0.1:${port}/subtitles/${tokenEntry.token}/${encodeURIComponent(
        ent.name.replace(/\.srt$/i, ".vtt"),
      )}`,
    });
  }
  return tracks;
}

async function discoverSiblingMediaFiles(
  absMediaPath: string,
  workspaceRoot: string,
): Promise<MediaSiblingEntry[]> {
  const dir = path.dirname(absMediaPath);
  let entries: fsSync.Dirent[] = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const siblings: MediaSiblingEntry[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || ent.name.startsWith(".")) continue;
    const ext = path.extname(ent.name).toLowerCase().replace(/^\./, "");
    const kind = classifyMediaExtension(ext);
    if (!kind) continue;
    const full = path.join(dir, ent.name);
    const rel =
      workspaceRoot && full.startsWith(workspaceRoot)
        ? path.relative(workspaceRoot, full) || ent.name
        : full;
    siblings.push({
      fileName: ent.name,
      relativePath: rel,
      absolutePath: full,
      extension: ext,
      mediaKind: kind,
    });
    if (siblings.length >= 60) break;
  }
  siblings.sort((a, b) => a.fileName.localeCompare(b.fileName));
  return siblings;
}

export async function handleInspectMedia(
  input: RpcInput<typeof inspectMediaRpc>,
  context: PluginHandlerContext,
): Promise<InspectMediaResponse> {
  const startMs = Date.now();
  const rawTrimmed = input.path.trim();
  const workspaceRoot = await resolveWorkspaceDirectory(
    context,
    input.workspaceId,
    input.workspaceRoot,
  );

  // Fast path: stat direct absolute or workspace-relative paths before listing all workspaces.
  let resolvedPath = "";
  let metadata: Awaited<ReturnType<typeof resolveBestPath>>["metadata"] | null = null;
  if (rawTrimmed) {
    const directAbs = path.isAbsolute(rawTrimmed)
      ? path.normalize(rawTrimmed)
      : path.resolve(workspaceRoot, rawTrimmed);
    try {
      const st = await fs.stat(directAbs);
      if (st.isFile()) {
        const directRes = await resolveBestPath(directAbs, workspaceRoot, []);
        if (directRes.metadata.exists) {
          resolvedPath = directRes.resolvedPath;
          metadata = directRes.metadata;
        }
      }
    } catch {
      // Fall through to full multi-workspace scan
    }
  }

  if (!metadata || !metadata.exists) {
    const extraRoots = await listAllWorkspaceDirectories(context, workspaceRoot);
    const fullRes = await resolveBestPath(input.path, workspaceRoot, extraRoots);
    resolvedPath = fullRes.resolvedPath;
    metadata = fullRes.metadata;
  }
  const ext = metadata.extension.toLowerCase();
  const mediaKind = classifyMediaExtension(ext) ?? "unknown";
  const mimeType = inferMediaMimeType(ext);

  if (!metadata.exists || metadata.isDirectory) {
    return {
      ok: false,
      exists: false,
      absolutePath: resolvedPath,
      relativePath: metadata.relativePath,
      fileName: metadata.fileName,
      extension: ext,
      mediaKind,
      mimeType,
      sizeBytes: 0,
      sizeFormatted: "0 B",
      durationSec: null,
      durationFormatted: "0:00",
      width: null,
      height: null,
      audioCodec: null,
      videoCodec: null,
      sampleRate: null,
      channels: null,
      bitrateKbps: null,
      fps: null,
      streamUrl: null,
      directStreamUrl: null,
      transcoded: false,
      transcodeStatus: "unavailable",
      probeEngine: "extension",
      waveformPeaks: [],
      subtitles: [],
      siblingMedia: [],
      durationMs: Date.now() - startMs,
      error: metadata.error ?? `Media file not found: ${resolvedPath}`,
    };
  }

  let mtimeMs = 0;
  try {
    const st = await fs.stat(resolvedPath);
    mtimeMs = Math.round(st.mtimeMs);
  } catch {
    mtimeMs = 0;
  }

  const probe = await probeMediaMetadata(resolvedPath, ext, metadata.sizeBytes, mtimeMs, {
    includeWaveform: input.includeWaveform ?? mediaKind === "audio",
    waveformBins: input.waveformBins ?? 64,
  });

  const port = await ensureMediaStreamingServer();
  let directStreamUrl: string | null = null;
  let streamUrl: string | null = null;
  let transcoded = false;
  let transcodeStatus: "native" | "transcoded" | "cached" | "unavailable" = "native";

  if (port !== null) {
    const directToken = registerStreamToken(resolvedPath, mimeType);
    directStreamUrl = `http://127.0.0.1:${port}/media/${directToken.token}/${encodeURIComponent(
      metadata.fileName,
    )}`;
    streamUrl = directStreamUrl;

    const shouldTranscode =
      input.preparePlayable !== false &&
      needsFfmpegTranscode({
        extension: ext,
        videoCodec: probe.videoCodec,
        audioCodec: probe.audioCodec,
      });

    if (shouldTranscode) {
      const tools = resolveTools();
      if (tools.ffmpeg) {
        const res = await ensureTranscodedPlayablePath({
          ffmpegBin: tools.ffmpeg,
          absPath: resolvedPath,
          extension: ext,
          mediaKind,
          videoCodec: probe.videoCodec,
          audioCodec: probe.audioCodec,
          mtimeMs,
          sizeBytes: metadata.sizeBytes,
        });
        if (res.outPath && res.mimeType) {
          const transToken = registerStreamToken(res.outPath, res.mimeType);
          streamUrl = `http://127.0.0.1:${port}/media/${transToken.token}/${encodeURIComponent(
            path.basename(res.outPath),
          )}`;
          transcoded = true;
          transcodeStatus = res.fromCache ? "cached" : "transcoded";
        } else {
          transcodeStatus = "unavailable";
        }
      } else {
        transcodeStatus = "unavailable";
      }
    }
  } else {
    transcodeStatus = "unavailable";
  }

  const [subtitles, siblingMedia] = await Promise.all([
    port !== null ? discoverCompanionSubtitles(resolvedPath, port) : Promise.resolve([]),
    discoverSiblingMediaFiles(resolvedPath, workspaceRoot),
  ]);

  return {
    ok: true,
    exists: true,
    absolutePath: resolvedPath,
    relativePath: metadata.relativePath,
    fileName: metadata.fileName,
    extension: ext,
    mediaKind,
    mimeType,
    sizeBytes: metadata.sizeBytes,
    sizeFormatted: metadata.sizeFormatted,
    durationSec: probe.durationSec,
    durationFormatted: formatMediaDuration(probe.durationSec),
    width: probe.width,
    height: probe.height,
    audioCodec: probe.audioCodec,
    videoCodec: probe.videoCodec,
    sampleRate: probe.sampleRate,
    channels: probe.channels,
    bitrateKbps: probe.bitrateKbps,
    fps: probe.fps,
    streamUrl,
    directStreamUrl,
    transcoded,
    transcodeStatus,
    probeEngine: probe.probeEngine,
    waveformPeaks: probe.waveformPeaks,
    subtitles,
    siblingMedia,
    durationMs: Date.now() - startMs,
    error: null,
  };
}

export async function handleReadMediaChunk(
  input: RpcInput<typeof readMediaChunkRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof readMediaChunkRpc>> {
  const workspaceRoot = await resolveWorkspaceDirectory(
    context,
    input.workspaceId,
    input.workspaceRoot,
  );
  const extraRoots = await listAllWorkspaceDirectories(context, workspaceRoot);
  const { resolvedPath, metadata } = await resolveBestPath(input.path, workspaceRoot, extraRoots);
  const mimeType = inferMediaMimeType(metadata.extension);

  if (!metadata.exists || metadata.isDirectory) {
    return {
      ok: false,
      absolutePath: resolvedPath,
      mimeType,
      offset: 0,
      chunkLength: 0,
      totalBytes: 0,
      eof: true,
      base64: "",
      error: metadata.error ?? `Media file not found: ${resolvedPath}`,
    };
  }

  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(resolvedPath, "r");
    const st = await fh.stat();
    const totalBytes = st.size;
    const safeOffset = Math.max(0, Math.min(totalBytes, input.offset));
    const toRead = Math.max(0, Math.min(input.length, totalBytes - safeOffset));
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = toRead > 0 ? await fh.read(buf, 0, toRead, safeOffset) : { bytesRead: 0 };
    return {
      ok: true,
      absolutePath: resolvedPath,
      mimeType,
      offset: safeOffset,
      chunkLength: bytesRead,
      totalBytes,
      eof: safeOffset + bytesRead >= totalBytes,
      base64: buf.subarray(0, bytesRead).toString("base64"),
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      absolutePath: resolvedPath,
      mimeType,
      offset: input.offset,
      chunkLength: 0,
      totalBytes: metadata.sizeBytes,
      eof: true,
      base64: "",
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function computeTranscodeCacheStats(): Promise<{ count: number; bytes: number }> {
  let count = 0;
  let bytes = 0;
  try {
    const entries = await fs.readdir(MEDIA_TRANSCODE_CACHE_ROOT, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      try {
        const st = await fs.stat(path.join(MEDIA_TRANSCODE_CACHE_ROOT, ent.name));
        count += 1;
        bytes += st.size;
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore missing cache dir
  }
  return { count, bytes };
}

function runDeterministicSelfTestChecks() {
  const mimeOk =
    inferMediaMimeType("voice.mp3") === "audio/mpeg" &&
    inferMediaMimeType("clip.mov") === "video/quicktime" &&
    inferMediaMimeType("song.flac") === "audio/flac";
  const rangeOk =
    (() => {
      const r1 = parseByteRangeHeader("bytes=0-1023", 4096);
      const r2 = parseByteRangeHeader("bytes=-512", 4096);
      const r3 = parseByteRangeHeader("bytes=9999-10000", 4096);
      return (
        r1.kind === "partial" &&
        r1.start === 0 &&
        r1.end === 1023 &&
        r2.kind === "partial" &&
        r2.start === 3584 &&
        r3.kind === "unsatisfiable"
      );
    })();
  const durationOk =
    formatMediaDuration(75) === "1:15" && formatMediaDuration(3661) === "1:01:01";
  const peaks = normalizeWaveformPeaks([0, 0.25, 0.5, 1, 0.5, 0.25, 0], 16);
  const peaksOk = peaks.length === 16 && peaks.some((p) => p === 1);
  const vttOk = convertSrtToVtt("1\n00:00:01,000 --> 00:00:02,500\nHello").includes("00:00:01.000 --> 00:00:02.500");

  return [
    { name: "mime-types", ok: mimeOk, detail: "mp3/mov/flac resolved" },
    { name: "http-range-206", ok: rangeOk, detail: "partial/suffix/416 bounds" },
    { name: "duration-format", ok: durationOk, detail: "1:15 & 1:01:01" },
    { name: "waveform-peaks", ok: peaksOk, detail: `${peaks.length} normalized bins` },
    { name: "subtitle-srt-vtt", ok: vttOk, detail: "SRT comma -> VTT dot" },
  ];
}

export async function handleManageMediaPlayer(
  input: RpcInput<typeof manageMediaPlayerRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof manageMediaPlayerRpc>> {
  const startMs = Date.now();
  if (input.action === "clear_cache") {
    await fs.rm(MEDIA_TRANSCODE_CACHE_ROOT, { recursive: true, force: true }).catch(() => {});
  }

  const port = await ensureMediaStreamingServer();
  const tools = resolveTools();
  const cacheStats = await computeTranscodeCacheStats();

  let probeResult: InspectMediaResponse | undefined;
  let selfTestChecks: Array<{ name: string; ok: boolean; detail: string }> | undefined;

  if (input.action === "probe" && input.path?.trim()) {
    probeResult = await handleInspectMedia(
      {
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
        path: input.path.trim(),
        includeWaveform: true,
        preparePlayable: true,
      },
      context,
    );
  } else if (input.action === "self_test") {
    selfTestChecks = runDeterministicSelfTestChecks();
  }

  const ok =
    probeResult !== undefined
      ? probeResult.ok
      : selfTestChecks !== undefined
        ? selfTestChecks.every((c) => c.ok)
        : true;

  const message =
    input.action === "clear_cache"
      ? "Cleared transcoded media cache."
      : probeResult
        ? probeResult.ok
          ? `${probeResult.fileName} (${probeResult.mediaKind} · ${probeResult.durationFormatted} · ${probeResult.audioCodec ?? probeResult.videoCodec ?? probeResult.extension} · Range HTTP :${port ?? "off"})`
          : probeResult.error ?? "Media probe failed"
        : selfTestChecks
          ? `${selfTestChecks.filter((c) => c.ok).length}/${selfTestChecks.length} media self-tests passed`
          : `Stream server ${port !== null ? `:${port}` : "offline"} · ffmpeg=${tools.ffmpeg ? "ready" : "off"} · ffprobe=${tools.ffprobe ? "ready" : "off"} · ${SUPPORTED_MEDIA_EXTENSIONS.length} formats`;

  return {
    ok,
    action: input.action,
    streamServerReady: port !== null,
    streamPort: port,
    ffmpegAvailable: Boolean(tools.ffmpeg),
    ffprobeAvailable: Boolean(tools.ffprobe),
    afinfoAvailable: Boolean(tools.afinfo),
    ffmpegPath: tools.ffmpeg,
    ffprobePath: tools.ffprobe,
    supportedAudioCount: SUPPORTED_AUDIO_EXTENSIONS.length,
    supportedVideoCount: SUPPORTED_VIDEO_EXTENSIONS.length,
    supportedTotalCount: SUPPORTED_MEDIA_EXTENSIONS.length,
    activeTokensCount: tokenById.size,
    cacheDir: MEDIA_TRANSCODE_CACHE_ROOT,
    cacheFileCount: cacheStats.count,
    cacheBytesFormatted: formatBytes(cacheStats.bytes),
    transcodeCount: totalTranscodes,
    probeResult,
    selfTestChecks,
    message,
    durationMs: Date.now() - startMs,
  };
}
