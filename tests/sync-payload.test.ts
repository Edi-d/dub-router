import { describe, expect, it } from "vitest";

import { buildSyncGeneratePayload } from "../src/providers/sync.js";
import type { RoutedSegment } from "../src/types.js";

describe("buildSyncGeneratePayload (Sync API v2 spec compliance)", () => {
  const hybridSegments: RoutedSegment[] = [
    { index: 0, startSec: 0, endSec: 6, durationSec: 6, kind: "broll", lipsync: false, faceConfidence: 0 },
    { index: 1, startSec: 6, endSec: 11.5, durationSec: 5.5, kind: "speaker", lipsync: true, faceConfidence: 0.93 },
    { index: 2, startSec: 11.5, endSec: 20, durationSec: 8.5, kind: "broll", lipsync: false, faceConfidence: 0 },
  ];

  it("uses top-level segments with lipsync:false on B-roll and outputAudio refId", () => {
    const payload = buildSyncGeneratePayload({
      video: { assetId: "asset_vid_1" },
      audio: { assetId: "asset_aud_1" },
      model: "sync-3",
      syncMode: "cut_off",
      segments: hybridSegments,
      outputFileName: "campaign-01.de",
    });

    expect(payload.model).toBe("sync-3");
    expect(payload.outputFileName).toBe("campaign-01_de");
    expect(payload.outputAudio).toEqual({ refId: "a0" });
    expect(payload.segments).toEqual([
      { startTime: 0, endTime: 6, lipsync: false },
      {
        startTime: 6,
        endTime: 11.5,
        lipsync: true,
        audioInput: { refId: "a0", startTime: 6, endTime: 11.5 },
      },
      { startTime: 11.5, endTime: 20, lipsync: false },
    ]);

    // Ensure zero deprecated or sync-3-incompatible fields exist
    const raw = JSON.stringify(payload);
    expect(raw).not.toContain("segments_secs");
    expect(raw).not.toContain("segments_frames");
    expect(raw).not.toContain("output_resolution");
    expect(raw).not.toContain("reasoning_enabled");
    expect(raw).not.toContain("temperature");
    expect(raw).not.toContain("occlusion_detection_enabled");
  });

  it("omits segments and outputAudio for full_lipsync runs", () => {
    const payload = buildSyncGeneratePayload({
      video: { url: "https://example.com/talk.mp4" },
      audio: { url: "https://example.com/talk.de.wav" },
      model: "lipsync-2-pro",
      segments: [
        { index: 0, startSec: 0, endSec: 15, durationSec: 15, kind: "speaker", lipsync: true, faceConfidence: 0.95 },
      ],
    });

    expect(payload.segments).toBeUndefined();
    expect(payload.outputAudio).toBeUndefined();
    expect(payload.input).toEqual([
      { type: "video", refId: "v0", url: "https://example.com/talk.mp4" },
      { type: "audio", refId: "a0", url: "https://example.com/talk.de.wav" },
    ]);
  });

  it("rejects timelines exceeding Sync v2's 100-segment limit", () => {
    const tooMany: RoutedSegment[] = Array.from({ length: 101 }, (_, i) => ({
      index: i,
      startSec: i,
      endSec: i + 1,
      durationSec: 1,
      kind: i % 2 === 0 ? "broll" : "speaker",
      lipsync: i % 2 === 1,
      faceConfidence: i % 2 === 1 ? 0.9 : 0,
    }));

    expect(() =>
      buildSyncGeneratePayload({
        video: { assetId: "v1" },
        audio: { assetId: "a1" },
        model: "sync-3",
        segments: tooMany,
      })
    ).toThrow(/at most 100 segments/i);
  });
});
