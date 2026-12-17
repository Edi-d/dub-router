# dub-router

**Lip-sync the speaker. Dub the rest.**

A lightweight, single-runtime-dependency TypeScript CLI and SDK that puts a local face + speech router in front of your video localization pipeline:

- **No face / B-roll (`Branch A`)** -> **ElevenLabs Dubbing v2.5** (`model_id: "dubbing_v2.5"`) lossless audio remuxed straight onto your native 4K video via `ffmpeg -c:v copy` (zero video re-encoding, zero lip-sync spend).
- **Speaker on camera (`Branch B`)** -> **Sync Labs API v2** (`sync-3` 4K native, `lipsync-2-pro`, or `lipsync-2`) using top-level `segments` with `lipsync: false` on B-roll spans (untouched and unbilled by Sync) and `outputAudio` for one continuous dubbed track.

```text
                       ┌─────────────────────────┐
                       │    Source Video (4K)     │
                       └────────────┬────────────┘
                                    │
                       ┌────────────▼────────────┐
                       │  Local Analyzer (0 API) │
                       │  ffprobe + YuNet ONNX   │
                       │  + ffmpeg silencedetect │
                       └────────────┬────────────┘
                                    │
                  ┌─────────────────┴─────────────────┐
                  │                                   │
     ┌────────────▼────────────┐         ┌────────────▼────────────┐
     │   Branch A · Faceless   │         │  Branch B · On-Camera   │
     │ ElevenLabs Dubbing v2.5 │         │ ElevenLabs Dubbing v2.5 │
     │ + ffmpeg -c:v copy      │         │ + Sync API v2 segments  │
     │ Native 4K untouched     │         │ (lipsync:false = $0)    │
     └─────────────────────────┘         └─────────────────────────┘
```

## Why this exists

Sending every marketing video or product ad through a single lip-sync model wastes API spend on faceless product shots and can force resolution downscales. `dub-router` runs a 228 KB local ONNX face detector (YuNet) + `ffmpeg` speech detection first (~25 ms/frame on CPU, no Python required), computes the exact talking-speaker timeline, and routes only speaking segments to Sync Labs.

Built on the latest APIs with production cost guards:

- **ElevenLabs Dubbing v2.5** (`POST /v1/dubbing/project`, `model_id: "dubbing_v2.5"`): emotion-preserving full-mix dubbing (including sung vocals) with lossless audio (`outputs.lossless_audio`) and WebVTT subtitles. Reuses one `project_id` across `--lang de,es,fr` and retries so the upfront 1-language project creation charge is never paid twice.
- **Sync Labs API v2** (`POST /v2/generate`): uses top-level `segments` (`lipsync: false` on B-roll = unbilled) + `outputAudio` + `Idempotency-Key` headers + 3-step presigned asset upload (reusing the uploaded source video across languages). Zero deprecated fields.
- **Frame-rate cost guard**: Sync bills per output frame (`25fps` base; `60fps` clips cost `2.4x` more). `dub-router analyze` flags high-FPS / VFR footage automatically and offers `--normalize-fps 25`.
- **Ultra-lightweight**: zero heavy cloud SDKs (uses native Node 20+ `fetch` and `FormData`), zero Python, single runtime dependency (`onnxruntime-node`).

## Requirements

- Node.js `>= 20`
- `ffmpeg` and `ffprobe` in `PATH` (`brew install ffmpeg` on macOS, `sudo apt install ffmpeg` on Debian/Ubuntu)

## Quickstart

### 1. Analyze any video offline (no API keys required)

```bash
npx dub-router analyze ./ad.mp4
```

Example output on a 20s hybrid ad (faceless B-roll + 5s speaker + B-roll):

```text
dub-router analysis: hybrid-ad.mp4
1280x720 · 30fps · 20.0s · h264

  Route:     HYBRID (Branch A + Branch B selective Sync segments)
  Timeline:  [░░░░░░░░░░░░░░█████████████░░░░░░░░░░░░░░░░░░░░░]  ░ b-roll/dub  █ speaker/sync

  Segments:
    00:00.0 -> 00:05.8    5.8s   B-ROLL  -> ElevenLabs dub    (unbilled by Sync)
    00:05.8 -> 00:11.2    5.3s   SPEAKER -> Sync lip-sync     (billed)
    00:11.2 -> 00:20.0    8.8s   B-ROLL  -> ElevenLabs dub    (unbilled by Sync)

  Estimated API Cost (per target language):
    Models:          dubbing_v2.5 + sync-3 @ 30fps
    Without router:    $3.93  (100% clip -> Sync lip-sync)
    With router:       $1.58  (dub $0.73 + sync $0.85 on 5.3s)
    Savings:         $2.35 (-59.8%)  (14.7s skipped)
```

On a 10s 4K faceless product ad:

```text
dub-router analysis: faceless-4k.mp4
3840x2160 · 30fps · 10.0s · h264 · 4K NATIVE

  Route:     DUB ONLY (Branch A: 4K untouched, 0 Sync calls)
  Timeline:  [░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░]  ░ b-roll/dub  █ speaker/sync

  Estimated API Cost (per target language):
    Models:          dubbing_v2.5 + sync-3 @ 30fps
    Without router:    $1.97  (100% clip -> Sync lip-sync)
    With router:       $0.37  (dub $0.37 + sync $0.00 on 0.0s)
    Savings:         $1.60 (-81.3%)  (10.0s skipped)
```

### 2. Localize into one or many languages

```bash
export ELEVENLABS_API_KEY="sk_..."
export SYNC_API_KEY="sk-..."

# Single video -> multiple markets (reuses one ElevenLabs v2.5 project + one Sync video asset)
npx dub-router run ./ad.mp4 --lang de,es,fr --out-dir ./out
```

Optional flags:

```bash
# Use lipsync-2-pro or lipsync-2 instead of sync-3
npx dub-router run ./ad.mp4 --lang de --sync-model lipsync-2-pro

# Normalize 60fps iPhone footage to 25fps before Sync to cut frame billing
npx dub-router run ./ad.mp4 --lang de --normalize-fps 25

# Pass brand/product terms to ElevenLabs Dubbing v2.5
npx dub-router run ./ad.mp4 --lang de --keyterms "Acme,Sync Labs"

# Use fal-ai/elevenlabs/dubbing as an alternative dubbing backend
FAL_KEY="..." npx dub-router run ./ad.mp4 --lang de --dub-provider fal --source-url https://cdn.example.com/ad.mp4
```

## Programmatic TypeScript SDK

```ts
import { analyzeVideo, runRouter } from "dub-router";

// 1. Offline plan + cost estimate (0 API calls)
const plan = await analyzeVideo("./ad.mp4", {
  dubModel: "dubbing_v2.5",
  syncModel: "sync-3",
});

console.log(plan.route, plan.cost.savingsPercent, plan.segments);

// 2. Full dual-branch execution
const result = await runRouter("./ad.mp4", {
  targetLanguages: ["de", "es"],
  outDir: "./out",
  dubModel: "dubbing_v2.5",
  syncModel: "sync-3",
  syncMode: "cut_off",
});

for (const out of result.outputs) {
  console.log(out.language, out.route, out.outputVideoPath);
}
```

You can also import the low-level clients directly (`ElevenLabsDubbingClient`, `SyncLabsClient`, `FalDubbingClient`, `buildSyncGeneratePayload`, `buildRoutePlan`, `muxAudioOntoVideo`) to plug `dub-router` straight into an existing Next.js or worker backend.

## Local state & idempotency

`dub-router` stores lightweight job state in `<outDir>/.dub-router/state.json`:

- **ElevenLabs project reuse**: persists `elevenlabsProjectId` per source video fingerprint so adding more languages or retrying a failed first language does not re-incur the project creation charge.
- **Sync asset reuse**: uploads your source video once and reuses its `assetId` across target languages.
- **Sync `Idempotency-Key`**: sends a deterministic `Idempotency-Key` header on every `POST /v2/generate` call so network retries never double-bill.
- **Cached completion guard**: skips languages already completed unless `--force` is passed.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## License

MIT
