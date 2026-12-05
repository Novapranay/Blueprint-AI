# Blueprint

Blueprint is your AI chief architect. You describe a rough idea the way you'd tell a friend. Blueprint then:

1. **Understands it.** It asks up to 3 quick questions, picks the right expert, and decides how ambitious the build should be.
2. **Checks it against the real world.** It looks at what already exists, whether the idea is feasible, rough cost, and risks.
3. **Writes the master prompt.** This is the detailed, expert-level prompt you wouldn't have time to write. You can copy it into any LLM.
4. **Puts a team on it.** 3 or 4 specialist subagents work in parallel, and some of them write code.
5. **Explains the result simply.** It reviews the team's work, gives you options with a recommendation, and lists next steps. Then you decide.
6. **Keeps going with you.** After the report you can keep chatting, like with any AI: ask why, add details, ask for more code, or ask for a changed master prompt.

If your idea is a product or prototype, Blueprint also asks whether you already have a GitHub repo or a website. If you share one, it reads it and builds the plan on what you already have.

You can download everything as a zip: the report, the master prompt, each specialist's work, and the code.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it works.

## Run it locally

You need Node 20 or newer. There are no npm dependencies.

```bash
cp .env.example .env        # then put your Google AI Studio key in .env
npm run dev                 # http://localhost:8888
npm test                    # offline tests, no key needed
```

## Deploy on Netlify

1. In Netlify, choose **Add new site → Import from Git** and pick this repo. There's no build command, and the publish directory is `public` (already set in `netlify.toml`).
2. Under **Site configuration → Environment variables**, add `GEMINI_API_KEY`. Optionally, also set `APP_PASSCODE` so only you can use the site and your quota.
3. Deploy. The API runs as a Netlify Edge Function at `/api/*`.

## Keeping the API key safe

- The key lives only in `.env` locally, which is gitignored, or in Netlify's environment variables.
- The browser never sees it. Every Gemini call goes through the edge function, which sends the key in a header.
- If you put the site on a public URL, set `APP_PASSCODE`. Otherwise anyone with the link can use your quota.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `GEMINI_API_KEY` | (required) | Your Google AI Studio key |
| `GEMINI_MODEL` | `gemini-3.5-flash` | Main model for the reality check, master prompt, code-writing agents, and report |
| `GEMINI_FAST_MODEL` | `gemini-3.5-flash-lite` | Fast model for the intake step and the writing-only agents |
| `GEMINI_BACKUP_MODEL` | `gemini-3-flash-preview` | Used when the others are busy |
| `ENABLE_SEARCH` | `true` | Live Google Search in the reality check. If the key doesn't allow it, Blueprint falls back automatically |
| `APP_PASSCODE` | (empty) | If set, the app asks for this passcode |
| `GITHUB_TOKEN` | (empty) | Optional. A GitHub token with no scopes lifts GitHub's limit of 60 anonymous requests an hour when reading repos |
