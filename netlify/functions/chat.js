export async function handler(event) {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method Not Allowed" }) };
  }
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const model = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
  if (!apiKey) {
    return { statusCode: 500, body: JSON.stringify({ error: "GEMINI_API_KEY təyin edilməyib." }) };
  }

  const { message = "" } = JSON.parse(event.body || "{}");
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: message }] }] })
    }
  );
  const data = await r.json().catch(() => ({}));
  const reply = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
  return {
    statusCode: r.ok ? 200 : 400,
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ reply: reply || data?.error?.message || "Cavab gəlmədi." })
  };
}
