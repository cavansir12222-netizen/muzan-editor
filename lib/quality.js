"use strict";

const config = require("./config");

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function clamp01(value) {
  return clamp(Number(value) || 0, 0, 1);
}

function pinkScoreFromColor(sample) {
  if (!sample) return 0;
  const uAvg = Number(sample.uAvg);
  const vAvg = Number(sample.vAvg);
  const satAvg = Number(sample.satAvg);
  if (!Number.isFinite(uAvg) || !Number.isFinite(vAvg)) return 0;

  const uDev = Math.max(0, (uAvg - 128) / 128);
  const vDev = Math.max(0, (vAvg - 128) / 128);
  const satN = Number.isFinite(satAvg) ? clamp01(satAvg / 160) : 0;
  const score = vDev * (0.35 + uDev) * 1.8 + satN * 0.15 - 0.12;
  return Number(clamp01(score).toFixed(4));
}

function shakeScoreFromMotion(samples) {
  const values = (Array.isArray(samples) ? samples : [])
    .map(sample => Number(sample && sample.value))
    .filter(value => Number.isFinite(value));
  if (values.length < 2) return 0;

  let sum = 0;
  let peak = 0;
  for (const value of values) {
    sum += value;
    if (value > peak) peak = value;
  }
  const mean = sum / values.length;

  let deltaSum = 0;
  for (let index = 1; index < values.length; index += 1) {
    deltaSum += Math.abs(values[index] - values[index - 1]);
  }
  const deltaMean = deltaSum / (values.length - 1);
  const jerkRel = deltaMean / (mean + 1);
  const peakRel = Math.max(0, peak - mean) / (mean + 2);
  const score = jerkRel * 0.45 + peakRel * 0.35;
  return Number(clamp01(score).toFixed(4));
}

function colorQualityScore(sample, pinkScore) {
  if (!sample) return 0.5;
  const yAvg = Number(sample.yAvg);
  if (!Number.isFinite(yAvg)) return 0.5;
  const exposure = 1 - clamp(Math.abs(yAvg - 118) / 120, 0, 1) * 0.65;
  const satAvg = Number.isFinite(Number(sample.satAvg)) ? Number(sample.satAvg) : 40;
  const saturation = 1 - clamp(Math.max(0, satAvg - 150) / 110, 0, 1) * 0.3;
  return clamp01(exposure * 0.75 + saturation * 0.25 - pinkScore * 0.6);
}

function motionQualityScore(motionAvg, motionPeak) {
  const avg = Math.max(0, Number(motionAvg) || 0);
  const peak = Math.max(0, Number(motionPeak) || 0);
  return clamp01(avg / 18 * 0.6 + peak / 40 * 0.4);
}

function qualityScore(metrics = {}) {
  const motion = motionQualityScore(metrics.motionAvg, metrics.motionPeak);
  const color = colorQualityScore(metrics.color || null, Number(metrics.pinkScore) || 0);
  const pink = clamp01(metrics.pinkScore);
  const shake = clamp01(metrics.shakeScore);
  const staticRatio = clamp01(metrics.staticRatio);
  const score = 0.32 + motion * 0.36 + color * 0.18 - pink * 0.5 - shake * 0.3 - staticRatio * 0.15;
  return Number(clamp01(score).toFixed(4));
}

function decideSafety(analysis, intent = {}) {
  const hasPink = analysis && Number.isFinite(Number(analysis.pinkScore));
  const pinkRisk = hasPink
    ? clamp01(analysis.pinkScore)
    : (analysis && analysis.color ? pinkScoreFromColor(analysis.color) : 0);
  const shakeRisk = clamp01(analysis && analysis.shakeScore);
  const pinkThreshold = Number(config.PINK_THRESHOLD) || 0.55;
  const shakeThreshold = Number(config.SHAKE_THRESHOLD) || 0.55;

  return {
    pinkRisk: Number(pinkRisk.toFixed(4)),
    shakeRisk: Number(shakeRisk.toFixed(4)),
    pinkGuard: Boolean(config.PINK_GUARD) && pinkRisk >= pinkThreshold,
    shakeGuard: Boolean(config.SHAKE_GUARD) && shakeRisk >= shakeThreshold,
    useDeshake: Boolean(config.DESHAKE) && shakeRisk >= Math.min(0.35, shakeThreshold),
    allowRgbSplit: !(Boolean(config.PINK_GUARD) && pinkRisk >= 0.35),
    allowSyntheticShake: !(Boolean(config.SHAKE_GUARD) && shakeRisk >= 0.45),
    style: intent && intent.style ? intent.style : "custom"
  };
}

module.exports = {
  clamp,
  clamp01,
  pinkScoreFromColor,
  shakeScoreFromMotion,
  colorQualityScore,
  motionQualityScore,
  qualityScore,
  decideSafety
};
