"use strict";

const config = require("./config");
const ff = require("./ffmpeg");
const { limiter } = require("./limiter");

const SAMPLE_RATE = 44100;

function toFloat32(buffer) {
  const samples = Math.floor(buffer.length / 4);
  const output = new Float32Array(samples);
  for (let index = 0; index < samples; index += 1) {
    output[index] = buffer.readFloatLE(index * 4);
  }
  return output;
}

function beatEnergies(samples, beats, duration) {
  const values = [];
  let maxRms = 0;
  for (let index = 0; index < beats.length; index += 1) {
    const start = Math.max(0, Math.floor(beats[index] * SAMPLE_RATE));
    const next = index + 1 < beats.length ? beats[index + 1] : duration;
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor(next * SAMPLE_RATE)));
    let sum = 0;
    const count = Math.max(0, end - start);
    for (let cursor = start; cursor < end; cursor += 1) {
      const sample = samples[cursor] || 0;
      sum += sample * sample;
    }
    const rms = count ? Math.sqrt(sum / count) : 0;
    if (rms > maxRms) maxRms = rms;
    values.push(rms);
  }
  return values.map(value => Number((maxRms > 0 ? Math.min(1, value / maxRms) : 0).toFixed(4)));
}

function estimateDownbeats(beats, energies) {
  if (!beats.length) return { downbeats: [], phase: 0 };
  let bestPhase = 0;
  let bestScore = -1;
  for (let phase = 0; phase < 4; phase += 1) {
    let sum = 0;
    let count = 0;
    for (let index = phase; index < beats.length; index += 4) {
      sum += Number(energies[index]) || 0;
      count += 1;
    }
    const score = count ? sum / count : 0;
    if (score > bestScore + 0.0001) {
      bestScore = score;
      bestPhase = phase;
    }
  }
  const downbeats = beats.filter((_, index) => index % 4 === bestPhase);
  return { downbeats, phase: bestPhase };
}

function selectMusicWindow(beats, targetDuration, options = {}) {
  const target = Math.max(0.5, Math.min(config.MAX_DURATION, Number(targetDuration) || config.MAX_DURATION));
  const data = beats && typeof beats === "object" ? beats : null;
  const list = Array.isArray(data && data.beats) ? data.beats : (Array.isArray(beats) ? beats : []);
  const analyzed = data && Number(data.analyzedSeconds) > 0 ? Number(data.analyzedSeconds) : 0;
  const downbeats = data && Array.isArray(data.downbeats) ? data.downbeats : [];
  const energies = data && Array.isArray(data.beatEnergies) ? data.beatEnergies : [];
  const limit = analyzed > 0 ? Math.min(analyzed, config.BEAT_MAX_SECONDS) : target;

  if (!list.length || target >= limit - 0.05) {
    return { offset: 0, target: Math.min(target, limit || target), aligned: list.length > 0 };
  }

  const maxOffset = Math.max(0, limit - target);
  const candidates = [0];
  for (const value of downbeats) {
    const time = Number(value);
    if (Number.isFinite(time) && time > 0.05 && time <= maxOffset) candidates.push(time);
  }
  for (const value of list) {
    const time = Number(value);
    if (Number.isFinite(time) && time > 0.05 && time <= maxOffset) candidates.push(time);
  }

  let best = { offset: 0, score: -1, energy: 0 };
  const seen = new Set();
  for (const raw of candidates) {
    const offset = Number(Number(raw).toFixed(3));
    if (seen.has(offset)) continue;
    seen.add(offset);
    const end = offset + target;
    let energySum = 0;
    let count = 0;
    for (let index = 0; index < list.length; index += 1) {
      const time = Number(list[index]);
      if (!Number.isFinite(time) || time < offset || time >= end) continue;
      energySum += Number(energies[index]) || 0.5;
      count += 1;
    }
    const avgEnergy = count ? energySum / count : 0;
    const isDownbeat = downbeats.some(value => Math.abs(Number(value) - offset) <= 0.02);
    const coverage = Math.min(1, count / Math.max(1, Math.floor(target * 1.5)));
    const score = avgEnergy + (isDownbeat ? 0.08 : 0) + coverage * 0.05 - (offset === 0 ? 0.01 : 0);
    if (score > best.score + 0.0001) {
      best = { offset, score, energy: Number(avgEnergy.toFixed(4)) };
    }
  }

  return {
    offset: best.offset,
    target,
    aligned: true,
    energy: best.energy
  };
}

async function detectBeats(audioFile, options = {}) {
  if (!audioFile) return null;

  const maxSeconds = Math.max(5, Math.floor(options.maxSeconds || config.BEAT_MAX_SECONDS));
  const maxBytes = maxSeconds * SAMPLE_RATE * 4 + 1024 * 1024;

  let decoded;
  try {
    decoded = await ff.runFfmpegLimited(
      limiter,
      [
        "-hide_banner",
        "-nostdin",
        "-nostats",
        "-v",
        "error",
        "-i",
        audioFile,
        "-t",
        String(maxSeconds),
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(SAMPLE_RATE),
        "-f",
        "f32le",
        "-"
      ],
      { timeoutMs: config.TIMEOUTS.beat, maxStdoutBytes: maxBytes }
    );
  } catch (error) {
    return { engine: "music-tempo", bpm: null, beats: [], onsets: [], error: error.message };
  }

  if (decoded.code !== 0 || !decoded.stdout || decoded.stdout.length < 4) {
    return {
      engine: "music-tempo",
      bpm: null,
      beats: [],
      onsets: [],
      error: (decoded.stderr || "ses çözülemedi").slice(0, 200)
    };
  }

  let MusicTempo;
  try {
    MusicTempo = require("music-tempo");
  } catch (error) {
    return { engine: "music-tempo", bpm: null, beats: [], onsets: [], error: "music-tempo yüklenemedi: " + error.message };
  }

  let tempoResult;
  let samples;
  try {
    samples = toFloat32(decoded.stdout);
    tempoResult = new MusicTempo(samples);
  } catch (error) {
    return { engine: "music-tempo", bpm: null, beats: [], downbeats: [], onsets: [], beatEnergies: [], error: "beat analizi hatası: " + error.message };
  }

  const bpmValue = Number(tempoResult && tempoResult.tempo);
  const bpm = Number.isFinite(bpmValue) && bpmValue > 0 ? Number(bpmValue.toFixed(2)) : null;
  const rawBeats = Array.isArray(tempoResult && tempoResult.beats) ? tempoResult.beats : [];
  const beats = rawBeats
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value >= 0 && value <= maxSeconds)
    .sort((a, b) => a - b)
    .map(value => Number(value.toFixed(3)));

  const duration = decoded.stdout.length / 4 / SAMPLE_RATE;
  const confidence = beats.length ? Math.min(1, Number((beats.length / Math.max(1, duration * 2)).toFixed(3))) : 0;
  const beatEnergies = beatEnergiesFor(samples, beats, duration);
  const downbeatInfo = estimateDownbeats(beats, beatEnergies);

  return {
    engine: "music-tempo",
    bpm,
    beats,
    downbeats: downbeatInfo.downbeats,
    downbeatPhase: downbeatInfo.phase,
    onsets: beats,
    beatEnergies,
    energy: beatEnergies.length
      ? Number((beatEnergies.reduce((sum, value) => sum + value, 0) / beatEnergies.length).toFixed(4))
      : 0,
    confidence,
    sampleRate: SAMPLE_RATE,
    analyzedSeconds: Number(duration.toFixed(3)),
    error: null
  };
}

function beatEnergiesFor(samples, beats, duration) {
  return beatEnergies(samples, beats, duration);
}

module.exports = { detectBeats, selectMusicWindow, beatEnergies, estimateDownbeats };
