import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import type { RoutedSegment, SyncMode, SyncModel } from "../types.js";

const DEFAULT_BASE_URL = "https://api.sync.so";

export interface SyncVideoInput {
  type: "video";
  url?: string;
  assetId?: string;
  refId?: string;
}

export interface SyncAudioInput {
  type: "audio";
  url?: string;
  assetId?: string;
  refId?: string;
}

export interface SyncActiveSpeaker {
  auto_detect?: boolean;
  v3?: boolean;
  frame_number?: number;
  coordinates?: [number, number];
  bounding_boxes?: Array<[number, number, number, number] | null | []>;
  bounding_boxes_url?: string;
  face_image?: string;
}

export interface SyncGenerationOptions {
  sync_mode?: SyncMode;
  temperature?: number;
  active_speaker_detection?: SyncActiveSpeaker;
  reasoning_enabled?: boolean;
  occlusion_detection_enabled?: boolean;
}

export interface SyncGenerationSegment {
  startTime: number;
  endTime: number;
  lipsync: boolean;
  audioInput?: {
    refId: string;
    startTime?: number;
    endTime?: number;
  };
  optionsOverride?: {
    sync_mode?: SyncMode;
    active_speaker_detection?: SyncActiveSpeaker;
  };
}

export interface SyncGenerationRequest {
  input: Array<SyncVideoInput | SyncAudioInput>;
  model: SyncModel;
  options?: SyncGenerationOptions;
  segments?: SyncGenerationSegment[];
  outputAudio?: { refId: string };
  outputFileName?: string;
  webhookUrl?: string;
}

export type SyncGenerationStatus =
  | "PENDING"
  | "PROCESSING"
  | "COMPLETED"
  | "NO_OP"
  | "FAILED"
  | "REJECTED";

export interface SyncGenerationResponse {
  id: string;
  status: SyncGenerationStatus;
  model: SyncModel;
  createdAt: string;
  finishedAt: string | null;
  outputUrl?: string;
  outputDuration?: number;
  error?: string;
  errorCode?: string;
  warnings?: Array<{ code: string; message: string }>;
  progress?: {
    stage: string;
    percent?: number;
  };
}

export interface SyncAsset {
  id: string;
  type: "VIDEO" | "AUDIO" | "IMAGE";
  name?: string;
  url?: string;
}

export interface SyncEstimateCostResponse {
  estimatedFrameCount: number;
  estimatedGenerationCost: number;
  estimatedCredits: number | null;
}

/**
 * Builds a clean, spec-compliant Sync API v2 payload (zero deprecated fields).
 * - For `sync-3`, omits `temperature`, `reasoning_enabled`, and `occlusion_detection_enabled`
 *   (sync-3 handles expressiveness & occlusions automatically and rejects `reasoning_enabled: true`).
 * - For hybrid timelines, uses top-level `segments` (`lipsync: false` on B-roll = unbilled)
 *   paired with `outputAudio: { refId: "a0" }` so one continuous dubbed track plays across the whole video.
 */
export function buildSyncGeneratePayload(params: {
  video: { assetId?: string; url?: string };
  audio: { assetId?: string; url?: string };
  model: SyncModel;
  syncMode?: SyncMode;
  segments?: readonly RoutedSegment[];
  outputFileName?: string;
  webhookUrl?: string;
}): SyncGenerationRequest {
  const videoInput: SyncVideoInput = {
    type: "video",
    refId: "v0",
    ...(params.video.assetId ? { assetId: params.video.assetId } : { url: params.video.url }),
  };

  const audioInput: SyncAudioInput = {
    type: "audio",
    refId: "a0",
    ...(params.audio.assetId ? { assetId: params.audio.assetId } : { url: params.audio.url }),
  };

  const options: SyncGenerationOptions = {
    sync_mode: params.syncMode ?? "cut_off",
    active_speaker_detection: { auto_detect: true },
  };

  const payload: SyncGenerationRequest = {
    input: [videoInput, audioInput],
    model: params.model,
    options,
  };

  if (params.outputFileName) {
    payload.outputFileName = params.outputFileName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 255);
  }
  if (params.webhookUrl) {
    payload.webhookUrl = params.webhookUrl;
  }

  // Only send top-level segments when there is at least one non-lipsynced (B-roll) span
  const hasBroll = params.segments?.some((s) => !s.lipsync) ?? false;
  if (params.segments && params.segments.length > 0 && hasBroll) {
    if (params.segments.length > 100) {
      throw new Error(
        `Sync API v2 allows at most 100 segments (got ${params.segments.length}). Increase --merge-gap to consolidate.`
      );
    }
    payload.outputAudio = { refId: "a0" };
    payload.segments = params.segments.map((seg): SyncGenerationSegment => {
      if (!seg.lipsync) {
        return {
          startTime: seg.startSec,
          endTime: seg.endSec,
          lipsync: false,
        };
      }
      return {
        startTime: seg.startSec,
        endTime: seg.endSec,
        lipsync: true,
        audioInput: {
          refId: "a0",
          startTime: seg.startSec,
          endTime: seg.endSec,
        },
      };
    });
  }

  return payload;
}

export interface SyncClientConfig {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export class SyncLabsClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: SyncClientConfig) {
    if (!config.apiKey) {
      throw new Error("SYNC_API_KEY is required for Sync Labs API v2.");
    }
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = config.timeoutMs ?? 20 * 60_000;
  }

  /**
   * 3-step Sync asset upload (presign -> raw PUT -> register). Supports files up to 5 GiB
   * and returns a reusable `assetId` that can be shared across target languages.
   */
  async uploadAsset(params: {
    filePath: string;
    type: "VIDEO" | "AUDIO";
    name?: string;
  }): Promise<SyncAsset> {
    const bytes = await readFile(params.filePath);
    const fileName = basename(params.filePath);
    const contentType = guessAssetMime(fileName, params.type);

    // Step 1: Request presigned upload URL
    const presignRes = await fetch(`${this.baseUrl}/v2/assets/upload`, {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fileName,
        contentType,
        size: bytes.byteLength,
      }),
    });
    const presign = await parseSyncJson<{ uploadUrl: string; url: string; expiresIn: number }>(
      presignRes,
      "POST /v2/assets/upload"
    );

    // Step 2: PUT raw bytes to presigned URL (NO x-api-key header!)
    const putRes = await fetch(presign.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: bytes,
    });
    if (!putRes.ok) {
      throw new Error(`Sync asset PUT upload failed (${putRes.status}): ${putRes.statusText}`);
    }

    // Step 3: Register asset
    const regRes = await fetch(`${this.baseUrl}/v2/assets`, {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url: presign.url,
        type: params.type,
        name: params.name ?? fileName,
      }),
    });
    return parseSyncJson<SyncAsset>(regRes, "POST /v2/assets");
  }

  /**
   * POST /v2/generate with optional `Idempotency-Key` header.
   * Handles 200 idempotent replays and `generationId` recovery transparently.
   */
  async createGeneration(
    payload: SyncGenerationRequest,
    idempotencyKey?: string
  ): Promise<{ generation: SyncGenerationResponse; replayed: boolean }> {
    const headers: Record<string, string> = {
      "x-api-key": this.apiKey,
      "Content-Type": "application/json",
    };
    if (idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    const res = await fetch(`${this.baseUrl}/v2/generate`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      // Recover gracefully when Sync reports an existing generationId on duplicate submission
      const recoveredId =
        typeof parsed.generationId === "string" ? parsed.generationId : undefined;
      if (recoveredId) {
        const existing = await this.getGeneration(recoveredId);
        return { generation: existing, replayed: true };
      }
      const code = typeof parsed.errorCode === "string" ? ` [${parsed.errorCode}]` : "";
      const msg =
        typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed.error === "string"
            ? parsed.error
            : text.slice(0, 300);
      throw new Error(`Sync POST /v2/generate failed (${res.status})${code}: ${msg}`);
    }

    const replayed = res.headers.get("Idempotency-Replayed") === "true";
    return { generation: parsed as unknown as SyncGenerationResponse, replayed };
  }

  async getGeneration(
    id: string,
    opts: { wait?: boolean; timeoutSec?: number; includeProgress?: boolean } = {}
  ): Promise<SyncGenerationResponse> {
    const qs = new URLSearchParams();
    if (opts.wait) {
      qs.set("wait", "true");
      if (opts.timeoutSec) qs.set("timeout", String(Math.max(1, Math.min(10, opts.timeoutSec))));
    } else if (opts.includeProgress) {
      qs.set("include", "progress");
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await fetch(
      `${this.baseUrl}/v2/generate/${encodeURIComponent(id)}${suffix}`,
      { headers: { "x-api-key": this.apiKey } }
    );
    return parseSyncJson<SyncGenerationResponse>(res, "GET /v2/generate/:id");
  }

  async waitForCompletion(
    id: string,
    onPoll?: (gen: SyncGenerationResponse) => void
  ): Promise<SyncGenerationResponse> {
    const deadline = Date.now() + this.timeoutMs;
    while (true) {
      const gen = await this.getGeneration(id, { wait: true, timeoutSec: 10 });
      onPoll?.(gen);
      if (gen.status === "COMPLETED" || gen.status === "NO_OP") {
        if (!gen.outputUrl) {
          throw new Error(`Sync generation ${id} finished with status ${gen.status} but no outputUrl.`);
        }
        return gen;
      }
      if (gen.status === "FAILED" || gen.status === "REJECTED") {
        const code = gen.errorCode ? ` [${gen.errorCode}]` : "";
        throw new Error(`Sync generation ${id} ${gen.status}${code}: ${gen.error ?? "unknown error"}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for Sync generation ${id}.`);
      }
      await sleep(2_000);
    }
  }

  /**
   * POST /v2/generations/estimate — live organization-aware cost estimate (no media fetched).
   */
  async estimateCost(params: {
    model: SyncModel;
    durationSec: number;
    fps?: number;
  }): Promise<SyncEstimateCostResponse> {
    const res = await fetch(`${this.baseUrl}/v2/generations/estimate`, {
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: params.model,
        duration: params.durationSec,
        ...(params.fps ? { fps: params.fps } : {}),
      }),
    });
    return parseSyncJson<SyncEstimateCostResponse>(res, "POST /v2/generations/estimate");
  }
}

async function parseSyncJson<T>(res: Response, label: string): Promise<T> {
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const obj = parsed as Record<string, unknown>;
    const code = typeof obj.errorCode === "string" ? ` [${obj.errorCode}]` : "";
    const msg =
      typeof obj.message === "string"
        ? obj.message
        : typeof obj.error === "string"
          ? obj.error
          : text.slice(0, 300);
    throw new Error(`Sync ${label} failed (${res.status})${code}: ${msg}`);
  }
  return parsed as T;
}

function guessAssetMime(fileName: string, type: "VIDEO" | "AUDIO"): string {
  const lower = fileName.toLowerCase();
  if (type === "AUDIO") {
    if (lower.endsWith(".flac")) return "audio/flac";
    if (lower.endsWith(".wav")) return "audio/wav";
    if (lower.endsWith(".mp3")) return "audio/mpeg";
    if (lower.endsWith(".m4a")) return "audio/mp4";
    return "audio/wav";
  }
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".webm")) return "video/webm";
  return "video/mp4";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
