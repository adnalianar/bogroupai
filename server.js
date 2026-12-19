import http from "http";

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS, GET"
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    return sendJson(res, 200, { ok: true });
  }

  if (req.url === "/health" && req.method === "GET") {
    return sendJson(res, 200, { status: "ok", model: MODEL });
  }

  if (req.url === "/api/chat" && req.method === "POST") {
    let body = "";
    req.on("data", chunk => (body += chunk));
    req.on("end", async () => {
      try {
        const { message, history = [] } = JSON.parse(body || "{}");
        if (!GEMINI_API_KEY) {
          return sendJson(res, 500, { error: "Render-də GEMINI_API_KEY təyin edilməyib." });
        }

        const contents = [
          ...history.map(m => ({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }]
          })),
          { role: "user", parts: [{ text: message }] }
        ];

        const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
        const apiRes = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents })
        });

        const data = await apiRes.json();
        if (!apiRes.ok) {
          return sendJson(res, apiRes.status, {
            error: data?.error?.message || `Gemini xətası: HTTP ${apiRes.status}`
          });
        }

        const reply = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "Boş cavab qayıtdı.";
        return sendJson(res, 200, { reply });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    });
    return;
  }

  sendJson(res, 404, { error: "Endpoint tapılmadı" });
});

server.listen(PORT, () => {
  console.log(`BO AI Backend işləyir: http://localhost:${PORT} (Model: ${MODEL})`);
});
