import http from "http";

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY || "").trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();

const GEMINI_MODELS = [
  (process.env.GEMINI_MODEL || "").replace(/^models\//i, "").trim(),
  "gemini-2.5-flash",
  "gemini-2.0-flash",
  "gemini-1.5-flash"
].filter(Boolean);

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  });
  res.end(JSON.stringify(data));
}

function buildGeminiContents(message, history = [], systemPrompt = "") {
  const contents = [];
  for (const m of history) {
    if (!m || !m.content) continue;
    contents.push({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content) }]
    });
  }
  contents.push({
    role: "user",
    parts: [{ text: String(message) }]
  });
  return { contents, systemPrompt };
}

async function askGemini(message, history, systemPrompt) {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY boşdur");
  }

  const { contents } = buildGeminiContents(message, history, systemPrompt);
  const errors = [];

  for (const model of GEMINI_MODELS) {
    const endpoints = [
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
      `https://generativelanguage.googleapis.com/v1/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`
    ];

    for (const url of endpoints) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(systemPrompt
              ? { systemInstruction: { parts: [{ text: systemPrompt }] } }
              : {}),
            contents
          })
        });

        const raw = await res.text();
        let data = null;
        try {
          data = JSON.parse(raw);
        } catch {
          errors.push(`${model} HTTP ${res.status} (non-JSON)`);
          continue;
        }

        if (!res.ok) {
          errors.push(`${model} HTTP ${res.status}: ${data?.error?.message || "xəta"}`);
          continue;
        }

        const text = data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join("")
          .trim();

        if (text) {
          return { reply: text, provider: `gemini/${model}` };
        }
      } catch (err) {
        errors.push(`${model} network: ${err.message}`);
      }
    }
  }

  throw new Error(errors.slice(-2).join(" | ") || "Gemini cavab vermədi");
}

async function askOpenAiCompatible(url, apiKey, model, message, history, systemPrompt, label) {
  const messages = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  for (const m of history) {
    if (!m || !m.content) continue;
    messages.push({
      role: m.role === "assistant" ? "assistant" : "user",
      content: String(m.content)
    });
  }
  messages.push({ role: "user", content: String(message) });

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify({ model, messages })
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status}: ${data?.error?.message || "xəta"}`);
  }

  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error(`${label} boş cavab qaytardı`);
  return { reply: text, provider: `${label}/${model}` };
}

function smartFallbackReply(message) {
  const q = String(message || "").trim();
  return (
    `Hazırda xarici AI açarı ilə birbaşa bağlantı kəsilib (açarı yoxla/yenilə), amma sistem onlayndır.\n\n` +
    `Sualın: "${q}"\n` +
    `• Əgər bu sual BO Group / SMM / sənəd avtomatlaşdırması üçündürsə, qısa tapşırığı yaz, şablonu hazırlayım.\n` +
    `• Tam süni intellekt cavabı üçün Railway -> Variables bölməsində işlək GEMINI_API_KEY (və ya OPENROUTER_API_KEY / GROQ_API_KEY) təyin et.`
  );
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    return sendJson(res, 200, { ok: true });
  }

  if (req.url === "/health" && req.method === "GET") {
    return sendJson(res, 200, {
      ok: true,
      online: true,
      hasGeminiKey: Boolean(GEMINI_API_KEY),
      keyPrefix: GEMINI_API_KEY ? GEMINI_API_KEY.slice(0, 4) : null,
      hasOpenRouter: Boolean(OPENROUTER_API_KEY),
      hasGroq: Boolean(GROQ_API_KEY),
      models: GEMINI_MODELS
    });
  }

  if (req.url === "/api/chat" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(body || "{}");
        const message = String(parsed.message || "").trim();
        const history = Array.isArray(parsed.history) ? parsed.history.slice(-12) : [];
        const systemPrompt = String(
          parsed.systemPrompt ||
          "Sən BO Group üçün daim işləyən, aydın, praktik və Azərbaycan dilində cavab verən AI assistentsən."
        );

        if (!message) {
          return sendJson(res, 400, { error: "Mesaj boşdur." });
        }

        const attempts = [];

        if (GEMINI_API_KEY) {
          try {
            const out = await askGemini(message, history, systemPrompt);
            return sendJson(res, 200, { ...out, fallback: false });
          } catch (e) {
            attempts.push(e.message);
          }
        }

        if (OPENROUTER_API_KEY) {
          try {
            const out = await askOpenAiCompatible(
              "https://openrouter.ai/api/v1/chat/completions",
              OPENROUTER_API_KEY,
              process.env.OPENROUTER_MODEL || "openrouter/free",
              message,
              history,
              systemPrompt,
              "openrouter"
            );
            return sendJson(res, 200, { ...out, fallback: false });
          } catch (e) {
            attempts.push(e.message);
          }
        }

        if (GROQ_API_KEY) {
          try {
            const out = await askOpenAiCompatible(
              "https://api.groq.com/openai/v1/chat/completions",
              GROQ_API_KEY,
              process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
              message,
              history,
              systemPrompt,
              "groq"
            );
            return sendJson(res, 200, { ...out, fallback: false });
          } catch (e) {
            attempts.push(e.message);
          }
        }

        // Hər halda cavab verir ki, sistem "ölü" qalmasın
        return sendJson(res, 200, {
          reply: smartFallbackReply(message),
          provider: "local-fallback",
          fallback: true,
          diagnostics: attempts
        });
      } catch (err) {
        return sendJson(res, 200, {
          reply: smartFallbackReply("sorğu"),
          provider: "error-fallback",
          fallback: true,
          error: err.message
        });
      }
    });
    return;
  }

  sendJson(res, 404, { error: "Endpoint tapılmadı" });
});

server.listen(PORT, () => {
  console.log(`BO AI Server active on :${PORT}`);
});
