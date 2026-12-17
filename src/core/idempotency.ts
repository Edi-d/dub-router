import { createHash } from "node:crypto";
import { open, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  DubProviderKind,
  ElevenLabsDubModel,
  RoutedSegment,
  SyncMode,
  SyncModel,
} from "../types.js";

export type JobStatus = "processing" | "completed" | "failed";

export interface LanguageJobRecord {
  language: string;
  status: JobStatus;
  attempt: number;
  elevenlabsLanguageId?: string;
  falRequestId?: string;
  syncGenerationId?: string;
  syncIdempotencyKey?: string;
  dubbedAudioPath?: string;
  subtitlesPath?: string;
  outputVideoPath?: string;
  error?: string;
  updatedAt: string;
}

export interface SourceProjectState {
  sourceFingerprint: string;
  sourceFilePath: string;
  dubProvider: DubProviderKind;
  dubModel: ElevenLabsDubModel | "fal-ai/elevenlabs/dubbing";
  /**
   * Reused across target languages & retries so ElevenLabs Dubbing v2.5's
   * upfront 1-language project creation charge is never paid twice.
   */
  elevenlabsProjectId?: string;
  /** Reused Sync assetId for the uploaded source video across languages. */
  syncVideoAssetId?: string;
  languages: Record<string, LanguageJobRecord>;
  updatedAt: string;
}

export interface RouterStateFile {
  version: 1;
  projects: Record<string, SourceProjectState>;
}

export type RunGateDecision =
  | { allowed: true }
  | { allowed: false; code: "already_completed" | "in_progress"; reason: string };

/**
 * Pure anti-double-charge gate (adapted from production translation library discipline):
 * blocks duplicate billable runs when a language is already completed or in flight.
 */
export function canRunLanguage(
  record: LanguageJobRecord | undefined,
  opts: { force?: boolean } = {}
): RunGateDecision {
  if (!record) return { allowed: true };
  if (record.status === "processing") {
    return {
      allowed: false,
      code: "in_progress",
      reason: `Language "${record.language}" already has an in-flight job. Re-run with --force only after verifying provider state.`,
    };
  }
  if (record.status === "completed" && !opts.force) {
    return {
      allowed: false,
      code: "already_completed",
      reason: `Language "${record.language}" is already completed at ${record.outputVideoPath ?? "(cached)"}. Pass --force to regenerate.`,
    };
  }
  return { allowed: true };
}

/**
 * Deterministic fast fingerprint for large 4K video files:
 * hashes file size + first 1 MiB + last 1 MiB (constant O(1) I/O even on multi-GB clips).
 */
export async function computeVideoFingerprint(filePath: string): Promise<string> {
  const info = await stat(filePath);
  const hash = createHash("sha256");
  hash.update(`size:${info.size}:`);

  const chunkSize = Math.min(1024 * 1024, info.size);
  const fh = await open(filePath, "r");
  try {
    const head = Buffer.alloc(chunkSize);
    await fh.read(head, 0, chunkSize, 0);
    hash.update(head);

    if (info.size > chunkSize) {
      const tail = Buffer.alloc(chunkSize);
      await fh.read(tail, 0, chunkSize, info.size - chunkSize);
      hash.update(tail);
    }
  } finally {
    await fh.close();
  }

  return hash.digest("hex").slice(0, 24);
}

/**
 * Builds a Sync-compliant `Idempotency-Key` header (1..128 chars matching `[A-Za-z0-9._~-]+`).
 * Retries with the same key & payload return the original Sync generation without double billing.
 */
export function buildSyncIdempotencyKey(params: {
  sourceFingerprint: string;
  language: string;
  syncModel: SyncModel;
  syncMode: SyncMode;
  segments: readonly RoutedSegment[];
  attempt?: number;
}): string {
  const segSig = params.segments
    .map((s) => `${s.startSec}-${s.endSec}:${s.lipsync ? 1 : 0}`)
    .join(",");
  const digest = createHash("sha256")
    .update(
      `${params.sourceFingerprint}|${params.language}|${params.syncModel}|${params.syncMode}|${segSig}|a${params.attempt ?? 1}`
    )
    .digest("hex")
    .slice(0, 20);
  const safeLang = params.language.replace(/[^A-Za-z0-9._~-]/g, "_");
  return `dr_${params.sourceFingerprint.slice(0, 10)}_${safeLang}_${digest}`;
}

export async function loadRouterState(stateFilePath: string): Promise<RouterStateFile> {
  try {
    const raw = await readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as RouterStateFile;
    if (parsed && parsed.version === 1 && parsed.projects) {
      return parsed;
    }
  } catch {
    // Missing or unreadable state file starts fresh
  }
  return { version: 1, projects: {} };
}

export async function saveRouterState(
  stateFilePath: string,
  state: RouterStateFile
): Promise<void> {
  await mkdir(dirname(stateFilePath), { recursive: true });
  await writeFile(stateFilePath, JSON.stringify(state, null, 2) + "\n", "utf8");
}

export function projectStateKey(
  sourceFingerprint: string,
  dubProvider: DubProviderKind,
  dubModel: string
): string {
  return `${sourceFingerprint}:${dubProvider}:${dubModel}`;
}
