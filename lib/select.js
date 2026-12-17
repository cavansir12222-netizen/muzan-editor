"use strict";

const config = require("./config");
const quality = require("./quality");
const { selectMusicWindow } = require("./beat");

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round3(value) {
  return Number(Number(value).toFixed(3));
}

function median(values) {
  const list = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return 0;
  const middle = Math.floor(list.length / 2);
  return list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2;
}

function uniformBoundaries(effective, maxSegments) {
  const count = Math.max(1, Math.min(maxSegments, Math.ceil(effective / 2.2)));
  const boundaries = [0];
  for (let index = 1; index < count; index += 1) {
    boundaries.push(round3((effective * index) / count));
  }
  boundaries.push(round3(effective));
  return boundaries;
}

function beatBoundaries(effective, beats, offset, maxSegments, minSeg) {
  const data = beats && typeof beats === "object" ? beats : null;
  const list = (data && Array.isArray(data.beats) ? data.beats : [])
    .map(value => Number(value))
    .filter(value => Number.isFinite(value));
  if (!list.length) return null;

  const relative = list
    .map(time => round3(time - offset))
    .filter(time => time > 0.05 && time < effective - 0.05)
    .sort((a, b) => a - b);
  if (relative.length < 2) return null;

  const beatPeriod = median(relative.slice(1).map((time, index) => time - relative[index])) || 60 / (Number(data.bpm) || 120);
  const desiredSegments = clamp(Math.round(effective / 1.8), 2, maxSegments);
  let beatsPerSegment = clamp(Math.round(effective / desiredSegments / beatPeriod), 1, 8);

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const cuts = [];
    for (let index = beatsPerSegment - 1; index < relative.length; index += beatsPerSegment) {
      const cut = relative[index];
      if (cut < 0.3 || cut > effective - 0.2) continue;
      if (cuts.length && cut - cuts[cuts.length - 1] < 0.35) continue;
      cuts.push(cut);
    }
    if (effective - (cuts[cuts.length - 1] || 0) < Math.min(minSeg * 0.6, 0.6) && cuts.length) cuts.pop();
    if (cuts.length + 1 <= maxSegments) {
      return {
        boundaries: [0, ...cuts, round3(effective)],
        beatsPerSegment,
        beatPeriod: round3(beatPeriod)
      };
    }
    beatsPerSegment += 1;
  }

  const fallback = uniformBoundaries(effective, maxSegments);
  return { boundaries: fallback, beatsPerSegment: null, beatPeriod: round3(beatPeriod) };
}

function overlapWithUsed(start, end, used) {
  let total = 0;
  for (const interval of used) {
    const overlap = Math.min(end, interval.end) - Math.max(start, interval.start);
    if (overlap > 0) total += overlap;
  }
  return total;
}

function pickSourceWindow(shot, srcLen, sourceLimit, used) {
  if (!Number.isFinite(sourceLimit) || sourceLimit <= 0) {
    const start = round3(Math.max(0, shot.peakTime - srcLen * 0.45));
    return { start, end: round3(start + srcLen) };
  }

  const maxStart = Math.max(0, sourceLimit - srcLen);
  const candidates = [];
  const steps = 24;
  for (let index = 0; index <= steps; index += 1) {
    candidates.push(round3((maxStart * index) / steps));
  }
  const peakStart = round3(clamp(shot.peakTime - srcLen * 0.45, 0, maxStart));
  const shotStart = round3(clamp(shot.start, 0, maxStart));
  candidates.push(peakStart, shotStart, round3(clamp(shot.end - srcLen, 0, maxStart)));

  let best = { start: peakStart, score: -Infinity };
  const seen = new Set();
  for (const start of candidates) {
    if (seen.has(start)) continue;
    seen.add(start);
    const end = start + srcLen;
    const mid = start + srcLen / 2;
    const shotCenter = (shot.start + shot.end) / 2;
    const distance = Math.abs(mid - shotCenter) / Math.max(1, shot.duration || 1);
    const peakDistance = Math.abs(mid - shot.peakTime) / Math.max(1, shot.duration || 1);
    const overlap = overlapWithUsed(start, end, used) / Math.max(0.1, srcLen);
    const score = -(distance * 0.2 + peakDistance * 0.25) - overlap * 1.35;
    if (score > best.score) best = { start, score };
  }

  const start = round3(clamp(best.start, 0, maxStart));
  return { start, end: round3(Math.min(sourceLimit, start + srcLen)) };
}

function shotScore(shot, context) {
  const { intent, effects, flags, safety, usage } = context;
  let score = Number(shot.qualityScore) || 0;
  const energy = Number(shot.energyScore) || 0;
  const style = intent && intent.style;
  const mood = intent && intent.mood;
  const highEnergy = intent && intent.energy === "high";

  if (style === "phonk" || highEnergy || (flags && flags.velocity)) score += energy * 0.3;
  if (style === "cinematic") score += Number(shot.qualityScore || 0) * 0.1 + ((Number(shot.shakeScore) || 0) < 0.4 ? 0.08 : 0);
  if (style === "dark" && shot.color) score += shot.color.yAvg < 110 ? 0.08 : -0.03;
  if (mood === "warm" && shot.color) score += shot.color.vAvg > 135 ? 0.04 : 0;
  if (mood === "cold" && shot.color) score += shot.color.uAvg > 133 ? 0.04 : 0;
  if (flags && flags.slowmo) score += energy * 0.16;
  if (effects.has("zoom")) score += energy * 0.12;
  if (effects.has("blur")) score -= energy * 0.1;
  if (effects.has("shake") && !safety.allowSyntheticShake) score -= (Number(shot.shakeScore) || 0) * 0.25;
  if (effects.has("rgbSplit") && !safety.allowRgbSplit) score -= (Number(shot.pinkScore) || 0) * 0.3;
  if (safety.pinkGuard) score -= (Number(shot.pinkScore) || 0) * 0.45;
  if (safety.shakeGuard) score -= (Number(shot.shakeScore) || 0) * 0.3;
  score -= (Number(shot.staticRatio) || 0) * 0.25;
  score -= (usage[shot.id] || 0) * 0.4;
  return score;
}

function desiredSpeed(shot, context) {
  const { intent, flags } = context;
  const energy = Number(shot.energyScore) || 0;
  if (flags && flags.slowmo && !flags.velocity) return energy >= 0.3 ? 0.5 : 0.75;
  if ((flags && flags.velocity) || (intent && intent.energy === "high") || (intent && intent.style === "phonk")) {
    return energy >= 0.3 ? 1.15 : 1;
  }
  return 1;
}

function buildFlashAnchors(planEffects, beats, offset, effective, slots) {
  const needs = planEffects.includes("flash") || planEffects.includes("beatSync");
  if (!needs) return [];
  const data = beats && typeof beats === "object" ? beats : null;
  const downbeats = data && Array.isArray(data.downbeats) ? data.downbeats : [];
  const relative = downbeats
    .map(value => round3(Number(value) - offset))
    .filter(time => Number.isFinite(time) && time > 0.12 && time < effective - 0.08)
    .sort((a, b) => a - b);

  const anchors = [];
  const source = relative.length ? relative : slots.slice(1).map(slot => round3(slot.outStart));
  for (const time of source) {
    if (time <= 0.12 || time >= effective - 0.08) continue;
    if (anchors.some(existing => Math.abs(existing - time) < 0.2)) continue;
    anchors.push(time);
    if (anchors.length >= 4) break;
  }
  return anchors;
}

function buildEdl(input = {}) {
  const analysis = input.analysis || null;
  const beats = input.beats || null;
  const intent = input.intent || {};
  const planEffects = Array.isArray(input.effects) ? input.effects.slice() : [];
  const effectsSet = new Set(planEffects);
  const flags = input.flags || {};
  const safety = quality.decideSafety(analysis, intent);
  const maxSegments = Math.max(2, Math.floor(Number(config.EDIT_MAX_SEGMENTS) || 12));
  const minSeg = Math.max(0.25, Number(config.EDIT_MIN_SHOT_SECONDS) || 0.75);

  const requested = clamp(Number(input.duration) || config.MAX_DURATION, 1, config.MAX_DURATION);
  let target = requested;
  if (Number(input.audioDuration) > 0) target = Math.min(target, Number(input.audioDuration));
  target = clamp(target, 0.5, config.MAX_DURATION);

  const analyzed = analysis && Number(analysis.analyzedSeconds) > 0 ? Number(analysis.analyzedSeconds) : 0;
  const sourceDuration = analyzed > 0 ? analyzed : (analysis && Number(analysis.duration) > 0 ? Number(analysis.duration) : null);
  const sourceLimit = sourceDuration !== null ? Math.min(sourceDuration, analyzed || sourceDuration) : null;
  const effective = sourceLimit !== null ? Math.min(target, sourceLimit) : target;

  if (!(effective > 0.05)) {
    return {
      targetDuration: 0,
      requestedDuration: target,
      sourceDuration,
      musicOffset: 0,
      beatAligned: false,
      bpm: null,
      beatsPerSegment: null,
      segments: [],
      safety,
      flashAnchors: [],
      applied: { zoom: 0, shake: 0, motionBlur: 0, rgbSplit: 0, flash: 0 }
    };
  }

  const musicWindow = selectMusicWindow(beats, effective);
  const offset = Number(musicWindow.offset) || 0;
  const beatInfo = beatBoundaries(effective, beats, offset, maxSegments, minSeg);
  const boundaries = beatInfo ? beatInfo.boundaries : uniformBoundaries(effective, maxSegments);
  const slots = [];
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const outStart = round3(boundaries[index]);
    const outEnd = round3(boundaries[index + 1]);
    if (outEnd - outStart <= 0.02) continue;
    slots.push({ index: slots.length, outStart, outEnd, duration: round3(outEnd - outStart) });
  }

  const shots = Array.isArray(analysis && analysis.shots) ? analysis.shots.filter(shot => shot && shot.duration > 0.05) : [];
  const usage = {};
  const usedWindows = [];
  const maxAvgSpeed = sourceLimit !== null && effective > 0 ? sourceLimit / effective : Infinity;
  const context = { intent, effects: effectsSet, flags, safety, usage };
  const segments = [];
  const applied = { zoom: 0, shake: 0, motionBlur: 0, rgbSplit: 0, flash: 0 };

  for (const slot of slots) {
    let chosenShot = null;
    let chosenScore = -Infinity;
    for (const shot of shots) {
      const score = shotScore(shot, context);
      if (score > chosenScore) {
        chosenScore = score;
        chosenShot = shot;
      }
    }

    let srcStart;
    let srcEnd;
    let speed = 1;
    let shotId = null;

    if (chosenShot) {
      shotId = chosenShot.id;
      usage[shotId] = (usage[shotId] || 0) + 1;
      const wanted = desiredSpeed(chosenShot, context);
      speed = Math.min(wanted, Number.isFinite(maxAvgSpeed) ? Math.max(0.5, maxAvgSpeed) : wanted);
      speed = clamp(Number(speed.toFixed(3)), 0.5, 2);
      let srcLen = round3(slot.duration * speed);
      if (sourceLimit !== null && srcLen > sourceLimit) {
        srcLen = round3(sourceLimit);
        speed = round3(clamp(srcLen / slot.duration, 0.5, 2));
      }
      const window = pickSourceWindow(chosenShot, srcLen, sourceLimit, usedWindows);
      srcStart = window.start;
      srcEnd = window.end;
      usedWindows.push({ start: srcStart, end: srcEnd });
    } else {
      speed = 1;
      srcStart = round3(slot.outStart * speed);
      srcEnd = round3(srcStart + slot.duration * speed);
      if (sourceLimit !== null) {
        srcStart = clamp(srcStart, 0, Math.max(0, sourceLimit - (srcEnd - srcStart)));
        srcEnd = round3(srcStart + slot.duration * speed);
      }
    }

    const segmentEffects = [];
    if (effectsSet.has("zoom")) {
      segmentEffects.push(slot.index % 2 === 0 ? "zoomIn" : "zoomOut");
      applied.zoom += 1;
    }

    const energy = chosenShot ? Number(chosenShot.energyScore) || 0 : 0.5;
    const shotShake = chosenShot ? Number(chosenShot.shakeScore) || 0 : 0;
    const shotPink = chosenShot ? Number(chosenShot.pinkScore) || 0 : 0;

    if (
      effectsSet.has("shake") &&
      safety.allowSyntheticShake &&
      applied.shake < 2 &&
      shotShake < 0.5 &&
      (slot.index === 0 || slot.index % 2 === 0 || energy >= 0.4)
    ) {
      segmentEffects.push("shake");
      applied.shake += 1;
    }

    if (effectsSet.has("motionBlur") && applied.motionBlur < 3 && energy >= 0.35) {
      segmentEffects.push("motionBlur");
      applied.motionBlur += 1;
    }

    if (
      effectsSet.has("rgbSplit") &&
      safety.allowRgbSplit &&
      applied.rgbSplit < 2 &&
      shotPink < 0.35 &&
      energy >= 0.3
    ) {
      segmentEffects.push("rgbSplit");
      applied.rgbSplit += 1;
    }

    segments.push({
      index: slot.index,
      outStart: slot.outStart,
      outEnd: slot.outEnd,
      duration: slot.duration,
      srcStart,
      srcEnd,
      speed,
      effects: segmentEffects,
      shotId,
      shotStart: chosenShot ? chosenShot.start : null,
      shotEnd: chosenShot ? chosenShot.end : null,
      reason: chosenShot ? "best-score" : "fallback"
    });
  }

  const flashAnchors = buildFlashAnchors(planEffects, beats, offset, effective, slots);
  applied.flash = flashAnchors.length;

  return {
    targetDuration: round3(effective),
    requestedDuration: target,
    sourceDuration: sourceLimit !== null ? round3(sourceLimit) : null,
    musicOffset: round3(offset),
    beatAligned: Boolean(beatInfo),
    bpm: beats && Number(beats.bpm) > 0 ? Number(beats.bpm) : null,
    beatsPerSegment: beatInfo ? beatInfo.beatsPerSegment : null,
    segments,
    safety,
    flashAnchors,
    applied
  };
}

module.exports = {
  buildEdl,
  uniformBoundaries,
  beatBoundaries,
  pickSourceWindow,
  buildFlashAnchors,
  desiredSpeed,
  shotScore
};
