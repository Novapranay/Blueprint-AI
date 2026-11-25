// Offline tests: Gemini is mocked, so these run without an API key or network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { handle } from "../netlify/edge-functions/lib/pipeline.js";

const env = (extra = {}) => (n) => ({ GEMINI_API_KEY: "test-key", ...extra })[n];
const req = (body, headers = {}) =>
  new Request("http://x/api/s", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    return handler(String(url), calls.length);
  };
  return calls;
}
const sseResponse = (texts) =>
  new Response(texts.map((t) => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\n\n`).join(""), { status: 200 });

async function readSSE(res) {
  const events = [];
  for (const chunk of (await res.text()).split("\n\n")) if (chunk.startsWith("data:")) events.push(JSON.parse(chunk.slice(5)));
  return events;
}

test("rejects missing key, missing idea, wrong passcode", async () => {
  assert.equal((await handle("intake", req({ idea: "x" }), () => undefined)).status, 500);
  assert.equal((await handle("intake", req({ idea: " " }), env())).status, 400);
  assert.equal((await handle("intake", req({ idea: "x" }), env({ APP_PASSCODE: "p" }))).status, 401);
  assert.equal((await handle("nope", req({ idea: "x" }), env())).status, 404);
});

test("API key goes in a header, never in the URL or the response", async () => {
  const calls = mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"reply":"hi","questions":["a","b","c","d"]}' }] } }] }), { status: 200 }));
  const res = await handle("intake", req({ idea: "an app" }), env());
  const out = await res.json();
  assert.equal(out.questions.length, 3);
  assert.ok(!calls[0].url.includes("test-key"));
  assert.equal(calls[0].headers["x-goog-api-key"], "test-key");
  assert.ok(!JSON.stringify(out).includes("test-key"));
});

test("falls back to the next model when one is overloaded", async () => {
  const calls = mockFetch((url) =>
    url.includes("/primary:") ? new Response(JSON.stringify({ error: { message: "busy" } }), { status: 503 }) : sseResponse(["Hello ", "world"])
  );
  const events = await readSSE(await handle("brief", req({ idea: "an app", intake: {} }), env({ GEMINI_MODEL: "primary" })));
  const text = events.filter((e) => e.type === "text").map((e) => e.text).join("");
  assert.equal(text, "Hello world");
  assert.equal(events.at(-1).type, "done");
  assert.ok(calls[0].url.includes("/primary:"));
  assert.ok(!calls.at(-1).url.includes("/primary:"));
});

test("reality check falls back to no-search when search is refused", async () => {
  const calls = mockFetch((url, n) =>
    n === 1 ? new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 }) : sseResponse(["ok"])
  );
  const events = await readSSE(await handle("reality", req({ idea: "an app", intake: {} }), env()));
  assert.ok(calls[0].body.tools, "first call uses search");
  assert.ok(events.some((e) => e.type === "meta" && e.search === false));
  assert.ok(events.some((e) => e.type === "text" && e.text === "ok"));
});
