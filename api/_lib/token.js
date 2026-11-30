// Guest tokens: compact HS256 (header.payload.signature) with WebCrypto only (docs/team/22 section 6.2).
// The secret comes from env; no value is written here. Tokens are never logged.
const enc = new TextEncoder();
const dec = new TextDecoder();

export const TOKEN_TTL_S = 180 * 86400;          // 180 days
export const REFRESH_AFTER_S = 30 * 86400;       // /api/session re-issues once older than 30 days
export const EXPIRED_GRACE_S = 365 * 86400;      // /api/session accepts an expired token by at most 365 days

const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64u = (s) => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("bad base64url");
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const hmacKey = (secret, usage) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usage);
const HEADER = b64u(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));

export async function signToken({ sub, did, nowS, ttlS = TOKEN_TTL_S }, secret) {
  if (!secret) throw new Error("token secret is missing");
  const payload = b64u(enc.encode(JSON.stringify({ sub, typ: "guest", did, iat: nowS, exp: nowS + ttlS })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), enc.encode(`${HEADER}.${payload}`));
  return { token: `${HEADER}.${payload}.${b64u(sig)}`, exp: nowS + ttlS };
}

// -> { payload, expired } or null. secrets: [current, previous?]; graceS: how long past exp is still returned (expired:true).
export async function verifyToken(token, { secrets, nowS, graceS = 0 }) {
  try {
    if (typeof token !== "string" || token.length > 2000) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(dec.decode(unb64u(parts[0])));
    if (header?.alg !== "HS256") return null;                       // rejects alg:none and anything else
    const sig = unb64u(parts[2]);
    let ok = false;
    for (const secret of secrets.filter(Boolean)) {
      const key = await hmacKey(secret, ["verify"]);
      if (await crypto.subtle.verify("HMAC", key, sig, enc.encode(`${parts[0]}.${parts[1]}`))) { ok = true; break; }
    }
    if (!ok) return null;
    const p = JSON.parse(dec.decode(unb64u(parts[1])));
    if (p?.typ !== "guest" || typeof p.sub !== "string" || !Number.isFinite(p.exp) || !Number.isFinite(p.iat)) return null;
    const expired = nowS >= p.exp;
    if (expired && nowS - p.exp > graceS) return null;
    return { payload: p, expired };
  } catch {
    return null;
  }
}

export const bearer = (request) => {
  const m = /^Bearer ([A-Za-z0-9._-]+)$/.exec(request.headers.get("authorization") ?? "");
  return m ? m[1] : null;
};

// Constant-time string equality (both sides are MACed first, so length does not leak).
export async function safeEqual(a, b) {
  const key = await hmacKey("compare", ["sign"]);
  const [x, y] = await Promise.all([crypto.subtle.sign("HMAC", key, enc.encode(String(a))), crypto.subtle.sign("HMAC", key, enc.encode(String(b)))]);
  const [u, v] = [new Uint8Array(x), new Uint8Array(y)];
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

// First 32 hex chars of HMAC-SHA256(GUEST_TOKEN_SECRET, "<domain>:" + value): the only form in which an IP, guestId or token subject reaches rate_hits.
export async function keyedHash(secret, domain, value) {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), enc.encode(`${domain}:${value}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
