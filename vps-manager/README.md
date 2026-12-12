# VPS Manager

The website is called **VPS Manager** (top bar, login page, browser tab, and the name Discord alerts are sent under;
`APP_NAME` in `.env` changes the last one). "Bot Control" is its older name: the scheduled task, this folder's
scripts and the log still use it, and the rest of this file does too.

A website for every bot on the VPS: a live console for each bot (its logs as they're written, plus a command box),
start / stop / restart / update, GitHub deploys, Discord alerts, and subscriptions and license keys for the bots.
It runs on the VPS itself at **https://winksleftnut.men** (served at the site's root), so you can manage everything
from a browser without signing in to the VPS. `www.winksleftnut.men` forwards there. It's black, white and one blue,
in the Geist font, with short animations when you switch pages and tabs.

**Login:** Discord OAuth through the "048" bot's Discord application (client ID `1575101362956402798`).
Only people on the panel's Team page, or listed in `OWNER_IDS`, get in. The old shared login with Novel's website
(its `site_session` cookie) no longer applies on this domain, and Novel's top bar is gone.

**Old addresses:** `https://panel.logicoce.com/control` and `https://control.logicoce.com` still reach the panel's
server, and the panel forwards them. Pages (GET) get a `301` to the same path on `https://winksleftnut.men`. Only
what other programs call keeps working there: the license API (`/control/api/v1/…`) and GitHub's webhook
(`/control/api/github/webhook`). Any other non-GET request there gets `410` with a JSON message saying Bot Control
has moved. (`BASE` and `OLD_BASE` in `server/env.ts`, `KEEP_ON_OLD` in `server/main.ts`.)

**Plain http:** `http://winksleftnut.men/...` is never served. Pages get a `301` to the same path on https, because
Discord accepts only the https login address and the session cookie needs https.

**After logging in** you land on the page you first opened (a link from a Discord alert, a bookmark), not always on
Overview: the page is noted in the tab's sessionStorage before the trip to Discord (`takeReturnTo` in `src/lib/api.ts`).

It's its own app, so it stays up when Novel is stopped or restarted. A Cloudflare Tunnel named `winksleftnut-men`
(id `a9e12117-8a3d-41a8-bc28-e7f2628dad15`) publishes it. The Windows service `cloudflared-winksleftnut` runs the
tunnel; it starts automatically and restarts itself on failure. Its config is
`C:\ProgramData\winksleftnut-tunnel\config.yml`, which routes `winksleftnut.men` and `www.winksleftnut.men` to
`http://127.0.0.1:8095`. That folder also holds the tunnel's credentials, readable by SYSTEM and Administrators only.
DNS for both names is a CNAME to the tunnel, in the Cloudflare account that has the `winksleftnut.men` zone.
The older tunnels still route the old addresses to the same port.

```
 Browser ──HTTPS──▶ Cloudflare ──tunnel (cloudflared-winksleftnut)──▶ VPS
                                                                    │
                     Bot Control (Node.js, 127.0.0.1:8095, no ports opened)
                     ├─ React website (dist/)
                     ├─ API, Discord login, roles (owner / admin / viewer)
                     ├─ SQLite database (data\panel.db): team, audit log, job history,
                     │  metrics, products, plans, customers, subscriptions, license keys
                     ├─ every 5 min: health checks, alerts, subscription expiry
                     ├─ License API for bots (/api/v1/…), GitHub push webhook
                     └─ bot control: runs only what bots.json says
                          Novel · Server Manager · Da Trenches · VoidBots · FiveM/txAdmin
```

## What it does

| | |
|---|---|
| **Console** | Per bot: every log file live in one view (filter by file, search, pause, wrap, download, full screen), the panel's own actions as they run, and a command box: `restart`, `status`, `pip install -r requirements.txt`, `npm install`, `git status`… Type `help` for the full list |
| **Overview** | CPU, memory, disk, VPS uptime, 24 h load charts, every bot's status, uptime, memory, commit and pending updates |
| **Bot controls** | Start / Stop / Restart / Update. Stopping keeps a bot off (reboots included) until it's started again |
| **GitHub** | Commits on the VPS vs. new on GitHub, one-click update (fetch, fast-forward, install packages if `package.json`/`requirements.txt` changed, restart), force update, link any folder to a repo, **deploy on push** |
| **History** | Every action and console command with who ran it, commits before/after, duration and full output |
| **Alerts** | Discord webhook: bot down / back up, deploys, failed actions, subscriptions ending |
| **Subscriptions** | Products, plans, customers, subscriptions, license keys, payments, MRR, API keys; Novel's own subscriptions live from its database |
| **Team** | Discord login, roles: owner / admin / viewer. Audit log of every change |

The console and controls need **admin**. Installing or removing a single package (`pip install <name>`,
`npm uninstall <name>`) needs **owner**. Console commands are a fixed list: nothing typed there reaches a shell.

## Install (or update) on the VPS

From an elevated PowerShell in this folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

It builds the app, creates `.env` and registers the scheduled task **Bot Control Panel** (starts at boot, restarted
within a minute if it stops). The tunnel for winksleftnut.men is already set up (see above), so leave out
`-TunnelHostname`. After a fresh install, check `PUBLIC_URL` in `.env`.

- **Login:** `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET` in `.env` are the "048" bot's Discord application's.
  Its OAuth2 redirect list contains `https://winksleftnut.men/auth/callback`. Add any other address there
  (Discord developer portal, OAuth2 → Redirects).
- **`PUBLIC_URL`:** `https://winksleftnut.men`. Discord login, alert links and GitHub webhook addresses use it.
- **GitHub webhooks:** set new ones to `https://winksleftnut.men/api/github/webhook`. Ones already set up at the old
  address keep working.
- **Private GitHub repos:** the task runs without your saved password (S4U), so git can't use the GitHub login
  stored in Windows. Put a token in `GITHUB_TOKEN` in `.env` (fine-grained; Contents: read, plus Webhooks: write if
  the panel should create push webhooks), or reinstall with `-UsePassword` to store your Windows password with the
  task instead.
- **After editing `.env`:** run `.\restart.ps1`. The bots keep running.
- **Updating the panel:** `git pull`, then `.\install.ps1`. Your `.env` and `data\` are kept.
- **Log:** `logs\panel.log`. Data: `data\panel.db` (back up this file).

## The bots: `bots.json`

The panel can only do what's written here. Edit the file and the change applies on the next request.

```jsonc
{
  "id": "server-manager",                 // a-z 0-9 -, used in URLs
  "name": "Server Manager",
  "description": "…",
  "language": "node",                     // python | node | fivem
  "kind": "bot",                          // bot | service
  "path": "C:\\discord-bot",              // actions and console commands run here
  "python": "C:\\Python312\\python.exe",  // python bots: used by pip / python commands
  "components": [                         // what "running" means; every rule must match
    { "name": "Bot", "image": "node.exe", "parentCommandLine": "*C:\\discord-bot\\logs\\bot.log*" }
    // also: "pidFile": "logs\\bot.pid", "commandLine": "*bot.py*", "exe": "C:\\server\\FXServer.exe", "optional": true
  ],
  "actions": {                            // PowerShell, with server/scripts/helpers.ps1 loaded
    "start": "Start-BotTask -TaskName 'DiscordBot'",
    "stop": "Stop-BotTask -TaskName 'DiscordBot' -Script 'C:\\discord-bot\\run-bot.ps1'",
    "restart": "Restart-LoopChild -TaskName 'DiscordBot' -Script '…' -ChildParentCommandLine '…'"
  },
  "logs": ["logs\\bot.log"],              // shown in the console; relative to path, or absolute
  "git": { "branch": "main" },            // add "path" if the repo is somewhere else
  "afterUpdate": "if ($ChangedFiles -match '^package(-lock)?\\.json$') { npm install --omit=dev }",
  "restartAfterUpdate": true,
  "subscriptions": { "provider": "novel", "python": "C:\\Python312\\python.exe" },  // Novel only
  "links": [{ "label": "Website", "url": "https://…" }],
  "timeouts": { "start": 180, "update": 900 }  // seconds, optional
}
```

Helpers for actions (`server/scripts/helpers.ps1`): `Start-BotTask`, `Stop-BotTask` (disables the task so it stays
off), `Restart-LoopChild` (for run-bot.ps1 style loops), `Stop-ProcessTree`, `Test-ProcessRunning`, `Wait-Until`.

Bots started from the panel get the VPS's normal environment, not the panel's `.env`.

Updates hold the same lock as `C:\auto-update\update.ps1`, so the GitHub Auto-Update watcher and the panel never
update at the same time.

## License API for your bots

Create a product and plans on **Subscriptions**, then an API key for the product (**API keys** tab). Every call
sends `Authorization: Bearer bcp_…`.

| Call | |
|---|---|
| `GET /api/v1/license/<guildId>` | `{ active, status, plan: { id, name, features }, expires_at, lifetime }` |
| `POST /api/v1/license/redeem` `{ code, guild_id, discord_user_id, discord_username }` | uses a key: starts a subscription, or adds the time to a running one on the same server and plan |
| `POST /api/v1/license/key` `{ code }` | a key's status and what it unlocked |

```python
# discord.py
async with aiohttp.ClientSession() as s:
    async with s.get(f"https://winksleftnut.men/api/v1/license/{guild.id}",
                     headers={"Authorization": f"Bearer {os.environ['LICENSE_API_KEY']}"}) as r:
        license = await r.json()
```

Bots already set up with the old address keep working there. Use the new address for new ones.
Cache the answer for a minute or so; subscriptions are expired every 5 minutes.

## Development

```powershell
npm install
npm run dev:server      # the panel on http://localhost:8787 with a separate data-dev database (.env.dev)
npm run dev             # the website on http://localhost:5173 with hot reload, `/api` and `/auth` sent to :8787
```

Open `/auth/dev` to log in as a local owner (only with `DEV_LOGIN=true`, from the VPS itself).
`npm run typecheck` checks both halves; `npm run build` builds `dist/` and `build/server.mjs`.

## Security

- The panel listens on 127.0.0.1 only and is reached through the Cloudflare Tunnel; no port is open on the VPS.
- Sessions are random 256-bit tokens (only their SHA-256 is stored) in HttpOnly / Secure / SameSite cookies, and
  every change must come from the panel's own origin.
- Roles are checked on the server for every call. The console and logs (which can contain tokens) are admin-only;
  single-package installs, force updates, repo links, team, settings and API keys are owner-only. Every change goes
  in the audit log.
- `.env` can only be read by administrators, SYSTEM and you. GitHub webhooks are checked with
  `GITHUB_WEBHOOK_SECRET`; license API keys are stored hashed.
