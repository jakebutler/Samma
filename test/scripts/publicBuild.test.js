const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");

const root = resolve(__dirname, "../..");

test("an offline private font lookup falls back only for optional builds", () => {
  for (const required of ["0", "1"]) {
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
        global.fetch = async () => { throw new Error("offline"); };
        process.argv.push("download-brand-fonts.js", "--force");
        require("./scripts/download-brand-fonts.js");
      `,
      ],
      {
        cwd: root,
        env: { ...process.env, GH_TOKEN: "fixture", BRAND_FONTS_REQUIRED: required },
        encoding: "utf8",
      }
    );
    assert.equal(result.status, Number(required), result.stderr);
    assert.match(result.stdout + result.stderr, /Cannot read OpenWhispr\/brand-assets/);
    assert.equal(result.stdout.includes("bundled font"), required === "0");
  }
});

test("both desktop workflows package optional OAuth relay overrides", () => {
  for (const workflow of ["build-and-notarize", "release"]) {
    const yaml = readFileSync(resolve(root, ".github/workflows", workflow + ".yml"), "utf8");
    for (const name of ["SLACK_OAUTH_REDIRECT_URI", "LINEAR_OAUTH_REDIRECT_URI"]) {
      assert.ok(yaml.includes(name + ": ${{ vars." + name + " }}"), workflow);
      assert.ok(yaml.includes('echo "' + name + "=$" + name + '" >> .env'), workflow);
    }
  }
});
