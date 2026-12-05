// Reads a GitHub repo or a website the CEO points us at, and turns it into short plain text
// that the Chief Architect can use as extra context. Runs on Netlify Edge (Deno) and Node 20+.
//
// Safety: only http(s) on normal ports, no private or local hosts, every redirect re-checked,
// a short timeout and a size cap. Nothing here ever sends the Gemini key anywhere.

const MAX_BYTES = 600_000;
const MAX_CONTEXT = 9000;
const TIMEOUT_MS = 8000;

export class ContextError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Rejects anything that is not a public http(s) URL. Exported for tests. */
export function checkUrl(raw) {
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new ContextError(400, "That doesn't look like a web address.");
  }
  if (!["http:", "https:"].includes(u.protocol)) throw new ContextError(400, "Only http and https links work.");
  if (u.username || u.password) throw new ContextError(400, "Links with a username or password aren't allowed.");
  if (u.port && !["80", "443"].includes(u.port)) throw new ContextError(400, "Only standard web ports work.");
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const privateHost =
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    !h.includes(".") && !h.includes(":") ||
    /^(0|10|127)\./.test(h) ||
    /^169\.254\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) ||
    /^\d+$/.test(h) || // decimal-encoded IPs
    /^0x/i.test(h) ||
    h.includes(":"); // IPv6 literals: refuse them all, public sites use names
  if (privateHost) throw new ContextError(400, "That address isn't a public website.");
  return u;
}

async function safeFetch(url, { accept, headers = {} } = {}) {
  let current = checkUrl(url);
  for (let hop = 0; hop < 4; hop++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(current, {
        redirect: "manual",
        signal: ctrl.signal,
        headers: { "user-agent": "BlueprintBot/1.0 (+context reader)", accept: accept || "*/*", ...headers },
      });
    } catch (err) {
      clearTimeout(timer);
      throw new ContextError(502, err?.name === "AbortError" ? "The site took too long to answer." : "Couldn't reach that address.");
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      clearTimeout(timer);
      current = checkUrl(new URL(res.headers.get("location"), current).href);
      continue;
    }
    try {
      return { res, text: res.ok ? await readCapped(res) : "" };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new ContextError(502, "Too many redirects.");
}

async function readCapped(res) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let out = "", size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    out += dec.decode(value, { stream: true });
    if (size > MAX_BYTES) {
      reader.cancel().catch(() => {});
      break;
    }
  }
  return out;
}

const clip = (s, n) => (s.length > n ? s.slice(0, n) + "\n…(cut for length)" : s);

/** Turns HTML into readable text: title, description, headings and body text. Exported for tests. */
export function htmlToText(html) {
  const pick = (re) => (html.match(re)?.[1] || "").trim();
  const decode = (s) =>
    s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const title = decode(pick(/<title[^>]*>([\s\S]*?)<\/title>/i));
  const desc = decode(
    pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) ||
      pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i)
  );
  const text = decode(
    html
      .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(h[1-6])[^>]*>/gi, "\n## ")
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/section|\/tr)[^>]*>/gi, "\n")
      .replace(/<li[^>]*>/gi, "\n- ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  return { title, desc, text };
}

function githubRepoOf(u) {
  if (!/^(www\.)?github\.com$/.test(u.hostname)) return null;
  const [owner, repo] = u.pathname.split("/").filter(Boolean);
  if (!owner || !repo) return null;
  return { owner, repo: repo.replace(/\.git$/, "") };
}

async function readGitHub({ owner, repo }, token) {
  const api = `https://api.github.com/repos/${owner}/${repo}`;
  const headers = { "x-github-api-version": "2022-11-28" };
  if (token) headers.authorization = `Bearer ${token}`;
  const meta = await safeFetch(api, { accept: "application/vnd.github+json", headers });
  if (meta.res.status === 404) throw new ContextError(404, "I couldn't find that GitHub repo. If it's private, I can't read it.");
  if (!meta.res.ok) throw new ContextError(502, "GitHub didn't answer just now (it may be rate limiting). Try again in a minute.");
  const info = JSON.parse(meta.text);
  const branch = info.default_branch || "HEAD";

  const [readme, tree] = await Promise.all([
    safeFetch(`${api}/readme`, { accept: "application/vnd.github.raw", headers }).catch(() => null),
    safeFetch(`${api}/git/trees/${encodeURIComponent(branch)}?recursive=1`, { accept: "application/vnd.github+json", headers }).catch(() => null),
  ]);
  let files = [];
  if (tree?.res.ok) {
    try {
      files = (JSON.parse(tree.text).tree || [])
        .filter((t) => t.type === "blob" && !/(^|\/)(node_modules|\.git|dist|build|vendor)\//.test(t.path))
        .map((t) => t.path);
    } catch {}
  }
  const lines = [
    `GitHub repo: ${info.full_name}`,
    info.description && `Description: ${info.description}`,
    info.language && `Main language: ${info.language}`,
    info.topics?.length && `Topics: ${info.topics.join(", ")}`,
    `Stars: ${info.stargazers_count ?? 0} · Last push: ${info.pushed_at || "unknown"}`,
    info.homepage && `Website: ${info.homepage}`,
    files.length && `\nFiles (${files.length}${files.length > 150 ? ", first 150 shown" : ""}):\n${files.slice(0, 150).join("\n")}`,
    readme?.res.ok && readme.text.trim() && `\nREADME:\n${readme.text.trim()}`,
  ].filter(Boolean);
  return {
    kind: "github",
    title: info.full_name,
    url: info.html_url || `https://github.com/${owner}/${repo}`,
    text: clip(lines.join("\n"), MAX_CONTEXT),
  };
}

async function readWebsite(u) {
  const { res, text } = await safeFetch(u.href, { accept: "text/html,text/plain;q=0.9,*/*;q=0.5" });
  if (!res.ok) throw new ContextError(502, `The site answered with an error (${res.status}).`);
  const type = res.headers.get("content-type") || "";
  if (!/text\/|html|json|xml/.test(type)) throw new ContextError(415, "That link isn't a web page I can read.");
  const { title, desc, text: body } = /html/.test(type) ? htmlToText(text) : { title: "", desc: "", text };
  if (!body && !title) throw new ContextError(422, "The page had no readable text. It may need JavaScript to load.");
  const lines = [`Website: ${u.href}`, title && `Title: ${title}`, desc && `Description: ${desc}`, `\nPage text:\n${body}`].filter(Boolean);
  return { kind: "website", title: title || u.hostname, url: u.href, text: clip(lines.join("\n"), MAX_CONTEXT) };
}

/** Reads a GitHub repo or website. Returns {kind, title, url, text}. */
export async function readLink(raw, { githubToken } = {}) {
  const u = checkUrl(String(raw || "").trim());
  const gh = githubRepoOf(u);
  return gh ? readGitHub(gh, githubToken) : readWebsite(u);
}
