"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const h = require("./helpers");
const ff = require("../lib/ffmpeg");

const REPO_ROOT = path.join(__dirname, "..");

async function runJob(api, fields) {
  const posted = await h.postGenerate(api, fields);
  assert.strictEqual(posted.status, 202, "POST /generate 202 dönmeli: " + JSON.stringify(posted.body));
  assert.strictEqual(posted.body.success, true);
  assert.ok(/^[a-f0-9-]{36}$/i.test(posted.body.id));
  assert.strictEqual(posted.body.status, "processing");
  assert.strictEqual(typeof posted.body.duration, "number");
  assert.strictEqual(posted.body.statusUrl, `/status/${posted.body.id}`);
  const job = await h.waitStatus(api, posted.body.id);
  return { id: posted.body.id, job };
}

async function downloadToFile(api, id, file) {
  const downloaded = await h.download(api, id);
  assert.strictEqual(downloaded.status, 200);
  assert.match(downloaded.contentType || "", /video\/mp4/);
  assert.ok(downloaded.buffer.length > 0);
  fs.writeFileSync(file, downloaded.buffer);
  return downloaded;
}

test("HTTP integration (Phase 1)", async t => {
  if (!ff.hasFfmpeg()) {
    t.skip("ffmpeg bulunamadı, entegrasyon testleri atlandı");
    return;
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "muzan-int-"));
  const fixtures = h.makeFixtures(path.join(temp, "fixtures"));
  const click2 = h.writeClickWav(path.join(temp, "click-2s.wav"), { seconds: 2, bpm: 120 });
  const main = h.startServer({
    cwd: REPO_ROOT,
    env: {},
    root: path.join(temp, "root-main")
  });

  try {
    await main.waitReady();

    await t.test("valid video: 202 -> status -> 9:16 MP4, A/V sync", async () => {
      const { id, job } = await runJob(main.api, {
        video: fixtures.sample,
        audio: fixtures.click,
        prompt: "karanlık phonk zoom shake flash renk düzenlemesi beat sync",
        format: "tiktok",
        duration: 3
      });

      assert.strictEqual(job.status, "done", JSON.stringify(job));
      assert.strictEqual(job.progress, 100);
      assert.strictEqual(job.error, null);
      assert.strictEqual(job.duration, 3);
      assert.ok(job.downloadUrl);
      assert.ok(job.plan && Array.isArray(job.plan.effects));
      assert.ok(job.plan.effects.includes("zoom"));

      const out = path.join(temp, "out-main.mp4");
      await downloadToFile(main.api, id, out);

      const meta = await h.probeFile(out);
      assert.strictEqual(meta.hasVideo, true);
      assert.strictEqual(meta.videoCodec, "h264");
      assert.strictEqual(meta.width, 720);
      assert.strictEqual(meta.height, 1280);
      assert.ok(meta.duration <= 3.2, "süre 20 sn sınırını aşmamalı: " + meta.duration);

      const streams = await h.probeStreams(out);
      assert.ok(streams.video > 0);
      if (meta.hasAudio) {
        assert.ok(streams.audio > 0);
        assert.ok(Math.abs(streams.video - streams.audio) <= 0.15, `A/V fark: ${streams.video} vs ${streams.audio}`);
      }
    });

    await t.test("audio length sets edit length when duration is omitted", async () => {
      const { id, job } = await runJob(main.api, {
        video: fixtures.sample,
        audio: click2,
        prompt: "zoom color grade",
        format: "tiktok"
      });

      assert.strictEqual(job.status, "done", JSON.stringify(job));
      assert.strictEqual(job.error, null);
      assert.strictEqual(job.duration, 2);
      assert.ok(job.plan && Array.isArray(job.plan.effects));
      assert.ok(job.edit, "edit özeti dönmeli");
      assert.ok(Math.abs(job.edit.targetDuration - 2) <= 0.01, "hedef ses süresi olmalı: " + job.edit.targetDuration);
      assert.ok(job.edit.segments >= 1);

      const out = path.join(temp, "out-audio-duration.mp4");
      await downloadToFile(main.api, id, out);
      const meta = await h.probeFile(out);
      assert.strictEqual(meta.hasVideo, true);
      assert.strictEqual(meta.hasAudio, true);
      assert.ok(meta.duration >= 1.6 && meta.duration <= 2.35, "edit 2 sn olmalı: " + meta.duration);
      const streams = await h.probeStreams(out);
      assert.ok(streams.video > 0 && streams.audio > 0);
      assert.ok(Math.abs(streams.video - streams.audio) <= 0.25, `A/V fark: ${streams.video} vs ${streams.audio}`);
    });

    await t.test("original video audio is kept with EDL cuts", async () => {
      const { id, job } = await runJob(main.api, {
        video: fixtures.sample,
        prompt: "zoom color grade",
        format: "tiktok",
        duration: 2
      });
      assert.strictEqual(job.status, "done", JSON.stringify(job));
      assert.strictEqual(job.edit && job.edit.audioSource, "original");
      const out = path.join(temp, "out-original-audio.mp4");
      await downloadToFile(main.api, id, out);
      const meta = await h.probeFile(out);
      assert.strictEqual(meta.hasVideo, true);
      assert.strictEqual(meta.hasAudio, true);
      assert.ok(meta.duration >= 1.6 && meta.duration <= 2.35, "süre 2 sn olmalı: " + meta.duration);
    });

    await t.test("0 byte video -> 400", async () => {
      const posted = await h.postGenerate(main.api, {
        video: fixtures.empty,
        prompt: "zoom",
        format: "tiktok"
      });
      assert.strictEqual(posted.status, 400);
      assert.match(posted.body.error, /boş/i);
    });

    await t.test("corrupt video -> accepted then job error", async () => {
      const posted = await h.postGenerate(main.api, {
        video: fixtures.corrupt,
        prompt: "zoom",
        format: "tiktok",
        duration: 2
      });
      assert.strictEqual(posted.status, 202);
      const job = await h.waitStatus(main.api, posted.body.id);
      assert.strictEqual(job.status, "error");
      assert.ok(job.error);
    });

    await t.test("short video (<1s) completes", async () => {
      const { id, job } = await runJob(main.api, {
        video: fixtures.short,
        prompt: "zoom",
        format: "tiktok",
        duration: 3
      });
      assert.strictEqual(job.status, "done", JSON.stringify(job));
      const out = path.join(temp, "out-short.mp4");
      await downloadToFile(main.api, id, out);
      const meta = await h.probeFile(out);
      assert.strictEqual(meta.hasVideo, true);
      assert.ok(meta.duration > 0 && meta.duration <= 1.5, "kısa video süresi: " + meta.duration);
    });

    await t.test("video without audio completes without audio stream", async () => {
      const { id, job } = await runJob(main.api, {
        video: fixtures.silent,
        prompt: "zoom color grade",
        format: "tiktok",
        duration: 2
      });
      assert.strictEqual(job.status, "done", JSON.stringify(job));
      const out = path.join(temp, "out-silent.mp4");
      await downloadToFile(main.api, id, out);
      const meta = await h.probeFile(out);
      assert.strictEqual(meta.hasVideo, true);
      assert.strictEqual(meta.hasAudio, false);
    });

    await t.test("missing video / missing prompt -> 400", async () => {
      const noVideo = await h.postGenerate(main.api, { prompt: "zoom", format: "tiktok" });
      assert.strictEqual(noVideo.status, 400);
      assert.match(noVideo.body.error, /Video dosyası bulunamadı/);

      const noPrompt = await h.postGenerate(main.api, { video: fixtures.sample, format: "tiktok" });
      assert.strictEqual(noPrompt.status, 400);
      assert.match(noPrompt.body.error, /Edit komutu gerekli/);
    });

    await t.test("invalid/unknown ids keep contract", async () => {
      const invalid = await fetch(main.api + "/status/not-a-valid-id");
      assert.strictEqual(invalid.status, 400);
      const unknown = await fetch(main.api + "/status/00000000-0000-0000-0000-000000000000");
      assert.strictEqual(unknown.status, 404);
      const downloadUnknown = await fetch(main.api + "/download/00000000-0000-0000-0000-000000000000");
      assert.strictEqual(downloadUnknown.status, 404);
    });
  } finally {
    await main.stop();
  }

  await t.test("ANALYSIS_ENABLED=false keeps legacy behavior and response shape", async () => {
    const server = h.startServer({
      cwd: REPO_ROOT,
      env: { ANALYSIS_ENABLED: "false" },
      root: path.join(temp, "root-legacy")
    });
    try {
      await server.waitReady();
      const { id, job } = await runJob(server.api, {
        video: fixtures.sample,
        audio: fixtures.click,
        prompt: "zoom shake flash color grade",
        format: "tiktok",
        duration: 2
      });
      assert.strictEqual(job.status, "done", JSON.stringify(job));
      assert.strictEqual(job.phase, "done");
      assert.strictEqual(job.plan, null);
      assert.strictEqual(job.analysisError, null);
      const out = path.join(temp, "out-legacy.mp4");
      await downloadToFile(server.api, id, out);
      const meta = await h.probeFile(out);
      assert.strictEqual(meta.hasVideo, true);
      assert.strictEqual(meta.videoCodec, "h264");
      assert.strictEqual(meta.width, 720);
      assert.strictEqual(meta.height, 1280);
    } finally {
      await server.stop();
    }
  });

  await t.test("upload over limit -> 413 (limit mechanism; default is 500MB)", async () => {
    const server = h.startServer({
      cwd: REPO_ROOT,
      env: { MAX_UPLOAD_MB: "1" },
      root: path.join(temp, "root-limit")
    });
    try {
      await server.waitReady();
      const posted = await h.postGenerate(server.api, {
        video: fixtures.big,
        prompt: "zoom",
        format: "tiktok"
      });
      assert.strictEqual(posted.status, 413, JSON.stringify(posted.body));
      assert.match(posted.body.error, /çok büyük/);
    } finally {
      await server.stop();
    }
  });

  await t.test("plan render failure falls back to legacy and still completes", async () => {
    const server = h.startServer({
      cwd: REPO_ROOT,
      env: { WATERMARK_PATH: fixtures.corruptPng },
      root: path.join(temp, "root-fallback")
    });
    try {
      await server.waitReady();
      const { id, job } = await runJob(server.api, {
        video: fixtures.sample,
        audio: fixtures.click,
        prompt: "zoom shake flash color grade",
        format: "tiktok",
        duration: 2
      });
      assert.strictEqual(job.status, "done", JSON.stringify(job));
      assert.match(String(job.analysisError || ""), /planRender/);
      const out = path.join(temp, "out-fallback.mp4");
      await downloadToFile(server.api, id, out);
      const meta = await h.probeFile(out);
      assert.strictEqual(meta.hasVideo, true);
      assert.strictEqual(meta.videoCodec, "h264");
      assert.strictEqual(meta.width, 720);
      assert.strictEqual(meta.height, 1280);
    } finally {
      await server.stop();
    }
  });

  await t.test("plan render timeout is bounded and does not fall back", async () => {
    const root = path.join(temp, "root-plan-timeout");
    const server = h.startServer({
      cwd: REPO_ROOT,
      env: { RENDER_TIMEOUT_MS: "150", JOB_DEADLINE_MS: "20000" },
      root
    });
    try {
      await server.waitReady();
      const started = Date.now();
      const posted = await h.postGenerate(server.api, {
        video: fixtures.sample,
        prompt: "zoom",
        format: "tiktok",
        duration: 2
      });
      assert.strictEqual(posted.status, 202, JSON.stringify(posted.body));
      const job = await h.waitStatus(server.api, posted.body.id, 15000);
      assert.strictEqual(job.status, "error", JSON.stringify(job));
      assert.match(String(job.error), /Plan render zaman aşımına uğradı/);
      assert.ok(Date.now() - started < 15000, "plan timeout çok uzun sürdü");
      assert.deepStrictEqual(fs.readdirSync(path.join(root, "outputs")), []);
      assert.deepStrictEqual(fs.readdirSync(path.join(root, "uploads")), []);
    } finally {
      await server.stop();
    }
  });

  await t.test("legacy render timeout is bounded", async () => {
    const root = path.join(temp, "root-legacy-timeout");
    const server = h.startServer({
      cwd: REPO_ROOT,
      env: {
        ANALYSIS_ENABLED: "false",
        LEGACY_RENDER_TIMEOUT_MS: "150",
        JOB_DEADLINE_MS: "20000"
      },
      root
    });
    try {
      await server.waitReady();
      const started = Date.now();
      const posted = await h.postGenerate(server.api, {
        video: fixtures.sample,
        prompt: "zoom",
        format: "tiktok",
        duration: 2
      });
      assert.strictEqual(posted.status, 202, JSON.stringify(posted.body));
      const job = await h.waitStatus(server.api, posted.body.id, 15000);
      assert.strictEqual(job.status, "error", JSON.stringify(job));
      assert.match(String(job.error), /Legacy render zaman aşımına uğradı/);
      assert.ok(Date.now() - started < 15000, "legacy timeout çok uzun sürdü");
      assert.deepStrictEqual(fs.readdirSync(path.join(root, "outputs")), []);
      assert.deepStrictEqual(fs.readdirSync(path.join(root, "uploads")), []);
    } finally {
      await server.stop();
    }
  });

  await t.test("job deadline bounds total processing", async () => {
    const root = path.join(temp, "root-job-deadline");
    const server = h.startServer({
      cwd: REPO_ROOT,
      env: { JOB_DEADLINE_MS: "1" },
      root
    });
    try {
      await server.waitReady();
      const started = Date.now();
      const posted = await h.postGenerate(server.api, {
        video: fixtures.sample,
        prompt: "zoom",
        format: "tiktok",
        duration: 2
      });
      assert.strictEqual(posted.status, 202, JSON.stringify(posted.body));
      const job = await h.waitStatus(server.api, posted.body.id, 15000);
      assert.strictEqual(job.status, "error", JSON.stringify(job));
      assert.match(String(job.error), /toplam süre sınırını aştı/);
      assert.ok(Date.now() - started < 15000, "toplam süre sınırı çok uzun sürdü");
      assert.deepStrictEqual(fs.readdirSync(path.join(root, "outputs")), []);
      assert.deepStrictEqual(fs.readdirSync(path.join(root, "uploads")), []);
    } finally {
      await server.stop();
    }
  });
});
