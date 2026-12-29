import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json",
};

function makeShortId() {
  const chars = "23456789abcdefghjkmnpqrstuvwxyz";
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += chars[bytes[i] % chars.length];
  return out;
}

export default async (req) => {
  if (req.method === "OPTIONS") return new Response("", { status: 200, headers: CORS });

  try {
    const store = getStore("xhs-shared-reports");

    if (req.method === "GET") {
      const url = new URL(req.url);
      const id = (url.searchParams.get("id") || "").trim();
      if (!/^[a-z0-9]{6,12}$/i.test(id)) {
        return new Response(JSON.stringify({ error: "无效的报告链接 ID" }), { status: 400, headers: CORS });
      }
      const report = await store.get(`report-${id}`, { type: "json" });
      if (!report) {
        return new Response(JSON.stringify({ error: "未找到该年度报告，请确认链接是否完整" }), { status: 404, headers: CORS });
      }
      return new Response(JSON.stringify(report), { status: 200, headers: CORS });
    }

    if (req.method === "POST") {
      const rawText = await req.text();
      if (!rawText || rawText.length > 65536) {
        return new Response(JSON.stringify({ error: "报告数据过大或为空" }), { status: 400, headers: CORS });
      }
      const payload = JSON.parse(rawText);
      if (!payload || !payload.k || !payload.u) {
        return new Response(JSON.stringify({ error: "报告数据格式不正确" }), { status: 400, headers: CORS });
      }

      // Sanitize: never persist raw private-note toggle pool; only persist the already-filtered summary the user chose to share
      const cleanReport = {
        v: 1,
        mode: payload.mode === "lite" ? "lite" : "full",
        allowPrivate: Boolean(payload.allowPrivate),
        privTotal: 0,
        y: Number(payload.y) || 2026,
        u: {
          n: String(payload.u.n || "小红书创作者").slice(0, 32),
          id: String(payload.u.id || "").slice(0, 32),
          bio: String(payload.u.bio || "").slice(0, 120),
          f: Number(payload.u.f) || 0,
          url: "",
        },
        k: payload.k,
        hasDates: Boolean(payload.hasDates),
        hasTimes: Boolean(payload.hasTimes),
        tiers: Array.isArray(payload.tiers) ? payload.tiers.slice(0, 4) : [],
        m: Array.isArray(payload.m) ? payload.m.slice(0, 12) : [],
        mt: Array.isArray(payload.mt) ? payload.mt.slice(0, 12) : [],
        h: Array.isArray(payload.h) ? payload.h.slice(0, 24) : [],
        w: Array.isArray(payload.w) ? payload.w.slice(0, 7) : [],
        tm: payload.tm || {},
        top: Array.isArray(payload.top) ? payload.top.slice(0, 8) : [],
        kw: Array.isArray(payload.kw) ? payload.kw.slice(0, 10) : [],
        q: Array.isArray(payload.q) ? payload.q.slice(0, 4) : [],
        sharedAt: new Date().toISOString(),
      };

      const id = makeShortId();
      await store.setJSON(`report-${id}`, cleanReport);

      // Also increment anonymous shared counter
      try {
        const statsStore = getStore("xhs-annual-stats");
        const cur = (await statsStore.get("counter", { type: "json" })) || { total: 0, lite: 0, full: 0, shared: 0 };
        cur.shared = (Number(cur.shared) || 0) + 1;
        cur.updatedAt = new Date().toISOString();
        await statsStore.setJSON("counter", cur);
      } catch (_) {}

      return new Response(JSON.stringify({ id }), { status: 200, headers: CORS });
    }

    return new Response(JSON.stringify({ error: "Method Not Allowed" }), { status: 405, headers: CORS });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || "Share error" }), { status: 500, headers: CORS });
  }
};

export const config = {
  path: "/api/share",
};
