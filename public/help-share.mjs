// Ring Sort "Ask a friend", sender side helpers (docs/team/24, 5.5 and 5.8). No DOM: everything is injected, so tests use fakes.
import { HELP } from "./economy.mjs";
import { move } from "./rules.mjs";

export const SENT_KEY = "candle-sort-help-sent-v1";   // boards of the requests this device made (for Watch); never synced

// The link always uses the PUBLIC web origin: inside the Android app location.origin is appassets.ringsort.local.
export const publicOrigin = (metaContent, locationOrigin) => String(metaContent || locationOrigin || "").replace(/\/+$/, "");
export const helpLink = (origin, id) => `${origin}/h/${id}`;
export const helpText = (level) => `Can you finish Level ${level}? Ring Sort`;   // no name, player id or coin amount

// env: { native?: { share(text, url) }, nav?: navigator-like { share, canShare, clipboard } }
// -> "native" | "shared" | "cancelled" | "copied" | "select" (nothing could copy: the UI selects the link in its input)
export async function shareHelp({ id, level, origin, env = {} }) {
  const url = helpLink(origin, id);
  const text = helpText(level);
  if (env.native?.share) { try { env.native.share(text, url); return "native"; } catch { /* fall through to copy */ } }
  const nav = env.nav;
  if (nav?.share && (!nav.canShare || nav.canShare({ text, url }))) {
    try { await nav.share({ title: "Ring Sort", text, url }); return "shared"; }
    catch (e) { if (e?.name === "AbortError") return "cancelled"; }   // cancelling is not an error
  }
  return copyHelp(url, nav);
}
export async function copyHelp(url, nav) {
  try { if (nav?.clipboard?.writeText) { await nav.clipboard.writeText(url); return "copied"; } } catch { /* no permission */ }
  return "select";
}

// Friendly text for a failed create. Never shows a code. `res` = { status, json, offline } from sync.api().
export function createMessage(res) {
  const code = res?.json?.error;
  const n = HELP.MAX_OPEN;
  const rest = " Rewind and Restart are still here.";
  if (res?.offline || !res?.status) return "Couldn't create the link. Try again.";
  if (res.status === 429 && !code?.startsWith("help_")) return "Too many tries. Please wait a little and try again.";
  switch (code) {
    case "help_level_limit": return "You already asked a friend about this level today." + rest;
    case "help_day_limit": return "You have used today's friend requests. Try again tomorrow." + rest;
    case "help_open_limit": return `You have ${n} open requests. Wait for a friend or for one to expire.` + rest;
    case "level_too_early": return `Ask a friend opens at level ${HELP.MIN_LEVEL}.`;
    case "level_not_reached": return "That level isn't open on your account yet." + rest;
    case "not_solvable": return "A friend can't finish this board either. Go back with Rewind or Restart.";
    case "help_disabled": return "Ask a friend is resting right now." + rest;
    default: return "Couldn't create the link. Try again.";
  }
}

// ---- boards of the requests this device made, so Watch can replay a friend's solution ----
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export function loadSent(storage) {
  try { const v = JSON.parse(storage.getItem(SENT_KEY)); return isObj(v) ? v : {}; } catch { return {}; }
}
export function rememberSent(storage, id, level, board, now = Date.now()) {
  const all = loadSent(storage);
  all[id] = { level, board, at: now };
  const keep = Object.entries(all).sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0)).slice(0, 10);   // HELP.MAX_OPEN is far below this
  try { storage.setItem(SENT_KEY, JSON.stringify(Object.fromEntries(keep))); } catch { /* ignore */ }
}
// The boards after each move of a friend's solution, or null when it does not replay on the shared board.
export function replaySolution(board, moves) {
  if (!Array.isArray(board) || !Array.isArray(moves) || !moves.length || moves.length > 200) return null;
  const steps = [board];
  for (const m of moves) {
    if (!Array.isArray(m) || m.length !== 2) return null;
    const next = move(steps[steps.length - 1], m[0], m[1]);
    if (!next) return null;
    steps.push(next);
  }
  return steps;
}
// Which of my requests belongs to this stuck level and is solved: { id, voucher } or null. A voucher exists only with the rewards flag on.
export function friendSolved(requests, level) {
  const row = (Array.isArray(requests) ? requests : []).find((r) => isObj(r) && r.level === level && r.status === "solved");
  return row ? { id: row.id, solution: row.solution ?? null, voucher: row.paidVoucher === true && !row.voucherUsedAt } : null;
}
