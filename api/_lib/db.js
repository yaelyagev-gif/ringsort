// Database helpers shared by the migration runner and the API functions (docs/team/22 sections 3.1, 6.1).
// Runtime queries use Neon's SQL-over-HTTP endpoint through fetch: no driver, no runtime dependency.

// The schema comes from this fixed allowlist, never from request data.
export const SCHEMAS = Object.freeze(["rs_prod", "rs_preview", "rs_test"]);

// VERCEL_ENV "production" -> rs_prod, anything else -> rs_preview. rs_test is only chosen by name in tests.
export function schemaFor(vercelEnv) {
  return vercelEnv === "production" ? "rs_prod" : "rs_preview";
}

export function assertSchema(name) {
  if (!SCHEMAS.includes(name)) throw new Error("schema is not allowed");
  return name;
}

// Replaces every {{schema}} placeholder with an allowlisted identifier.
export function withSchema(sql, schema) {
  assertSchema(schema);
  return sql.replaceAll("{{schema}}", schema);
}

// createDb({ url, schema, fetch }) -> { query(sql, params) -> rows[] }.
// POST https://<host>/sql with the full connection string in the Neon-Connection-String header.
// The connection string is a secret: it never appears in an error message.
export function createDb({ url, schema, fetch: fetchFn = globalThis.fetch }) {
  if (!url) throw new Error("database url is missing");
  assertSchema(schema);
  let host;
  try { host = new URL(url).host; } catch { throw new Error("database url is not a valid URL"); }
  return {
    async query(sql, params = []) {
      let res;
      try {
        res = await fetchFn(`https://${host}/sql`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Neon-Connection-String": url },
          body: JSON.stringify({ query: withSchema(sql, schema), params })
        });
      } catch {
        throw new Error("database request failed");
      }
      if (!res.ok) throw new Error(`database error (HTTP ${res.status})`);
      const body = await res.json();
      return body.rows ?? [];
    }
  };
}
