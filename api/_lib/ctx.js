// Default runtime context for the functions: env, clock, database, shared game modules.
// Tests build their own ctx ({env, now, db, dbFor, shared}) and never reach this file.
import { readFileSync } from "node:fs";
import { createDb, schemaFor } from "./db.js";

// public/ and content/ sit two levels above api/_lib in the ringsort repo (and three above in the Candle Sort project's web/ folder).
// vercel.json includeFiles ships them with the functions.
let shared;
export async function loadShared() {
  if (shared) return shared;
  const roots = ["../../", "../../../"].map((r) => new URL(r, import.meta.url));
  let base;
  for (const r of roots) { try { readFileSync(new URL("public/economy.mjs", r)); base = r; break; } catch { /* try next */ } }
  if (!base) throw new Error("shared game modules not found");
  const [eco, stars, rules] = await Promise.all(["economy", "stars", "rules"].map((n) => import(new URL(`public/${n}.mjs`, base).href)));
  const levels = JSON.parse(readFileSync(new URL("content/levels.json", base), "utf8"));
  shared = { eco, stars, rules, levels };
  return shared;
}

export async function defaultCtx() {
  const env = process.env;
  const url = env.DATABASE_URL;
  const dbFor = (schema) => createDb({ url, schema });
  return { env, now: () => Date.now(), dbFor, db: url ? dbFor(schemaFor(env.VERCEL_ENV)) : null, shared: await loadShared() };
}
