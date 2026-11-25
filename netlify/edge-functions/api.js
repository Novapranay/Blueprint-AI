// Netlify Edge Function: all /api/* stages. Edge functions stream long responses
// without the 10-second limit of regular functions, and run close to the user.
import { handle } from "./lib/pipeline.js";

export default async (req) => {
  const stage = new URL(req.url).pathname.replace(/^\/api\//, "").split("/")[0];
  return handle(stage, req, (name) => Netlify.env.get(name));
};

export const config = { path: "/api/*" };
