/**
 * 零依赖 Serverless 视觉识别代理（支持 智谱免费 glm-4v-flash / glm-4.6v-flash、通义千问、Gemini）
 * 自动解决浏览器 CORS 跨域拦截 + 自动保护 API Key + 针对单图模型自动分批识别并去重合并！
 *
 * 环境变量（在 Netlify / Vercel / Cloudflare 后台填写，二选一）：
 *   1) ZHIPU_API_KEY (+ 可选 ZHIPU_MODEL，默认 glm-4v-flash，完全免费！)
 *   2) GEMINI_API_KEY (+ 可选 GEMINI_MODEL，默认 gemini-2.5-flash)
 *   3) OPENAI_API_KEY + OPENAI_BASE_URL + OPENAI_MODEL
 */

function mergeExtracted(results) {
  let profile = { name: "", xhsId: "", bio: "", followers: 0 };
  const noteMap = new Map();

  for (const r of results) {
    if (!r || typeof r !== "object") continue;
    if (r.profile) {
      if (!profile.name && r.profile.name) profile.name = r.profile.name;
      if (!profile.xhsId && r.profile.xhsId) profile.xhsId = r.profile.xhsId;
      if (!profile.bio && r.profile.bio) profile.bio = r.profile.bio;
      if (!profile.followers && Number(r.profile.followers)) profile.followers = Number(r.profile.followers);
    }
    for (const n of Array.isArray(r.notes) ? r.notes : []) {
      const title = String(n.title || "").trim();
      if (!title) continue;
      const key = title.replace(/\s+/g, "").slice(0, 14).toLowerCase();
      const prev = noteMap.get(key);
      if (!prev) {
        noteMap.set(key, {
          title,
          date: n.date || "",
          time: n.time || "",
          views: Number(n.views) || 0,
          likes: Number(n.likes) || 0,
          collects: Number(n.collects) || 0,
          comments: Number(n.comments) || 0,
          vis: n.vis === "private" ? "private" : "public",
        });
      } else {
        // Keep the longer/clearer title and highest recognized metrics across overlapping video frames
        if (title.length > prev.title.length) prev.title = title;
        if (!prev.date && n.date) prev.date = n.date;
        if (!prev.time && n.time) prev.time = n.time;
        prev.views = Math.max(prev.views, Number(n.views) || 0);
        prev.likes = Math.max(prev.likes, Number(n.likes) || 0);
        prev.collects = Math.max(prev.collects, Number(n.collects) || 0);
        prev.comments = Math.max(prev.comments, Number(n.comments) || 0);
        if (n.vis === "private") prev.vis = "private";
      }
    }
  }
  return { profile, notes: [...noteMap.values()] };
}

function parseJsonLoose(text) {
  const cleaned = String(text || "").replace(/```json\s*|```/gi, "").trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return { profile: {}, notes: [] };
  try {
    return JSON.parse(m[0]);
  } catch {
    return { profile: {}, notes: [] };
  }
}

export async function runExtraction({ prompt, images }, env) {
  if (!prompt || !Array.isArray(images) || images.length === 0) {
    throw new Error("请上传至少一张截图或录屏画面");
  }
  const list = images.slice(0, 12);

  // 1) 智谱 BigModel（默认免费 glm-4v-flash / glm-4.6v-flash）
  if (env.ZHIPU_API_KEY) {
    const model = env.ZHIPU_MODEL || "glm-4v-flash";
    const endpoint = "https://open.bigmodel.cn/api/paas/v4/chat/completions";
    const callOneBatch = async (imgs) => {
      const content = [
        { type: "text", text: prompt },
        ...imgs.map((url) => ({ type: "image_url", image_url: { url } })),
      ];
      const r = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.ZHIPU_API_KEY}`,
        },
        body: JSON.stringify({ model, temperature: 0.1, messages: [{ role: "user", content }] }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error?.message || `智谱接口返回 ${r.status}`);
      return parseJsonLoose(data.choices?.[0]?.message?.content || "");
    };

    // glm-4v-flash 适合单图并发逐帧识别（不丢细节、且避免单图限制），再服务端统一去重合并
    const isSingleImgModel = /^glm-4v-flash$/i.test(model);
    if (isSingleImgModel && list.length > 1) {
      const results = [];
      // 3-way concurrency to stay gentle on free-tier rate limits
      for (let i = 0; i < list.length; i += 3) {
        const chunk = list.slice(i, i + 3);
        const batchRes = await Promise.all(chunk.map((img) => callOneBatch([img]).catch(() => ({ profile: {}, notes: [] }))));
        results.push(...batchRes);
      }
      return mergeExtracted(results);
    }
    return await callOneBatch(list);
  }

  // 2) Gemini API
  if (env.GEMINI_API_KEY) {
    const model = env.GEMINI_MODEL || "gemini-2.5-flash";
    const parts = [
      { text: prompt },
      ...list.map((url) => ({
        inline_data: {
          mime_type: "image/jpeg",
          data: String(url).includes(",") ? String(url).split(",")[1] : String(url),
        },
      })),
    ];
    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.1 },
        }),
      }
    );
    const data = await r.json();
    if (!r.ok) throw new Error(data.error?.message || "Gemini 调用失败");
    return parseJsonLoose(data.candidates?.[0]?.content?.parts?.[0]?.text || "");
  }

  // 3) 通用 OpenAI 兼容视觉接口（通义千问 / 豆包等）
  if (env.OPENAI_API_KEY) {
    const baseUrl = env.OPENAI_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
    const model = env.OPENAI_MODEL || "qwen-vl-plus";
    const content = [
      { type: "text", text: prompt },
      ...list.map((url) => ({ type: "image_url", image_url: { url } })),
    ];
    const r = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({ model, temperature: 0.1, messages: [{ role: "user", content }] }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error?.message || "视觉接口调用失败");
    return parseJsonLoose(data.choices?.[0]?.message?.content || "");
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
