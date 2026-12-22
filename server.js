import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = path.join(__dirname, "data");
const MEMORY_FILE = path.join(DATA_DIR, "memory.json");

const PORT = Number(process.env.PORT) || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite")
  .replace(/^models\//i, "")
  .trim();
const FALLBACK_MODELS = (
  process.env.GEMINI_FALLBACK_MODELS ||
  "gemini-3.5-flash-lite,gemini-2.5-flash-lite,gemini-2.5-flash,gemini-2.0-flash"
)
  .split(",")
  .map((m) => m.replace(/^models\//i, "").trim())
  .filter(Boolean);

const VIDEO_API_URL = (process.env.VIDEO_API_URL || "").trim();
const VIDEO_API_KEY = (process.env.VIDEO_API_KEY || "").trim();
const MEMORY_SYNC_URL = (process.env.MEMORY_SYNC_URL || "").trim();

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(MEMORY_FILE)) {
  fs.writeFileSync(MEMORY_FILE, JSON.stringify({ messages: [], facts: [] }, null, 2), "utf8");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isTransientDemandError(msg = "") {
  return /high demand|overloaded|unavailable|resource_exhausted|quota|429|503|504/i.test(msg);
}

function readMemory() {
  try {
    const d = JSON.parse(fs.readFileSync(MEMORY_FILE, "utf8"));
    return {
      messages: Array.isArray(d.messages) ? d.messages : [],
      facts: Array.isArray(d.facts) ? d.facts : []
    };
  } catch {
    return { messages: [], facts: [] };
  }
}

async function writeMemory(mem) {
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(mem, null, 2), "utf8");
  if (MEMORY_SYNC_URL) {
    fetch(MEMORY_SYNC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mem)
    }).catch(() => {});
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (Buffer.byteLength(raw, "utf8") > 2_000_000) {
        reject(new Error("Sorğu çox böyükdür."));
        req.destroy();
      }
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function searchWeb(query) {
  const q = encodeURIComponent(query);
  const sources = [];
  await Promise.all([
    fetch(`https://az.wikipedia.org/w/api.php?action=query&list=search&srsearch=${q}&utf8=&format=json&srlimit=3`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) =>
        (d?.query?.search || []).forEach((it) =>
          sources.push({
            title: `AZ Wiki: ${it.title}`,
            url: `https://az.wikipedia.org/wiki/${encodeURIComponent(it.title.replace(/ /g, "_"))}`,
            snippet: String(it.snippet || "").replace(/<[^>]+>/g, "")
          })
        )
      )
      .catch(() => {}),
    fetch(`https://api.duckduckgo.com/?q=${q}&format=json&no_html=1&skip_disambig=1`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.AbstractText) {
          sources.unshift({
            title: d.Heading || "DuckDuckGo",
            url: d.AbstractURL || "https://duckduckgo.com",
            snippet: d.AbstractText
          });
        }
      })
      .catch(() => {})
  ]);
  return sources.slice(0, 4);
}

function buildSearchFallbackReply(query, sources) {
  if (!sources.length) {
    return `"${query}" üzrə hazırda həm model yüklənib, həm də açıq mənbə xülasəsi qayıtmadı. Bir az sonra yenidən yoxla.`;
  }
  const lines = sources.map((s, i) => `${i + 1}. ${s.title}\n${s.snippet || "Qısa xülasə yoxdur."}`);
  return `Model hazırda yükləndiyi üçün mənbələrdən toplanan nəticələr:\n\n${lines.join("\n\n")}`;
}

async function callInteractionsModel(model, input) {
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": GEMINI_API_KEY
    },
    body: JSON.stringify({ model, input })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Interactions HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const outputs = Array.isArray(data?.outputs) ? data.outputs : [];
  return (
    outputs
      .map((o) => o?.text || "")
      .join("")
      .trim() ||
    data?.output?.text ||
    ""
  );
}

async function askGemini(message, memory, sources, useSearch) {
  if (!GEMINI_API_KEY) {
    return {
      reply: useSearch ? buildSearchFallbackReply(message, sources) : "GEMINI_API_KEY təyin edilməyib.",
      usedModel: "none"
    };
  }

  const factsText = memory.facts.length
    ? "\nYadda saxlanan faktlar:\n" + memory.facts.slice(-15).map((f) => `- ${f}`).join("\n")
    : "";
  const searchText =
    useSearch && sources.length
      ? "\nİnternet axtarışı:\n" + sources.map((s, i) => `[${i + 1}] ${s.title}: ${s.snippet}`).join("\n")
      : "";
  const historyText = memory.messages
    .slice(-10)
    .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`)
    .join("\n");

  const input = [
    "Sən BO Group AI assistentisən. Aydın, strukturlu, praktiki və Azərbaycan dilində cavab ver.",
    historyText ? `Əvvəlki dialoq:\n${historyText}` : "",
    `Yeni mesaj: ${message}${factsText}${searchText}`
  ]
    .filter(Boolean)
    .join("\n\n");

  const modelsToTry = [...new Set([GEMINI_MODEL, ...FALLBACK_MODELS])];
  let lastError = null;

  for (const model of modelsToTry) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const text = await callInteractionsModel(model, input);
        if (text) return { reply: text, usedModel: model };
      } catch (err) {
        lastError = err;
        if (!isTransientDemandError(err?.message || "")) break;
        await sleep(1200 * (attempt + 1));
      }
    }
  }

  if (useSearch && sources.length) {
    return { reply: buildSearchFallbackReply(message, sources), usedModel: "web-fallback" };
  }

  throw lastError || new Error("Bütün modellərdə sorğu uğursuz oldu.");
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (req.method === "OPTIONS") return sendJson(res, 200, { ok: true });

  if (req.method === "GET" && reqUrl.pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      hasGeminiKey: Boolean(GEMINI_API_KEY),
      hasVideoProvider: Boolean(VIDEO_API_URL && VIDEO_API_KEY),
      model: GEMINI_MODEL
    });
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/memory") {
    return sendJson(res, 200, readMemory());
  }

  if (req.method === "DELETE" && reqUrl.pathname === "/api/memory") {
    await writeMemory({ messages: [], facts: [] });
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && reqUrl.pathname === "/api/chat") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const message = String(body.message || "").trim();
      if (!message) return sendJson(res, 400, { error: "Mesaj boşdur." });

      const mem = readMemory();

      const learnMatch = message.match(/^(?:yadda saxla|öyrən)\s*[:\-]\s*(.+)$/i);
      if (learnMatch) {
        const fact = learnMatch[1].trim();
        mem.facts.push(fact);
        mem.messages.push({ role: "user", content: message, ts: Date.now() });
        const reply = `Yaddaşa yazıldı: "${fact}"`;
        mem.messages.push({ role: "assistant", content: reply, ts: Date.now() });
        await writeMemory(mem);
        return sendJson(res, 200, { reply, sources: [], imageUrl: "", model: GEMINI_MODEL });
      }

      if (/^(şəkil yarat|sekil yarat|yarat)\s*[:\-]?\s*/i.test(message)) {
        const prompt = message.replace(/^(şəkil yarat|sekil yarat|yarat)\s*[:\-]?\s*/i, "").trim();
        const imageUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(
          prompt
        )}?width=1024&height=1024&nologo=true`;
        const reply = `"${prompt}" üçün şəkil yaradıldı.`;
        mem.messages.push({ role: "user", content: message, ts: Date.now() });
        mem.messages.push({ role: "assistant", content: reply, imageUrl, ts: Date.now() });
        await writeMemory(mem);
        return sendJson(res, 200, { reply, imageUrl, sources: [], model: GEMINI_MODEL });
      }

      const useSearch = /(araşdır|arasdir|axtar|internetdə tap|internetde tap)/i.test(message);
      const sources = useSearch ? await searchWeb(message) : [];
      const { reply, usedModel } = await askGemini(message, mem, sources, useSearch);

      mem.messages.push({ role: "user", content: message, ts: Date.now() });
      mem.messages.push({ role: "assistant", content: reply, sources, imageUrl: "", model: usedModel, ts: Date.now() });
      await writeMemory(mem);

      return sendJson(res, 200, { reply, sources, imageUrl: "", model: usedModel });
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || "Server xətası." });
    }
  }

  if (req.method === "POST" && reqUrl.pathname === "/api/video") {
    try {
      const body = JSON.parse((await readBody(req)) || "{}");
      const prompt = String(body.prompt || "").trim();
      if (!prompt) return sendJson(res, 400, { error: "Prompt boşdur." });

      if (!VIDEO_API_URL || !VIDEO_API_KEY) {
        return sendJson(res, 200, {
          ok: false,
          storyboard: `Ssenari (${prompt}):\n1. Giriş planı\n2. Əsas hərəkət\n3. Final kadr`
        });
      }

      const r = await fetch(VIDEO_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${VIDEO_API_KEY}` },
        body: JSON.stringify({ prompt })
      });
      const data = await r.json().catch(() => ({}));
      return sendJson(res, r.ok ? 200 : 400, { ok: r.ok, data });
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || "Video xətası." });
    }
  }

  if (req.method === "GET") {
    const filePath = reqUrl.pathname === "/" ? path.join(PUBLIC_DIR, "index.html") : path.join(PUBLIC_DIR, reqUrl.pathname);
    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath)) {
      const ext = path.extname(filePath);
      const mime = ext === ".html" ? "text/html; charset=utf-8" : "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime });
      return fs.createReadStream(filePath).pipe(res);
    }
  }

  return sendJson(res, 404, { error: "Tapılmadı." });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Render AI Studio running on :${PORT}`);
});
