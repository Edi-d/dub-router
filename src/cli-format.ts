import { basename } from "node:path";

import type { RoutePlan } from "./types.js";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

const c = {
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  blue: (s: string) => (useColor ? `\x1b[34m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
};

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, "0")}:${s.toFixed(1).padStart(4, "0")}`;
}

function fmtUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function renderTimelineBar(plan: RoutePlan, width = 48): string {
  const total = Math.max(0.001, plan.probe.durationSec);
  const cells: string[] = [];
  for (let i = 0; i < width; i++) {
    const t = ((i + 0.5) / width) * total;
    const seg = plan.segments.find((s) => t >= s.startSec && t <= s.endSec);
    if (seg?.lipsync) {
      cells.push(c.blue("█"));
    } else {
      cells.push(c.green("░"));
    }
  }
  return `[${cells.join("")}]`;
}

export function formatRoutePlan(plan: RoutePlan): string {
  const lines: string[] = [];
  const { probe, cost } = plan;

  const routeBadge =
    plan.route === "dub_only"
      ? c.green("DUB ONLY (Branch A: 4K untouched, 0 Sync calls)")
      : plan.route === "hybrid"
        ? c.cyan("HYBRID (Branch A + Branch B selective Sync segments)")
        : c.blue("FULL LIP-SYNC (Branch B: speaker on camera)");

  lines.push("");
  lines.push(c.bold(`dub-router analysis: ${basename(probe.filePath)}`));
  lines.push(
    c.dim(
      `${probe.width}x${probe.height} · ${probe.fps}fps${probe.isVfr ? " (VFR)" : ""} · ${probe.durationSec.toFixed(1)}s · ${probe.videoCodec}${probe.is4k ? " · 4K NATIVE" : ""}`
    )
  );
  lines.push("");
  lines.push(`  Route:     ${routeBadge}`);
  lines.push(
    `  Timeline:  ${renderTimelineBar(plan)}  ${c.green("░ b-roll/dub")}  ${c.blue("█ speaker/sync")}`
  );
  lines.push("");
  lines.push(c.bold("  Segments:"));
  for (const seg of plan.segments) {
    const range = `${fmtTime(seg.startSec)} -> ${fmtTime(seg.endSec)}`;
    const dur = `${seg.durationSec.toFixed(1)}s`.padStart(6);
    const label = seg.lipsync
      ? c.blue("SPEAKER -> Sync lip-sync    ")
      : c.green("B-ROLL  -> ElevenLabs dub   ");
    const bill = seg.lipsync ? c.dim("(billed)") : c.dim("(unbilled by Sync)");
    lines.push(`    ${range}  ${dur}   ${label} ${bill}`);
  }

  lines.push("");
  lines.push(c.bold("  Estimated API Cost (per target language):"));
  lines.push(
    `    Models:          ${cost.dubModel} + ${cost.syncModel} @ ${cost.effectiveFps}fps`
  );
  lines.push(
    `    Without router:  ${fmtUsd(cost.baselineTotalUsd).padStart(7)}  ${c.dim(`(100% clip -> Sync lip-sync)`)}`
  );
  lines.push(
    `    With router:     ${fmtUsd(cost.routedTotalUsd).padStart(7)}  ${c.dim(`(dub ${fmtUsd(cost.routedDubUsd)} + sync ${fmtUsd(cost.routedLipsyncUsd)} on ${cost.lipsyncSeconds.toFixed(1)}s)`)}`
  );
  lines.push(
    `    Savings:         ${c.green(c.bold(`${fmtUsd(cost.savingsUsd)} (-${cost.savingsPercent.toFixed(1)}%)`))}  ${c.dim(`(${cost.skippedSeconds.toFixed(1)}s skipped)`)}`
  );

  if (plan.warnings.length > 0) {
    lines.push("");
    lines.push(c.yellow("  Warnings:"));
    for (const w of plan.warnings) {
      lines.push(`    ! ${w}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}
