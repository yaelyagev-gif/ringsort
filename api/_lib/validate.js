// Hand-written validators (docs/team/22 section 6.4). Unknown fields are rejected (400); semantic problems
// (stars out of range, unknown level or item, purchase kind) are reported per event as `rejected`, not 400.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
export const MAX_PROOF_CHARS = 2000;
export const MAX_ARRAY = 100;
export const PLATFORMS = ["web", "android", "ios"];

export const HELP_USE_KEY = /^helpuse:[1-9A-HJ-NP-Za-km-z]{8}$/;
// Written by the server only (help_solve); a client sending them is a protocol error.
const SERVER_ONLY_KINDS = ["help_reward", "help_voucher"];

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
const isInt = (v) => Number.isInteger(v);
const isIso = (v) => typeof v === "string" && ISO.test(v) && !Number.isNaN(Date.parse(v));
export const isUuid = (v) => typeof v === "string" && UUID.test(v);

export function validateSession(b) {
  if (!isObj(b) || !onlyKeys(b, ["guestId", "deviceId", "platform"])) return null;
  if (!isUuid(b.guestId) || !isUuid(b.deviceId) || !PLATFORMS.includes(b.platform)) return null;
  return { guestId: b.guestId.toLowerCase(), deviceId: b.deviceId.toLowerCase(), platform: b.platform };
}

export const parseCursor = (v) => (v === undefined || v === null ? 0 : isInt(v) && v >= 0 ? v : null);

// Top-level fields of POST /api/sync. Economy v6 `lives_state` joins this list later (design kept open, not built).
const SYNC_KEYS = ["deviceId", "cursor", "progress", "ledger", "settings"];
const PROGRESS_KEYS = ["levelId", "stars", "bestMoves", "clearedAt"];
const EVENT_KEYS = ["kind", "key", "levelId", "stars", "item", "proof", "clientAt"];

// Structure only. Returns {value} or {error}.
export function validateSync(b) {
  if (!isObj(b) || !onlyKeys(b, SYNC_KEYS)) return { error: "unknown_field" };
  if (!isUuid(b.deviceId)) return { error: "device" };
  const cursor = parseCursor(b.cursor);
  if (cursor === null) return { error: "cursor" };
  const progress = b.progress ?? [], ledger = b.ledger ?? [];
  if (!Array.isArray(progress) || !Array.isArray(ledger) || progress.length > MAX_ARRAY || ledger.length > MAX_ARRAY) return { error: "arrays" };
  for (const p of progress) {
    if (!isObj(p) || !onlyKeys(p, PROGRESS_KEYS) || !isInt(p.levelId) || !isInt(p.stars)) return { error: "progress" };
    if (p.bestMoves != null && !isInt(p.bestMoves)) return { error: "progress" };
    if (p.clearedAt != null && !isIso(p.clearedAt)) return { error: "progress" };
  }
  for (const e of ledger) {
    if (!isObj(e) || !onlyKeys(e, EVENT_KEYS) || typeof e.kind !== "string" || typeof e.key !== "string" || e.key.length > 120) return { error: "ledger" };
    if (SERVER_ONLY_KINDS.includes(e.kind)) return { error: "ledger" };
    if (e.levelId != null && !isInt(e.levelId)) return { error: "ledger" };
    if (e.stars != null && !isInt(e.stars)) return { error: "ledger" };
    if (e.item != null && (typeof e.item !== "string" || e.item.length > 40)) return { error: "ledger" };
    if (e.clientAt != null && !isIso(e.clientAt)) return { error: "ledger" };
    if (e.proof != null && (typeof e.proof !== "string" || e.proof.length > MAX_PROOF_CHARS)) return { error: "proof" };
  }
  let settings = null;
  if (b.settings != null) {
    const s = b.settings;
    if (!isObj(s) || !onlyKeys(s, ["data", "updatedAt"]) || !isObj(s.data) || (s.updatedAt != null && !isIso(s.updatedAt))) return { error: "settings" };
    if (JSON.stringify(s.data).length > 2000) return { error: "settings" };
    settings = s;
  }
  return { value: { deviceId: b.deviceId.toLowerCase(), cursor, progress, ledger, settings } };
}

// Replays a proof (two base-36 characters per move: from-peg, to-peg) with the shared rules.
// -> stars derived by starsFor, or null when the proof is not a legal winning move list.
export function replayProof(proof, level, { rules, stars }) {
  if (proof.length % 2 !== 0 || !/^[0-9a-z]+$/.test(proof)) return null;
  let board = rules.cloneBoard(level.board);
  const moves = proof.length / 2;
  for (let i = 0; i < moves; i++) {
    board = rules.move(board, parseInt(proof[2 * i], 36), parseInt(proof[2 * i + 1], 36));
    if (!board) return null;
  }
  return rules.solved(board) ? stars.starsFor(moves, stars.parOf(level)) : null;
}

// Semantic pass: splits events into those sent to SQL and `rejected` entries decided here.
// shared: {eco, stars, rules, levels}
export function screen(v, shared) {
  const { eco, stars, rules, levels } = shared;
  const byId = new Map(levels.map((l) => [l.id, l]));
  const rejected = [], progress = [], ledger = [];
  for (const p of v.progress) {
    if (!byId.has(p.levelId) || p.stars < 1 || p.stars > 3 || (p.bestMoves != null && (p.bestMoves < 1 || p.bestMoves > 5000))) {
      rejected.push({ key: `progress:${p.levelId}`, reason: "invalid" }); continue;
    }
    progress.push({ levelId: p.levelId, stars: p.stars, bestMoves: p.bestMoves ?? null, ...(p.clearedAt ? { clearedAt: p.clearedAt } : {}) });
  }
  const levelKinds = ["attempt", "retro"], plainKinds = ["start", "chest", "gift", "pity", "buy", "use", "spend", "help_use"];
  for (const e of v.ledger) {
    const { kind, key } = e;
    if (![...levelKinds, ...plainKinds].includes(kind)) { rejected.push({ key, reason: "invalid" }); continue; }   // includes 'purchase' (6.6)
    if (levelKinds.includes(kind)) {
      const lv = byId.get(e.levelId);
      if (!lv || !(e.stars >= 1 && e.stars <= 3)) { rejected.push({ key, reason: "invalid" }); continue; }
      if (kind === "attempt" && e.proof && stars.parOf(lv) !== null) {
        const got = replayProof(e.proof, lv, { rules, stars });
        if (got === null || got < e.stars) { rejected.push({ key, reason: "bad_proof" }); continue; }
      }
    }
    if (kind === "help_use" && (!HELP_USE_KEY.test(key) || !byId.has(e.levelId) || e.item || e.stars != null || e.proof)) {
      rejected.push({ key, reason: "invalid" }); continue;      // levelId required, no item, no stars, no amount
    }
    if (["buy", "use", "spend"].includes(kind) && !Object.hasOwn(eco.ITEMS, e.item ?? "")) { rejected.push({ key, reason: "unknown_item" }); continue; }
    ledger.push({ kind, key, ...(e.levelId != null ? { levelId: e.levelId } : {}), ...(e.stars != null ? { stars: e.stars } : {}),
      ...(e.item ? { item: e.item } : {}), ...(e.clientAt ? { clientAt: e.clientAt } : {}) });
  }
  return { batch: { cursor: v.cursor, progress, ledger, ...(v.settings ? { settings: v.settings } : {}) }, rejected };
}
