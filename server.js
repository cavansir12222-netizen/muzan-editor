const express = require("express");
const multer = require("multer");
const ffmpeg = require("ffmpeg-static");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("./lib/config");
const pipeline = require("./lib/pipeline");
const render = require("./lib/render");
const { limiter } = require("./lib/limiter");
const media = require("./lib/ffmpeg");

const app = express();

app.use(express.json());
app.set("trust proxy", 1);

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const ROOT = config.ROOT;
const UPLOADS = config.UPLOADS;
const OUTPUTS = config.OUTPUTS;

fs.mkdirSync(UPLOADS, { recursive: true });
fs.mkdirSync(OUTPUTS, { recursive: true });

const jobs = new Map();

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".bin";
    cb(null, crypto.randomUUID() + ext);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: config.MAX_UPLOAD_BYTES,
    files: 5
  }
});

app.get("/", (req, res) => {
  res.send("MuzanEditor AI Server aktif!");
});

app.get("/test-ai", (req, res) => {
  res.json({
    status: "ready",
    message: "Video motoru ve sunucu kontrol edildi."
  });
});

function getDuration(prompt, requested) {
  const number = Number(requested);

  if (Number.isFinite(number) && number > 0) {
    return Math.min(20, Math.max(1, number));
  }

  const match = prompt.match(
    /(\d{1,2})\s*(?:saniyelik|saniye|sn|seconds?|sec|s)\b/i
  );

  return match
    ? Math.min(20, Math.max(1, Number(match[1])))
    : 20;
}

function makeFilters(prompt, format) {
  const p = prompt.toLowerCase();

  let width = 720;
  let height = 1280;

  if (format === "youtube") {
    width = 1280;
    height = 720;
  }

  const filters = [
    `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=fast_bilinear`,
    `crop=${width}:${height}`,
    "setsar=1",
    "fps=30",
    "eq=contrast=1.12:saturation=1.18:brightness=-0.015",
    "unsharp=5:5:0.7:3:3:0.3",
    "vignette=PI/5"
  ];

  if (/siyah.?beyaz|black.?white|black and white/.test(p))
    filters.push("hue=s=0");

  if (/sinematik|cinematic|dark|karanlık/.test(p))
    filters.push("format=rgb24,colorcorrect=rl=0.04:bl=-0.03,format=yuv420p");

  if (/keskin|sharp/.test(p))
    filters.push("unsharp=7:7:1.0:5:5:0.5");

  if (/bulanık|blur/.test(p))
    filters.push("gblur=sigma=1");

  if (/ayna|mirror/.test(p))
    filters.push("hflip");

  if (/zoom|yakınlaş/.test(p)) {
    filters.push(
      `zoompan=z='min(zoom+0.001,1.06)':d=1:s=${width}x${height}:fps=30`
    );
  }

  if (/flash|flaş/.test(p))
    filters.push("eq=brightness=0.06");

  if (/shake|sarsıntı/.test(p))
    filters.push("rotate=0.006*sin(2*PI*t*3):c=black");

  if (/ters|reverse/.test(p))
    console.log("Reverse isteği algılandı; henüz uygulanmıyor.");

  return filters.join(",");
}

function removeFile(file) {
  if (!file?.path) return;

  try {
    fs.unlinkSync(file.path);
  } catch (_) {}
}

function parseTime(value) {
  const match = String(value).match(/(\d+):(\d+):([\d.]+)/);
  if (!match) return 0;

  return Number(match[1]) * 3600 +
    Number(match[2]) * 60 +
    Number(match[3]);
}

// Yeni işlem başlat
app.post("/generate", upload.any(), (req, res) => {
  const files = req.files || [];

  const video = files.find(file => file.fieldname === "video");
  const audio = files.find(file => file.fieldname === "audio");

  if (!video) {
    files.forEach(removeFile);
    return res.status(400).json({
      error: "Video dosyası bulunamadı."
    });
  }

  if (!video.size) {
    files.forEach(removeFile);
    return res.status(400).json({
      error: "Video dosyası boş."
    });
  }

  if (!ffmpeg) {
    files.forEach(removeFile);
    return res.status(500).json({
      error: "FFmpeg sunucuda bulunamadı."
    });
  }

  const prompt = String(req.body.prompt || "");
  const format = String(req.body.format || "tiktok");

  if (!prompt.trim()) {
    files.forEach(removeFile);
    return res.status(400).json({
      error: "Edit komutu gerekli."
    });
  }

  const duration = getDuration(prompt, req.body.duration);
  const explicitNumber = Number(req.body.duration);
  const explicitDuration = Number.isFinite(explicitNumber) && explicitNumber > 0
    ? Math.min(config.MAX_DURATION, Math.max(1, explicitNumber))
    : null;
  const id = crypto.randomUUID();
  const output = path.join(OUTPUTS, id + ".mp4");

  const job = {
    id,
    status: "processing",
    progress: 0,
    duration,
    error: null,
    downloadUrl: null,
    createdAt: Date.now(),
    phase: "queued",
    analysis: null,
    plan: null,
    planApplied: null,
    edit: null,
    beats: null,
    analysisError: null
  };

  jobs.set(id, job);

  function cleanup() {
    files.forEach(removeFile);
  }

  async function legacyRender(timeoutMs) {
    const effectiveTimeout = Math.min(
      config.TIMEOUTS.legacyRender,
      Math.max(1, Math.floor(Number(timeoutMs) || config.TIMEOUTS.legacyRender))
    );
    const renderDuration = Math.min(
      config.MAX_DURATION,
      Math.max(0.5, Number(job.duration) || duration)
    );

    const args = [
      "-y",
      "-threads", "1",
      "-filter_threads", "1",
      "-filter_complex_threads", "1",
      "-t", String(renderDuration),
      "-i", video.path
    ];

    if (audio) {
      args.push("-stream_loop", "-1", "-i", audio.path);
    }

    args.push(
      "-map", "0:v:0",
      "-vf", makeFilters(prompt, format),
      "-c:v", "libx264",
      "-threads", "1",
      "-preset", "ultrafast",
      "-crf", "23",
      "-pix_fmt", "yuv420p"
    );

    if (audio) {
      args.push("-map", "1:a:0");
    } else {
      args.push("-map", "0:a?");
    }

    args.push(
      "-c:a", "aac",
      "-b:a", "160k",
      "-t", String(renderDuration),
      "-movflags", "+faststart",
      "-progress", "pipe:1",
      "-nostats",
      output
    );

    let progressBuffer = "";
    let result;

    try {
      result = await media.runFfmpegLimited(limiter, args, {
        timeoutMs: effectiveTimeout,
        maxStderrBytes: 12000,
        onStdout: chunk => {
          progressBuffer += chunk;
          const lines = progressBuffer.split(/\r?\n/);
          progressBuffer = lines.pop() || "";

          for (const line of lines) {
            const separator = line.indexOf("=");
            if (separator < 0) continue;

            const key = line.slice(0, separator);
            const value = line.slice(separator + 1);
            let seconds = 0;

            if (key === "out_time_us" || key === "out_time_ms") {
              seconds = Number(value) / 1000000;
            } else if (key === "out_time") {
              seconds = parseTime(value);
            }

            if (seconds > 0 && job.status === "processing") {
              const percent = Math.floor((seconds / renderDuration) * 100);
              job.progress = Math.min(99, Math.max(job.progress, percent));
            }
          }
        }
      });
    } catch (error) {
      cleanup();
      job.status = "error";
      job.phase = "error";
      job.error = "FFmpeg başlatılamadı: " + error.message;
      console.error(job.error);
      return;
    }

    cleanup();

    if (result.timedOut) {
      try {
        if (fs.existsSync(output)) fs.unlinkSync(output);
      } catch (_) {}
      job.status = "error";
      job.phase = "error";
      job.error = "Legacy render zaman aşımına uğradı (" + Math.round(effectiveTimeout / 1000) + " sn).";
      console.error(job.error);
      return;
    }

    if (result.code !== 0 || !fs.existsSync(output)) {
      try {
        if (fs.existsSync(output)) fs.unlinkSync(output);
      } catch (_) {}
      job.status = "error";
      job.phase = "error";
      job.error = "Video işlenemedi. Sunucu işlem hatası.";
      console.error("FFmpeg hatası:", (result.stderr || "").slice(-3000));
      return;
    }

    job.status = "done";
    job.phase = "done";
    job.progress = 100;
    job.downloadUrl = `https://${req.get("host")}/download/${id}`;
    console.log("Video tamamlandı:", id);
  }

  async function processJob() {
    const deadline = Date.now() + config.TIMEOUTS.jobDeadline;
    const remaining = () => deadline - Date.now();
    const deadlineMessage = "İşlem toplam süre sınırını aştı (" + Math.round(config.TIMEOUTS.jobDeadline / 1000) + " sn).";
    const failDeadline = message => {
      cleanup();
      try {
        if (fs.existsSync(output)) fs.unlinkSync(output);
      } catch (_) {}
      job.status = "error";
      job.phase = "error";
      job.error = message || deadlineMessage;
      console.error(job.error);
    };

    let targetDuration = duration;
    let audioDuration = null;

    if (audio) {
      try {
        const audioMeta = await media.probe(audio.path, config.TIMEOUTS.probe);
        if (audioMeta && Number(audioMeta.duration) > 0) audioDuration = Number(audioMeta.duration);
      } catch (error) {
        job.analysisError = "audioProbe: " + error.message;
      }
    }

    if (audioDuration !== null) {
      const cap = explicitDuration !== null ? Math.min(explicitDuration, audioDuration) : audioDuration;
      targetDuration = Number(Math.min(config.MAX_DURATION, Math.max(0.5, cap)).toFixed(3));
    }
    job.duration = targetDuration;

    try {
      await pipeline.analyzeAndPlan(job, {
        video: video.path,
        audio: audio ? audio.path : null,
        prompt,
        format,
        duration: targetDuration,
        audioDuration
      });
    } catch (error) {
      job.analysisError = "pipeline: " + (error && error.message ? error.message : String(error));
      job.phase = "processing";
    }

    if (remaining() <= 0) {
      failDeadline(deadlineMessage);
      return;
    }

    const editReady = Boolean(
      config.AUTO_EDIT &&
      job.plan &&
      job.plan.edl &&
      Array.isArray(job.plan.edl.segments) &&
      job.plan.edl.segments.length > 0
    );

    if (editReady) {
      try {
        const editInfo = await render.renderEditPlan({
          video: video.path,
          audio: audio ? audio.path : null,
          plan: job.plan,
          format,
          output,
          timeoutMs: Math.min(config.TIMEOUTS.render, remaining()),
          hasAudio: Boolean(job.analysis && job.analysis.hasAudio),
          onProgress: percent => {
            if (percent > job.progress) job.progress = Math.min(99, percent);
          }
        });

        cleanup();
        job.status = "done";
        job.phase = "done";
        job.progress = 100;
        job.planApplied = Array.isArray(job.plan.effects) ? job.plan.effects.slice() : [];
        job.edit = {
          targetDuration: editInfo.targetDuration,
          duration: editInfo.duration,
          segments: editInfo.segments,
          applied: editInfo.applied,
          audioSource: editInfo.audioSource
        };
        job.downloadUrl = `https://${req.get("host")}/download/${id}`;
        console.log("Video tamamlandı (edit):", id, "süre:", editInfo.duration);
        return;
      } catch (error) {
        job.analysisError = (job.analysisError ? job.analysisError + "; " : "") + "planRender: " + error.message;
        try {
          if (fs.existsSync(output)) fs.unlinkSync(output);
        } catch (_) {}
        if (error && error.code === "RENDER_TIMEOUT") {
          cleanup();
          job.status = "error";
          job.phase = "error";
          job.error = error.message;
          console.error(error.message);
          return;
        }
        console.error("EDL render hatası, legacy'ye düşülüyor:", error.message);
      }
    }

    const usePlan = !editReady && config.RENDER_ENGINE === "plan" && job.plan;
    if (usePlan) {
      try {
        await render.renderPlan({
          video: video.path,
          audio: audio ? audio.path : null,
          plan: job.plan,
          format,
          duration: targetDuration,
          output,
          timeoutMs: Math.min(config.TIMEOUTS.render, remaining()),
          hasAudio: Boolean(job.analysis && job.analysis.hasAudio),
          onProgress: percent => {
            if (percent > job.progress) job.progress = Math.min(99, percent);
          }
        });

        cleanup();
        job.status = "done";
        job.phase = "done";
        job.progress = 100;
        job.planApplied = Array.isArray(job.plan.effects) ? job.plan.effects.slice() : [];
        job.downloadUrl = `https://${req.get("host")}/download/${id}`;
        console.log("Video tamamlandı (plan):", id);
        return;
      } catch (error) {
        job.analysisError = (job.analysisError ? job.analysisError + "; " : "") + "planRender: " + error.message;
        try {
          if (fs.existsSync(output)) fs.unlinkSync(output);
        } catch (_) {}
        if (error && error.code === "RENDER_TIMEOUT") {
          cleanup();
          job.status = "error";
          job.phase = "error";
          job.error = error.message;
          console.error(error.message);
          return;
        }
        console.error("Plan render hatası, legacy'ye düşülüyor:", error.message);
      }
    }

    const fallbackBudget = remaining();
    if (fallbackBudget <= 0) {
      failDeadline(deadlineMessage);
      return;
    }

    await legacyRender(Math.min(config.TIMEOUTS.legacyRender, fallbackBudget));
  }

  // İstemciye hemen işlem kimliği döndür
  res.status(202).json({
    success: true,
    id,
    status: job.status,
    duration,
    statusUrl: `/status/${id}`
  });

  console.log("Video işleme başladı:", video.originalname);
  console.log("Müzik:", audio ? audio.originalname : "Orijinal ses");
  console.log("İşlem ID:", id);
  console.log("Süre:", duration);

  processJob().catch(error => {
    console.error("İşlem hatası:", error);
    cleanup();
    if (job.status !== "done") {
      job.status = "error";
      job.phase = "error";
      job.error = error && error.message ? error.message : "Video işlenemedi.";
    }
  });
});

// İşlem durumunu ve gerçek ilerlemeyi getir
app.get("/status/:id", (req, res) => {
  const id = req.params.id;

  if (!/^[a-f0-9-]{36}$/i.test(id)) {
    return res.status(400).json({
      error: "Geçersiz işlem kimliği."
    });
  }

  const job = jobs.get(id);

  if (!job) {
    return res.status(404).json({
      error: "İşlem bulunamadı veya sunucu yeniden başlatıldı."
    });
  }

  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    duration: job.duration,
    error: job.error,
    downloadUrl: job.downloadUrl,
    phase: job.phase || null,
    analysisError: job.analysisError || null,
    plan: job.plan
      ? {
          version: job.plan.version,
          effects: job.plan.effects,
          speed: job.plan.speed,
          bpm: job.plan.beatSync ? job.plan.beatSync.bpm : null,
          source: job.plan.source,
          targetDuration: job.plan.edl ? job.plan.edl.targetDuration : null
        }
      : null,
    edit: job.edit || (job.plan && job.plan.edl
      ? {
          targetDuration: job.plan.edl.targetDuration,
          beatAligned: job.plan.edl.beatAligned,
          bpm: job.plan.edl.bpm,
          segments: job.plan.edl.segments.length,
          musicOffset: job.plan.edl.musicOffset,
          applied: job.plan.edl.applied,
          safety: job.plan.edl.safety
        }
      : null)
  });
});

// MP4 indirme
app.get("/download/:id", (req, res) => {
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) {
    return res.status(400).send("Geçersiz dosya kimliği.");
  }

  const job = jobs.get(req.params.id);

  if (job && job.status !== "done") {
    return res.status(409).send("Video henüz hazır değil.");
  }

  const file = path.join(OUTPUTS, req.params.id + ".mp4");

  if (!fs.existsSync(file)) {
    return res.status(404).send("Video bulunamadı.");
  }

  res.download(file, "MuzanEditor.mp4");
});

// Eski işleri bellekten temizle
setInterval(() => {
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;

  for (const [id, job] of jobs.entries()) {
    if (job.createdAt < cutoff) {
      jobs.delete(id);
    }
  }
}, 30 * 60 * 1000).unref();

// Hata yönetimi
app.use((err, req, res, next) => {
  console.error("Sunucu hatası:", err);

  if (res.headersSent) return;

  if (err && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      error: "Dosya çok büyük. Maksimum " + Math.round(config.MAX_UPLOAD_BYTES / 1048576) + " MB."
    });
  }

  res.status(400).json({
    error: err.message || "İstek işlenemedi."
  });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("MuzanEditor aktif:", PORT);
});
