import crypto from "node:crypto";

/**
 * 零依赖 Serverless 视觉识别代理（专为 智谱免费 glm-4v-flash / glm-4.6v-flash、通义千问、Gemini 优化）
 * - 智谱官方 HS256 JWT 鉴权
 * - 完整版严格按屏幕从左到右自然顺序（观看|评论|点赞|收藏）提取，杜绝小模型心算重排导致串列
 * - 自动兼容「日期+时间合在1列」与「日期、时间分成2列」，彻底消除列偏移 bug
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
  // Guard: never parse a YYYY-MM-DD date string or HH:mm time string as a metric count!
  if (/^\d{4}[-/.年]\d{1,2}/.test(s) || /^\d{1,2}:\d{2}$/.test(s)) return 0;
  const m = s.match(/(\d+(?:\.\d+)?)\s*(万|w|W|千|k|K)?/);
  if (!m) return 0;
  let v = parseFloat(m[1]);
  if (m[2] === "万" || m[2] === "w" || m[2] === "W") v *= 10000;
  else if (m[2] === "千" || m[2] === "k" || m[2] === "K") v *= 1000;
  const out = Math.round(v);
  // Guard against absurd OCR hallucination numbers (> 5,000,000 on a single personal note)
  return out > 5000000 ? 0 : out;
}

function extractDateTimeParts(str) {
  const s = String(str || "").trim();
  const dm = s.match(/(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/);
  const tm = s.match(/(\d{1,2}):(\d{2})/);
  return {
    date: dm ? `${dm[1]}-${String(dm[2]).padStart(2, "0")}-${String(dm[3]).padStart(2, "0")}` : "",
    time: tm ? `${String(tm[1]).padStart(2, "0")}:${tm[2]}` : "",
  };
}

function isCreatorUiNoise(title) {
  const t = String(title || "").trim();
  if (!t || t.length < 2) return true;
  return /^(?:完整标题|完整笔记标题|标题|首页|笔记管理|builder\s*hub|red\s*skill|小工具|数据看板|账号概览|内容分析|粉丝数据|活动中心|笔记灵感|创作学院|创作百科|收起侧边栏|发布笔记|创作服务平台|小红书创作服务平台|全部\s*\d*|已发布|审核中|未通过|搜索已发布的笔记)$/i.test(t);
}

export function parseModelOutput(text, mode) {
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
      if (mode === "full") {
        // Full mode: robustly locate the date column (never fall back to Lite column positions!)
        // Expected: NOTE | 标题 | 发布时间(YYYY-MM-DD HH:mm) | 观看 | 评论 | 点赞 | 收藏 | public/private
        // Also gracefully handles if model split date & time into 2 columns, OR if title contained a "|" separator!
        const dateIdx = p.findIndex((col, idx) => idx >= 2 && /20\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}/.test(col));
        if (dateIdx < 2) continue;
        const title = p.slice(1, dateIdx).join("｜").trim();
        if (isCreatorUiNoise(title)) continue;

        let dt = extractDateTimeParts(p[dateIdx]);
        let numStart = dateIdx + 1;
        // If model split HH:mm into the next column, consume it cleanly so numbers NEVER shift!
        if (!dt.time && p[numStart] && /^\d{1,2}:\d{2}(:\d{2})?$/.test(p[numStart])) {
          dt.time = extractDateTimeParts(p[numStart]).time;
          numStart++;
        }

        // Exact screen left-to-right order on creator.xiaohongshu.com:
        // [0]=👁观看, [1]=💬评论, [2]=♡点赞, [3]=☆收藏, (optional [4]=↗分享), last=public/private
        const tailCols = p.slice(numStart);
        let vis = "public";
        const metricNums = [];
        for (const col of tailCols) {
          if (/private|私密|仅自己/i.test(col)) { vis = "private"; continue; }
          if (/^public|公开$/i.test(col)) { continue; }
          metricNums.push(parseChineseNum(col));
        }

        const views = metricNums[0] || 0;
        const comments = metricNums[1] || 0;
        const likes = metricNums[2] || 0;
        const collects = metricNums[3] || 0;

        notes.push({
          title,
          date: dt.date,
          time: dt.time,
          views,
          likes,
          collects,
          comments,
          vis,
        });
      } else {
        // Lite mode: exact left-to-right screen order on mobile Xiaohongshu card:
        // NOTE | 标题(可能含｜) | 左下角小眼睛浏览数 | 右下角小爱心点赞数 | public/private
        if (p.length < 3) continue;
        const last = p[p.length - 1] || "";
        const hasVis = /public|private|公开|私密|仅自己/i.test(last);
        const vis = /private|私密|仅自己/i.test(last) ? "private" : "public";
        const endIdx = hasVis ? p.length - 1 : p.length;
        let title = "", views = 0, likes = 0;
        if (endIdx >= 4 && /^\d/.test(p[endIdx - 1]) && /^\d/.test(p[endIdx - 2])) {
          title = p.slice(1, endIdx - 2).join("｜").trim();
          views = parseChineseNum(p[endIdx - 2]);
          likes = parseChineseNum(p[endIdx - 1]);
          // Guard: on Xiaohongshu, likes can NEVER exceed views! Auto-swap if reversed.
          if (views > 0 && likes > views) {
            const tmp = views;
            views = likes;
            likes = tmp;
          }
        } else {
          title = p.slice(1, endIdx - 1).join("｜").trim();
          likes = parseChineseNum(p[endIdx - 1]);
        }
        if (isCreatorUiNoise(title)) continue;
        notes.push({ title, date: "", time: "", likes, views, collects: 0, comments: 0, vis });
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

async function fetchWithRetry(url, options, retries = 2, diagHint = "") {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const resp = await fetch(url, options);
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) return data;
    const errCode = data?.error?.code;
    const isRateLimit = resp.status === 429 || errCode === "1302" || errCode === "1305";
    if (isRateLimit && attempt < retries) {
      await new Promise((r) => setTimeout(r, 1400 * (attempt + 1)));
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

  if (env.ZHIPU_API_KEY) {
    const model = env.ZHIPU_MODEL || "glm-4v-flash";
    const { token, diag } = buildZhipuBearer(env.ZHIPU_API_KEY);
    const data = await fetchWithRetry(
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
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
      2,
      diag
    );
    const text = data.choices?.[0]?.message?.content || "";
    return parseModelOutput(text, mode);
  }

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
        body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0.01 } }),
      }
    );
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    return parseModelOutput(text, mode);
  }

  if (env.OPENAI_API_KEY) {
    const baseUrl = env.OPENAI_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
    const model = env.OPENAI_MODEL || "qwen-vl-plus";
    const data = await fetchWithRetry(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.OPENAI_API_KEY.trim()}` },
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
    });
    const text = data.choices?.[0]?.message?.content || "";
    return parseModelOutput(text, mode);
  }

  throw new Error("服务端尚未配置 ZHIPU_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY 环境变量");
}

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
