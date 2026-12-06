const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const {
  createRendererServer,
  installBrowserGlobals,
} = require("../lib/rendererTestHarness");

// PremiumUsageMeter's four states (Phase 4c). i18n is not initialized, so
// translated labels render as their keys. The picker-visibility matrix is
// owned by meetingPremiumPicker.test.js — the meter renders only inside the
// picker's hint slot, so a hidden provider never mounts one.

let PremiumUsageMeter;

test.before(async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-premium-meter-" });
  ({ PremiumUsageMeter } = await vite.ssrLoadModule("/components/PremiumUsageMeter.tsx"));
});

const OK_READ = {
  status: "ok",
  provider: "assemblyai",
  usage: { kind: "assemblyai", monthSeconds: 3600, transcriptCount: 1 },
};

test("loading holds the layout with a placeholder until the read settles", () => {
  const markup = renderToStaticMarkup(
    React.createElement(PremiumUsageMeter, { result: undefined, loaded: false })
  );
  assert.match(markup, /premium-usage|…/);
  assert.doesNotMatch(markup, /unavailable/);
});

test("a successful read renders the meter line (values are the format helper's contract)", () => {
  const markup = renderToStaticMarkup(
    React.createElement(PremiumUsageMeter, { result: OK_READ, loaded: true })
  );
  // i18n is uninitialized here, so the key renders without interpolation —
  // the interpolated values are covered by meetingPremiumUsageFormat.test.js.
  assert.match(markup, /meetingPremium\.usage\.assemblyai/);
});

test("a failed read degrades to its unavailable reason", () => {
  const markup = renderToStaticMarkup(
    React.createElement(PremiumUsageMeter, {
      result: { status: "failed", provider: "scribe", reason: "unavailable" },
      loaded: true,
    })
  );
  assert.match(markup, /meetingPremium\.usage\.unavailable\.unavailable/);
});

test("no result for this provider renders nothing (meter hidden)", () => {
  const markup = renderToStaticMarkup(
    React.createElement(PremiumUsageMeter, { result: undefined, loaded: true })
  );
  assert.equal(markup, "");
});
