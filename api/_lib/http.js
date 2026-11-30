// Request/response helpers for the cloud-save functions (docs/team/22 sections 6.1-6.3).
// Handlers are plain `(request, ctx) => Response`, so tests call them without a server.
export const MAX_BODY_BYTES = 64 * 1024;
// Android WebView origin (assumption A5, checked): android/.../MainActivity.java serves the bundled assets
// from https://appassets.ringsort.local, so that is the Origin of the WebView page. `file://` is not used.
export const ANDROID_ORIGIN = "https://appassets.ringsort.local";

export function allowedOrigin(request, env) {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  let host;
  try { host = new URL(origin).host; } catch { return null; }
  const own = request.headers.get("host") ?? new URL(request.url).host;
  const list = String(env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return host === own || origin === ANDROID_ORIGIN || list.includes(origin) ? origin : null;
}

function corsHeaders(request, env) {
  const h = { Vary: "Origin" };
  const origin = allowedOrigin(request, env);
  if (origin) {
    h["Access-Control-Allow-Origin"] = origin;            // the exact origin, never *
    h["Access-Control-Allow-Headers"] = "authorization, content-type";
    h["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
    h["Access-Control-Max-Age"] = "600";
  }
  return h;
}

export function reply(request, ctx, status, body, extra = {}) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders(request, ctx.env), ...extra }
  });
}
export const fail = (request, ctx, status, error, extra) => reply(request, ctx, status, { error }, extra);

// Parses a JSON object body: JSON content type only, at most 64 KB. Returns {body} or {response}.
export async function readJson(request, ctx) {
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { response: fail(request, ctx, 415, "unsupported_media_type") };
  const declared = Number(request.headers.get("content-length"));
  if (declared > MAX_BODY_BYTES) return { response: fail(request, ctx, 413, "too_large") };
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.length > MAX_BODY_BYTES) return { response: fail(request, ctx, 413, "too_large") };
  try {
    const body = JSON.parse(new TextDecoder().decode(buf));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return { body };
  } catch {
    return { response: fail(request, ctx, 400, "bad_request") };
  }
}

// Client IP (6.3): first value of x-forwarded-for, else x-real-ip, else null. No other header is trusted.
export function clientIp(request) {
  const xff = (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  return xff || (request.headers.get("x-real-ip") ?? "").trim() || null;
}

// Wraps a handler: CORS preflight, release flag, uniform 500 without details (no secret, IP or token in any message).
export function route(handler, { needsCloud = true } = {}) {
  return async (request, ctx) => {
    if (request.method === "OPTIONS") return reply(request, ctx, 204, null);
    if (needsCloud && String(ctx.env.CLOUD_SAVE ?? "").toLowerCase() !== "true") return fail(request, ctx, 503, "cloud_save_off");
    if (needsCloud && !ctx.env.GUEST_TOKEN_SECRET) return fail(request, ctx, 503, "not_configured");
    try {
      return await handler(request, ctx);
    } catch {
      return fail(request, ctx, 500, "server_error");
    }
  };
}

// jsonb values arrive parsed from Neon; the psql test adapter delivers objects as text. A bare uuid string stays a string.
export const jsonCell = (v) => (typeof v === "string" && /^[[{]/.test(v) ? JSON.parse(v) : v);
// Every runtime query selects ONE column named r, so adapters stay trivial.
export async function one(db, sql, params) {
  const rows = await db.query(sql, params);
  return rows.length ? jsonCell(rows[0].r) : null;
}
