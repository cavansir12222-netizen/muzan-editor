"use strict";

const fs = require("fs");
const config = require("./config");
const ff = require("./ffmpeg");
const { limiter } = require("./limiter");
const { buildVideoGraph, dimsFor, even } = require("./effects");

function parseProgressSeconds(line) {
  const separator = line.indexOf("=");
  if (separator < 0) return 0;
  const key = line.slice(0, separator);
  const value = line.slice(separator + 1);

  if (key === "out_time_us" || key === "out_time_ms") {
    const micro = Number(value);
    return Number.isFinite(micro) ? micro / 1000000 : 0;
  }
  if (key === "out_time") {
    const match = String(value).match(/(\d+):(\d+):([\d.]+)/);
    if (!match) return 0;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }
  return 0;
}

function buildPlanArgs(options) {
  const { video, audio, plan, format, duration, output } = options;

  if (!video) throw new Error("renderPlan: video gerekli");
  if (!output) throw new Error("renderPlan: output gerekli");

  const safeDuration = Math.min(config.MAX_DURATION, Math.max(1, Number(duration) || config.MAX_DURATION));
  const dims = dimsFor(format);
  const graph = buildVideoGraph(plan, format);
  const inputLimit = Math.min(config.MAX_DURATION * 2, safeDuration * (graph.speed || 1));

  const watermarkPath =
    config.WATERMARK_PATH && fs.existsSync(config.WATERMARK_PATH) ? config.WATERMARK_PATH : null;

  const args = [
    "-y",
    "-hide_banner",
    "-nostats",
    "-threads",
    "1",
    "-filter_threads",
    "1",
    "-filter_complex_threads",
    "1",
    "-t",
    String(inputLimit),
    "-i",
    video
  ];

  let inputIndex = 1;
  let audioIndex = null;
  if (audio) {
    args.push("-stream_loop", "-1", "-i", audio);
    audioIndex = inputIndex;
    inputIndex += 1;
  }

  let watermarkIndex = null;
  if (watermarkPath) {
    args.push("-i", watermarkPath);
    watermarkIndex = inputIndex;
    inputIndex += 1;
  }

  let filterComplex = graph.filterComplex;
  let videoOut = graph.videoOut;

  if (watermarkIndex !== null) {
    const watermarkWidth = even(dims.width * 0.14);
    const margin = 20;
    filterComplex +=
      `;[${watermarkIndex}:v]scale=${watermarkWidth}:-1,format=rgba,colorchannelmixer=aa=0.18[wmL]` +
      `;[${videoOut}][wmL]overlay=W-w-${margin}:H-h-${margin}[voutwm]`;
    videoOut = "voutwm";
  }

  args.push("-filter_complex", filterComplex);
  args.push("-map", `[${videoOut}]`);

  if (audio) {
    args.push("-map", `${audioIndex}:a:0`);
  } else {
    args.push("-map", "0:a?");
  }

  if (graph.speed !== 1 && (audio || options.hasAudio)) {
    args.push("-filter:a", `atempo=${graph.speed}`);
  }

  args.push(
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-preset",
    "ultrafast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-t",
    String(safeDuration),
    "-shortest",
    "-movflags",
    "+faststart",
    "-progress",
    "pipe:1",
    "-nostats",
    output
  );

  return {
    args,
    safeDuration,
    dims,
    graph,
    watermarkPath,
    audioIndex,
    watermarkIndex
  };
}

async function renderPlan(options) {
  const { onProgress } = options;
  const built = buildPlanArgs(options);
  const { args, safeDuration, dims, graph } = built;
  const output = options.output;
  const requestedTimeout = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.floor(requestedTimeout)
    : config.TIMEOUTS.render;

  const removeOutput = () => {
    try {
      if (fs.existsSync(output)) fs.unlinkSync(output);
    } catch (_) {}
  };

  let progressBuffer = "";
  const result = await ff.runFfmpegLimited(limiter, args, {
    timeoutMs,
    onStdout: chunk => {
      progressBuffer += chunk;
      const lines = progressBuffer.split(/\r?\n/);
      progressBuffer = lines.pop() || "";
      for (const line of lines) {
        const seconds = parseProgressSeconds(line);
        if (seconds > 0 && onProgress) {
          const percent = Math.min(99, Math.max(0, Math.floor((seconds / safeDuration) * 100)));
          onProgress(percent);
        }
      }
    }
  });

  if (result.timedOut) {
    removeOutput();
    const error = new Error("Plan render zaman aşımına uğradı (" + Math.round(timeoutMs / 1000) + " sn).");
    error.code = "RENDER_TIMEOUT";
    throw error;
  }

  if (result.code !== 0 || !fs.existsSync(output)) {
    removeOutput();
    const tail = (result.stderr || "").split("\n").slice(-6).join(" ").trim();
    const error = new Error("Plan render başarısız: " + (tail || "bilinmeyen hata"));
    error.code = "RENDER_FAILED";
    throw error;
  }

  const stat = fs.statSync(output);
  if (!stat.size) {
    removeOutput();
    const error = new Error("Plan render boş dosya üretti.");
    error.code = "RENDER_EMPTY";
    throw error;
  }

  return {
    ok: true,
    applied: graph.applied,
    speed: graph.speed,
    width: dims.width,
    height: dims.height,
    bytes: stat.size
  };
}

module.exports = { renderPlan, buildPlanArgs, parseProgressSeconds };
