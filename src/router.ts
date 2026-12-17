import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

import { detectFrames } from "./core/detect.js";
import {
  buildSyncIdempotencyKey,
  canRunLanguage,
  computeVideoFingerprint,
  loadRouterState,
  projectStateKey,
  saveRouterState,
} from "./core/idempotency.js";
import { extractAudioToWav, muxAudioOntoVideo, normalizeVideoFps } from "./core/mux.js";
import { buildRoutePlan } from "./core/planner.js";
import { probeVideo } from "./core/probe.js";
import { ElevenLabsDubbingClient } from "./providers/elevenlabs.js";
import { FalDubbingClient } from "./providers/fal.js";
import { SyncLabsClient, buildSyncGeneratePayload } from "./providers/sync.js";
import type {
  AnalyzeOptions,
  LanguageOutput,
  RoutePlan,
  RunOptions,
  RunResult,
} from "./types.js";

/**
 * Offline, zero-API-cost analysis of a video file.
 * Probes media metadata, detects faces (YuNet ONNX) & active speech (ffmpeg silencedetect),
 * builds the dual-branch segment timeline, and estimates savings vs full-clip lip-sync.
 */
export async function analyzeVideo(
  filePath: string,
  options: AnalyzeOptions = {}
): Promise<RoutePlan> {
  const absPath = resolve(filePath);
  const probe = await probeVideo(absPath);
  const { frames, speechRanges } = await detectFrames(probe, {
    sampleFps: options.sampleFps,
    minFaceScore: options.minFaceScore,
    minFaceAreaRatio: options.minFaceAreaRatio,
    silenceDb: options.silenceDb,
    minSilenceSec: options.minSilenceSec,
    ignoreAudioVad: options.ignoreAudioVad,
    modelPath: options.modelPath,
  });

  return buildRoutePlan({
    probe,
    frames,
    speechRanges,
    options,
  });
}

/**
 * Runs the full dual-branch localization pipeline:
 *   1. Analyzes video locally -> decides `dub_only` | `hybrid` | `full_lipsync`.
 *   2. Dubs audio via ElevenLabs Dubbing v2.5 (reusing one project across languages) or fal.
 *   3. Branch A (`dub_only`): lossless `ffmpeg -c:v copy` mux onto native 4K video untouched.
 *   4. Branch B (`hybrid` / `full_lipsync`): sends dubbed audio + top-level `segments`
 *      (`lipsync: false` on B-roll = unbilled) + `outputAudio` + `Idempotency-Key` to Sync API v2.
 */
export async function runRouter(
  filePath: string,
  options: RunOptions
): Promise<RunResult> {
  const absPath = resolve(filePath);
  const targetLanguages = dedupeLanguages(options.targetLanguages);
  if (targetLanguages.length === 0) {
    throw new Error("At least one target language is required (e.g. --lang de).");
  }

  const outDir = resolve(options.outDir ?? "./out");
  const stateFilePath = join(outDir, ".dub-router", "state.json");
  const dubProvider = options.dubProvider ?? "elevenlabs";
  const dubModel = options.dubModel ?? "dubbing_v2.5";
  const syncModel = options.syncModel ?? "sync-3";
  const syncMode = options.syncMode ?? "cut_off";
  const downloadSubtitles = options.downloadSubtitles ?? true;
  const emit = options.onProgress;

  emit?.({ stage: "probe", message: `Probing ${basename(absPath)}...` });
  const plan = await analyzeVideo(absPath, options);
  emit?.({
    stage: "plan",
    message: `Route=${plan.route} | talking=${Math.round(plan.talkingRatio * 100)}% | est. savings=${plan.cost.savingsPercent}%`,
  });

  if (!plan.probe.hasAudio) {
    throw new Error("Cannot dub a video without an audio stream.");
  }

  // Validate required credentials upfront before doing any paid work
  const elevenKey = options.elevenlabsApiKey ?? process.env.ELEVENLABS_API_KEY ?? "";
  const falKey = options.falApiKey ?? process.env.FAL_KEY ?? "";
  const syncKey = options.syncApiKey ?? process.env.SYNC_API_KEY ?? "";

  if (dubProvider === "elevenlabs" && !elevenKey) {
    throw new Error("Missing ELEVENLABS_API_KEY. Set it in env or pass --dub-provider fal.");
  }
  if (dubProvider === "fal") {
    if (!falKey) throw new Error("Missing FAL_KEY for --dub-provider fal.");
    if (!options.sourceUrl) {
      throw new Error("--dub-provider fal requires --source-url <public-https-url>.");
    }
  }
  if (plan.route !== "dub_only" && !syncKey) {
    throw new Error(
      `Route is "${plan.route}" (${plan.cost.lipsyncSeconds}s of on-camera speech), which requires SYNC_API_KEY.`
    );
  }

  await mkdir(outDir, { recursive: true });
  const fingerprint = await computeVideoFingerprint(absPath);
  const state = await loadRouterState(stateFilePath);
  const pKey = projectStateKey(
    fingerprint,
    dubProvider,
    dubProvider === "fal" ? "fal-ai/elevenlabs/dubbing" : dubModel
  );

  let projectState = state.projects[pKey];
  if (!projectState) {
    projectState = {
      sourceFingerprint: fingerprint,
      sourceFilePath: absPath,
      dubProvider,
      dubModel: dubProvider === "fal" ? "fal-ai/elevenlabs/dubbing" : dubModel,
      elevenlabsProjectId: options.elevenlabsProjectId,
      languages: {},
      updatedAt: new Date().toISOString(),
    };
    state.projects[pKey] = projectState;
  } else if (options.elevenlabsProjectId && !projectState.elevenlabsProjectId) {
    projectState.elevenlabsProjectId = options.elevenlabsProjectId;
  }

  const baseName = basename(absPath, extname(absPath)).replace(/[^A-Za-z0-9_-]/g, "_");
  const elevenClient =
    dubProvider === "elevenlabs" ? new ElevenLabsDubbingClient({ apiKey: elevenKey }) : null;
  const falClient = dubProvider === "fal" ? new FalDubbingClient({ apiKey: falKey }) : null;
  const syncClient = plan.route !== "dub_only" ? new SyncLabsClient({ apiKey: syncKey }) : null;

  // Prepare optional normalized video for Sync if --normalize-fps was explicitly passed
  let syncSourceVideoPath = absPath;
  if (plan.route !== "dub_only" && options.normalizeFps && options.normalizeFps > 0) {
    const normPath = join(outDir, ".dub-router", `${baseName}_${options.normalizeFps}fps.mp4`);
    if (!existsSync(normPath)) {
      emit?.({
        stage: "upload",
        message: `Normalizing video to ${options.normalizeFps}fps before Sync...`,
      });
      await normalizeVideoFps({
        inputVideoPath: absPath,
        outputVideoPath: normPath,
        targetFps: options.normalizeFps,
      });
    }
    syncSourceVideoPath = normPath;
  }

  const outputs: LanguageOutput[] = [];

  for (let i = 0; i < targetLanguages.length; i++) {
    const lang = targetLanguages[i]!;
    const existingRecord = projectState.languages[lang];
    const gate = canRunLanguage(existingRecord, { force: options.force });

    if (!gate.allowed) {
      if (
        gate.code === "already_completed" &&
        existingRecord?.outputVideoPath &&
        existsSync(existingRecord.outputVideoPath)
      ) {
        emit?.({
          stage: "done",
          language: lang,
          message: `Reusing cached output for ${lang}: ${existingRecord.outputVideoPath}`,
        });
        outputs.push({
          language: lang,
          route: plan.route,
          outputVideoPath: existingRecord.outputVideoPath,
          dubbedAudioPath: existingRecord.dubbedAudioPath ?? "",
          subtitlesPath: existingRecord.subtitlesPath,
          elevenlabsProjectId: projectState.elevenlabsProjectId,
          elevenlabsLanguageId: existingRecord.elevenlabsLanguageId,
          syncGenerationId: existingRecord.syncGenerationId,
          reusedCachedOutput: true,
        });
        continue;
      }
      if (gate.code === "in_progress") {
        throw new Error(gate.reason);
      }
    }

    const attempt = (existingRecord?.attempt ?? 0) + 1;
    const safeLang = lang.replace(/[^A-Za-z0-9_-]/g, "_");
    const dubbedAudioPath = join(outDir, `${baseName}.${safeLang}.dubbed.wav`);
    const subtitlesPath = join(outDir, `${baseName}.${safeLang}.vtt`);
    const outputVideoPath = join(outDir, `${baseName}.${safeLang}.mp4`);

    projectState.languages[lang] = {
      language: lang,
      status: "processing",
      attempt,
      updatedAt: new Date().toISOString(),
    };
    await saveRouterState(stateFilePath, state);

    try {
      // ── STEP 1: DUB AUDIO (ElevenLabs Dubbing v2.5 or fal fallback) ────────
      let downloadedSubtitlesPath: string | undefined;
      let dubbedAudioRemoteUrl: string | undefined;

      if (elevenClient) {
        let projectId = projectState.elevenlabsProjectId;
        let languageId: string | undefined;

        if (!projectId) {
          emit?.({
            stage: "dub",
            language: lang,
            message: `Creating ElevenLabs ${dubModel} project (first language "${lang}" prepaid)...`,
          });
          const created = await elevenClient.createProject({
            filePath: options.sourceUrl ? undefined : absPath,
            sourceUrl: options.sourceUrl,
            modelId: dubModel,
            sourceLanguage: options.sourceLanguage,
            targetLanguage: lang,
            reference: `dub-router:${baseName}`,
            keyterms: options.keyterms,
          });
          projectId = created.project_id;
          projectState.elevenlabsProjectId = projectId;
          languageId = created.language_ids[0];
          projectState.updatedAt = new Date().toISOString();
          await saveRouterState(stateFilePath, state);
        }

        emit?.({
          stage: "dub",
          language: lang,
          message: `Waiting for ElevenLabs project ${projectId} to prepare...`,
        });
        const readyProject = await elevenClient.waitForProjectReady(projectId);

        if (!languageId) {
          const existingTargets = await elevenClient.listLanguageTargets(projectId);
          const match = existingTargets.find(
            (t) => t.target_language.toLowerCase() === lang.toLowerCase() && t.status !== "failed"
          );
          if (match) {
            languageId = match.language_id;
          } else {
            emit?.({
              stage: "dub",
              language: lang,
              message: `Adding target language "${lang}" to reused project ${projectId}...`,
            });
            const createdTarget = await elevenClient.createLanguageTarget({
              projectId,
              targetLanguage: lang,
            });
            languageId = createdTarget.language_id;
          }
        }

        projectState.languages[lang]!.elevenlabsLanguageId = languageId;
        await saveRouterState(stateFilePath, state);

        emit?.({
          stage: "dub",
          language: lang,
          message: `Dubbing "${lang}" with ${readyProject.model_id}...`,
        });
        const completedTarget = await elevenClient.waitForLanguageCompleted(
          projectId,
          languageId
        );

        const rawLosslessPath = join(outDir, ".dub-router", `${baseName}.${safeLang}.lossless`);
        await downloadToFile(completedTarget.outputs!.lossless_audio, rawLosslessPath);
        await extractAudioToWav({ inputMediaPath: rawLosslessPath, outputWavPath: dubbedAudioPath });
        dubbedAudioRemoteUrl = completedTarget.outputs!.lossless_audio;

        if (downloadSubtitles && completedTarget.outputs?.subtitles) {
          await downloadToFile(completedTarget.outputs.subtitles, subtitlesPath);
          downloadedSubtitlesPath = subtitlesPath;
        }
      } else if (falClient) {
        emit?.({
          stage: "dub",
          language: lang,
          message: `Submitting "${lang}" to fal-ai/elevenlabs/dubbing...`,
        });
        const falRes = await falClient.dubFromUrl({
          sourceUrl: options.sourceUrl!,
          targetLanguage: lang,
          sourceLanguage: options.sourceLanguage,
        });
        projectState.languages[lang]!.falRequestId = falRes.requestId;
        const rawFalPath = join(outDir, ".dub-router", `${baseName}.${safeLang}.fal.media`);
        await downloadToFile(falRes.audioUrl, rawFalPath);
        await extractAudioToWav({ inputMediaPath: rawFalPath, outputWavPath: dubbedAudioPath });
        dubbedAudioRemoteUrl = falRes.audioUrl;
      }

      // ── STEP 2: ROUTE TO BRANCH A (4K COPY MUX) OR BRANCH B (SYNC API v2) ──
      if (plan.route === "dub_only") {
        emit?.({
          stage: "mux",
          language: lang,
          message: `No talking face detected -> lossless ffmpeg stream-copy mux (native ${plan.probe.width}x${plan.probe.height} untouched)...`,
        });
        await muxAudioOntoVideo({
          sourceVideoPath: absPath,
          dubbedAudioPath,
          outputVideoPath,
        });
      } else {
        // Upload source video once as a reusable Sync asset (unless a public URL without FPS normalization is used)
        let videoRef: { assetId?: string; url?: string };
        if (options.sourceUrl && !options.normalizeFps) {
          videoRef = { url: options.sourceUrl };
        } else {
          if (!projectState.syncVideoAssetId) {
            emit?.({
              stage: "upload",
              language: lang,
              message: `Uploading source video to Sync asset library (reused across languages)...`,
            });
            const uploadedVideo = await syncClient!.uploadAsset({
              filePath: syncSourceVideoPath,
              type: "VIDEO",
              name: basename(syncSourceVideoPath),
            });
            projectState.syncVideoAssetId = uploadedVideo.id;
            await saveRouterState(stateFilePath, state);
          }
          videoRef = { assetId: projectState.syncVideoAssetId };
        }

        // Upload dubbed WAV as a Sync audio asset so signed URL expiration can never break long queues
        emit?.({
          stage: "upload",
          language: lang,
          message: `Uploading dubbed "${lang}" audio track to Sync...`,
        });
        const audioAsset = await syncClient!.uploadAsset({
          filePath: dubbedAudioPath,
          type: "AUDIO",
          name: basename(dubbedAudioPath),
        });
        const audioRef = audioAsset.id
          ? { assetId: audioAsset.id }
          : { url: dubbedAudioRemoteUrl };

        const syncPayload = buildSyncGeneratePayload({
          video: videoRef,
          audio: audioRef,
          model: syncModel,
          syncMode,
          segments: plan.route === "hybrid" ? plan.segments : undefined,
          outputFileName: `${baseName}_${safeLang}`,
        });

        const idempotencyKey = buildSyncIdempotencyKey({
          sourceFingerprint: fingerprint,
          language: lang,
          syncModel,
          syncMode,
          segments: plan.segments,
          attempt,
        });

        emit?.({
          stage: "sync",
          language: lang,
          message:
            plan.route === "hybrid"
              ? `Running Sync ${syncModel} on ${plan.cost.lipsyncSeconds}s talking segments (${plan.cost.skippedSeconds}s B-roll unbilled)...`
              : `Running Sync ${syncModel} on full speaker clip...`,
        });

        const { generation } = await syncClient!.createGeneration(syncPayload, idempotencyKey);
        projectState.languages[lang]!.syncGenerationId = generation.id;
        projectState.languages[lang]!.syncIdempotencyKey = idempotencyKey;
        await saveRouterState(stateFilePath, state);

        const completedSync = await syncClient!.waitForCompletion(generation.id);
        await downloadToFile(completedSync.outputUrl!, outputVideoPath);
      }

      projectState.languages[lang] = {
        ...projectState.languages[lang]!,
        status: "completed",
        dubbedAudioPath,
        subtitlesPath: downloadedSubtitlesPath,
        outputVideoPath,
        error: undefined,
        updatedAt: new Date().toISOString(),
      };
      projectState.updatedAt = new Date().toISOString();
      await saveRouterState(stateFilePath, state);

      emit?.({
        stage: "done",
        language: lang,
        message: `Saved ${outputVideoPath}`,
      });

      outputs.push({
        language: lang,
        route: plan.route,
        outputVideoPath,
        dubbedAudioPath,
        subtitlesPath: downloadedSubtitlesPath,
        elevenlabsProjectId: projectState.elevenlabsProjectId,
        elevenlabsLanguageId: projectState.languages[lang]!.elevenlabsLanguageId,
        syncGenerationId: projectState.languages[lang]!.syncGenerationId,
        reusedCachedOutput: false,
      });
    } catch (err) {
      projectState.languages[lang] = {
        ...projectState.languages[lang]!,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      };
      projectState.updatedAt = new Date().toISOString();
      await saveRouterState(stateFilePath, state);
      throw err;
    }
  }

  return {
    plan,
    outputs,
    stateFilePath,
  };
}

function dedupeLanguages(langs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of langs) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}

async function downloadToFile(url: string, destPath: string): Promise<void> {
  await mkdir(resolve(destPath, ".."), { recursive: true });
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download ${url} (${res.status} ${res.statusText})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(destPath, buf);
}
