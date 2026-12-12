const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer } = require("../lib/rendererTestHarness");

test("directional icons keep their orientation alongside caller transforms", async (t) => {
  const vite = await createRendererServer(t, { cachePrefix: "samma-icon-variants-" });
  const icons = await vite.ssrLoadModule("/components/icons/index.ts");
  for (const [name, angle] of Object.entries({
    ArrowRight: 180,
    ChevronLeft: 90,
    ChevronRight: -90,
    ChevronUp: 180,
    MoreVertical: 90,
    PanelRight: 180,
    Sliders: -90,
  })) {
    const markup = renderToStaticMarkup(React.createElement(icons[name], { size: 14 }));
    assert.ok(markup.includes(`transform="rotate(${angle})"`), name);
    assert.doesNotMatch(markup, /style="[^"]*transform:/);
  }

  const left = renderToStaticMarkup(
    React.createElement(icons.ChevronLeft, {
      className: "rtl:rotate-180",
      style: { transform: "scale(2)" },
    })
  );
  assert.match(left, /data-icon="chevron-left"/);
  assert.match(left, /class="rtl:rotate-180"/);
  assert.match(left, /transform:scale\(2\) rotate\(90deg\)/);
});
