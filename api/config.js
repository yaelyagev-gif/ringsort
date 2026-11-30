// GET /api/config -> {cloudSave, version, help}. No auth, no database. (docs/team/22 section 6.1)
import { reply, fail, route } from "./_lib/http.js";
import { defaultCtx } from "./_lib/ctx.js";

export const handle = route(async (request, ctx) => {
  if (request.method !== "GET") return fail(request, ctx, 405, "method_not_allowed", { Allow: "GET, OPTIONS" });
  const version = String(ctx.env.VERCEL_GIT_COMMIT_SHA ?? "dev").slice(0, 7);
  const cloudSave = String(ctx.env.CLOUD_SAVE ?? "").toLowerCase() === "true";
  const help = cloudSave && String(ctx.env.HELP_ENABLED ?? "").toLowerCase() === "true";   // docs/team/24 5.4
  return reply(request, ctx, 200, { cloudSave, version, help });
}, { needsCloud: false });

const run = async (request) => handle(request, await defaultCtx());
export const GET = run, OPTIONS = run;
