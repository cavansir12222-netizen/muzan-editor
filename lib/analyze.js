"use strict";

const config = require("./config");
const ff = require("./ffmpeg");
const { limiter } = require("./limiter");

const SCDET_RE = /lavfi\.scd\.score:\s*([0-9.]+),\s*lavfi\.scd\.time:\s*([0-9.]+)/g;
const STATIC_THRESHOLD = 0.5;
const STATIC_MIN_SECONDS = 0.5;

function parseScenes(stderr) {
  const scenes = [];
  const text = stderr || "";
  let match;
  SCDET_RE.lastIndex = 0;
  while ((match = SCDET_RE.exec(text)) !== null) {
    const score = Number(match[1]);
    const time = Number(match[2]);
    if (Number.isFinite(time) && time >= 0) {
      scenes.push({ time, score: Number.isFinite(score) ? score : 0 });
    }
  }
  scenes.sort((a, b) => a.time - b.time);
  return scenes;
}

function parseMotionSamples(stdout) {
  const samples = [];
  let time = null;
  const lines = String(stdout || "").split(/\r?\n/);
  for (const line of lines) {
    const timeMatch = line.match(/pts_time:([0-9.]+)/);
    if (timeMatch) {
      time = Number(timeMatch[1]);
      continue;
    }
    const yMatch = line.match(/YAVG=([0-9.]+)/);
    if (yMatch && time !== null) {
      const value = Number(yMatch[1]);
      if (Number.isFinite(value)) samples.push({ time, value });
    }
  }
  return samples;
}

function summarizeMotion(samples) {
  if (!samples.length) return { avg: 0, peak: 0, samples: 0 };
  let sum = 0;
  let peak = 0;
  for (const sample of samples) {
    sum += sample.value;
    if (sample.value > peak) peak = sample.value;
  }
  return {
    avg: Number((sum / samples.length).toFixed(4)),
    peak: Number(peak.toFixed(4)),
    samples: samples.length
  };
}

function deriveStatic(samples, frameInterval, duration) {
  const segments = [];
  let run = null;

  const close = () => {
    if (!run) return;
    const end = Math.min(duration || Infinity, run.last + frameInterval);
    if (end - run.start >= STATIC_MIN_SECONDS) {
      segments.push({
        start: Number(run.start.toFixed(3)),
        end: Number(end.toFixed(3)),
        duration: Number((end - run.start).toFixed(3))
      });
    }
    run = null;
  };

  for (const sample of samples) {
    if (sample.value < STATIC_THRESHOLD) {
      if (!run) run = { start: sample.time, last: sample.time };
      else run.last = sample.time;
    } else {
      close();
    }
  }
  close();
  return segments;
}

async function analyzeVideo(file, options = {}) {
  const maxSeconds = Math.max(1, Math.floor(options.maxSeconds || config.ANALYZE_MAX_SECONDS));
  const analysis = {
    duration: 0,
    width: 0,
    height: 0,
    fps: 0,
    hasVideo: false,
    hasAudio: false,
    scenes: [],
    staticSegments: [],
    motionAvg: 0,
    motionPeak: 0,
    motionSamples: 0,
    keyMoments: [],
    truncated: false,
    analyzedSeconds: 0,
    errors: []
  };

  try {
    const meta = await ff.probe(file, config.TIMEOUTS.probe);
    analysis.duration = meta.duration || 0;
    analysis.width = meta.width || 0;
    analysis.height = meta.height || 0;
    analysis.fps = meta.fps || 0;
    analysis.hasVideo = meta.hasVideo;
    analysis.hasAudio = meta.hasAudio;
    analysis.size = meta.size;
  } catch (error) {
    analysis.errors.push("probe: " + error.message);
    try {
      const fallback = await ff.probeDurationViaFfmpeg(file, config.TIMEOUTS.probe);
      if (fallback) analysis.duration = fallback;
    } catch (inner) {
      analysis.errors.push("probeFallback: " + inner.message);
    }
  }

  const effectiveDuration = analysis.duration || maxSeconds;
  const window = Math.min(effectiveDuration, maxSeconds);
  analysis.truncated = effectiveDuration > maxSeconds;

  const filterGraph =
    `fps=${config.ANALYSIS_FPS},scale=${config.ANALYSIS_WIDTH}:-2,split=2[a][b];` +
    `[a]scdet=threshold=0.1[scd];` +
    `[b]tblend=all_mode=difference,signalstats,metadata=print:file=-[mot]`;

  const args = [
    "-hide_banner",
    "-nostdin",
    "-nostats",
    "-threads",
    "1",
    "-t",
    String(window),
    "-i",
    file,
    "-an",
    "-filter_complex",
    filterGraph,
    "-map",
    "[scd]",
    "-f",
    "null",
    "-",
    "-map",
    "[mot]",
    "-f",
    "null",
    "-"
  ];

  try {
    const result = await ff.runFfmpegLimited(limiter, args, {
      timeoutMs: config.TIMEOUTS.analyze,
      maxStdoutBytes: 4 * 1024 * 1024,
      maxStderrBytes: 1024 * 1024
    });

    if (result.timedOut) analysis.errors.push("analyze: zaman aşımı");
    if (result.code !== 0) {
      const tail = (result.stderr || "").split("\n").slice(-3).join(" ").trim();
      analysis.errors.push("analyze: " + (tail || "ffmpeg hata kodu " + result.code));
    }

    analysis.scenes = parseScenes(result.stderr);
    const samples = parseMotionSamples(result.stdout.toString("utf8"));
    const motion = summarizeMotion(samples);
    analysis.motionAvg = motion.avg;
    analysis.motionPeak = motion.peak;
    analysis.motionSamples = motion.samples;
    analysis.staticSegments = deriveStatic(samples, 1 / config.ANALYSIS_FPS, window);
    analysis.analyzedSeconds = Number(window.toFixed(3));
  } catch (error) {
    analysis.errors.push("analyze: " + error.message);
    analysis.analyzedSeconds = Number(window.toFixed(3));
  }

  analysis.keyMoments = analysis.scenes.map(scene => Number(scene.time.toFixed(3)));
  return analysis;
}

module.exports = {
  analyzeVideo,
  parseScenes,
  parseMotionSamples,
  summarizeMotion,
  deriveStatic
};
