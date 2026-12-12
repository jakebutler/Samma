const MarkdownIt = require("markdown-it");
const taskLists = require("markdown-it-task-lists");

const parser = new MarkdownIt({ html: false, linkify: false, breaks: false }).use(taskLists);
const htmlParser = new MarkdownIt({ html: true, linkify: false, breaks: false });
const allowed = new Set([
  "paragraph_open",
  "paragraph_close",
  "heading_open",
  "heading_close",
  "inline",
  "blockquote_open",
  "blockquote_close",
  "bullet_list_open",
  "bullet_list_close",
  "ordered_list_open",
  "ordered_list_close",
  "list_item_open",
  "list_item_close",
  "table_open",
  "table_close",
  "thead_open",
  "thead_close",
  "tbody_open",
  "tbody_close",
  "tr_open",
  "tr_close",
  "th_open",
  "th_close",
  "td_open",
  "td_close",
  "fence",
  "code_block",
  "hr",
  "text",
  "softbreak",
  "hardbreak",
  "code_inline",
  "em_open",
  "em_close",
  "strong_open",
  "strong_close",
  "s_open",
  "s_close",
  "link_open",
  "link_close",
  "image",
  "html_inline",
]);

function hasHtml(tokens) {
  return tokens.some(
    (t) =>
      t.type === "html_block" || t.type === "html_inline" || (t.children && hasHtml(t.children))
  );
}

function tokenKey(t) {
  if (!allowed.has(t.type)) throw new Error("unknown token");
  // The task-list plugin generates checkbox HTML; all input HTML is checked separately.
  if (
    t.type === "html_inline" &&
    !/^<input class="task-list-item-checkbox" (?:checked="" )?disabled="" type="checkbox">$/.test(
      t.content
    )
  ) {
    throw new Error("unknown HTML");
  }
  const attrs = (t.attrs || [])
    .filter(([name]) => name !== "class")
    .sort(([a], [b]) => a.localeCompare(b));
  return [
    t.type,
    t.tag,
    attrs,
    t.hidden || false,
    ["text", "code_inline", "code_block", "fence", "html_inline"].includes(t.type) ? t.content : "",
    t.type === "fence" ? t.info.trim() : "",
    t.children ? t.children.map(tokenKey) : null,
  ];
}

function parse(body) {
  if (typeof body !== "string" || body.includes("\0")) throw new Error("invalid input");
  const normalized = body.replace(/\r\n?/g, "\n");
  if (hasHtml(htmlParser.parse(normalized, {}))) throw new Error("HTML");
  const env = {};
  const tokens = parser.parse(normalized, env);
  // Definitions have no source-mapped token and can affect blocks elsewhere.
  if (env.references && Object.keys(env.references).length) throw new Error("reference definition");
  const lines = body.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g).filter(Boolean);
  for (const token of tokens) {
    if (token.type === "fence") {
      const marker = token.markup;
      const closing = normalized.split("\n")[token.map[1] - 1] || "";
      const trimmed = closing.trim();
      if (trimmed.length < marker.length || ![...trimmed].every((char) => char === marker[0]))
        throw new Error("unclosed fence");
    }
  }
  const blocks = [];
  let previousEnd = 0;
  for (let i = 0; i < tokens.length;) {
    const first = tokens[i];
    if (first.level !== 0 || !first.map) throw new Error("missing block map");
    const [start, end] = first.map;
    if (start < previousEnd || lines.slice(previousEnd, start).some((line) => line.trim()))
      throw new Error("unmapped content");
    let j = i + 1;
    while (j < tokens.length && tokens[j].level !== 0) j++;
    // Closing tokens for containers have level zero and belong to their opener.
    if (first.nesting === 1) {
      while (j < tokens.length && !(tokens[j].level === 0 && tokens[j].nesting === -1)) j++;
      if (j === tokens.length) throw new Error("unclosed token");
      j++;
    }
    const key = JSON.stringify(tokens.slice(i, j).map(tokenKey));
    const raw = lines
      .slice(start, end)
      .join("")
      .replace(/[\r\n]+$/, "");
    blocks.push({ key, raw });
    previousEnd = end;
    i = j;
  }
  if (lines.slice(previousEnd).some((line) => line.trim())) throw new Error("unmapped content");
  return blocks;
}

function same(a, b) {
  return a.length === b.length && a.every((block, i) => block.key === b[i].key);
}

function equivalentMarkdown(a, b) {
  try {
    return same(parse(a), parse(b));
  } catch {
    return false;
  }
}

function diff(base, side) {
  const counts = (items) => {
    const result = new Map();
    for (const item of items) result.set(item.key, (result.get(item.key) || 0) + 1);
    return result;
  };
  const baseCounts = counts(base),
    sideCounts = counts(side);
  for (const [key, n] of baseCounts) {
    const other = sideCounts.get(key) || 0;
    if (other && n !== other && (n > 1 || other > 1)) throw new Error("ambiguous alignment");
  }
  let start = 0;
  while (start < base.length && start < side.length && base[start].key === side[start].key) start++;
  let end = base.length,
    sideEnd = side.length;
  while (end > start && sideEnd > start && base[end - 1].key === side[sideEnd - 1].key) {
    end--;
    sideEnd--;
  }
  const a = base.slice(start, end),
    b = side.slice(start, sideEnd);
  // Duplicate possible anchors have multiple valid alignments; do not guess.
  const count = (items) => {
    const m = new Map();
    for (const item of items) m.set(item.key, (m.get(item.key) || 0) + 1);
    return m;
  };
  const ac = count(a),
    bc = count(b);
  for (const [key, n] of ac)
    if (bc.has(key) && (n > 1 || bc.get(key) > 1)) throw new Error("ambiguous alignment");
  if (a.length * b.length > 4_000_000) throw new Error("document too complex");
  const width = b.length + 1;
  const dp = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i].key === b[j].key
          ? 1 + dp[(i + 1) * width + j + 1]
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const changes = [];
  let i = 0,
    j = 0,
    change = null;
  const flush = () => {
    if (change) changes.push(change);
    change = null;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i].key === b[j].key) {
      flush();
      i++;
      j++;
      continue;
    }
    if (
      i < a.length &&
      j < b.length &&
      dp[(i + 1) * width + j] === dp[i * width + j + 1] &&
      dp[(i + 1) * width + j] > 0
    )
      throw new Error("ambiguous alignment");
    if (!change) change = { start: start + i, end: start + i, blocks: [] };
    if (j < b.length && (i === a.length || dp[i * width + j + 1] > dp[(i + 1) * width + j]))
      change.blocks.push(b[j++]);
    else {
      i++;
      change.end = start + i;
    }
  }
  flush();
  return changes;
}

function mergeMarkdown({ base, local, remote }) {
  try {
    const original = parse(base),
      left = parse(local),
      right = parse(remote);
    if (same(left, original)) return { status: "merged", body: remote };
    if (same(right, original) || same(left, right)) return { status: "merged", body: local };
    const l = diff(original, left),
      r = diff(original, right);
    const combined = [...l];
    for (const change of r) {
      let duplicate = false;
      for (const other of l) {
        if (
          change.start === other.start &&
          change.end === other.end &&
          same(change.blocks, other.blocks)
        ) {
          duplicate = true;
          break;
        }
        const insertion = change.start === change.end || other.start === other.end;
        if (
          insertion
            ? change.start <= other.end && other.start <= change.end
            : change.start < other.end && other.start < change.end
        )
          throw new Error("overlapping or touching changes");
      }
      if (!duplicate) combined.push(change);
    }
    combined.sort((a, b) => a.start - b.start);
    const result = [];
    let cursor = 0;
    for (const change of combined) {
      result.push(...original.slice(cursor, change.start), ...change.blocks);
      cursor = change.end;
    }
    result.push(...original.slice(cursor));
    const body = result.map((block) => block.raw).join("\n\n");
    if (!same(result, parse(body))) throw new Error("unsafe block composition");
    return { status: "merged", body };
  } catch (error) {
    return { status: "conflict", reason: error.message || "parse failure" };
  }
}

module.exports = { mergeMarkdown, equivalentMarkdown };
