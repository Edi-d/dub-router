export { analyzeVideo, runRouter } from "./router.js";
export { probeVideo, assertFfmpegAvailable, parseFrameRate } from "./core/probe.js";
export { detectFrames, decodeYunetOutput, resolveDefaultModelPath } from "./core/detect.js";
export { buildRoutePlan } from "./core/planner.js";
export { estimateRoutingCost, PRICING_USD } from "./core/cost.js";
export {
  muxAudioOntoVideo,
  extractAudioToWav,
  normalizeVideoFps,
  detectSpeechRanges,
  parseSpeechRangesFromSilenceLog,
} from "./core/mux.js";
export {
  canRunLanguage,
  computeVideoFingerprint,
  buildSyncIdempotencyKey,
  loadRouterState,
  saveRouterState,
} from "./core/idempotency.js";
export { ElevenLabsDubbingClient } from "./providers/elevenlabs.js";
export { SyncLabsClient, buildSyncGeneratePayload } from "./providers/sync.js";
export { FalDubbingClient } from "./providers/fal.js";
export { formatRoutePlan } from "./cli-format.js";

export type * from "./types.js";
export type {
  ElevenLabsProjectResponse,
  ElevenLabsLanguageTarget,
  ElevenLabsClientConfig,
} from "./providers/elevenlabs.js";
export type {
  SyncGenerationRequest,
  SyncGenerationResponse,
  SyncGenerationSegment,
  SyncGenerationOptions,
  SyncActiveSpeaker,
  SyncAsset,
  SyncEstimateCostResponse,
  SyncClientConfig,
} from "./providers/sync.js";
export type { FalDubbingResult, FalQueueSubmitResponse } from "./providers/fal.js";
export type {
  JobStatus,
  LanguageJobRecord,
  SourceProjectState,
  RouterStateFile,
  RunGateDecision,
} from "./core/idempotency.js";
