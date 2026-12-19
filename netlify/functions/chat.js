export async function handler(event) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Yalnız POST dəstəklənir." }) };
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const message = String(body.message || "").trim();
    const history = Array.isArray(body.history) ? body.history.slice(-8) : [];

    if (!message) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: "Sorğu boşdur." }) };
    }

    const sources = await searchWeb(message);
    const context = sources
      .map((s, i) => `[${i + 1}] ${s.title} (${s.url}): ${s.snippet}`)
      .join("\n");

    const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
    const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash")
      .replace(/^models\//i, "")
      .trim();

    if (apiKey) {
      const reply = await askGemini(apiKey, model, message, history, context);
      if (reply) {
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ reply, sources, mode: "gemini+web" })
        };
      }
    }

    const fallback = sources.length
      ? `İnternet axtarışı əsasında "${message}":\n\n` +
        sources.map((s, i) => `${i + 1}. ${s.title} — ${s.snippet}`).join("\n\n")
      : `"${message}" üzrə açıq axtarışda nəticə tapılmadı. GEMINI_API_KEY əlavə etsən, tam AI cavabı verəcək.`;

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ reply: fallback, sources, mode: "web-only" })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message || "Server xətası." })
    };
  }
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

async function askGemini(apiKey, model, message, history, context) {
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
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents
    })
  });

  if (!res.ok) return null;
  const data = await res.json();
  return (
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim() || null
  );
}
