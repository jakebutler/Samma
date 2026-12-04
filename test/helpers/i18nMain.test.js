const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { normalizeUiLanguage } = require("../../src/helpers/i18nMain");

// Gransper ships English-only: every UI language tag normalizes to "en",
// whatever the OS reports.
describe("normalizeUiLanguage", () => {
  it("normalizes every tag to English", () => {
    for (const tag of ["en", "en-US", "zh-CN", "zh_TW", "zh-Hant-TW", "pt-BR", "ko-KR", ""]) {
      assert.equal(normalizeUiLanguage(tag), "en", tag);
    }
  });

  it("exports English as the only supported UI language", () => {
    assert.deepEqual(require("../../src/helpers/i18nMain").SUPPORTED_UI_LANGUAGES, ["en"]);
  });
});
