import http from "http";
import net from "net";

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-2.5-flash")
  .replace(/^models\//i, "")
  .trim();

// İcazə verilən IP-lər və ya CIDR blokları (vergüllə ayrılmış):
// Məsələn: ALLOWED_IPS="85.132.x.x,185.44.0.0/16"
// Boş qalsa: yalnız localhost (127.0.0.1, ::1) buraxılır (təhlükəsizlik üçün)
const RAW_ALLOWED_IPS = (process.env.ALLOWED_IPS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// İsteğe bağlı əlavə daxili giriş açarı (boşdursa yalnız IP yoxlanır)
const CLIENT_ACCESS_KEY = (process.env.CLIENT_ACCESS_KEY || "").trim();

const SYSTEM_PROMPT =
  "Sən BO Group üçün işləyən, dəqiq, qısa və yalnız Azərbaycan dilində cavab verən süni intellekt assistentisən.";

function normalizeIp(raw) {
  if (!raw) return "";
  let ip = String(raw).split(",")[0].trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") return "127.0.0.1";
  return ip;
}

function getClientIp(req) {
  // Render / reverse proxy arxasında real IP
  const forwarded = req.headers["x-forwarded-for"] || req.headers["cf-connecting-ip"] || req.headers["x-real-ip"];
  if (forwarded) return normalizeIp(forwarded);
  return normalizeIp(req.socket?.remoteAddress || "");
}

function ipv4ToInt(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function matchCidr(ip, cidr) {
  const [range, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  if (!bitsStr || Number.isNaN(bits) || bits < 0 || bits > 32) return false;
  const ipInt = ipv4ToInt(ip);
  const rangeInt = ipv4ToInt(range);
  if (ipInt === null || rangeInt === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (rangeInt & mask);
}

function isIpAllowed(ip) {
  if (!ip) return false;
  if (RAW_ALLOWED_IPS.length === 0) {
    return ip === "127.0.0.1";
  }
  for (const entry of RAW_ALLOWED_IPS) {
    const clean = normalizeIp(entry);
    if (clean.includes("/")) {
      if (matchCidr(ip, clean)) return true;
    } else if (net.isIP(clean) && ip === clean) {
      return true;
    }
  }
  return false;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, x-access-key"
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error("Sorğu həcmi böyükdür"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function callGemini(message, history = []) {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY təyin edilməyib");
  }

  const contents = [
    ...history
      .filter((m) => m && typeof m.content === "string" && m.content.trim())
      .slice(-10)
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }]
      })),
    { role: "user", parts: [{ text: message }] }
  ];

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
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

  const reply = json?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || "")
    .join("")
    .trim();

  if (!reply) throw new Error("Gemini boş cavab qaytardı");
  return reply;
}

const server = http.createServer(async (req, res) => {
  const clientIp = getClientIp(req);

  if (req.method === "OPTIONS") {
    return sendJson(res, 200, { ok: true });
  }

  // IP yoxlaması (bütün sorğulara tətbiq olunur)
  if (!isIpAllowed(clientIp)) {
    return sendJson(res, 403, {
      error: "IP ünvanınıza icazə verilməyib.",
      clientIp
    });
  }

  // İsteğe bağlı əlavə açar yoxlaması
  if (CLIENT_ACCESS_KEY) {
    const providedKey = String(req.headers["x-access-key"] || "").trim();
    if (providedKey !== CLIENT_ACCESS_KEY) {
      return sendJson(res, 401, { error: "Access key yanlışdır." });
    }
  }

  if (req.method === "GET" && req.url === "/health") {
    return sendJson(res, 200, {
      ok: true,
      ipAllowed: true,
      clientIp,
      hasGeminiKey: Boolean(GEMINI_API_KEY),
      model: GEMINI_MODEL
    });
  }

  if (req.method === "POST" && req.url === "/api/chat") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || "{}");
      const message = String(body.message || "").trim();
      const history = Array.isArray(body.history) ? body.history : [];

      if (!message) {
        return sendJson(res, 400, { error: "Mesaj boşdur." });
      }

      const reply = await callGemini(message, history);
      return sendJson(res, 200, { reply, model: GEMINI_MODEL, clientIp });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  return sendJson(res, 404, { error: "Endpoint tapılmadı." });
});

server.listen(PORT, () => {
  console.log(`Server listening on :${PORT} | Allowed IPs: ${RAW_ALLOWED_IPS.join(", ") || "localhost-only"}`);
});
