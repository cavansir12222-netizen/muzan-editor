"use strict";

const { PLAN_VERSION, validatePlan } = require("./planSchema");
const config = require("./config");
const { buildEdl } = require("./select");

const RE = {
  zoom: /(zoom|yakınlaş|yaklas|push.?in|punch|yaklaş)/i,
  shake: /(shake|sars|sarsıntı|tremor|sallan)/i,
  flash: /(flash|flaş|flas|strobe|patla)/i,
  beatSync: /(beat|ritim|rhythm|drop|senkron|sync|bpm|tempo)/i,
  velocity: /(velocity|hız|hiz|speed|ramp|hızlan|hizlan)/i,
  slowmo: /(slow.?mo|yavaşlat|yavaslat|yavaş çekim|yavas cekim|ağır çekim|agir cekim|slow motion)/i,
  glow: /(glow|parıltı|parilti|neon|bloom)/i,
  motionBlur: /(motion.?blur|hareket.?bulan)/i,
  rgbSplit: /(rgb|split|kromatik|chromatic|glitch)/i,
  colorGrade: /(renk|color|grade|ton|curves|sinematik|cinematic|karanlık|dark|sıcak|soğuk|sicak|soguk)/i,
  grayscale: /(siyah.?beyaz|black.?white|grayscale|mono)/i,
  vignette: /(vignette|vinyet)/i,
  sharp: /(keskin|sharp|netleş|netles)/i,
  blur: /(bulanık|bulanik|blur|soft)/i,
  mirror: /(ayna|mirror|flip|ters)/i
};

const STYLE_RULES = [
  { name: "phonk", re: /phonk/i },
  { name: "cinematic", re: /(sinematik|cinematic|film)/i },
  { name: "vintage", re: /(vintage|retro|eski)/i },
  { name: "dark", re: /(karanlık|dark|moody|gothic)/i }
];

const HIGH_ENERGY_RE = /(hızlı|hizli|fast|hard|agresif|aggressive|drop|phonk|patla|sert)/i;
const LOW_ENERGY_RE = /(yavaş|yavas|slow|sakin|soft|chill|huzurlu)/i;
const DARK_RE = /(karanlık|dark|moody|gothic|siyah)/i;
const WARM_RE = /(sıcak|sicak|warm|orange|turuncu|altın|altin)/i;
const COLD_RE = /(soğuk|soguk|cold|mavi|blue|buz)/i;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function detectEffects(prompt) {
  const effects = new Set();
  const flags = {};

  for (const [name, re] of Object.entries(RE)) {
    if (name === "blur" || name === "motionBlur" || name === "velocity" || name === "slowmo") continue;
    if (re.test(prompt)) effects.add(name);
  }

  if (RE.motionBlur.test(prompt)) effects.add("motionBlur");
  else if (RE.blur.test(prompt)) effects.add("blur");

  flags.velocity = RE.velocity.test(prompt);
  flags.slowmo = RE.slowmo.test(prompt);
  flags.beatSync = RE.beatSync.test(prompt);

  return { effects, flags };
}

function detectStyle(prompt) {
  for (const rule of STYLE_RULES) {
    if (rule.re.test(prompt)) return rule.name;
  }
  return "custom";
}

function detectMood(prompt, style) {
  if (DARK_RE.test(prompt) || style === "dark") return "dark";
  if (WARM_RE.test(prompt)) return "warm";
  if (COLD_RE.test(prompt)) return "cold";
  return "neutral";
}

function detectEnergy(prompt) {
  const high = HIGH_ENERGY_RE.test(prompt);
  const low = LOW_ENERGY_RE.test(prompt);
  if (high) return "high";
  if (low) return "low";
  return "medium";
}

function beatAnchors(beats, duration) {
  const list = beats && Array.isArray(beats.beats) ? beats.beats : [];
  const anchors = list
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value > 0 && value < duration)
    .sort((a, b) => a - b);

  if (anchors.length >= 2) return anchors.slice(0, 31);

  const periodic = [];
  const step = Math.max(1.5, duration / 8);
  for (let time = step; time < duration - 0.05; time += step) {
    periodic.push(Number(time.toFixed(3)));
  }
  return periodic.slice(0, 15);
}

function buildTimeline(duration, anchors, effects, flags) {
  const bounds = [0, ...anchors, duration]
    .map(value => Number(value))
    .filter(value => value >= 0 && value <= duration)
    .sort((a, b) => a - b);

  const cleaned = [];
  for (const value of bounds) {
    if (!cleaned.length || value - cleaned[cleaned.length - 1] > 0.08) cleaned.push(value);
  }
  if (cleaned[cleaned.length - 1] !== duration) cleaned.push(duration);

  const timeline = [];
  for (let index = 0; index < cleaned.length - 1; index += 1) {
    const start = cleaned[index];
    const end = cleaned[index + 1];
    const segmentEffects = [];

    if (effects.has("zoom")) segmentEffects.push(index % 2 === 0 ? "zoomIn" : "zoomOut");
    if (effects.has("flash") && (flags.beatSync || index % 2 === 0)) segmentEffects.push("flash");

    timeline.push({
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      speed: 1,
      effects: segmentEffects
    });
  }

  if (!timeline.length) {
    timeline.push({ start: 0, end: duration, speed: 1, effects: [] });
  }

  return timeline;
}

function computeSpeed(energy, style, flags) {
  if (flags.slowmo && !flags.velocity) return 0.5;
  if (flags.velocity || energy === "high" || style === "phonk") return 1.15;
  return 1;
}

function fallbackPlan(input) {
  const duration = clamp(Number(input.duration) || config.MAX_DURATION, 1, config.MAX_DURATION);
  return {
    version: PLAN_VERSION,
    duration,
    format: input.format || "tiktok",
    intent: { style: "custom", mood: "neutral", energy: "medium" },
    effects: [],
    timeline: [{ start: 0, end: duration, speed: 1, effects: [] }],
    beatSync: { enabled: false, bpm: null, anchorBeats: [] },
    speed: 1,
    source: "fallback"
  };
}

async function buildPlan(input = {}) {
  const prompt = String(input.prompt || "");
  const duration = clamp(Number(input.duration) || config.MAX_DURATION, 1, config.MAX_DURATION);
  const format = String(input.format || "tiktok");

  if (!prompt.trim()) return fallbackPlan(input);

  const style = detectStyle(prompt);
  const mood = detectMood(prompt, style);
  const energy = detectEnergy(prompt);
  const { effects, flags } = detectEffects(prompt);

  const beatSyncEnabled = Boolean(flags.beatSync || (effects.has("flash") && input.beats && input.beats.beats && input.beats.beats.length));
  if (beatSyncEnabled) effects.add("beatSync");

  const anchors = beatAnchors(input.beats, duration);
  const speed = computeSpeed(energy, style, flags);

  const ordered = [];
  for (const name of ["grayscale", "colorGrade", "vignette", "glow", "rgbSplit", "motionBlur", "blur", "sharp", "zoom", "shake", "flash", "mirror", "beatSync"]) {
    if (effects.has(name)) ordered.push(name);
  }

  const intent = { style, mood, energy };
  const edl = buildEdl({
    analysis: input.analysis || null,
    beats: input.beats || null,
    duration,
    audioDuration: input.audioDuration || null,
    effects: ordered,
    flags,
    intent
  });

  const timeline = edl.segments.length
    ? edl.segments.map(segment => ({
        start: segment.outStart,
        end: segment.outEnd,
        speed: segment.speed,
        effects: segment.effects.slice()
      }))
    : buildTimeline(duration, anchors, effects, flags);

  const hasBeatAnchors = Array.isArray(edl.flashAnchors) && edl.flashAnchors.length > 0;
  const plan = {
    version: PLAN_VERSION,
    duration,
    format,
    intent,
    effects: ordered,
    timeline,
    beatSync: {
      enabled: beatSyncEnabled || Boolean(input.beats && input.beats.beats && input.beats.beats.length),
      bpm: input.beats && input.beats.bpm ? input.beats.bpm : null,
      anchorBeats: hasBeatAnchors ? edl.flashAnchors.slice() : anchors
    },
    speed,
    source: "rules",
    targetDuration: edl.targetDuration,
    edl
  };

  const validation = validatePlan(plan);
  if (!validation.ok) {
    plan.validationErrors = validation.errors;
  }

  return plan;
}

module.exports = {
  buildPlan,
  detectEffects,
  detectStyle,
  detectMood,
  detectEnergy,
  beatAnchors,
  computeSpeed,
  fallbackPlan
};
