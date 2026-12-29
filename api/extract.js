import crypto from "node:crypto";

/**
 * 零依赖 Serverless 视觉识别代理（专为 智谱免费 glm-4v-flash / glm-4.6v-flash、通义千问、Gemini 优化）
 * - 自动使用智谱官方 HS256 JWT 鉴权（彻底兼容全版本智谱账号）
 * - 单帧快速识别（每次 2-4 秒，绝不触发 Netlify 10 秒超时与智谱并发限流）
 * - 同时兼容管道符行格式（NOTE|...）与 JSON 格式
 */

function b64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function buildZhipuBearer(rawKey) {
  const cleaned = String(rawKey || "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();
  const dotIdx = cleaned.indexOf(".");
  if (dotIdx <= 0 || dotIdx === cleaned.length - 1 || cleaned.includes("*")) {
    return { token: cleaned, diag: `len=${cleaned.length},hasDot=${dotIdx > 0},hasStar=${cleaned.includes("*")},tail=${cleaned.slice(-4)}` };
  }
  const id = cleaned.slice(0, dotIdx);
  const secret = cleaned.slice(dotIdx + 1);
  const nowMs = Date.now();
  const header = b64Url(JSON.stringify({ alg: "HS256", sign_type: "SIGN" }));
  const payload = b64Url(JSON.stringify({ api_key: id, exp: nowMs + 300_000, timestamp: nowMs }));
  const sig = b64Url(crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest());
  return {
    token: `${header}.${payload}.${sig}`,
    diag: `len=${cleaned.length},idLen=${id.length},secLen=${secret.length},tail=${cleaned.slice(-4)}`,
  };
}

function parseChineseNum(str) {
  if (str === undefined || str === null) return 0;
  const s = String(str).replace(/,/g, "").trim();
  const m = s.match(/(\d+(?:\.\d+)?)\s*(万|w|W|千|k|K)?/);
  if (!m) return 0;
  let v = parseFloat(m[1]);
  if (m[2] === "万" || m[2] === "w" || m[2] === "W") v *= 10000;
  else if (m[2] === "千" || m[2] === "k" || m[2] === "K") v *= 1000;
  return Math.round(v);
}

function parseModelOutput(text, mode) {
  const raw = String(text || "").trim();
  const profile = { name: "", xhsId: "", bio: "", followers: 0 };
  const notes = [];

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const clean = line.replace(/^[\-\*\d\.\s]+/, "").trim();
    if (/^PROFILE\s*[|｜]/i.test(clean)) {
      const p = clean.split(/[|｜]/).map((s) => s.trim());
      if (p[1] && p[1] !== "无" && p[1] !== "未知") profile.name = p[1];
      if (p[2] && p[2] !== "无" && p[2] !== "未知") profile.xhsId = p[2];
      continue;
    }
    if (/^NOTE\s*[|｜]/i.test(clean)) {
      const p = clean.split(/[|｜]/).map((s) => s.trim());
      if (mode === "full" && p.length >= 8) {
        const title = p[1];
        if (!title || title === "标题") continue;
        notes.push({
          title,
          date: /\d{4}-\d{1,2}-\d{1,2}/.test(p[2]) ? p[2] : "",
          time: /\d{1,2}:\d{2}/.test(p[3]) ? p[3] : "",
          views: parseChineseNum(p[4]),
          likes: parseChineseNum(p[5]),
          collects: parseChineseNum(p[6]),
          comments: parseChineseNum(p[7]),
          vis: /private|私密|仅自己/i.test(p[8] || "") ? "private" : "public",
        });
      } else if (p.length >= 3) {
        const title = p[1];
        if (!title || title === "标题") continue;
        notes.push({
          title,
          date: "",
          time: "",
          likes: parseChineseNum(p[2]),
          views: parseChineseNum(p[3]),
          collects: 0,
          comments: 0,
          vis: /private|私密|仅自己/i.test(p[4] || "") ? "private" : "public",
        });
      }
    }
  }

  if (notes.length > 0 || profile.name) {
    return { profile, notes, _rawPreview: raw.slice(0, 140) };
  }

  const cleaned = raw.replace(/```json\s*|```/gi, "").trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]);
      return {
        profile: obj.profile || profile,
        notes: Array.isArray(obj.notes) ? obj.notes : [],
        _rawPreview: raw.slice(0, 140),
      };
    } catch (_) {}
  }

  return { profile, notes, _rawPreview: raw.slice(0, 180) };
}

async function fetchWithRetry(url, options, retries = 1, diagHint = "") {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const resp = await fetch(url, options);
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) return data;
    const errCode = data?.error?.code;
    const isRateLimit = resp.status === 429 || errCode === "1302" || errCode === "1305";
    if (isRateLimit && attempt < retries) {
      await new Promise((r) => setTimeout(r, 1800 * (attempt + 1)));
      continue;
    }
    const baseMsg = data?.error?.message || `上游视觉接口返回 ${resp.status} (code: ${errCode || "unknown"})`;
    throw new Error(diagHint ? `${baseMsg} [${diagHint}]` : baseMsg);
  }
}

export async function runExtraction({ prompt, images, mode = "lite" }, env) {
  if (!prompt || !Array.isArray(images) || images.length === 0) {
    throw new Error("请上传至少一张截图或录屏画面");
  }
  const imgUrl = String(images[0]);

  // 1) 智谱 BigModel（官方 HS256 JWT 鉴权 + 默认免费 glm-4v-flash）
  if (env.ZHIPU_API_KEY) {
    const model = env.ZHIPU_MODEL || "glm-4v-flash";
    const { token, diag } = buildZhipuBearer(env.ZHIPU_API_KEY);
    const data = await fetchWithRetry(
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.01,
          messages: [
            {
              role: "user",
              content: [
                { type: "image_url", image_url: { url: imgUrl } },
                { type: "text", text: prompt },
              ],
            },
          ],
        }),
      },
      1,
      diag
    );
    const text = data.choices?.[0]?.message?.content || "";
    return parseModelOutput(text, mode);
  }

  // 2) Gemini API
  if (env.GEMINI_API_KEY) {
    const model = env.GEMINI_MODEL || "gemini-2.5-flash";
    const parts = [
      ...images.slice(0, 6).map((url) => ({
        inline_data: {
          mime_type: "image/jpeg",
          data: String(url).includes(",") ? String(url).split(",")[1] : String(url),
        },
      })),
      { text: prompt },
    ];
    const data = await fetchWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0.1 } }),
      }
    );
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    return parseModelOutput(text, mode);
  }

  // 3) 通用 OpenAI 兼容视觉接口
  if (env.OPENAI_API_KEY) {
    const baseUrl = env.OPENAI_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
    const model = env.OPENAI_MODEL || "qwen-vl-plus";
    const data = await fetchWithRetry(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY.trim()}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: imgUrl } },
              { type: "text", text: prompt },
            ],
          },
        ],
      }),
    });
    const text = data.choices?.[0]?.message?.content || "";
    return parseModelOutput(text, mode);
  }

  throw new Error("服务端尚未配置 ZHIPU_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY 环境变量");
}

// Vercel Serverless Handler
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    const out = await runExtraction(body, process.env);
    return res.status(200).json(out);
  } catch (err) {
    return res.status(500).json({ error: err.message || "识别异常" });
  }
}
