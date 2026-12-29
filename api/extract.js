/**
 * 零依赖 Serverless 视觉识别代理（适用于 Vercel / Cloudflare / 阿里云函数计算）
 * 作用：把你的多模态视觉 API Key 安全保存在服务端环境变量中，
 * 让所有小红书用户打开 H5 网页上传截图或录屏即可直接生成报告，无需填写任何 Key 或密码！
 *
 * 环境变量（二选一）：
 *   1) GEMINI_API_KEY (+ 可选 GEMINI_MODEL，默认 gemini-2.5-flash)
 *   2) OPENAI_API_KEY + OPENAI_BASE_URL + OPENAI_MODEL（支持通义千问 qwen-vl-plus / 豆包 / 智谱等）
 */

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  try {
    const { prompt, images } = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    if (!prompt || !Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ error: "请上传至少一张截图或录屏画面" });
    }
    if (images.length > 20) {
      return res.status(400).json({ error: "单次最多支持 20 张画面" });
    }

    // 优先使用 Gemini API（对中文截图与长图多帧去重效果极佳）
    if (process.env.GEMINI_API_KEY) {
      const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
      const parts = [
        { text: prompt },
        ...images.map((url) => ({
          inline_data: {
            mime_type: "image/jpeg",
            data: String(url).includes(",") ? String(url).split(",")[1] : String(url),
          },
        })),
      ];
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`,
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
      if (!r.ok) return res.status(r.status).json({ error: data.error?.message || "Gemini 调用失败" });
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
      return res.status(200).json(JSON.parse(text.replace(/^```json\s*|```$/g, "").trim()));
    }

    // 备用：OpenAI 兼容视觉接口（通义千问 Qwen-VL / 火山豆包 / 智谱 GLM-4V 等）
    if (process.env.OPENAI_API_KEY) {
      const baseUrl = process.env.OPENAI_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
      const model = process.env.OPENAI_MODEL || "qwen-vl-plus";
      const content = [
        { type: "text", text: prompt },
        ...images.map((url) => ({ type: "image_url", image_url: { url } })),
      ];
      const r = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({ model, temperature: 0.1, messages: [{ role: "user", content }] }),
      });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error?.message || "视觉接口调用失败" });
      const text = data.choices?.[0]?.message?.content || "";
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) return res.status(502).json({ error: "模型未返回有效 JSON" });
      return res.status(200).json(JSON.parse(match[0]));
    }

    return res.status(500).json({ error: "服务端尚未配置 GEMINI_API_KEY 或 OPENAI_API_KEY 环境变量" });
  } catch (err) {
    return res.status(500).json({ error: err.message || "服务端识别异常" });
  }
}
