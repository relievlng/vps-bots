# Novel Management - Leading Server Management

Novel is a Discord bot for verification, moderation and tickets, with a web dashboard.

One Python process runs both the Discord bot and the admin website, backed by MariaDB.

## Features

**Verification** - button, captcha or **web** verify (sign in on the settings site), auto-assigns a role, logs
account age, manual `/verify` / `/unverify`.

**Alt detection** - every member gets a 0–100 risk score on join and again when they verify:

| Signal | Points |
|---|---|
| Account under 1 day / 7 days / 30 days old | +35 / +25 / +10 |
| Joined within an hour of creating the account | +10 |
| No profile picture | +15 |
| Discord's own spammer flag | +50 |
| Name ≥85% similar to a banned user (leetspeak-aware) | +35 |
| Same profile picture as a banned user (perceptual hash) / as another member | +45 / +20 |
| Same network as a banned user / another member (web verification only) | +60 / +40 |
| Same device ID as a banned user / another member here / accounts in other servers (web) | +90 / +60 / +25 |
| Same browser fingerprint as another member, with a different device ID (web) | +30 |
| Automated browser (webdriver / headless) (web) | +50 |
| Tor / VPN or proxy / data center IP (web) | +40 / +25 / +20 |
| IP abuse score 67 or higher (web) | +15 |

**Device and fingerprint (web verification)** - the verify page gives each browser a device ID (kept in a cookie
*and* localStorage, so clearing one doesn't reset it) and collects a fingerprint: GPU, screen, CPU cores, memory,
time zone, languages, installed fonts, a canvas hash and an audio hash. The stable parts are hashed server-side
so the same machine matches even in a different browser profile. Each verifying IP is checked against the Tor
exit list and proxycheck.io (VPN, proxy, hosting, ISP, ASN, risk score). Set `PROXYCHECK_KEY` for more lookups
or `IP_LOOKUP=off` to skip the outside lookup.

**Security log** - pick a private channel on the settings site (Security log). Posts joins (account age, the
invite and who made it, rejoin count, accounts on the same device), leaves (time in server, roles), username /
display name / nickname / avatar changes, each new member's trust score, and raid / spam / low-trust alerts.
Everything is also saved per account. Invite tracking needs the Manage Server permission. No IPs are ever posted.

**Anti-spam** (settings site, Anti-spam) - deletes message floods, the same message repeated across channels, mass
pings, invites to other servers and links posted by accounts that only just joined, then warns / times out /
kicks / bans as the server chooses. Members with Manage Messages are never touched.

**Anti-raid** (Anti-raid, `/raidmode`) - when too many accounts join within 60 seconds, raid mode starts for a set
time: staff are alerted, and the raid accounts plus anyone joining during raid mode can be kicked or banned
(optionally only accounts younger than N days). Invites can be paused for the same time.

**Trust score** (Trust score, `/trust`, member pages) - 0-100 per account from bans in other servers using Novel
(counted, never named; servers can stop sharing theirs), FiveM bans Novel recorded, warnings, anti-spam / raid
actions, alt flags, account age, Discord's spammer flag and outside ban lists (`utils/banlists.py`; SocialGuard by
default, `SOCIALGUARD=off` to stop). Servers can flag, kick or ban joins under a minimum score.

**FiveM anticheat bans** - Electron AC, WaveShield, FiveGuard and Reaper AC have no web API, so the `novel_staff`
FiveM resource (`fivem_resource/novel_staff/sv_anticheat.lua`) reads them on the game server (Electron's ban lookup,
WaveShield / FiveGuard ban events, a `reportAnticheatBan` export for Reaper and others) and posts them to
`/fivem/{guild}/acbans`; `utils/anticheats.py` stores them and they count in trust scores. The same resource
reports players as they join and play (`utils/fivem_players.py`), so staff see each ticket author's in-game details.
Admins set it up from the dashboard's FiveM section: a zip download (`/servers/{guild}/fivem/novel_staff.zip`, built
from the folder, no keys inside) and the server.cfg lines with the server's key.

**Bot profile** (Bot profile, `/botprofile`) - server admins set Novel's name, avatar and bio in their server only.
The bio always ends with "Made by wink & coop", which is also added to the bot's About Me on start. The status
can't be per server (Discord gives a bot one), so only the owner sets it on the Bot page.

At or above the server's threshold (default 50) the bot either **flags** (lets them in, posts a report),
holds them for **review** (report with *Verify anyway / Kick / Ban* buttons) or **blocks** verification.
Bans are remembered - including ones made before the bot joined - so ban evaders are caught.
`/altcheck @member` shows anyone's score.

**Verification log (bot staff only)** - every verification in every server is logged. Web verifications also record
the IP address, country (from Cloudflare) and browser. The log is at `https://panel.logicoce.com/staff` and is only
visible to the user IDs in `OWNER_IDS` and `BOT_STAFF_IDS`; for anyone else the page doesn't exist. Server owners
who use the bot never see IPs (not on the site, the ticket inbox or in Discord). Search by IP to see every
account that verified from it, across all servers, or click a name for the full account profile: linked accounts
(same device, fingerprint or IP), network, browser fingerprint, every verification and their join / leave / rename
history. Raw IPs, countries, browsers, network details and fingerprint details are wiped after `IP_RETENTION_DAYS`
(default 30); device IDs and fingerprint hashes are kept so alts can still be linked. The verify page tells
members all of this is collected. Since you're selling the bot, mention it in your privacy policy.
Behind Cloudflare set `TRUST_PROXY=cloudflare` (or `true` for another reverse proxy) so the real client IP is used.

**Components V2** - every bot message (panels, tickets, logs, reports, replies) uses Discord's Components V2
layouts instead of embeds. Old embed panels keep working.

**Moderation** - `/warn` (auto-timeout at 3, auto-kick at 5), `/warnings`, `/clearwarnings`, `/timeout`, `/untimeout`,
`/kick`, `/ban`, `/unban`, `/purge`, `/lock`, `/unlock`, `/slowmode`, `/role`, `/userinfo`, `/serverinfo`, mod-log channel.

**Tickets** (beyond Ticket Tool):
- Choose per server where tickets happen (settings site, Tickets, *Where tickets happen*):
  - **Discord**: each ticket gets a private channel (staff can also reply from the website inbox)
  - **Website**: no channels. Members open tickets from the Discord panel, `/ticket new` or
    `https://panel.logicoce.com/support/<server id>`, and chat with staff there. Staff reply from the inbox.
    Members get a DM with a link when staff reply; new tickets are announced in the transcript log channel;
    the claimer gets a DM when the member answers. Conversations update live on both sides.
- Dropdown panel with up to 25 ticket types, each with its own emoji, description and extra staff role
- A form when opening (subject + details), limit of 3 open tickets per user
- Claim / close buttons, close reasons, `/ticket add|remove|rename|priority|note|claim|unclaim`
- Status tracking: *awaiting staff* vs *awaiting user*, updated automatically as people talk
- Every message saved to MariaDB; HTML transcript posted to the log channel and DMed to the user
- 1–5 star rating DM after close, private staff notes, `/ticketadmin stats` (resolution time, ratings, top staff)

**Website** - one site (`https://panel.logicoce.com`), log in with Discord. Each server page has sections:
- **Tickets** (admins and ticket staff): inbox with filters and search, live conversation, reply from the browser
  (posted in Discord for channel tickets), claim, priority, close, private notes, transcript, the member's other tickets
- **Members** (admins and ticket staff, actions follow their Discord permissions): verify, warn, time out, kick, ban,
  warning, ticket and join / leave history
- **Settings** (Manage Server only): everything in the table below
- **My tickets** (`/tickets`) and **support pages** (`/support/<server id>`) for members
- Lists servers you manage that don't have the bot yet with one-click invite links

Old `tickets.logicoce.com` links still work: the bot redirects them to the matching page on the main site.

**Multi-server** - anyone can invite it (`/invite` or the website); each server has its own settings. The bot records
who invited it and DMs them setup instructions.

## Setup

### 1. Discord application
1. https://discord.com/developers/applications → your app.
2. **Bot** tab: copy the token; enable **Server Members Intent** and **Message Content Intent**.
3. **OAuth2** tab: copy the Client ID and Client Secret; add a redirect: `SITE_URL/callback`
   (for example `https://panel.logicoce.com/callback`, must match exactly).
4. Leave **Public Bot** on so other people can invite it.

### 2. MariaDB
Install MariaDB Server (Windows: `winget install MariaDB.Server`), then as root:

```sql
CREATE USER 'discordbot'@'localhost' IDENTIFIED BY 'choose-a-strong-password';
GRANT ALL PRIVILEGES ON discordbot.* TO 'discordbot'@'localhost';
FLUSH PRIVILEGES;
```

Load the schema:

```powershell
Get-Content database\schema.sql | mysql -u root -p
```

### 3. Configure
Copy `.env.example` to `.env` and fill it in. **Only put secrets in `.env`**; it's git-ignored, `.env.example` is not.

### 4. Install & run
Requires Python 3.10+.

```powershell
python -m pip install -r requirements.txt
.\start.ps1
```

`start.ps1` runs the bot and the website as two hidden background processes (logs in `logs\`).
Stop both with `.\stop.ps1`. Running `start.ps1` again restarts them.

No firewall ports need to be opened: the website listens on `127.0.0.1` and is reached through the Cloudflare
Tunnel (see below). Only if you run without Cloudflare (`SITE_HOST=0.0.0.0`) open 3000.

## Website

`website/app.py`, port 3000, styled after spotless.gg: a landing page with live stats, a server picker, and a
server app with a sidebar. Staff get the Tickets and Members sections; admins also get settings with live
Discord-style previews and a "you have unsaved changes" save bar (Ctrl+S saves).

| Section | Settings |
|---|---|
| Appearance | Accent color |
| Verification | Method (button / captcha / web), channel, verified role, unverified role, minimum account age, panel title/text, post panel |
| Alt detection | On/off, action (flag / review / block), risk threshold, report channel, recent reports |
| Welcome & roles | Welcome message on/off, channel, message with `{mention}` `{user}` `{server}` `{count}`, auto role |
| Moderation | Mod log, DM members about actions, auto-timeout/kick/ban thresholds, timeout length |
| Tickets | Category, support role, transcript channel, open-ticket limit, channel name format, staff ping, ratings, DM transcripts, opening message, panel title/text, post panel |
| Ticket types | Add, edit, delete (emoji, name, description, extra staff role) |
| Bot (owners only) | Online status and activity text |

Only people with **Manage Server** in a server can change its settings; this is checked live through the bot,
not trusted from the login. The site reads and writes MariaDB directly and asks the bot for channel and role
lists and for posting panels through a private API that only listens on `127.0.0.1:8090` and needs
`INTERNAL_API_KEY`. If the bot is offline, the site says so instead of showing stale data.

### Cloudflare (HTTPS, hidden IP, bot check)

The site is served through a **Cloudflare Tunnel**, so no ports are open on the VPS:

| Address | Goes to |
|---|---|
| `https://panel.logicoce.com` | The website, support pages and web verification (`/verify/<server id>`) - `127.0.0.1:3000` |
| `https://tickets.logicoce.com` | Old address, redirects to the panel - `127.0.0.1:8080` |

- Tunnel `discordbot` runs as the Windows service **cloudflared-discordbot** (starts on boot, restarts on failure).
  Config and credentials: `C:\ProgramData\discordbot-tunnel\` (admins only). Log: `cloudflared.log` in that folder.
- `.env`: `SITE_URL` / `PUBLIC_URL` are the https addresses, `SITE_HOST` / `WEB_HOST` are `127.0.0.1`, and
  `TRUST_PROXY=cloudflare` so alt detection sees each visitor's real IP (`CF-Connecting-IP`). That header is only
  trusted on connections from the tunnel itself, so it can't be faked.
- **Turnstile** (optional): Cloudflare dashboard → Turnstile → Add widget, add `panel.logicoce.com`, then put the
  keys in `.env` as `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` and run `.\start.ps1`. The verify page and the
  login then show Cloudflare's check before sending people to Discord.

Add a hostname: edit `config.yml`, run `cloudflared tunnel route dns discordbot new.logicoce.com`, then
`Restart-Service cloudflared-discordbot`.

### 5. In your server
1. `/setup verification channel:#verify role:@Verified method:Captcha`
2. Create a Discord category for tickets, then `/setup tickets category:Tickets support_role:@Support log_channel:#ticket-logs`
3. `/ticketadmin addtype name:Billing emoji:💳 description:Payments and refunds` (repeat per type)
4. `/ticketadmin panel channel:#support`
5. `/setup modlog channel:#mod-log`
6. `/setup altdetection enabled:True action:Review threshold:50 log_channel:#alt-reports`

Everything above can also be done on the website.

Make sure the bot's role sits **above** the verified role and any roles it should moderate.

## Layout
```
bot.py               entry point: bot + web server
config.py            reads .env
database/schema.sql  MariaDB tables
database/db.py       async queries (aiomysql)
cogs/                setup, verification, moderation, tickets, security, protection (anti-spam / raid),
                     botprofile, subscription
utils/transcript.py  HTML transcripts
web/server.py        redirects old ticket-site links (port 8080), runs inside the bot
web/internal.py      private bot API for the website (127.0.0.1 only)
website/app.py       the website (port 3000), separate process
website/static/      site CSS/JS (settings, inbox, members, live chat)
start.ps1 / stop.ps1 run / stop both processes
```

New settings columns are added automatically on startup, so existing databases upgrade themselves.
