import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { LOCAL_HOST } from "../lib/execution-host.js";
import {
  SHARE_CODE_PREFIX,
  analyzeBundleImport,
  buildSkillBundle,
  decodeSkillShareCode,
  encodeSkillShareCode,
  readSkillTree,
  resolveSkillBundleInput,
  scanSkillsForSecrets,
  validateSkillBundle,
} from "../bridge/skills/tree-bundle.mjs";
import { createSkillsService } from "../bridge/skills/service.mjs";
import { skillsRoutes } from "../bridge/skills/routes.mjs";

test("encodeSkillShareCode / decodeSkillShareCode round-trip and reject zip-bombs & path traversal", () => {
  const bundle = buildSkillBundle({
    title: "GPU Triage Kit",
    sourceHost: "gpu-01",
    tree: {
      branches: [{ id: "gpu-ops", label: "GPU 排障", parent: "workflows" }],
      assignments: { "nccl-debug": "gpu-ops" },
    },
    skills: [
      {
        slug: "nccl-debug",
        name: "NCCL Debug",
        description: "Diagnose NCCL timeouts",
        sourceFormat: "canonical",
        skillMd: "---\nname: nccl-debug\ndescription: Diagnose NCCL timeouts\n---\nCheck IB links.\n",
        extraFiles: {
          "references/ib.md": "# IB Checklist",
          "scripts/check.sh": "#!/usr/bin/env bash\necho ok\n",
        },
      },
    ],
  });

  const code = encodeSkillShareCode(bundle);
  assert.ok(code.startsWith(SHARE_CODE_PREFIX));
  const decoded = decodeSkillShareCode(code);
  assert.equal(decoded.title, "GPU Triage Kit");
  assert.equal(decoded.skills.length, 1);
  assert.equal(decoded.skills[0].slug, "nccl-debug");
  assert.deepEqual(decoded.skills[0].scriptFiles, ["scripts/check.sh"]);
  assert.equal(decoded.tree.assignments["nccl-debug"], "gpu-ops");

  // Zip-bomb (>5 MiB decompressed) rejected
  const huge = Buffer.alloc(6 * 1024 * 1024, "A");
  const bombCode = `${SHARE_CODE_PREFIX}${zlib.deflateRawSync(huge, { level: 9 }).toString("base64url")}`;
  assert.throws(() => decodeSkillShareCode(bombCode), /5 MiB/);

  // Path traversal rejected
  assert.throws(
    () =>
      validateSkillBundle({
        schema: "scope.skill_tree.v1",
        skills: [
          {
            slug: "evil",
            skillMd: "---\nname: evil\n---\nbody",
            extraFiles: { "../../.ssh/authorized_keys": "ssh-rsa AAA" },
          },
        ],
      }),
    /非法文件路径/,
  );
});

test("buildSkillBundle blocks export when API keys, tokens, private keys, or proxy passwords appear", () => {
  const samples = [
    "Use ANTHROPIC_API_KEY=sk-ant-api03-1234567890abcdef1234567890",
    "Token: ghp_1234567890abcdefghij1234567890",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    "export HTTPS_PROXY=http://alice:supersecret@10.0.0.1:7890",
  ];
  for (const leak of samples) {
    const findings = scanSkillsForSecrets([{ slug: "leaky", skillMd: leak, extraFiles: {} }]);
    assert.ok(findings.length > 0, `Expected secret finding for: ${leak}`);
    assert.throws(
      () =>
        buildSkillBundle({
          skills: [{ slug: "leaky", skillMd: leak, extraFiles: {} }],
        }),
      /敏感凭据/,
    );
  }
});

test("analyzeBundleImport classifies new, duplicate, and name conflicts with auto-rename and script warnings", () => {
  const bundle = buildSkillBundle({
    skills: [
      {
        slug: "fresh-skill",
        skillMd: "---\nname: fresh-skill\ndescription: New\n---\nHello\n",
        extraFiles: {},
      },
      {
        slug: "same-skill",
        skillMd: "---\nname: same-skill\ndescription: Same\n---\nIdentical\n",
        extraFiles: {},
      },
      {
        slug: "clash-skill",
        skillMd: "---\nname: clash-skill\ndescription: Incoming\n---\nDifferent body\n",
        extraFiles: { "scripts/run.py": "print('hi')\n" },
      },
    ],
  });
  const sameHash = bundle.skills.find((s) => s.slug === "same-skill").sha256;
  const preview = analyzeBundleImport(
    bundle,
    [
      { slug: "same-skill", targets: { agents: { sha256: sameHash } } },
      { slug: "clash-skill", targets: { agents: { sha256: "different-hash" } } },
    ],
    { onConflict: "rename" },
  );

  assert.equal(preview.totalSkills, 3);
  assert.equal(preview.conflictCount, 1);
  assert.equal(preview.duplicateCount, 1);
  assert.equal(preview.scriptSkillCount, 1);

  const bySlug = Object.fromEntries(preview.items.map((i) => [i.slug, i]));
  assert.equal(bySlug["fresh-skill"].conflict, "none");
  assert.equal(bySlug["fresh-skill"].action, "install");
  assert.equal(bySlug["same-skill"].conflict, "duplicate");
  assert.equal(bySlug["same-skill"].action, "skip");
  assert.equal(bySlug["clash-skill"].conflict, "name");
  assert.equal(bySlug["clash-skill"].targetSlug, "clash-skill-2");
  assert.deepEqual(bySlug["clash-skill"].scriptFiles, ["scripts/run.py"]);
});

test("resolveSkillBundleInput fetches GitHub Gist URLs and rejects arbitrary non-Gist URLs (SSRF guard)", async () => {
  const bundle = buildSkillBundle({
    skills: [{ slug: "gist-skill", skillMd: "---\nname: gist-skill\n---\nFrom gist\n", extraFiles: {} }],
  });
  const code = encodeSkillShareCode(bundle);
  const resolved = await resolveSkillBundleInput("https://gist.github.com/alice/0123456789abcdef", {
    fetchImpl: async (url) => {
      assert.equal(url, "https://api.github.com/gists/0123456789abcdef");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          files: { "bundle.txt": { filename: "bundle.txt", content: code } },
        }),
      };
    },
  });
  assert.equal(resolved.skills[0].slug, "gist-skill");

  // Reject private/metadata URLs
  await assert.rejects(
    () => resolveSkillBundleInput("http://169.254.169.254/latest/meta-data/"),
    /无法识别的导入内容/,
  );
});

test("end-to-end Skill Tree mutate + export share code + dry-run preview + import with rename & script quarantine", async () => {
  const fakeHome = await mkdtemp(path.join(tmpdir(), "scope-bundle-e2e-"));
  const treeFile = path.join(fakeHome, ".local", "state", "scope", "skill-tree.json");
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  try {
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    // Seed an existing skill with a companion reference + script
    const skillDir = path.join(fakeHome, ".agents", "skills", "triage-oom");
    await mkdir(path.join(skillDir, "references"), { recursive: true });
    await mkdir(path.join(skillDir, "scripts"), { recursive: true });
    await writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: triage-oom\ndescription: Diagnose CUDA OOM issues\n---\nCheck nvidia-smi first.\n",
      "utf8",
    );
    await writeFile(path.join(skillDir, "references", "notes.md"), "Keep batch size small.\n", "utf8");
    await writeFile(path.join(skillDir, "scripts", "dump.sh"), "#!/bin/sh\nnvidia-smi\n", "utf8");

    const svc = createSkillsService({
      getSnapshot: () => ({ hosts: [{ alias: LOCAL_HOST, reachable: true }] }),
      runSshCommand: async () => ({ code: 1, stdout: "", stderr: "unused" }),
      treeFilePath: treeFile,
    });

    // 1. Read-only GET returns default tree without creating file
    const initialTree = await svc.getSkillTree();
    assert.equal(initialTree.ok, true);
    assert.ok(initialTree.tree.branches.some((b) => b.id === "workflows"));

    // 2. Create custom branch & assign skill
    await svc.mutateSkillTree({ op: "upsert_branch", id: "gpu-ops", label: "GPU 排障", parent: "workflows" });
    await svc.mutateSkillTree({ op: "assign", slug: "triage-oom", branchId: "gpu-ops" });

    // Refuses mounting under protected guardrails branch
    await assert.rejects(
      () => svc.mutateSkillTree({ op: "upsert_branch", id: "bad-child", label: "Bad", parent: "guardrails" }),
      /安全红线/,
    );

    // 3. Export branch -> generates scope-st1: share code
    const exported = await svc.exportSkillBundle({
      host: LOCAL_HOST,
      branchId: "gpu-ops",
      title: "Team GPU Kit",
    });
    assert.equal(exported.ok, true);
    assert.ok(exported.shareCode.startsWith(SHARE_CODE_PREFIX));
    assert.equal(exported.stats.totalSkills, 1);
    assert.equal(exported.stats.scriptSkillCount, 1);

    // Modify local skill so re-importing triggers a name conflict
    await writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: triage-oom\ndescription: Local modified\n---\nLocal version.\n",
      "utf8",
    );

    // 4. Dry-run import preview detects name conflict + script warning
    const previewRes = await svc.importSkillBundle({
      host: LOCAL_HOST,
      payload: exported.shareCode,
      onConflict: "rename",
      dryRun: true,
    });
    assert.equal(previewRes.dryRun, true);
    assert.equal(previewRes.preview.conflictCount, 1);
    assert.equal(previewRes.preview.items[0].targetSlug, "triage-oom-2");
    assert.deepEqual(previewRes.preview.items[0].scriptFiles, ["scripts/dump.sh"]);

    // 5. Apply import with includeScripts: false (default quarantine) -> renames & strips scripts/dump.sh
    const applyRes = await svc.importSkillBundle({
      host: LOCAL_HOST,
      payload: exported.shareCode,
      targets: ["agents", "codex"],
      onConflict: "rename",
      includeScripts: false,
      dryRun: false,
    });
    assert.equal(applyRes.importedCount, 1);
    assert.equal(applyRes.imported[0].slug, "triage-oom-2");
    assert.deepEqual(applyRes.imported[0].strippedScripts, ["scripts/dump.sh"]);

    const importedRead = await svc.readSkill({ host: LOCAL_HOST, slug: "triage-oom-2", target: "codex" });
    assert.ok(importedRead.extraFiles["references/notes.md"]);
    assert.ok(importedRead.extraFiles["agents/openai.yaml"]);
    assert.equal(importedRead.extraFiles["scripts/dump.sh"], undefined);

    const persistedTree = await readSkillTree(treeFile);
    assert.equal(persistedTree.assignments["triage-oom-2"], "gpu-ops");

    // 6. Verify HTTP route wiring for GET /api/skills/tree
    let routeStatus = 0;
    let routeBody = null;
    const handler = skillsRoutes(svc, {
      readJsonBody: async () => ({}),
      jsonResponse: (_res, status, body) => {
        routeStatus = status;
        routeBody = body;
      },
    });
    const handled = await handler(
      { method: "GET" },
      { setHeader() {} },
      new URL("http://127.0.0.1:4815/api/skills/tree"),
    );
    assert.equal(handled, true);
    assert.equal(routeStatus, 200);
    assert.equal(routeBody.tree.assignments["triage-oom-2"], "gpu-ops");
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    await rm(fakeHome, { recursive: true, force: true });
  }
});
