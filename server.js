
const express = require("express");
const multer = require("multer");
const ffmpeg = require("ffmpeg-static");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.use(express.json());

const ROOT = path.join(os.tmpdir(), "muzan-editor");
const UPLOADS = path.join(ROOT, "uploads");
const OUTPUTS = path.join(ROOT, "outputs");

for (const dir of [UPLOADS, OUTPUTS]) {
  fs.mkdirSync(dir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: UPLOADS,
  filename: (req, file, cb) => {
    cb(null, crypto.randomUUID() + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 200 * 1024 * 1024,
    files: 2
  },
  fileFilter: (req, file, cb) => {
    const isVideo = file.fieldname === "video" &&
      file.mimetype.startsWith("video/");
    const isAudio = file.fieldname === "audio" &&
      file.mimetype.startsWith("audio/");

    cb(null, isVideo || isAudio);
  }
});

app.get("/", (req, res) => {
  res.send("MuzanEditor video sunucusu aktif!");
});

app.get("/test-ai", (req, res) => {
  res.json({
    status: process.env.HF_TOKEN ? "token_ready" : "token_missing",
    message: "Video motoru ve sunucu kontrol edildi."
  });
});

function makeFilters(prompt, format) {
  const p = prompt.toLowerCase();

  const portrait = ["tiktok", "shorts", "reels", "9:16"].includes(
    String(format).toLowerCase()
  );

  const width = portrait ? 720 : 1280;
  const height = portrait ? 1280 : 720;

  const filters = [
    `scale=${width}:${height}:force_original_aspect_ratio=increase`,
    `crop=${width}:${height}`,
    "setsar=1"
  ];

  if (p.includes("siyah beyaz") || p.includes("black and white")) {
    filters.push("hue=s=0");
  }

  if (p.includes("canlı renk") || p.includes("vibrant")) {
    filters.push("eq=saturation=1.35:contrast=1.08");
  }

  if (p.includes("parlak") || p.includes("bright")) {
    filters.push("eq=brightness=0.06");
  }

  if (p.includes("keskin") || p.includes("sharp")) {
    filters.push("unsharp=5:5:0.8:3:3:0.4");
  }

  if (p.includes("bulanık") || p.includes("blur")) {
    filters.push("boxblur=2:1");
  }

  if (p.includes("ayna") || p.includes("mirror")) {
    filters.push("hflip");
  }

  if (p.includes("ters") || p.includes("reverse")) {
    filters.push("reverse");
  }

  let speed = 1;

  if (p.includes("yavaş") || p.includes("slow motion")) {
    speed = 0.7;
  } else if (p.includes("hızlandır") || p.includes("fast")) {
    speed = 1.5;
  }

  if (speed !== 1) {
    filters.push(`setpts=PTS/${speed}`);
  }

  return { filters, speed };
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
      return res.status(400).json({
        error: "Video dosyası gerekli."
      });
    }

    const prompt = String(req.body.prompt || "").trim();
    const format = String(req.body.format || "tiktok");

    if (!prompt) {
      fs.unlinkSync(video.path);
      if (audio) fs.unlinkSync(audio.path);

      return res.status(400).json({
        error: "Edit açıklaması gerekli."
      });
    }

    const id = crypto.randomUUID();
    const output = path.join(OUTPUTS, id + ".mp4");

    const { filters, speed } = makeFilters(prompt, format);

    const args = ["-y", "-i", video.path];

    if (audio) {
      args.push("-stream_loop", "-1", "-i", audio.path);
    }

    args.push(
      "-vf", filters.join(","),
      "-map", "0:v:0"
    );

    if (audio) {
      args.push("-map", "1:a:0");
    } else {
      args.push("-map", "0:a?");
      if (speed !== 1) {
        args.push("-filter:a", `atempo=${speed}`);
      }
    }

    args.push(
      "-t", "20",
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-crf", "23",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      "-movflags", "+faststart",
      "-shortest",
      output
    );

    const process = spawn(ffmpeg, args);

    let errorText = "";

    process.stderr.on("data", data => {
      errorText += data.toString();
    });

    process.on("error", error => {
      cleanup();
      return res.status(500).json({
        error: "FFmpeg başlatılamadı: " + error.message
      });
    });

    process.on("close", code => {
      cleanup();

      if (code !== 0 || !fs.existsSync(output)) {
        return res.status(500).json({
          error: "Video işleme başarısız.",
          details: errorText.slice(-1500)
        });
      }

      res.json({
        status: "completed",
        message: "Video düzenlendi.",
        downloadUrl: `/download/${id}`
      });
    });

    function cleanup() {
      for (const file of [video.path, audio?.path]) {
        if (file && fs.existsSync(file)) {
          fs.unlinkSync(file);
        }
      }
    }
  }
);

app.get("/download/:id", (req, res) => {
  if (!/^[a-f0-9-]{36}$/.test(req.params.id)) {
    return res.status(400).send("Geçersiz dosya kimliği.");
  }

  const file = path.join(OUTPUTS, req.params.id + ".mp4");

  if (!fs.existsSync(file)) {
    return res.status(404).send("Video bulunamadı.");
  }

  res.download(file, "MuzanEditor.mp4");
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("MuzanEditor video sunucusu aktif: " + PORT);
});
