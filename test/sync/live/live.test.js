const test = require("node:test");
const { verify } = require("../../../scripts/sync-dev-verify");
test("real Supabase sync verification", { skip: process.env.SAMMA_SYNC_LIVE !== "1", timeout: 120000 }, verify);
