import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";

import type { VideoProbe } from "../types.js";

const execFileAsync = promisify(execFile);

export class DependencyMissingError extends Error {
  constructor(binary: string) {
    super(
      `Required binary "${binary}" was not found in PATH. ` +
        `Install FFmpeg (macOS: "brew install ffmpeg", Ubuntu/Debian: "sudo apt install ffmpeg") and retry.`
    );
    this.name = "DependencyMissingError";
  }
}

export async function assertFfmpegAvailable(): Promise<void> {
  for (const bin of ["ffmpeg", "ffprobe"] as const) {
    try {
      await execFileAsync(bin, ["-version"], { timeout: 5_000 });
    } catch {
      throw new DependencyMissingError(bin);
    }
  }
}

export function parseFrameRate(raw: string | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "0/0") return 0;
  const parts = trimmed.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 1000) / 1000;
    }
    return 0;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) / 1000 : 0;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  pix_fmt?: string;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    size?: string;
  };
}

export async function probeVideo(filePath: string): Promise<VideoProbe> {
  await assertFfmpegAvailable();

  const fileStat = await stat(filePath);
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );

  const parsed = JSON.parse(stdout) as FfprobeOutput;
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  if (!video || !video.width || !video.height) {
    throw new Error(`No valid video stream found in "${filePath}".`);
  }

  const audio = streams.find((s) => s.codec_type === "audio");
  const rawDuration = Number(parsed.format?.duration ?? video.duration ?? 0);
  if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
    throw new Error(`Could not determine duration for "${filePath}".`);
  }

  const rFps = parseFrameRate(video.r_frame_rate);
  const avgFps = parseFrameRate(video.avg_frame_rate);
  const fps = avgFps > 0 ? avgFps : rFps > 0 ? rFps : 25;
  const isVfr = rFps > 0 && avgFps > 0 && Math.abs(rFps - avgFps) / Math.max(rFps, avgFps) > 0.05;

  const width = video.width;
  const height = video.height;
  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);

  return {
    filePath,
    durationSec: Math.round(rawDuration * 1000) / 1000,
    width,
    height,
    fps,
    avgFps: avgFps || fps,
    isVfr,
    videoCodec: video.codec_name ?? "unknown",
    audioCodec: audio?.codec_name ?? null,
    hasAudio: Boolean(audio),
    pixFmt: video.pix_fmt ?? null,
    sizeBytes: fileStat.size,
    is4k: longEdge >= 3840 || shortEdge >= 2160,
  };
}
