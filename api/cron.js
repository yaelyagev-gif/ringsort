// GET /api/cron: daily retention cleanup (docs/team/22 section 5). Vercel sends `Authorization: Bearer <CRON_SECRET>`.
// Cleans both schemas, because Vercel runs crons in Production only; a schema that does not exist yet is skipped.
import { reply, fail, route, one } from "./_lib/http.js";
import { defaultCtx } from "./_lib/ctx.js";
import { safeEqual } from "./_lib/token.js";

export const CRON_SCHEMAS = ["rs_prod", "rs_preview"];       // fixed allowlist, never rs_test, never request data
export const NO_DATA_DAYS = 30, STALE_DAYS = 365, RATE_HITS_DAYS = 2;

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
  rateHits: `with d as (delete from {{schema}}.rate_hits where window_start < to_timestamp($1) returning 1) select to_jsonb(count(*)) as r from d`
};

export async function cleanup(ctx, schemas = ctx.cronSchemas ?? CRON_SCHEMAS) {
  const nowS = Math.floor(ctx.now() / 1000);
  const out = {};
  for (const schema of schemas) {
    const db = ctx.dbFor(schema);
    if (!(await one(db, `select to_jsonb(to_regclass('{{schema}}.users') is not null) as r`, []))) { out[schema] = "skipped"; continue; }
    out[schema] = {
      noData: Number(await one(db, SQL.noData, [nowS - NO_DATA_DAYS * 86400])),
      stale: Number(await one(db, SQL.stale, [nowS - STALE_DAYS * 86400])),
      rateHits: Number(await one(db, SQL.rateHits, [nowS - RATE_HITS_DAYS * 86400]))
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
