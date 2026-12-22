import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const MODEL = (process.env.GEMINI_MODEL || "gemini-2.5-flash")
  .replace(/^models\//i, "")
  .trim();

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8"
  });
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      hasApiKey: Boolean(API_KEY),
      model: MODEL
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
      return sendJson(res, 500, {
        error: "GEMINI_API_KEY tanımlı değil."
      });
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

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent?key=${encodeURIComponent(API_KEY)}`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: "Kısa, net ve anlaşılır yanıt ver." }]
          },
          contents: [{ parts: [{ text: message }] }]
        })
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        return sendJson(res, response.status, {
          error: data?.error?.message || `API hatası (${response.status})`
        });
      }

      const reply =
        data?.candidates?.[0]?.content?.parts
          ?.map((part) => part.text || "")
          .join("")
          .trim() || "Boş yanıt döndü.";

      return sendJson(res, 200, { reply, model: MODEL });
    } catch (err) {
      if (err.name === "AbortError") {
        return sendJson(res, 504, {
          error: "API yanıtı 15 saniyede gelmedi (zaman aşımı)."
        });
      }
      return sendJson(res, 500, {
        error: err.message || "Sunucu hatası."
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return sendJson(res, 404, { error: "Bulunamadı." });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Sunucu çalışıyor: ${PORT} (model: ${MODEL})`);
});
