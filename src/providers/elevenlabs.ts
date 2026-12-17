import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import type { ElevenLabsDubModel } from "../types.js";

const DEFAULT_BASE_URL = "https://api.elevenlabs.io";

export interface ElevenLabsProjectResponse {
  project_id: string;
  status: "queued" | "preparing" | "ready" | "failed";
  reference: string | null;
  source_language: string | null;
  model_id: ElevenLabsDubModel;
  media: {
    filename: string;
    duration_s: number;
    has_video: boolean;
    mime_type: string;
  } | null;
  language_ids: string[];
  revision: number;
  created_at: string;
  updated_at: string;
  error?: { message?: string } | string | null;
}

export interface ElevenLabsLanguageTarget {
  language_id: string;
  project_id: string;
  target_language: string;
  status: "queued" | "processing" | "completed" | "stale" | "failed";
  model_id: ElevenLabsDubModel;
  outputs: {
    lossless_audio: string;
    subtitles: string | null;
  } | null;
  revision: number;
  output_revision: number | null;
  created_at: string;
  updated_at: string;
  error?: { message?: string } | string | null;
}

export interface ElevenLabsClientConfig {
  apiKey: string;
  baseUrl?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

export class ElevenLabsDubbingClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(config: ElevenLabsClientConfig) {
    if (!config.apiKey) {
      throw new Error("ELEVENLABS_API_KEY is required for ElevenLabs Dubbing v2.5.");
    }
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.pollIntervalMs = config.pollIntervalMs ?? 3_000;
    this.timeoutMs = config.timeoutMs ?? 20 * 60_000;
  }

  /**
   * POST /v1/dubbing/project (multipart/form-data)
   * Defaults to `dubbing_v2.5` (launched Dec 2026: full mix in/out, preserves emotion & songs).
   * Note: Creating a project prepays the first language target; reuse `project_id` across
   * additional languages and retries to avoid double-paying the upfront creation charge.
   */
  async createProject(params: {
    filePath?: string;
    sourceUrl?: string;
    modelId?: ElevenLabsDubModel;
    sourceLanguage?: string;
    targetLanguage?: string;
    reference?: string;
    keyterms?: string[];
    priority?: number;
  }): Promise<ElevenLabsProjectResponse> {
    if (!params.filePath && !params.sourceUrl) {
      throw new Error("createProject requires either filePath or sourceUrl.");
    }
    if (params.filePath && params.sourceUrl) {
      throw new Error("createProject accepts either filePath or sourceUrl, not both.");
    }

    const form = new FormData();
    form.set("model_id", params.modelId ?? "dubbing_v2.5");

    if (params.filePath) {
      const bytes = await readFile(params.filePath);
      const fileName = basename(params.filePath);
      const mimeType = guessMediaMime(fileName);
      form.set("file", new Blob([bytes], { type: mimeType }), fileName);
    } else if (params.sourceUrl) {
      form.set("source_url", params.sourceUrl);
    }

    if (params.sourceLanguage) form.set("source_language", params.sourceLanguage);
    if (params.targetLanguage) form.set("target_language", params.targetLanguage);
    if (params.reference) form.set("reference", params.reference.slice(0, 500));
    if (typeof params.priority === "number") form.set("priority", String(params.priority));
    if (params.keyterms?.length) {
      for (const term of params.keyterms) {
        const cleaned = term.trim();
        if (cleaned) form.append("keyterms", cleaned);
      }
    }

    const res = await fetch(`${this.baseUrl}/v1/dubbing/project`, {
      method: "POST",
      headers: { "xi-api-key": this.apiKey },
      body: form,
    });
    return parseJsonResponse<ElevenLabsProjectResponse>(res, "POST /v1/dubbing/project");
  }

  async getProject(projectId: string): Promise<ElevenLabsProjectResponse> {
    const res = await fetch(
      `${this.baseUrl}/v1/dubbing/project/${encodeURIComponent(projectId)}`,
      { headers: { "xi-api-key": this.apiKey } }
    );
    return parseJsonResponse<ElevenLabsProjectResponse>(res, "GET /v1/dubbing/project/:id");
  }

  async waitForProjectReady(
    projectId: string,
    onPoll?: (project: ElevenLabsProjectResponse) => void
  ): Promise<ElevenLabsProjectResponse> {
    const deadline = Date.now() + this.timeoutMs;
    while (true) {
      const project = await this.getProject(projectId);
      onPoll?.(project);
      if (project.status === "ready") return project;
      if (project.status === "failed") {
        throw new Error(`ElevenLabs project ${projectId} failed: ${extractError(project.error)}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ElevenLabs project ${projectId} to prepare.`);
      }
      await sleep(this.pollIntervalMs);
    }
  }

  /**
   * POST /v1/dubbing/project/{project_id}/language
   * Queues a target language (BCP-47, e.g. "de", "es-MX", "fr-CA") on an existing project.
   */
  async createLanguageTarget(params: {
    projectId: string;
    targetLanguage: string;
    cloningStrength?: number;
  }): Promise<ElevenLabsLanguageTarget> {
    const body: Record<string, unknown> = {
      target_language: params.targetLanguage,
    };
    if (typeof params.cloningStrength === "number") {
      body.voice_settings = { cloning_strength: params.cloningStrength };
    }

    const res = await fetch(
      `${this.baseUrl}/v1/dubbing/project/${encodeURIComponent(params.projectId)}/language`,
      {
        method: "POST",
        headers: {
          "xi-api-key": this.apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
    return parseJsonResponse<ElevenLabsLanguageTarget>(
      res,
      "POST /v1/dubbing/project/:id/language"
    );
  }

  async listLanguageTargets(projectId: string): Promise<ElevenLabsLanguageTarget[]> {
    const res = await fetch(
      `${this.baseUrl}/v1/dubbing/project/${encodeURIComponent(projectId)}/language?page_size=100`,
      { headers: { "xi-api-key": this.apiKey } }
    );
    const data = await parseJsonResponse<{ languages?: ElevenLabsLanguageTarget[] }>(
      res,
      "GET /v1/dubbing/project/:id/language"
    );
    return data.languages ?? [];
  }

  async getLanguageTarget(
    projectId: string,
    languageId: string
  ): Promise<ElevenLabsLanguageTarget> {
    const res = await fetch(
      `${this.baseUrl}/v1/dubbing/project/${encodeURIComponent(projectId)}/language/${encodeURIComponent(languageId)}`,
      { headers: { "xi-api-key": this.apiKey } }
    );
    return parseJsonResponse<ElevenLabsLanguageTarget>(
      res,
      "GET /v1/dubbing/project/:id/language/:languageId"
    );
  }

  async waitForLanguageCompleted(
    projectId: string,
    languageId: string,
    onPoll?: (target: ElevenLabsLanguageTarget) => void
  ): Promise<ElevenLabsLanguageTarget> {
    const deadline = Date.now() + this.timeoutMs;
    while (true) {
      const target = await this.getLanguageTarget(projectId, languageId);
      onPoll?.(target);
      if (target.status === "completed") {
        if (!target.outputs?.lossless_audio) {
          throw new Error(
            `ElevenLabs language ${languageId} completed without outputs.lossless_audio.`
          );
        }
        return target;
      }
      if (target.status === "failed") {
        throw new Error(
          `ElevenLabs language ${languageId} failed: ${extractError(target.error)}`
        );
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ElevenLabs language ${languageId} to complete.`);
      }
      await sleep(this.pollIntervalMs);
    }
  }
}

async function parseJsonResponse<T>(res: Response, label: string): Promise<T> {
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const detail = formatApiError(parsed) || res.statusText;
    throw new Error(`ElevenLabs ${label} failed (${res.status}): ${detail}`);
  }
  return parsed as T;
}

function formatApiError(body: unknown): string {
  if (!body || typeof body !== "object") return String(body ?? "");
  const obj = body as Record<string, unknown>;
  if (typeof obj.detail === "string") return obj.detail;
  if (Array.isArray(obj.detail)) {
    return obj.detail
      .map((d) => (d && typeof d === "object" ? (d as { msg?: string }).msg : String(d)))
      .filter(Boolean)
      .join("; ");
  }
  if (obj.detail && typeof obj.detail === "object") {
    const d = obj.detail as Record<string, unknown>;
    if (typeof d.message === "string") return d.message;
  }
  if (typeof obj.message === "string") return obj.message;
  return JSON.stringify(body).slice(0, 300);
}

function extractError(err: ElevenLabsProjectResponse["error"]): string {
  if (!err) return "unknown error";
  if (typeof err === "string") return err;
  return err.message ?? JSON.stringify(err);
}

function guessMediaMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".flac")) return "audio/flac";
  return "video/mp4";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
