const path = require("path");
const express = require("express");
const cors = require("cors");
const multer = require("multer");

const app = express();
const PORT = process.env.PORT || 10000;

let targetBaseUrl = (
  process.env.TARGET_VTON_URL ||
  "https://2451224-proxy-7860.dsw-gateway-cn-hangzhou.data.aliyun.com"
).replace(/\/+$/, "");

const targetApiKey = process.env.TARGET_API_KEY || "";
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 20 * 60 * 1000);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 20 * 1024 * 1024,
  },
});

app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "chaofang-vton-relay",
    targetBaseUrl,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
});

app.get("/api/config/target", (req, res) => {
  res.json({
    code: 0,
    targetBaseUrl,
  });
});

app.post("/api/config/target", (req, res) => {
  const { targetUrl } = req.body || {};
  if (!targetUrl || typeof targetUrl !== "string" || !targetUrl.trim()) {
    return res.status(400).json({
      code: 400,
      error: "请提供有效的 targetUrl",
    });
  }
  targetBaseUrl = targetUrl.trim().replace(/\/+$/, "");
  return res.json({
    code: 0,
    message: "目标推理地址已更新",
    targetBaseUrl,
  });
});

app.post(
  "/api/tryon",
  upload.fields([
    { name: "person_image", maxCount: 1 },
    { name: "garment_image", maxCount: 1 },
  ]),
  async (req, res) => {
    const personFile = req.files?.person_image?.[0];
    const garmentFile = req.files?.garment_image?.[0];

    if (!personFile || !garmentFile) {
      return res.status(400).json({
        code: 400,
        error: "必须同时上传 person_image 和 garment_image",
      });
    }

    const forwardUrl = `${targetBaseUrl}/api/tryon`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const formData = new FormData();
      formData.append(
        "person_image",
        new Blob([personFile.buffer], {
          type: personFile.mimetype || "image/jpeg",
        }),
        personFile.originalname || "person.jpg"
      );
      formData.append(
        "garment_image",
        new Blob([garmentFile.buffer], {
          type: garmentFile.mimetype || "image/jpeg",
        }),
        garmentFile.originalname || "garment.jpg"
      );

      const fieldsToForward = [
        "category",
        "garment_photo_type",
        "seed",
        "num_samples",
        "num_timesteps",
        "guidance_scale",
        "segmentation_free",
      ];
      for (const key of fieldsToForward) {
        if (req.body && req.body[key] !== undefined && req.body[key] !== "") {
          formData.append(key, String(req.body[key]));
        }
      }

      const headers = {};
      if (targetApiKey) {
        headers["Authorization"] = `Bearer ${targetApiKey}`;
      }

      const upstreamRes = await fetch(forwardUrl, {
        method: "POST",
        headers,
        body: formData,
        signal: controller.signal,
      });

      const contentType = upstreamRes.headers.get("content-type") || "";

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text();
        return res.status(upstreamRes.status).json({
          code: upstreamRes.status,
          error: "魔搭后端返回错误",
          targetUrl: forwardUrl,
          contentType,
          detail: errText.slice(0, 500),
        });
      }

      if (contentType.startsWith("image/")) {
        const arrBuf = await upstreamRes.arrayBuffer();
        res.setHeader("Content-Type", contentType);
        return res.send(Buffer.from(arrBuf));
      }

      const rawText = await upstreamRes.text();
      try {
        const jsonData = JSON.parse(rawText);
        return res.json({
          ...jsonData,
          relayTargetBaseUrl: targetBaseUrl,
        });
      } catch {
        return res.status(502).json({
          code: 502,
          error: "魔搭后端返回的不是 JSON（可能命中了网关页面或未启动 API 服务）",
          targetUrl: forwardUrl,
          contentType,
          detail: rawText.slice(0, 500),
        });
      }
    } catch (err) {
      const isTimeout = err && err.name === "AbortError";
      return res.status(isTimeout ? 504 : 502).json({
        code: isTimeout ? 504 : 502,
        error: isTimeout
          ? "转发推理超时（纯 CPU 推理耗时较长，请检查魔搭实例状态或调低步数）"
          : "无法连接魔搭推理后端（请确认实例已启动且地址有效）",
        targetUrl: forwardUrl,
        detail: err && err.message ? err.message : String(err),
      });
    } finally {
      clearTimeout(timer);
    }
  }
);

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`潮纺智搭中转服务已启动，监听端口 ${PORT}，当前目标: ${targetBaseUrl}`);
});

server.timeout = REQUEST_TIMEOUT_MS + 10000;
server.requestTimeout = REQUEST_TIMEOUT_MS + 10000;
server.headersTimeout = REQUEST_TIMEOUT_MS + 15000;
