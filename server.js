import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();

const server = http.createServer(async (req, res) => {
  // Əsas səhifə (index.html)
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    const htmlPath = path.join(__dirname, "public", "index.html");
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return fs.createReadStream(htmlPath).pipe(res);
    }
    res.writeHead(404);
    return res.end("public/index.html tapilmadi");
  }

  // Söhbət API
  if (req.method === "POST" && req.url === "/api/chat") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { message } = JSON.parse(body || "{}");
        if (!API_KEY) {
          res.writeHead(500, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ reply: "Xəta: Render-də GEMINI_API_KEY əlavə edilməyib." }));
        }

        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: message || "Salam" }] }]
            })
          }
        );
const payload = {
  systemInstruction: {
    parts: [{ text: "Həmişə aydın, qısa və təbii Azərbaycan dilində cavab ver." }]
  },
  contents: [{ parts: [{ text: message || "Salam" }] }]
};
        const data = await r.json();
        const reply =
          data?.candidates?.[0]?.content?.parts?.[0]?.text ||
          data?.error?.message ||
          "Cavab alınmadı.";

        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ reply }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ reply: "Server xətası: " + err.message }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end("Tapilmadi");
});

server.listen(PORT, "0.0.0.0", () => console.log("Server isleyir: " + PORT));
