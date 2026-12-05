// Blueprint front end: drives the five stages and renders them as they stream in.
const $ = (sel, el = document) => el.querySelector(sel);
const TASKS_MARKER = "===TEAM_TASKS===";

const state = {
  idea: "",
  intake: null,
  reality: "",
  sources: [],
  brief: "",
  tasks: [],
  results: [],
  report: "",
  context: null, // {kind, title, url, text}: the CEO's GitHub repo or website, read for extra context
  chat: [], // follow-up messages after the report: {role: "user" | "model", text}
  chatFiles: [], // files written during the follow-up chat
};
const ctxText = () => state.context?.text || "";
// The first link in the idea, if they pasted one (GitHub repo or website).
const linkIn = (text) => (text.match(/\bhttps?:\/\/[^\s<>"')]+|\bgithub\.com\/[\w.-]+\/[\w.-]+/i) || [""])[0].replace(/[.,;:]+$/, "");

// ---------- helpers ----------
const store = {
  get(k) { try { return localStorage.getItem(k) || ""; } catch { return ""; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

function md(text) {
  const html = window.marked ? marked.parse(text || "") : `<div style="white-space:pre-wrap">${escapeHtml(text || "")}</div>`;
  return window.DOMPurify ? DOMPurify.sanitize(html) : html;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function setStatus(id, cls, text) {
  const s = $(`#${id} .status`);
  s.className = `status ${cls}`;
  s.textContent = text;
  $(`#${id}`).classList.toggle("waiting", cls === "");
}
function renderer(el) {
  // Re-render markdown at most once per frame while streaming.
  let pending = null;
  return (text) => {
    pending = text;
    requestAnimationFrame(() => {
      if (pending !== null) { el.innerHTML = md(pending); pending = null; }
    });
  };
}
function headers() {
  const h = { "content-type": "application/json" };
  const pc = $("#passcode").value || store.get("bp-passcode");
  if (pc) h["x-passcode"] = pc;
  return h;
}

class ApiError extends Error {
  constructor(message, needPasscode) { super(message); this.needPasscode = needPasscode; }
}

async function postJSON(stage, payload) {
  const res = await fetch(`/api/${stage}`, { method: "POST", headers: headers(), body: JSON.stringify(payload) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status})`, data.needPasscode);
  return data;
}

// Streams an SSE stage. onText gets the full text so far.
async function stream(stage, payload, { onText, onEvent } = {}) {
  const res = await fetch(`/api/${stage}`, { method: "POST", headers: headers(), body: JSON.stringify(payload) });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(data.error || `Request failed (${res.status})`, data.needPasscode);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "", text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (!chunk.startsWith("data:")) continue;
      const evt = JSON.parse(chunk.slice(5));
      if (evt.type === "text") { text += evt.text; onText?.(text); }
      else if (evt.type === "error") throw new ApiError(evt.message);
      else onEvent?.(evt);
    }
  }
  return text;
}

function splitBrief(text) {
  const i = text.indexOf(TASKS_MARKER);
  if (i < 0) return { prompt: text, tasks: [] };
  const prompt = text.slice(0, i).trim();
  let tasks = [];
  const raw = text.slice(i + TASKS_MARKER.length);
  const m = raw.match(/\[[\s\S]*\]/);
  if (m) { try { tasks = JSON.parse(m[0]); } catch {} }
  return { prompt, tasks: Array.isArray(tasks) ? tasks.slice(0, 5) : [] };
}

function parseFiles(text) {
  const files = [];
  const re = /###\s*FILE:\s*`?([^\n`]+?)`?\s*\n+```[^\n]*\n([\s\S]*?)\n```/g;
  let m;
  while ((m = re.exec(text))) {
    const path = m[1].trim().replace(/^\/+/, "").replace(/\.\.\//g, "");
    if (path) files.push({ path, content: m[2] });
  }
  return files;
}

const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

// ---------- stages ----------
async function runContext(link) {
  setStatus("s-intake", "running", "Reading your link…");
  try {
    state.context = await postJSON("context", { url: link });
  } catch (err) {
    if (err.needPasscode) throw err;
    state.context = null;
    $("#s-intake .body").insertAdjacentHTML("beforeend", `<p class="warn">I couldn't read ${escapeHtml(link)}: ${escapeHtml(err.message)} I'll carry on without it.</p>`);
  }
}

async function runIntake(answers) {
  setStatus("s-intake", "running", "Thinking…");
  const out = await postJSON("intake", { idea: state.idea, answers, context: ctxText() });
  state.intake = out;
  const body = $("#s-intake .body");
  const d = out.domain || {};
  body.innerHTML = `
    <p>${escapeHtml(out.reply || "")}</p>
    <div class="chips">
      ${d.expert_role ? `<span class="chip">Expert: ${escapeHtml(d.expert_role)}</span>` : ""}
      ${out.ambition ? `<span class="chip">Level: ${escapeHtml(out.ambition)}</span>` : ""}
      ${state.context ? `<a class="chip" href="${escapeHtml(state.context.url)}" target="_blank" rel="noopener noreferrer">Read your ${state.context.kind === "github" ? "repo" : "site"}: ${escapeHtml(state.context.title)}</a>` : ""}
    </div>`;
  return out;
}

// Asks the intake questions, plus (for products and prototypes) whether they have a GitHub repo or website.
// Resolves to {answers, link}.
function askQuestions(questions, askLink, linkGuess) {
  return new Promise((resolve) => {
    setStatus("s-intake", "", questions.length ? "A few quick questions" : "One quick question");
    $("#s-intake").classList.remove("waiting");
    const form = document.createElement("form");
    const linkField = askLink
      ? `<div class="q"><label for="qlink">Do you already have a GitHub repo or a website for this? Paste the link and I'll read it, so the plan builds on what you have.</label>
          <input id="qlink" type="url" inputmode="url" placeholder="https://github.com/you/your-project or https://yoursite.com (optional)" value="${escapeHtml(linkGuess || "")}">
          <div class="note">Public links only. Leave it empty if you're starting fresh.</div></div>`
      : "";
    form.innerHTML =
      questions.map((q, i) => `<div class="q"><label for="q${i}">${escapeHtml(q)}</label><input id="q${i}" placeholder="A few words is fine"></div>`).join("") +
      linkField +
      `<div class="row"><button type="button" class="ghost" data-skip>Skip, use your best guess</button><button type="submit">Continue</button></div>`;
    $("#s-intake .body").appendChild(form);
    ($("#q0", form) || $("#qlink", form))?.focus();
    const done = (answers, link) => { form.remove(); resolve({ answers, link }); };
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const a = questions.map((q, i) => { const v = $(`#q${i}`, form).value.trim(); return v ? `Q: ${q}\nA: ${v}` : ""; }).filter(Boolean).join("\n\n");
      done(a, $("#qlink", form)?.value.trim() || "");
    });
    $("[data-skip]", form).addEventListener("click", () => done("", $("#qlink", form)?.value.trim() || ""));
  });
}

async function runReality() {
  setStatus("s-reality", "running", "Checking what already exists…");
  const body = $("#s-reality .body");
  const draw = renderer(body);
  let search = null;
  state.reality = await stream("reality", { idea: state.idea, intake: state.intake, context: ctxText() }, {
    onText: draw,
    onEvent: (e) => {
      if (e.type === "meta") search = e.search;
      if (e.type === "sources") state.sources = e.sources;
    },
  });
  body.innerHTML = md(state.reality);
  if (state.sources.length) {
    body.insertAdjacentHTML("beforeend", `<div class="sources"><strong>Sources:</strong> ${state.sources.slice(0, 8).map((s) => `<a href="${escapeHtml(s.uri)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.title)}</a>`).join(" · ")}</div>`);
  }
  if (search === false) body.insertAdjacentHTML("beforeend", `<p class="warn">Live web search wasn't available on this API key, so this is from the model's own knowledge and may be out of date.</p>`);
  setStatus("s-reality", "done", search ? "Done, with live search" : "Done");
}

async function runBrief() {
  setStatus("s-brief", "running", "Writing the expert prompt…");
  const body = $("#s-brief .body");
  const draw = renderer(body);
  const full = await stream("brief", { idea: state.idea, intake: state.intake, reality: state.reality, context: ctxText() }, {
    onText: (t) => draw(splitBrief(t).prompt),
  });
  const { prompt, tasks } = splitBrief(full);
  state.brief = prompt;
  state.tasks = tasks.length ? tasks : [
    { id: "t1", role: "Solution architect", title: "Architecture and plan", objective: "Turn the master prompt into a concrete architecture and step-by-step build plan.", deliverables: ["architecture", "plan"], writes_code: false },
    { id: "t2", role: "Software engineer", title: "Starter code", objective: "Write a minimal runnable starter implementation.", deliverables: ["code"], writes_code: true },
  ];
  body.innerHTML = md(prompt);
  $('[data-copy="brief"]').hidden = false;
  setStatus("s-brief", "done", `Done · ${prompt.split(/\s+/).length} words`);
}

async function runTeam() {
  setStatus("s-team", "running", `${state.tasks.length} specialists working in parallel…`);
  const wrap = $("#s-team .body");
  wrap.innerHTML = "";
  const jobs = state.tasks.map(async (task, idx) => {
    const card = document.createElement("div");
    card.className = "agent";
    card.innerHTML = `<h3>${escapeHtml(task.title || task.role)} <span class="status running">working</span></h3>
      <div class="role">${escapeHtml(task.role)}${task.writes_code ? " · writes code" : ""}</div>
      <div class="files"></div>
      <details><summary>Show work</summary><div class="md"></div></details>`;
    wrap.appendChild(card);
    const draw = renderer($(".md", card));
    // Small stagger keeps us under free-tier burst limits.
    await new Promise((r) => setTimeout(r, idx * 400));
    try {
      const output = await stream("agent", { idea: state.idea, masterPrompt: state.brief, task }, { onText: draw });
      $(".md", card).innerHTML = md(output);
      const files = parseFiles(output);
      if (files.length) $(".files", card).textContent = `${files.length} file${files.length > 1 ? "s" : ""}: ${files.map((f) => f.path).join(", ")}`;
      Object.assign($(".status", card), { className: "status done", textContent: "done" });
      return { ...task, output, files };
    } catch (err) {
      Object.assign($(".status", card), { className: "status error", textContent: "failed" });
      $(".md", card).innerHTML = `<p class="err">${escapeHtml(err.message)}</p>`;
      return { ...task, output: `(failed: ${err.message})`, files: [] };
    }
  });
  state.results = await Promise.all(jobs);
  const ok = state.results.filter((r) => !r.output.startsWith("(failed")).length;
  setStatus("s-team", ok ? "done" : "error", `${ok} of ${state.results.length} done`);
}

async function runReport() {
  setStatus("s-report", "running", "Reviewing the team's work…");
  const body = $("#s-report .body");
  state.report = await stream("report", {
    idea: state.idea, intake: state.intake, masterPrompt: state.brief, context: ctxText(),
    results: state.results.map(({ role, title, output }) => ({ role, title, output })),
  }, { onText: renderer(body) });
  body.innerHTML = md(state.report);
  $("#zipBtn").hidden = false;
  setStatus("s-report", "done", "Done");
  openChat();
}

// ---------- follow-up chat ----------
function openChat() {
  const step = $("#s-chat");
  step.hidden = false;
  step.classList.remove("waiting");
  setStatus("s-chat", "done", "Ask anything");
  $("#chatInput").focus({ preventScroll: true });
}

function chatBubble(role, html) {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  el.innerHTML = html;
  $("#chatLog").appendChild(el);
  el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  return el;
}

async function sendChat(message) {
  const input = $("#chatInput"), btn = $("#chatSend");
  input.value = "";
  input.disabled = btn.disabled = true;
  chatBubble("user", `<div class="md">${md(message)}</div>`);
  const bubble = chatBubble("model", `<div class="md"><span class="status running">thinking</span></div>`);
  const body = $(".md", bubble);
  setStatus("s-chat", "running", "Thinking…");
  try {
    const reply = await stream("chat", {
      idea: state.idea, intake: state.intake, context: ctxText(),
      masterPrompt: state.brief, report: state.report,
      results: state.results.map(({ role, title, output }) => ({ role, title, output })),
      history: state.chat, message,
    }, { onText: renderer(body) });
    state.chat.push({ role: "user", text: message }, { role: "model", text: reply });
    body.innerHTML = md(reply);
    const tools = document.createElement("div");
    tools.className = "msg-tools";
    const files = parseFiles(reply);
    if (files.length) {
      state.chatFiles.push(...files);
      tools.insertAdjacentHTML("beforeend", `<span class="note">${files.length} file${files.length > 1 ? "s" : ""} added to your download: ${escapeHtml(files.map((f) => f.path).join(", "))}</span>`);
    }
    const copy = Object.assign(document.createElement("button"), { className: "ghost small", textContent: "Copy" });
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(reply); copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1500); } catch {}
    });
    tools.appendChild(copy);
    // If the answer is a rewritten master prompt, offer to swap it in (it then goes into the download too).
    const mp = reply.indexOf("# Master Prompt:");
    if (mp >= 0) {
      const use = Object.assign(document.createElement("button"), { className: "ghost small", textContent: "Use as master prompt" });
      use.addEventListener("click", () => {
        state.brief = reply.slice(mp).trim();
        $("#s-brief .body").innerHTML = md(state.brief);
        setStatus("s-brief", "done", `Updated from chat · ${state.brief.split(/\s+/).length} words`);
        use.textContent = "Master prompt updated";
        use.disabled = true;
      });
      tools.appendChild(use);
    }
    bubble.appendChild(tools);
    setStatus("s-chat", "done", "Ask anything");
  } catch (err) {
    body.innerHTML = `<p class="err">${escapeHtml(err.message)}</p>`;
    input.value = message; // let them retry without retyping
    setStatus("s-chat", "error", "Didn't go through");
  } finally {
    input.disabled = btn.disabled = false;
    input.focus({ preventScroll: true });
  }
}

// ---------- flow ----------
async function start(idea) {
  Object.assign(state, { idea, intake: null, reality: "", sources: [], brief: "", tasks: [], results: [], report: "", context: null, chat: [], chatFiles: [] });
  $("#intro").hidden = true;
  $("#pipeline").hidden = false;
  $("#newBtn").hidden = false;
  for (const el of document.querySelectorAll(".step")) { el.classList.add("waiting"); const b = $(".body", el); if (b) b.innerHTML = ""; $(".status", el).textContent = ""; }
  $('[data-copy="brief"]').hidden = true;
  $("#zipBtn").hidden = true;
  $("#s-chat").hidden = true;
  $("#chatLog").innerHTML = "";
  const t0 = performance.now();
  let current = "s-intake";
  try {
    let intake = await runIntake("");
    const guess = linkIn(idea);
    const askLink = !!intake.wants_link;
    let answers = "", link = "";
    if (intake.questions?.length || askLink) ({ answers, link } = await askQuestions(intake.questions || [], askLink, guess));
    else link = guess; // they pasted a link in the idea itself: read it without asking
    if (link) await runContext(link);
    if (answers || state.context) intake = await runIntake(answers);
    setStatus("s-intake", "done", "Done");
    current = "s-reality"; await runReality();
    current = "s-brief"; await runBrief();
    current = "s-team"; await runTeam();
    current = "s-report"; await runReport();
    $("#s-report .status").textContent += ` · total ${Math.round((performance.now() - t0) / 1000)}s`;
  } catch (err) {
    setStatus(current, "error", "Stopped");
    $(`#${current} .body`).insertAdjacentHTML("beforeend", `<p class="err">${escapeHtml(err.message)}</p>`);
    if (err.needPasscode) { $("#passcode").hidden = false; $("#intro").hidden = false; }
  }
}

async function downloadZip() {
  const zip = new JSZip();
  const name = slug(state.intake?.intent?.goal) || "blueprint";
  zip.file("README.md", `# ${state.idea.slice(0, 80)}\n\nMade with Blueprint.\n\n- report.md: the plain-language summary\n- master-prompt.md: paste into any LLM\n- reality-check.md\n- team/: each specialist's work\n- code/: files the team wrote\n${state.context ? "- project-context.md: what Blueprint read from your repo or site\n" : ""}${state.chat.length ? "- follow-up-chat.md: your follow-up conversation\n" : ""}`);
  if (state.context) zip.file("project-context.md", `# ${state.context.title}\n${state.context.url}\n\n${state.context.text}`);
  if (state.chat.length)
    zip.file("follow-up-chat.md", state.chat.map((m) => `## ${m.role === "user" ? "You" : "Chief Architect"}\n\n${m.text}`).join("\n\n"));
  zip.file("report.md", state.report);
  zip.file("master-prompt.md", state.brief);
  zip.file("reality-check.md", state.reality + (state.sources.length ? `\n\nSources:\n${state.sources.map((s) => `- [${s.title}](${s.uri})`).join("\n")}` : ""));
  const used = new Set();
  for (const r of state.results) {
    zip.file(`team/${r.id}-${slug(r.role)}.md`, `# ${r.title}\n_${r.role}_\n\n${r.output}`);
    for (const f of r.files || []) {
      // Two specialists may write the same file: keep both instead of overwriting.
      let path = `code/${f.path}`;
      if (used.has(path)) path = `code/_${r.id}-${slug(r.role)}/${f.path}`;
      used.add(path);
      zip.file(path, f.content);
    }
  }
  // Files from the follow-up chat are newer, so they replace the team's version of the same path.
  for (const f of state.chatFiles) zip.file(`code/${f.path}`, f.content);
  const blob = await zip.generateAsync({ type: "blob" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${name}.zip` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- wire up ----------
document.addEventListener("DOMContentLoaded", () => {
  if (store.get("bp-passcode")) $("#passcode").value = store.get("bp-passcode");
  $("#ideaForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const idea = $("#idea").value.trim();
    if (!idea) return;
    if ($("#passcode").value) store.set("bp-passcode", $("#passcode").value);
    start(idea);
  });
  $("#newBtn").addEventListener("click", () => {
    $("#pipeline").hidden = true; $("#intro").hidden = false; $("#newBtn").hidden = true; $("#idea").focus();
  });
  $('[data-copy="brief"]').addEventListener("click", async (e) => {
    try { await navigator.clipboard.writeText(state.brief); e.target.textContent = "Copied"; setTimeout(() => (e.target.textContent = "Copy"), 1500); } catch {}
  });
  $("#zipBtn").addEventListener("click", downloadZip);
  $("#chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const msg = $("#chatInput").value.trim();
    if (msg && !$("#chatSend").disabled) sendChat(msg);
  });
  $("#chatInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#chatForm").requestSubmit(); }
  });
});
