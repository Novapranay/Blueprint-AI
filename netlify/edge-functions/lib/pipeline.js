// Blueprint pipeline: one HTTP stage per step, so each call stays short and fast,
// the browser can show progress live, and team subagents run in parallel.
//
//   POST /api/intake   -> JSON  (understand the idea, pick the expert, ask <= 3 questions)
//   POST /api/reality  -> SSE   (reality check, live search when available)
//   POST /api/brief    -> SSE   (master prompt + team task list)
//   POST /api/agent    -> SSE   (one subagent; the browser calls this once per task, in parallel)
//   POST /api/report   -> SSE   (review the team's work + plain-language report)
//   POST /api/context  -> JSON  (read the CEO's GitHub repo or website for extra context)
//   POST /api/chat     -> SSE   (follow-up chat with the Chief Architect after the report)

import { generateJSON, streamText, GeminiError } from "./gemini.js";
import * as P from "./prompts.js";
import { readLink, ContextError } from "./context.js";

const MAX_IDEA = 8000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

function sse(gen) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      try {
        for await (const evt of gen) send(evt);
        send({ type: "done" });
      } catch (err) {
        send({ type: "error", status: err.status ?? 500, message: friendlyError(err) });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

function friendlyError(err) {
  if (err instanceof GeminiError && err.status === 429)
    return "The free Gemini quota is busy or used up. Wait a minute and try again.";
  return err?.message || "Something went wrong.";
}

function str(v, max = MAX_IDEA) {
  return typeof v === "string" ? v.slice(0, max) : "";
}

/**
 * @param {string} stage
 * @param {Request} req
 * @param {(name: string) => string | undefined} env
 */
export async function handle(stage, req, env) {
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  const apiKey = env("GEMINI_API_KEY");
  if (!apiKey) return json({ error: "Server is missing GEMINI_API_KEY" }, 500);

  const passcode = env("APP_PASSCODE");
  if (passcode && req.headers.get("x-passcode") !== passcode)
    return json({ error: "Wrong or missing passcode", needPasscode: true }, 401);

  let input;
  try {
    input = await req.json();
  } catch {
    return json({ error: "Body must be JSON" }, 400);
  }

  const main = env("GEMINI_MODEL") || "gemini-3.5-flash";
  const lite = env("GEMINI_FAST_MODEL") || "gemini-3.5-flash-lite";
  const backup = env("GEMINI_BACKUP_MODEL") || "gemini-3-flash-preview";
  // Each stage tries its preferred model first, then falls back if it is busy.
  const model = [main, backup, lite];
  const fast = [lite, main, backup];
  const searchOn = (env("ENABLE_SEARCH") ?? "true") !== "false";
  if (stage === "context") {
    const url = str(input.url, 500).trim();
    if (!url) return json({ error: "Missing link" }, 400);
    try {
      return json(await readLink(url, { githubToken: env("GITHUB_TOKEN") }));
    } catch (err) {
      const status = err instanceof ContextError ? err.status : 502;
      return json({ error: err instanceof ContextError ? err.message : "Couldn't read that link." }, status);
    }
  }

  const idea = str(input.idea);
  if (!idea.trim()) return json({ error: "Missing idea" }, 400);
  const intake = input.intake ?? {};
  const context = str(input.context, 10000);
  const expert_role = str(intake?.domain?.expert_role, 300) || "a senior software architect";

  switch (stage) {
    case "intake": {
      try {
        const out = await generateJSON({
          apiKey,
          model: fast,
          system: P.intake.system,
          user: P.intake.user({ idea, answers: str(input.answers, 4000), context }),
          thinking: "low",
          maxTokens: 2048,
        });
        if (input.answers || context) {
          out.questions = [];
          out.wants_link = false;
        }
        out.wants_link = !!out.wants_link;
        out.questions = (out.questions ?? []).slice(0, 3);
        return json(out);
      } catch (err) {
        return json({ error: friendlyError(err) }, err.status ?? 500);
      }
    }

    case "reality":
      return sse(realityStream({ apiKey, model, idea, intake, expert_role, searchOn, context }));

    case "brief":
      return sse(
        streamText({
          apiKey,
          model,
          system: P.brief.system({ expert_role, ambition: intake.ambition || "prototype" }),
          user: P.brief.user({ idea, intake, context, realityText: str(input.reality, 6000) }),
          thinking: "low",
          maxTokens: 8192,
        })
      );

    case "agent": {
      const t = input.task ?? {};
      const task = {
        id: str(t.id, 20) || "t",
        role: str(t.role, 120) || "engineer",
        title: str(t.title, 200),
        objective: str(t.objective, 1000),
        deliverables: Array.isArray(t.deliverables) ? t.deliverables.slice(0, 10).map((d) => str(d, 300)) : [],
        writes_code: !!t.writes_code,
      };
      return sse(
        streamText({
          apiKey,
          model: task.writes_code ? model : fast,
          system: P.agent.system({ role: task.role }),
          user: P.agent.user({ masterPrompt: str(input.masterPrompt, 30000), task }),
          thinking: "low",
          maxTokens: task.writes_code ? 16384 : 8192,
        })
      );
    }

    case "report": {
      const results = (Array.isArray(input.results) ? input.results : []).slice(0, 6).map((r) => ({
        role: str(r.role, 120),
        title: str(r.title, 200),
        output: str(r.output, 20000),
      }));
      return sse(
        streamText({
          apiKey,
          model,
          system: P.report.system,
          user: P.report.user({ idea, intake, context, masterPrompt: str(input.masterPrompt, 30000), results }),
          thinking: "low",
          maxTokens: 4096,
        })
      );
    }

    case "chat": {
      const message = str(input.message, 4000).trim();
      if (!message) return json({ error: "Missing message" }, 400);
      // Keep the last 12 turns so long chats stay within the free-tier context and stay fast.
      const history = (Array.isArray(input.history) ? input.history : [])
        .slice(-12)
        .map((m) => ({ role: m?.role === "model" ? "model" : "user", text: str(m?.text, 8000) }))
        .filter((m) => m.text.trim());
      while (history[0]?.role === "model") history.shift(); // a chat must start with the user
      const results = (Array.isArray(input.results) ? input.results : []).slice(0, 6).map((r) => ({
        role: str(r.role, 120),
        title: str(r.title, 200),
        output: str(r.output, 8000),
      }));
      return sse(
        streamText({
          apiKey,
          model,
          system: P.chat.system({
            expert_role,
            idea,
            intake,
            context,
            masterPrompt: str(input.masterPrompt, 30000),
            report: str(input.report, 8000),
            results,
          }),
          messages: [...history, { role: "user", text: message }],
          thinking: "low",
          maxTokens: 16384,
        })
      );
    }

    default:
      return json({ error: `Unknown stage: ${stage}` }, 404);
  }
}

// Try live Google Search first; if the key or plan doesn't allow it, fall back to model knowledge.
async function* realityStream({ apiKey, model, idea, intake, expert_role, searchOn, context }) {
  const base = { apiKey, model, system: P.reality.system({ expert_role }), thinking: "low", maxTokens: 2048 };
  if (searchOn) {
    try {
      const gen = streamText({
        ...base,
        model: model[0], // one quick try: if search is refused, don't burn the fallbacks
        retries: 0,
        search: true,
        user: P.reality.user({ idea, intake, context, searchNote: "Use Google Search to check what exists today." }),
      });
      const first = await gen.next(); // throws here if search is not allowed
      yield { type: "meta", search: true };
      if (!first.done) yield first.value;
      yield* gen;
      return;
    } catch (err) {
      if (!(err instanceof GeminiError) || ![400, 403, 429].includes(err.status)) throw err;
    }
  }
  yield { type: "meta", search: false };
  yield* streamText({
    ...base,
    user: P.reality.user({
      idea,
      intake,
      context,
      searchNote: "Live search is not available: rely on what you know, and say that facts may be out of date.",
    }),
  });
}
