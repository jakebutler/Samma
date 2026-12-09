const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// Layout regression for #premium-footer-in-flex-row: the footer must be a sibling
// of the title/action row. Rendering the card needs SVG (createElementNS), which
// happy-dom's harness does not provide, so assert the structure in source.
test("footer sits below the title row instead of inside the horizontal flex", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../../src/components/MeetingNotificationCard.tsx"),
    "utf8"
  );

  const flexRow = source.indexOf('className="flex items-center gap-2.5"');
  assert.ok(flexRow >= 0, "title/action row present");

  const footer = source.indexOf('{footer ? <div className="mt-1.5 w-full">{footer}</div> : null}');
  assert.ok(footer >= 0, "footer wrapper present");

  // The flex row must close before the footer wrapper is emitted.
  const flexRowClose = source.indexOf("</div>", source.indexOf("{picker}"));
  assert.ok(flexRowClose > flexRow, "title/action row closes");
  assert.ok(footer > flexRowClose, "footer is after the title/action row closes");

  // Guard the old bug: footer must not appear between the row open and its close.
  assert.ok(
    !source.slice(flexRow, flexRowClose).includes("{footer"),
    "footer is not nested inside the title/action flex row"
  );
});
