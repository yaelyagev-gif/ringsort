// Ring Sort "Ask a friend", helper side (docs/team/24, 5.5 and 6 AF-9). No DOM: everything is injected, so tests use fakes.
// The helper needs no sign-in. A help attempt never touches the helper's own save (game.mjs swaps in a throw-away copy).
import { HELP_ID } from "./economy.mjs";
import { move, validateBoard } from "./rules.mjs";

export const QUEUE_KEY = "candle-sort-help-v1";   // wins that still wait for the server; not candle-sort-sync-v1, so doc 22's outbox is untouched
export const QUEUE_MAX = 5;
export const QUEUE_DAYS = 14;
const DAY = 86400000;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// "/h/AbCdEfGh", "https://host/h/AbCdEfGh?x=1", or the bare id -> the id, or null
export function helpIdFrom(text) {
  const s = String(text ?? "").trim();
  const m = s.match(/(?:^|\/)h\/([^/?#\s]+)\/?(?:[?#].*)?$/);
  const id = m ? m[1] : s;
  return HELP_ID.test(id) ? id : null;
}

// What `get` told us. res = { ok, status, json, offline } from sync.helper(). Never carries a code to the screen.
//   { state: "ready", card: { id, level, board, wrong } } | { state: "gone" } | { state: "offline" }
export function readCard(res, id) {
  if (!res || res.offline || !res.status || res.status === 429 || (res.status >= 500 && res.json?.error !== "help_disabled")) return { state: "offline" };
  const j = res.json;
  if (!res.ok || !isObj(j)) return { state: "gone" };   // unknown, expired, solved, disabled, cloud save off: one friendly screen
  const board = j.board;
  if (!Number.isInteger(j.level) || j.level < 1 || !Array.isArray(board) || validateBoard(board, { maxPegs: 9 })) return { state: "gone" };
  let wrong = null;
  if (Array.isArray(j.wrong) && j.wrong.length === 2 && j.wrong.every(Number.isInteger) && move(board, j.wrong[0], j.wrong[1])) wrong = [j.wrong[0], j.wrong[1]];
  return { state: "ready", card: { id, level: j.level, board, wrong } };
}

// The answer to `solve` -> { kind: "ok" | "final" | "retry" | "nosession", coins, capped, code }
//   ok: recorded; final: the server will never accept this entry (help_gone, self_help, any 4xx, help_disabled); retry: offline, 5xx, 429, 401
export function classify(res) {
  if (res?.noSession) return { kind: "nosession" };
  if (!res || res.offline || !res.status) return { kind: "retry" };
  if (res.ok && res.json?.solved === true) {
    const coins = Number.isInteger(res.json.helperCoins) && res.json.helperCoins > 0 ? res.json.helperCoins : 0;
    return { kind: "ok", coins, capped: res.json.capped === true };
  }
  const code = typeof res.json?.error === "string" ? res.json.error : "";
  if (code === "help_disabled") return { kind: "final", code };
  if (res.status === 401 || res.status === 429 || res.status >= 500) return { kind: "retry" };
  return { kind: "final", code };
}

// Text for the result screen. `coins` always comes from the server answer, never from a constant here.
export function resultView(c) {
  if (c.kind === "ok") {
    if (c.coins > 0) return { title: "Thank you!", text: `Helped! +${c.coins} coins`, coins: c.coins };
    if (c.capped) return { title: "Thank you!", text: "Helped! (daily helper limit reached)", coins: 0 };
    return { title: "Thank you!", text: "Thanks, helped!", coins: 0 };
  }
  if (c.kind === "retry") return { title: "Nice!", text: "We'll tell your friend when you're back online.", coins: 0, waiting: true };
  if (c.code === "self_help") return { title: "Nice!", text: "That was your own link, so there is no reward this time.", coins: 0 };
  return { title: "Thanks!", text: "Thanks! Play Ring Sort", coins: 0 };
}

// ---- wins that wait for the network: one entry per request id, at most QUEUE_MAX, dropped after QUEUE_DAYS ----
export function loadQueue(storage, now = Date.now()) {
  let list = [];
  try { const v = JSON.parse(storage.getItem(QUEUE_KEY)); if (Array.isArray(v)) list = v; } catch { /* damaged: start empty */ }
  const seen = new Set();
  return list.filter((e) => isObj(e) && HELP_ID.test(e.id ?? "") && Array.isArray(e.board) && Array.isArray(e.moves) && Number.isFinite(e.at) &&
    now - e.at < QUEUE_DAYS * DAY && !seen.has(e.id) && seen.add(e.id)).slice(0, QUEUE_MAX);
}
function store(storage, list) { try { storage.setItem(QUEUE_KEY, JSON.stringify(list)); return true; } catch { return false; } }
export function enqueue(storage, entry, now = Date.now()) {
  const list = loadQueue(storage, now).filter((e) => e.id !== entry.id);
  list.push({ id: entry.id, board: entry.board, moves: entry.moves, at: entry.at ?? now });
  return store(storage, list.slice(-QUEUE_MAX));   // the oldest goes first when the queue is full
}
export function dropEntry(storage, id, now = Date.now()) {
  return store(storage, loadQueue(storage, now).filter((e) => e.id !== id));
}
export const queued = (storage, id, now = Date.now()) => loadQueue(storage, now).some((e) => e.id === id);

// Send one entry. `call(path, opts)` is sync.helper. Returns the classification; drops the entry on any final answer.
export async function sendEntry({ call, storage, entry, now = Date.now() }) {
  const res = await call("/api/help?op=solve", { method: "POST", body: { id: entry.id, board: entry.board, moves: entry.moves } });
  const c = classify(res);
  if (c.kind !== "retry") dropEntry(storage, entry.id, now);
  return c;
}
// Send everything that waits, oldest first, stopping at the first sign of no network. Returns the classifications.
export async function flushQueue({ call, storage, now = Date.now() }) {
  const out = [];
  for (const entry of loadQueue(storage, now)) {
    const c = await sendEntry({ call, storage, entry, now });
    out.push({ id: entry.id, ...c });
    if (c.kind === "retry") break;
  }
  return out;
}
