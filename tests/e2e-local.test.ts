import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { muxAudioOntoVideo } from "../src/core/mux.js";
import { probeVideo } from "../src/core/probe.js";
import { analyzeVideo } from "../src/router.js";

const execFileAsync = promisify(execFile);

describe("local ffmpeg + ONNX end-to-end verification", () => {
  it("detects faceless 4K video as dub_only and remuxes lossless without downscaling", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dub-router-test-"));
    try {
      const srcVideo = join(dir, "faceless-4k.mp4");
      const dubbedAudio = join(dir, "dubbed.wav");
      const outVideo = join(dir, "out.de.mp4");

      // Generate a tiny 3s 4K faceless test clip + replacement audio track
      await execFileAsync("ffmpeg", [
        "-y",
        "-f", "lavfi", "-i", "color=c=0x1d6cf6:s=3840x2160:r=25:d=3",
        "-f", "lavfi", "-i", "sine=frequency=320:sample_rate=44100:duration=3",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
        "-c:a", "aac", "-shortest",
        srcVideo,
      ]);

      await execFileAsync("ffmpeg", [
        "-y",
        "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=44100:duration=3",
        "-acodec", "pcm_s16le",
        dubbedAudio,
      ]);

      const plan = await analyzeVideo(srcVideo, { sampleFps: 1 });
      expect(plan.route).toBe("dub_only");
      expect(plan.probe.is4k).toBe(true);
      expect(plan.native4kPreserved).toBe(true);
      expect(plan.cost.lipsyncSeconds).toBe(0);

      await muxAudioOntoVideo({
        sourceVideoPath: srcVideo,
        dubbedAudioPath: dubbedAudio,
        outputVideoPath: outVideo,
      });

      const outProbe = await probeVideo(outVideo);
      expect(outProbe.width).toBe(3840);
      expect(outProbe.height).toBe(2160);
      expect(outProbe.is4k).toBe(true);
      expect(outProbe.hasAudio).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
