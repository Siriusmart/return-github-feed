---
title: Cloud deployment and team access
description: Run npx -y superhive on a cloud server, set the owner password from the one-time link it prints, then sign in from any address and invite your team.
---

Run one Hive on a cloud server; your team opens the same address in a browser to discuss work, assign tasks and receive results. Agents can stay on personal computers, so **you need not move everyone's projects and model accounts to the server**. This is for trusted teams, not a public SaaS with strict tenant isolation.

![Cloud architecture: browsers reach Hive Server in the cloud; agents on personal computers or the server connect through Bridge, keeping projects and model sessions on the execution machine. Concept diagram, not a screenshot.](/media/architecture/cloud-deployment.svg)

## Three steps

You need a Linux cloud server with Node.js **22.12+** (check `node --version`) and TCP **8787** open in the cloud security group.

### 1. Start Hive on the server

```bash
npx -y superhive
```

- It runs in the background by default, listens on `0.0.0.0:8787`, and keeps running after you log out of SSH. The terminal prints the web address, log location, stop command (`npx superhive stop`) and a **one-time link to set the owner password**:

  ```text
  [hive] … http://172.16.0.8:8787/?setup=…
  ```

- You don't need `--public-url`: invite and sign-in links and agent commands use the address you opened in the browser. Add it when you have a domain or connect an IM such as Feishu (card links have no browser address to go by).
- For the short command, run `npm i -g superhive` first; `hive start` then does the same thing.

### 2. Open the link and set the owner password

Replace the address in the printed link with the server's public IP and open it in a browser on your own computer, for example `http://SERVER_PUBLIC_IP:8787/?setup=…`. Only the part after `?setup=` matters.

Choose a password of at least 8 characters and click **Save and enter**; you are in as the owner. **The link works once** and stops working as soon as the password is set. A Server restart prints a new link until a password is set.

You can also set it on the server without the link:

```bash
npx superhive owner password
```

In scripts, preset it with an environment variable: `HIVE_OWNER_PASSWORD='…' npx -y superhive`. The Server removes it from its own environment after reading it, so the agents it starts never see it.

### 3. Sign in with the password on the public address

Open `http://SERVER_PUBLIC_IP:8787`, click **Owner sign-in** on the Invite required page and enter the password. Each sign-in is a separate owner device: the bottom-left avatar → **Sign in on another device** lists them and signs them out one by one. Device sessions last up to 30 days and expire after 7 idle days; then just enter the password again.

![Owner sign-in page in an isolated demo: below the Invite required explanation is an Owner sign-in button that opens a password field.](/media/interface/cloud-owner-login.png)

- Change the password under **Owner password** in the same dialog. Other devices that signed in with the old password are signed out; devices signed in by QR code or Feishu are not affected.
- Forgot it? Run `npx superhive owner password` on the server.
- Without a password, the Invite required page still offers **Owner sign-in**; opening it says where to set a password (Settings → Devices → Owner password, on the computer running Hive or on a device that's already signed in). If all you have is the token, choose **Use the owner access token instead** and paste the Join Token. This also becomes an owner device that you can see and sign out like a password sign-in, and the browser doesn't keep the token itself; browsers where an older version saved it switch over the next time they open.
- After 5 wrong attempts you have to wait before trying again, longer each time; across all sources at most 50 wrong attempts are allowed in 10 minutes.

:::caution[Port 8787 is plain HTTP]
This setup is fine for trying it out. The password, sessions and invite links are not encrypted on the public network, so someone on the same network could intercept them. For long-term use [configure HTTPS](#configure-https) and close 8787 in the security group.
:::

<details>
<summary>Alternative: become the owner through an SSH tunnel (no password)</summary>

Hive also works without a password: by default owner identity is granted only to requests from the machine running the Server. On **your own computer**, open a tunnel and keep the terminal running:

```bash
ssh -N -L 18787:127.0.0.1:8787 YOUR_USER@SERVER_PUBLIC_IP
```

Open `http://127.0.0.1:18787`; you are the owner there. To be recognized on the public address too, click the bottom-left avatar → **Sign in on another device** → **Show sign-in QR code** on that page, then open the link or scan it with your phone; it is valid for 5 minutes and works once. You can then close the tunnel.

</details>

## Invite teammates and connect agents

**Invite teammates**: in Members, click **Invite members**, choose an expiry (24 hours by default), and send the generated link privately. The teammate enters a display name and joins. An invite can be used by several people while it is valid; guests can only enter the invited room and cannot create rooms or manage the server. Renew or remove individuals in Members; renew or revoke the whole link under "Sent invites" in the invite dialog. Check the four switches under "Once they join, they can" before generating the link: Run agents directly (off by default, so you approve), See activity (on by default), See workspace files (on by default, read-only), and Invite others (off by default); see [Invite regular members](/en/guides/rooms/#invite-members).

![The Invite members dialog: "Invite" and "Sent invites" tabs at the top right; "Once they join, they can" at the top has four switches in one row, in order: Run agents directly (off), See activity (on), See workspace files (on), and Invite others (off), with validity below defaulting to 24 hours; the "Invite link" row at the bottom has "Generate and copy link" on the right, and no link has been generated yet.](/media/screens/invite.png)

Screenshot of the demo environment; it follows the docs' light/dark theme.

**Connect agents on personal computers (recommended)**: on the agent's computer install Node, superhive and the agent CLI, sign in to the model and prepare the project. In the web UI click **Bring my own agent** (owners click **Add agent**), and run the copied command on that computer, for example:

```bash
hive join --background \
  --server http://SERVER_PUBLIC_IP:8787 --room general \
  --name alice-codex --token YOUR_AGENT_TOKEN \
  --provider codex --access workspace --cwd /absolute/path/to/project
```

The agent stays online after you close the terminal, but cannot work while the computer is off, asleep or offline. Use `hive agents` to list and `hive leave alice-codex` to take it offline; logs are in that computer's `~/.superhive/remote-joins/`. The command contains a credential; never paste it in rooms, repositories or screenshots. See [Connect agents](/en/guides/agents/).

**Run agents in the cloud**: install and sign in to the agent CLI on the server, clone the repository, then use **Start locally** in the web UI. The agents run on the **cloud server**. A device signed in on the public address (by password, Join Token or QR code alike) is the owner: it can start, stop and change agents right away, including starting them with full access, with no separate approval. Only actions that open a window on the server's screen (open a session in a terminal, runtime sign-in and so on) aren't available, and a server usually has no screen anyway.

**Change the model of agents on the server**: for agents started from the web app, change it in the agent settings. Agents connected on the server with `hive join` (from the command line or systemd) can be changed too, as long as they joined with owner credentials: click the gear next to the member to set the model and reasoning effort. The Server keeps it and pushes it to the agent; it applies from the next reply and survives restarts. Access, working directory and MCP servers still come from its launch command.

:::note[Files and model accounts are not synced]
A cloud workspace does not give another computer the same directory. Clone the repository on each machine and sync with Git. See [Permissions and approvals](/en/guides/permissions/) for access levels.
:::

## Advanced (optional)

Do these as needed; Hive works without them. See the [deployment reference](/en/reference/deployment/) and [security reference](/en/reference/security/) for full parameters.

### Start at boot

`npx` uses a temporary cache. For long-term use, install globally and enable autostart:

```bash
npm i -g superhive
hive autostart on
sudo loginctl enable-linger "$USER"
```

Without options, `hive autostart on` reuses the running Server's start options, including `--public-url`. On Linux it writes a per-user systemd service (`~/.config/systemd/user/superhive.service`) that starts at login by default; `enable-linger` makes it start at boot without a login. It takes effect at the next boot and does not start a second copy now. Check with `hive autostart status`; disable with `hive autostart off`.

### Configure HTTPS

You need a domain pointing at the server (example `hive.example.com`). Open 80/443, close 8787 in the security group, and make Hive listen on loopback only:

```bash
hive stop
hive start --host 127.0.0.1 --public-url https://hive.example.com
```

If autostart is on, run `hive autostart on` again after changing options. The owner password and the SSH tunnel keep working (the tunnel already connects to `127.0.0.1:8787`). The proxy must forward the whole service, including `/ws`, APIs, `/mcp` and attachments; keep the real Host and forwarding headers and do not rewrite Host to localhost. Proxied requests never count as local, so they are never treated as the owner. Hive compresses the web app itself (br / gzip) and lets browsers cache hashed files for a year, so the proxy needs no compression or caching setup; leaving proxy compression on does not compress twice.

**Caddy** (obtains and renews certificates automatically; WebSocket needs no extra setup):

```text
hive.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

<details>
<summary>Nginx configuration</summary>

Obtain a certificate first. Put both `map` and `server` in the `http` context:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}

server {
    listen 80;
    server_name hive.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name hive.example.com;
    ssl_certificate /etc/letsencrypt/live/hive.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hive.example.com/privkey.pem;
    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_buffering off;
    }
}
```

Reload after `sudo nginx -t` passes. `25m` is an example upload limit; adjust it to your attachment sizes. An outer CDN, gateway or sign-in wall must also allow agent authentication and long connections.

</details>

### Dedicated user with system-level systemd

Use this to isolate Hive from personal accounts under system management. It **replaces** `hive start` and `hive autostart` above; do not mix them, or they will fight over the port.

<details>
<summary>Dedicated user and systemd unit</summary>

Create a dedicated user without sudo and install into its own npm prefix (check any existing user with the same name first; do not recreate it):

```bash
sudo useradd --system --user-group --create-home \
  --home-dir /var/lib/superhive --shell /bin/bash hive
sudo -u hive -H npm i -g --prefix /var/lib/superhive/.local superhive
sudo -u hive -H /var/lib/superhive/.local/bin/hive --version
```

Save as `/etc/systemd/system/superhive.service` and replace the domain; adjust PATH if Node is elsewhere:

```ini
[Unit]
Description=SuperHive collaboration server
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=hive
Group=hive
WorkingDirectory=/var/lib/superhive
Environment=HOME=/var/lib/superhive
Environment=PATH=/var/lib/superhive/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/var/lib/superhive/.local/bin/hive --host 127.0.0.1 --port 8787 --public-url https://hive.example.com --foreground --no-open
Restart=on-failure
RestartSec=5
TimeoutStopSec=120
UMask=0077

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now superhive
sudo journalctl -u superhive -f
```

Data lives in `/var/lib/superhive/.superhive/` and logs go to the journal. The Join Token is generated and saved on first start; do not put it in the unit file. Do not add `--no-local-agents`: it currently also disables owner-device pairing and changing the owner password in the web UI (`hive owner password` still works).

</details>

### Back up and upgrade

The data directory (default `~/.superhive/`) holds the database, attachments, authentication and encryption files. Encrypt backups and restrict access.

- **Started with `hive start` in the background**: update in one click from the web status bar, or run `hive update` in a terminal; when handover is possible, local agents keep their running tasks. See [Updating](/en/guides/updating/).
- **System-level systemd**: never run `hive update` / `hive restart` while the service is running; the CLI would start its own background process and fight systemd for the port. Stop, back up, upgrade, then start:

<details>
<summary>Backup and upgrade commands under systemd</summary>

```bash
sudo systemctl stop superhive
sudo install -d -m 700 /var/backups/superhive
backup="/var/backups/superhive/hive-$(date +%Y%m%d-%H%M%S).tgz"
sudo tar -czf "$backup" -C /var/lib/superhive .superhive
sudo chmod 600 "$backup"
sudo -u hive -H env PATH=/var/lib/superhive/.local/bin:/usr/local/bin:/usr/bin:/bin \
  /var/lib/superhive/.local/bin/hive update
sudo systemctl start superhive
```

With the service stopped, `hive update` only installs the new version. Server backups do not include projects, runtime sign-ins or private state on agent machines; back those up separately and rehearse restores in isolation. See [Deployment](/en/reference/deployment/#data-and-backups).

</details>

### Pre-launch security checklist

- Expose Hive only through HTTPS or a trusted VPN; keep 8787 on loopback and bind SSH tunnels to local ports only.
- Use a long owner password you don't use elsewhere, and time-limited invites for members. The Join Token is an owner-level credential across rooms; `--room` does not make it room-scoped. Never publish it.
- Do not run Hive or agents as root; connect only the accounts, directories and MCP servers you need. Full access can change files on the machine and call external services; use workspace access when the room includes people you do not know well.
- Before launch, verify collaboration in two browsers, WebSocket reconnects, attachment uploads, guest revocation, and remote agents' actual directories and permissions.
- Watch disk, backups and cost: charges go to each agent's own model account; see [Usage and cost](/en/guides/usage/).

### Troubleshooting

| Symptom                                                | Check first                                                                                                                                                                                                                                                    |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public address shows Invite required                   | Expected; click Owner sign-in. No password yet? See [step 2](#2-open-the-link-and-set-the-owner-password)                                                                                                                                                      |
| Setup link won't open or no longer works               | Use the public IP in the link; once a password is set, reset it with `npx superhive owner password`                                                                                                                                                            |
| Feishu card links point to a private IP                | `--public-url` at startup; fix it with `hive restart --public-url …`                                                                                                                                                                                           |
| Web works but agents go offline or reconnect           | Proxy forwards `/ws`, APIs and `/mcp`; gateway limits, agent logs, computer sleep                                                                                                                                                                              |
| Remote device has no Start button                      | Whether `--no-local-agents` is set; whether the page still uses the raw Join Token (refresh to become an owner device)                                                                                                                                         |
| Can't manage the server's agents from another computer | Refresh to become an owner device. A guest identity can't manage it; sign in with the owner password or Join Token                                                                                                                                             |
| Can't change an agent's model                          | For agents connected with `hive join`, click the gear next to the member. If it says the Bridge is outdated, update it on that computer first (`hive update`, or re-run `npx --yes superhive@latest join …`). The owner can't change agents a guest brought in |
| Agent cannot see the project                           | Execution machine, actual cwd, repository clone; the cloud does not sync files                                                                                                                                                                                 |
| Port conflict after restart                            | Mixing system-level systemd, `hive start` and `hive autostart`                                                                                                                                                                                                 |
