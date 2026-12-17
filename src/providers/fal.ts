/**
 * Lightweight zero-dependency client for `fal-ai/elevenlabs/dubbing` queue API.
 * Alternative fallback to direct ElevenLabs Dubbing v2.5 (requires a public `sourceUrl`).
 */
const FAL_DUBBING_QUEUE_URL = "https://queue.fal.run/fal-ai/elevenlabs/dubbing";

export interface FalQueueSubmitResponse {
  request_id: string;
  status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED";
  status_url: string;
  response_url: string;
  cancel_url: string;
}

export interface FalDubbingResult {
  audioUrl: string;
  videoUrl?: string;
  requestId: string;
}

export class FalDubbingClient {
  private readonly apiKey: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(config: { apiKey: string; pollIntervalMs?: number; timeoutMs?: number }) {
    if (!config.apiKey) {
      throw new Error("FAL_KEY is required when using --dub-provider fal.");
    }
    this.apiKey = config.apiKey;
    this.pollIntervalMs = config.pollIntervalMs ?? 3_000;
    this.timeoutMs = config.timeoutMs ?? 20 * 60_000;
  }

  async dubFromUrl(params: {
    sourceUrl: string;
    targetLanguage: string;
    sourceLanguage?: string;
    onPoll?: (status: string) => void;
  }): Promise<FalDubbingResult> {
    const submitRes = await fetch(FAL_DUBBING_QUEUE_URL, {
      method: "POST",
      headers: {
        Authorization: `Key ${this.apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        video_url: params.sourceUrl,
        target_lang: params.targetLanguage.split("-")[0],
        ...(params.sourceLanguage ? { source_lang: params.sourceLanguage.split("-")[0] } : {}),
        highest_resolution: true,
      }),
    });

    const submitted = await parseFalJson<FalQueueSubmitResponse>(submitRes, "queue submit");
    const deadline = Date.now() + this.timeoutMs;

    while (true) {
      const statusRes = await fetch(submitted.status_url, {
        headers: {
          Authorization: `Key ${this.apiKey}`,
          Accept: "application/json",
        },
      });
      const st = await parseFalJson<{ status: string }>(statusRes, "queue status");
      params.onPoll?.(st.status);

      if (st.status === "COMPLETED") {
        const resultRes = await fetch(submitted.response_url, {
          headers: {
            Authorization: `Key ${this.apiKey}`,
            Accept: "application/json",
          },
        });
        const data = await parseFalJson<{
          audio?: { url?: string };
          video?: { url?: string };
        }>(resultRes, "queue result");

        const audioUrl = data.audio?.url ?? data.video?.url;
        if (!audioUrl) {
          throw new Error("fal-ai/elevenlabs/dubbing completed without an audio or video URL.");
        }
        return {
          audioUrl,
          videoUrl: data.video?.url,
          requestId: submitted.request_id,
        };
      }

      if (st.status === "FAILED") {
        throw new Error(`fal-ai/elevenlabs/dubbing job ${submitted.request_id} failed.`);
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for fal job ${submitted.request_id}.`);
      }
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
  }
}

async function parseFalJson<T>(res: Response, label: string): Promise<T> {
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const body = parsed as { detail?: Array<{ msg?: string }> | string; message?: string };
    const msg = Array.isArray(body.detail)
      ? body.detail.map((d) => d.msg).filter(Boolean).join("; ")
      : typeof body.detail === "string"
        ? body.detail
        : body.message ?? text.slice(0, 300);
    throw new Error(`fal ${label} failed (${res.status}): ${msg}`);
  }
  return parsed as T;
}
