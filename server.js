const express = require("express");
const cors = require("cors");
const multer = require("multer");

const app = express();
const PORT = process.env.PORT || 3000;

// 内存中保存当前魔搭推理后端地址（可通过环境变量或 /api/config/target 动态更新）
let targetBaseUrl = (
  process.env.TARGET_VTON_URL ||
  "https://2451224-proxy-7860.dsw-gateway-cn-hangzhou.data.aliyun.com"
).replace(/\/+$/, "");

// 可选：若后端接口需要鉴权 Token，可在 Render 环境变量里配置
const targetApiKey = process.env.TARGET_API_KEY || "";

// 单次推理在 CPU 环境下可能耗时较长，设置较宽松的请求与响应超时（毫秒，默认 20 分钟）
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 20 * 60 * 1000);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 20 * 1024 * 1024, // 单张图片最大 20MB
  },
});

app.use(cors());
app.use(express.json({ limit: "2mb" }));

// 健康检查接口
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "chaofang-vton-relay",
    targetBaseUrl,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
});

// 查看当前转发目标地址
app.get("/api/config/target", (req, res) => {
  res.json({
    code: 0,
    targetBaseUrl,
  });
});

// 动态更新魔搭推理后端地址（DSW 重启后地址变化时可直接调用更新）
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

// 试衣请求中转接口：接收人物图、服装图与参数，转发至魔搭后端 /api/tryon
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

      // 透传类别及可选推理参数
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
          detail: errText,
        });
      }

      // 若上游直接返回二进制图片，则原样回传图片
      if (contentType.startsWith("image/")) {
        const arrBuf = await upstreamRes.arrayBuffer();
        res.setHeader("Content-Type", contentType);
        return res.send(Buffer.from(arrBuf));
      }

      // 若上游返回 JSON，附带中转服务地址信息后回传
      const jsonData = await upstreamRes.json();
      return res.json({
        ...jsonData,
        relayTargetBaseUrl: targetBaseUrl,
      });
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