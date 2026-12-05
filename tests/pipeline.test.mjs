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
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null, headers: init?.headers });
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

test("intake returns wants_link, and turns it off in the follow-up round", async () => {
  mockFetch(() => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"reply":"hi","questions":["a"],"wants_link":true}' }] } }] }), { status: 200 }));
  assert.equal((await (await handle("intake", req({ idea: "an app" }), env())).json()).wants_link, true);
  const round2 = await (await handle("intake", req({ idea: "an app", context: "GitHub repo: a/b" }), env())).json();
  assert.equal(round2.wants_link, false);
  assert.deepEqual(round2.questions, []);
});

test("chat sends the conversation as turns, with the project in the system prompt", async () => {
  const calls = mockFetch(() => sseResponse(["Sure."]));
  const events = await readSSE(
    await handle(
      "chat",
      req({
        idea: "an app",
        intake: { domain: { expert_role: "ML lead" } },
        masterPrompt: "# Master Prompt: X",
        report: "the report",
        context: "GitHub repo: me/app",
        history: [{ role: "model", text: "stray" }, { role: "user", text: "q1" }, { role: "model", text: "a1" }],
        message: "make it offline",
      }),
      env()
    )
  );
  assert.ok(events.some((e) => e.type === "text" && e.text === "Sure."));
  const b = calls[0].body;
  assert.deepEqual(b.contents.map((c) => c.role), ["user", "model", "user"]);
  assert.equal(b.contents.at(-1).parts[0].text, "make it offline");
  const sys = b.systemInstruction.parts[0].text;
  assert.ok(sys.includes("# Master Prompt: X") && sys.includes("me/app") && sys.includes("ML lead"));
  assert.equal((await handle("chat", req({ idea: "x", message: " " }), env())).status, 400);
});

test("context: blocks private and odd addresses before fetching", async () => {
  const calls = mockFetch(() => new Response("nope"));
  for (const url of ["http://localhost/x", "http://127.0.0.1", "http://10.0.0.5", "http://169.254.169.254/latest", "http://[::1]/", "http://2130706433/", "ftp://example.com", "http://example.com:8080/", "http://intranet/"]) {
    const res = await handle("context", req({ url }), env());
    assert.equal(res.status, 400, url);
  }
  assert.equal(calls.length, 0);
});

test("context: re-checks redirects so a public link can't bounce to a private one", async () => {
  mockFetch(() => new Response("", { status: 302, headers: { location: "http://127.0.0.1/admin" } }));
  assert.equal((await handle("context", req({ url: "https://example.com" }), env())).status, 400);
});

test("context: reads a GitHub repo (metadata, file list, README)", async () => {
  const calls = mockFetch((url) => {
    if (url.endsWith("/repos/me/app")) return new Response(JSON.stringify({ full_name: "me/app", description: "A plant app", language: "Python", default_branch: "main", html_url: "https://github.com/me/app" }), { status: 200 });
    if (url.endsWith("/readme")) return new Response("# Plant app\nDetects leaf disease.", { status: 200 });
    if (url.includes("/git/trees/main")) return new Response(JSON.stringify({ tree: [{ type: "blob", path: "app.py" }, { type: "blob", path: "node_modules/x.js" }] }), { status: 200 });
    return new Response("", { status: 404 });
  });
  const out = await (await handle("context", req({ url: "github.com/me/app" }), env({ GITHUB_TOKEN: "gh" }))).json();
  assert.equal(out.kind, "github");
  assert.ok(out.text.includes("A plant app") && out.text.includes("app.py") && out.text.includes("Detects leaf disease"));
  assert.ok(!out.text.includes("node_modules"));
  assert.ok(calls.every((c) => c.url.startsWith("https://api.github.com/")));
});

test("context: reads a website as plain text", async () => {
  mockFetch(() =>
    new Response('<html><head><title>Leafy</title><meta name="description" content="Plant help"><script>evil()</script></head><body><h1>Welcome</h1><p>We help farmers.</p></body></html>', {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  );
  const out = await (await handle("context", req({ url: "https://leafy.example.com" }), env())).json();
  assert.equal(out.kind, "website");
  assert.equal(out.title, "Leafy");
  assert.ok(out.text.includes("Plant help") && out.text.includes("We help farmers."));
  assert.ok(!out.text.includes("evil"));
});
