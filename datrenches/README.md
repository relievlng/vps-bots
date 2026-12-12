# 💜 Da Trenches — FiveM Discord Bots

Three Discord bots, run by **one program**:

| Bot | Lives in | Does |
|---|---|---|
| **Main bot** | your community server | tickets (with Tebex purchase detection), rules, welcome messages, verification, whitelist (instant vouches + applications), giveaways, invite tracking, reaction roles, sticky messages, server restarts, AutoMod, honeypot, live server status, moderation |
| **Staff bot** | your staff Discord | posts **every** log from Discord, your FiveM server and the faction bot, `/logs setup`, `/lookup`, in-game control (`/fivem`), staff verification, changelogs (`/changelog`, posted in your community server by the main bot) |
| **Faction bot** (red) | your faction Discord (or your community server) | gangs (a role and a category of their own with eight channels and a voice channel each), tiers that raise how many members a gang may have, strikes, each gang's turf drawn on the map (blocks of 150 m) with a live map of them all, gang applications, faction support tickets, faction verify, and the whole faction server's channels in one go (server layout). Three commands, all buttons: `/gang`, `/faction` and `/help` |

Everything is sent with Discord's **Components V2**. The main and staff bots use the same **78 custom purple emojis**, and the faction bot has the same set in **red**, with a red logo and a red banner. Each bot uploads its own copy. Every message ends with your **brand line**: your logo, your name and your Discord invite link (see `/setup branding`). The big public cards (tickets, rules, verification, reaction roles, welcome, giveaways, Server Live) have the **Da Trenches banner** across the top, and the status panel has it at the bottom.

![Emoji preview](docs/emoji-preview.png)

## Features

**Main bot**
- **Tickets:** `/setup tickets` posts a "Select a category" panel. The categories are General Support, Player Report, Female Verification, Donation and Ban Appeal, each with its own purple emoji.
  - **Opening:** picking a category shows a short form, then opens a private ticket channel for the member and your staff role, pinging both.
  - **One Discord category per type:** tickets open in 「🎫」General Support, 「🚨」Player Reports, 「🌸」Female Verification, 「💸」Donations or 「🛑」Ban Appeals. A category is made when a ticket of its type opens and deleted again when its last ticket closes, so your channel list only shows categories with open tickets. They're private to your staff role. If one ever fills up (Discord allows 50 channels per category), a second one ("… 2") is made.
  - **Inside the ticket:** the answers, the member's account age, and their FiveM history (in-game name, playtime, txAdmin bans/warns) when their Discord was linked in-game. Buttons for **Claim** (staff), **Close** and **Transcript**.
  - **Closing:** the transcript goes to the staff bot's 🎫 tickets log and to the member by DM. `/ticket add` / `/ticket remove` / `/ticket close` manage a ticket.
  - **Feedback:** after the transcript, the member gets a second DM: "How did we do?" with **1–5 star** buttons. A star opens a short form for an optional comment. The rating is posted in your feedback channel (`/setup feedback`) and in the staff Discord's ⭐》ticket-feedback log. It credits the staff member who claimed the ticket (or closed it) and shows their average rating. Each ticket can be rated once, by its owner, within 7 days.
  - **Ban appeals:** the member must enter their **ban ID** (the one txAdmin shows when they try to join). The bot looks it up in the txAdmin bans it has logged and shows staff the ban in the ticket: player, who banned them and when, the reason and duration. It also flags a ban that was already revoked, or one that belongs to a different Discord account. If the ban kept screenshots or clips of them (see **Ban evidence** under the staff bot), the ticket also shows the member **Why you were banned**: the reason, when, how long, and those screenshots and clips.
  - **Donation tickets:** the bot looks the member up on **Tebex** and shows the products they bought to pick from. It matches them through their in-game names and FiveM account (the bridge links those to their Discord). If nothing matches, they enter their `tbx-…` transaction ID and the bot verifies it. Needs `TEBEX_SECRET`.
- **Dev tickets:** a second panel for the developers, with the types 👕 Clothing, 🚗 Cars, 🔫 Guns, 🗺️ Mapping, 🤖 Discord Bots, 🖥️ Server & Scripts and ✨ Something Else.
  - **Where:** on its first start the bot makes 🎫・dev-tickets in your Development category (with the category's permissions, so members can use the menu but not type there) and posts the panel. `/setup devtickets channel:… dev_role:…` moves it or picks another dev team role.
  - **Who sees them:** the dev team role ("Development team" unless `/setup devtickets` picked another) and the type's own developer role, found by name: Clothing Developer, Car Developer, Gun Developer, Mapping Developer, and Discord Dev / Bot Manager for bots. Those roles are pinged. The ticket staff role doesn't see dev tickets. A role that everyone has or can pick themselves (verified, whitelist, reaction roles) never does.
  - **The rest works like the other tickets:** a short form, Claim (developers only), Close, Transcript and `/ticket`. Dev tickets have their own numbers (`clothing-0001`) and open in 「🛠️」Dev Tickets, which is deleted again when the last one closes. Opening, claiming and closing, with the transcript, are logged in the staff Discord's 🛠️》dev-tickets. There's no star rating after a dev ticket.
- **Staff applications:** a panel that management opens and closes.
  - **The panel:** on its first start the main bot posts it in your channel called *staff-application*, **closed** (the Apply button is greyed out). `/setup staffapps channel:…` moves it.
  - **Open and close:** with the card at the bottom of 📝》staff-applications in your staff Discord (management or any higher role, Administrator or the server owner), or `/setup staffapps open:True / False` in your community server. Opening lights up the **Apply** button; closing greys it out again. The card says who changed it last, and when.
  - **Applying:** **Apply** shows a form with 5 questions (age and timezone, in-game name and how long they've played, staff experience, why they want to be staff, what they do when a player breaks a rule). **Edit questions** on the card changes them (up to 5) and **Preview the form** shows them.
  - **Reviewing:** each application goes to 📝》staff-applications. The staff bot makes that channel next to 📥》staff-requests, with the same permissions: management and higher. The card shows the answers, the account's age, when they joined, their FiveM history and earlier applications, with **Accept** and **Deny**. Accepted: the main bot DMs them that management will message them about the next steps (no role is given). Denied: an optional reason, and a DM with it and when they can apply again. The card shows who answered and whether the DM arrived.
  - **Limits:** one application at a time. After a denial they wait 7 days (`/setup staffapps wait_days:`). Someone accepted can't apply again for 30 days. An application whose card is deleted in the staff Discord no longer counts.
- **Rules:** the rules themselves are on the **rules website**, https://datrenches-rules.pages.dev (the server rules in purple; the faction rules in red at `/faction/`; in the bots' look, searchable, each linking the other). `/setup rules` posts **one** short purple card: the banner, the welcome, and **Read the rules** and **Faction rules** buttons that open the pages. `/rules` shows the same card privately. `/setup rules page:` and `faction_page:` change the links (type `default` to go back); the posted card, the verify panel and the faction bot's rules card update themselves.
- **Welcome messages:** `/setup welcome` greets every new member in your welcome channel with their avatar, a **Read the rules** button (opens the rules page) and a **Verify** button, and says who invited them. They also get the same buttons by DM (`dm:false` turns that off). Write your own line with `{user}` `{name}` `{server}` `{count}` `{rules}`.
- **Whitelist:** `/setup vouch` posts a **Whitelist** panel in your vouch channel with every way in:
  - **Vouch (instant):** someone with one of the roles you picked (or staff) uses `/vouch @name` in the vouch channel, and that person is whitelisted on the spot: your whitelist role, a card in the channel saying who vouched, and a DM with the Connect button (if their DMs are closed, the Connect button goes on the card instead). `/vouch` only works in the vouch channel. Anyone without a vouching role gets a private "you can't vouch" note with the other ways in and an **Apply for whitelist** button. A vouch typed as a message (`Vouch @name`) doesn't count: the bot points them to `/vouch`.
  - **The vouch channel stays clean:** the vouch cards, the bot's tips and typed `Vouch @name` messages disappear after a minute (even if the bot restarts in between), so the channel only keeps the panel. Every vouch stays in the staff Discord's 🤝》whitelist log.
  - **Apply:** everyone else presses **Apply for whitelist** and answers 5 questions (age, how they found you, RP experience, their character, what RDM / VDM / metagaming mean). The application goes to your staff-only review channel with **Approve** / **Reject**, the player's account age, when they joined, their FiveM history (playtime, bans, Reaper flags) and earlier applications. Approved: the role and a DM with the Connect button. Rejected: a form for the reason, and a DM with it, when they can apply again (after 1 day unless you pick another wait) and the other ways in. One open application per person. A vouch for someone who applied closes their application.
  - **Female Verification** (a button opens that ticket) and a **Buy whitelist** button for your store.
  - Run `/setup vouch` with no options to open the settings: menus for **the vouch channel** (picking another one moves the panel there), **who can vouch**, **where applications go** (empty = no applications) and **the wait after a rejection**, plus **Edit questions** and **Preview the form**.
  - Staff = **Manage Roles** or your ticket staff role. If your FiveM server uses txAdmin's Discord role whitelist, pick that role as the whitelist role.
- **Invite tracking:** the bot knows which invite every member used and who made it. `/invites user` shows anyone's count (still here, left, fake, bonus) and who invited them, `/invites leaderboard` the top 10. Staff get **Add or remove invites** and **Reset to 0** buttons on that card. Accounts younger than 7 days and people rejoining with their own invite count as fake. Needs **Manage Server**.
- **Giveaways:** `/giveaway start prize duration` posts a card with an **Enter** button. Optional: several winners, a required role, a minimum number of invites, and a role (or @everyone) to ping. When time is up the bot picks random winners who are still in the server, announces them, DMs them and logs it. `/giveaway end` · `reroll` · `cancel` · `list`. Giveaways survive restarts.
- **Reaction roles:** `/reactionroles create` posts a panel, `/reactionroles add role emoji label` adds a role (also works on any message, with its link). Each role gets its own big line on the panel with its note underneath. `/reactionroles edit` changes the title, text or mode without reposting. Modes: normal, **only one role at a time**, or **add only**. Roles with staff permissions are refused, and staff can only hand out roles below their own.
- **Sticky messages:** `/sticky set` keeps a message at the **bottom** of a channel. When people talk, the bot waits for a quiet moment and posts it again at the bottom. `/sticky remove` · `/sticky list`.
- **Server restarts:** pick a channel with `/setup restarts` (default: the status panel's) and every restart counts down there. Each restart warning from txAdmin posts a fresh **Server Restart** countdown and removes the one before. Then come *Restarting now…* and *The city is back up!* with the Connect button, which stays until the next restart. A role can be pinged when a countdown starts. `/server restart minutes reason` restarts the FiveM server from Discord: warnings in the game chat and the same countdown in Discord, then everyone is kicked with a friendly message and txAdmin starts the server again. `/server cancel-restart` stops it.
- **Branding:** `/setup branding` sets the line under every message: logo (your server icon by default), name, tagline, Discord invite link (the bot makes a permanent one, or uses your vanity URL) and website. Run it with no options to see how it looks.
- **Live server status:** an auto-updating panel with players, a player bar, ping, uptime, a restart countdown, the player list, and Connect + txAdmin buttons.
- **Server Live announcement:** `/server live` posts the "Server Live" card (F8 connect code, Connect button, live player count) and pings your Verified role. Add `ping:false` to skip the ping or `message:` for an extra line.
- **Verification:** a Verify button, then "click the right emoji". Optional minimum account age and an unverified role, with a lockout after 3 wrong answers.
  - **The panel** says how it works (read the rules, press Verify, click the icon) and what opens up once you're in. It has a **Read the rules** button (opens the rules page) and a **Store** button (`STORE_URL`, else the store link from `/setup vouch store:`). The bottom line shows the member count, how many verified (all time and in the last 24 hours) and whether the city is online. It updates itself when the server goes up or down.
  - **After the check** people see "You're verified!" with their member number and how fast they were, then **What's next**: the rules, whether the city is up (with the player count), how to join, and where to open a ticket. It has **Connect**, **Rules** and **Store** buttons.
  - **The logs** (✅》verification in your staff Discord) show everything about the person, for every verification, wrong answer, lockout and too-new account. That covers their account age and join time (member #), how fast they clicked and which icon, and wrong answers and lockouts, now and in the past. Their profile is there too: picture, banner, Nitro, avatar decoration, nameplate, server tag, badges, nickname, and what Discord says about them. The log also shows the invite they used and who made it, how often they joined and left, warnings, cases, open tickets, and their linked FiveM account (playtime, punishments, flags). A **risk rating** (🟢 Low / 🟡 Medium / 🔴 High) adds up what looks off and lists the reasons. Those include a brand-new account, no profile picture, Discord's own spam flag, clicking faster than a person can read, rejoining a lot, earlier bans and in-game flags. The card's colour changes for Medium (orchid) and High (magenta). The staff bot adds **User info** and **Player history** buttons.
- **AutoMod:** spam, duplicates, scams/phishing (including lookalike domains), other servers' invites, a link filter, blocked words (catches l33t), mass mentions and caps. `/automod panel` turns filters on and off with buttons; `/automod words`, `/automod links`, `/automod ignore` and `/automod limits` do the rest.
- **Honeypot:** anyone who posts in the honeypot channel is kicked, softbanned or banned, gets a DM, and has their spam cleaned up. It refuses to arm itself in a channel people already chat in. `/honeypot setup` · `/honeypot stats` · `/honeypot disable` (administrators only).
- **Moderation:** `/warn` `/warnings` `/timeout` `/kick` `/ban` `/unban` `/purge` `/case` `/channel lock|unlock|slowmode`, with case numbers and a DM to the member. Or **right-click a member → Apps → Moderate**: their warnings and last cases, with Warn, Timeout, Kick and Ban buttons that open a short form.

**Staff bot**
- **In-game control:** `/fivem players` (shows linked Discords) `/fivem announce` `/fivem dm` `/fivem kick` `/fivem console` (Administrator only). In the player box, start typing a name: everyone online pops up, so you don't need their server ID. Each use is logged in 👮》staff-actions.
- **Screenshots:** `/fivem screenshot id:` shows you a player's screen right away and saves it in the screenshots log. Anticheat flags take one by themselves. Needs the `screenshot-basic` resource on the server.
- **Screen clips (resource 3.6, a whole minute from 3.6.5):** `/fivem clip id: seconds:` records 5 to 60 seconds (default 15) of a player's screen, video only, and shows it to you once their game has sent it (usually under a minute; a long clip takes a minute or two more). It's saved in 🎥》screen-clips too. A server still on an older resource records at most 30 seconds, and the bot says so. Anticheat flags, cheat checks and Reaper detections record one by themselves (at most one per player every 5 minutes). Built into the resource: nothing else to install.
- **Cheat checks (resource 3.6):** every 15 seconds the server checks everyone for things a normal player can't do: super jump, weapon damage above ×1.5 (melee above ×3), health or armour above the maximum. Every 10 minutes each player's game also says which resources it runs: one your server doesn't have (what an injected mod menu looks like) or one of yours that's stopped in their game (what turning off an anticheat looks like) is checked again 20 seconds later. What it finds goes to 🔍》cheat-checks with a screenshot and a clip, and onto the player's flags. Staff using the txAdmin menu, Luxu Admin staff and anyone with the `command` ACE are skipped in the 15-second checks (their admin menus do those things); the resource check covers staff too. A player with the `datrenches.exempt` ACE is never checked. `/fivem check id:` shows what the server sees about a player right now (godmode, super jump, invisible, noclip, damage multipliers, health, armour, how far their camera is from their character, speed). Every screenshot and clip comes with the same check, plus what their own game said (fps, paused, spectating, those resource checks).
- **What can't be caught:** a clip shows what the game draws. Cheats drawn inside the game (most Lua executor menus) show up, and so do aimbot snaps, teleports, speed and noclip. External cheats that draw their own window over the game, and "stream-proof" menus made to hide from recordings, don't show in any screenshot or clip from inside FiveM. For those, the behaviour in the clip and the cheat checks are what you have. Signs are signs, not proof: check the clip before you ban.
- **Reaper evidence:** `/fivem reaper id:` asks Reaper AntiCheat for its own screenshot and the player's latest screen recording, shows them to you and saves them in 📸》reaper-evidence.
- **Ban evidence:** the bot keeps each player's latest screenshots and clips for 2 days: from **Screenshot + clip**, `/fivem screenshot`, `/fivem clip`, `/fivem reaper`, anticheat flags and Reaper detections. txAdmin kicks a player the moment they're banned, so there's no time to take one then. Instead a txAdmin or Luxu ban keeps the ones from the 24 hours before it (up to 8, for 180 days), and the ban log says what it kept. With Reaper AntiCheat running, resource 3.6.2 and newer also asks Reaper for a screenshot and its latest recording as a txAdmin ban goes through. That one can miss, because the player is already being kicked, so press **Screenshot + clip** before you ban to be sure. When the player opens a **Ban Appeal** with that ban ID, the ticket shows them the reason with those screenshots and clips. Not when the ban belongs to a different Discord account: the ticket log then says so, and staff find them in the screenshot and Reaper logs.
- **Changelogs:** `/changelog post` (add `image:` for a picture) opens a form: title, version (optional) and what changed. You get a preview only you can see, with a menu for who gets pinged (no one, or any mix of @everyone, @here and your ping roles, picked together) and **Post**, **Edit**, **Throw away**. Post and the **main bot** posts it in your community server, with its own emojis and the brand line. It goes to the channel called *changelog* or *updates* unless `/changelog setup channel:` picks another. `/changelog edit` and `/changelog delete` change or remove one later (editing never pings again). Management or higher can post (`/changelog setup poster_role:` picks another rank). Every post, edit and delete is logged in 📣》changelogs (「🔒」Community Logs).
- **Development channels:** a 「🛠️」Development category in the staff Discord and a 🪁 | Development category in your community server, with channels of the same names (dev-updates, clothing-updates, bot-changelogs, change-log, hot-fix). What management (or the posting rank) types in 🛠️》dev-updates, the **main bot** posts in 🛠️・dev-updates: text, pictures, videos and files up to 10 MB, and pings: @everyone, @here, or a ping role typed by its name (`@dev changes`). ✅ under the message means it's up. Editing or deleting it in the staff Discord changes or removes it there too; a message starting with `//` stays in the staff Discord as a note. `/changelog post` in one of these channels posts in its twin. A how-to stays at the bottom of each staff channel (put back after people post). Lower ranks only read there, and get a short note if they type. Every post, edit and delete is logged in 📣》changelogs (「🔒」Community Logs).
- **Player lookup:** `/lookup` suggests players while you type and searches by name, license, Discord or Steam, and shows the player's txAdmin, Luxu and Reaper history, their unusual-activity flags and their other accounts (same Discord, Steam or second licence).
- **Buttons under the logs:** FiveM logs have **Player history** (their `/lookup` card), **Screenshot + clip** and **Clip 1 min**. Screenshot + clip asks for two things at once and shows them together: Reaper AntiCheat's screenshot of their screen with its latest screen recording (usually back in seconds), and a 15-second clip recorded by the resource (within about a minute). When Reaper isn't running, doesn't answer or sends no screenshot, it takes a normal screenshot (screenshot-basic) instead, and says why. **Clip 1 min** records a whole minute of their screen (resource 3.6.5; 30 seconds on an older one). Both need Manage Server, and check the server ID still belongs to the same player. What they get is saved in 📸》reaper-evidence, 📸》screenshots and 🎥》screen-clips too, and kept for a ban (see Ban evidence). Logs posted before this have **Screenshot** and **Clip (15s)**: Screenshot now does the same as Screenshot + clip, and Clip records only the clip. Member, message and moderation logs have **User info**: account age, roles, warnings, cases, how often they joined and left, who invited them, open tickets and linked FiveM accounts. The answer is only shown to whoever pressed.
- **Unusual-activity flags** (in 「🔒」Anticheat Logs): a new player with a gun, anyone getting lots of guns at once, and kill streaks go to 🚩》unusual-activity; a new player with a lot of money, a huge amount of money and a new player logging in rich to 💸》money-flags; leaving mid-fight to 🏃》combat-logging; joining on an account linked to a banned player to 🕵️》ban-evasion. Each flag says why it was raised and what the player did this session, with the buttons above. Gun and money flags also say **where it came from**: bought (which shop, for how much), given by or taken from another player (with a button for that player's history), out of a stash or trunk, picked up, crafted, added by a script or an admin, or the reason the paying script gave ("Government Grant" is ESX's admin money commands). Guns and gains of $10,000 or more are kept in the player's history, so a gun pulled out days later, or a player who logs in rich, can still be traced. A gun that never went through the inventory is pointed out: that's what a mod-menu gun looks like. `/logs flags` changes the limits (what counts as new, how much money, how many guns or kills; 0 turns a rule off) and picks a role to ping on **high** flags.

**103 log channels in 17 private categories, laid out like JD_logs:** one channel per kind of event, named `emoji》name`, and every busy kind of event has a channel of its own.

| Category | Channels |
|---|---|
| 「🔒」Member Logs | 📥》member-joins (invite used, account age, rejoins) · 📤》member-leaves (roles they had, how long they stayed, kicks) · 🏷️》member-roles · 👤》names-and-avatars · 💎》boosts · ✅》verification |
| 「🔒」Message Logs | 🗑️》deleted-messages (with their files, and who deleted them) · ✏️》edited-messages (before and after) · 🧹》bulk-deletes (with a transcript) · 👻》ghost-pings (deleted or edited out) |
| 「🔒」Voice Logs | 🔊》voice-activity (joins and leaves, how long they stayed) · 🔀》voice-moves · 🔇》voice-moderation (server mutes and deafens, moved by staff) · 📹》streams-and-cameras |
| 「🔒」Moderation Logs | 🔨》discord-bans · 👢》discord-kicks · ⏳》discord-timeouts · ⚠️》discord-warnings · 🛡️》mod-actions (purges, locks) · ⚡》automod · 🍯》honeypot |
| 「🔒」Discord Server Logs | ⚙️》server-settings · 📁》channels (with full permission diffs) · 🎭》roles · 🔗》invites · 😀》emojis · 🧵》threads · 🤖》webhooks-and-bots · 🔧》bot-settings (reaction roles, sticky messages) |
| 「🔒」Ticket Logs | 🎫》tickets · 🛠️》dev-tickets (both with transcripts) · ⭐》ticket-feedback |
| 「🔒」Community Logs | 🤝》whitelist (vouches and whitelist applications) · 🎉》giveaways · 📣》changelogs (changelogs and Development posts) |
| 「🔒」Faction Logs | 🏴》gangs · 🗺️》gang-blocks · 👥》gang-members · ⚠️》gang-strikes · 📝》gang-applications · 🎫》faction-tickets · ⚖️》strike-appeals · ✅》faction-verify · ⚙️》faction-setup |
| 「🔒」Player Logs | 📢》reports (`/report`, with who was nearby) · 📡》connecting (every identifier, before they load in) · 🛬》joins · ✨》new-players (first time here, every identifier and shared accounts) · 🛫》leaving (reason, session length) · 💬》game-chat · ⌨️》player-commands · 🚗》vehicles |
| 「🔒」Economy Logs | 💵》money · 📦》items · 🪪》characters · 💼》jobs-and-gangs |
| 「🔒」Combat Logs | 🔪》kills (killer, victim, weapon, distance, streaks) · 💀》deaths (falls, drowning, NPCs, cars) · 🩸》damage · 💥》explosions |
| 「🔒」Weapon Logs | 🔫》shots-fired · 🎯》weapons-drawn · 🎒》guns-received (and how they got them) |
| 「🔒」Anticheat Logs | 🛡️》anticheat (mod menu signs, refused txAdmin menu use) · 🔍》cheat-checks · 🚩》unusual-activity · 💸》money-flags · 🏃》combat-logging · 🕵️》ban-evasion · 📸》screenshots · 🎥》screen-clips |
| 「🔒」FiveM Server Logs | 🖥️》server-events · 🔌》resources · 👮》staff-actions (`/fivem` and `/server restart` from Discord) · 🧩》script-logs |
| 「🔒」txAdmin Logs | 👑》tx-admin-menu · 🚙》tx-vehicles · 🤡》tx-trolls · 💗》tx-heals · 🔨》tx-bans · 🥾》tx-kicks · ⚠️》tx-warnings · 🔓》tx-revoked · 📢》tx-announcements · ✉️》tx-dms · 🔑》tx-admin-logins · ⌨️》tx-live-console · 📋》tx-whitelist · 🔄》tx-restarts · ⚙️》tx-system |
| 「🔒」Luxu Admin Logs | 🔨》luxu-bans · 🔓》luxu-unbans · 🥾》luxu-kicks · ⚠️》luxu-warnings · ⛓️》luxu-jail · 📢》luxu-reports · 🛡️》luxu-duty |
| 「🔒」Reaper AC Logs | 🚨》reaper-detections · 🔨》reaper-bans · 🥾》reaper-kicks · 📸》reaper-evidence · 🖥️》reaper-console · 📊》reaper-daily-report |

In `/logs setup`, pick a category and then one of its log types to send it to another channel (or a webhook) or turn it off. A log type that has no channel of its own yet posts in the one it was split off from (the panel says so). Every card ends with the logo, which log it is and when.

**txAdmin:** every event txAdmin publishes is logged (bans, kicks, warnings, unbans, announcements, DMs, heals, restarts, shutdowns, whitelist, admin logins, admin list changes, live console, settings), and so is its **in-game admin menu**. A scheduled restart is logged once, at txAdmin's first warning, not at every warning after it. 🔑》tx-admin-logins says **Admin Logged In** (with the txAdmin account), **Admin Login Refused** (txAdmin checked them and didn't make them an admin: their Discord or FiveM ID isn't on a txAdmin admin account), **Admin Permissions Removed** (only for someone who was logged in as admin) and **Admin List Changed** (someone changed the admins in txAdmin; with the admins in the server by name, resource 3.6.3). Small menu actions (noclip toggles, teleports, vehicle repairs) are bundled every few seconds. A menu action txAdmin *refused* also goes to 🛡️》anticheat, since a mod menu can fire txAdmin's menu events.

**Luxu Admin (v2):** if `luxu_admin` runs on your server, its bans, unbans, kicks, warnings, jail sentences, reports and staff duty changes are logged in their own 「🔒」Luxu Admin Logs category, with the staff member's own player block. Luxu bans are kept in the player's history like txAdmin bans, so `/lookup` shows them and a **ban appeal** with a Luxu ban ID finds it. Luxu doesn't publish its other tools (noclip, spectate, teleport…), so those can't be logged.

**Reaper AntiCheat v4:** if `ReaperV4` runs on your server, everything it does gets its own 「🔒」Reaper AC Logs category:

| Channel | What's in it |
|---|---|
| 🚨》reaper-detections | Every detection, sorted into a kind (Teleport / Noclip, Godmode / Health, Event Exploit, Weapons / Aim, Explosions / Fire, Injection / Mod Menu, Spoofer / Alt / VPN…) with Reaper's reason, **Reaper's own screenshot** in the log, a **Watch the screen recording** button, how often this player was caught before and today, how many detections the whole server had today, and the full player block |
| 🔨》reaper-bans · 🥾》reaper-kicks | Who Reaper removed, what for and when, the message they saw, how long they'd played, the evidence, and how to unban (Reaper panel → Ban Manager). Kept in the player's history, so `/lookup` and every later log show it |
| 📸》reaper-evidence | Every screenshot and screen recording link, from detections and from `/fivem reaper` |
| 🖥️》reaper-console | Everything else Reaper prints in the server console, bundled every few seconds |
| 📊》reaper-daily-report | Just after midnight: the day's detections, bans and kicks, what Reaper caught most, and the most flagged players |

Reaper doesn't send events to other scripts, so the bridge reads what Reaper prints in the server console ("Name has been detected for …") and the message a player gets when Reaper removes them. If Reaper sends no screenshot, `screenshot-basic` takes one instead (in 📸》screenshots). If detections don't show up, copy one Reaper line from your server console and send it over so the bridge can read your format.

**Every FiveM log has a player block** like JD_logs, but with more: the player's Discord avatar, **Server ID**, **Ping**, **Nearest Postal**, **Health** and **Armour** (out of 100), what they're driving or holding, **Discord** (mention + ID), **IP** (hidden, and only if you turn IP logging on), **Steam** (hidden, with a profile link), **License** and **License 2**, FiveM/Xbox IDs, hardware tokens, and their playtime, joins, punishments (txAdmin, Luxu and Reaper), Reaper flags and other names. What belongs together shares a line (server ID, ping and time on; postal, health and armour; vehicle, weapon and routing bucket), the identifiers come together below that, and the history is one small line at the bottom.

**How every log looks:** the title has its icon, and a fact line (**Reason:**, **By:**, **Duration:**…) has none in front of it, so a card reads as a tidy list. Lines that say what happened ("**Bob** joined…") keep theirs.

**Where it happened, on a map:** kills, deaths, explosions, in-game reports, anticheat cards, cheat checks, Reaper detections, unusual-activity flags and leaving mid-fight end with a picture of the GTA V map: a **red dot** where it happened, a **yellow dot** for the other player (the killer, or whoever caused an explosion, with a line between them), and the whole island small in a corner with the spot marked. The line above the picture says what the dots are and how wide the picture is (700 m, wider when the two dots are far apart). The bot draws these itself from map tiles in `data/map/atlas`: the in-game map style from github.com/CreepPork/GTAV-Maps (MIT licence, saved next to them), downloaded once with `node scripts/get-map.js` (about 27 MB). Without the tiles, logs have no map and work as before. At most 30 maps a minute, so a mod menu exploding everything can't slow the bot down.

Damage logs read like JD's ("X has been damaged by Y and lost 9 health"), but bundle the hits of one fight into one message, with health and armour before and after, the weapon and the distance, and say whether it's the first damage between them or an ongoing fight. Kill logs say **who started it** and how the fight went, and leave logs say when someone left right after a fight. Busy logs (chat, commands, shooting, vehicles, money, items) are bundled into one message every few seconds so the channels stay readable. New players are marked in every log, and joins say how long a player was away and whether they have other accounts. `/lookup` shows any FiveM player's names, playtime, identifiers and txAdmin history.

Discord logs show more too: a ping deleted seconds later, or edited out, is logged as a **ghost ping**; deletes and edits show the author's account age and time in the server; a rejoin says how many times they've joined and when they left; voice logs say who else is in the channel and who moved someone; a member's in-game account (and an in-game ban) shows on their join, leave and ban logs.

**About playtime:** "new player" means little playtime **since the logs started** (counted from the bot's first FiveM log). In the first days, long-time players can look new and get flagged; it settles as playtime builds up. `/logs flags` shows the date counting started.

If you set the logs up with an older version, the staff bot renames the old channels to the new style and adds the new ones by itself (channels you renamed yourself keep your name). The old 🛠️》txadmin channel moves into 「🔒」txAdmin Logs as 🔄》tx-restarts, and the old FiveM 🔨》bans, 🥾》kicks and ⚠️》warnings move into 「🔒」Luxu Admin Logs as 🔨》luxu-bans, 🥾》luxu-kicks and ⚠️》luxu-warnings, all with their history. 「🔒」Reaper AC Logs and its 6 channels are added on the next start. The old 「🔒」FiveM Logs category is split up: its player channels move into 「🔒」Player Logs, its fight channels into 「🔒」Combat Logs, and what's left stays in the same category, now called 「🔒」Server Logs. They're the same channels, so their history comes along, and your own categories keep their place. The 17-category layout works the same way: on the next start the staff bot adds the new categories and channels, moves each old channel into its category and gives a few of them a clearer name (💬》messages → 🗑️》deleted-messages, 👥》members → 📥》member-joins, 🔊》voice → 🔊》voice-activity, 🔨》moderation → 🛡️》mod-actions, ⚙️》server-changes → ⚙️》server-settings, 💰》economy-and-jobs → 💵》money, 🔫》shooting → 🔫》shots-fired). 「🔒」Discord Logs becomes 「🔒」Member Logs and 「🔒」Server Logs becomes 「🔒」FiveM Server Logs. Nothing is deleted, so every old log stays where it was.

**Faction bot (red)**
- **Three commands, all buttons:** `/gang` (your gang), `/faction` (the faction staff panel) and `/help`. Wherever you pick a gang, the bot suggests gangs as you type.
- **Gangs:** `/faction` → **Create a gang** asks for the name, the leader and a role colour. It makes the gang's role and its own category, named after the gang (under the server layout's categories), with eight channels: 🤝︱interactions, 💬︱chat, 🪪︱identifier, 📝︱reports, ⚰️︱ck, ❌︱strikes (the gang reads it, only faction staff and the bot post), 📸︱media and 📊︱activity, plus a voice channel, 🔊︱ and the gang's name. The leader gets the gang role and the gang leader role, and staff get **Add members** right away. Only the gang and faction staff can see its channels. A gang takes 10 of the 500 channels Discord allows in a server (the category included); the bot says so when there's no room. Gangs made before this had a forum with a post for each channel: on startup they get their own category and channels the same way, their voice channel moves in, and the old forum is left as it was (delete it by hand when nobody needs it; Disband deletes it too). **Rename** renames the category and the voice channel; **Disband** deletes the category, its channels and the role.
- **Managing a gang:** pick a gang in `/faction` (or go straight to it with `/faction gang:`) for **Promote**, **Demote**, **New leader**, **Rename**, **Give a strike**, **Take a strike back**, **Add members**, **Remove a member** and **Disband** (it asks why first, and can't be undone).
- **Tiers (promotions):** every gang starts at Tier 1. **Promote** moves it up a tier, so it may have more members (6, 10, 15, 20 and 25 by default; change them in `/faction` → **Setup** → **Tiers, strikes & blocks**). **Demote** moves it down.
- **Members:** `/gang` shows your gang, with **Strikes** and **All gangs** for everyone. Leaders press **Add members** (several at once) up to their tier's limit, **Remove a member** and **Hand over** (someone else becomes the leader). Members press **Leave**. One gang per person. Everyone in a gang gets the gang member role too, which opens the gang-only channels. Someone who leaves the server, or whose gang role is taken away by hand, leaves the gang; giving someone the role by hand adds them.
- **Strikes:** **Give a strike** posts a strike card in the strikes channel (❌︱faction-strikes after the server layout) and in the gang's own ❌︱strikes channel (pinging the gang), DMs the leader, and tells staff when a gang reaches the strike limit (3 by default). **Take a strike back** picks one and asks why. Strikes can expire after a number of days, or never.
- **Gang applications:** a panel with **Apply for a gang**. The form asks for the gang's name, the leader's in-game name, the members, about the gang and why. It opens a ticket in 「📝」Gang Applications with **Accept** and **Deny** for faction staff. Accepting makes the gang straight away, with the applicant as leader, and puts the member menu in the ticket. Applying needs the verified role. In the ticket, the applicant can press **Draw turf** to draw the gang's turf on the map; accepting gives the new gang the picked blocks nobody else has taken by then.
- **Gang turf (blocks):** leaders press **Draw turf** on `/gang` (faction staff: on the gang in `/faction`) and get a private link to the **drawing page**: the in-game map in their browser, where they draw around the area they want (**Draw**; everything inside becomes theirs), **Paint** or **Erase** blocks one at a time (or 3×3), move and zoom with the mouse, a pinch or the buttons, then press **Save**. It works on phones too. The map is cut into blocks of 150 m and the drawing snaps to them. The link is just for them and works for an hour (press **Draw turf** again for a new one); Discord may ask before it opens it, because the page is the bot's own, reached through the relay (its address changes when the relay restarts, so old links stop working then). An unsaved drawing stays on that device and comes back on the next link. Saving checks again that they still lead the gang. With no relay running, or with **Pick squares instead**, they pick in Discord: first comes an overview of 25 numbered squares (750 m each, Los Santos to start with; arrows and a menu move to other parts of the island); pick a square and its 25 blocks show up close, labelled A1 to E5, with a menu to tick the ones you want. Every change saves straight away. One gang per block, first come first served; other gangs' blocks show striped with their name. A gang may hold 9 blocks (change it, or 0 for no limit, in **Setup** → **Tiers, strikes & blocks**); faction staff aren't held to it and can **Clear all**. The **live map** in 🏠︱official-blocks shows the whole island (open the picture and zoom in to see the streets) with every gang's blocks in its role colour and its name on them, and a panel beside it listing the gangs and how many blocks each holds; it's edited by itself a few seconds after any change (a new role colour too), and its **Draw my gang's turf** button gives a leader the link. Changes are logged in 🗺️》gang-blocks with a close-up picture. Disbanding a gang frees its blocks.
- **Faction support:** a second panel with a menu: Player Report, Gang Report, Strike Appeal, Faction Management and Faction Support. Each type has its own category (「🚨」Faction Reports, 「🏴」Gang Reports, 「⚖️」Strike Appeals, 「👑」Faction Management, 「🎫」Faction Support), made when a ticket opens and deleted when the last one closes. A strike appeal shows the strike, with a **Take strike back** button. Every ticket has Claim, Close and Transcript.
- **Verify:** members press **Verify**, click the icon it asks for (the same quick check as the main server's), then type their character's name (and FiveM name, optional). They get the verified role, and their nickname becomes the character's name. Until then they see only welcome, rules and verify (once the server layout is built).
- **Server layout:** `/faction` → **Server layout** (Manage Server) shows what it would do, then builds the whole faction server: FACTION GUIDELINE, EVENT, FACTION SOURCES, FACTION INFORMATION, FACTION COMMUNITY, FACTION MEDIA, GANG INFO and SUPPORT, then each gang's own category (left as it is). Channels that are already there are taken over by name and renamed into the new style (fancy fonts and emojis don't matter), missing ones are made, and every channel gets its permissions: not verified sees welcome, rules and verify; verified sees the announcements, events, info and chats; gang members, leaders and faction staff also see their own channels. It posts the verify, application and support panels, the welcome, rules (buttons to the faction rules page and the server rules page), gang tiers and strike system cards (a card added to the layout later is posted by itself on startup), and the live blocks map in 🏠︱official-blocks (also posted by itself on startup once that channel exists). **Build + delete leftovers** also deletes the channels that aren't in the layout and have no messages, and old categories left empty. Running it again only fixes what changed. A build cut off by a restart finishes when the bot starts again.
- **Logs:** everything lands in your staff Discord, in 「🔒」Faction Logs: 🏴》gangs, 🗺️》gang-blocks, 👥》gang-members, ⚠️》gang-strikes, 📝》gang-applications (with transcripts), 🎫》faction-tickets, ⚖️》strike-appeals, ✅》faction-verify and ⚙️》faction-setup (the server layout, quick setup and gang channels). The staff bot posts them in red. The faction Discord has no log channels, and the bot posts no log notes in a gang's channels: new members, leaves and removals, new leaders, promotions and demotions, renames and turf changes are only in the faction logs. A gang's 💬︱chat only gets the welcome card when the gang is made. Strike cards still go to ❌︱faction-strikes and the gang's own ❌︱strikes channel, and the leader gets a DM.
- **Looks:** every card is red, with the red Da Trenches logo (also its profile picture), red emojis and the red banner on its panels.

---

## Commands

Everyone only sees the commands they're allowed to use, and `/help` on each bot shows them by category, with a menu that lists every command and what it does (click one to use it). Wherever you'd have to type a name, ID or length, the bot makes suggestions as you type: players online, banned users, case numbers, timeout and giveaway lengths, blocked words and allowed websites.

**Main bot (community server)**

| Who | Commands |
|---|---|
| Everyone | `/help` · `/rules` · `/status` (Players button for who's online) · `/invites user` · `/invites leaderboard` |
| Vouchers (the roles you pick in `/setup vouch`, and staff) | `/vouch @name` in the vouch channel: that person is whitelisted right away |
| Moderators | `/warn` · `/warnings` (with a Clear button) · `/timeout` (`duration:off` takes it away) · `/kick` · `/ban` · `/unban` · `/purge` · `/case` · `/channel lock` · `/channel unlock` · `/channel slowmode` · **right-click a member → Apps → Moderate** |
| Staff | `/giveaway start · end · reroll · cancel · list` · `/reactionroles create · edit · add · remove · list` · `/sticky set · remove · list` · `/ticket add · remove · close` |
| FiveM server | `/server live` · `/server restart` · `/server cancel-restart` |
| Admins | `/setup status · verify · rules · tickets · devtickets · feedback · welcome · restarts · vouch · staffapps · branding · emojis` · `/honeypot setup · stats · disable` (administrators only) · `/automod panel · filter · words · links · ignore · limits` |

**Staff bot (staff Discord)**

| Command | |
|---|---|
| `/fivem players · announce · dm · kick · screenshot · clip · check · reaper · console` | the FiveM server, from Discord |
| `/lookup` | everything about a player |
| `/logs setup · set · off · test` | where every log goes, and who can read them |
| `/logs flags` | what counts as unusual activity, and who is pinged |
| `/setup verify` | the staff verification panel (management accepts each request, then the staff role is given) |
| `/setup staffapps` | where staff applications from your community server go (default: 📝》staff-applications, made by itself) |
| `/changelog post · edit · delete · setup` | write a changelog here; the main bot posts it in your community server (management or higher) |
| `/help` | every command, by category |

**Faction bot (faction Discord)**

| Who | Commands |
|---|---|
| Everyone | `/help` · `/gang` (your gang, its strikes and every gang; `gang:` looks at another one) · **Leave** on `/gang` |
| Gang leaders | `/gang` → **Add members** · **Remove a member** · **Hand over** · **Draw turf** (also **Draw my gang's turf** on the live map) |
| Faction staff (the roles you pick in **Setup**) | `/faction` → **Create a gang** · **All gangs**, or pick a gang (`gang:` goes straight to it) → **Promote** · **Demote** · **New leader** · **Rename** · **Give a strike** · **Take a strike back** · **Add members** · **Remove a member** · **Draw turf** · **Disband** |
| Admins (Manage Server) | `/faction` → **Setup** · **Server layout** |

Coming from an older version: `/players` is the **Players** button on `/status`, `/clearwarnings` is the Clear button on `/warnings`, `/untimeout` is `/timeout duration:off`, `/lock` `/unlock` `/slowmode` are under `/channel`, `/serverlive` and `/restart` are under `/server`, `/branding` and `/emojis` are under `/setup`, `/invites bonus` and `reset` are buttons on `/invites user`, and `/logs clear` is `/logs off`. On the faction bot, `/strike` and the old `/gang` and `/faction` subcommands are buttons on `/gang` and `/faction` now, and `/faction setup` is the **Setup** button on `/faction`. The bots update the command list in Discord by themselves when they start.

---

## One-click start on a Windows VPS

Three files in the bot folder do it all (a fourth, `PAYMENT-MODE.bat`, is under [Payment mode](#payment-mode)). Double-click one: it asks Windows for admin rights, because the bots run as Windows tasks.

| File | What it does |
|---|---|
| `START.bat` | Installs what's missing: Node.js (the LTS version, from nodejs.org), the bots' packages, and the relay program `cloudflared` (from Cloudflare, signature checked). Brings your settings over from a move kit when there's no `.env` yet. Sets the bots and the relay to start with Windows (tasks `DaTrenchesBots` and `DaTrenchesRelay`, run as SYSTEM), starts them and shows the log until every bot is online. Run it again any time: it restarts the bots, and the relay keeps its address |
| `STOP.bat` | Stops the bots and the relay, and keeps them off (also when Windows restarts) until `START.bat` runs again |
| `MOVE-TO-NEW-VPS.bat` | For the **old** VPS when moving. It asks first, then stops the bots there for good, packs `.env` and `data\` into `DaTrenches-move-kit-<date>.zip` on the desktop, and leaves a `MOVED-OUT.txt` so `START.bat` won't start them there again. The bots never run on two VPSes at once (every command would be answered twice) |

They only touch this folder's programs, found by this folder's path, so other Node.js programs on the VPS (another bot, say) keep running. The logic is in `scripts\vps.ps1`.

### Moving to another VPS
1. **New VPS:** open this repository on GitHub, **Code → Download ZIP**, and unzip it where the bots should stay, like `C:\DaTrenches`. Keep the path short: Windows can't reach files that sit too deep. Double-click `START.bat`. It installs everything, then stops because there are no settings yet. If Windows warns that the file came from the internet, press **Run** (or **More info → Run anyway**).
2. **Old VPS:** double-click `MOVE-TO-NEW-VPS.bat` and type `Y`. The bots go offline, and the move kit appears on the desktop.
3. Copy the move kit to the new VPS (copy and paste through Remote Desktop works). It holds the bot tokens, so don't share it or upload it anywhere public.
4. **New VPS:** put the move kit in the bot folder (the desktop or Downloads work too) and double-click `START.bat` again. It restores the settings, starts the bots and shows when they're online.
5. Delete the move kit on both VPSes.

Doing step 1 first keeps the bots offline only for steps 2 to 4. The FiveM server needs no change: the relay gets a new address on the new VPS, the staff bot posts it, and `datrenches_bridge` 3.6.1 or newer switches over by itself.

To update the bots later, download the ZIP again, copy its files over the bot folder (`.env` and `data\` aren't in it, so yours stay), and run `START.bat`.

### Payment mode
Holds all three bots while a payment is missing, without turning them off. While it's on:
- the bots stay **online**, with the status "⚠️ Payment not received · contact @pmxl";
- every panel and card they keep in Discord (verify, tickets, rules, status, staff applications, giveaways, the faction cards…) shows only the notice card: the bot's picture, **Payment was not received. Please contact the bot owner @pmxl for assistance.**, what is on hold and since when, and a **Contact @pmxl** button that opens their Discord profile (only while the notice text names @pmxl);
- then **every other message the bots ever posted** shows it too: every log card, welcome card, ticket message and so on, in every channel and thread they can see. The newest few in every channel go first (within a minute or two), then the rest: about a minute for every 1,500 messages (about 5,000 today, nearly all log cards in the staff Discord). A message that can't be changed (in an archived thread, or a channel the bots can't reach) stays as it was, but its buttons only answer with the notice;
- every command, button, menu and form answers with that notice (only the person who used it sees it);
- the logs stop: each log channel gets the notice once, and the FiveM server's logs are dropped. The turf drawing page shows the notice too.

Turning it off restarts the bots normally: every panel and card goes back exactly as it was before the features start, the notices in the log channels are deleted (also one that was still on its way when the switch went off), and the logs carry on. Every other message is then put back in the background, the newest first, while the bots run normally (about 8 minutes for 5,000). If the bots restart before that's done, they carry on from where they were. Discord marks every message that was swapped and put back as "(edited)".

Switch it in **Bot Control** (the website: the bot's **Billing** tab, owners only) or with **`PAYMENT-MODE.bat`** (it shows whether it's on and asks first; `PAYMENT-MODE.bat -Mode On` or `-Mode Off` skips the question). Both write `data\payment-mode.json`, which the running bots watch: they switch within about 15 seconds. Both also show how far the bots are with every other message (`data\payment-progress.json`). The setting stays through restarts and goes with a move kit.

Every message is saved **before** it changes, so it can always be put back: the panels and cards in `data\payment-hold.json`, every other message in `data\payment-hold\` (one file per channel, deleted once that channel is back). A copy of the last round stays in `data\payment-hold-last\` just in case. A message that can't be put back at one start is tried again at the next (at three starts at most).

---

## Setup

### 1. Install Node.js
Install **Node.js 20 or newer** from <https://nodejs.org>. On a Windows VPS, `START.bat` does this for you (see above).

### 2. Create the bots
At <https://discord.com/developers/applications>:
1. **Main bot:** New Application → **Bot** tab → **Reset Token** (this is `DISCORD_TOKEN`). Turn on **Server Members Intent** and **Message Content Intent**.
2. **Staff bot:** New Application again, e.g. "Da Trenches Staff" → **Bot** → **Reset Token** (this is `LOGS_BOT_TOKEN`). Turn on **Message Content Intent** (for posts typed in the Development channels). Without it the staff bot still starts and everything else works; only typed Development posts wait for it (`/changelog post` works there either way).
3. **Faction bot:** New Application again, e.g. "Da Trenches Factions" → **Bot** → **Reset Token** (this is `FACTION_BOT_TOKEN`). Turn on **Server Members Intent**. It sets its own profile picture (the red logo) when it starts. Leave the token empty and the faction bot simply stays off.

Keep tokens out of chats. Anyone with a token can control that bot.

### 3. Configure
Copy `.env.example` to `.env` and fill in the tokens, `BRAND_NAME` and your `FIVEM_JOIN_CODE` (the part after cfx.re/join/). The server's address is found automatically from the join code while the server is online. Set `FIVEM_HOST` / `FIVEM_PORT` only if you want to pin it.

### 4. Run
```powershell
npm install
npm test
npm start
```
`npm test` runs 121 offline tests. They cover every feature, all three bots, and the Components V2 limits on every message, with no tokens needed. On the first start each bot uploads its emojis, which takes about a minute.

### 5. Invite the bots
`npm start` prints the invite link of a bot that still needs a server.
- **Main bot** goes in your **community server**. Then drag its role above the roles it manages.
- **Staff bot** goes in your **staff Discord**: a separate server for your staff, **without** the main bot in it. Its invite link asks only for what it needs (manage channels and roles, post messages). As soon as it joins, it creates every log channel there and moves all logs over by itself.
- **Faction bot** goes in your **faction Discord** (or your community server). Its invite link asks for Administrator, because it makes roles, categories, channels, voice channels and tickets and sets nicknames. Drag its role above your members' roles (or give it a staff role that's already above them), so it can give the gang, member and verified roles and change nicknames.

### 6. Main server
| Command | |
|---|---|
| `/setup rules channel:#rules` | posts the rules card with buttons to the rules pages (add `ping_everyone:true` to ping once; `page:` / `faction_page:` change the links, `default` goes back) |
| `/setup verify channel:#verify role:@Verified` | verification panel |
| `/setup welcome channel:#welcome` | welcome messages that send new members to the rules. Let @everyone see #welcome (read-only), or they only get the DM |
| `/setup status channel:#server-status` | live status panel |
| `/setup restarts channel:#restarts ping_role:@Restart Pings` | the channel that counts down to every restart (optional: the status channel is used otherwise) |
| `/setup branding` | check the brand line; add `website:` or `tagline:` if you like |
| `/honeypot setup` | leave `channel` empty and it creates its own #honeypot (administrators only) |
| `/server live channel:#announcements` | "Server Live" connect-code card + Verified ping |
| `/setup tickets channel:#support staff_role:@Staff` | ticket panel ("Select a category") |
| `/setup devtickets channel:#dev-tickets dev_role:@Development team` | moves the dev ticket panel (the first start already posts it in your Development category) |
| `/setup staffapps open:True` | opens staff applications (`open:False` closes them). The first start already posts the panel, closed, in your channel called *staff-application*; `channel:` moves it, `wait_days:` sets the wait after a denial |
| `/setup vouch channel:#vouch whitelist_role:@Whitelisted review_channel:#vouch-review store:yourstore.tebex.io` | the whitelist panel; then pick who can use `/vouch` (instant whitelist) in the menu it shows. Run `/setup vouch` with no options to open those menus again (the vouch channel can be changed there too) |
| `/setup feedback channel:#ticket-feedback` | where ticket ratings are posted (staff-only, or public to show off your reviews). Without it they still go to the staff Discord's log |
| `/reactionroles create title:Pick your roles` | then `/reactionroles add role:@Role emoji:🎮` for each role |
| `/automod panel` | AutoMod switches |

### 7. Staff Discord
When the staff bot joins your staff Discord, it creates 17 private log categories (「🔒」Member Logs, 「🔒」Message Logs, 「🔒」Voice Logs and so on, see the table above) with all 103 channels, and every log goes there from then on. This also happens on its own if you start out in a test server and invite the staff bot to your staff Discord later. A staff Discord set up with an older version gets 「🔒」Faction Logs and its 6 channels on the next start.

Then run **`/logs setup`** in the staff Discord and pick the **roles that can read the logs** (up to 10, for example management and owner): until you do, only admins can see the log channels. You can move any log type to another channel from the same panel. `/logs test` sends a test log to every channel.

**Staff verification:** `/setup verify channel:#verify requests_channel:#staff-requests` posts a Verify panel in the staff Discord (the same quick emoji check as the main server's). Passing it sends a **join request** to the requests channel, pinging the approver role. Someone with that role (the role called **management** unless you pick `approver_role:`) or any higher role presses **Accept** or **Deny**. Accepting gives the role called **staff** (or the one you pick with `role:`), and the bot DMs them either way. After a denial they can ask again 24 hours later. People with the approver role or higher get the role right after the check. Let @everyone see only the panel's channel, keep the requests channel to management, and show your staff channels to the staff role. Verifying never opens the log channels: those stay with the roles picked in `/logs setup`. If the panel is deleted, the staff bot posts it again when it starts.

**Staff applications:** nothing to set up. The staff bot makes 📝》staff-applications next to 📥》staff-requests (the same permissions) and keeps the open/close card at its bottom. `/setup staffapps channel:` sends them to another channel instead. Keep that channel to management: applications have people's answers in them.

**Changelogs:** nothing to set up. `/changelog post` in the staff Discord posts in your community server's channel called *changelog* or *updates* (the preview says which). `/changelog setup` (Administrator or the server owner) picks another channel, adds a ping role to the ping menu (`ping_role:`, once per role, up to 22) or takes one off (`remove_ping_role:`, or **All of them**), all suggested from your community server while you type, and picks the lowest staff rank that may post (default: management, and every rank above it). The main bot needs **Send Messages** in that channel (plus **Attach Files** for pictures, and **Mention @everyone, @here and All Roles** to ping @everyone, @here or a role that isn't pingable by everyone). The preview says what's missing.

**Development channels:** make a category with *Development* in its name in both servers and give the channels the same names (the emoji in front doesn't matter: 🛠️》dev-updates posts in 🛠️・dev-updates). The staff bot needs **Message Content Intent** to read what's typed (step 2). In the staff Discord, let staff read the category and let the posting rank send; `/changelog setup poster_role:` sets that for you on every Development channel. In your community server the main bot needs **Send Messages** and **Attach Files** there (plus **Mention @everyone, @here and All Roles** for pings). A staff channel with no twin says so in its how-to.

### 8. Faction bot
1. In your faction Discord, run **`/faction`** and press **Server layout** (needs Manage Server). It shows what it would do first: the channels it keeps (and renames into the new style), the ones it makes, the roles it uses and the empty leftovers it could delete. It finds your roles by name (Verified or Community, Gang Member or Faction Member, Gang Leader or Faction Leader, co-leaders, and roles with Mgnt, Management, Staff or Moderator in the name for faction staff) and makes the missing ones. Press **Build**, or **Build + delete leftovers**.
   Want only the bot's own channels instead? `/faction` → **Setup** → **Quick setup** makes the **Gang Leader** and **Faction Verified** roles and a 「🏴」Factions category with ✅》verify, 📝》gang-applications and 🎫》faction-support (each with its panel) and ⚠️》gang-strikes.
2. `/faction` → **Setup**: check the **faction staff roles** in the first menu. They see every gang's channels and the faction tickets, and can use `/faction`. Until there's one, only people with Manage Server can.
3. Optional, in **Setup**: **Tiers, strikes & blocks** (tier names and member limits, the strike limit, days until a strike expires, how many map blocks a gang may hold), gang voice channels on or off, nicknames on or off, the gang leader, gang member and verified roles, and other channels for the panels.
4. Make gangs with `/faction` → **Create a gang**, or by accepting gang applications.
5. People who were in the server before press **Verify** once, to get the verified role and see the faction channels.

### 9. FiveM resource (in-game + txAdmin logs)
1. Copy `fivem/datrenches_bridge` into your server's `resources` folder.
2. Add this to `server.cfg`, using the same secret as `BRIDGE_SECRET` in `.env`:
   ```cfg
   set datrenches_url "http://127.0.0.1:30125/fivem"   # bot address + BRIDGE_PORT
   set datrenches_secret "paste-a-long-random-secret-here"
   ensure baseevents          # needed for kills, deaths and vehicle logs
   ensure screenshot-basic    # optional: screenshots (/fivem screenshot + on anticheat flags)
   ensure datrenches_bridge
   add_ace resource.datrenches_bridge command allow   # lets /fivem console run restricted commands
   ```
   **Nearest Postal** comes from a postal list on your server, found by itself (3.6.4): the `nearest-postal` resource, any resource with "postal" in its name, or `jg-hud` (it comes with nearest-postal's list). Without one, logs show coordinates instead. **Bridge Connected** says where the postals came from.

   **Postal map for players:** postal numbers only show on the pause-menu map and minimap with a postal map, a free texture pack: Virus_City's "Postal Code Map & Minimap - New & Improved" on forum.cfx.re. Its numbers match nearest-postal's default list (`new-postals.json`), which jg-hud copies. The free `nearest-postal` script (github.com/DevBlocky/nearest-postal) adds `/postal 123` (a route to that postal) and shows the nearest postal next to the map.
3. Optional switches. Each defaults to on, except `ip` and `tokens`:
   ```cfg
   set datrenches_log_chat "true"        set datrenches_log_commands "true"
   set datrenches_log_deaths "true"      set datrenches_log_damage "true"
   set datrenches_log_shooting "true"    set datrenches_log_explosions "true"
   set datrenches_log_vehicles "true"    set datrenches_log_anticheat "true"
   set datrenches_log_economy "true"     set datrenches_log_resources "true"
   set datrenches_log_weapons "true"     # guns players pull out (each gun once per player per 10 minutes)
   set datrenches_log_items "true"       # ox_inventory: what players get and how (spawned, bought, crafted, given, taken, picked up, from a stash)
   set datrenches_log_adminmenu "true"   # the txAdmin in-game menu + Luxu Admin
   set datrenches_log_reaper "true"      # Reaper AntiCheat v4
   set datrenches_reaper_resource "ReaperV4"   # Reaper's resource name, if you renamed it
   set datrenches_reaper_evidence "true"       # ask Reaper for a screenshot + screen recording on every detection
   set datrenches_log_ip "false"         # player IPs (hidden behind a spoiler)
   set datrenches_log_tokens "false"     # the actual hardware token values (the count is always shown)
   set datrenches_report_command "report"           # in-game /report ("" turns it off; skipped if another script owns /report)
   set datrenches_screenshots "true"                # screenshots need screenshot-basic
   set datrenches_clips "true"                      # screen clips: /fivem clip and Screenshot + clip (3.6, built in)
   set datrenches_auto_clips "true"                 # also a clip on anticheat flags, cheat checks and Reaper detections
   set datrenches_cheat_checks "true"               # check everyone for signs of a mod menu (3.6)
   add_ace identifier.license:xxxx datrenches.exempt allow   # never cheat-check this player (put their license in)
   set datrenches_postal_resource "nearest-postal"  # only if the postal list is somewhere else (datrenches_postal_file picks the file)
   set datrenches_limit_entities 40      # anticheat thresholds per player per 10 seconds
   set datrenches_limit_particles 40
   set datrenches_limit_projectiles 30
   set datrenches_limit_fires 20
   set datrenches_allowed_ip "1.2.3.4"   # only accept /fivem commands from the bot's IP
   set datrenches_poll "auto"            # fetch /fivem commands through datrenches_url (auto: when it's https)
   set datrenches_follow_relay "true"    # find the bot's new relay address by itself (3.6.1, see "The relay" below)
   ```
4. Restart the server. **Bridge Connected** appears in `server-events`, and says whether postals, screenshots, `/server restart`, Luxu Admin and Reaper work.

**Luxu Admin:** nothing to set up. If `luxu_admin` is running, the bridge picks up its events by itself. Start `datrenches_bridge` after `luxu_admin` in server.cfg.

**Reaper AntiCheat v4:** nothing to set up either. Reaper needs version 3.3 of the resource. If you renamed Reaper's resource, set `datrenches_reaper_resource`.

The resource has a small client script that counts shots fired (for the shooting log), takes screenshots and clips when the server asks, and says which resources the player's game runs. Its page (`clip.html`) is invisible and only does something while a clip is recorded. Everything else runs on the server.

**Updating to 3.6.5:** upload the whole `datrenches_bridge` folder (`fxmanifest.lua`, `server.lua`, `client.lua`, `clip.html` and `sign.js`) over the old one in `resources/datrenches_bridge`, then run these two in the server console (txAdmin → Live Console):
```
refresh
restart datrenches_bridge
```
From 3.5 or older, `fxmanifest.lua` has to be replaced: it's what loads `clip.html` and `sign.js` (screen clips and cheat checks came in 3.6, following the relay in 3.6.1). Players already in the server get the new files by themselves. **Bridge Connected** then shows v3.6.5 with a Postals, a Screen clips, a Cheat checks and a Relay address line. New in 3.6.5: screen clips of up to a minute (**Clip 1 min**, `/fivem clip seconds:60`); a clip over 30 seconds is recorded 960 pixels wide so it stays well under Discord's limit. New in 3.6.4: postals are found in nearest-postal, any resource with "postal" in its name, or jg-hud, also when one starts after the bridge. New in 3.6.3: txAdmin's admin list changes are logged, with the admins in the server by name. New in 3.6.2: Reaper's screenshot as a txAdmin ban goes through (kept with the ban, see **Ban evidence**), and after a restart it finds the relay's address even when server.cfg still has an old one that was only fixed in the console.

**Screenshots (version 3.5.1).** `screenshot-basic` takes the picture in the player's game, and the client script sends it to the server over the game connection. Older versions let screenshot-basic upload it to the server's own address (`http://<server>/screenshot-basic/upload`), which some hosts' DDoS protection blocks, so no screenshot ever arrived. The bot also hears how far each one got, so a screenshot that doesn't come says why: their game didn't answer, didn't finish the picture (their game was minimized), or the player left.

**Screen clips (version 3.6, up to a minute since 3.6.5).** The resource's own page records the game's picture in the player's game (video only, up to 1280 pixels wide, 960 for a clip over 30 seconds), then sends it to the server over the game connection a piece at a time, in the background. The server posts it to the bot, which shows it in Discord's video player. The bot hears how far it got (their game got the request, is recording, is sending it), so a clip that doesn't come says where it stopped. A clip is at most 9.5 MB, Discord's limit for bots.

**Guns, items and money (version 3.5).** The unusual-activity flags need to see guns and money:
- **Weapon names:** add-on guns show by the name your server gives them (read from ox_inventory, QBCore or ESX), not as a number.
- **Guns pulled out:** checked every 3 seconds on the server, so a new player holding a gun is noticed even if nothing else happens.
- **ox_inventory:** every item a player gets is logged with how they got it: spawned in by a script or an admin, bought (shop and price), crafted, given by another player, taken from another player, picked up, or taken out of a stash, trunk or glovebox. Each one is checked a second later, so a purchase that failed isn't logged.
- **ESX money:** every add, remove and set of cash, bank and black money, with the reason and the new balance. ESX and ox_inventory report the same change twice (the account and the money item); it's logged and counted once.
- **Bridge Connected** says whether the item logs are on and how many weapon names were found.
- QBCore money and job changes were already logged.
- **Updating from 3.4 or 3.5:** upload the whole folder (see Updating to 3.6.5 above).

**`/server restart` needs txAdmin and version 3.1 of the resource.** At the end of the countdown the resource kicks everyone with a restart message and shuts the server down. txAdmin sees it stop and starts it again, the same way it recovers from a crash. If your server doesn't run under txAdmin, `/server restart` refuses (nothing would start the server again). Updating from an older version: replace the three files in `resources/datrenches_bridge` and restart the server once.

If the bot and the server run on the same machine, set `BRIDGE_HOST=127.0.0.1` in `.env`. If they're on different machines, point `datrenches_url` at the bot's IP and open `BRIDGE_PORT` on its firewall. While the bot is offline, the resource keeps up to 500 events and sends them when it's back.

**When the bot can't reach your FiveM server.** Some hosts' DDoS protection blocks connections from the bot to the FiveM server, so `/fivem`, `/server restart` and the status panel get no answer. The status panel then says Offline while people are playing. Version 3.4 of the resource fixes this: it fetches the commands from the bot through `datrenches_url`, the same way it sends the logs, and the status panel gets its player list the same way.
- This happens by itself when `datrenches_url` starts with `https://` (for example a Cloudflare tunnel to `BRIDGE_PORT`) or points at the same machine.
- `set datrenches_poll "true"` also turns it on for a plain `http://` address, and `"false"` turns it off.
- **Bridge Connected** says which way the commands go. It also warns when the server runs an older resource than the one that comes with the bot.
- A relay can drop a request now and then. Since 3.4.1 the resource keeps its answers until they arrive and answers a repeated command from memory, so the bot sends a lost command again without it running twice (to 3.4.0 it only re-sends `players`). While the resource keeps checking in, one lost answer doesn't make the status panel say Offline.
- With no resource checking in and no answer from the server, the status panel asks FiveM's server list (it finds the server from `FIVEM_JOIN_CODE`, even an unlisted one). It shows Online with the player count while FiveM has seen the server in the last 8 minutes (servers check in every 3), but only when it checked in after the resource went quiet: a crash or a restart still shows straight away. The Players button then shows only the count if FiveM doesn't list the names.

**The relay and its address (version 3.6.1).** When the FiveM server can't connect to the bot's PC, a Cloudflare quick tunnel (the relay) carries everything: logs, screenshots, clips, cheat alerts and `/fivem` commands. `datrenches_url` is then `https://<words>.trycloudflare.com/fivem`.
- `run-relay.ps1` keeps the relay running. On Windows the `DaTrenchesRelay` scheduled task starts it at boot. It starts the relay again if it stops, and also if it can't be reached from outside for 5 minutes while the bots answer locally (at most once every 30 minutes). Its log is `logs\relay-runner.log`, the relay's own is `cloudflared\relay.log`. Restarting the bots doesn't touch the relay. Cloudflare sometimes refuses new quick tunnels for a few minutes (`status 429` in the runner's log, mostly after many in a row); the runner keeps trying, waiting longer each time (up to 5 minutes).
- A quick tunnel gets a new random address every time it starts. `run-relay.ps1` writes it to `cloudflared\relay-url.txt`. The staff bot posts it in the Server Events log channel: one **📡 Relay Address** message, posted by its own webhook and edited when the address changes. If someone deletes it, the bot posts it again.
- The resource learns where that message is from the bot. When the bot hasn't answered for 90 seconds, it reads the message (at most once a minute) and switches to the address on it. It keeps that address for the next start, until you change `datrenches_url` in server.cfg (then yours wins). **Relay Address Found** in server-events says when it switched.
- The address is signed with `BRIDGE_SECRET` (`sign.js` checks it), so whoever gets hold of the message's link can't point the server, or its secret, anywhere else.
- It needs to have connected once, to learn where the message is. So after installing 3.6.1 or newer, `datrenches_url` has to be the relay's current address one time.
- When the server stopped checking in, `/fivem` and the log buttons say so (**The FiveM server isn't connected to the bot**), with the two console commands for the relay's current address.
- With an older resource, **Relay Address Changed** in server-events gives the console commands for the new address.
- `set datrenches_follow_relay "false"` turns following off.

**Logging from your own scripts:**
```lua
exports.datrenches_bridge:log('Car bought', 'Bought a Sultan', { Price = '$25,000', Dealer = 'PDM' }, source, 'economy')
-- or: TriggerEvent('datrenches:log', 'Title', 'Description', { Field = 'value' }, source, 'custom')
```
Categories: `reports`, `joins`, `leaving`, `deaths`, `damage`, `shooting`, `explosions`, `anticheat`, `kicks`, `bans`, `warnings`, `staff`, `txadmin`, `chat`, `commands`, `vehicles`, `economy`, `screenshots`, `server`, `custom`.

### 10. Keep it running 24/7
```powershell
npm install -g pm2
pm2 start src/index.js --name dtrz-bots
pm2 save
```
On Windows, `START.bat` sets this up for you (see "One-click start on a Windows VPS"): scheduled tasks that start at boot, where `run-bot.ps1` starts the bots again 10 seconds after they stop and `run-relay.ps1` does the same for the relay (see "The relay and its address" above).

---

## Customising
- **Rules:** the rules are on the rules website (`RULES_PAGE` and `FACTION_RULES_PAGE` in `src/rules.js`), a Cloudflare Pages project named `datrenches-rules`. Its source is `rules-site/`: the rule text is in `server.mjs` and `faction.mjs`. To change a rule, edit it there, change `UPDATED` in `build.mjs`, run `node rules-site/build.mjs`, then in Cloudflare open **Workers & Pages** → `datrenches-rules` → **Create a new deployment** and upload `rules-site/out/da-trenches-rules-site.zip`. Then set `RULES_UPDATED` in `src/rules.js` (the date at the bottom of the card) and restart; the posted cards update themselves. To use other pages, `/setup rules page:` / `faction_page:`.
- **Colours:** `Colors` in `src/ui.js`.
- **Emojis:** edit `scripts/render-emojis.ps1`, run `powershell -ExecutionPolicy Bypass -File scripts\render-emojis.ps1`, restart (new ones upload automatically), and run `/setup emojis reupload:true` for changed ones.
- **Name:** `BRAND_NAME` in `.env`.
- **Banner:** `assets/banner.webp` (the Da Trenches logo with a see-through background, so it sits nicely on dark and light Discord). Replace that file to change it, or set `SERVER_BANNER_URL` to use an image link instead. It's sent along with each message that shows it. Messages that update all the time (the status panel, giveaway entry counts) only send it once. A reaction role panel can go without it with `/reactionroles edit banner:false`.
- **Brand line:** `/setup branding` (name, tagline, invite link, website, logo, or turn it off with `show:false`). The logo follows your server icon unless you upload one or set `SERVER_LOGO_URL`.
- Settings changed with commands are saved in `data/db.json`.

## Troubleshooting
| Problem | Fix |
|---|---|
| `Used disallowed intents` | Turn on both intents for the **main** bot, and Server Members Intent for the **faction** bot (step 2). The staff bot never stops for this: it starts without Message Content Intent and says so in the log |
| No logs anywhere | `LOGS_BOT_TOKEN` must be set and the staff bot invited to your staff Discord |
| `[faction-bot] FACTION_BOT_TOKEN is empty` | Put the faction bot's token in `.env` as `FACTION_BOT_TOKEN` and restart |
| Making a gang fails | The faction bot needs Manage Roles + Manage Channels, and the server needs room for 10 more channels (Discord allows 500, categories included) |
| A gang role isn't given, or a nickname isn't set | Drag the faction bot's role above the gang roles and your members' roles |
| Logs didn't move to the staff Discord | The main bot must **not** be in that server, and the staff bot needs **Manage Channels** + **Manage Roles** there. Restart the bots or run `/logs setup` there and press **Create** |
| Status panel says **Offline** | The bot can't reach `http://FIVEM_HOST:FIVEM_PORT/dynamic.json`. Check host/port, or set `FIVEM_JOIN_CODE` |
| No in-game logs | Check the FXServer console for `[Da Trenches]` messages. The secrets must match |
| No kill / vehicle logs | `ensure baseevents` in server.cfg |
| Logs show coordinates instead of **Nearest Postal** | No postal list was found (**Bridge Connected** says so). Install `nearest-postal`, or set `datrenches_postal_resource` (and `datrenches_postal_file`) to where yours is. 3.6.4 also looks in jg-hud and any resource with "postal" in its name |
| Kill, death or anticheat logs have no map | The map tiles aren't there: run `node scripts/get-map.js` in the bot's folder (it fills in what's missing). A log has no map when the player's position didn't come with it, or after 30 maps in one minute |
| `/fivem screenshot` says screenshot-basic is not running | `ensure screenshot-basic` in server.cfg (before `datrenches_bridge`) |
| "No screenshot came back within 45 seconds" | Update the resource to 3.6.5 (the whole folder). Versions before 3.5.1 let screenshot-basic upload the picture to the server's own address, which some hosts block. 3.5.1 and newer also say where a screenshot got stuck |
| `/fivem clip` or **Screenshot + clip** says to update the bridge, or **Clip 1 min** records only 30 seconds | Upload the whole 3.6.5 folder, including `clip.html`, `sign.js` and `fxmanifest.lua`, then `refresh` and `restart datrenches_bridge` |
| "The FiveM server isn't connected to the bot" | The resource stopped checking in. The card says when it last did and gives the two console commands for the relay's current address (`set datrenches_url …` and `restart datrenches_bridge`). Put the same address in server.cfg. "The FiveM server is reconnecting" means it checked in during the last 3 minutes: try again in a minute |
| In-game logs and `/fivem` stopped, and the FXServer console says "HTTP 0" | The relay's address changed. 3.6.1 and newer switch by themselves within about two minutes once they've connected once. Older versions: use the commands on the **Relay Address Changed** card in server-events. `logs\relay-runner.log` says when the relay started again and why |
| "The relay address posted in Discord is not signed with this server's datrenches_secret" | `datrenches_secret` in server.cfg isn't the same as `BRIDGE_SECRET` in the bot's `.env` |
| "Their game couldn't record it: … MediaRecorder …" or "WebGL is not available" | That player's game can't record video. Use `/fivem screenshot` for them |
| A clip is black, or "nothing was recorded" | Their game was probably minimized or alt-tabbed while it recorded. Try again while they're playing. If every clip comes out black, recording doesn't work on your FiveM build: use screenshots |
| Cheat checks flag one of your staff | Add `add_ace identifier.license:<their license> datrenches.exempt allow` to server.cfg. Staff using the txAdmin menu or Luxu Admin, and anyone with the `command` ACE, are already skipped in the 15-second checks |
| Nothing in 🚨》reaper-detections | The resource must be version 3.3 (**Bridge Connected** shows a Reaper line). Copy one Reaper detection line from the server console and send it over: the bridge looks for "… has been detected for …" |
| `/fivem reaper` says ReaperV4 is not running | Set `datrenches_reaper_resource` to the name of your Reaper resource folder |
| No economy logs | Your QBCore/ESX version must trigger the standard events, or log from your scripts with the API above |
| "Deleted by" shows *Unknown* | Give the main bot **View Audit Log** |
| Invites show *Unknown — give the bot Manage Server* | Give the main bot **Manage Server** (Discord only shows invites to bots that have it) |
| A reaction doesn't give the role | Drag the main bot's role **above** that role in Server Settings → Roles. A "Reaction Role Failed" log tells you which role |
| `/server restart` says to update the resource | Replace the files in `resources/datrenches_bridge` with the new version (3.1) and restart the server once |
| `/server restart` says the server isn't run by txAdmin | Start the server through txAdmin, or restart it from your host's panel |
| The brand line shows a purple heart instead of your logo | Your server has no icon yet. Add one (the logo updates by itself), or use `/setup branding logo:` |
| New members don't see the welcome message | They can't see #welcome before verifying. Let @everyone view it, or rely on the DM |
| `START.bat` says the bots already run from another folder | The tasks run another copy of the bots on this VPS. Update that copy instead (copy the new files over it and run its `START.bat`), or run `MOVE-TO-NEW-VPS.bat` in that folder first |
| `START.bat` says the bots were moved from this folder | `MOVE-TO-NEW-VPS.bat` moved them to another VPS (`MOVED-OUT.txt` says when). To run them here again, run `STOP.bat` on the other VPS, delete `MOVED-OUT.txt` and run `START.bat` |
| `START.bat` says the path is too long | Move the bot folder somewhere shorter, like `C:\DaTrenches`, and run `START.bat` there |
