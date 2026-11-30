// Ask a friend: shared helpers for api/help.js (docs/team/24 sections 5.3-5.6). No amount lives here; constants come from economy.mjs.
import { getRandomValues } from "node:crypto";

export const HELP_ID = /^[1-9A-HJ-NP-Za-km-z]{8}$/;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const MAX_MOVES = 200;
const flag = (v) => String(v ?? "").toLowerCase() === "true";

// Help needs CLOUD_SAVE and, for create, HELP_ENABLED (default off). Rewards have their own switch.
export const cloudOn = (env) => flag(env.CLOUD_SAVE) && Boolean(env.GUEST_TOKEN_SECRET);
export const helpEnabled = (env) => flag(env.CLOUD_SAVE) && flag(env.HELP_ENABLED);
export const rewardsEnabled = (env) => flag(env.HELP_REWARDS_ENABLED);

// 8 random base-58 characters (about 47 bits). Rejection sampling keeps every character equally likely.
export function newHelpId() {
  let out = "";
  const bytes = new Uint8Array(32);
  while (out.length < 8) {
    getRandomValues(bytes);
    for (const b of bytes) { if (b < 232 && out.length < 8) out += B58[b % 58]; }   // 232 = 4 x 58
  }
  return out;
}

// p_rules for the help functions: the economy rules (with the help block) plus the rewards switch.
export const helpRulesFor = (ctx) => ({ ...ctx.shared.eco.sqlRules(), helpRewardsEnabled: rewardsEnabled(ctx.env) });

const colorsOf = (board) => [...new Set(board.flat())].sort().join(",");

// -> null when the shared board is acceptable for this level (5.4): valid, same colours, the level's peg count or one more.
export function checkBoard(board, level, rules) {
  if (rules.validateBoard(board, { allowSolved: false, maxPegs: 9 })) return "bad_board";
  if (colorsOf(board) !== colorsOf(level.board)) return "bad_board";
  const pegs = level.board.length;
  if (board.length !== pegs && board.length !== pegs + 1) return "bad_board";
  return null;
}

// -> null, or "bad_board" when `wrong` is not null and not a legal [from, to] on the board.
export function checkWrong(wrong, board, rules) {
  if (wrong === null || wrong === undefined) return null;
  if (!Array.isArray(wrong) || wrong.length !== 2 || !wrong.every(Number.isInteger)) return "bad_board";
  return rules.move(board, wrong[0], wrong[1]) ? null : "bad_board";
}

// Replays the helper's moves (5.6). -> null when they win, else the error code.
export function replayMoves(board, moves, rules) {
  if (rules.validateBoard(board, { allowSolved: false, maxPegs: 9 })) return "bad_board";
  if (!Array.isArray(moves) || moves.length === 0 || moves.length > MAX_MOVES) return "bad_moves";
  let b = board;
  for (const m of moves) {
    if (!Array.isArray(m) || m.length !== 2 || !m.every(Number.isInteger)) return "bad_moves";
    b = rules.move(b, m[0], m[1]);
    if (!b) return "illegal_move";
  }
  return rules.solved(b) ? null : "not_solved";
}

// Error code -> HTTP status (5.4).
export const STATUS = {
  help_disabled: 503, level_too_early: 403, level_not_reached: 403, bad_board: 400, bad_request: 400, bad_moves: 400, not_solvable: 422,
  help_level_limit: 429, help_day_limit: 429, help_open_limit: 429, help_gone: 404, board_mismatch: 409,
  illegal_move: 422, not_solved: 422, self_help: 409, unknown_user: 401
};
