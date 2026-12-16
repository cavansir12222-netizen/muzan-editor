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
  try {
    const samples = toFloat32(decoded.stdout);
    tempoResult = new MusicTempo(samples);
  } catch (error) {
    return { engine: "music-tempo", bpm: null, beats: [], onsets: [], error: "beat analizi hatası: " + error.message };
  }

  const bpmValue = Number(tempoResult && tempoResult.tempo);
  const bpm = Number.isFinite(bpmValue) && bpmValue > 0 ? Number(bpmValue.toFixed(2)) : null;
  const rawBeats = Array.isArray(tempoResult && tempoResult.beats) ? tempoResult.beats : [];
  const beats = rawBeats
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value >= 0 && value <= maxSeconds)
    .map(value => Number(value.toFixed(3)));

  const duration = decoded.stdout.length / 4 / SAMPLE_RATE;
  const confidence = beats.length ? Math.min(1, Number((beats.length / Math.max(1, duration * 2)).toFixed(3))) : 0;

  return {
    engine: "music-tempo",
    bpm,
    beats,
    onsets: beats,
    confidence,
    sampleRate: SAMPLE_RATE,
    analyzedSeconds: Number(duration.toFixed(3)),
    error: null
  };
}

module.exports = { detectBeats };
