// DELETE /api/account  { confirm: "DELETE" }  -> deletes this guest's cloud data and every row merged into it
import { makeHandle } from "./_lib/account-wire.js";
import { handleAccount } from "./_lib/account-core.js";
import { defaultCtx } from "./_lib/ctx.js";

export const handle = makeHandle(handleAccount, { allow: ["DELETE"], jsonBody: ["DELETE"] });

const run = async (request) => handle(request, await defaultCtx());
export const DELETE = run, OPTIONS = run;
