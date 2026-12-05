const test = require("node:test");
const assert = require("node:assert/strict");

const { parseIcsiSegmentsXml, icsiSpeakersForMeeting } = require("../../scripts/eval/lib/icsi-xml");

test("parseIcsiSegmentsXml extracts turns from starttime/endtime attributes", () => {
  const xml = `<?xml version="1.0" encoding="ISO-8859-1" standalone="yes"?>
<nite:root nite:id="Bdb001.A.segs" xmlns:nite="http://nite.sourceforge.net/">
   <segment nite:id="Bdb001.segment.11" starttime="9.798" endtime="11.268" participant="mn017" timing-provenance="segment">
      <nite:child href="Bdb001.A.words.xml#id(Bdb001.vocalsound.3)"/>
   </segment>
   <segment nite:id="Bdb001.segment.40" starttime="45.165" endtime="47.382" participant="mn017" timing-provenance="segment">
      <nite:child href="Bdb001.A.words.xml#id(Bdb001.w.691)..id(Bdb001.w.697)"/>
   </segment>
</nite:root>`;
  const segments = parseIcsiSegmentsXml(xml);
  assert.deepEqual(segments, [
    { start: 9.798, end: 11.268, participant: "mn017" },
    { start: 45.165, end: 47.382, participant: "mn017" },
  ]);
});

test("parseIcsiSegmentsXml tolerates a missing participant attribute", () => {
  const xml = `<nite:root xmlns:nite="http://nite.sourceforge.net/">
   <segment nite:id="s1" starttime="0.0" endtime="1.5">
      <nite:child href="M.A.words.xml#id(w0)"/>
   </segment>
</nite:root>`;
  assert.deepEqual(parseIcsiSegmentsXml(xml), [{ start: 0, end: 1.5, participant: null }]);
});

test("parseIcsiSegmentsXml ignores segments without finite times", () => {
  const xml = `<nite:root xmlns:nite="http://nite.sourceforge.net/">
   <segment nite:id="s1" starttime="" endtime="">
      <nite:child href="M.A.words.xml#id(w0)"/>
   </segment>
   <segment nite:id="s2" starttime="3.1" endtime="4.2"></segment>
</nite:root>`;
  assert.deepEqual(parseIcsiSegmentsXml(xml), [{ start: 3.1, end: 4.2, participant: null }]);
});

test("icsiSpeakersForMeeting lists channel letters from the Words directory", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "icsi-xml-"));
  try {
    fs.mkdirSync(path.join(root, "Words"));
    for (const name of ["Bdb001.A.words.xml", "Bdb001.C.words.xml", "Bdb001.words.xml", "Other.B.words.xml"]) {
      fs.writeFileSync(path.join(root, "Words", name), "<nite:root/>");
    }
    assert.deepEqual(icsiSpeakersForMeeting(root, "Bdb001"), ["A", "C"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
