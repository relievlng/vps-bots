--[[ novel_staff | sv_anticheat.lua

  Reads bans from the anticheats running on this server and reports them to Novel, where they count towards the
  player's trust score in Discord. Nothing extra to set up: it uses novel_guild_id / novel_resource_key like the
  rest of this resource. It never kicks or blocks anyone in FiveM.

  Only players with Discord linked are reported (a trust score is about a Discord account), and IP identifiers are
  never sent.

    Electron AC   looks up a player's bans when they connect (and everyone online when this starts),
                  plus its ban event
    WaveShield    its ban and unban events
    FiveGuard     its ban event
    Reaper AC, or any other anticheat: report the ban yourself from its ban hook, server side:
        exports.novel_staff:reportAnticheatBan('reaper', playerSource, { id = banId, reason = reason })
      or
        TriggerEvent('novel_staff:anticheatBan', 'reaper', playerSource, { id = banId, reason = reason })

  Console: novel_anticheats   shows which anticheats were found.
]]

local SOURCES = { electron = 'Electron AC', waveshield = 'WaveShield', reaper = 'Reaper AC', fiveguard = 'FiveGuard' }
local ELECTRON = 'ElectronAC'     -- Electron's exports are always under this name, whatever its folder is called
local WAVESHIELD = 'WaveShield'
local BATCH = 25                  -- players per report

local function log(msg)
    print(('\27[38;5;99m[Novel]\27[0m %s'):format(msg))
end

-- ─── Where to report ───────────────────────────────────────────────────────

local function target()
    local key = GetConvar('novel_resource_key', '')
    local gid = GetConvar('novel_guild_id', '')
    if key == '' or gid == '' then return nil end
    local ep = GetConvar('novel_endpoint', '')
    local base = ep ~= '' and ep or ('https://staff.logicoce.com/fivem/' .. gid)
    return (base:gsub('/event$', '')) .. '/acbans', key
end

local function send(body, tries)
    local url, key = target()
    if not url then return end
    tries = tries or 1
    PerformHttpRequest(url, function(code)
        code = tonumber(code) or 0
        if (code == 0 or code == 429 or code >= 500) and tries < 3 then
            SetTimeout(30000 * tries, function() send(body, tries + 1) end)
        elseif code == 401 then
            log('Anticheat bans: Novel refused the resource key. Check novel_resource_key in server.cfg.')
        end
    end, 'POST', json.encode(body), {
        ['Authorization'] = 'Bearer ' .. key,
        ['Content-Type'] = 'application/json',
        ['X-Timestamp'] = tostring(os.time()),   -- set per attempt: Novel refuses anything over 30 s old
    })
end

-- ─── Identifiers ───────────────────────────────────────────────────────────

local function clean(list)
    local out = {}
    for _, id in ipairs(list) do
        if type(id) == 'string' and id:find(':', 1, true) and not id:find('^ip:') then out[#out + 1] = id end
    end
    return out
end

local function identifiers(src)
    if not src then return {} end
    return clean(GetPlayerIdentifiers(tostring(src)) or {})
end

-- Anticheats hand identifiers over as a list ('license:...') or a map (license = '...'); make both a list.
local function normalize(ids)
    local out = {}
    if type(ids) ~= 'table' then return out end
    for k, v in pairs(ids) do
        if type(v) == 'string' then
            out[#out + 1] = (type(k) == 'string' and not v:find(':', 1, true)) and (k .. ':' .. v) or v
        elseif type(v) == 'table' then
            for _, x in ipairs(v) do out[#out + 1] = x end
        end
    end
    return clean(out)
end

local function hasDiscord(ids)
    for _, id in ipairs(ids) do
        if id:find('^discord:') then return true end
    end
    return false
end

local function str(v)
    if v == nil then return nil end
    v = tostring(v)
    return v ~= '' and v or nil
end

-- ─── Queue: reports go out every 10 s, up to 25 players at a time ──────────

local pending, unbans = {}, {}

local function queue(player)
    if hasDiscord(player.ids) then pending[#pending + 1] = player end
end

CreateThread(function()
    while true do
        Wait(10000)
        while #pending > 0 or #unbans > 0 do
            local batch = {}
            for i = 1, math.min(BATCH, #pending) do batch[i] = table.remove(pending, 1) end
            local body = { players = batch }
            if #unbans > 0 then body.unbans, unbans = unbans, {} end
            send(body)
        end
    end
end)

-- ─── Electron AC: ban lookup ───────────────────────────────────────────────

local function running(resource)
    return GetResourceState(resource) == 'started'
end

-- Electron's bans for these identifiers, or nil if Electron isn't running or the lookup failed.
local function electronBans(ids)
    if not running(ELECTRON) then return nil end
    local ok, records = pcall(function() return exports[ELECTRON]:getPlayerBans(ids) end)
    if not ok or type(records) ~= 'table' then return nil end
    local bans = {}
    for _, r in ipairs(records) do
        if type(r) == 'table' then
            bans[#bans + 1] = { source = 'electron', id = str(r.banId), reason = str(r.reason) }
        end
    end
    return bans
end

-- Ask Electron about one player. Reported even when clean, so bans Electron has since lifted stop counting.
local function lookup(name, ids)
    if not hasDiscord(ids) then return end
    local bans = electronBans(ids)
    if bans then queue({ name = name, ids = ids, bans = bans, checked = { 'electron' } }) end
end

AddEventHandler('playerConnecting', function(name)
    local ids = identifiers(source)
    CreateThread(function() lookup(name, ids) end)
end)

AddEventHandler('ElectronAC:playerBanned', function(src, reason)
    local ids, name = identifiers(src), GetPlayerName(tostring(src))   -- read now, while they're still connected
    if not hasDiscord(ids) then return end
    SetTimeout(3000, function()
        local bans = electronBans(ids)
        if bans and #bans > 0 then
            queue({ name = name, ids = ids, bans = bans, checked = { 'electron' } })
        else
            queue({ name = name, ids = ids, bans = { { source = 'electron', reason = str(reason) } } })
        end
    end)
end)

-- ─── WaveShield: ban and unban events ──────────────────────────────────────

AddEventHandler('__WaveShield_internal:playerBanned', function(src, data)
    data = type(data) == 'table' and data or {}
    local ids = normalize(data.identifiers)
    if #ids == 0 then ids = identifiers(src) end
    queue({ name = str(data.name) or (src and GetPlayerName(tostring(src))), ids = ids,
            bans = { { source = 'waveshield', id = str(data.id), reason = str(data.reason) } } })
end)

AddEventHandler('__WaveShield_internal:playerUnbanned', function(banId)
    if str(banId) then unbans[#unbans + 1] = { source = 'waveshield', id = str(banId) } end
end)

-- ─── FiveGuard: ban event ──────────────────────────────────────────────────

-- FiveGuard's event only documents the name and reason, so when it doesn't include identifiers, use the player
-- online with exactly that name (if there's only one).
local function byName(name)
    if not name then return nil end
    local found
    for _, p in ipairs(GetPlayers()) do
        if GetPlayerName(p) == name then
            if found then return nil end
            found = p
        end
    end
    return found
end

AddEventHandler('fg:BanHandler', function(banId, data)
    data = type(data) == 'table' and data or {}
    local ids = normalize(data.identifiers or data.ids)
    if #ids == 0 then ids = identifiers(byName(str(data.name))) end
    queue({ name = str(data.name), ids = ids,
            bans = { { source = 'fiveguard', id = str(banId), reason = str(data.reason) } } })
end)

-- ─── Any other anticheat (Reaper AC, ...) ──────────────────────────────────

-- reportAnticheatBan('reaper', playerSource, { id = banId, reason = reason, identifiers = {...}, name = '...' })
local function reportBan(anticheat, src, ban)
    anticheat = tostring(anticheat or ''):lower()
    if not SOURCES[anticheat] then
        log(('reportAnticheatBan: unknown anticheat "%s" (use electron, waveshield, reaper or fiveguard)'):format(anticheat))
        return false
    end
    ban = type(ban) == 'table' and ban or {}
    local ids = normalize(ban.identifiers)
    if #ids == 0 then ids = identifiers(src) end
    if not hasDiscord(ids) then return false end
    queue({ name = str(ban.name) or (src and GetPlayerName(tostring(src))), ids = ids,
            bans = { { source = anticheat, id = str(ban.id), reason = str(ban.reason), global = ban.global == true } } })
    return true
end

-- Server side only (AddEventHandler, not RegisterNetEvent), so players can't fake a ban report.
AddEventHandler('novel_staff:anticheatBan', reportBan)
exports('reportAnticheatBan', reportBan)

-- ─── On start: check everyone already online, and say what was found ───────

local function found()
    local list = {}
    if running(ELECTRON) then list[#list + 1] = 'Electron AC' end
    if running(WAVESHIELD) then list[#list + 1] = 'WaveShield' end
    return list
end

CreateThread(function()
    Wait(15000)
    local list = found()
    if #list > 0 then log('Anticheat bans: reading from ' .. table.concat(list, ', ')) end
    if running(ELECTRON) then
        for _, p in ipairs(GetPlayers()) do lookup(GetPlayerName(p), identifiers(p)) end
    end
end)

RegisterCommand('novel_anticheats', function(src)
    if src ~= 0 then return end
    local url = target()
    log('Reporting anticheat bans to: ' .. (url or 'nowhere yet (set novel_guild_id and novel_resource_key)'))
    log(('Electron AC: %s  |  WaveShield: %s'):format(GetResourceState(ELECTRON), GetResourceState(WAVESHIELD)))
    log('FiveGuard bans arrive through its ban event; Reaper AC and others through reportAnticheatBan.')
end, true)
