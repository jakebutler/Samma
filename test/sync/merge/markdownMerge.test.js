const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeMarkdown, equivalentMarkdown } = require("../../../src/helpers/sync/merge/markdownMerge");

const merge = (base, local, remote) => mergeMarkdown({ base, local, remote });
const conflict = (base, local, remote) => assert.equal(merge(base, local, remote).status, "conflict");
const merged = (base, local, remote, body) => assert.deepEqual(merge(base, local, remote), { status: "merged", body });

test("serializer noise and line endings compare by structure", () => {
  for (const [a, b] of [
    ["hello  \n\n\nworld\n", "hello\n\nworld"],
    ["a\r\n\r\nb\r\n", "a\n\nb"],
    ["- a\n- b", "* a\n* b"],
    ["1. a\n2. b", "1. a\n1. b"],
    ["| A | B |\n| --- | --- |\n| x | y |", "|A|B|\n|---|---|\n|x|y|"],
    ["hello \\* world", "hello * world"],
  ]) assert.equal(equivalentMarkdown(a, b), true, `${a} / ${b}`);
  assert.equal(equivalentMarkdown("hello  \nworld", "hello\nworld"), false);
});

test("no-op serialization yields the real list edit", () => {
  merged("- one\n- two", "* one\n* two\n", "- one!\n- two", "- one!\n- two");
});

test("different paragraphs merge; same paragraph conflicts", () => {
  merged("one\n\ntwo", "ONE\n\ntwo", "one\n\nTWO", "ONE\n\nTWO");
  conflict("one", "one!", "one?");
});

test("insertions at the same point or touching edits conflict unless identical", () => {
  conflict("a\n\nb", "a\n\nx\n\nb", "a\n\ny\n\nb");
  merged("a\n\nb", "a\n\nx\n\nb", "a\n\nx\n\nb", "a\n\nx\n\nb");
  conflict("a\n\nb", "A\n\nb", "a\n\nx\n\nb");
});

test("tables are atomic but merge separately from paragraphs", () => {
  const table = "| A |\n| --- |\n| x |";
  const l = table.replace("x", "y"), r = table.replace("x", "z");
  conflict(table, l, r);
  merged(`${table}\n\nend`, `${l}\n\nend`, `${table}\n\nEND`, `${l}\n\nEND`);
});

test("code fences and task lists are atomic", () => {
  const code = "```js\na\nb\n```";
  conflict(code, code.replace("a", "A"), code.replace("b", "B"));
  const list = "- [ ] alpha\n- [ ] beta";
  conflict(list, list.replace("[ ] alpha", "[x] alpha"), list.replace("[ ] beta", "[x] beta"));
});

test("image and mention paragraphs are atomic", () => {
  for (const base of ["![screen](tutorial://image/one)", "Hello @[Ana](mention:ana)"]) {
    conflict(base, base + "!", base + "?");
    merged(`${base}\n\nend`, `${base}!\n\nend`, `${base}\n\nEND`, `${base}!\n\nEND`);
  }
});

test("empty base and deletion versus edit", () => {
  conflict("", "first", "second");
  merged("", "first", "first", "first");
  conflict("first\n\nsecond", "second", "FIRST\n\nsecond");
});

test("unsafe HTML, reference definitions and changed semantic structure conflict", () => {
  conflict("<div>x</div>", "<div>x</div>", "other");
  conflict("```\nunclosed", "```\nunclosed", "other");
  conflict("![a][img]\n\n[img]: /one", "![a][img]\n\n[img]: /one", "other");
  assert.equal(equivalentMarkdown("| a |\n| :--- |\n| x |", "| a |\n| ---: |\n| x |"), false);
});

test("long documents merge efficiently", () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `Paragraph ${i}`);
  const base = lines.join("\n\n");
  const a = [...lines], b = [...lines];
  a[100] += " local"; b[1900] += " remote";
  const started = performance.now();
  const result = merge(base, a.join("\n\n"), b.join("\n\n"));
  assert.equal(result.status, "merged");
  assert.ok(result.body.includes("Paragraph 100 local"));
  assert.ok(result.body.includes("Paragraph 1900 remote"));
  assert.ok(performance.now() - started < 2000);
});

test("ambiguous repeated blocks cannot be aligned by guessing", () => {
  conflict("a\n\na\n\nb", "a\n\nb", "a\n\nA\n\nb");
});

test("real editor open and save is equivalent", async () => {
  const { Window } = await import("happy-dom");
  const window = new Window();
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "DOMParser", "MutationObserver", "getComputedStyle", "KeyboardEvent", "ClipboardEvent", "DataTransfer", "DragEvent", "requestAnimationFrame", "cancelAnimationFrame"];
  const saved = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  try {
    for (const name of names) Object.defineProperty(globalThis, name, { value: name === "window" ? window : typeof window[name] === "function" && name.endsWith("AnimationFrame") ? window[name].bind(window) : window[name], configurable: true, writable: true });
    // tsx can hand the module back as CommonJS, with the exports under `default`.
    const extensionsModule = await import("../../../src/components/ui/RichTextEditorExtensions.ts");
    const createRichTextExtensions =
      extensionsModule.createRichTextExtensions ?? extensionsModule.default?.createRichTextExtensions;
    const { Editor } = require("@tiptap/core");
    const source = "# Heading\n\nA paragraph.\n\n- first\n- second\n\n| Name | Owner |\n| --- | --- |\n| Budget | Ana |";
    const editor = new Editor({ element: window.document.createElement("div"), extensions: createRichTextExtensions(""), content: source });
    const serialized = editor.storage.markdown.getMarkdown();
    editor.destroy();
    assert.equal(equivalentMarkdown(source, serialized), true, serialized);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    await window.happyDOM.close();
  }
});
