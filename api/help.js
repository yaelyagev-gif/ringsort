// /api/help?op=create|get|solve|mine  (docs/team/24 sections 5.3-5.6). JavaScript validates and replays, then one SQL call.
import { reply, fail, route, readJson, one, clientIp } from "./_lib/http.js";
import { defaultCtx } from "./_lib/ctx.js";
import { isUuid } from "./_lib/validate.js";
import { bearer, verifyToken, keyedHash } from "./_lib/token.js";
import { hit, ipBucket, tooMany, LIMITS } from "./_lib/ratelimit.js";
import { HELP_ID, STATUS, cloudOn, helpEnabled, helpRulesFor, newHelpId, checkBoard, checkWrong, replayMoves } from "./_lib/help.js";

const bad = (request, ctx, code) => fail(request, ctx, STATUS[code] ?? 400, code);
const noMethod = (request, ctx, allow) => fail(request, ctx, 405, "method_not_allowed", { Allow: `${allow}, OPTIONS` });

async function userOf(request, ctx) {
  const token = bearer(request);
  const secrets = [ctx.env.GUEST_TOKEN_SECRET, ctx.env.GUEST_TOKEN_SECRET_PREVIOUS];
  const claims = token ? await verifyToken(token, { secrets, nowS: Math.floor(ctx.now() / 1000) }) : null;
  return claims && isUuid(claims.payload.sub) ? claims.payload.sub : null;
}

// Keyed hash of the IP for the request rows (same HMAC as rate_hits); null without an IP header.
async function ipHash(request, ctx) {
  const ip = clientIp(request);
  return ip ? keyedHash(ctx.env.GUEST_TOKEN_SECRET, "ip", ip) : null;
}

// IP bucket (token or gid fallback when there is no IP header, never a shared one) and optional per-user bucket.
// -> a 429 Response or null.
async function limited(request, ctx, endpoint, fallback, ipSpec, user) {
  const main = await ipBucket(request, ctx, endpoint, fallback);
  const waitIp = await hit(ctx, main.bucket, ipSpec);
  if (waitIp) return tooMany(request, ctx, waitIp);
  if (user) {
    const waitUser = await hit(ctx, `${endpoint}:user:${user.id}`, user.spec);
    if (waitUser) return tooMany(request, ctx, waitUser);
  }
  return null;
}

async function create(request, ctx) {
  if (request.method !== "POST") return noMethod(request, ctx, "POST");
  if (!helpEnabled(ctx.env)) return bad(request, ctx, "help_disabled");
  const userId = await userOf(request, ctx);
  if (!userId) return fail(request, ctx, 401, "unauthorized");
  const slow = await limited(request, ctx, "help_create", { domain: "tok", value: userId }, LIMITS.help_create, { id: userId, spec: LIMITS.help_create });
  if (slow) return slow;
  const { body, response } = await readJson(request, ctx);
  if (response) return response;
  const { eco, rules, levels } = ctx.shared;
  if (Object.keys(body).some((k) => !["level", "board", "wrong"].includes(k)) || !Number.isInteger(body.level)) return bad(request, ctx, "bad_request");
  const level = levels.find((l) => l.id === body.level);
  if (!level) return bad(request, ctx, "bad_request");
  if (body.level < eco.HELP.MIN_LEVEL) return bad(request, ctx, "level_too_early");
  const err = checkBoard(body.board, level, rules) ?? checkWrong(body.wrong, body.board, rules);
  if (err) return bad(request, ctx, err);
  const sol = rules.solve(body.board, 20000);
  if (sol.status === "unsolvable") return bad(request, ctx, "not_solvable");
  const minMoves = sol.status === "solved" ? sol.moves.length : null;     // "limit": allowed, min_moves stays null
  const wrong = body.wrong == null ? null : JSON.stringify(body.wrong);
  const hash = await ipHash(request, ctx);
  const cv = String(ctx.env.VERCEL_GIT_COMMIT_SHA ?? "dev").slice(0, 7);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await one(ctx.db, `select {{schema}}.help_create($1::uuid, $2, $3::int, $4::jsonb, $5::jsonb, $6::int, $7, $8, $9::jsonb) as r`,
      [userId, newHelpId(), body.level, JSON.stringify(body.board), wrong, minMoves, cv, hash, JSON.stringify(helpRulesFor(ctx))]);
    if (res.ok) return reply(request, ctx, 200, { id: res.id, expiresAt: res.expiresAt });
    if (res.error !== "id_collision") return bad(request, ctx, res.error);
  }
  return fail(request, ctx, 500, "server_error");
}

async function get(request, ctx) {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  const slow = await limited(request, ctx, "help_get", { domain: "gid", value: id }, LIMITS.help_get, null);
  if (slow) return slow;
  if (!HELP_ID.test(id)) return bad(request, ctx, "help_gone");
  const res = await one(ctx.db, `select {{schema}}.help_open($1) as r`, [id]);
  if (!res.ok) return bad(request, ctx, "help_gone");
  const { ok, ...card } = res;     // the SQL row holds no user ids and neither does the answer
  return reply(request, ctx, 200, card);
}

async function solve(request, ctx) {
  if (request.method !== "POST") return noMethod(request, ctx, "POST");
  const userId = await userOf(request, ctx);
  if (!userId) return fail(request, ctx, 401, "unauthorized");
  const slow = await limited(request, ctx, "help_solve", { domain: "tok", value: userId }, LIMITS.help_solve_ip, { id: userId, spec: LIMITS.help_solve });
  if (slow) return slow;
  const { body, response } = await readJson(request, ctx);
  if (response) return response;
  if (Object.keys(body).some((k) => !["id", "board", "moves"].includes(k)) || !HELP_ID.test(body.id ?? "")) return bad(request, ctx, "bad_request");
  const err = replayMoves(body.board, body.moves, ctx.shared.rules);
  if (err) return bad(request, ctx, err);
  const res = await one(ctx.db, `select {{schema}}.help_solve($1::uuid, $2, $3::jsonb, $4::jsonb, $5, $6::jsonb) as r`,
    [userId, body.id, JSON.stringify(body.board), JSON.stringify(body.moves), await ipHash(request, ctx), JSON.stringify(helpRulesFor(ctx))]);
  if (!res.ok) return bad(request, ctx, res.error);
  return reply(request, ctx, 200, { solved: true, helperCoins: res.helperCoins, capped: res.capped, rev: res.rev });
}

async function mine(request, ctx) {
  const userId = await userOf(request, ctx);
  if (!userId) return fail(request, ctx, 401, "unauthorized");
  const wait = await hit(ctx, `sync:user:${userId}`, LIMITS.sync);   // counts against the /api/sync budget class
  if (wait) return tooMany(request, ctx, wait);
  const rows = await one(ctx.db, `select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'level', t.level_id, 'status', t.status,
      'expiresAt', t.expires_at, 'solution', t.solution, 'paidVoucher', t.paid_voucher, 'voucherUsedAt', t.voucher_used_at)
      order by t.created_at desc), '[]'::jsonb) as r
    from (select q.* from {{schema}}.help_requests q
          where q.sender_user_id = (select coalesce(u.merged_into, u.id) from {{schema}}.users u where u.id = $1::uuid)
          order by q.created_at desc limit 10) t`, [userId]);
  return reply(request, ctx, 200, { requests: rows });
}

export const handle = route(async (request, ctx) => {
  if (!cloudOn(ctx.env)) return bad(request, ctx, "help_disabled");
  const op = new URL(request.url).searchParams.get("op");
  // Only create needs HELP_ENABLED: links that exist keep opening and solving while it is off (5.4).
  if (op === "get") return request.method === "GET" ? get(request, ctx) : noMethod(request, ctx, "GET");
  if (op === "mine") return request.method === "GET" ? mine(request, ctx) : noMethod(request, ctx, "GET");
  if (op === "solve") return solve(request, ctx);
  if (op === "create") return create(request, ctx);
  return bad(request, ctx, "bad_request");
}, { needsCloud: false });

const run = async (request) => handle(request, await defaultCtx());
export const GET = run, POST = run, OPTIONS = run;
