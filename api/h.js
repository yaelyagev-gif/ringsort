// GET /h/:id  (vercel.json rewrite -> /api/h?id=:id)  (docs/team/24 section 5.10)
// Serves the game page with link-preview tags. It reads nothing from the database and carries no board.
import { readFileSync } from "node:fs";
import { route } from "./_lib/http.js";

let page;
function indexHtml() {
  if (page) return page;
  for (const r of ["../", "../../"]) {
    try { page = readFileSync(new URL(`${r}public/index.html`, import.meta.url), "utf8"); return page; } catch { /* try next */ }
  }
  throw new Error("index.html not found");
}

const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function landing(origin, html = indexHtml()) {
  const tags = [
    `<base href="/">`,                                     // the page lives at /h/<id>; its relative asset links must stay at the root
    `<meta name="robots" content="noindex">`,
    `<meta property="og:title" content="A friend is stuck on a Ring Sort level">`,
    `<meta property="og:description" content="Can you finish it? Open the link and help, no sign-in needed.">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:image" content="${esc(origin)}/apple-touch-icon.png">`
  ].join("\n  ");
  return html.replace(/<head>/i, `<head>\n  ${tags}`);
}

export const handle = route(async (request) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "Content-Type": "application/json", Allow: "GET, HEAD" } });
  }
  return new Response(request.method === "HEAD" ? null : landing(new URL(request.url).origin), {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }
  });
}, { needsCloud: false });

const run = async (request) => handle(request, { env: process.env });
export const GET = run, HEAD = run, OPTIONS = run;
