// HTTP wiring for /api/recover and /api/account (P1-D): a Web handler `(request, ctx) => Response` like session.js.
// The request logic is in account-core.js; this file only reads the request and maps the answer.
import { reply, fail, route, readJson } from "./http.js";
import { bearer, signToken, verifyToken, TOKEN_TTL_S } from "./token.js";
import { hit, peek, ipBucket, tooMany } from "./ratelimit.js";
import { buildRules } from "./economy-sql-rules.js";

// allow: accepted methods; jsonBody: those that carry a JSON body (the others reach the core without one).
export function makeHandle(core, { allow, jsonBody }) {
  return route(async (request, ctx) => {
    if (!allow.includes(request.method)) return fail(request, ctx, 405, "method_not_allowed", { Allow: `${allow.join(", ")}, OPTIONS` });
    let body;
    if (jsonBody.includes(request.method)) {
      const read = await readJson(request, ctx);
      if (read.response) return read.response;
      body = read.body;
    }
    const secrets = [ctx.env.GUEST_TOKEN_SECRET, ctx.env.GUEST_TOKEN_SECRET_PREVIOUS];
    const nowS = Math.floor(ctx.now() / 1000);
    const token = bearer(request);
    const claims = token ? await verifyToken(token, { secrets, nowS }) : null;   // no grace: an expired token is renewed through /api/session
    const payload = claims && !claims.expired ? claims.payload : null;

    // IP buckets only matter once the token is good; without an IP header the bucket is per token subject.
    let ip;
    if (payload && request.method === "POST") {
      const fallback = { domain: "tok", value: payload.sub };
      ip = {
        recover: (await ipBucket(request, ctx, "recover", fallback)).bucket,
        recoverDay: (await ipBucket(request, ctx, "recover_day", fallback)).bucket
      };
    }
    const deps = {
      db: ctx.db,
      rules: buildRules(ctx.shared.eco),
      verify: async () => payload,
      sign: (sub, did) => signToken({ sub, did, nowS, ttlS: TOKEN_TTL_S }, ctx.env.GUEST_TOKEN_SECRET),
      limit: (bucket, spec) => hit(ctx, bucket, spec),
      peek: (bucket, spec) => peek(ctx, bucket, spec)
    };
    const out = await core(deps, { method: request.method, body, token, ip });
    return out.retryAfter ? tooMany(request, ctx, out.retryAfter) : reply(request, ctx, out.status, out.body);
  });
}
