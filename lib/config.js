"use strict";

const path = require("path");

function num(name, def) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : def;
}

function bool(name, def) {
  const value = process.env[name];
  if (value === undefined || value === "") return def;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

const ROOT = process.env.MUZAN_ROOT || "/tmp/muzan-editor";

module.exports = {
  ROOT,
  UPLOADS: path.join(ROOT, "uploads"),
  OUTPUTS: path.join(ROOT, "outputs"),

  MAX_DURATION: 20,

  ANALYSIS_ENABLED: bool("ANALYSIS_ENABLED", true),
  AUTO_EDIT: bool("AUTO_EDIT", true),
  RENDER_ENGINE: (process.env.RENDER_ENGINE || "plan").toLowerCase(),
  BEAT_ENGINE: (process.env.BEAT_ENGINE || "music-tempo").toLowerCase(),

  RENDER_CONCURRENCY: Math.max(1, Math.floor(num("RENDER_CONCURRENCY", 1))),

  ANALYSIS_WIDTH: Math.max(64, Math.floor(num("ANALYSIS_WIDTH", 320))),
  ANALYSIS_FPS: Math.max(1, Math.floor(num("ANALYSIS_FPS", 5))),
  COLOR_ANALYSIS_FPS: Math.max(1, Math.floor(num("COLOR_ANALYSIS_FPS", 2))),
  ANALYZE_MAX_SECONDS: Math.max(1, Math.floor(num("ANALYZE_MAX_SECONDS", 120))),
  BEAT_MAX_SECONDS: Math.max(5, Math.floor(num("BEAT_MAX_SECONDS", 30))),

  EDIT_MIN_SHOT_SECONDS: num("EDIT_MIN_SHOT_SECONDS", 0.75),
  EDIT_MAX_SEGMENTS: Math.max(2, Math.floor(num("EDIT_MAX_SEGMENTS", 12))),
  EDIT_BEATS_PER_SEGMENT: Math.max(1, Math.floor(num("EDIT_BEATS_PER_SEGMENT", 4))),

  PINK_GUARD: bool("PINK_GUARD", true),
  SHAKE_GUARD: bool("SHAKE_GUARD", true),
  DESHAKE: bool("DESHAKE", true),
  PINK_THRESHOLD: num("PINK_THRESHOLD", 0.55),
  SHAKE_THRESHOLD: num("SHAKE_THRESHOLD", 0.55),

  MAX_UPLOAD_BYTES: Math.max(1, Math.floor(num("MAX_UPLOAD_MB", 500))) * 1024 * 1024,

  WATERMARK_PATH: process.env.WATERMARK_PATH || "",

  TIMEOUTS: {
    probe: num("PROBE_TIMEOUT_MS", 15000),
    analyze: num("ANALYZE_TIMEOUT_MS", 60000),
    color: num("COLOR_TIMEOUT_MS", 30000),
    beat: num("BEAT_TIMEOUT_MS", 30000),
    render: num("RENDER_TIMEOUT_MS", 5 * 60 * 1000),
    legacyRender: num("LEGACY_RENDER_TIMEOUT_MS", 3 * 60 * 1000),
    jobDeadline: num("JOB_DEADLINE_MS", 7 * 60 * 1000)
  }
};
