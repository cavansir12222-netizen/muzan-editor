"use strict";

const config = require("./config");
const ff = require("./ffmpeg");
const { limiter } = require("./limiter");
const quality = require("./quality");

const SCDET_RE = /lavfi\.scd\.score:\s*([0-9.]+),\s*lavfi\.scd\.time:\s*([0-9.]+)/g;
const STATIC_THRESHOLD = 0.5;
const STATIC_MIN_SECONDS = 0.5;
const COLOR_KEYS = {
  YAVG: "yAvg",
  UAVG: "uAvg",
  VAVG: "vAvg",
  SATAVG: "satAvg",
  HUEAVG: "hueAvg",
  YDIF: "yDiff",
  UDIF: "uDiff",
  VDIF: "vDiff"
};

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

function parseColorSamples(stdout) {
  const samples = [];
  let current = null;
  const lines = String(stdout || "").split(/\r?\n/);

  const flush = () => {
    if (current && Object.keys(current).length > 1) samples.push(current);
    current = null;
  };

  for (const line of lines) {
    const timeMatch = line.match(/pts_time:([0-9.]+)/);
    if (timeMatch) {
      flush();
      current = { time: Number(timeMatch[1]) };
      continue;
    }
    const keyMatch = line.match(/lavfi\.signalstats\.([A-Z]+)=([0-9.]+)/);
    if (keyMatch && current) {
      const key = COLOR_KEYS[keyMatch[1]];
      if (key) current[key] = Number(keyMatch[2]);
    }
  }
  flush();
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

function averageColor(samples) {
  const valid = (samples || []).filter(sample => sample && Number.isFinite(sample.time));
  if (!valid.length) return null;
  const keys = ["yAvg", "uAvg", "vAvg", "satAvg", "hueAvg"];
  const totals = {};
  const counts = {};
  for (const key of keys) {
    totals[key] = 0;
    counts[key] = 0;
  }
  for (const sample of valid) {
    for (const key of keys) {
      if (Number.isFinite(sample[key])) {
        totals[key] += sample[key];
        counts[key] += 1;
      }
    }
  }
  const result = {};
  for (const key of keys) {
    if (counts[key]) result[key] = Number((totals[key] / counts[key]).toFixed(3));
  }
  return Object.keys(result).length ? result : null;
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

function buildShotBounds(limit, scenes, minShot) {
  const bounds = [0];
  for (const scene of scenes || []) {
    const time = Number(scene && scene.time);
    if (!Number.isFinite(time) || time <= 0.05 || time >= limit - 0.05) continue;
    if (time - bounds[bounds.length - 1] > 0.05) bounds.push(time);
  }
  bounds.push(limit);
  bounds.sort((a, b) => a - b);

  const cleaned = [];
  for (const value of bounds) {
    if (!cleaned.length || value - cleaned[cleaned.length - 1] > 0.05) cleaned.push(value);
  }
  if (cleaned[0] !== 0) cleaned.unshift(0);
  if (cleaned[cleaned.length - 1] !== limit) cleaned.push(limit);

  const raw = [];
  for (let index = 0; index < cleaned.length - 1; index += 1) {
    raw.push({ start: cleaned[index], end: cleaned[index + 1] });
  }

  const merged = [];
  for (const shot of raw) {
    const last = merged[merged.length - 1];
    if (last && shot.end - last.start < minShot) {
      last.end = shot.end;
    } else {
      merged.push({ ...shot });
    }
  }
  if (merged.length > 1) {
    const last = merged[merged.length - 1];
    if (last.end - last.start < minShot) {
      const previous = merged[merged.length - 2];
      previous.end = last.end;
      merged.pop();
    }
  }
  return merged;
}

function overlapDuration(intervals, shot) {
  let total = 0;
  for (const interval of intervals || []) {
    const start = Math.max(shot.start, Number(interval.start));
    const end = Math.min(shot.end, Number(interval.end));
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) total += end - start;
  }
  return total;
}

function attachShots(analysis, options = {}) {
  const minShot = Math.max(0.25, Number(options.minShot || config.EDIT_MIN_SHOT_SECONDS) || 0.75);
  const limit = Number(analysis && analysis.analyzedSeconds) || Number(analysis && analysis.duration) || 0;
  const motionSamples = Array.isArray(options.motionSamples) ? options.motionSamples : [];
  const colorSamples = Array.isArray(options.colorSamples) ? options.colorSamples : [];
  const staticSegments = Array.isArray(analysis && analysis.staticSegments) ? analysis.staticSegments : [];

  if (!limit || limit <= 0) {
    analysis.shots = [];
    return analysis;
  }

  const bounds = buildShotBounds(limit, analysis && analysis.scenes, minShot);
  const shots = bounds.map((bound, index) => {
    const start = Number(bound.start.toFixed(3));
    const end = Number(bound.end.toFixed(3));
    const duration = Number((end - start).toFixed(3));
    const shotMotion = motionSamples.filter(sample => sample.time >= start && sample.time < end);
    const shotColor = colorSamples.filter(sample => sample.time >= start && sample.time < end);
    const motion = summarizeMotion(shotMotion);
    const color = averageColor(shotColor);
    const pinkScore = quality.pinkScoreFromColor(color);
    const shakeScore = quality.shakeScoreFromMotion(shotMotion);
    const staticSeconds = overlapDuration(staticSegments, { start, end });
    const staticRatio = duration > 0 ? Number(Math.min(1, staticSeconds / duration).toFixed(4)) : 0;
    let peakTime = (start + end) / 2;
    let peakValue = -1;
    for (const sample of shotMotion) {
      if (sample.value > peakValue) {
        peakValue = sample.value;
        peakTime = sample.time;
      }
    }
    const metrics = {
      motionAvg: motion.avg,
      motionPeak: motion.peak,
      pinkScore,
      shakeScore,
      staticRatio,
      color
    };
    const score = quality.qualityScore(metrics);
    return {
      id: index,
      start,
      end,
      duration,
      motionAvg: motion.avg,
      motionPeak: motion.peak,
      motionJerk: shakeScore,
      peakTime: Number(peakTime.toFixed(3)),
      staticRatio,
      color,
      pinkScore,
      shakeScore,
      qualityScore: score,
      energyScore: quality.motionQualityScore(motion.avg, motion.peak)
    };
  });

  analysis.shots = shots;
  return analysis;
}

async function analyzeColorSamples(file, window) {
  const filter = `fps=${config.COLOR_ANALYSIS_FPS},scale=${Math.min(160, config.ANALYSIS_WIDTH)}:-2,signalstats,metadata=print:file=-`;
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
    "-vf",
    filter,
    "-f",
    "null",
    "-"
  ];
  const result = await ff.runFfmpegLimited(limiter, args, {
    timeoutMs: Math.min(config.TIMEOUTS.color || config.TIMEOUTS.analyze, config.TIMEOUTS.analyze),
    maxStdoutBytes: 4 * 1024 * 1024,
    maxStderrBytes: 512 * 1024
  });
  if (result.code !== 0) {
    throw new Error("renk analizi ffmpeg hata kodu " + result.code);
  }
  return parseColorSamples(result.stdout.toString("utf8"));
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
    color: null,
    colorSamples: 0,
    pinkScore: 0,
    shakeScore: 0,
    qualityScore: 0,
    energyScore: 0,
    shots: [],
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

  let motionSamples = [];
  let colorSamples = [];
  let motionOk = false;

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
    } else {
      motionOk = true;
    }

    analysis.scenes = parseScenes(result.stderr);
    motionSamples = parseMotionSamples(result.stdout.toString("utf8"));
    const motion = summarizeMotion(motionSamples);
    analysis.motionAvg = motion.avg;
    analysis.motionPeak = motion.peak;
    analysis.motionSamples = motion.samples;
    analysis.staticSegments = deriveStatic(motionSamples, 1 / config.ANALYSIS_FPS, window);
    if (motionOk) analysis.analyzedSeconds = Number(window.toFixed(3));
  } catch (error) {
    analysis.errors.push("analyze: " + error.message);
  }

  const colorWindow = motionOk ? window : Math.min(window, 60);
  try {
    colorSamples = await analyzeColorSamples(file, colorWindow);
    analysis.colorSamples = colorSamples.length;
    analysis.color = averageColor(colorSamples);
    analysis.pinkScore = quality.pinkScoreFromColor(analysis.color);
  } catch (error) {
    analysis.errors.push("color: " + error.message);
  }

  analysis.shakeScore = quality.shakeScoreFromMotion(motionSamples);
  analysis.qualityScore = quality.qualityScore({
    motionAvg: analysis.motionAvg,
    motionPeak: analysis.motionPeak,
    pinkScore: analysis.pinkScore,
    shakeScore: analysis.shakeScore,
    staticRatio: analysis.staticSegments.reduce((sum, segment) => sum + segment.duration, 0) / Math.max(1, analysis.analyzedSeconds || window),
    color: analysis.color
  });
  analysis.energyScore = quality.motionQualityScore(analysis.motionAvg, analysis.motionPeak);

  attachShots(analysis, { motionSamples, colorSamples, minShot: options.minShot });
  analysis.keyMoments = analysis.scenes.map(scene => Number(scene.time.toFixed(3)));
  return analysis;
}

module.exports = {
  analyzeVideo,
  parseScenes,
  parseMotionSamples,
  parseColorSamples,
  summarizeMotion,
  averageColor,
  deriveStatic,
  buildShotBounds,
  attachShots
};
