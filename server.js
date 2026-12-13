
const express = require("express");
const multer = require("multer");
const ffmpeg = require("ffmpeg-static");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const app = express();

app.use(express.json());
app.set("trust proxy", 1);

// CORS
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Klasörler
const ROOT = "/tmp/muzan-editor";
const UPLOADS = path.join(ROOT, "uploads");
const OUTPUTS = path.join(ROOT, "outputs");

fs.mkdirSync(UPLOADS, { recursive: true });
fs.mkdirSync(OUTPUTS, { recursive: true });

// Dosya yükleme: MIME ve uzantı filtresi YOK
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
    fileSize: 500 * 1024 * 1024,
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

// Süre belirleme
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

// Geliştirilmiş otomatik edit motoru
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
    filters.push("colorbalance=rs=0.04:bs=-0.03");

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
    console.log("Reverse isteği algılandı; güvenli segmentli reverse henüz uygulanmıyor.");

  return filters.join(",");
}

// Dosya temizliği
function removeFile(file) {
  if (!file?.path) return;

  try {
    fs.unlinkSync(file.path);
  } catch (_) {}
}

// Video oluşturma
app.post("/generate", upload.any(), (req, res) => {
  const files = req.files || [];

  const video = files.find(file => file.fieldname === "video");
  const audio = files.find(file => file.fieldname === "audio");

  if (!video) {
    files.forEach(removeFile);
    return res.status(400).json({
      error: "Video dosyası bulunamadı. Form alanı video olmalı."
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
  const id = crypto.randomUUID();
  const output = path.join(OUTPUTS, id + ".mp4");

  const args = [
    "-y",
    "-threads", "1",
    "-filter_threads", "1",
    "-filter_complex_threads", "1",
    "-t", String(duration),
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
    "-t", String(duration),
    "-movflags", "+faststart",
    output
  );

  console.log("Video işleme başladı:", video.originalname);
  console.log("Müzik:", audio ? audio.originalname : "Orijinal ses");
  console.log("Süre:", duration);

  let errorOutput = "";
  let finished = false;

  const process = spawn(ffmpeg, args);

  function cleanup() {
    files.forEach(removeFile);
  }

  process.stderr.on("data", data => {
    errorOutput += data.toString();
  });

  process.on("error", error => {
    if (finished) return;
    finished = true;
    cleanup();

    console.error(error);

    if (!res.headersSent) {
      res.status(500).json({
        error: "FFmpeg başlatılamadı."
      });
    }
  });

  process.on("close", code => {
    if (finished) return;
    finished = true;
    cleanup();

    if (code !== 0 || !fs.existsSync(output)) {
      console.error(errorOutput.slice(-3000));

      if (!res.headersSent) {
        res.status(500).json({
          error: "Video işlenemedi. Sunucu işlem hatası."
        });
      }

      return;
    }

    console.log("Video tamamlandı:", id);

    res.json({
      success: true,
      duration,
      downloadUrl: `https://${req.get("host")}/download/${id}`
    });
  });
});

// MP4 indirme
app.get("/download/:id", (req, res) => {
  if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) {
    return res.status(400).send("Geçersiz dosya kimliği.");
  }

  const file = path.join(OUTPUTS, req.params.id + ".mp4");

  if (!fs.existsSync(file)) {
    return res.status(404).send("Video bulunamadı.");
  }

  res.download(file, "MuzanEditor.mp4");
});

// Hata yönetimi
app.use((err, req, res, next) => {
  console.error("Sunucu hatası:", err);

  if (!res.headersSent) {
    res.status(400).json({
      error: err.message || "İstek işlenemedi."
    });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("MuzanEditor aktif:", PORT);
});
