import { getStore } from "@netlify/blobs";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json",
};

export default async (req) => {
  if (req.method === "OPTIONS") return new Response("", { status: 200, headers: CORS });

  try {
    const store = getStore("xhs-annual-stats");
    const cur = (await store.get("counter", { type: "json" })) || {
      total: 0,
      lite: 0,
      full: 0,
      shared: 0,
      updatedAt: null,
    };

    if (req.method === "GET") {
      return new Response(JSON.stringify(cur), { status: 200, headers: CORS });
    }

    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const mode = body.mode === "full" ? "full" : "lite";
      const next = {
        total: (Number(cur.total) || 0) + 1,
        lite: (Number(cur.lite) || 0) + (mode === "lite" ? 1 : 0),
        full: (Number(cur.full) || 0) + (mode === "full" ? 1 : 0),
        shared: Number(cur.shared) || 0,
        updatedAt: new Date().toISOString(),
      };
      await store.setJSON("counter", next);
      return new Response(JSON.stringify(next), { status: 200, headers: CORS });
    }

    return new Response(JSON.stringify({ error: "Method Not Allowed" }), { status: 405, headers: CORS });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || "Stats error" }), { status: 500, headers: CORS });
  }
};

export const config = {
  path: "/api/stats",
};
