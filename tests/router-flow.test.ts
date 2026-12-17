import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { probeVideo } from "../src/core/probe.js";
import { runRouter } from "../src/router.js";

const execFileAsync = promisify(execFile);
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("runRouter end-to-end orchestration (mocked network, real ffmpeg + ONNX)", () => {
  it("reuses ONE ElevenLabs v2.5 project across de+es, makes 0 Sync calls on faceless 4K, and caches re-runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dub-router-flow-"));
    try {
      const srcVideo = join(dir, "ad-4k.mp4");
      const fakeAudioPath = join(dir, "mock-dub.wav");
      const outDir = join(dir, "out");

      await execFileAsync("ffmpeg", [
        "-y",
        "-f", "lavfi", "-i", "color=c=0x111216:s=3840x2160:r=25:d=2",
        "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=44100:duration=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
        "-c:a", "aac", "-shortest",
        srcVideo,
      ]);

      await execFileAsync("ffmpeg", [
        "-y",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
        "-acodec", "pcm_s16le",
        fakeAudioPath,
      ]);
      const fakeWavBytes = await readFile(fakeAudioPath);

      let projectCreates = 0;
      let languageCreates = 0;
      let syncCalls = 0;

      globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

        if (url.includes("api.sync.so")) {
          syncCalls++;
          return new Response("unexpected sync call", { status: 500 });
        }

        if (url.endsWith("/v1/dubbing/project") && init?.method === "POST") {
          projectCreates++;
          return new Response(
            JSON.stringify({
              project_id: "proj_shared_1",
              status: "ready",
              reference: "ad-4k",
              source_language: "en",
              model_id: "dubbing_v2.5",
              media: { filename: "ad-4k.mp4", duration_s: 2, has_video: true, mime_type: "video/mp4" },
              language_ids: ["lang_de"],
              revision: 0,
              created_at: "2026-12-17T00:00:00Z",
              updated_at: "2026-12-17T00:00:00Z",
            }),
            { status: 201 }
          );
        }

        if (url.endsWith("/v1/dubbing/project/proj_shared_1")) {
          return new Response(
            JSON.stringify({
              project_id: "proj_shared_1",
              status: "ready",
              reference: "ad-4k",
              source_language: "en",
              model_id: "dubbing_v2.5",
              media: { filename: "ad-4k.mp4", duration_s: 2, has_video: true, mime_type: "video/mp4" },
              language_ids: ["lang_de"],
              revision: 0,
              created_at: "2026-12-17T00:00:00Z",
              updated_at: "2026-12-17T00:00:00Z",
            }),
            { status: 200 }
          );
        }

        if (url.includes("/v1/dubbing/project/proj_shared_1/language?") && !init?.method) {
          return new Response(
            JSON.stringify({
              languages: [
                {
                  language_id: "lang_de",
                  project_id: "proj_shared_1",
                  target_language: "de",
                  status: "completed",
                  model_id: "dubbing_v2.5",
                  outputs: { lossless_audio: "https://mock.local/de.wav", subtitles: null },
                  revision: 1,
                  output_revision: 1,
                  created_at: "2026-12-17T00:00:00Z",
                  updated_at: "2026-12-17T00:00:00Z",
                },
              ],
            }),
            { status: 200 }
          );
        }

        if (url.endsWith("/v1/dubbing/project/proj_shared_1/language") && init?.method === "POST") {
          languageCreates++;
          const body = JSON.parse(String(init.body)) as { target_language: string };
          return new Response(
            JSON.stringify({
              language_id: `lang_${body.target_language}`,
              project_id: "proj_shared_1",
              target_language: body.target_language,
              status: "completed",
              model_id: "dubbing_v2.5",
              outputs: {
                lossless_audio: `https://mock.local/${body.target_language}.wav`,
                subtitles: `https://mock.local/${body.target_language}.vtt`,
              },
              revision: 1,
              output_revision: 1,
              created_at: "2026-12-17T00:00:00Z",
              updated_at: "2026-12-17T00:00:00Z",
            }),
            { status: 201 }
          );
        }

        if (url.includes("/v1/dubbing/project/proj_shared_1/language/lang_")) {
          const langCode = url.split("lang_")[1]!;
          return new Response(
            JSON.stringify({
              language_id: `lang_${langCode}`,
              project_id: "proj_shared_1",
              target_language: langCode,
              status: "completed",
              model_id: "dubbing_v2.5",
              outputs: {
                lossless_audio: `https://mock.local/${langCode}.wav`,
                subtitles: `https://mock.local/${langCode}.vtt`,
              },
              revision: 1,
              output_revision: 1,
              created_at: "2026-12-17T00:00:00Z",
              updated_at: "2026-12-17T00:00:00Z",
            }),
            { status: 200 }
          );
        }

        if (url.endsWith(".wav")) {
          return new Response(fakeWavBytes, { status: 200 });
        }
        if (url.endsWith(".vtt")) {
          return new Response("WEBVTT\n\n00:00.000 --> 00:02.000\nHallo Welt\n", { status: 200 });
        }

        return new Response(`unexpected ${url}`, { status: 404 });
      }) as typeof fetch;

      const res1 = await runRouter(srcVideo, {
        targetLanguages: ["de", "es"],
        outDir,
        elevenlabsApiKey: "xi_mock_key",
        sampleFps: 1,
      });

      expect(res1.plan.route).toBe("dub_only");
      expect(projectCreates).toBe(1); // Reused single project for de + es!
      expect(languageCreates).toBe(1); // Only "es" added separately; "de" prepaid at create!
      expect(syncCalls).toBe(0); // Zero Sync calls on faceless 4K clip!
      expect(res1.outputs).toHaveLength(2);
      expect(res1.outputs[0]?.elevenlabsProjectId).toBe("proj_shared_1");
      expect(res1.outputs[1]?.elevenlabsProjectId).toBe("proj_shared_1");
      expect(res1.outputs[0]?.reusedCachedOutput).toBe(false);

      const outDeProbe = await probeVideo(res1.outputs[0]!.outputVideoPath);
      expect(outDeProbe.width).toBe(3840);
      expect(outDeProbe.height).toBe(2160);

      // Re-run without --force must hit local cache with ZERO additional API calls
      const callsBefore = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
      const res2 = await runRouter(srcVideo, {
        targetLanguages: ["de", "es"],
        outDir,
        elevenlabsApiKey: "xi_mock_key",
        sampleFps: 1,
      });
      const callsAfter = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
      expect(callsAfter).toBe(callsBefore);
      expect(res2.outputs.every((o) => o.reusedCachedOutput)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
