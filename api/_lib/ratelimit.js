// Fixed-window limiter on rate_hits, one upsert per hit (docs/team/22 section 6.3).
// Bucket keys never hold a raw IP: '<endpoint>:ip:<h>', '<endpoint>:tok:<h>', '<endpoint>:gid:<h>' or '<endpoint>:user:<id>'.
import { clientIp, one, fail } from "./http.js";
import { keyedHash } from "./token.js";

export const LIMITS = {
  session: { limit: 60, windowS: 3600 },
  session_new: { limit: 30, windowS: 3600 },
  session_gid: { limit: 5, windowS: 3600 },
  sync: { limit: 300, windowS: 3600 },
  sync_burst: { limit: 20, windowS: 60 },
  recover: { limit: 5, windowS: 3600 },          // POST /api/recover per IP
  recover_day: { limit: 20, windowS: 86400 },    // POST /api/recover per IP per day
  recover_dev: { limit: 10, windowS: 3600 },     // failed codes per device, counted only on failure
  recover_put: { limit: 5, windowS: 3600 },      // new recovery codes per user
  account: { limit: 5, windowS: 3600 },          // DELETE /api/account per user
  help_create: { limit: 10, windowS: 3600 },     // per user and per IP hash (docs/team/24 5.4)
  help_get: { limit: 120, windowS: 60 },         // per IP hash
  help_solve: { limit: 20, windowS: 3600 },      // per user
  help_solve_ip: { limit: 60, windowS: 3600 }    // per IP hash (a shared network may hold several helpers)
};

// -> null when allowed, else the seconds to wait.
export async function hit(ctx, bucket, spec) {
  const nowS = Math.floor(ctx.now() / 1000);
  const start = Math.floor(nowS / spec.windowS) * spec.windowS;
  const hits = await one(ctx.db, `insert into {{schema}}.rate_hits as h (bucket, window_start, hits)
    values ($1, to_timestamp($2), 1)
    on conflict (bucket, window_start) do update set hits = h.hits + 1
    returning to_jsonb(h.hits) as r`, [bucket, start]);
  return Number(hits) > spec.limit ? Math.max(1, start + spec.windowS - nowS) : null;
}

// Looks at a bucket without counting: -> null while under the limit, else the seconds to wait.
export async function peek(ctx, bucket, spec) {
  const nowS = Math.floor(ctx.now() / 1000);
  const start = Math.floor(nowS / spec.windowS) * spec.windowS;
  const hits = await one(ctx.db, `select to_jsonb(hits) as r from {{schema}}.rate_hits where bucket = $1 and window_start = to_timestamp($2)`, [bucket, start]);
  return Number(hits ?? 0) >= spec.limit ? Math.max(1, start + spec.windowS - nowS) : null;
}

export const tooMany = (request, ctx, wait) => fail(request, ctx, 429, "rate_limited", { "Retry-After": String(wait) });

// IP-keyed bucket with the headerless fallback of 6.3 (F4): never one shared 'unknown' bucket.
// fallback {domain: 'tok' | 'gid', value} is hashed instead when the request carries no IP header.
// -> {bucket, domain} where domain is 'ip', 'tok' or 'gid'.
export async function ipBucket(request, ctx, endpoint, fallback) {
  const secret = ctx.env.GUEST_TOKEN_SECRET;
  const ip = clientIp(request);
  if (ip) return { bucket: `${endpoint}:ip:${await keyedHash(secret, "ip", ip)}`, domain: "ip" };
  return { bucket: `${endpoint}:${fallback.domain}:${await keyedHash(secret, fallback.domain, fallback.value)}`, domain: fallback.domain };
}
