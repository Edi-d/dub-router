import type {
  AnalyzeOptions,
  FrameAnalysis,
  RouteKind,
  RoutePlan,
  RoutedSegment,
  TimeRange,
  VideoProbe,
} from "../types.js";
import { estimateRoutingCost } from "./cost.js";

interface RawInterval {
  startSec: number;
  endSec: number;
}

/**
 * Pure, deterministic routing planner.
 * Takes sampled frame detections + video probe -> produces contiguous [0, duration]
 * segments, selects route (`dub_only` | `hybrid` | `full_lipsync`), and computes exact savings.
 */
export function buildRoutePlan(params: {
  probe: VideoProbe;
  frames: readonly FrameAnalysis[];
  speechRanges: readonly TimeRange[];
  options?: AnalyzeOptions;
}): RoutePlan {
  const { probe, frames, speechRanges } = params;
  const opts = params.options ?? {};

  const sampleFps = opts.sampleFps ?? 2;
  const stepSec = 1 / sampleFps;
  const mergeGapSec = opts.mergeGapSec ?? 0.6;
  const minSpeakerSec = opts.minSpeakerSec ?? 0.5;
  const padSec = opts.padSec ?? 0.15;
  const fullLipsyncThreshold = opts.fullLipsyncThreshold ?? 0.88;
  const duration = probe.durationSec;

  // 1. Collect raw talking-on-camera runs from sampled frames
  const rawTalking: RawInterval[] = [];
  let runStart: number | null = null;
  let runEnd: number | null = null;

  for (const f of frames) {
    if (f.isTalkingOnCamera) {
      const fStart = Math.max(0, f.timeSec - stepSec / 2);
      const fEnd = Math.min(duration, f.timeSec + stepSec / 2);
      if (runStart === null) {
        runStart = fStart;
        runEnd = fEnd;
      } else {
        runEnd = fEnd;
      }
    } else if (runStart !== null && runEnd !== null) {
      rawTalking.push({ startSec: runStart, endSec: runEnd });
      runStart = null;
      runEnd = null;
    }
  }
  if (runStart !== null && runEnd !== null) {
    rawTalking.push({ startSec: runStart, endSec: runEnd });
  }

  // 2. Merge adjacent talking runs separated by small gaps (e.g. speaker blinks/brief cutaways)
  const merged: RawInterval[] = [];
  for (const iv of rawTalking) {
    const prev = merged[merged.length - 1];
    if (prev && iv.startSec - prev.endSec <= mergeGapSec) {
      prev.endSec = Math.max(prev.endSec, iv.endSec);
    } else {
      merged.push({ ...iv });
    }
  }

  // 3. Filter micro-blips shorter than minSpeakerSec, then apply gentle edge padding & re-merge
  const filtered = merged.filter((iv) => iv.endSec - iv.startSec >= minSpeakerSec);
  const padded: RawInterval[] = [];
  for (const iv of filtered) {
    const startSec = Math.max(0, iv.startSec - padSec);
    const endSec = Math.min(duration, iv.endSec + padSec);
    const prev = padded[padded.length - 1];
    if (prev && startSec <= prev.endSec + 0.05) {
      prev.endSec = Math.max(prev.endSec, endSec);
    } else {
      padded.push({ startSec: round3(startSec), endSec: round3(endSec) });
    }
  }

  // 4. Build contiguous timeline covering [0, duration]
  const rawSegments: Array<{ startSec: number; endSec: number; lipsync: boolean }> = [];
  let cursor = 0;

  for (const spk of padded) {
    if (spk.startSec > cursor + 0.05) {
      rawSegments.push({ startSec: round3(cursor), endSec: round3(spk.startSec), lipsync: false });
    }
    const segStart = rawSegments.length > 0 ? rawSegments[rawSegments.length - 1]!.endSec : 0;
    const clampedStart = Math.max(segStart, spk.startSec);
    if (spk.endSec > clampedStart + 0.02) {
      rawSegments.push({ startSec: round3(clampedStart), endSec: round3(spk.endSec), lipsync: true });
    }
    cursor = Math.max(cursor, spk.endSec);
  }

  if (duration - cursor > 0.05 || rawSegments.length === 0) {
    const tailStart = rawSegments.length > 0 ? rawSegments[rawSegments.length - 1]!.endSec : 0;
    rawSegments.push({ startSec: round3(tailStart), endSec: round3(duration), lipsync: false });
  } else if (rawSegments.length > 0) {
    rawSegments[rawSegments.length - 1]!.endSec = round3(duration);
  }

  // 5. Enrich each segment with representative face confidence & bounding box
  const segments: RoutedSegment[] = rawSegments.map((seg, index) => {
    const inSeg = frames.filter((f) => f.timeSec >= seg.startSec && f.timeSec <= seg.endSec);
    let bestScore = 0;
    let bestBox: [number, number, number, number] | undefined;

    for (const f of inSeg) {
      for (const face of f.faces) {
        if (face.score > bestScore) {
          bestScore = face.score;
          bestBox = [face.x1, face.y1, face.x2, face.y2];
        }
      }
    }

    return {
      index,
      startSec: seg.startSec,
      endSec: seg.endSec,
      durationSec: round3(Math.max(0, seg.endSec - seg.startSec)),
      kind: seg.lipsync ? "speaker" : "broll",
      lipsync: seg.lipsync,
      faceConfidence: round3(bestScore),
      ...(seg.lipsync && bestBox ? { primaryFaceBox: bestBox } : {}),
    };
  });

  // 6. Decide route & collapse to full_lipsync if speaker dominates
  let lipsyncSeconds = segments
    .filter((s) => s.lipsync)
    .reduce((sum, s) => sum + s.durationSec, 0);

  const talkingRatio = duration > 0 ? round3(lipsyncSeconds / duration) : 0;

  let route: RouteKind;
  let finalSegments = segments;

  if (lipsyncSeconds <= 0) {
    route = "dub_only";
  } else if (talkingRatio >= fullLipsyncThreshold) {
    route = "full_lipsync";
    lipsyncSeconds = duration;
    const primaryFaceBox = segments.find((s) => s.primaryFaceBox)?.primaryFaceBox;
    const maxConf = Math.max(...segments.map((s) => s.faceConfidence), 0);
    finalSegments = [
      {
        index: 0,
        startSec: 0,
        endSec: round3(duration),
        durationSec: round3(duration),
        kind: "speaker",
        lipsync: true,
        faceConfidence: maxConf,
        ...(primaryFaceBox ? { primaryFaceBox } : {}),
      },
    ];
  } else {
    route = "hybrid";
  }

  const syncModel = opts.syncModel ?? "sync-3";
  const cost = estimateRoutingCost({
    totalDurationSec: duration,
    lipsyncSeconds,
    fps: probe.fps,
    dubProvider: opts.dubProvider,
    dubModel: opts.dubModel,
    syncModel,
    normalizeFps: opts.normalizeFps,
  });

  const native4kPreserved =
    probe.is4k && (route === "dub_only" || syncModel === "sync-3");

  const warnings: string[] = [];
  if (!probe.hasAudio) {
    warnings.push("Input video has no audio stream; dubbing providers require an audio track.");
  }
  if (route !== "dub_only" && cost.highFpsWarning) {
    const mult = Math.round((cost.effectiveFps / 25) * 10) / 10;
    warnings.push(
      `Source is ${cost.effectiveFps}fps (${mult}x more frames than 25fps). Sync bills per output frame; pass --normalize-fps 25 to cut frame spend further.`
    );
  }
  if (probe.isVfr && route !== "dub_only") {
    warnings.push(
      "Variable frame rate (VFR) detected. Consider --normalize-fps 25 or 30 for tighter lip-sync timing."
    );
  }
  if (probe.is4k && route !== "dub_only" && syncModel !== "sync-3") {
    warnings.push(
      `Source is 4K (${probe.width}x${probe.height}) but model "${syncModel}" renders faces at 512x512. Use --sync-model sync-3 for native 4K output.`
    );
  }

  return {
    route,
    probe,
    segments: finalSegments,
    speechRanges: [...speechRanges],
    talkingRatio,
    native4kPreserved,
    cost,
    warnings,
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
