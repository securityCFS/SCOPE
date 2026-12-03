# Peer Federation (experimental)

[English](./peer-federation.md) | [简体中文](./peer-federation.zh-CN.md)

Peer federation lets your SCOPE show and drive the hosts of **another person's SCOPE** (a *peer*) through that peer's Private Access Gateway. Typical use: a collaborator lends you GPU machines that their SCOPE already reaches over SSH, and you want to run agent sessions there from your own workbench without exchanging SSH keys.

```mermaid
flowchart LR
  You["Your SCOPE bridge"] -- "HTTPS /scope-api (outbound only)" --> GW["Peer private gateway"]
  GW --> PB["Peer bridge"] -- SSH --> GPU["Peer GPU host"]
```

## Security model

| Property | Behaviour |
| --- | --- |
| Direction | **Outbound only.** Your bridge polls the peer; the peer gets no access to your machine, hosts, or credentials. |
| Authentication | The peer's own gateway session, minted from a single-use `scope token --url` link and stored as `<state>/peers/<id>.cookie` (`0600`). |
| Allowed actions | Read: `/api/dialogue`, `/api/session/raw-context`. Write: `session/create`, `instruct`, `interrupt`, `queue/steer`, `queue/cancel`, `close`, and the **web terminal** (relayed to the peer gateway's own `/terminal`, never via local SSH). Everything else (files, attachments, port forwards, model/profile changes) is refused for peer hosts. |
| Write scope | Writes and terminals only on hosts listed in `allowedHosts`; new sessions and terminals start only under `allowedCwdPrefixes` (terminals default to the first prefix). With an empty list the peer is read-only. |
| Egress guard | Every forwarded body is scanned before it leaves. It blocks this machine's hostname, username, home directory and interface IPs, any other IPv4 address, e-mail addresses, private/public SSH keys, SSH host fingerprints, and common API tokens, plus your own `denylist` words. There is no per-request override. |
| SSH | `peer:*` aliases are rejected by the SSH transport, so a peer host can never be dialled directly. |
| Redirects | Peer responses are never followed across redirects; responses are capped at 8 MiB. |

Trust note: anything you send through federation runs under the **peer's** agent accounts on the **peer's** machines and is visible to the peer. Treat prompts as shared with them.

## Setup

1. Make sure the peer gateway is reachable (for Tailscale, ask the peer to share their SCOPE machine with you; keep `tailscale up --shields-up` on your side so the share stays one-way).
2. Register the peer and its write policy:

   ```sh
   scope peer add lab https://lab-scope.example.ts.net \
     --allow-host gpu-1 --allow-cwd /data/guest
   ```

3. Ask the peer for a single-use login link (`scope token --url https://lab-scope.example.ts.net`) and consume it within 10 minutes:

   ```sh
   scope peer login lab 'https://lab-scope.example.ts.net/?scope_login=…'
   ```

4. Restart or keep running `scope start`; within one poll interval (default 15 s) the peer hosts appear as `peer:lab/<alias>`.

## Terminal debugging from this machine

The peer's web terminal is available in three ways, all through the peer gateway (the peer only needs a stock SCOPE with its gateway running):

- **Workbench**: select a `peer:lab/<alias>` session and open **Peer Terminal**, or pick the peer host in the topbar **SSH Terminal**.
- **One-shot command** (scriptable, prints output and exits with the remote exit code):

  ```sh
  scope peer exec lab gpu-1 --cwd /data/guest -- nvidia-smi
  ```

- **Interactive shell** on your TTY (`Ctrl-]` disconnects):

  ```sh
  scope peer shell lab gpu-1 --cwd /data/guest
  ```

Terminal input passes the same egress guard. Keystrokes are scanned over a rolling window of the current line: the key that completes a sensitive string is dropped and the partially typed line is cleared on the peer with `Ctrl-U`. Output from the peer is not filtered.

Other commands: `scope peer list`, `scope peer check lab "prompt text"` (dry-run the guard), `scope peer logout lab`, `scope peer remove lab`. The bridge also exposes `GET /api/peers`, `POST /api/peers/login` and `POST /api/peers/logout`.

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

## Limitations

- Attachments, file browser, port forwarding and host maintenance are not federated.
- Session state refreshes on the poll interval plus immediately after each write; streaming is not proxied.
- Both sides should run compatible SCOPE versions; the peer needs no changes.
