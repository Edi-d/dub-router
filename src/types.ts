export type RouteKind = "dub_only" | "hybrid" | "full_lipsync";

export type DubProviderKind = "elevenlabs" | "fal";

export type ElevenLabsDubModel = "dubbing_v2.5" | "dubbing_v2" | "dubbing_v1";

export type SyncModel = "sync-3" | "lipsync-2-pro" | "lipsync-2";

export type SyncMode = "cut_off" | "trim" | "bounce" | "loop" | "silence" | "remap";

export type SegmentKind = "broll" | "speaker";

export interface VideoProbe {
  filePath: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  avgFps: number;
  isVfr: boolean;
  videoCodec: string;
  audioCodec: string | null;
  hasAudio: boolean;
  pixFmt: string | null;
  sizeBytes: number;
  is4k: boolean;
}

export interface FaceBox {
  /** Pixel coordinates [x1, y1, x2, y2] in the original video resolution. */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  score: number;
  /** Fraction of total frame area occupied by this face (0..1). */
  areaRatio: number;
}

export interface FrameAnalysis {
  timeSec: number;
  faces: FaceBox[];
  hasQualifyingFace: boolean;
  hasSpeech: boolean;
  isTalkingOnCamera: boolean;
}

export interface TimeRange {
  startSec: number;
  endSec: number;
}

export interface RoutedSegment {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  kind: SegmentKind;
  lipsync: boolean;
  faceConfidence: number;
  /** Representative bounding box [x1, y1, x2, y2] for speaker segments (in source pixels). */
  primaryFaceBox?: [number, number, number, number];
}

export interface CostEstimate {
  dubProvider: DubProviderKind;
  dubModel: ElevenLabsDubModel | "fal-ai/elevenlabs/dubbing";
  syncModel: SyncModel;
  effectiveFps: number;
  /** Cost if 100% of the video were sent through Sync lip-sync (+ dubbing). */
  baselineTotalUsd: number;
  baselineLipsyncUsd: number;
  /** Actual projected cost with dual-branch routing. */
  routedTotalUsd: number;
  routedDubUsd: number;
  routedLipsyncUsd: number;
  savingsUsd: number;
  /** Percentage saved vs baseline (0..100). */
  savingsPercent: number;
  /** Billable seconds routed to Sync lip-sync vs skipped. */
  lipsyncSeconds: number;
  skippedSeconds: number;
  highFpsWarning: boolean;
}

export interface RoutePlan {
  route: RouteKind;
  probe: VideoProbe;
  segments: RoutedSegment[];
  speechRanges: TimeRange[];
  talkingRatio: number;
  native4kPreserved: boolean;
  cost: CostEstimate;
  warnings: string[];
}

export interface AnalyzeOptions {
  /** Frame sampling rate in frames per second (default: 2). */
  sampleFps?: number;
  /** Minimum YuNet confidence score to count a face (default: 0.6). */
  minFaceScore?: number;
  /** Minimum fraction of frame area for a face to qualify for lip-sync (default: 0.012 = 1.2%). */
  minFaceAreaRatio?: number;
  /** Merge two speaker segments separated by less than this gap in seconds (default: 0.6). */
  mergeGapSec?: number;
  /** Ignore speaker blips shorter than this duration in seconds (default: 0.5). */
  minSpeakerSec?: number;
  /** Padding added before/after each speaker segment in seconds (default: 0.15). */
  padSec?: number;
  /** Silence threshold in dB for speech detection (default: -35). */
  silenceDb?: number;
  /** Minimum silence duration in seconds to split speech (default: 0.35). */
  minSilenceSec?: number;
  /** Threshold above which route switches from hybrid to full_lipsync (default: 0.88). */
  fullLipsyncThreshold?: number;
  /** Skip audio speech gating and route purely by face detection (default: false). */
  ignoreAudioVad?: boolean;
  /** Custom path to YuNet ONNX model. */
  modelPath?: string;
  /** Dubbing provider used for cost estimation (default: "elevenlabs"). */
  dubProvider?: DubProviderKind;
  /** ElevenLabs dubbing model (default: "dubbing_v2.5"). */
  dubModel?: ElevenLabsDubModel;
  /** Sync Labs model (default: "sync-3"). */
  syncModel?: SyncModel;
  /** Optional target FPS for cost estimation / normalization. */
  normalizeFps?: number;
}

export interface RunOptions extends AnalyzeOptions {
  /** Target BCP-47 language code(s), e.g. "de" or ["de", "es", "fr"]. */
  targetLanguages: string[];
  /** Optional source BCP-47 language code (omit for auto-detect). */
  sourceLanguage?: string;
  /** Optional brand/product keyterms passed to ElevenLabs Dubbing v2.5. */
  keyterms?: string[];
  /** Directory to write localized outputs and state cache (default: "./out"). */
  outDir?: string;
  /** Sync mode for duration mismatches (default: "cut_off"). */
  syncMode?: SyncMode;
  /** Override API keys instead of reading environment variables. */
  elevenlabsApiKey?: string;
  syncApiKey?: string;
  falApiKey?: string;
  /** Optional public URL for the source video (skips uploading local video to Sync/fal). */
  sourceUrl?: string;
  /** Optional reusable ElevenLabs project_id to avoid re-paying project creation charge. */
  elevenlabsProjectId?: string;
  /** Force re-running even if a completed output already exists in local state. */
  force?: boolean;
  /** Download VTT subtitles alongside output video when available (default: true). */
  downloadSubtitles?: boolean;
  /** Progress callback for CLI / app integrations. */
  onProgress?: (event: ProgressEvent) => void;
}

export interface ProgressEvent {
  stage: "probe" | "detect" | "plan" | "dub" | "upload" | "sync" | "mux" | "done";
  language?: string;
  message: string;
}

export interface LanguageOutput {
  language: string;
  route: RouteKind;
  outputVideoPath: string;
  dubbedAudioPath: string;
  subtitlesPath?: string;
  elevenlabsProjectId?: string;
  elevenlabsLanguageId?: string;
  syncGenerationId?: string;
  reusedCachedOutput: boolean;
}

export interface RunResult {
  plan: RoutePlan;
  outputs: LanguageOutput[];
  stateFilePath: string;
}
