import { afterEach, describe, expect, it, vi } from "vitest";

import { ElevenLabsDubbingClient } from "../src/providers/elevenlabs.js";
import { SyncLabsClient, buildSyncGeneratePayload } from "../src/providers/sync.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("ElevenLabsDubbingClient (Dubbing v2.5 Projects API)", () => {
  it("submits multipart POST /v1/dubbing/project with model_id=dubbing_v2.5 and repeated keyterms", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });

      if (url.endsWith("/v1/dubbing/project") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            project_id: "proj_test_123",
            status: "queued",
            reference: "demo",
            source_language: "en",
            model_id: "dubbing_v2.5",
            media: null,
            language_ids: ["lang_de_1"],
            revision: 0,
            created_at: "2026-12-17T00:00:00Z",
            updated_at: "2026-12-17T00:00:00Z",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.endsWith("/v1/dubbing/project/proj_test_123/language/lang_de_1")) {
        return new Response(
          JSON.stringify({
            language_id: "lang_de_1",
            project_id: "proj_test_123",
            target_language: "de",
            status: "completed",
            model_id: "dubbing_v2.5",
            outputs: {
              lossless_audio: "https://storage.googleapis.com/eleven-dubbing/out.flac",
              subtitles: "https://storage.googleapis.com/eleven-dubbing/subs.vtt",
            },
            revision: 1,
            output_revision: 1,
            created_at: "2026-12-17T00:00:00Z",
            updated_at: "2026-12-17T00:01:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new ElevenLabsDubbingClient({ apiKey: "xi_test_key", pollIntervalMs: 1 });
    const proj = await client.createProject({
      sourceUrl: "https://example.com/ad.mp4",
      targetLanguage: "de",
      keyterms: ["Sync Labs", "Dubbing v2.5"],
    });

    expect(proj.project_id).toBe("proj_test_123");
    expect(proj.model_id).toBe("dubbing_v2.5");

    const createCall = calls[0]!;
    expect(createCall.url).toBe("https://api.elevenlabs.io/v1/dubbing/project");
    expect((createCall.init?.headers as Record<string, string>)["xi-api-key"]).toBe("xi_test_key");
    const form = createCall.init?.body as FormData;
    expect(form.get("model_id")).toBe("dubbing_v2.5");
    expect(form.get("source_url")).toBe("https://example.com/ad.mp4");
    expect(form.get("target_language")).toBe("de");
    expect(form.getAll("keyterms")).toEqual(["Sync Labs", "Dubbing v2.5"]);

    const completed = await client.waitForLanguageCompleted("proj_test_123", "lang_de_1");
    expect(completed.outputs?.lossless_audio).toContain("out.flac");
    expect(completed.outputs?.subtitles).toContain("subs.vtt");
  });
});

describe("SyncLabsClient (Sync API v2)", () => {
  it("sends Idempotency-Key header, handles replayed 200 responses, and polls with wait=true", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });

      if (url === "https://api.sync.so/v2/generate" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "gen_abc",
            status: "PENDING",
            model: "sync-3",
            createdAt: "2026-12-17T00:00:00Z",
            finishedAt: null,
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Replayed": "true",
            },
          }
        );
      }

      if (url.startsWith("https://api.sync.so/v2/generate/gen_abc")) {
        return new Response(
          JSON.stringify({
            id: "gen_abc",
            status: "COMPLETED",
            model: "sync-3",
            createdAt: "2026-12-17T00:00:00Z",
            finishedAt: "2026-12-17T00:00:25Z",
            outputUrl: "https://cdn.sync.so/gen_abc.mp4",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new SyncLabsClient({ apiKey: "sync_test_key" });
    const payload = buildSyncGeneratePayload({
      video: { assetId: "asset_v" },
      audio: { assetId: "asset_a" },
      model: "sync-3",
      segments: [
        { index: 0, startSec: 0, endSec: 5, durationSec: 5, kind: "broll", lipsync: false, faceConfidence: 0 },
        { index: 1, startSec: 5, endSec: 10, durationSec: 5, kind: "speaker", lipsync: true, faceConfidence: 0.9 },
      ],
    });

    const { generation, replayed } = await client.createGeneration(payload, "dr_idem_key_1");
    expect(replayed).toBe(true);
    expect(generation.id).toBe("gen_abc");

    const postHeaders = calls[0]!.init?.headers as Record<string, string>;
    expect(postHeaders["x-api-key"]).toBe("sync_test_key");
    expect(postHeaders["Idempotency-Key"]).toBe("dr_idem_key_1");

    const done = await client.waitForCompletion("gen_abc");
    expect(done.outputUrl).toBe("https://cdn.sync.so/gen_abc.mp4");
    expect(calls[1]!.url).toContain("wait=true");
  });

  it("recovers existing generationId on DUPLICATE_SUBMISSION error without throwing", async () => {
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://api.sync.so/v2/generate" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            errorCode: "DUPLICATE_SUBMISSION",
            generationId: "gen_existing_99",
            message: "Duplicate request",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === "https://api.sync.so/v2/generate/gen_existing_99") {
        return new Response(
          JSON.stringify({
            id: "gen_existing_99",
            status: "PROCESSING",
            model: "sync-3",
            createdAt: "2026-12-17T00:00:00Z",
            finishedAt: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new SyncLabsClient({ apiKey: "sync_test_key" });
    const payload = buildSyncGeneratePayload({
      video: { url: "https://example.com/v.mp4" },
      audio: { url: "https://example.com/a.wav" },
      model: "sync-3",
    });

    const { generation, replayed } = await client.createGeneration(payload, "dr_dup_key");
    expect(replayed).toBe(true);
    expect(generation.id).toBe("gen_existing_99");
  });
});
