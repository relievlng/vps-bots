# novel_staff: FiveM resource

Connects your FiveM server to Novel:

- shows staff each player's in-game details beside their tickets: in-game name, license, Steam, Xbox and Discord
  identifiers, time played, bans and staff actions (matched by the Discord identifier; IPs are never sent)
- records txAdmin bans, kicks, warnings and unbans, so they show in those details too
- passes bans from your anticheat (Electron AC, WaveShield, FiveGuard, Reaper AC) to Novel, where they count
  towards the player's trust score in Discord

It never kicks, bans or holds up anyone joining.

## Install

1. Put the `novel_staff` folder in your server's `resources/` folder.

2. On the website, open your server → **FiveM**, click **Copy**, and paste it into your `server.cfg`. It looks
   like this:

   ```
   ensure novel_staff
   set novel_guild_id     "YOUR_DISCORD_SERVER_ID"
   set novel_resource_key "YOUR_KEY"
   set novel_endpoint     "https://panel.logicoce.com/fivem/YOUR_DISCORD_SERVER_ID/event"
   ```

   The key stays in `server.cfg`; it's never written into the resource files. Keep it private, and use
   **Make a new key** on the website if it ever leaks.

3. Restart the server, or run `refresh` and then `ensure novel_staff` in the console. The FiveM page on the
   website shows it as connected within a minute.

## Check it works

- `novel_test` in the server console sends a test event and prints whether Novel accepted it.
- `novel_anticheats` in the server console shows which anticheats were found.

## Anticheat bans

Nothing to set up. Novel only gets bans for players with Discord linked, never gets their IP, and never kicks or
blocks anyone in FiveM because of them.

| Anticheat | How bans reach Novel |
|---|---|
| Electron AC | its ban lookup when a player connects (and for everyone online when the resource starts), plus its ban event |
| WaveShield | its ban and unban events |
| FiveGuard | its ban event |
| Reaper AC, or any other | one line in its ban hook (below) |

For Reaper AC, or an anticheat of your own, add this server-side where it bans a player:

```lua
exports.novel_staff:reportAnticheatBan('reaper', playerSource, { id = banId, reason = reason })
```
