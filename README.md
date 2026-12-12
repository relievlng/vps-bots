# vps-bots

Every bot on the VPS in one private repo, so they can be redeployed from the **VPS Manager** website
(https://winksleftnut.men → **Deploy**), on this VPS or on a new one.

The bots keep running from their own folders on the VPS. This repo holds a copy of their code, one folder per bot:

| Folder | Live folder on the VPS | What it is | Restarted by |
|---|---|---|---|
| `datrenches/` | `C:\datrenches-bot` | Da Trenches main, staff and faction bots, FiveM bridge, rules site | Da Trenches |
| `voidbots/` | `C:\Users\wink\Downloads\voidbots-v2-update` | Void, staff, customer and media bots | VoidBots |
| `voidbots-vps/` | `C:\voidbots` | The Void bots' start script and task setup (scripts only) | |
| `novel/` | `C:\Users\wink\Documents\Bot\Bot` | Novel Management bot and its website | Novel Management |
| `048/` | `C:\discord-bot` | The 048 bot (Server Manager) | 048 |
| `auto-update/` | `C:\auto-update` | GitHub auto-update and keep-running scripts | |
| `vps-manager/` | `C:\Users\wink\Documents\Bot\control-panel` | The VPS Manager website itself | |
| `deploy/` | | `bots.json` (the list above), `vpsbots.ps1` (save / redeploy / move kit), `new-vps.ps1` (new VPS setup) | |

## What never goes in here

Settings and secrets stay on the VPS: every `.env` file, the bots' `data` folders and databases, logs,
`node_modules`, tunnel credentials and keys. Every save is checked before it's committed: if a file contains the value
of any bot token, password, API key or webhook from the bots' settings files, or text shaped like a Discord token,
GitHub token or private key, the save stops and says which file. (The old `voidbots/bot.py` is left out for that
reason: it has a Discord token written in it.)

## Save, redeploy

On the website, **Deploy**:

- **Save to GitHub** copies the code from the live folders into this repo and pushes it. It never changes the live
  folders. If GitHub has newer commits (someone edited a file on GitHub), they're merged on GitHub's side, and the
  next redeploy brings them to the VPS. If GitHub and the VPS changed the same file, nothing is merged: the VPS's
  version is pushed to a `vps-save-…` branch and the page says which files clash.
- **Redeploy all** saves first (so edits made on the VPS are never lost), brings GitHub's newest code into the live
  folders, installs packages where `package.json` / `requirements.txt` changed, and restarts every bot that was
  running. Bots that were stopped on purpose stay stopped.

The same from PowerShell on the VPS: `deploy\vpsbots.ps1 -Action Status | Save | Redeploy` (add `-DryRun` to see what
would happen).

The VPS Manager runs as a Windows task that can't use the GitHub sign-in saved in Windows, so it reaches this repo
with a read/write deploy key in `C:\ProgramData\vps-bots` (Settings → Deploy keys on GitHub).

## Moving to a new VPS

On the website, **Deploy → Move to a new VPS** makes a one-time setup command (valid for an hour). Paste it into
PowerShell (as Administrator) on a fresh Windows VPS. It installs what the bots need (Git, Node.js, Python 3.12,
MariaDB, cloudflared), puts every bot in the same folders as here and installs their packages. Then it hands over:
this VPS stops its bots and sends their settings, data, Novel's database and the tunnels' credentials straight to the
new VPS, which starts everything, the website and its tunnels included. Bots never run on both at once. If the new
VPS can't finish, **Undo move** on this VPS's website starts the bots here again.
