#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { scanOutbound } from "../bridge/peers/egress-guard.mjs";
import { createPeerClient } from "../bridge/peers/peer-client.mjs";
import { execOnPeer, shellOnPeer } from "../bridge/peers/peer-terminal-client.mjs";
import { createPeerStore } from "../bridge/peers/peer-store.mjs";

const USAGE = `Usage: scope peer <command>

  add <id> <baseUrl> [--only-host H]... [--allow-host H]... [--allow-cwd DIR]... [--deny WORD]... [--poll SEC]
                     [--same-owner] [--cf-access-id ID --cf-access-secret SECRET] [--clear-headers]
                         Add or replace a peer SCOPE gateway (outbound only)
  login <id> <link>      Consume a single-use login link from the peer's \`scope token --url\`
  logout <id>            Forget the stored gateway session for a peer
  remove <id>            Remove a peer and its stored session
  list                   Show peers, policy and login state (never prints secrets)
  check <id> [text] [--file F]
                         Dry-run the outbound guard for that peer's policy
  exec <id> <host> [--cwd DIR] [--timeout SEC] -- <command...>
                         Run one command on a peer host via the peer's web terminal;
                         prints its output and exits with its exit code
  shell <id> <host> [--cwd DIR]
                         Interactive peer terminal on this TTY (Ctrl-] disconnects)

Peer hosts appear in the workbench as \`peer:<id>/<alias>\`. Write actions and
terminals are only allowed on --allow-host hosts, starting under --allow-cwd.`;

const BOOL_FLAGS = new Set(["--clear-headers", "--same-owner"]);

function flagValues(args, name) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && args[i + 1] !== undefined) values.push(args[(i += 1)]);
  }
  return values;
}

function positional(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (BOOL_FLAGS.has(args[i])) continue;
    if (args[i].startsWith("--")) i += 1;
    else out.push(args[i]);
  }
  return out;
}

async function main(argv) {
  const [command, ...allRest] = argv;
  // Everything after "--" is the remote command for `exec`, never parsed as flags.
  const separator = allRest.indexOf("--");
  const rest = separator >= 0 ? allRest.slice(0, separator) : allRest;
  const remoteCommand = separator >= 0 ? allRest.slice(separator + 1).join(" ") : "";
  const stateDir = path.resolve(process.env.SCOPE_STATE_DIR || ".scope");
  const store = createPeerStore(stateDir);
  const args = positional(rest);
  const findPeer = async (id) => {
    const peer = (await store.readConfig()).peers.find((item) => item.id === id);
    if (!peer) throw new Error(`未知 peer：${id}（先运行 scope peer add）`);
    return peer;
  };

  switch (command) {
    case "add": {
      const [id, baseUrl] = args;
      if (!id || !baseUrl) throw new Error(USAGE);
      const existing = (await store.readConfig()).peers.find((item) => item.id === id);
      const poll = flagValues(rest, "--poll")[0];
      const onlyHostFlags = flagValues(rest, "--only-host");
      const hostFlags = flagValues(rest, "--allow-host");
      const cwdFlags = flagValues(rest, "--allow-cwd");
      const denyFlags = flagValues(rest, "--deny");
      const peer = await store.upsertPeer({
        ...(existing || {}),
        id,
        baseUrl,
        visibleHosts: [...new Set([...(existing?.visibleHosts || []), ...onlyHostFlags])],
        allowedHosts: [...new Set([...(existing?.allowedHosts || []), ...hostFlags])],
        allowedCwdPrefixes: [...new Set([...(existing?.allowedCwdPrefixes || []), ...cwdFlags])],
        denylist: [...new Set([...(existing?.denylist || []), ...denyFlags])],
        sameOwner: rest.includes("--same-owner") ? true : Boolean(existing?.sameOwner),
        ...(poll ? { pollSeconds: Number(poll) } : {}),
      });
      if (rest.includes("--clear-headers")) {
        await store.clearHeaders(peer.id);
      }
      const cfId = flagValues(rest, "--cf-access-id")[0];
      const cfSecret = flagValues(rest, "--cf-access-secret")[0];
      if (cfId || cfSecret) {
        if (!cfId || !cfSecret) {
          throw new Error("请同时提供 --cf-access-id 与 --cf-access-secret");
        }
        const prevHeaders = await store.readHeaders(peer.id);
        await store.writeHeaders(peer.id, {
          ...prevHeaders,
          "CF-Access-Client-Id": cfId,
          "CF-Access-Client-Secret": cfSecret,
        });
      }
      console.log(`peer ${peer.id} 已保存到 ${store.configFile}`);
      return;
    }
    case "login": {
      const [id, link] = args;
      if (!id || !link) throw new Error(USAGE);
      const peer = await findPeer(id);
      const headers = await store.readHeaders(peer.id);
      const cookie = await createPeerClient().login(peer, link, { headers });
      await store.writeCookie(peer.id, cookie);
      console.log(`peer ${peer.id} 登录成功；会话已以 0600 权限保存`);
      return;
    }
    case "logout": {
      const peer = await findPeer(args[0]);
      await store.clearCookie(peer.id);
      console.log(`peer ${peer.id} 已退出登录`);
      return;
    }
    case "remove": {
      await store.removePeer(args[0]);
      console.log(`peer ${args[0]} 已移除`);
      return;
    }
    case "list": {
      const { peers } = await store.readConfig();
      if (!peers.length) console.log("（尚未配置 peer）");
      for (const peer of peers) {
        const loggedIn = Boolean(await store.readCookie(peer.id));
        const headers = await store.readHeaders(peer.id);
        const hasCfAccess = Boolean(headers["CF-Access-Client-Id"]);
        console.log(
          [
            `${peer.id}  ${peer.baseUrl}  ${loggedIn ? "已登录" : "未登录"}${peer.sameOwner ? "  (sameOwner)" : ""}${hasCfAccess ? "  (CF-Access Service Token)" : ""}`,
            ...(peer.visibleHosts?.length ? [`  visibleHosts: ${peer.visibleHosts.join(", ")}`] : []),
            `  allowedHosts: ${peer.allowedHosts.join(", ") || "(无，仅只读)"}`,
            `  allowedCwdPrefixes: ${peer.allowedCwdPrefixes.join(", ") || "(无，禁止新建会话)"}`,
            `  denylist: ${peer.denylist.length} 项；pollSeconds: ${peer.pollSeconds}`,
          ].join("\n"),
        );
      }
      return;
    }
    case "check": {
      const peer = await findPeer(args[0]);
      const file = flagValues(rest, "--file")[0];
      const text = file ? await readFile(file, "utf8") : args.slice(1).join(" ");
      const reasons = scanOutbound(text, {
        denylist: peer.denylist,
        allowIps: peer.allowIps,
        ...(peer.sameOwner ? { identifiers: [] } : {}),
      });
      if (reasons.length) {
        console.error(`会被拦截：${reasons.join("；")}`);
        process.exitCode = 3;
      } else {
        console.log("ok：未发现敏感内容");
      }
      return;
    }
    case "exec": {
      const [id, host] = args;
      if (!id || !host || !remoteCommand.trim()) throw new Error(USAGE);
      const peer = await findPeer(id);
      const cookie = await store.readCookie(peer.id);
      if (!cookie) throw new Error(`peer ${peer.id} 尚未登录（scope peer login）`);
      const headers = await store.readHeaders(peer.id);
      const timeout = Number(flagValues(rest, "--timeout")[0]);
      try {
        const result = await execOnPeer(
          peer,
          cookie,
          {
            host: `peer:${peer.id}/${host}`,
            cwd: flagValues(rest, "--cwd")[0] || "",
            command: remoteCommand,
            ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout * 1000 } : {}),
          },
          { headers },
        );
        if (result.output) process.stdout.write(`${result.output}\n`);
        process.exitCode = result.exitCode;
      } catch (error) {
        if (error.output) process.stderr.write(`${error.output}\n`);
        throw error;
      }
      return;
    }
    case "shell": {
      const [id, host] = args;
      if (!id || !host) throw new Error(USAGE);
      const peer = await findPeer(id);
      const cookie = await store.readCookie(peer.id);
      if (!cookie) throw new Error(`peer ${peer.id} 尚未登录（scope peer login）`);
      const headers = await store.readHeaders(peer.id);
      await shellOnPeer(
        peer,
        cookie,
        {
          host: `peer:${peer.id}/${host}`,
          cwd: flagValues(rest, "--cwd")[0] || "",
        },
        { headers },
      );
      return;
    }
    default:
      console.log(USAGE);
      if (command && command !== "help") process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`[scope peer] ${error.message}`);
  process.exit(1);
});
