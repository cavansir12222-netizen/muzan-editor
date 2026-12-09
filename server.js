
const express = require("express");

const app = express();

app.use(express.json({ limit: "10mb" }));

app.get("/", (req, res) => {
  res.send("MuzanEditor AI Server aktif!");
});

app.post("/generate", async (req, res) => {
  try {
    const { prompt, format, duration } = req.body;

    if (!prompt || !format || !duration || duration < 1 || duration > 20) {
      return res.status(400).json({
        error: "Geçersiz istek. Video süresi 1-20 saniye olmalı."
      });
    }

    return res.status(501).json({
      status: "not_connected",
      message: "Gerçek AI video motoru henüz bağlanmadı."
    });

  } catch (error) {
    return res.status(500).json({
      error: "Sunucu hatası."
    });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`MuzanEditor çalışıyor: ${PORT}`);
});
