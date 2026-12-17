import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as ort from "onnxruntime-node";

import type { FaceBox, FrameAnalysis, TimeRange, VideoProbe } from "../types.js";
import { detectSpeechRanges } from "./mux.js";

const YUNET_INPUT_SIZE = 640;
const YUNET_STRIDES = [8, 16, 32] as const;
const NMS_IOU_THRESHOLD = 0.3;

export function resolveDefaultModelPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../models/face_detection_yunet_2023mar.onnx"),
    resolve(here, "../models/face_detection_yunet_2023mar.onnx"),
    resolve(process.cwd(), "models/face_detection_yunet_2023mar.onnx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `YuNet ONNX model not found. Looked in:\n${candidates.map((c) => `  - ${c}`).join("\n")}\n` +
      `Pass --model <path> or reinstall dub-router.`
  );
}

interface RawBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  score: number;
}

function iou(a: RawBox, b: RawBox): number {
  const ix1 = Math.max(a.x1, b.x1);
  const iy1 = Math.max(a.y1, b.y1);
  const ix2 = Math.min(a.x2, b.x2);
  const iy2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

function nms(boxes: RawBox[], iouThreshold: number): RawBox[] {
  boxes.sort((a, b) => b.score - a.score);
  const kept: RawBox[] = [];
  for (const box of boxes) {
    if (!kept.some((k) => iou(box, k) > iouThreshold)) {
      kept.push(box);
    }
  }
  return kept;
}

/**
 * Decodes YuNet 2023mar multi-stride ONNX outputs into source-resolution face bounding boxes.
 */
export function decodeYunetOutput(
  outputs: ort.InferenceSession.OnnxValueMapType,
  srcWidth: number,
  srcHeight: number,
  minScore: number
): FaceBox[] {
  const scale = Math.min(YUNET_INPUT_SIZE / srcWidth, YUNET_INPUT_SIZE / srcHeight);
  const rawBoxes: RawBox[] = [];

  for (const stride of YUNET_STRIDES) {
    const cls = outputs[`cls_${stride}`]?.data as Float32Array | undefined;
    const obj = outputs[`obj_${stride}`]?.data as Float32Array | undefined;
    const bbox = outputs[`bbox_${stride}`]?.data as Float32Array | undefined;
    if (!cls || !obj || !bbox) continue;

    const cols = Math.floor(YUNET_INPUT_SIZE / stride);
    const rows = Math.floor(YUNET_INPUT_SIZE / stride);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const cScore = Math.max(0, Math.min(1, cls[idx] ?? 0));
        const oScore = Math.max(0, Math.min(1, obj[idx] ?? 0));
        const score = Math.sqrt(cScore * oScore);
        if (score < minScore) continue;

        const cx = (c + (bbox[idx * 4 + 0] ?? 0)) * stride;
        const cy = (r + (bbox[idx * 4 + 1] ?? 0)) * stride;
        const w = Math.exp(bbox[idx * 4 + 2] ?? 0) * stride;
        const h = Math.exp(bbox[idx * 4 + 3] ?? 0) * stride;

        rawBoxes.push({
          x1: cx - w / 2,
          y1: cy - h / 2,
          x2: cx + w / 2,
          y2: cy + h / 2,
          score,
        });
      }
    }
  }

  const kept = nms(rawBoxes, NMS_IOU_THRESHOLD);
  const frameArea = Math.max(1, srcWidth * srcHeight);

  return kept
    .map((b) => {
      const x1 = Math.max(0, Math.min(srcWidth, Math.round(b.x1 / scale)));
      const y1 = Math.max(0, Math.min(srcHeight, Math.round(b.y1 / scale)));
      const x2 = Math.max(0, Math.min(srcWidth, Math.round(b.x2 / scale)));
      const y2 = Math.max(0, Math.min(srcHeight, Math.round(b.y2 / scale)));
      const area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
      return {
        x1,
        y1,
        x2,
        y2,
        score: Math.round(b.score * 1000) / 1000,
        areaRatio: Math.round((area / frameArea) * 10000) / 10000,
      };
    })
    .filter((b) => b.x2 > b.x1 && b.y2 > b.y1);
}

function bgr24FrameToChwFloat32(frame: Buffer, width: number, height: number, out: Float32Array): void {
  const plane = width * height;
  for (let i = 0; i < plane; i++) {
    const base = i * 3;
    out[i] = frame[base] ?? 0;
    out[plane + i] = frame[base + 1] ?? 0;
    out[2 * plane + i] = frame[base + 2] ?? 0;
  }
}

export function isTimeInRanges(timeSec: number, ranges: readonly TimeRange[], marginSec = 0.2): boolean {
  for (const r of ranges) {
    if (timeSec >= r.startSec - marginSec && timeSec <= r.endSec + marginSec) {
      return true;
    }
  }
  return false;
}

export interface DetectFramesOptions {
  sampleFps?: number;
  minFaceScore?: number;
  minFaceAreaRatio?: number;
  silenceDb?: number;
  minSilenceSec?: number;
  ignoreAudioVad?: boolean;
  modelPath?: string;
}

export interface DetectFramesResult {
  frames: FrameAnalysis[];
  speechRanges: TimeRange[];
}

/**
 * Streams sampled BGR24 frames from `ffmpeg` into YuNet ONNX (constant memory),
 * intersects detected faces with active audio speech ranges, and returns per-sample detections.
 */
export async function detectFrames(
  probe: VideoProbe,
  opts: DetectFramesOptions = {}
): Promise<DetectFramesResult> {
  const sampleFps = opts.sampleFps ?? 2;
  const minFaceScore = opts.minFaceScore ?? 0.6;
  const minFaceAreaRatio = opts.minFaceAreaRatio ?? 0.012;
  const modelPath = opts.modelPath ?? resolveDefaultModelPath();

  const [session, speechRanges] = await Promise.all([
    ort.InferenceSession.create(modelPath, {
      executionProviders: ["cpu"],
      logSeverityLevel: 3,
    }),
    opts.ignoreAudioVad || !probe.hasAudio
      ? Promise.resolve<TimeRange[]>([{ startSec: 0, endSec: probe.durationSec }])
      : detectSpeechRanges({
          filePath: probe.filePath,
          durationSec: probe.durationSec,
          silenceDb: opts.silenceDb,
          minSilenceSec: opts.minSilenceSec,
        }),
  ]);

  const frameBytes = YUNET_INPUT_SIZE * YUNET_INPUT_SIZE * 3;
  const chwBuffer = new Float32Array(3 * YUNET_INPUT_SIZE * YUNET_INPUT_SIZE);
  const inputName = session.inputNames[0] ?? "input";

  const frames: FrameAnalysis[] = [];
  let frameIndex = 0;

  const ff = spawn(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      probe.filePath,
      "-vf",
      `fps=${sampleFps},scale=${YUNET_INPUT_SIZE}:${YUNET_INPUT_SIZE}:force_original_aspect_ratio=decrease,pad=${YUNET_INPUT_SIZE}:${YUNET_INPUT_SIZE}:0:0:color=black`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "bgr24",
      "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  let stderrText = "";
  ff.stderr.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });

  const processFrame = async (frameBuf: Buffer): Promise<void> => {
    const timeSec = Math.round(((frameIndex + 0.5) / sampleFps) * 1000) / 1000;
    frameIndex++;
    if (timeSec > probe.durationSec + 0.5) return;

    bgr24FrameToChwFloat32(frameBuf, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE, chwBuffer);
    const tensor = new ort.Tensor("float32", chwBuffer, [1, 3, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE]);
    const out = await session.run({ [inputName]: tensor });
    const faces = decodeYunetOutput(out, probe.width, probe.height, minFaceScore);

    const hasQualifyingFace = faces.some((f) => f.areaRatio >= minFaceAreaRatio);
    const hasSpeech = opts.ignoreAudioVad || !probe.hasAudio ? true : isTimeInRanges(timeSec, speechRanges);

    frames.push({
      timeSec: Math.min(probe.durationSec, timeSec),
      faces,
      hasQualifyingFace,
      hasSpeech,
      isTalkingOnCamera: hasQualifyingFace && hasSpeech,
    });
  };

  let carry: Buffer = Buffer.alloc(0);
  const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
    ff.on("error", rejectExit);
    ff.on("close", resolveExit);
  });

  for await (const chunk of ff.stdout) {
    const buf = chunk as Buffer;
    carry = carry.length === 0 ? buf : Buffer.concat([carry, buf]);
    while (carry.length >= frameBytes) {
      const oneFrame = carry.subarray(0, frameBytes);
      carry = carry.subarray(frameBytes);
      await processFrame(oneFrame);
    }
  }

  const exitCode = await exitPromise;
  await session.release();

  if (exitCode !== 0 && frames.length === 0) {
    throw new Error(`ffmpeg frame extraction failed (code ${exitCode}): ${stderrText.trim()}`);
  }

  return { frames, speechRanges };
}
