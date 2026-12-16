"use strict";

const fs = require("fs");
const { spawn, spawnSync } = require("child_process");

const DEFAULT_MAX_STDOUT = 8 * 1024 * 1024;
const DEFAULT_MAX_STDERR = 1024 * 1024;

let _ffmpeg;
let _ffprobe;

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch (_) {
    return false;
  }
}

function looksLikePath(candidate) {
  return candidate.includes("/") || candidate.includes("\\");
}

function works(candidate) {
  if (!candidate) return false;
  if (looksLikePath(candidate) && !isFile(candidate)) return false;
  try {
    const result = spawnSync(candidate, ["-version"], {
      timeout: 10000,
      stdio: "ignore"
    });
    return result.status === 0;
  } catch (_) {
    return false;
  }
}

function resolveBinary(kind) {
  const cached = kind === "ffmpeg" ? _ffmpeg : _ffprobe;
  if (cached !== undefined) return cached;

  const candidates = [];

  if (kind === "ffmpeg") {
    if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
    try {
      const mod = require("ffmpeg-static");
      if (mod) candidates.push(mod);
    } catch (_) {}
    candidates.push("ffmpeg");
  } else {
    if (process.env.FFPROBE_PATH) candidates.push(process.env.FFPROBE_PATH);
    try {
      const mod = require("ffprobe-static");
      if (mod && mod.path) candidates.push(mod.path);
    } catch (_) {}
    candidates.push("ffprobe");
  }

  let chosen = null;
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (works(candidate)) {
      chosen = candidate;
      break;
    }
  }

  if (kind === "ffmpeg") _ffmpeg = chosen;
  else _ffprobe = chosen;
  return chosen;
}

function getFfmpeg() {
  const bin = resolveBinary("ffmpeg");
  if (!bin) throw new Error("FFmpeg bulunamadı (ffmpeg-static / PATH).");
  return bin;
}

function getFfprobe() {
  const bin = resolveBinary("ffprobe");
  if (!bin) throw new Error("FFprobe bulunamadı (ffprobe-static / PATH).");
  return bin;
}

function hasFfmpeg() {
  return Boolean(resolveBinary("ffmpeg"));
}

function hasFfprobe() {
  return Boolean(resolveBinary("ffprobe"));
}

function run(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const maxStdout = options.maxStdoutBytes || DEFAULT_MAX_STDOUT;
    const maxStderr = options.maxStderrBytes || DEFAULT_MAX_STDERR;
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;

    let child;
    try {
      child = spawn(bin, args, { env: options.env || process.env });
    } catch (error) {
      reject(error);
      return;
    }

    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            child.kill("SIGKILL");
          } catch (_) {}
        }, options.timeoutMs)
      : null;

    try {
      if (options.input) child.stdin.write(options.input);
      child.stdin.end();
    } catch (_) {}

    child.stdout.on("data", chunk => {
      if (outBytes < maxStdout) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      }
      if (options.onStdout) {
        try {
          options.onStdout(chunk.toString("utf8"));
        } catch (_) {}
      }
    });

    child.stderr.on("data", chunk => {
      if (errBytes < maxStderr) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
      if (options.onStderr) {
        try {
          options.onStderr(chunk.toString("utf8"));
        } catch (_) {}
      }
    });

    child.on("error", error => {
      if (timer) clearTimeout(timer);
      reject(error);
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({
        code,
        signal,
        timedOut,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString("utf8")
      });
    });
  });
}

function runFfmpeg(args, options = {}) {
  return run(getFfmpeg(), args, options);
}

function runFfprobe(args, options = {}) {
  return run(getFfprobe(), args, options);
}

async function withLimiter(limiter, task) {
  if (!limiter) return task();
  await limiter.acquire();
  try {
    return await task();
  } finally {
    limiter.release();
  }
}

function runFfmpegLimited(limiter, args, options = {}) {
  return withLimiter(limiter, () => runFfmpeg(args, options));
}

function parseRate(value) {
  if (!value || typeof value !== "string") return 0;
  const parts = value.split("/");
  const numerator = Number(parts[0]);
  const denominator = Number(parts[1] || 1);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return 0;
  }
  return numerator / denominator;
}

async function probe(file, timeoutMs) {
  const bin = getFfprobe();
  const result = await run(
    bin,
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      file
    ],
    { timeoutMs }
  );

  if (result.code !== 0) {
    throw new Error("ffprobe hatası: " + (result.stderr || "").slice(0, 200));
  }

  let data;
  try {
    data = JSON.parse(result.stdout.toString("utf8"));
  } catch (error) {
    throw new Error("ffprobe JSON okunamadı: " + error.message);
  }

  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find(stream => stream.codec_type === "video") || null;
  const audio = streams.find(stream => stream.codec_type === "audio") || null;

  let duration = Number(data.format && data.format.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    duration = Number(video && video.duration) || Number(audio && audio.duration) || 0;
  }

  return {
    duration,
    size: Number(data.format && data.format.size) || 0,
    formatName: (data.format && data.format.format_name) || "",
    width: video ? Number(video.width) || 0 : 0,
    height: video ? Number(video.height) || 0 : 0,
    fps: video ? parseRate(video.r_frame_rate || video.avg_frame_rate) : 0,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    videoCodec: video ? video.codec_name : null,
    audioCodec: audio ? audio.codec_name : null,
    audioChannels: audio ? Number(audio.channels) || 0 : 0,
    audioSampleRate: audio ? Number(audio.sample_rate) || 0 : 0
  };
}

async function probeDurationViaFfmpeg(file, timeoutMs) {
  const bin = getFfmpeg();
  const result = await run(
    bin,
    ["-hide_banner", "-nostdin", "-i", file],
    { timeoutMs }
  );
  const match = result.stderr.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  if (!match) return 0;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

module.exports = {
  getFfmpeg,
  getFfprobe,
  hasFfmpeg,
  hasFfprobe,
  run,
  runFfmpeg,
  runFfprobe,
  runFfmpegLimited,
  withLimiter,
  probe,
  probeDurationViaFfmpeg
};
