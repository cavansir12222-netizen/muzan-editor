"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const ff = require("../lib/ffmpeg");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ffmpegRun(args) {
  const bin = ff.getFfmpeg();
  const result = spawnSync(bin, args, { encoding: "utf8", timeout: 60000 });
  if (result.status !== 0) {
    throw new Error("fixture ffmpeg hatası: " + (result.stderr || "").slice(-400));
  }
}

function writeClickWav(file, { seconds = 4, bpm = 120, sampleRate = 44100 } = {}) {
  const total = Math.floor(seconds * sampleRate);
  const data = new Float32Array(total);
  const interval = 60 / bpm;
  for (let beatStart = 0; beatStart < seconds; beatStart += interval) {
    const start = Math.floor(beatStart * sampleRate);
    const length = Math.floor(0.05 * sampleRate);
    for (let i = 0; i < length && start + i < total; i += 1) {
      const envelope = Math.exp(-i / (0.012 * sampleRate));
      data[start + i] += 0.9 * envelope * Math.sin(2 * Math.PI * 1000 * i / sampleRate);
    }
  }
  const buffer = Buffer.alloc(44 + total * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + total * 2, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(total * 2, 40);
  for (let i = 0; i < total; i += 1) {
    const value = Math.max(-1, Math.min(1, data[i]));
    buffer.writeInt16LE(Math.round(value * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buffer);
  return file;
}

function makeFixtures(dir) {
  ensureDir(dir);
  const files = {
    sample: path.join(dir, "sample.mp4"),
    silent: path.join(dir, "silent.mp4"),
    short: path.join(dir, "short.mp4"),
    empty: path.join(dir, "empty.mp4"),
    corrupt: path.join(dir, "corrupt.mp4"),
    big: path.join(dir, "big.mp4"),
    click: path.join(dir, "click.wav"),
    corruptPng: path.join(dir, "corrupt.png")
  };

  ffmpegRun([
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=s=360x640:r=30:d=3",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", files.sample
  ]);

  ffmpegRun([
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=s=360x640:r=30:d=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    files.silent
  ]);

  ffmpegRun([
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=s=360x640:r=30:d=0.5",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    files.short
  ]);

  fs.writeFileSync(files.empty, Buffer.alloc(0));
  fs.writeFileSync(files.corrupt, Buffer.from(Array.from({ length: 20000 }, (_, i) => (i * 7919 + 13) % 256)));
  fs.writeFileSync(files.big, Buffer.alloc(2 * 1024 * 1024, 7));
  writeClickWav(files.click, { seconds: 4, bpm: 120 });
  fs.copyFileSync(files.corrupt, files.corruptPng);

  return files;
}

function startServer(options) {
  const { cwd, env, root } = options;
  const port = 41000 + Math.floor(Math.random() * 2000);
  const logs = [];
  const child = spawn(process.execPath, ["server.js"], {
    cwd,
    env: {
      ...process.env,
      PORT: String(port),
      MUZAN_ROOT: root,
      ...env
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", chunk => logs.push(chunk.toString()));
  child.stderr.on("data", chunk => logs.push(chunk.toString()));

  const api = `http://127.0.0.1:${port}`;

  async function waitReady(timeoutMs = 15000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (child.exitCode !== null) {
        throw new Error("Sunucu erken kapandı: " + logs.join("").slice(-1000));
      }
      try {
        const response = await fetch(api + "/");
        if (response.ok) return;
      } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error("Sunucu hazır olmadı: " + logs.join("").slice(-1000));
  }

  async function stop() {
    if (child.exitCode !== null) return;
    child.kill("SIGKILL");
    await new Promise(resolve => child.once("close", resolve));
  }

  return { port, api, child, logs, waitReady, stop };
}

function fileBlob(file, type) {
  return new Blob([fs.readFileSync(file)], { type });
}

async function postGenerate(api, fields) {
  const form = new FormData();
  if (fields.video) {
    form.append("video", fileBlob(fields.video, "video/mp4"), path.basename(fields.video));
  }
  if (fields.audio) {
    form.append("audio", fileBlob(fields.audio, "audio/wav"), path.basename(fields.audio));
  }
  if (fields.prompt !== undefined) form.append("prompt", fields.prompt);
  if (fields.format) form.append("format", fields.format);
  if (fields.duration !== undefined) form.append("duration", String(fields.duration));

  const response = await fetch(api + "/generate", { method: "POST", body: form });
  let body = null;
  try {
    body = await response.json();
  } catch (_) {}
  return { status: response.status, body };
}

async function waitStatus(api, id, timeoutMs = 150000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const response = await fetch(`${api}/status/${id}`);
    last = await response.json();
    if (last.status === "done" || last.status === "error") return last;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error("status zaman aşımı: " + JSON.stringify(last));
}

async function download(api, id) {
  const response = await fetch(`${api}/download/${id}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  return { status: response.status, contentType: response.headers.get("content-type"), buffer };
}

async function probeFile(file) {
  return ff.probe(file, 15000);
}

async function probeStreams(file) {
  const result = await ff.runFfprobe(
    ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", file],
    { timeoutMs: 15000 }
  );
  const data = JSON.parse(result.stdout.toString("utf8"));
  const out = { video: null, audio: null };
  for (const stream of data.streams || []) {
    if (stream.codec_type === "video") out.video = Number(stream.duration);
    if (stream.codec_type === "audio") out.audio = Number(stream.duration);
  }
  return out;
}

module.exports = {
  ensureDir,
  ffmpegRun,
  writeClickWav,
  makeFixtures,
  startServer,
  postGenerate,
  waitStatus,
  download,
  probeFile,
  probeStreams
};
