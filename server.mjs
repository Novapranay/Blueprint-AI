// Local dev server: serves public/ and runs the same pipeline as the Netlify Edge Function.
// Usage: put GEMINI_API_KEY in .env, then `npm run dev` and open http://localhost:8888
import http from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { handle } from "./netlify/edge-functions/lib/pipeline.js";

const root = fileURLToPath(new URL(".", import.meta.url));
const pub = join(root, "public");

if (existsSync(join(root, ".env"))) {
  for (const line of readFileSync(join(root, ".env"), "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (url.pathname.startsWith("/api/")) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const request = new Request(url, {
          method: req.method,
          headers: req.headers,
          body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
        });
        const stage = url.pathname.slice(5).split("/")[0];
        const response = await handle(stage, request, (n) => process.env[n]);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) for await (const chunk of response.body) res.write(chunk);
        return res.end();
      }
      const path = normalize(join(pub, url.pathname === "/" ? "index.html" : url.pathname));
      if (!path.startsWith(pub)) return res.writeHead(403).end();
      const data = await readFile(path);
      res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" }).end(data);
    } catch (err) {
      if (err.code === "ENOENT") return res.writeHead(404).end("Not found");
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  })
  .listen(process.env.PORT || 8888, () => console.log(`Blueprint running at http://localhost:${process.env.PORT || 8888}`));
