# Peer 联邦（实验性）

[English](./peer-federation.md) | [简体中文](./peer-federation.zh-CN.md)

Peer 联邦让你的 SCOPE 通过**另一个人的 SCOPE**（peer）的私有网关，查看并驱动对方管理的主机。典型场景：合作者把他 SCOPE 已经能 SSH 到的 GPU 机器借给你用，你想在自己的工作台里直接在那些机器上跑 Agent 会话，而双方不需要交换 SSH 密钥。

```mermaid
flowchart LR
  You["你的 SCOPE Bridge"] -- "HTTPS /scope-api（仅出站）" --> GW["对方私有网关"]
  GW --> PB["对方 Bridge"] -- SSH --> GPU["对方 GPU 主机"]
```

## 安全模型

| 维度 | 行为 |
| --- | --- |
| 方向 | **仅出站。** 你的 Bridge 主动轮询对方；对方不会获得访问你的机器、主机或凭据的任何能力。 |
| 鉴权 | 使用对方网关自己的会话：由一次性 `scope token --url` 链接换取，保存在 `<state>/peers/<id>.cookie`（`0600`）。 |
| 允许的操作 | 读：`/api/dialogue`、`/api/session/raw-context`。写：`session/create`、`instruct`、`interrupt`、`queue/steer`、`queue/cancel`、`close`，以及 **Web 终端**（转发到对方网关自带的 `/terminal`，绝不经本机 SSH）。其余操作（文件、附件、端口转发、模型/Profile 切换等）对 peer 主机一律拒绝。 |
| 写入范围 | 写操作和终端只能用于 `allowedHosts` 中的主机；新建会话和终端的起始目录必须在 `allowedCwdPrefixes` 之下（终端默认用第一个前缀）。列表为空时该 peer 只读。 |
| 出口防护 | 每个转发请求在离开本机前都会被扫描：本机主机名、用户名、家目录、网卡 IP、任何其他 IPv4 地址、邮箱、SSH 私钥/公钥、SSH 主机指纹、常见 API Token，以及你在 `denylist` 中追加的词，命中即拦截，没有单次绕过开关。 |
| SSH | SSH 传输层拒绝 `peer:*` 别名，peer 主机永远不会被直接拨号。 |
| 重定向 | 不跟随对方的任何重定向；响应上限 8 MiB。 |

信任提示：通过联邦发出的一切内容都在**对方的机器**上、以**对方的 Agent 账号**运行，对方可以看到。请把提示词当作与对方共享的内容。

## 配置步骤

1. 确保能访问对方网关（Tailscale 场景：请对方把运行 SCOPE 的机器共享给你；你这边保持 `tailscale up --shields-up`，使共享保持单向）。
2. 登记 peer 及写入策略：

   ```sh
   scope peer add lab https://lab-scope.example.ts.net \
     --allow-host gpu-1 --allow-cwd /data/guest
   ```

3. 请对方生成一次性登录链接（`scope token --url https://lab-scope.example.ts.net`），10 分钟内使用：

   ```sh
   scope peer login lab 'https://lab-scope.example.ts.net/?scope_login=…'
   ```

4. 保持 `scope start` 运行；一个轮询周期内（默认 15 秒）对方主机会以 `peer:lab/<alias>` 出现在工作台中。

## 在本机通过终端调试

对方的 Web 终端有三种用法，全部经对方网关转发（对方只需运行原版 SCOPE 及其网关）：

- **工作台**：选中 `peer:lab/<alias>` 的会话，打开 **Peer 终端**；或在顶栏 **SSH 终端** 中选择 peer 主机。
- **单条命令**（可脚本化，打印输出并以远端退出码退出）：

  ```sh
  scope peer exec lab gpu-1 --cwd /data/guest -- nvidia-smi
  ```

- **交互式 shell**，绑定当前 TTY（`Ctrl-]` 断开）：

  ```sh
  scope peer shell lab gpu-1 --cwd /data/guest
  ```

终端输入同样经过出口防护：按当前行的滑动窗口扫描逐键输入，凑成敏感字符串的那个按键会被丢弃，并向对方发送 `Ctrl-U` 清空已输入的半行。对方的输出不做过滤。

其他命令：`scope peer list`、`scope peer check lab "提示词"`（试运行出口防护）、`scope peer logout lab`、`scope peer remove lab`。Bridge 同时提供 `GET /api/peers`、`POST /api/peers/login`、`POST /api/peers/logout`。

## `peers.json`

```json
{
  "peers": [
    {
      "id": "lab",
      "baseUrl": "https://lab-scope.example.ts.net",
      "allowedHosts": ["gpu-1"],
      "allowedCwdPrefixes": ["/data/guest"],
      "denylist": ["my-project-codename"],
      "allowIps": [],
      "pollSeconds": 15
    }
  ]
}
```

## 当前限制

- 附件、文件浏览、端口转发和主机维护不走联邦。
- 会话状态按轮询周期刷新，每次写操作后立即刷新一次；不代理流式事件。
- 对方无需任何改动，使用原版 SCOPE 即可。
