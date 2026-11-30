// Recovery code helpers (docs/team/22 section 2). The code is a bearer secret: only sha256(code) is stored.

// 32 symbols: digits and letters without I, L, O, U.
export const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 16;

// Rejection sampling for any alphabet length: bytes >= 256 - (256 % n) are discarded (none for 32 symbols).
// randomBytes(n) -> Uint8Array of n bytes; the default is crypto.getRandomValues.
export function generateCode(randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n)), alphabet = ALPHABET, length = CODE_LENGTH) {
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b >= limit) continue;
      out += alphabet[b % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}

// K7QM-4TXD-9WBR-2HNP
export const formatCode = (code) => code.match(/.{1,4}/g).join("-");

// Typed input -> the 16 canonical symbols, or null. Uppercase, drop spaces and hyphens, O->0, I->1, L->1; U is rejected.
export function normalizeCode(input) {
  if (typeof input !== "string" || input.length > 64) return null;
  const s = input.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0").replaceAll("I", "1").replaceAll("L", "1");
  if (s.length !== CODE_LENGTH) return null;
  for (const ch of s) if (!ALPHABET.includes(ch)) return null;
  return s;
}

export async function hashCode(canonical) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
