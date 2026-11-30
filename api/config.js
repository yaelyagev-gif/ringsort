// GET /api/config -> {cloudSave, version}. No auth, no database. (docs/team/22 section 6.1)
import { reply, fail, route } from "./_lib/http.js";
import { defaultCtx } from "./_lib/ctx.js";

export const handle = route(async (request, ctx) => {
  if (request.method !== "GET") return fail(request, ctx, 405, "method_not_allowed", { Allow: "GET, OPTIONS" });
  const version = String(ctx.env.VERCEL_GIT_COMMIT_SHA ?? "dev").slice(0, 7);
  return reply(request, ctx, 200, { cloudSave: String(ctx.env.CLOUD_SAVE ?? "").toLowerCase() === "true", version });
}, { needsCloud: false });

const run = async (request) => handle(request, await defaultCtx());
export const GET = run, OPTIONS = run;
