// Minimal Gemini REST client. Runs on Netlify Edge (Deno) and on Node 20+.
// The API key is passed in by the server; it never reaches the browser.

const BASE = "https://generativelanguage.googleapis.com/v1beta/models/";

export class GeminiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// `messages` (a list of {role: "user"|"model", text}) is used for multi-turn chat; otherwise `user` is one turn.
function body({ system, user, messages, search, thinking, json, maxTokens, temperature }) {
  const generationConfig = { maxOutputTokens: maxTokens ?? 8192 };
  if (temperature !== undefined) generationConfig.temperature = temperature;
  if (thinking) generationConfig.thinkingConfig = { thinkingLevel: thinking };
  if (json) generationConfig.responseMimeType = "application/json";
  const b = {
    contents: messages?.length
      ? messages.map((m) => ({ role: m.role === "model" ? "model" : "user", parts: [{ text: m.text }] }))
      : [{ role: "user", parts: [{ text: user }] }],
    generationConfig,
  };
  if (system) b.systemInstruction = { parts: [{ text: system }] };
  if (search) b.tools = [{ google_search: {} }];
  return JSON.stringify(b);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// POST with a short retry on 429/5xx. Only retries before any output is read.
async function post(url, apiKey, payload, retries) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: payload,
    });
    if (res.ok) return res;
    const text = await res.text();
    let message = text;
    try {
      message = JSON.parse(text).error?.message ?? text;
    } catch {}
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= retries) throw new GeminiError(res.status, message.slice(0, 400));
    await sleep(800 * 2 ** attempt);
  }
}

function partsText(candidate) {
  return (candidate?.content?.parts ?? [])
    .filter((p) => !p.thought)
    .map((p) => p.text ?? "")
    .join("");
}

function sourcesOf(candidate) {
  const chunks = candidate?.groundingMetadata?.groundingChunks ?? [];
  return chunks
    .map((c) => c.web)
    .filter(Boolean)
    .map((w) => ({ title: w.title ?? w.uri, uri: w.uri }));
}

// When a model is overloaded (503) or out of free quota (429), try the next one in the list.
async function postWithFallback(models, method, apiKey, payload, retries) {
  const list = (Array.isArray(models) ? models : [models]).filter(Boolean);
  let lastErr;
  for (const m of [...new Set(list)]) {
    try {
      return await post(`${BASE}${m}:${method}`, apiKey, payload, retries);
    } catch (err) {
      lastErr = err;
      if (!(err instanceof GeminiError) || ![429, 500, 503].includes(err.status)) throw err;
    }
  }
  throw lastErr;
}

/** One-shot call returning parsed JSON. `model` may be a list of fallbacks. */
export async function generateJSON({ apiKey, model, retries = 1, ...opts }) {
  const res = await postWithFallback(model, "generateContent", apiKey, body({ ...opts, json: true }), retries);
  const data = await res.json();
  const text = partsText(data.candidates?.[0]);
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new GeminiError(502, "Model did not return valid JSON");
  }
}

/** Streams text (`model` may be a list of fallbacks). Yields {type:"text", text} chunks and finally {type:"sources", sources}. */
export async function* streamText({ apiKey, model, retries = 1, ...opts }) {
  const res = await postWithFallback(model, "streamGenerateContent?alt=sse", apiKey, body(opts), retries);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const seen = new Map();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      let evt;
      try {
        evt = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      const cand = evt.candidates?.[0];
      const text = partsText(cand);
      if (text) yield { type: "text", text };
      for (const s of sourcesOf(cand)) seen.set(s.uri, s);
    }
  }
  if (seen.size) yield { type: "sources", sources: [...seen.values()] };
}
