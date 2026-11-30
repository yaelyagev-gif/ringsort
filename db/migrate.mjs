// Migration runner (docs/team/22 section 3.1). Run: node db/migrate.mjs  (Vercel build, or by hand).
// Reads ONLY DATABASE_URL_UNPOOLED (advisory locks need a session). Missing -> prints "skipped", exit 0.
// Schema: VERCEL_ENV "production" -> rs_prod, otherwise rs_preview. Never taken from input.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertSchema, schemaFor, withSchema } from "../api/_lib/db.js";

export const LOCK_KEY = 482216001;   // arbitrary constant: one migration run at a time
const DIR = fileURLToPath(new URL("./migrations/", import.meta.url));
const sha = (text) => createHash("sha256").update(text).digest("hex");
const lit = (text) => "'" + String(text).replaceAll("'", "''") + "'";   // names and hashes only, never user input

// migrate({ connect, schema, dir, log }): connect() -> client { query(text), release() } (a Pool client).
// Each step goes out as ONE multi-statement query, so begin..commit is a single transaction on one session.
export async function migrate({ connect, schema, dir = DIR, log = console.log }) {
  assertSchema(schema);
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const client = await connect();
  try {
    // bootstrap under the lock so two runners cannot race on create schema
    await client.query(
      `begin; select pg_advisory_xact_lock(${LOCK_KEY});
       create schema if not exists ${schema};
       create table if not exists ${schema}.schema_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now());
       commit;`);
    const { rows } = await client.query(`select name, checksum from ${schema}.schema_migrations`);
    const done = new Map(rows.map((r) => [r.name, r.checksum]));
    let applied = 0;
    for (const file of files) {
      const text = readFileSync(dir + file, "utf8");
      const checksum = sha(text);
      if (done.has(file)) {
        if (done.get(file) !== checksum) throw new Error(`checksum mismatch: ${file} was changed after it was applied (add a new migration instead)`);
        continue;
      }
      await client.query(
        `begin; select pg_advisory_xact_lock(${LOCK_KEY});
         ${withSchema(text, schema)}
         ;
         insert into ${schema}.schema_migrations (name, checksum) values (${lit(file)}, ${lit(checksum)}) on conflict (name) do nothing;
         commit;`);
      applied++;
      log(`applied ${file}`);
    }
    log(`migrations: ${applied} applied, ${files.length - applied} already up to date (schema ${schema})`);
    return { applied, total: files.length };
  } catch (err) {
    try { await client.query("rollback"); } catch { /* connection may be gone */ }
    throw err;
  } finally {
    client.release?.();
  }
}

async function main(env = process.env) {
  const url = env.DATABASE_URL_UNPOOLED;
  if (!url) { console.log("migrate: skipped (DATABASE_URL_UNPOOLED is not set)"); return; }
  const { Pool, neonConfig } = await import("@neondatabase/serverless");
  if (typeof WebSocket !== "undefined") neonConfig.webSocketConstructor = WebSocket;   // Node 22+ global
  const pool = new Pool({ connectionString: url });
  try {
    await migrate({ connect: () => pool.connect(), schema: schemaFor(env.VERCEL_ENV) });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error("migrate failed:", err.message); process.exit(1); });
}
