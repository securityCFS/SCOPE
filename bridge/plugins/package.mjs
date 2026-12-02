import { createHash } from "node:crypto";
import { lstatSync, readFileSync, mkdirSync, writeFileSync, renameSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";

const idPattern = /^[a-z][a-z0-9-]{1,63}$/;
const reserved = new Set(["aliyun-dlc", "git-worktree", "agent-collab", "google-colab"]);
const fail = (message) => { throw new Error(message); };
const hash = (value) => createHash("sha256").update(value).digest("hex");

function validateSettingField(field, protocolVersion) {
  const allowedTypes =
    protocolVersion >= 3
      ? ["text", "ssh-host", "boolean", "select", "secret"]
      : protocolVersion >= 2
        ? ["text", "ssh-host", "boolean", "select"]
        : ["text", "ssh-host"];
  if (
    !field ||
    typeof field.key !== "string" ||
    !/^[a-z][a-zA-Z0-9-]{0,63}$/.test(field.key) ||
    !allowedTypes.includes(field.type) ||
    typeof field.label !== "string"
  ) {
    fail("不支持的插件设置字段");
  }
  if (field.default !== undefined && typeof field.default !== "string") {
    fail("设置默认值必须是字符串");
  }
  if (field.type === "secret" && field.default) {
    fail("secret 设置字段不能在清单中硬编码默认值");
  }
  if (field.type === "select") {
    if (
      !Array.isArray(field.options) ||
      !field.options.length ||
      field.options.some(
        (opt) => !opt || typeof opt.value !== "string" || typeof opt.label !== "string",
      )
    ) {
      fail("select 设置字段需要有效的 options 列表");
    }
  }
}

function validateExternalSlots(slots, actions, protocolVersion, capabilities = []) {
  if (slots === undefined) return;
  if (protocolVersion < 2) fail("slots 声明需要插件协议 v2 或 v3");
  if (!slots || typeof slots !== "object" || Array.isArray(slots)) fail("无效的 slots 声明");
  const actionIds = new Set(actions.map((a) => a.id));
  const caps = new Set(capabilities);
  for (const key of Object.keys(slots)) {
    if (!["newSession", "conversationPanel", "topbarPanel"].includes(key)) {
      fail(`不支持的插件插槽：${key}`);
    }
    if (key === "topbarPanel" && protocolVersion < 3) {
      fail("topbarPanel 插槽需要插件协议 v3");
    }
    const slot = slots[key];
    if (
      !slot ||
      typeof slot !== "object" ||
      typeof slot.id !== "string" ||
      !idPattern.test(slot.id) ||
      typeof slot.label !== "string" ||
      !slot.label.trim() ||
      slot.label.length > 80 ||
      typeof slot.action !== "string" ||
      !actionIds.has(slot.action)
    ) {
      fail(`插槽 ${key} 声明无效`);
    }
    if (slot.live !== undefined) {
      if (typeof slot.live !== "boolean") {
        fail(`插槽 ${key} 的 live 字段必须是布尔值`);
      }
      if (slot.live) {
        if (key === "newSession") {
          fail("newSession 插槽不支持 live 实时流");
        }
        if (protocolVersion < 3) {
          fail("live 实时面板需要插件协议 v3");
        }
        if (!caps.has("events:publish")) {
          fail("开启 live 实时面板需要在 capabilities 中声明 events:publish");
        }
      }
    }
  }
}

export function validatePackageManifest(m) {
  if (!m || ![1, 2, 3].includes(m.protocolVersion)) {
    fail("仅支持 SCOPE 插件协议 v1 / v2 / v3；其他生态插件需要适配");
  }
  if (typeof m.id !== "string" || !idPattern.test(m.id) || reserved.has(m.id)) {
    fail("插件 ID 无效或与内置插件冲突");
  }
  for (const field of ["name", "version", "description"]) {
    if (typeof m[field] !== "string" || !m[field].trim() || m[field].length > 1000) {
      fail(`清单缺少有效的 ${field}`);
    }
  }
  for (const field of ["capabilities", "permissions"]) {
    if (!Array.isArray(m[field]) || m[field].some((v) => typeof v !== "string" || v.length > 500)) {
      fail(`无效的 ${field}`);
    }
  }
  if (!Array.isArray(m.settings) || !Array.isArray(m.actions)) {
    fail("清单需要 settings 和 actions");
  }
  for (const field of m.settings) {
    validateSettingField(field, m.protocolVersion);
  }
  if (new Set(m.settings.map((f) => f.key)).size !== m.settings.length) {
    fail("设置字段重复");
  }
  for (const a of m.actions) {
    if (
      !a ||
      typeof a.id !== "string" ||
      !idPattern.test(a.id) ||
      typeof a.label !== "string" ||
      typeof a.result !== "string"
    ) {
      fail("无效的插件操作");
    }
    if (a.concurrency !== undefined && !["serial", "parallel"].includes(a.concurrency)) {
      fail("无效的插件操作并发模式");
    }
    if (a.surface !== undefined) {
      if (!["card", "slot"].includes(a.surface)) {
        fail("无效的插件操作展示位置（仅支持 card / slot）");
      }
      if (a.surface === "slot" && m.protocolVersion < 3) {
        fail("actions[].surface = slot 需要插件协议 v3");
      }
    }
  }
  if (new Set(m.actions.map((a) => a.id)).size !== m.actions.length) {
    fail("插件操作重复");
  }
  if (m.view) fail("外部插件暂不支持自定义页面；请使用 json/v1 或 slots 声明式面板");
  validateExternalSlots(m.slots, m.actions, m.protocolVersion, m.capabilities);
  if (!Array.isArray(m.files) || !m.files.length || m.files.length > 100) {
    fail("files 必须明确列出 1–100 个文件");
  }
  for (const file of m.files) {
    if (
      typeof file !== "string" ||
      !/^[a-zA-Z0-9_-][a-zA-Z0-9_./-]*\.(mjs|js|json|md|css|svg)$/.test(file) ||
      file
        .split("/")
        .some(
          (p) =>
            !p ||
            p.endsWith(".") ||
            /^(node_modules|\.git|\.scope)$/i.test(p) ||
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p),
        ) ||
      /(^|\/)(auth|credentials|secrets?|tokens?|config)\.json$/i.test(file) ||
      /^(scope-plugin|receipt)\.json$/i.test(file)
    ) {
      fail("files 包含不支持的路径或私密配置文件");
    }
  }
  if (new Set(m.files.map((file) => file.toLowerCase())).size !== m.files.length) {
    fail("files 不能包含大小写冲突的路径");
  }
  if (!m.files.includes(m.entry) || !m.entry.endsWith(".mjs")) {
    fail("entry 必须是 files 中的 .mjs 文件");
  }
  return m;
}

function regularFile(root, file) {
  let current = root;
  for (const part of file.split("/")) {
    current = path.join(current, part);
    if (lstatSync(current).isSymbolicLink()) fail("插件不能包含符号链接或目录联接");
  }
  const stat = lstatSync(current);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) fail("插件文件必须是小于 2 MB 的普通文件");
  return readFileSync(current);
}

/** Reads declarations and bytes only. Never imports code or runs install scripts. */
export function inspectPackage(directory) {
  const root = path.resolve(directory);
  if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) fail("请选择普通插件目录");
  const manifest = validatePackageManifest(JSON.parse(regularFile(root, "scope-plugin.json").toString("utf8")));
  if (manifest.files.includes("scope-plugin.json")) fail("清单不需要列入 files");
  const files = new Map(manifest.files.map((file) => [file, regularFile(root, file)]));
  const size = [...files.values()].reduce((n, data) => n + data.length, 0);
  if (size > 10 * 1024 * 1024) fail("插件包不能超过 10 MB");
  const digest = hash(JSON.stringify(manifest) + [...files].map(([file, data]) => `${file}:${hash(data)}`).join("\n"));
  return { manifest, files, digest, size };
}

function writeStagedPackage(inspected, root) {
  const staging = path.join(root, `.install-${inspected.manifest.id}-${Date.now()}`);
  mkdirSync(staging);
  for (const [file, data] of inspected.files) {
    const target = path.join(staging, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data, { mode: 0o600 });
  }
  writeFileSync(path.join(staging, "scope-plugin.json"), JSON.stringify(inspected.manifest, null, 2));
  writeFileSync(path.join(staging, "receipt.json"), JSON.stringify({ digest: inspected.digest, installedAt: new Date().toISOString() }));
  return staging;
}

export function installPackage(directory, stateDirectory) {
  const inspected = inspectPackage(directory);
  const root = path.join(stateDirectory, "extensions");
  mkdirSync(root, { recursive: true });
  const destination = path.join(root, inspected.manifest.id);
  if (existsSync(destination)) fail("此插件已安装；请先停用并移除旧版本，或使用 plugin update 原地升级");
  const staging = writeStagedPackage(inspected, root);
  renameSync(staging, destination);
  return { id: inspected.manifest.id, digest: inspected.digest, restartRequired: true };
}

export function updatePackage(directory, stateDirectory) {
  const inspected = inspectPackage(directory);
  const root = path.join(stateDirectory, "extensions");
  mkdirSync(root, { recursive: true });
  const destination = path.join(root, inspected.manifest.id);
  const staging = writeStagedPackage(inspected, root);
  let archivedPath = null;
  if (existsSync(destination)) {
    const archive = path.join(stateDirectory, "extensions-removed");
    mkdirSync(archive, { recursive: true });
    archivedPath = path.join(archive, `${inspected.manifest.id}-${Date.now()}`);
    renameSync(destination, archivedPath);
  }
  try {
    renameSync(staging, destination);
  } catch (error) {
    if (archivedPath && existsSync(archivedPath) && !existsSync(destination)) {
      renameSync(archivedPath, destination);
    }
    throw error;
  }
  return {
    id: inspected.manifest.id,
    version: inspected.manifest.version,
    digest: inspected.digest,
    updated: Boolean(archivedPath),
    configurationPreserved: true,
    restartRequired: true,
  };
}

export function installedPackages(stateDirectory) {
  const root = path.join(stateDirectory, "extensions");
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((id) => idPattern.test(id)).map((id) => {
    try {
      const directory = path.join(root, id);
      const inspected = inspectPackage(directory);
      const receipt = JSON.parse(regularFile(directory, "receipt.json").toString("utf8"));
      if (inspected.manifest.id !== id || receipt.digest !== inspected.digest) {
        fail("插件文件与安装记录不一致，请重新导入");
      }
      return { id, directory, manifest: inspected.manifest, digest: inspected.digest };
    } catch (error) {
      return { id, error: error.message };
    }
  });
}

export function removePackage(id, stateDirectory) {
  if (!idPattern.test(id) || reserved.has(id)) fail("无效的外部插件 ID");
  const source = path.join(stateDirectory, "extensions", id);
  const archive = path.join(stateDirectory, "extensions-removed");
  mkdirSync(archive, { recursive: true });
  renameSync(source, path.join(archive, `${id}-${Date.now()}`));
  return { id, restartRequired: true, configurationPreserved: true };
}
