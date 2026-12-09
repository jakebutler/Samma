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

  // Require the title/action row to fully close (compound wrapper + row) before
  // the footer. Matching only the first </div> after {picker} would accept a
  // footer still nested inside the flex row.
  assert.match(
    source,
    /className="flex items-center gap-2\.5"[\s\S]*\{picker\}\s*<\/div>\s*<\/div>\s*(?:\{\/\*[\s\S]*?\*\/\}\s*)?\{footer \? <div className="mt-1\.5 w-full">\{footer\}<\/div> : null\}/
  );

  const flexRow = source.indexOf('className="flex items-center gap-2.5"');
  const picker = source.indexOf("{picker}", flexRow);
  const compoundClose = source.indexOf("</div>", picker);
  const rowClose = source.indexOf("</div>", compoundClose + "</div>".length);
  const footer = source.indexOf("{footer ?", rowClose);
  assert.ok(footer > rowClose, "footer is after the title/action row closes");
  assert.ok(
    !source.slice(flexRow, rowClose).includes("{footer"),
    "footer is not nested inside the title/action flex row"
  );
});
