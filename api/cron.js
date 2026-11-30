// GET /api/cron: daily retention cleanup (docs/team/22 section 5). Vercel sends `Authorization: Bearer <CRON_SECRET>`.
// Cleans both schemas, because Vercel runs crons in Production only; a schema that does not exist yet is skipped.
import { reply, fail, route, one } from "./_lib/http.js";
import { defaultCtx } from "./_lib/ctx.js";
import { safeEqual } from "./_lib/token.js";

export const CRON_SCHEMAS = ["rs_prod", "rs_preview"];       // fixed allowlist, never rs_test, never request data
export const NO_DATA_DAYS = 30, STALE_DAYS = 365, RATE_HITS_DAYS = 2;
export const HELP_IP_DAYS = 2, HELP_GONE_DAYS = 1, HELP_USED_DAYS = 7, HELP_UNSPENT_DAYS = 365;

// {{schema}} is replaced by the db helper from the allowlist. $1 = cutoff in epoch seconds.
const SQL = {
  noData: `with d as (delete from {{schema}}.users u
      where u.clerk_user_id is null and u.last_seen < to_timestamp($1)
        and not exists (select 1 from {{schema}}.progress p where p.user_id = u.id)
        and not exists (select 1 from {{schema}}.wallet_ledger l where l.user_id = u.id)
        and not exists (select 1 from {{schema}}.users m where m.merged_into = u.id)
      returning 1) select to_jsonb(count(*)) as r from d`,
  stale: `with d as (delete from {{schema}}.users u
      where u.clerk_user_id is null and u.last_seen < to_timestamp($1) returning 1) select to_jsonb(count(*)) as r from d`,
  // docs/team/24 5.9: (1) mark expired, (2) drop IP hashes after 2 days, (3) open/expired/unrewarded rows 1 day after expiry,
  // (4) used vouchers 7 days after use, (5) unspent vouchers 365 days after the solve. $1 = now in epoch seconds.
  helpExpire: `with d as (update {{schema}}.help_requests set status = 'expired'
      where status = 'open' and expires_at < to_timestamp($1) returning 1) select to_jsonb(count(*)) as r from d`,
  helpIp: `with d as (update {{schema}}.help_requests set sender_ip_hash = null, helper_ip_hash = null
      where created_at < to_timestamp($1) and (sender_ip_hash is not null or helper_ip_hash is not null) returning 1) select to_jsonb(count(*)) as r from d`,
  helpGone: `with d as (delete from {{schema}}.help_requests
      where expires_at < to_timestamp($1) and (status in ('open', 'expired', 'revoked') or (status = 'solved' and not paid_voucher)) returning 1)
      select to_jsonb(count(*)) as r from d`,
  helpUsed: `with d as (delete from {{schema}}.help_requests where status = 'solved' and voucher_used_at < to_timestamp($1) returning 1)
      select to_jsonb(count(*)) as r from d`,
  helpUnspent: `with d as (delete from {{schema}}.help_requests
      where status = 'solved' and paid_voucher and voucher_used_at is null and solved_at < to_timestamp($1) returning 1)
      select to_jsonb(count(*)) as r from d`,
  rateHits: `with d as (delete from {{schema}}.rate_hits where window_start < to_timestamp($1) returning 1) select to_jsonb(count(*)) as r from d`
};

async function cleanHelp(db, nowS) {
  if (!(await one(db, `select to_jsonb(to_regclass('{{schema}}.help_requests') is not null) as r`, []))) return "skipped";
  const day = 86400;
  return {
    expired: Number(await one(db, SQL.helpExpire, [nowS])),
    ipHashes: Number(await one(db, SQL.helpIp, [nowS - HELP_IP_DAYS * day])),
    gone: Number(await one(db, SQL.helpGone, [nowS - HELP_GONE_DAYS * day])),
    used: Number(await one(db, SQL.helpUsed, [nowS - HELP_USED_DAYS * day])),
    unspent: Number(await one(db, SQL.helpUnspent, [nowS - HELP_UNSPENT_DAYS * day]))
  };
}

export async function cleanup(ctx, schemas = ctx.cronSchemas ?? CRON_SCHEMAS) {
  const nowS = Math.floor(ctx.now() / 1000);
  const out = {};
  for (const schema of schemas) {
    const db = ctx.dbFor(schema);
    if (!(await one(db, `select to_jsonb(to_regclass('{{schema}}.users') is not null) as r`, []))) { out[schema] = "skipped"; continue; }
    out[schema] = {
      noData: Number(await one(db, SQL.noData, [nowS - NO_DATA_DAYS * 86400])),
      stale: Number(await one(db, SQL.stale, [nowS - STALE_DAYS * 86400])),
      rateHits: Number(await one(db, SQL.rateHits, [nowS - RATE_HITS_DAYS * 86400])),
      help: await cleanHelp(db, nowS)
    };
  }
  return out;
}

export const handle = route(async (request, ctx) => {
  if (request.method !== "GET") return fail(request, ctx, 405, "method_not_allowed", { Allow: "GET, OPTIONS" });
  const secret = ctx.env.CRON_SECRET;
  const header = request.headers.get("authorization") ?? "";
  if (!secret || !header || !(await safeEqual(header, `Bearer ${secret}`))) return fail(request, ctx, 401, "unauthorized");
  return reply(request, ctx, 200, { ok: true, cleaned: await cleanup(ctx) });
}, { needsCloud: false });

const run = async (request) => handle(request, await defaultCtx());
export const GET = run, OPTIONS = run;
