#!/usr/bin/env node
import { formatRoutePlan } from "./cli-format.js";
import { analyzeVideo, runRouter } from "./router.js";
import type {
  AnalyzeOptions,
  DubProviderKind,
  ElevenLabsDubModel,
  RunOptions,
  SyncMode,
  SyncModel,
} from "./types.js";

const VERSION = "0.1.0";

const HELP = `
dub-router v${VERSION}
Lip-sync the speaker. Dub the rest.

Usage:
  dub-router analyze <video> [options]        Offline analysis + timeline + cost savings (no API key)
  dub-router run <video> --lang <codes>       Run full pipeline (ElevenLabs Dubbing v2.5 + Sync API v2)

Options:
  --lang <codes>             Comma-separated BCP-47 target languages (e.g. de,es,fr)
  --source-lang <code>       Optional source BCP-47 language (default: auto-detect)
  --source-url <url>         Public URL for the source video (optional; required for --dub-provider fal)
  --out-dir <dir>            Output directory (default: ./out)
  --dub-provider <name>      elevenlabs (default) | fal
  --dub-model <id>           dubbing_v2.5 (default) | dubbing_v2 | dubbing_v1
  --sync-model <id>          sync-3 (default, 4K native) | lipsync-2-pro | lipsync-2
  --sync-mode <mode>         cut_off (default) | trim | bounce | loop | silence | remap
  --normalize-fps <fps>      Normalize video FPS before Sync (e.g. 25) to reduce per-frame spend
  --sample-fps <n>           Frame sampling rate for face detection (default: 2)
  --min-face-score <0..1>    Minimum YuNet face score (default: 0.6)
  --min-face-area <0..1>     Minimum face area fraction (default: 0.012)
  --merge-gap <sec>          Merge speaker segments separated by <= gap (default: 0.6)
  --min-speaker <sec>        Ignore talking blips shorter than this (default: 0.5)
  --ignore-vad               Route purely by face detection (skip ffmpeg silencedetect)
  --keyterms <a,b,c>         Brand/product terms for ElevenLabs Dubbing v2.5
  --project-id <id>          Reuse an existing ElevenLabs Dubbing project_id
  --force                    Re-run even if cached output already exists
  --dry-run                  Alias for analyze
  --json                     Emit machine-readable JSON
  -h, --help                 Show this help
  -v, --version              Show version

Environment variables:
  ELEVENLABS_API_KEY         Required for --dub-provider elevenlabs (default)
  SYNC_API_KEY               Required when video has on-camera talking segments
  FAL_KEY                    Required only for --dub-provider fal
`.trim();

function parseArgs(argv: string[]): {
  command: string | undefined;
  positional: string[];
  flags: Record<string, string | boolean>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "-v" || arg === "--version") {
      flags.version = true;
    } else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        const boolFlags = new Set(["json", "dry-run", "force", "ignore-vad", "help", "version"]);
        if (boolFlags.has(key) || !next || next.startsWith("-")) {
          flags[key] = true;
        } else {
          flags[key] = next;
          i++;
        }
      }
    } else {
      positional.push(arg);
    }
  }

  const command = positional[0];
  return { command, positional: positional.slice(1), flags };
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = flags[key];
  if (typeof raw !== "string") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid numeric value for --${key}: "${raw}"`);
  }
  return n;
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const raw = flags[key];
  return typeof raw === "string" ? raw : undefined;
}

async function main(): Promise<void> {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));

  if (flags.version) {
    console.log(VERSION);
    return;
  }
  if (flags.help || !command) {
    console.log(HELP);
    return;
  }

  const videoPath = positional[0];
  if (!videoPath) {
    console.error(`Error: missing <video> path.\n\n${HELP}`);
    process.exitCode = 1;
    return;
  }

  const dubProvider = (strFlag(flags, "dub-provider") ?? "elevenlabs") as DubProviderKind;
  const dubModel = (strFlag(flags, "dub-model") ?? "dubbing_v2.5") as ElevenLabsDubModel;
  const syncModel = (strFlag(flags, "sync-model") ?? "sync-3") as SyncModel;
  const syncMode = (strFlag(flags, "sync-mode") ?? "cut_off") as SyncMode;

  const analyzeOpts: AnalyzeOptions = {
    sampleFps: numFlag(flags, "sample-fps"),
    minFaceScore: numFlag(flags, "min-face-score"),
    minFaceAreaRatio: numFlag(flags, "min-face-area"),
    mergeGapSec: numFlag(flags, "merge-gap"),
    minSpeakerSec: numFlag(flags, "min-speaker"),
    normalizeFps: numFlag(flags, "normalize-fps"),
    ignoreAudioVad: Boolean(flags["ignore-vad"]),
    modelPath: strFlag(flags, "model"),
    dubProvider,
    dubModel,
    syncModel,
  };

  const asJson = Boolean(flags.json);

  if (command === "analyze" || flags["dry-run"]) {
    const plan = await analyzeVideo(videoPath, analyzeOpts);
    if (asJson) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(formatRoutePlan(plan));
    }
    return;
  }

  if (command === "run") {
    const langRaw = strFlag(flags, "lang");
    if (!langRaw) {
      console.error("Error: --lang <codes> is required for `dub-router run` (e.g. --lang de,es).");
      process.exitCode = 1;
      return;
    }

    const keytermsRaw = strFlag(flags, "keyterms");
    const runOpts: RunOptions = {
      ...analyzeOpts,
      targetLanguages: langRaw.split(",").map((s) => s.trim()).filter(Boolean),
      sourceLanguage: strFlag(flags, "source-lang"),
      sourceUrl: strFlag(flags, "source-url"),
      outDir: strFlag(flags, "out-dir"),
      syncMode,
      keyterms: keytermsRaw ? keytermsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      elevenlabsProjectId: strFlag(flags, "project-id"),
      force: Boolean(flags.force),
      onProgress: asJson
        ? undefined
        : (ev) => {
            const prefix = ev.language ? `[${ev.stage}:${ev.language}]` : `[${ev.stage}]`;
            console.error(`${prefix} ${ev.message}`);
          },
    };

    const result = await runRouter(videoPath, runOpts);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatRoutePlan(result.plan));
      console.log("Outputs:");
      for (const out of result.outputs) {
        console.log(
          `  ${out.language.padEnd(6)} -> ${out.outputVideoPath}${out.reusedCachedOutput ? " (cached)" : ""}`
        );
      }
      console.log("");
    }
    return;
  }

  console.error(`Unknown command: "${command}". Use "analyze" or "run".\n\n${HELP}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
