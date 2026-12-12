
const express = require("express");
const multer = require("multer");
const ffmpeg = require("ffmpeg-static");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.set("trust proxy", 1);
app.use(express.json());

// CORS
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

const ROOT = "/tmp/muzan-editor";
const UPLOADS = path.join(ROOT, "uploads");
const OUTPUTS = path.join(ROOT, "outputs");

fs.mkdirSync(UPLOADS, { recursive: true });
fs.mkdirSync(OUTPUTS, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS),
  filename: (req, file, cb) => {
    cb(null, crypto.randomUUID() + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const isVideo = file.fieldname === "video" &&
      file.mimetype.startsWith("video/");
    const isAudio = file.fieldname === "audio" &&
      file.mimetype.startsWith("audio/");

    if (isVideo || isAudio) return cb(null, true);
    cb(new Error("Geçersiz dosya türü."));
  }
});

app.get("/", (req, res) => {
  res.send("MuzanEditor AI Server aktif!");
});

app.get("/test-ai", (req, res) => {
  res.json({
    status: "ready",
    message: "MuzanEditor video sunucusu aktif."
  });
});

function getDuration(prompt) {
  const match = prompt.match(/(\d{1,2})\s*(?:saniye|sn|sec|seconds|s)\b/i);
  const duration = match ? Number(match[1]) : 20;
  return Math.max(1, Math.min(20, duration));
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
    `scale=${width}:${height}:force_original_aspect_ratio=increase`,
    `crop=${width}:${height}`,
    "setsar=1",
    "fps=30"
  ];

  if (/siyah.?beyaz|black.?white|black and white/.test(p)) {
    filters.push("hue=s=0");
  }

  if (/sinematik|cinematic|kontrast/.test(p)) {
    filters.push("eq=contrast=1.15:saturation=1.15:brightness=-0.02");
  }

  if (/keskin|sharp/.test(p)) {
    filters.push("unsharp=5:5:0.8:3:3:0.4");
  }

  if (/bulanık|blur/.test(p)) {
    filters.push("gblur=sigma=1");
  }

  if (/ayna|mirror/.test(p)) {
    filters.push("hflip");
  }

  if (/ters|reverse/.test(p)) {
    filters.push("reverse");
  }

  if (/yavaş|slow motion|slowmo/.test(p)) {
    filters.push("setpts=1.25*PTS");
  }

  if (/hızlı|fast motion|speed up/.test(p)) {
    filters.push("setpts=0.75*PTS");
  }

  return filters.join(",");
}

app.post(
  "/generate",
  upload.fields([
    { name: "video", maxCount: 1 },
    { name: "audio", maxCount: 1 }
  ]),
  async (req, res) => {
    const video = req.files?.video?.[0];
    const audio = req.files?.audio?.[0];

    if (!video) {
      return res.status(400).json({ error: "Video dosyası gerekli." });
    }

    const prompt = String(req.body.prompt || "");
    const format = String(req.body.format || "tiktok");
    const duration = getDuration(prompt);

    if (!prompt.trim()) {
      return res.status(400).json({ error: "Edit komutu gerekli." });
    }

    const id = crypto.randomUUID();
    const output = path.join(OUTPUTS, id + ".mp4");
    const filters = makeFilters(prompt, format);

    const args = ["-y", "-i", video.path];

    if (audio) {
      args.push("-stream_loop", "-1", "-i", audio.path);
    }

    args.push(
      "-map", "0:v:0",
      "-vf", filters,
      "-c:v", "libx264",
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

    const process = spawn(ffmpeg, args);
    let errorOutput = "";

    process.stderr.on("data", data => {
      errorOutput += data.toString();
    });

    process.on("error", error => {
      cleanup();
      console.error(error);
      if (!res.headersSent) {
        res.status(500).json({ error: "FFmpeg başlatılamadı." });
      }
    });

    process.on("close", code => {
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

      const base = `https://${req.get("host")}`;

      res.json({
        success: true,
        duration,
        downloadUrl: `${base}/download/${id}`
      });
    });

    function cleanup() {
      for (const file of [video.path, audio?.path]) {
        if (file) {
          try {
            fs.unlinkSync(file);
          } catch (_) {}
        }
      }
    }
  }
);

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

app.use((err, req, res, next) => {
  console.error(err);
  if (!res.headersSent) {
    res.status(400).json({
      error: err.message || "İstek işlenemedi."
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("MuzanEditor server aktif: " + PORT);
});
