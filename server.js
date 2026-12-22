import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite")
  .replace(/^models\//i, "")
  .trim();

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error("Sorğu çox böyükdür"));
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function searchWeb(query) {
  const results = [];
  const q = encodeURIComponent(query);

  try {
    const r = await fetch(
      `https://az.wikipedia.org/w/api.php?action=query&list=search&srsearch=${q}&utf8=&format=json&srlimit=3`
    );
    const d = await r.json();
    for (const item of d?.query?.search || []) {
      results.push({
        title: `AZ Wiki: ${item.title}`,
        url: `https://az.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, "_"))}`,
        snippet: item.snippet.replace(/<[^>]+>/g, "")
      });
    }
  } catch {}

  try {
    const r = await fetch(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${q}&utf8=&format=json&srlimit=2`
    );
    const d = await r.json();
    for (const item of d?.query?.search || []) {
      results.push({
        title: `EN Wiki: ${item.title}`,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, "_"))}`,
        snippet: item.snippet.replace(/<[^>]+>/g, "")
      });
    }
  } catch {}

  try {
    const r = await fetch(`https://api.duckduckgo.com/?q=${q}&format=json&no_html=1&skip_disambig=1`);
    const d = await r.json();
    if (d?.AbstractText) {
      results.unshift({
        title: d.Heading || "DuckDuckGo",
        url: d.AbstractURL || "https://duckduckgo.com",
        snippet: d.AbstractText
      });
    }
  } catch {}

  return results.slice(0, 5);
}

async function askGemini(message, history, context) {
  if (!GEMINI_API_KEY) return null;

  const systemInstruction =
    "Sən BO Group AI assistentisən. Yalnız Azərbaycan dilində cavab ver. " +
    "İnternet axtarış nəticələrindən istifadə et və uyğun yerlərdə [1], [2] mənbə işarəsi qoy.";

  const contents = [
    ...history
      .filter((m) => m && typeof m.content === "string" && m.content.trim())
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }]
      })),
    {
      role: "user",
      parts: [{ text: `Sual: ${message}\n\nAxtarış nəticələri:\n${context || "Tapılmadı."}` }]
    }
  ];

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents
    })
  });

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Gemini JSON olmayan cavab qaytardı (HTTP ${res.status})`);
  }

  if (!res.ok) {
    throw new Error(json?.error?.message || `Gemini HTTP ${res.status}`);
  }

  return (
    json?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim() || null
  );
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return sendJson(res, 200, { ok: true });

  if (req.method === "GET" && req.url === "/health") {
    return sendJson(res, 200, {
      ok: true,
      hasGeminiKey: Boolean(GEMINI_API_KEY),
      model: GEMINI_MODEL
    });
  }

  if (req.method === "POST" && req.url === "/api/chat") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || "{}");
      const message = String(body.message || "").trim();
      const history = Array.isArray(body.history) ? body.history.slice(-8) : [];

      if (!message) return sendJson(res, 400, { error: "Sorğu boşdur." });

      const sources = await searchWeb(message);
      const context = sources
        .map((s, i) => `[${i + 1}] ${s.title} (${s.url}): ${s.snippet}`)
        .join("\n");

      const aiReply = await askGemini(message, history, context);
      if (aiReply) {
        return sendJson(res, 200, { reply: aiReply, sources, mode: "gemini+web" });
      }

      const fallback = sources.length
        ? `İnternet axtarışı əsasında "${message}":\n\n` +
          sources.map((s, i) => `${i + 1}. ${s.title} — ${s.snippet}`).join("\n\n")
        : `"${message}" üzrə açıq axtarışda nəticə tapılmadı. Render-də GEMINI_API_KEY təyin et.`;

      return sendJson(res, 200, { reply: fallback, sources, mode: "web-only" });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || "Server xətası." });
    }
  }

  // Statik index.html-i təqdim et
  const indexPath = path.join(__dirname, "index.html");
  if (fs.existsSync(indexPath)) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(indexPath).pipe(res);
  }

  return sendJson(res, 404, { error: "Tapılmadı." });
});

server.listen(PORT, () => {
  console.log(`BO Group AI listening on :${PORT}`);
});
