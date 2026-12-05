const test = require("node:test");
const assert = require("node:assert/strict");

const { decodeXmlEntities, parseAmiWordsXml, parseAmiSegmentsXml, amiSpeakersForMeeting } = require("../../scripts/eval/lib/ami-xml");

test("decodeXmlEntities resolves the entities AMI uses", () => {
  assert.equal(decodeXmlEntities("we&#39;re &amp; I&apos;m &lt;ok&gt;"), "we're & I'm <ok>");
});

test("parseAmiWordsXml extracts timed words and skips non-word elements", () => {
  const xml = `<?xml version="1.0" encoding="ISO-8859-1" standalone="yes"?>
<nite:root nite:id="ES2004a.B.words" xmlns:nite="http://nite.sourceforge.net/">
   <vocalsound nite:id="w0" starttime="0.0" endtime="1.575" type="laugh"/>
   <w nite:id="w1" starttime="10.99" endtime="11.02">Are</w>
   <disfmarker nite:id="w2" starttime="11.02" endtime="11.02"/>
   <w nite:id="w3" starttime="12.13" endtime="12.29">we&#39;re</w>
</nite:root>`;
  const words = parseAmiWordsXml(xml);
  assert.deepEqual(words, [
    { word: "Are", start: 10.99, end: 11.02 },
    { word: "we're", start: 12.13, end: 12.29 },
  ]);
});

test("parseAmiSegmentsXml extracts transcriber windows", () => {
  const xml = `<nite:root xmlns:nite="http://nite.sourceforge.net/">
   <segment nite:id="s1" channel="1" transcriber_start="0.0" transcriber_end="1.575">
      <nite:child href="M.B.words.xml#id(w0)"/>
   </segment>
   <segment nite:id="s2" channel="1" transcriber_start="10.944" transcriber_end="14.737">
      <nite:child href="M.B.words.xml#id(w1)..id(w19)"/>
   </segment>
</nite:root>`;
  const segments = parseAmiSegmentsXml(xml);
  assert.deepEqual(
    segments.map((s) => [s.start, s.end]),
    [
      [0, 1.575],
      [10.944, 14.737],
    ],
  );
  assert.equal(segments[0].childHref, "M.B.words.xml#id(w0)");
});

test("amiSpeakersForMeeting lists channel letters", (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ami-ann-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "words"));
  for (const name of ["ES2004a.A.words.xml", "ES2004a.B.words.xml", "ES2004a.D.words.xml", "ES2005a.A.words.xml"]) {
    fs.writeFileSync(path.join(dir, "words", name), "");
  }
  assert.deepEqual(amiSpeakersForMeeting(dir, "ES2004a"), ["A", "B", "D"]);
});
