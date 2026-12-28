import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  parseInlineElements,
  parseMarkdownToFeishuNodes,
} from "../scripts/sync-feishu-doc.mjs";

test("parseInlineElements converts bold, inline code, italic, and links into native Feishu text_runs", () => {
  const els = parseInlineElements(
    "使用 **SCOPE** 调用 `POST /api/skills/sync` 并参考 [文档](https://example.com/guide)。",
  );
  assert.ok(els.some((e) => e.text_run.content === "SCOPE" && e.text_run.text_element_style?.bold === true));
  assert.ok(els.some((e) => e.text_run.content === "POST /api/skills/sync" && e.text_run.text_element_style?.inline_code === true));
  assert.ok(els.some((e) => e.text_run.content === "文档" && e.text_run.text_element_style?.link?.url === "https://example.com/guide"));
});

test("parseMarkdownToFeishuNodes converts the full SCOPE Chinese guide into native callouts, headings, code blocks, and tables without raw artifacts", () => {
  const md = readFileSync(
    new URL("../docs/scope-user-guide.zh-CN.md", import.meta.url),
    "utf8",
  );
  const { title, nodes } = parseMarkdownToFeishuNodes(md);
  assert.equal(title, "SCOPE 功能模块与使用指南");
  assert.ok(nodes.length > 35, `expected rich structured doc nodes, got ${nodes.length}`);

  const callouts = nodes.filter((n) => n.kind === "callout");
  assert.ok(callouts.length >= 2, "must emit native Feishu Callout blocks for [!NOTE] and [!WARNING]");
  const tables = nodes.filter((n) => n.kind === "table");
  assert.ok(tables.length >= 4, "must parse panoramic matrix, API tables, and FAQ table");
  for (const t of tables) {
    assert.ok(t.rows[0].length <= 4, "all tables kept <= 4 columns so Feishu sidebar view never clips");
  }
  const codeBlocks = nodes.filter((n) => n.kind === "block" && n.block.block_type === 14);
  assert.ok(codeBlocks.length >= 3, "must emit native Feishu code blocks");
  assert.ok(codeBlocks.every((c) => c.block.code.style.language === 7), "bash code blocks map to Feishu Bash enum (7)");

  // Ensure zero raw GitHub alert markers or raw <br> tags leak into generated Feishu blocks
  const serialized = JSON.stringify(nodes);
  assert.ok(!serialized.includes("[!NOTE]"), "raw [!NOTE] must not leak into Feishu output");
  assert.ok(!serialized.includes("[!WARNING]"), "raw [!WARNING] must not leak into Feishu output");
  assert.ok(!serialized.includes("<br>"), "raw <br> tags must not leak into Feishu tables");
});
