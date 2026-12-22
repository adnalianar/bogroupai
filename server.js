import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = (process.env.GEMINI_API_KEY || "").trim();

const PRIMARY_MODEL = (process.env.GEMINI_MODEL || "gemini-4-hydrogen")
  .replace(/^models\//i, "")
  .trim();

const FALLBACK_MODELS = [
  PRIMARY_MODEL,
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash"
].filter((m, i, arr) => m && arr.indexOf(m) === i);

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (Buffer.byteLength(raw, "utf8") > 1_000_000) {
        reject(new Error("İstek boyutu çok büyük."));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Geçersiz JSON."));
      }
    });
    req.on("error", reject);
  });
}

function extractReply(data) {
  if (Array.isArray(data?.steps)) {
    const texts = [];
    for (const step of data.steps) {
      if (step?.type === "model_output" && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item?.type === "text" && typeof item.text === "string") {
            texts.push(item.text);
          }
        }
      }
    }
    if (texts.length) return texts.join("\n").trim();
  }

  if (typeof data?.output === "string") return data.output.trim();
  if (Array.isArray(data?.outputs)) {
    const texts = data.outputs
      .map((item) => item?.text || item?.content || "")
      .flat()
      .map((x) => (typeof x === "string" ? x : x?.text || ""))
      .filter(Boolean);
    if (texts.length) return texts.join("\n").trim();
  }

  return data?.response?.text || data?.message || data?.error?.message || "";
}

async function callModel(model, promptText) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);

  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": API_KEY
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        input: promptText
      })
    });

    const data = await response.json().catch(() => ({}));
    const msg = data?.error?.message || "";
    const overloaded =
      response.status === 429 ||
      response.status === 503 ||
      /high demand|overloaded|try again/i.test(msg);

    return { ok: response.ok, status: response.status, data, msg, overloaded };
  } finally {
    clearTimeout(timer);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      hasApiKey: Boolean(API_KEY),
      models: FALLBACK_MODELS
    });
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const htmlPath = path.join(PUBLIC_DIR, "index.html");
    if (!fs.existsSync(htmlPath)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("public/index.html bulunamadı.");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(htmlPath).pipe(res);
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    if (!API_KEY) {
      return sendJson(res, 500, { error: "GEMINI_API_KEY tanımlı değil." });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    const message = String(body.message || "").trim();
    if (!message) {
      return sendJson(res, 400, { error: "Mesaj boş olamaz." });
    }

    const history = Array.isArray(body.history) ? body.history.slice(-8) : [];
    const formattedHistory = history
      .map((m) => `${m.role === "assistant" ? "Asistan" : "Kullanıcı"}: ${m.text}`)
      .join("\n");

    const promptText = [
      "Her zaman açık, net ve doğal yanıt ver.",
      formattedHistory ? `Önceki konuşma:\n${formattedHistory}` : "",
      `Kullanıcı: ${message}`
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      let lastResult = null;

      for (const model of FALLBACK_MODELS) {
        const result = await callModel(model, promptText);
        lastResult = result;

        if (result.ok) {
          const reply = extractReply(result.data) || "Boş yanıt döndü.";
          return sendJson(res, 200, { reply, model });
        }

        if (!result.overloaded && result.status !== 404) {
          break;
        }
      }

      return sendJson(res, lastResult?.status || 503, {
        error: lastResult?.msg || "Modeller şu an yoğun, biraz sonra tekrar dene."
      });
    } catch (err) {
      if (err.name === "AbortError") {
        return sendJson(res, 504, { error: "API 20 saniyede yanıt vermedi." });
      }
      return sendJson(res, 500, { error: err.message || "Sunucu hatası." });
    }
  }

  return sendJson(res, 404, { error: "Bulunamadı." });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Sunucu çalışıyor: ${PORT} | modeller: ${FALLBACK_MODELS.join(", ")}`);
});
