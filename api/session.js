// POST /api/session {guestId, deviceId, platform} -> {token, exp, userId}  (docs/team/22 sections 1, 6)
// New guest: creates users, wallet, settings, devices (no ledger rows). Existing guest: needs the current token.
import { reply, fail, route, readJson, one } from "./_lib/http.js";
import { defaultCtx } from "./_lib/ctx.js";
import { validateSession } from "./_lib/validate.js";
import { bearer, signToken, verifyToken, TOKEN_TTL_S, REFRESH_AFTER_S, EXPIRED_GRACE_S } from "./_lib/token.js";
import { hit, ipBucket, tooMany, LIMITS } from "./_lib/ratelimit.js";

const MAX_MERGE_HOPS = 5;

export const handle = route(async (request, ctx) => {
  if (request.method !== "POST") return fail(request, ctx, 405, "method_not_allowed", { Allow: "POST, OPTIONS" });
  const { body, response } = await readJson(request, ctx);
  if (response) return response;
  const v = validateSession(body);
  if (!v) return fail(request, ctx, 400, "bad_request");

  const secrets = [ctx.env.GUEST_TOKEN_SECRET, ctx.env.GUEST_TOKEN_SECRET_PREVIOUS];
  const nowS = Math.floor(ctx.now() / 1000);
  const presented = bearer(request);
  const claims = presented ? await verifyToken(presented, { secrets, nowS, graceS: EXPIRED_GRACE_S }) : null;

  // 60 per hour per IP; without an IP header the bucket is per token subject, or per guestId (5 per hour).
  const fallback = claims ? { domain: "tok", value: claims.payload.sub } : { domain: "gid", value: v.guestId };
  const main = await ipBucket(request, ctx, "session", fallback);
  const wait = await hit(ctx, main.bucket, main.domain === "gid" ? LIMITS.session_gid : LIMITS.session);
  if (wait) return tooMany(request, ctx, wait);

  const existing = await one(ctx.db, `select jsonb_build_object('id', id, 'merged_into', merged_into) as r
    from {{schema}}.users where guest_id = $1::uuid`, [v.guestId]);

  let userId;
  if (existing) {
    // A guessed guestId must not take over a row: the presented token has to belong to this very record.
    if (!claims || claims.payload.sub !== existing.id) return fail(request, ctx, 401, "needs_recovery");
    userId = existing.id;
    for (let hops = 0, next = existing.merged_into; next && hops < MAX_MERGE_HOPS; hops++) {
      userId = next;
      next = (await one(ctx.db, `select to_jsonb(merged_into) as r from {{schema}}.users where id = $1::uuid`, [userId]));
    }
    await ctx.db.query(`with d as (
        insert into {{schema}}.devices (user_id, device_id, platform) values ($1::uuid, $2::uuid, $3)
        on conflict (user_id, device_id) do update set last_seen = now() returning 1),
      u as (update {{schema}}.users set last_seen = now() where id = $1::uuid returning 1)
      select jsonb_build_object('ok', true) as r`, [userId, v.deviceId, v.platform]);
  } else {
    const fresh = await ipBucket(request, ctx, "session_new", fallback);
    const waitNew = await hit(ctx, fresh.bucket, LIMITS.session_new);
    if (waitNew) return tooMany(request, ctx, waitNew);
    userId = await one(ctx.db, `with u as (insert into {{schema}}.users (guest_id) values ($1::uuid) on conflict (guest_id) do nothing returning id),
        w as (insert into {{schema}}.wallet (user_id) select id from u),
        s as (insert into {{schema}}.settings (user_id) select id from u),
        d as (insert into {{schema}}.devices (user_id, device_id, platform) select id, $2::uuid, $3 from u)
      select to_jsonb(id) as r from u`, [v.guestId, v.deviceId, v.platform]);
    if (!userId) return fail(request, ctx, 401, "needs_recovery");   // lost a race with another first call for the same guestId
  }

  // Keep the presented token while it is valid and younger than 30 days; otherwise sign a fresh one.
  const keep = claims && !claims.expired && claims.payload.sub === userId && nowS - claims.payload.iat < REFRESH_AFTER_S;
  if (keep) return reply(request, ctx, 200, { token: presented, exp: claims.payload.exp, userId });
  const { token, exp } = await signToken({ sub: userId, did: v.deviceId, nowS, ttlS: TOKEN_TTL_S }, ctx.env.GUEST_TOKEN_SECRET);
  return reply(request, ctx, 200, { token, exp, userId });
});

const run = async (request) => handle(request, await defaultCtx());
export const POST = run, OPTIONS = run;
