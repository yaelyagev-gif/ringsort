// Bridge between public/economy.mjs (the only place with numbers) and the SQL functions.
// The economy module is passed in, so this file has no import path that differs between
// the Candle Sort project (web/) and the ringsort repo (root).

// p_rules for apply_sync / merge_users.
export function buildRules(eco) {
  return eco.sqlRules();
}

// The API reply shows a clamped wallet; the stored wallet stays raw (a merge re-price may need the raw value).
export function displayWallet(raw, eco) {
  const { COIN_CAP, TOKEN_CAP } = eco;
  const clamp = (v, cap) => Math.min(cap, Math.max(0, Number(v) || 0));
  return { coins: clamp(raw?.coins, COIN_CAP), hints: clamp(raw?.hints, TOKEN_CAP), pegs: clamp(raw?.pegs, TOKEN_CAP) };
}
