// POST /api/recover  { code, deviceId }  -> merge this guest into the recovered user, new token, resetCursor
// PUT  /api/recover                       -> a new recovery code, returned once
import { makeHandle } from "./_lib/account-wire.js";
import { handleRecover } from "./_lib/account-core.js";
import { defaultCtx } from "./_lib/ctx.js";

export const handle = makeHandle(handleRecover, { allow: ["POST", "PUT"], jsonBody: ["POST"] });

const run = async (request) => handle(request, await defaultCtx());
export const POST = run, PUT = run, OPTIONS = run;
