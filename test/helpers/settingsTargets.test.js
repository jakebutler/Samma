const assert = require("node:assert/strict");
const test = require("node:test");

test("agent settings targets exclude retired billing destinations", async () => {
  const { isSettingsTarget } = await import("../../src/helpers/settingsTargets.js");
  assert.equal(isSettingsTarget("llms"), true);
  assert.equal(isSettingsTarget("plansBilling"), false);
  assert.equal(isSettingsTarget("plansBilling:workspace:example"), false);
});
