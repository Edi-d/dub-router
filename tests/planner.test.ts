import { describe, expect, it } from "vitest";

import { estimateRoutingCost } from "../src/core/cost.js";
import { buildSyncIdempotencyKey, canRunLanguage } from "../src/core/idempotency.js";
import { parseSpeechRangesFromSilenceLog } from "../src/core/mux.js";
import { buildRoutePlan } from "../src/core/planner.js";
import { parseFrameRate } from "../src/core/probe.js";
import type { FrameAnalysis, VideoProbe } from "../src/types.js";

function makeProbe(overrides: Partial<VideoProbe> = {}): VideoProbe {
  return {
    filePath: "/tmp/ad.mp4",
    durationSec: 30,
    width: 3840,
    height: 2160,
    fps: 30,
    avgFps: 30,
    isVfr: false,
    videoCodec: "h264",
    audioCodec: "aac",
    hasAudio: true,
    pixFmt: "yuv420p",
    sizeBytes: 12_000_000,
    is4k: true,
    ...overrides,
  };
}

function makeFrames(
  durationSec: number,
  sampleFps: number,
  isTalking: (t: number) => boolean
): FrameAnalysis[] {
  const frames: FrameAnalysis[] = [];
  const total = Math.floor(durationSec * sampleFps);
  for (let i = 0; i < total; i++) {
    const timeSec = (i + 0.5) / sampleFps;
    const talking = isTalking(timeSec);
    frames.push({
      timeSec,
      faces: talking
        ? [{ x1: 900, y1: 300, x2: 1400, y2: 900, score: 0.94, areaRatio: 0.036 }]
        : [],
      hasQualifyingFace: talking,
      hasSpeech: true,
      isTalkingOnCamera: talking,
    });
  }
  return frames;
}

describe("buildRoutePlan", () => {
  it("routes 100% faceless 4K ads to dub_only with zero Sync calls and native 4K preserved", () => {
    const probe = makeProbe({ durationSec: 20 });
    const frames = makeFrames(20, 2, () => false);
    const plan = buildRoutePlan({
      probe,
      frames,
      speechRanges: [{ startSec: 0, endSec: 20 }],
    });

    expect(plan.route).toBe("dub_only");
    expect(plan.native4kPreserved).toBe(true);
    expect(plan.segments).toHaveLength(1);
    expect(plan.segments[0]?.lipsync).toBe(false);
    expect(plan.cost.lipsyncSeconds).toBe(0);
    expect(plan.cost.routedLipsyncUsd).toBe(0);
    expect(plan.cost.savingsPercent).toBeGreaterThan(75);
  });

  it("splits hybrid ads into contiguous b-roll and speaker segments, merging small gaps", () => {
    const probe = makeProbe({ durationSec: 30 });
    // Speaker from 8s..11s, brief 0.4s cutaway, then speaker 11.4s..15s -> should merge into one segment
    const frames = makeFrames(
      30,
      2,
      (t) => (t >= 8 && t <= 11) || (t >= 11.4 && t <= 15)
    );
    const plan = buildRoutePlan({
      probe,
      frames,
      speechRanges: [{ startSec: 0, endSec: 30 }],
      options: { mergeGapSec: 0.6, padSec: 0.1 },
    });

    expect(plan.route).toBe("hybrid");
    expect(plan.segments).toHaveLength(3);
    expect(plan.segments[0]?.lipsync).toBe(false);
    expect(plan.segments[1]?.lipsync).toBe(true);
    expect(plan.segments[2]?.lipsync).toBe(false);
    expect(plan.segments[0]?.startSec).toBe(0);
    expect(plan.segments[2]?.endSec).toBe(30);
    expect(plan.segments[1]?.primaryFaceBox).toEqual([900, 300, 1400, 900]);
    expect(plan.cost.savingsPercent).toBeGreaterThan(55);
  });

  it("ignores single-frame face blips shorter than minSpeakerSec", () => {
    const probe = makeProbe({ durationSec: 20 });
    const frames = makeFrames(20, 2, (t) => t >= 5.0 && t < 5.4);
    const plan = buildRoutePlan({
      probe,
      frames,
      speechRanges: [{ startSec: 0, endSec: 20 }],
      options: { minSpeakerSec: 0.6 },
    });

    expect(plan.route).toBe("dub_only");
    expect(plan.cost.lipsyncSeconds).toBe(0);
  });

  it("collapses to full_lipsync when speaker dominates the clip", () => {
    const probe = makeProbe({ durationSec: 20 });
    const frames = makeFrames(20, 2, (t) => t >= 0.5 && t <= 19.5);
    const plan = buildRoutePlan({
      probe,
      frames,
      speechRanges: [{ startSec: 0, endSec: 20 }],
    });

    expect(plan.route).toBe("full_lipsync");
    expect(plan.segments).toHaveLength(1);
    expect(plan.segments[0]?.lipsync).toBe(true);
    expect(plan.cost.lipsyncSeconds).toBe(20);
  });

  it("emits high-FPS and 4K-downscale warnings when applicable", () => {
    const probe = makeProbe({ durationSec: 20, fps: 60, avgFps: 60, is4k: true });
    const frames = makeFrames(20, 2, (t) => t >= 5 && t <= 12);
    const plan = buildRoutePlan({
      probe,
      frames,
      speechRanges: [{ startSec: 0, endSec: 20 }],
      options: { syncModel: "lipsync-2" },
    });

    expect(plan.native4kPreserved).toBe(false);
    expect(plan.warnings.some((w) => w.includes("60fps"))).toBe(true);
    expect(plan.warnings.some((w) => w.includes("512x512"))).toBe(true);
  });
});

describe("cost, probe, silence parsing, and idempotency", () => {
  it("computes accurate frame-based Sync pricing and ElevenLabs v2.5 pricing", () => {
    const cost = estimateRoutingCost({
      totalDurationSec: 60,
      lipsyncSeconds: 15,
      fps: 25,
      dubProvider: "elevenlabs",
      dubModel: "dubbing_v2.5",
      syncModel: "sync-3",
    });

    expect(cost.routedDubUsd).toBeCloseTo(2.2, 2);
    expect(cost.baselineLipsyncUsd).toBeCloseTo(7.995, 2);
    expect(cost.routedLipsyncUsd).toBeCloseTo(1.9988, 2);
    expect(cost.savingsPercent).toBeGreaterThan(55);
  });

  it("parses ffprobe rational frame rates safely", () => {
    expect(parseFrameRate("30000/1001")).toBe(29.97);
    expect(parseFrameRate("60/1")).toBe(60);
    expect(parseFrameRate("0/0")).toBe(0);
    expect(parseFrameRate(undefined)).toBe(0);
  });

  it("inverts ffmpeg silencedetect logs into speech ranges", () => {
    const log = [
      "[silencedetect @ 0x1] silence_start: 0",
      "[silencedetect @ 0x1] silence_end: 2.0 | silence_duration: 2.0",
      "[silencedetect @ 0x1] silence_start: 8.5",
      "[silencedetect @ 0x1] silence_end: 10.0 | silence_duration: 1.5",
    ].join("\n");

    const speech = parseSpeechRangesFromSilenceLog(log, 15);
    expect(speech).toEqual([
      { startSec: 2, endSec: 8.5 },
      { startSec: 10, endSec: 15 },
    ]);
  });

  it("blocks duplicate billable runs and produces valid Sync Idempotency-Key headers", () => {
    expect(
      canRunLanguage({
        language: "de",
        status: "processing",
        attempt: 1,
        updatedAt: "2026-12-17T00:00:00Z",
      }).allowed
    ).toBe(false);

    expect(
      canRunLanguage(
        {
          language: "de",
          status: "completed",
          attempt: 1,
          outputVideoPath: "/tmp/out.de.mp4",
          updatedAt: "2026-12-17T00:00:00Z",
        },
        { force: false }
      ).allowed
    ).toBe(false);

    expect(
      canRunLanguage(
        {
          language: "de",
          status: "completed",
          attempt: 1,
          outputVideoPath: "/tmp/out.de.mp4",
          updatedAt: "2026-12-17T00:00:00Z",
        },
        { force: true }
      ).allowed
    ).toBe(true);

    const key = buildSyncIdempotencyKey({
      sourceFingerprint: "abcdef1234567890abcdef12",
      language: "es-MX",
      syncModel: "sync-3",
      syncMode: "cut_off",
      segments: [
        { index: 0, startSec: 0, endSec: 5, durationSec: 5, kind: "broll", lipsync: false, faceConfidence: 0 },
        { index: 1, startSec: 5, endSec: 12, durationSec: 7, kind: "speaker", lipsync: true, faceConfidence: 0.92 },
      ],
    });
    expect(key.length).toBeLessThanOrEqual(128);
    expect(key).toMatch(/^[A-Za-z0-9._~-]+$/);
  });
});
