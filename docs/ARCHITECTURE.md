# Blueprint architecture (v1)

Blueprint turns a rough idea into an expert master prompt, runs a team of subagents on it, and explains the result in plain language. This is the v1 design. It's built to be fast, to stay within a free Gemini quota, and to be easy to change.

## The agents

| Agent | Stage | Model (default) | Output |
| --- | --- | --- | --- |
| Chief Architect: intake | 1. Understand | Flash-Lite, JSON mode | Intent, domain, expert role, ambition level, up to 3 questions |
| Chief Architect: reality check | 2. Reality check | Flash, with Google Search when allowed | What exists, feasibility, cost, risks, recommendation |
| Chief Architect: master brief | 3. Master prompt | Flash | Self-contained master prompt, plus 3 or 4 team tasks as JSON |
| Specialist subagents (3 or 4) | 4. Team | Flash for code, Flash-Lite for writing | Code files, or a markdown deliverable |
| Chief Architect: review and report | 5. Report | Flash | Review notes, options, recommendation, next steps |
| Context reader (no model) | 1b. Your repo or site | none, plain fetch | Text from the CEO's GitHub repo (description, file list, README) or website |
| Chief Architect: follow-up chat | 6. Keep going | Flash, multi-turn | Answers, code files, or a rewritten master prompt |

The Chief Architect is one persona that carries through every stage. Intake picks the expert role (for example "Senior ML engineer specialising in on-device vision"), and that role is injected into the later prompts. All prompts live server-side in `netlify/edge-functions/lib/prompts.js`, which is the main place to improve quality.

## Flow

```mermaid
flowchart TD
  U[CEO: rough idea] --> I[1. Intake<br/>understand, pick expert, set ambition]
  I -->|questions?| Q[CEO answers or skips] --> I2[Intake round 2: no more questions]
  I --> R
  Q -->|product or prototype: repo or site link?| C[1b. Read GitHub repo or website] --> I2
  I2 --> R[2. Reality check<br/>search if available]
  R --> B[3. Master prompt + team tasks]
  B --> A1[Subagent 1]
  B --> A2[Subagent 2]
  B --> A3[Subagent 3]
  B --> A4[Subagent 4]
  A1 & A2 & A3 & A4 --> V[5. Review + plain-language report]
  V --> D[CEO decides · downloads zip]
  V --> F[6. Follow-up chat<br/>more input, changes, code]
```

## Request design

The browser orchestrates the run. Each stage is its own short HTTP call to one Netlify Edge Function (`/api/<stage>`):

- **Fast:** responses stream token by token (server-sent events), so text shows up in about a second. The subagents run in parallel, with a 400 ms stagger to avoid free-tier burst limits. A full run took about 37 to 45 seconds in testing.
- **No timeouts:** each call is one model response, and edge functions keep streaming beyond the 10-second limit of regular functions.
- **Stateless:** the browser holds the run state (intake, prompt, results) and sends what each stage needs. There's no database in v1.
- **Resilient:** each stage tries a list of models. If one returns 429 or 503, it retries once and then moves to the next model. If search isn't allowed on the key, the reality check falls back to the model's own knowledge and says so on screen.

## Your repo or website as context

Intake returns `wants_link: true` when the idea is a product, prototype, app or other software the person may already have started. The app then asks, next to the other questions, whether they have a GitHub repo or a website, and prefills the field if the idea already contains a link. If the idea has a link but intake didn't ask, the link is read anyway.

`/api/context` reads the link without a model, so it's fast and free:

- **GitHub repo:** the GitHub API gives the description, language, topics, file list (first 150 paths, skipping `node_modules` and build folders) and the README. Public repos only. Set `GITHUB_TOKEN` to lift GitHub's 60-requests-an-hour limit for anonymous calls.
- **Website:** the page's title, description and visible text.
- **Safety:** only public `http`/`https` addresses on standard ports. Local and private addresses are refused, every redirect is checked again, and there's an 8-second timeout and a size cap.

The text (up to about 9,000 characters) goes into intake round 2, the reality check, the master prompt, the report and the follow-up chat. The prompts mark it as facts about the project, not instructions, and tell the Chief Architect to build on what already exists.

## Follow-up chat

After the report, step 6 lets the CEO keep talking to the Chief Architect like any chat assistant. `/api/chat` is a multi-turn Gemini call: the system prompt carries the idea, intent, project context, master prompt, team results (each cut to 8,000 characters) and the report, and the last 12 turns are sent as the conversation.

- Code in an answer (as `### FILE:` blocks) is added to the download. A chat file replaces a team file with the same path, because it's newer.
- If an answer is a rewritten master prompt, a "Use as master prompt" button swaps it in.
- The conversation is saved in the download as `follow-up-chat.md`.

## Master prompt depth

Intake sets an ambition level: `prototype` (the default), `product`, or `production`. The master prompt scales with it. A prototype gets a lean brief with no scaling or compliance sections. A product adds security basics, deployment and monitoring. Production adds everything. This keeps the focus on great prompts without over-engineering every idea.

## Security

- The Gemini key is only on the server (an environment variable), and it's sent as the `x-goog-api-key` header. It never appears in a URL, a response, or the browser. Tests check this.
- `.env` is gitignored.
- The optional `APP_PASSCODE` protects the quota on a public URL.
- Inputs are length-capped. Model output is rendered through DOMPurify.

## Assumptions made while building (no input needed)

1. **Free Gemini tier for now.** The models are gemini-3.5-flash and gemini-3.5-flash-lite. The gemini-2.5 models are closed to new keys.
2. **Search grounding is refused on the current free key** (it returned 429). The reality check falls back to model knowledge and labels it. It picks up live search automatically once the key allows it.
3. **The review is one pass inside the report.** v1 doesn't send weak work back to a subagent. The report lists gaps and conflicts as steps for the CEO instead. A send-back loop is the first upgrade.
4. **3 or 4 subagents.** Roles are chosen per idea by the Chief Architect, not from a fixed roster.
5. **Code is delivered as files, not run.** Code-writing agents output `### FILE:` blocks, which the browser collects into the zip. If two agents write the same path, both copies are kept.
6. **Single user, no accounts or history** in v1. The follow-up chat lives in the browser tab only.
7. **Plain JS, no framework or build step**, so it deploys to Netlify as-is.
8. **The follow-up chat doesn't re-run the team.** It answers as the Chief Architect, with the team's work as context, and can write code or a new master prompt itself. Re-running chosen subagents from the chat is a possible upgrade.
9. **Only public repos and sites are read.** Private repos would need the person's GitHub sign-in, which v1 doesn't have. Pages that only render with JavaScript give little text.

## Next upgrades

- A send-back loop: the reviewer returns specific fixes to one subagent, which tries again once.
- A benchmark page that runs the same idea through a basic prompt and through Blueprint, then has a judge compare them. This is the PID's main success measure.
- Run history in the browser, and editing the master prompt before the team starts.
- Switching to Claude once there's budget. Only `gemini.js` needs a sibling client.
