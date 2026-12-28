import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildCodexOpenAiYaml,
  buildSkillSyncMatrix,
  convertSkillDocument,
  normalizeSkillSlug,
  parseSkillDocument,
} from "../lib/skill-formats.js";
import {
  SKILLS_PROBE_PY,
  createSkillsService,
  parseGitSkillSource,
} from "../bridge/skills/service.mjs";
import { skillsRoutes } from "../bridge/skills/routes.mjs";
import { runLocalPython } from "../bridge/local/python-probe.mjs";

test("parseSkillDocument & convertSkillDocument handle Cursor .mdc, Claude skills/commands, Codex openai.yaml, and raw Markdown", () => {
  assert.equal(normalizeSkillSlug("My Fancy_Skill.mdc"), "my-fancy_skill");
  assert.equal(normalizeSkillSlug("../etc/passwd"), "passwd");

  // 1. Cursor .mdc -> Codex skill (+ agents/openai.yaml)
  const mdc = [
    "---",
    "description: Enforce strict TypeScript error boundaries",
    'globs: "**/*.tsx"',
    "alwaysApply: true",
    "---",
    "",
    "# Error Boundary Rule",
    "Wrap async trees carefully.",
  ].join("\n");
  const toCodex = convertSkillDocument(mdc, {
    targetFormat: "codex",
    filename: ".cursor/rules/error-guard.mdc",
    includeOpenAiYaml: true,
  });
  assert.equal(toCodex.sourceFormat, "cursor-mdc");
  assert.equal(toCodex.targetFormat, "codex");
  assert.equal(toCodex.slug, "error-guard");
  assert.match(toCodex.skillMd, /^---\nname: error-guard\ndescription: Enforce strict TypeScript error boundaries\n---/);
  assert.match(toCodex.skillMd, /Applicable File Globs/);
  assert.ok(toCodex.extraFiles["agents/openai.yaml"]);
  assert.match(toCodex.extraFiles["agents/openai.yaml"], /display_name: Error Guard/);
  assert.match(toCodex.extraFiles["agents/openai.yaml"], /allow_implicit_invocation: true/);

  // 2. Claude skill with Claude-only fields -> Antigravity strips Claude-only frontmatter keys cleanly
  const claudeSkill = [
    "---",
    "name: deploy-check",
    "description: Verify deployments before rollout",
    "allowed-tools: Bash, Read",
    "context: fork",
    "disable-model-invocation: true",
    "---",
    "",
    "Run smoke checks first.",
  ].join("\n");
  const toAgy = convertSkillDocument(claudeSkill, {
    targetFormat: "antigravity",
  });
  assert.equal(toAgy.sourceFormat, "claude");
  assert.doesNotMatch(toAgy.skillMd, /^allowed-tools:/m);
  assert.doesNotMatch(toAgy.skillMd, /^context:/m);
  assert.match(toAgy.skillMd, /\*\*Preferred Tools \(from Claude skill\)\*\*: `Bash, Read`/);

  // 3. Claude skill -> Codex respects disable-model-invocation: true -> allow_implicit_invocation: false
  const claudeToCodex = convertSkillDocument(claudeSkill, {
    targetFormat: "codex",
    includeOpenAiYaml: true,
  });
  assert.match(claudeToCodex.extraFiles["agents/openai.yaml"], /allow_implicit_invocation: false/);

  // 4. Raw Markdown without frontmatter -> canonical Skill with inferred name & description
  const rawMd = "# GPU Profiling Guide\n\nProfile CUDA kernels with Nsight Systems before tuning.\n";
  const parsedRaw = parseSkillDocument(rawMd, { filename: "gpu-prof.md" });
  assert.equal(parsedRaw.detectedFormat, "raw-markdown");
  assert.ok(parsedRaw.diagnostics.some((d) => d.code === "missing_frontmatter"));
  const toCanon = convertSkillDocument(rawMd, { targetFormat: "canonical", filename: "gpu-prof.md" });
  assert.equal(toCanon.slug, "gpu-prof");
  assert.match(toCanon.skillMd, /^---\nname: gpu-prof\ndescription: Profile CUDA kernels/m);

  // 5. Codex openai.yaml builder
  const yaml = buildCodexOpenAiYaml({ slug: "paper-writing", description: "Academic writing helper" });
  assert.match(yaml, /default_prompt: "Use \$paper-writing/);
});

test("buildSkillSyncMatrix flags synced, partial, diverged, and legacy ~/.gemini/skills drift", () => {
  const md = "---\nname: demo\ndescription: Demo skill\n---\nBody\n";
  const matrix = buildSkillSyncMatrix({
    agents: [{ slug: "synced-skill", sha256: "aaa", skillMdHead: md }],
    claude: [
      { slug: "synced-skill", sha256: "aaa", skillMdHead: md },
      { slug: "diverged-skill", sha256: "111", skillMdHead: md },
    ],
    codex: [
      { slug: "synced-skill", sha256: "aaa", skillMdHead: md, hasOpenAiYaml: true },
      { slug: "diverged-skill", sha256: "222", skillMdHead: md },
    ],
    antigravity: [{ slug: "synced-skill", sha256: "aaa", skillMdHead: md }],
    geminiLegacy: [{ slug: "legacy-only", sha256: "ccc", skillMdHead: md }],
  });
  assert.equal(matrix.summary.total, 3);
  assert.equal(matrix.summary.synced, 1);
  assert.equal(matrix.summary.diverged, 1);
  assert.equal(matrix.summary.legacyDrift, 1);
  const legacyRow = matrix.skills.find((s) => s.slug === "legacy-only");
  assert.equal(legacyRow.status, "legacy_drift");
  assert.ok(legacyRow.diagnostics.some((d) => d.code === "legacy_gemini_path"));
});

test("parseGitSkillSource handles owner/repo, GitHub /tree/ URLs, and rejects unsafe schemes", () => {
  assert.deepEqual(parseGitSkillSource("org/repo/skills/foo"), {
    repoUrl: "https://github.com/org/repo.git",
    branch: "",
    subpath: "skills/foo",
  });
  assert.deepEqual(
    parseGitSkillSource("https://github.com/org/repo/tree/dev/skills/bar"),
    {
      repoUrl: "https://github.com/org/repo.git",
      branch: "dev",
      subpath: "skills/bar",
    },
  );
  assert.throws(() => parseGitSkillSource("file:///etc/passwd"), /不支持的 Git 地址格式/);
});

test("SKILLS_PROBE_PY safely scans, writes converted multi-agent bundles, migrates legacy Gemini path, and removes skills", async () => {
  const fakeHome = await mkdtemp(path.join(tmpdir(), "scope-skills-home-"));
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  try {
    // Seed a legacy ~/.gemini/skills/old-skill
    const legacyDir = path.join(fakeHome, ".gemini", "skills", "old-skill");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      path.join(legacyDir, "SKILL.md"),
      "---\nname: old-skill\ndescription: Legacy gemini skill\n---\nHello legacy.\n",
      "utf8",
    );

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const run = async (payload) => {
      const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const res = await runLocalPython(SKILLS_PROBE_PY, [b64], 15_000);
      assert.equal(res.code, 0, res.stderr || res.stdout);
      return JSON.parse(res.stdout);
    };

    const scan1 = await run({ op: "scan" });
    assert.equal(scan1.targets.geminiLegacy.length, 1);
    assert.equal(scan1.targets.geminiLegacy[0].slug, "old-skill");

    const written = await run({
      op: "write_bundle",
      slug: "old-skill",
      mode: "copy",
      overwrite: true,
      removeLegacyGemini: true,
      perTarget: {
        agents: { "SKILL.md": "---\nname: old-skill\ndescription: Migrated\n---\nBody\n" },
        claude: { "SKILL.md": "---\nname: old-skill\ndescription: Migrated\n---\nBody\n" },
        codex: {
          "SKILL.md": "---\nname: old-skill\ndescription: Migrated\n---\nBody\n",
          "agents/openai.yaml": "interface:\n  display_name: Old Skill\n",
        },
        antigravity: { "SKILL.md": "---\nname: old-skill\ndescription: Migrated\n---\nBody\n" },
      },
    });
    assert.equal(written.ok, true);
    assert.equal(written.removedLegacyGemini, true);

    const scan2 = await run({ op: "scan" });
    assert.equal(scan2.targets.geminiLegacy.length, 0);
    assert.equal(scan2.targets.antigravity.length, 1);
    assert.equal(scan2.targets.codex[0].hasOpenAiYaml, true);

    const readRes = await run({ op: "read", slug: "old-skill", target: "codex" });
    assert.match(readRes.extraFiles["agents/openai.yaml"], /Old Skill/);

    const removed = await run({
      op: "remove",
      slug: "old-skill",
      targets: ["agents", "claude", "codex", "antigravity"],
    });
    assert.equal(removed.removed.length, 4);
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("skillsRoutes wires GET /api/skills and POST /api/skills/convert cleanly", async () => {
  const svc = createSkillsService({
    getSnapshot: () => ({ hosts: [] }),
    runSshCommand: async () => ({ code: 1, stdout: "", stderr: "unused" }),
  });
  let statusCode = 0;
  let payload = null;
  const handler = skillsRoutes(svc, {
    readJsonBody: async () => ({
      targetFormat: "codex",
      content: "# My Rule\n\nDo neat checks.",
      filename: "my-rule.md",
    }),
    jsonResponse: (_res, status, body) => {
      statusCode = status;
      payload = body;
    },
  });
  const handled = await handler(
    { method: "POST" },
    { setHeader() {} },
    new URL("http://127.0.0.1:4815/api/skills/convert"),
  );
  assert.equal(handled, true);
  assert.equal(statusCode, 200);
  assert.equal(payload.slug, "my-rule");
  assert.ok(payload.extraFiles["agents/openai.yaml"]);
});

test("createSkillsService calls runSshCommand with positional (alias, command, stdin, timeoutMs, maxStdout)", async () => {
  const calls = [];
  const svc = createSkillsService({
    getSnapshot: () => ({ hosts: [{ alias: "gpu-box", reachable: true }] }),
    hostRuntimeConfig: () => ({ preLaunchCommand: "export HTTP_PROXY=http://127.0.0.1:7890" }),
    runSshCommand: async (...args) => {
      calls.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          platform: "linux",
          home: "/home/dev",
          roots: {},
          targets: { agents: [], claude: [], codex: [], antigravity: [], geminiLegacy: [] },
        }),
        stderr: "",
      };
    },
  });
  const res = await svc.scanHost("gpu-box");
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  const [alias, command, stdin, timeoutMs, maxStdout] = calls[0];
  assert.equal(alias, "gpu-box");
  assert.match(command, /^python3 - '/);
  assert.equal(typeof stdin, "string");
  assert.equal(stdin, SKILLS_PROBE_PY);
  assert.equal(typeof timeoutMs, "number");
  assert.ok(maxStdout >= 2_000_000);
});
