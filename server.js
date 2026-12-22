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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isTransientDemandError(msg = "") {
  return /high demand|overloaded|unavailable|resource_exhausted|quota|429|503|504/i.test(msg);
}

function buildSearchFallbackReply(query, sources) {
  if (!sources.length) {
    return `"${query}" üzrə hazırda həm model yüklənib, həm də açıq mənbə xülasəsi qayıtmadı. Bir neçə saniyə sonra yenidən yoxla.`;
  }
  const lines = sources.map((s, i) => `${i + 1}. **${s.title}**\n${s.snippet || "Qısa xülasə yoxdur."}`);
  return `Model hazırda yükləndiyi üçün birbaşa mənbələrdən toplanan nəticələr:\n\n${lines.join("\n\n")}`;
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
    return useSearch
      ? buildSearchFallbackReply(message, sources)
      : "GEMINI_API_KEY təyin edilməyib.";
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
    "Sən BO Group AI assistentisən. Aydın, strukturlu, praktiki və Azərbaycan dilində cavab ver. Mənbələr varsa [1], [2] ilə istinad et.",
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
