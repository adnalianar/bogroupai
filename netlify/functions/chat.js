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
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Yalnız POST dəstəklənir" }) };
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const query = String(body.message || "").trim();
    const history = Array.isArray(body.history) ? body.history.slice(-8) : [];

    if (!query) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: "Sual boşdur." }) };
    }

    // 1) İnternetdə axtarış (Wikipedia AZ/EN + DuckDuckGo)
    const sources = await searchWeb(query);
    const contextText = sources
      .map((s, i) => `[${i + 1}] ${s.title} (${s.url}): ${s.snippet}`)
      .join("\n");

    // 2) Əgər GEMINI_API_KEY varsa, axtarış nəticələri ilə real AI cavabı qur
    const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
    const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").replace(/^models\//i, "").trim();

    if (apiKey) {
      const aiReply = await askGeminiWithSearch(apiKey, model, query, history, contextText);
      if (aiReply) {
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ reply: aiReply, sources, mode: "gemini+web" })
        };
      }
    }

    // 3) Açar yoxdursa və ya xəta versə, tapılan mənbələrdən birbaşa cavab ver
    const fallbackReply = sources.length
      ? `İnternetdə tapılan nəticələr əsasında "${query}":\n\n` +
        sources.map((s, i) => `${i + 1}. **${s.title}** — ${s.snippet}`).join("\n\n")
      : `"${query}" üzrə açıq mənbələrdə nəticə tapılmadı. Netlify-də GEMINI_API_KEY təyin etsən, tam AI cavabı verəcək.`;

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ reply: fallbackReply, sources, mode: "web-only" })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message || "Server xətası" })
    };
  }
}

async function searchWeb(query) {
  const results = [];
  const q = encodeURIComponent(query);

  // Azərbaycan Wikipedia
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

  // İngilis Wikipedia (əlavə dərinlik üçün)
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

  // DuckDuckGo Instant Answer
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

async function askGeminiWithSearch(apiKey, model, query, history, contextText) {
  const systemPrompt =
    "Sən hər şeyi araşdıran, dəqiq və YALNIZ Azərbaycan dilində cavab verən süni intellekt assistentsən. " +
    "Aşağıdakı internet axtarış nəticələrindən istifadə et, ziddiyyət varsa qeyd et və mənbə nömrələrini [1], [2] kimi göstər.";

  const contents = [
    ...history
      .filter((m) => m && typeof m.content === "string" && m.content.trim())
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }]
      })),
    {
      role: "user",
      parts: [
        {
          text: `Sual: ${query}\n\nİnternet axtarış nəticələri:\n${contextText || "Nəticə tapılmadı."}`
        }
      ]
    }
  ];

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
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
