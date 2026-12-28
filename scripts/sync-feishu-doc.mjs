#!/usr/bin/env node
/**
 * Sync a Markdown user guide cleanly to a Feishu (Lark) Cloud Doc (Docx v1).
 *
 * Features:
 * - Converts Markdown headings (H1-H4), GitHub callouts (> [!NOTE]/[WARNING]/[TIP]),
 *   blockquotes, bullet/ordered lists, fenced code blocks (with native Feishu syntax
 *   language codes), inline bold/italic/code/links, dividers, and tables into native
 *   Feishu Docx blocks without raw `[!NOTE]` or `<br>` artifacts.
 * - Supports `--check-perms`, `--create`, `--doc-id <id>`, `--sync` (idempotent update
 *   using saved state), `--wiki-space <id>`, and `--grant-open-id <open_id>`.
 *
 * Credentials are read from environment (`FEISHU_APP_ID` / `FEISHU_APP_SECRET`) or
 * from `--config-dir` (default `~/.config/scope-feishu`, containing `config.toml` + `secrets.env`).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FEISHU_API_BASE = "https://open.feishu.cn/open-apis";
const BATCH_SIZE = 45;

// Feishu Docx code block language enum subset
const FEISHU_CODE_LANGUAGES = {
  plaintext: 1,
  text: 1,
  txt: 1,
  bash: 7,
  sh: 7,
  shell: 7,
  zsh: 7,
  c: 10,
  cpp: 9,
  "c++": 9,
  css: 12,
  dockerfile: 18,
  go: 22,
  html: 24,
  java: 29,
  javascript: 30,
  js: 30,
  json: 28,
  markdown: 39,
  md: 39,
  mermaid: 1,
  powershell: 46,
  ps1: 46,
  python: 49,
  py: 49,
  rust: 53,
  sql: 56,
  toml: 67,
  ts: 63,
  typescript: 63,
  xml: 66,
  yaml: 67,
  yml: 67,
};

/** Parse inline Markdown (`**bold**`, `` `code` ``, `[label](url)`, `*italic*`) into Feishu text_run elements. */
export function parseInlineElements(rawText) {
  const text = String(rawText || "");
  if (!text) return [{ text_run: { content: "" } }];
  const elements = [];
  const tokenRe =
    /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*)/g;
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      elements.push({ text_run: { content: text.slice(lastIdx, match.index) } });
    }
    if (match[2] && match[3]) {
      elements.push({
        text_run: {
          content: match[2],
          text_element_style: {
            link: { url: encodeURI(match[3]) },
          },
        },
      });
    } else if (match[4] !== undefined) {
      elements.push({
        text_run: {
          content: match[4],
          text_element_style: { inline_code: true },
        },
      });
    } else if (match[5] !== undefined) {
      elements.push({
        text_run: {
          content: match[5],
          text_element_style: { bold: true },
        },
      });
    } else if (match[6] !== undefined) {
      elements.push({
        text_run: {
          content: match[6],
          text_element_style: { italic: true },
        },
      });
    }
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < text.length) {
    elements.push({ text_run: { content: text.slice(lastIdx) } });
  }
  return elements.length > 0 ? elements : [{ text_run: { content: text } }];
}

function makeTextBlock(text) {
  return { block_type: 2, text: { elements: parseInlineElements(text) } };
}

function makeHeadingBlock(level, text) {
  const clamped = Math.max(1, Math.min(4, level));
  const typeMap = { 1: 3, 2: 4, 3: 5, 4: 6 };
  const key = `heading${clamped}`;
  return {
    block_type: typeMap[clamped],
    [key]: { elements: parseInlineElements(text) },
  };
}

function makeBulletBlock(text) {
  return { block_type: 12, bullet: { elements: parseInlineElements(text) } };
}

function makeOrderedBlock(text) {
  return { block_type: 13, ordered: { elements: parseInlineElements(text) } };
}

function makeCodeBlock(lang, code) {
  const language = FEISHU_CODE_LANGUAGES[String(lang || "").trim().toLowerCase()] || 1;
  return {
    block_type: 14,
    code: {
      style: { language, wrap: true },
      elements: [{ text_run: { content: code } }],
    },
  };
}

function makeQuoteBlock(text) {
  return { block_type: 15, quote: { elements: parseInlineElements(text) } };
}

function makeDividerBlock() {
  return { block_type: 22, divider: {} };
}

function makeCalloutNode(kind, lines) {
  const styleMap = {
    NOTE: { emoji_id: "bulb", background_color: 5, border_color: 5 },
    TIP: { emoji_id: "sparkles", background_color: 4, border_color: 4 },
    IMPORTANT: { emoji_id: "pushpin", background_color: 6, border_color: 6 },
    WARNING: { emoji_id: "warning", background_color: 2, border_color: 2 },
    CAUTION: { emoji_id: "rotating_light", background_color: 1, border_color: 1 },
  };
  const cfg = styleMap[kind] || styleMap.NOTE;
  const children = [];
  for (const ln of lines) {
    const trimmed = ln.trim();
    if (!trimmed) continue;
    if (/^[-*+]\s+/.test(trimmed)) {
      children.push(makeBulletBlock(trimmed.replace(/^[-*+]\s+/, "")));
    } else {
      children.push(makeTextBlock(trimmed));
    }
  }
  return {
    kind: "callout",
    block: {
      block_type: 19,
      callout: {
        background_color: cfg.background_color,
        border_color: cfg.border_color,
        text_color: 7,
        emoji_id: cfg.emoji_id,
      },
    },
    children: children.length > 0 ? children : [makeTextBlock("")],
  };
}

function parseTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/**
 * Parse a Markdown document into `{ title, nodes }` where each node is either:
 * - `{ kind: "block", block }` (flat Feishu Docx block)
 * - `{ kind: "callout", block, children }` (Feishu Callout container + child blocks)
 * - `{ kind: "table", rows }` (parsed GFM table rendered as native Feishu table)
 */
export function parseMarkdownToFeishuNodes(markdown) {
  const lines = String(markdown || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  let title = "SCOPE 功能模块与使用指南";
  const nodes = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^[-*_]{3,}$/.test(trimmed)) {
      nodes.push({ kind: "block", block: makeDividerBlock() });
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = trimmed.match(/^```([^\s`]*)\s*$/);
    if (fence) {
      const lang = fence[1] || "";
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      nodes.push({ kind: "block", block: makeCodeBlock(lang, codeLines.join("\n")) });
      continue;
    }

    // Heading
    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2].trim();
      if (level === 1 && nodes.length === 0) {
        title = text;
        i += 1;
        continue;
      }
      nodes.push({ kind: "block", block: makeHeadingBlock(level, text) });
      i += 1;
      continue;
    }

    // Blockquote / GitHub Alert Callout (> [!NOTE], > [!WARNING], ...)
    if (trimmed.startsWith(">")) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const alertMatch = qLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i);
      if (alertMatch) {
        nodes.push(makeCalloutNode(alertMatch[1].toUpperCase(), qLines.slice(1)));
      } else {
        nodes.push({ kind: "block", block: makeQuoteBlock(qLines.join("\n")) });
      }
      continue;
    }

    // GFM Pipe Table
    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())
    ) {
      const header = parseTableRow(trimmed);
      i += 2;
      const rows = [header];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(parseTableRow(lines[i]));
        i += 1;
      }
      const colCount = Math.max(...rows.map((r) => r.length));
      const normalized = rows.map((r) =>
        Array.from({ length: colCount }, (_, idx) => r[idx] || ""),
      );
      nodes.push({ kind: "table", rows: normalized });
      continue;
    }

    // Unordered list item
    const bullet = trimmed.match(/^[-*+]\s+(.+)$/);
    if (bullet) {
      nodes.push({ kind: "block", block: makeBulletBlock(bullet[1]) });
      i += 1;
      continue;
    }

    // Ordered list item
    const ordered = trimmed.match(/^\d+\.\s+(.+)$/);
    if (ordered) {
      nodes.push({ kind: "block", block: makeOrderedBlock(ordered[1]) });
      i += 1;
      continue;
    }

    // Paragraph (join consecutive plain text lines)
    const paraLines = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = lines[i].trim();
      if (
        !next ||
        next.startsWith("#") ||
        next.startsWith(">") ||
        next.startsWith("```") ||
        next.startsWith("|") ||
        /^[-*_]{3,}$/.test(next) ||
        /^[-*+]\s+/.test(next) ||
        /^\d+\.\s+/.test(next)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    nodes.push({ kind: "block", block: makeTextBlock(paraLines.join(" ")) });
  }

  return { title, nodes };
}

function loadFeishuCredentials(configDir) {
  let appId = process.env.FEISHU_APP_ID || "";
  let appSecret = process.env.FEISHU_APP_SECRET || "";
  if ((!appId || !appSecret) && configDir && existsSync(configDir)) {
    const tomlPath = path.join(configDir, "config.toml");
    const envPath = path.join(configDir, "secrets.env");
    if (!appId && existsSync(tomlPath)) {
      const m = readFileSync(tomlPath, "utf8").match(/app_id\s*=\s*"([^"]+)"/);
      if (m) appId = m[1].trim();
    }
    if (!appSecret && existsSync(envPath)) {
      for (const ln of readFileSync(envPath, "utf8").split(/\r?\n/)) {
        if (ln.startsWith("FEISHU_APP_SECRET=")) {
          appSecret = ln.split("=").slice(1).join("=").trim().replace(/^["']|["']$/g, "");
        }
      }
    }
  }
  if (!appId || !appSecret) {
    throw new Error(
      "Missing Feishu credentials: set FEISHU_APP_ID & FEISHU_APP_SECRET or pass --config-dir containing config.toml + secrets.env",
    );
  }
  return { appId, appSecret };
}

async function feishuFetch(endpoint, { method = "GET", token = "", body } = {}) {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${FEISHU_API_BASE}${endpoint}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && data.code === 0, data };
}

async function getTenantToken(appId, appSecret) {
  const res = await feishuFetch("/auth/v3/tenant_access_token/internal", {
    method: "POST",
    body: { app_id: appId, app_secret: appSecret },
  });
  if (!res.ok || !res.data.tenant_access_token) {
    throw new Error(`Feishu auth failed: code=${res.data?.code} msg=${res.data?.msg || res.status}`);
  }
  return res.data.tenant_access_token;
}

async function appendChildren(token, documentId, parentBlockId, children) {
  for (let i = 0; i < children.length; i += BATCH_SIZE) {
    const batch = children.slice(i, i + BATCH_SIZE);
    const res = await feishuFetch(
      `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(parentBlockId)}/children`,
      { method: "POST", token, body: { children: batch, index: -1 } },
    );
    if (!res.ok) {
      throw new Error(`Append blocks failed: code=${res.data?.code} msg=${res.data?.msg}`);
    }
  }
}

async function writeNodesToDoc(token, documentId, nodes) {
  let pendingBlocks = [];
  const flush = async () => {
    if (!pendingBlocks.length) return;
    await appendChildren(token, documentId, documentId, pendingBlocks);
    pendingBlocks = [];
  };

  for (const node of nodes) {
    if (node.kind === "block") {
      pendingBlocks.push(node.block);
      if (pendingBlocks.length >= BATCH_SIZE) await flush();
      continue;
    }
    await flush();
    if (node.kind === "callout") {
      const created = await feishuFetch(
        `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children`,
        { method: "POST", token, body: { children: [node.block], index: -1 } },
      );
      if (!created.ok) {
        throw new Error(`Create callout failed: ${created.data?.msg}`);
      }
      const calloutId = created.data?.data?.children?.[0]?.block_id;
      if (calloutId && node.children.length > 0) {
        await appendChildren(token, documentId, calloutId, node.children);
      }
      continue;
    }
    if (node.kind === "table") {
      const rowSize = node.rows.length;
      const colSize = node.rows[0]?.length || 1;
      const tableBlock = {
        block_type: 31,
        table: {
          property: {
            row_size: rowSize,
            column_size: colSize,
            header_row: true,
          },
        },
      };
      const created = await feishuFetch(
        `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children`,
        { method: "POST", token, body: { children: [tableBlock], index: -1 } },
      );
      if (!created.ok) {
        // Fallback to clean bullet list if tenant restricts table block creation
        const fallback = node.rows.slice(1).map((r) =>
          makeBulletBlock(
            node.rows[0]
              .map((h, idx) => `**${h}**：${r[idx] || ""}`)
              .join(" · "),
          ),
        );
        await appendChildren(token, documentId, documentId, fallback);
        continue;
      }
      const cellIds = created.data?.data?.children?.[0]?.table?.cells || [];
      let cellIdx = 0;
      for (let r = 0; r < rowSize; r += 1) {
        for (let c = 0; c < colSize; c += 1) {
          const cellId = cellIds[cellIdx++];
          if (!cellId) continue;
          const cellText = node.rows[r][c] || "";
          const styled = r === 0 && cellText && !cellText.includes("**")
            ? `**${cellText}**`
            : cellText;
          await appendChildren(token, documentId, cellId, [makeTextBlock(styled)]);
        }
      }
    }
  }
  await flush();
}

async function clearDocumentBody(token, documentId) {
  const res = await feishuFetch(
    `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children?page_size=200`,
    { token },
  );
  if (!res.ok) {
    throw new Error(`List existing doc children failed: ${res.data?.msg}`);
  }
  const items = res.data?.data?.items || [];
  if (items.length === 0) return;
  const del = await feishuFetch(
    `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children/batch_delete`,
    {
      method: "DELETE",
      token,
      body: { start_index: 0, end_index: items.length },
    },
  );
  if (!del.ok) {
    throw new Error(`Clear document body failed: ${del.data?.msg}`);
  }
}

function parseCliArgs(argv) {
  const opts = {
    file: path.resolve(process.cwd(), "docs/scope-user-guide.zh-CN.md"),
    configDir: path.join(os.homedir(), ".config", "scope-feishu"),
    checkPerms: false,
    create: false,
    sync: false,
    docId: "",
    title: "",
    folderToken: "",
    wikiSpace: "",
    grantOpenId: "",
    grantEmail: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check-perms") opts.checkPerms = true;
    else if (arg === "--create") opts.create = true;
    else if (arg === "--sync") opts.sync = true;
    else if (arg === "--file") opts.file = path.resolve(argv[++i] || "");
    else if (arg === "--config-dir") opts.configDir = path.resolve(argv[++i] || "");
    else if (arg === "--doc-id") opts.docId = String(argv[++i] || "").trim();
    else if (arg === "--title") opts.title = String(argv[++i] || "").trim();
    else if (arg === "--folder-token") opts.folderToken = String(argv[++i] || "").trim();
    else if (arg === "--wiki-space") opts.wikiSpace = String(argv[++i] || "").trim();
    else if (arg === "--grant-open-id") opts.grantOpenId = String(argv[++i] || "").trim();
    else if (arg === "--grant-email") opts.grantEmail = String(argv[++i] || "").trim();
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const { appId, appSecret } = loadFeishuCredentials(opts.configDir);
  const token = await getTenantToken(appId, appSecret);

  if (opts.checkPerms) {
    const checks = [
      { name: "wiki", endpoint: "/wiki/v2/spaces?page_size=5" },
      { name: "drive", endpoint: "/drive/v1/files?page_size=5" },
    ];
    const results = {};
    for (const c of checks) {
      const r = await feishuFetch(c.endpoint, { token });
      results[c.name] = {
        ok: r.ok,
        code: r.data?.code ?? r.status,
        msg: r.ok ? "OK" : r.data?.msg || `HTTP ${r.status}`,
      };
    }
    const authUrl = `https://open.feishu.cn/app/${appId}/auth?q=docx:document,drive:drive,wiki:wiki&op_from=openapi&token_type=tenant`;
    console.log(JSON.stringify({ ok: true, results, authUrl }, null, 2));
    return;
  }

  const markdown = readFileSync(opts.file, "utf8");
  const { title: parsedTitle, nodes } = parseMarkdownToFeishuNodes(markdown);
  const finalTitle = opts.title || parsedTitle;
  const statePath = path.join(opts.configDir, "doc-sync-state.json");
  let savedState = {};
  if (existsSync(statePath)) {
    try {
      savedState = JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      savedState = {};
    }
  }

  let documentId = opts.docId || (opts.sync ? savedState.documentId || "" : "");
  let docUrl = savedState.url || "";

  if (!documentId) {
    if (!opts.create && !opts.sync) {
      throw new Error("Pass --create, --doc-id <id>, --sync, or --check-perms");
    }
    if (opts.wikiSpace) {
      const nodeRes = await feishuFetch(
        `/wiki/v2/spaces/${encodeURIComponent(opts.wikiSpace)}/nodes`,
        {
          method: "POST",
          token,
          body: { obj_type: "docx", node_type: "origin", title: finalTitle },
        },
      );
      if (!nodeRes.ok) {
        throw new Error(`Create wiki doc failed: code=${nodeRes.data?.code} msg=${nodeRes.data?.msg}`);
      }
      documentId = nodeRes.data?.data?.node?.obj_token;
      const nodeToken = nodeRes.data?.data?.node?.node_token;
      docUrl = nodeToken ? `https://feishu.cn/wiki/${nodeToken}` : "";
    } else {
      const createRes = await feishuFetch("/docx/v1/documents", {
        method: "POST",
        token,
        body: {
          title: finalTitle,
          ...(opts.folderToken ? { folder_token: opts.folderToken } : {}),
        },
      });
      if (!createRes.ok) {
        throw new Error(`Create docx failed: code=${createRes.data?.code} msg=${createRes.data?.msg}`);
      }
      documentId = createRes.data?.data?.document?.document_id;
      docUrl = documentId ? `https://feishu.cn/docx/${documentId}` : "";
    }
  } else {
    await clearDocumentBody(token, documentId);
  }

  await writeNodesToDoc(token, documentId, nodes);

  if (opts.grantOpenId || opts.grantEmail) {
    const memberType = opts.grantOpenId ? "openid" : "email";
    const memberId = opts.grantOpenId || opts.grantEmail;
    await feishuFetch(
      `/drive/v1/permissions/${encodeURIComponent(documentId)}/members?type=docx&need_notification=false`,
      {
        method: "POST",
        token,
        body: { member_type: memberType, member_id: memberId, perm: "full_access" },
      },
    );
  }

  mkdirSync(path.dirname(statePath), { recursive: true });
  const nextState = {
    documentId,
    url: docUrl || `https://feishu.cn/docx/${documentId}`,
    title: finalTitle,
    sourceFile: path.basename(opts.file),
    nodeCount: nodes.length,
    lastSyncedAt: new Date().toISOString(),
  };
  writeFileSync(statePath, JSON.stringify(nextState, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify({ ok: true, ...nextState }, null, 2));
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err.message || String(err));
    process.exit(1);
  });
}
