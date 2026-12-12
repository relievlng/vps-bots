# Server Manager Bot

A Discord bot for member verification and detailed server logs. Every message it posts uses Components V2, with its own black-and-white custom emojis.

It runs on this VPS from `C:\discord-bot`, under a Windows Scheduled Task named **DiscordBot**. The task starts the bot at boot and restarts it if it crashes.

## What it does

**Logs, set up automatically.** When the bot joins a server, it creates a private **📋 Server Logs** category that only admins can see:

| Channel | What goes there |
|---|---|
| 📥・join-leave | Joins (account age, which invite was used and who made it, rejoin count, risk score) and leaves (time in server, roles they had) |
| ✅・verify-logs | A full member info card for everyone who verifies, plus failed captcha attempts |
| 👤・member-logs | Nicknames, roles added or removed (and by whom), username, display name and avatar changes, boosts, onboarding |
| 💬・message-logs | Deleted messages (content, attachments, reply target), edits (before and after), ghost pings, bulk deletes with a .txt transcript |
| 🔨・mod-logs | Bans, kicks, timeouts, prunes, AutoMod hits (with the matched keyword), messages deleted by staff, pins |
| 🔊・voice-logs | Joins and leaves (with how long they stayed), moves, mute, deafen, streaming, camera, and staff moves or disconnects |
| ⚙️・server-logs | Every other audit log entry: channels, permission overwrites (exact permission changes), roles, emojis, stickers, invites, webhooks, threads, events, integrations, bots added, and server settings. Each entry shows who did it, the reason, and before and after values |

**Verification.** `/setup verify` posts a Verify button. If captcha is on (the default), members answer a quick math question first. When someone verifies, verify-logs gets a card with everything Discord shows about them:
- identity, account age, join date, and time taken to verify
- the invite they used, how many times they've joined, and their name history
- avatar and banner, badges, roles, and key permissions
- failed captcha attempts and a risk score (new account, no avatar, Discord spam flag, and so on)

The card also has **Unverify / Timeout / Kick / Ban** buttons. Kick, ban and timeout ask for a reason first.

Discord never gives bots anyone's IP address, email, phone number or location. The card shows the full public profile plus what the bot tracks itself.

## Commands

| Command | Who can use it | What it does |
|---|---|---|
| `/setup logs [staff_role] [single_channel]` | Manage Server | Creates or repairs the log channels. Pass `staff_role` to let staff read them, or `single_channel` to put every log in one channel |
| `/setup verify channel role [unverified_role] [captcha]` | Manage Server | Posts the Verify panel |
| `/whois user` | Timeout Members | Shows the full member info card (only you see it) |
| `/verify user` · `/unverify user` | Manage Roles | Verifies or unverifies a member by hand |
| `/config` | Manage Server | Shows the current settings |

To lock the server behind verification, deny **View Channel** to @everyone on your channels, then allow it for the Verified role. Leave the verify channel visible to everyone. The bot's role must be **above** the Verified role.

## Permissions the bot needs

Manage Roles, Manage Channels, Manage Server (for invite tracking), View Audit Log, Kick Members, Ban Members, Timeout Members, View Channels, Send Messages, Embed Links, Attach Files, and Read Message History. In the Developer Portal, **Server Members Intent** and **Message Content Intent** must be turned on.

## Custom emojis

The icons are in `assets\emojis` and are drawn by `tools\make-emojis.ps1`. The bot uploads them as application emojis on startup. To change them:
1. Edit and re-run the script.
2. Delete the old emojis in the Developer Portal (your app → Emojis).
3. Restart the bot.

## Managing the bot on the VPS

```powershell
Get-ScheduledTask -TaskName DiscordBot | Select-Object State
```
```powershell
Get-Content C:\discord-bot\logs\bot.log -Tail 50 -Wait
```
Restart the bot after changing code. The task brings it back within 10 seconds:
```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*src\index.js*' | Invoke-CimMethod -MethodName Terminate
```

Settings and member history are saved in `C:\discord-bot\data\guilds.json`.
