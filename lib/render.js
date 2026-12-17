"use strict";

const fs = require("fs");
const config = require("./config");
const ff = require("./ffmpeg");
const { limiter } = require("./limiter");
const { buildVideoGraph, buildEditGraph, dimsFor, even } = require("./effects");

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

function buildEditAudioGraph(edl, audioIndex, hasSourceAudio) {
  const segments = edl.segments || [];
  const target = Number(edl.targetDuration) || 0;
  const parts = [];

  const musicOffset = Math.max(0, Number(edl.musicOffset) || 0);
  if (audioIndex !== null && audioIndex !== undefined) {
    const end = musicOffset + target;
    parts.push(
      `[${audioIndex}:a]atrim=start=${musicOffset.toFixed(3)}:end=${end.toFixed(3)},` +
        `asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.05,` +
        `afade=t=out:st=${Math.max(0, target - 0.08).toFixed(3)}:d=0.08,aresample=44100[aout]`
    );
    return { filterGraph: parts.join(";"), audioOut: "aout", source: "music" };
  }

  if (!hasSourceAudio || !segments.length) {
    return { filterGraph: "", audioOut: null, source: null };
  }

  if (segments.length === 1) {
    parts.push(`[0:a]anull[as0]`);
  } else {
    parts.push(`[0:a]asplit=${segments.length}${segments.map((_, index) => `[as${index}]`).join("")}`);
  }

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const srcStart = Number(segment.srcStart);
    const srcEnd = Number(segment.srcEnd);
    const speed = Math.min(2, Math.max(0.5, Number(segment.speed) || 1));
    const duration = Math.max(0.05, Number(segment.outEnd) - Number(segment.outStart) || Number(segment.duration) || 0.05);
    const chain = [
      `atrim=start=${srcStart.toFixed(3)}:end=${srcEnd.toFixed(3)}`,
      "asetpts=PTS-STARTPTS"
    ];
    if (Math.abs(speed - 1) > 0.0005) chain.push(`atempo=${speed}`);
    chain.push(`apad,atrim=start=0:end=${duration.toFixed(3)}`, "aresample=44100");
    parts.push(`[as${index}]${chain.join(",")}[aseg${index}]`);
  }

  if (segments.length === 1) {
    parts.push(`[aseg0]anull[aout]`);
  } else {
    parts.push(`${segments.map((_, index) => `[aseg${index}]`).join("")}concat=n=${segments.length}:v=0:a=1[aout]`);
  }

  return { filterGraph: parts.join(";"), audioOut: "aout", source: "original" };
}

function buildEditArgs(options) {
  const { video, audio, plan, format, output } = options;
  if (!video) throw new Error("renderEditPlan: video gerekli");
  if (!output) throw new Error("renderEditPlan: output gerekli");
  if (!plan || !plan.edl) throw new Error("renderEditPlan: plan.edl gerekli");

  const edl = plan.edl;
  const target = Math.min(config.MAX_DURATION, Math.max(0.1, Number(edl.targetDuration) || Number(plan.duration) || config.MAX_DURATION));
  const graph = buildEditGraph(plan, format, { edl });
  const dims = dimsFor(format);

  const watermarkPath =
    config.WATERMARK_PATH && fs.existsSync(config.WATERMARK_PATH) ? config.WATERMARK_PATH : null;

  const srcEnds = edl.segments.map(segment => Number(segment.srcEnd)).filter(Number.isFinite);
  const maxSrcEnd = srcEnds.length ? Math.max(...srcEnds) : target;
  const inputLimit = Math.min(config.ANALYZE_MAX_SECONDS + 1, Math.max(0.5, maxSrcEnd + 0.5));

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
    String(Number(inputLimit.toFixed(3))),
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

  const audioGraph = buildEditAudioGraph(edl, audioIndex, Boolean(options.hasAudio));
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

  if (audioGraph.filterGraph) filterComplex += ";" + audioGraph.filterGraph;

  args.push("-filter_complex", filterComplex);
  args.push("-map", `[${videoOut}]`);

  if (audioGraph.audioOut) {
    args.push("-map", `[${audioGraph.audioOut}]`);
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
    String(Number(target.toFixed(3))),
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
    target,
    dims,
    graph,
    watermarkPath,
    audioIndex,
    watermarkIndex,
    audioSource: audioGraph.source
  };
}

async function renderEditPlan(options) {
  const { onProgress } = options;
  const output = options.output;
  const built = buildEditArgs(options);
  const { args, target, dims, graph } = built;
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
          const percent = Math.min(99, Math.max(0, Math.floor((seconds / target) * 100)));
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
    const tail = (result.stderr || "").split("\n").slice(-8).join(" ").trim();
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

  let meta = null;
  try {
    meta = await ff.probe(output, config.TIMEOUTS.probe);
  } catch (error) {
    removeOutput();
    const wrapped = new Error("Plan render çıktısı doğrulanamadı: " + error.message);
    wrapped.code = "RENDER_INVALID";
    throw wrapped;
  }

  const duration = Number(meta.duration) || 0;
  const minDuration = Math.min(0.2, target * 0.5);
  if (!meta.hasVideo || !(duration > minDuration) || duration > target + 0.35) {
    removeOutput();
    const error = new Error(
      `Plan render çıktısı geçersiz (video=${meta.hasVideo}, süre=${duration.toFixed(3)} / hedef=${target.toFixed(3)}).`
    );
    error.code = "RENDER_INVALID";
    throw error;
  }
  if (meta.width !== dims.width || meta.height !== dims.height) {
    removeOutput();
    const error = new Error(
      `Plan render çözünürlüğü hatalı (${meta.width}x${meta.height}, beklenen ${dims.width}x${dims.height}).`
    );
    error.code = "RENDER_INVALID";
    throw error;
  }
  if (numberMissing(target, duration)) {
    removeOutput();
    const error = new Error(
      `Plan render süresi hedefe ulaşmadı (${duration.toFixed(3)} / ${target.toFixed(3)} sn).`
    );
    error.code = "RENDER_INVALID";
    throw error;
  }

  return {
    ok: true,
    applied: graph.applied,
    speed: 1,
    width: dims.width,
    height: dims.height,
    bytes: stat.size,
    duration: Number(duration.toFixed(3)),
    targetDuration: Number(target.toFixed(3)),
    segments: graph.segments,
    audioSource: built.audioSource
  };
}

function numberMissing(target, actual) {
  if (target < 0.6) return false;
  return actual < target - 0.45;
}

module.exports = {
  renderPlan,
  renderEditPlan,
  buildPlanArgs,
  buildEditArgs,
  buildEditAudioGraph,
  parseProgressSeconds
};
