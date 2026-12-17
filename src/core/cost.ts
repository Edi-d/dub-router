import type {
  CostEstimate,
  DubProviderKind,
  ElevenLabsDubModel,
  SyncModel,
} from "../types.js";

/**
 * Verified December 2026 API list pricing (USD).
 * - ElevenLabs Dubbing API: $2.20/min for dubbing_v2.5 & dubbing_v2, $0.50/min for dubbing_v1 (no watermark).
 * - fal-ai/elevenlabs/dubbing: $0.60/min (billed per started minute on fal's model page).
 * - Sync Labs: billed per output frame (Hobbyist/Creator usage-billing list rates):
 *     sync-3:        $0.00533 / frame ($0.13325 / sec @ 25fps, 4K native)
 *     lipsync-2-pro: $0.00333 / frame ($0.08325 / sec @ 25fps)
 *     lipsync-2:     $0.00200 / frame ($0.05000 / sec @ 25fps)
 */
export const PRICING_USD = {
  elevenlabsPerSecond: {
    "dubbing_v2.5": 2.2 / 60,
    dubbing_v2: 2.2 / 60,
    dubbing_v1: 0.5 / 60,
  } satisfies Record<ElevenLabsDubModel, number>,
  falDubbingPerMinute: 0.6,
  syncPerFrame: {
    "sync-3": 0.00533,
    "lipsync-2-pro": 0.00333,
    "lipsync-2": 0.002,
  } satisfies Record<SyncModel, number>,
} as const;

export function estimateRoutingCost(params: {
  totalDurationSec: number;
  lipsyncSeconds: number;
  fps: number;
  dubProvider?: DubProviderKind;
  dubModel?: ElevenLabsDubModel;
  syncModel?: SyncModel;
  normalizeFps?: number;
}): CostEstimate {
  const dubProvider = params.dubProvider ?? "elevenlabs";
  const dubModel = params.dubModel ?? "dubbing_v2.5";
  const syncModel = params.syncModel ?? "sync-3";
  const effectiveFps =
    params.normalizeFps && params.normalizeFps > 0 ? params.normalizeFps : params.fps;

  const totalSec = Math.max(0, params.totalDurationSec);
  const lipsyncSec = Math.max(0, Math.min(totalSec, params.lipsyncSeconds));
  const skippedSec = Math.max(0, totalSec - lipsyncSec);

  const dubUsd =
    dubProvider === "fal"
      ? totalSec > 0
        ? Math.ceil(totalSec / 60) * PRICING_USD.falDubbingPerMinute
        : 0
      : totalSec * PRICING_USD.elevenlabsPerSecond[dubModel];

  const syncRatePerSec = PRICING_USD.syncPerFrame[syncModel] * effectiveFps;

  const baselineLipsyncUsd = totalSec * syncRatePerSec;
  const baselineTotalUsd = dubUsd + baselineLipsyncUsd;

  const routedLipsyncUsd = lipsyncSec * syncRatePerSec;
  const routedTotalUsd = dubUsd + routedLipsyncUsd;

  const savingsUsd = Math.max(0, baselineTotalUsd - routedTotalUsd);
  const savingsPercent =
    baselineTotalUsd > 0 ? Math.round((savingsUsd / baselineTotalUsd) * 1000) / 10 : 0;

  return {
    dubProvider,
    dubModel: dubProvider === "fal" ? "fal-ai/elevenlabs/dubbing" : dubModel,
    syncModel,
    effectiveFps: round2(effectiveFps),
    baselineTotalUsd: round4(baselineTotalUsd),
    baselineLipsyncUsd: round4(baselineLipsyncUsd),
    routedTotalUsd: round4(routedTotalUsd),
    routedDubUsd: round4(dubUsd),
    routedLipsyncUsd: round4(routedLipsyncUsd),
    savingsUsd: round4(savingsUsd),
    savingsPercent,
    lipsyncSeconds: round3(lipsyncSec),
    skippedSeconds: round3(skippedSec),
    highFpsWarning: effectiveFps > 30.5,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
