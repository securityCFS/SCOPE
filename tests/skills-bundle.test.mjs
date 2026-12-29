import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { LOCAL_HOST } from "../lib/execution-host.js";
import { jsonResponse, readJsonBody, requestHandler } from "../bridge/http.mjs";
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
      branches: [{ id: "gpu-ops", label: "GPU Ops", parent: "workflows" }],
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
    /Unsafe file path/,
  );
});

test("buildSkillBundle blocks export when API keys, tokens, private keys, or proxy passwords appear", () => {
  // Build synthetic test fixtures dynamically so static repo secret scanners do not flag test literals.
  const samples = [
    `Use ANTHROPIC_API_KEY=${["sk", "ant", "api03", "1234567890abcdef1234567890"].join("-")}`,
    `Token: ${"ghp"}_${"1234567890abcdefghij1234567890"}`,
    `${"-----BEGIN"} OPENSSH ${"PRIVATE KEY-----"}\nabc\n${"-----END"} OPENSSH ${"PRIVATE KEY-----"}`,
    `export HTTPS_PROXY=http://alice:${"supersecret"}@10.0.0.1:7890`,
  ];
  for (const leak of samples) {
    const findings = scanSkillsForSecrets([{ slug: "leaky", skillMd: leak, extraFiles: {} }]);
    assert.ok(findings.length > 0, `Expected secret finding for: ${leak}`);
    assert.throws(
      () =>
        buildSkillBundle({
          skills: [{ slug: "leaky", skillMd: leak, extraFiles: {} }],
        }),
      /Potential secret detected/,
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
    /Unrecognized bundle input/,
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
    await svc.mutateSkillTree({ op: "upsert_branch", id: "gpu-ops", label: "GPU Ops", parent: "workflows" });
    await svc.mutateSkillTree({ op: "assign", slug: "triage-oom", branchId: "gpu-ops" });

    // Refuses mounting under protected guardrails branch
    await assert.rejects(
      () => svc.mutateSkillTree({ op: "upsert_branch", id: "bad-child", label: "Bad", parent: "guardrails" }),
      /protected guardrails/,
    );

    // Refuses bulk-exporting protected guardrails branch
    await assert.rejects(
      () => svc.exportSkillBundle({ host: LOCAL_HOST, branchId: "guardrails" }),
      /Protected guardrails branch cannot be bulk-exported/,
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

test("resolveSkillBundleInput blocks circular/nested Gist recursion and handles truncated Gists safely", async () => {
  let fetches = 0;
  await assert.rejects(
    () =>
      resolveSkillBundleInput("gist:0123456789abcdef", {
        fetchImpl: async () => {
          fetches += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              files: { "ptr.txt": { filename: "ptr.txt", content: "gist:0123456789abcdef" } },
            }),
          };
        },
      }),
    /Nested remote Gist references/,
  );
  assert.equal(fetches, 1);

  const bundle = buildSkillBundle({
    skills: [{ slug: "trunc-skill", skillMd: "---\nname: trunc-skill\n---\nFull body\n", extraFiles: {} }],
  });
  const rawUrl = "https://gist.githubusercontent.com/alice/0123456789abcdef/raw/bundle.scope-skills.json";
  const resolved = await resolveSkillBundleInput("https://gist.github.com/alice/0123456789abcdef", {
    fetchImpl: async (url, opts) => {
      assert.equal(opts?.redirect, "error");
      if (url === "https://api.github.com/gists/0123456789abcdef") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            files: {
              "bundle.scope-skills.json": {
                filename: "bundle.scope-skills.json",
                truncated: true,
                raw_url: rawUrl,
                content: "{truncated",
              },
            },
          }),
        };
      }
      assert.equal(url, rawUrl);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(bundle),
      };
    },
  });
  assert.equal(resolved.skills[0].slug, "trunc-skill");
});

test("hardened import & tree edge cases: empty selectedSlugs, host write failures, Chinese branches, child-before-parent merge, serialized locks, and >256KB HTTP JSON import", async () => {
  const fakeHome = await mkdtemp(path.join(tmpdir(), "scope-bundle-hardening-"));
  const treeFile = path.join(fakeHome, ".scope", "skill-tree.json");
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  try {
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const svc = createSkillsService({
      getSnapshot: () => ({
        hosts: [
          { alias: LOCAL_HOST, reachable: true },
          { alias: "remote-fail", reachable: true },
        ],
      }),
      runSshCommand: async () => ({ code: 1, stdout: "", stderr: "Permission denied" }),
      treeFilePath: treeFile,
    });

    // 1. Pure Chinese branch label creates deterministic valid slug and serializes concurrent mutations
    const [r1, r2] = await Promise.all([
      svc.mutateSkillTree({ op: "upsert_branch", id: "论文写作", label: "论文写作", parent: "root" }),
      svc.mutateSkillTree({ op: "upsert_branch", id: "算力排障", label: "算力排障", parent: "workflows" }),
    ]);
    const finalTree = r2.tree || r1.tree;
    const cnBranch = finalTree.branches.find((b) => b.label === "论文写作");
    const opsBranch = finalTree.branches.find((b) => b.label === "算力排障");
    assert.ok(cnBranch && /^branch-[0-9a-f]{8}$/.test(cnBranch.id));
    assert.ok(opsBranch && opsBranch.parent === "workflows");

    const smallBundle = buildSkillBundle({
      skills: [
        { slug: "alpha-skill", skillMd: "---\nname: alpha-skill\n---\nAlpha\n", extraFiles: {} },
        { slug: "beta-skill", skillMd: "---\nname: beta-skill\n---\nBeta\n", extraFiles: {} },
      ],
    });

    // 2. Explicit empty selectedSlugs: [] imports 0 skills (never falls back to importing all)
    const emptyRes = await svc.importSkillBundle({
      host: LOCAL_HOST,
      payload: smallBundle,
      targets: ["agents"],
      selectedSlugs: [],
    });
    assert.equal(emptyRes.importedCount, 0);

    // 3. When all target hosts fail to write, importedCount is 0 and failedCount / hostErrors report failure
    const failRes = await svc.importSkillBundle({
      host: LOCAL_HOST,
      targetHosts: ["remote-fail"],
      payload: smallBundle,
      targets: ["agents"],
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.importedCount, 0);
    assert.equal(failRes.failedCount, 2);
    assert.ok(failRes.hostErrors.some((msg) => msg.includes("Permission denied")));

    // 4. Child-before-parent branch order in bundle.tree.branches preserves parent hierarchy on mergeTree
    const orderedBundle = {
      schema: "scope.skill_tree.v1",
      title: "Nested Order Test",
      tree: {
        branches: [
          { id: "child-br", label: "Child", parent: "parent-br" },
          { id: "parent-br", label: "Parent", parent: "workflows" },
        ],
        assignments: { "nested-skill": "child-br" },
      },
      skills: [{ slug: "nested-skill", skillMd: "---\nname: nested-skill\n---\nNested\n", extraFiles: {} }],
    };
    const mergedRes = await svc.importSkillBundle({
      host: LOCAL_HOST,
      payload: orderedBundle,
      targets: ["agents"],
      mergeTree: true,
    });
    assert.equal(mergedRes.importedCount, 1);
    assert.equal(
      mergedRes.tree.branches.find((b) => b.id === "child-br")?.parent,
      "parent-br",
    );
    assert.equal(
      mergedRes.tree.branches.find((b) => b.id === "parent-br")?.parent,
      "workflows",
    );

    // 5. >256 KB uncompressed JSON bundle succeeds over real HTTP route (/api/skills/bundle/import)
    const bigSkills = Array.from({ length: 12 }, (_, idx) => ({
      slug: `large-doc-${idx + 1}`,
      skillMd:
        `---\nname: large-doc-${idx + 1}\n---\n` +
        "Detailed reference line for portable skill bundle verification.\n".repeat(450),
      extraFiles: {},
    }));
    const bigBundle = buildSkillBundle({ skills: bigSkills });
    const rawBody = JSON.stringify({ host: LOCAL_HOST, payload: bigBundle, dryRun: true });
    assert.ok(Buffer.byteLength(rawBody, "utf8") > 300_000);

    const route = skillsRoutes(svc, { readJsonBody, jsonResponse });
    const srv = http.createServer(
      requestHandler(
        async (req, res, url) => {
          if (!(await route(req, res, url))) jsonResponse(res, 404, { error: "not found" });
        },
        { host: "127.0.0.1", trustedOrigins: new Set() },
      ),
    );
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    try {
      const port = srv.address().port;
      const resp = await fetch(`http://127.0.0.1:${port}/api/skills/bundle/import`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      assert.equal(resp.status, 200);
      const data = await resp.json();
      assert.equal(data.preview.totalSkills, 12);
    } finally {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    }
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    await rm(fakeHome, { recursive: true, force: true });
  }
});
