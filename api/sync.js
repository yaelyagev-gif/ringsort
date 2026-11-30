// POST /api/sync (push + pull) and GET /api/sync?cursor= (pull only)  (docs/team/22 sections 4.3, 6.4)
// The request never carries coins, deltas or a wallet: amounts come from public/economy.mjs inside apply_sync.
import { reply, fail, route, readJson, one } from "./_lib/http.js";
import { defaultCtx } from "./_lib/ctx.js";
import { validateSync, parseCursor, screen, isUuid } from "./_lib/validate.js";
import { bearer, signToken, verifyToken, TOKEN_TTL_S, REFRESH_AFTER_S } from "./_lib/token.js";
import { hit, tooMany, LIMITS } from "./_lib/ratelimit.js";
import { displayWallet } from "./_lib/economy-sql-rules.js";

export const handle = route(async (request, ctx) => {
  if (request.method !== "POST" && request.method !== "GET") return fail(request, ctx, 405, "method_not_allowed", { Allow: "GET, POST, OPTIONS" });
  const { eco } = ctx.shared;
  const nowS = Math.floor(ctx.now() / 1000);
  const presented = bearer(request);
  const claims = presented ? await verifyToken(presented, { secrets: [ctx.env.GUEST_TOKEN_SECRET, ctx.env.GUEST_TOKEN_SECRET_PREVIOUS], nowS }) : null;
  if (!claims || !isUuid(claims.payload.sub)) return fail(request, ctx, 401, "unauthorized");
  const userId = claims.payload.sub;

  const burst = await hit(ctx, `sync_burst:user:${userId}`, LIMITS.sync_burst);
  if (burst) return tooMany(request, ctx, burst);
  const hourly = await hit(ctx, `sync:user:${userId}`, LIMITS.sync);
  if (hourly) return tooMany(request, ctx, hourly);

  let input, jsRejected = [];
  if (request.method === "POST") {
    const { body, response } = await readJson(request, ctx);
    if (response) return response;
    const checked = validateSync(body);
    if (checked.error) return fail(request, ctx, 400, "bad_request");
    const screened = screen(checked.value, ctx.shared);
    input = { deviceId: checked.value.deviceId, batch: screened.batch };
    jsRejected = screened.rejected;
  } else {
    const raw = new URL(request.url).searchParams.get("cursor");
    const cursor = raw === null ? 0 : /^\d{1,15}$/.test(raw) ? parseCursor(Number(raw)) : null;
    if (cursor === null) return fail(request, ctx, 400, "bad_request");
    input = { batch: null, cursor };
  }

  // The token must still belong to a live (not merged-away) record.
  const row = await one(ctx.db, `select jsonb_build_object('merged', merged_into is not null) as r from {{schema}}.users where id = $1::uuid`, [userId]);
  if (!row || row.merged) return fail(request, ctx, 401, "needs_recovery");

  const res = input.batch
    ? await one(ctx.db, `select {{schema}}.apply_sync($1::uuid, $2::uuid, $3::jsonb, $4::jsonb) as r`,
        [userId, input.deviceId, JSON.stringify(input.batch), JSON.stringify(eco.sqlRules())])
    : await one(ctx.db, `select {{schema}}.pull_sync($1::uuid, $2::bigint) as r`, [userId, input.cursor]);

  const out = { ...res, wallet: displayWallet(res.wallet, eco), rejected: [...jsRejected, ...(res.rejected ?? [])] };
  if (!input.batch) { out.applied = 0; out.duplicates = 0; }
  if (nowS - claims.payload.iat >= REFRESH_AFTER_S) {
    const fresh = await signToken({ sub: userId, did: claims.payload.did, nowS, ttlS: TOKEN_TTL_S }, ctx.env.GUEST_TOKEN_SECRET);
    out.token = fresh.token; out.tokenExp = fresh.exp;
  }
  return reply(request, ctx, 200, out);
});

const run = async (request) => handle(request, await defaultCtx());
export const GET = run, POST = run, OPTIONS = run;
