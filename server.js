const express = require("express");

const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.send("MuzanEditor AI Server aktif!");
});

app.get("/test-ai", async (req, res) => {
  if (!process.env.HF_TOKEN) {
    return res.status(500).json({
      status: "error",
      message: "HF_TOKEN bulunamadı."
    });
  }

  res.json({
    status: "ready",
    message: "Hugging Face token sunucuda kayıtlı."
  });
});

app.post("/generate", async (req, res) => {
  res.status(501).json({
    status: "not_connected",
    message: "Video üretim modeli henüz bağlanmadı."
  });
});

app.listen(process.env.PORT || 3000);
