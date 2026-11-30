// P1-D request logic for /api/recover and /api/account, free of HTTP and of any driver so tests can inject everything.
// deps: { db:{query}, rules (economy.sqlRules()), verify(token)->claims|null, sign(userId, deviceId)->{token,exp},
//         limit(bucket, spec)->Promise<null | waitSeconds> counts one hit (ratelimit.js hit); peek(bucket, spec) looks only }
// req:  { method, token, body, ip:{recover, recoverDay} }   (the two IP buckets, made by the HTTP layer from ipBucket)
// -> { status, body }. Messages never say why a code failed.
import { LIMITS } from "./ratelimit.js";
import { generateCode, formatCode, normalizeCode, hashCode } from "./recovery.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BAD = { status: 400, body: { error: "invalid_code", message: "That code did not work." } };
const later = (wait) => ({ status: 429, body: { error: "rate_limited", message: "Try again later." }, retryAfter: wait });
const DENIED = { status: 401, body: { error: "unauthorized" } };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The row the token resolves to (a merged-away row resolves to the row it was merged into), or null.
async function resolveUser(deps, claims) {
  if (!claims || typeof claims.sub !== "string" || !UUID.test(claims.sub)) return null;
  const rows = await deps.db.query("select coalesce(merged_into, id) as id from {{schema}}.users where id = $1::uuid", [claims.sub]);
  return rows[0]?.id ?? null;
}

export async function handleRecover(deps, req) {
  const claims = req.token ? await deps.verify(req.token) : null;
  if (!claims) return DENIED;
  const me = await resolveUser(deps, claims);
  if (!me) return DENIED;

  if (req.method === "PUT") {   // a new code, shown once; the old one stops working
    const wait = await deps.limit(`recover_put:user:${me}`, LIMITS.recover_put);
    if (wait) return later(wait);
    const code = generateCode();
    const rows = await deps.db.query("update {{schema}}.users set recovery_hash = $2 where id = $1::uuid returning id", [me, await hashCode(code)]);
    if (!rows.length) return DENIED;
    return { status: 200, body: { code: formatCode(code) } };
  }
  if (req.method !== "POST") return { status: 405, body: { error: "method" } };

  const b = req.body;
  if (!isObj(b) || typeof b.deviceId !== "string" || !UUID.test(b.deviceId) || Object.keys(b).some((k) => k !== "code" && k !== "deviceId")) {
    return { status: 400, body: { error: "bad_request" } };
  }
  const devBucket = `recover_fail:dev:${b.deviceId.toLowerCase()}`;
  const waits = [await deps.limit(req.ip.recover, LIMITS.recover), await deps.limit(req.ip.recoverDay, LIMITS.recover_day), await deps.peek(devBucket, LIMITS.recover_dev)];
  const wait = Math.max(0, ...waits.filter(Boolean));   // the device bucket only looks: locked once 10 failures are counted
  if (wait) return later(wait);
  const fail = async () => { await deps.limit(devBucket, LIMITS.recover_dev); return BAD; };

  const canonical = normalizeCode(b.code);
  if (!canonical) return fail();
  const found = await deps.db.query("select id from {{schema}}.users where recovery_hash = $1 and merged_into is null", [await hashCode(canonical)]);
  if (!found.length) return fail();
  const into = found[0].id;

  let finalId = into;
  if (into !== me) {
    const rows = await deps.db.query("select {{schema}}.merge_users($1::uuid, $2::uuid, $3::jsonb) as r", [me, into, JSON.stringify(deps.rules)]);
    const r = typeof rows[0]?.r === "string" ? JSON.parse(rows[0].r) : rows[0]?.r;
    finalId = r?.into ?? into;
  }
  const { token, exp } = await deps.sign(finalId, b.deviceId);
  return { status: 200, body: { token, exp, userId: finalId, resetCursor: true } };
}

export async function handleAccount(deps, req) {
  if (req.method !== "DELETE") return { status: 405, body: { error: "method" } };
  const claims = req.token ? await deps.verify(req.token) : null;
  if (!claims || typeof claims.sub !== "string" || !UUID.test(claims.sub)) return DENIED;
  if (!isObj(req.body) || req.body.confirm !== "DELETE" || Object.keys(req.body).length !== 1) return { status: 400, body: { error: "bad_request" } };
  const wait = await deps.limit(`account:user:${claims.sub}`, LIMITS.account);
  if (wait) return later(wait);
  // the final row of the chain; every row merged into it goes with it (merged_into cascades)
  await deps.db.query(
    "delete from {{schema}}.users where id = (select coalesce(merged_into, id) from {{schema}}.users where id = $1::uuid)", [claims.sub]);
  return { status: 200, body: { deleted: true } };
}
