import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";

import type { TimeRange } from "../types.js";

const execFileAsync = promisify(execFile);

/**
 * Replaces the audio track on a source video with zero video re-encoding (`-c:v copy`).
 * Keeps native 4K resolution, codec, HDR metadata, and frame rate 100% untouched.
 */
export async function muxAudioOntoVideo(params: {
  sourceVideoPath: string;
  dubbedAudioPath: string;
  outputVideoPath: string;
}): Promise<void> {
  await mkdir(dirname(params.outputVideoPath), { recursive: true });

  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-i",
      params.sourceVideoPath,
      "-i",
      params.dubbedAudioPath,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      "-shortest",
      params.outputVideoPath,
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );
}

/**
 * Converts a dubbed audio file (e.g. lossless FLAC from ElevenLabs Dubbing v2.5)
 * or dubbed MP4 into a clean WAV/M4A file for downstream Sync API consumption.
 */
export async function extractAudioToWav(params: {
  inputMediaPath: string;
  outputWavPath: string;
}): Promise<void> {
  await mkdir(dirname(params.outputWavPath), { recursive: true });

  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-i",
      params.inputMediaPath,
      "-vn",
      "-acodec",
      "pcm_s16le",
      "-ar",
      "44100",
      "-ac",
      "2",
      params.outputWavPath,
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );
}

/**
 * Optionally normalizes high-FPS / VFR video to CFR (e.g. 25fps or 30fps)
 * before sending to frame-billed lip-sync models.
 */
export async function normalizeVideoFps(params: {
  inputVideoPath: string;
  outputVideoPath: string;
  targetFps: number;
}): Promise<void> {
  await mkdir(dirname(params.outputVideoPath), { recursive: true });

  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-i",
      params.inputVideoPath,
      "-vf",
      `fps=${params.targetFps}`,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "16",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "copy",
      "-movflags",
      "+faststart",
      params.outputVideoPath,
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );
}

/**
 * Parses `ffmpeg silencedetect` stderr output into active speech (non-silent) intervals.
 */
export function parseSpeechRangesFromSilenceLog(
  stderr: string,
  totalDurationSec: number
): TimeRange[] {
  const silences: TimeRange[] = [];
  let openStart: number | null = null;

  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = line.match(/silence_start:\s*([-0-9.]+)/);
    if (startMatch) {
      const t = Math.max(0, Number(startMatch[1]));
      if (Number.isFinite(t)) openStart = t;
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([-0-9.]+)/);
    if (endMatch) {
      const end = Math.min(totalDurationSec, Math.max(0, Number(endMatch[1])));
      if (Number.isFinite(end)) {
        const start = openStart ?? 0;
        if (end > start) {
          silences.push({ startSec: start, endSec: end });
        }
        openStart = null;
      }
    }
  }

  if (openStart !== null && totalDurationSec > openStart) {
    silences.push({ startSec: openStart, endSec: totalDurationSec });
  }

  if (silences.length === 0) {
    return totalDurationSec > 0 ? [{ startSec: 0, endSec: totalDurationSec }] : [];
  }

  silences.sort((a, b) => a.startSec - b.startSec);

  const speech: TimeRange[] = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.startSec > cursor + 0.02) {
      speech.push({
        startSec: round3(cursor),
        endSec: round3(s.startSec),
      });
    }
    cursor = Math.max(cursor, s.endSec);
  }
  if (totalDurationSec > cursor + 0.02) {
    speech.push({
      startSec: round3(cursor),
      endSec: round3(totalDurationSec),
    });
  }

  return speech;
}

/**
 * Detects active non-silent speech intervals in a video using ffmpeg's built-in
 * `silencedetect` filter (zero external ML model needed).
 */
export async function detectSpeechRanges(params: {
  filePath: string;
  durationSec: number;
  silenceDb?: number;
  minSilenceSec?: number;
}): Promise<TimeRange[]> {
  const silenceDb = params.silenceDb ?? -35;
  const minSilenceSec = params.minSilenceSec ?? 0.35;

  const { stderr } = await execFileAsync(
    "ffmpeg",
    [
      "-hide_banner",
      "-i",
      params.filePath,
      "-vn",
      "-af",
      `silencedetect=noise=${silenceDb}dB:d=${minSilenceSec}`,
      "-f",
      "null",
      "-",
    ],
    { maxBuffer: 10 * 1024 * 1024 }
  );

  return parseSpeechRangesFromSilenceLog(stderr, params.durationSec);
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
