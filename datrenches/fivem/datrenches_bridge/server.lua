-- datrenches_bridge v3.6.5: sends (almost) everything that happens on your FiveM server to the Discord bots,
-- one log channel per kind of event like JD_logs (joins, leaving, deaths, damage, shooting, explosions,
-- reports, screenshots, screen clips…), checks players for signs of mod menus, and lets the bots run commands
-- (/fivem, /restart). Configure in server.cfg (see README):
--   set datrenches_url "http://127.0.0.1:30125/fivem"
--   set datrenches_secret "same-as-BRIDGE_SECRET-in-the-bot-.env"
-- Every log type can be switched off: set datrenches_log_<type> "false"
-- (chat, commands, deaths, damage, shooting, vehicles, explosions, anticheat, economy, resources, adminmenu, reaper, ip, tokens,
--  weapons = guns players pull out, items = what players get in ox_inventory and how)
-- The bot uses guns, items and money to flag unusual activity (a new player with a gun or a lot of money…).
-- adminmenu = the txAdmin in-game menu (noclip, spectate, teleport, troll…) and Luxu Admin (bans, kicks, jail, reports…)
-- reaper    = Reaper AntiCheat v4: detections (with Reaper's screenshot + screen recording), bans, kicks, console
--   set datrenches_reaper_resource "ReaperV4"   -- Reaper's resource name, if you renamed it
--   set datrenches_reaper_evidence "true"       -- ask Reaper for a screenshot + clip on every detection
-- Optional:
--   set datrenches_report_command "report"          -- in-game /report for players ("" turns it off)
--   set datrenches_screenshots "true"               -- screenshots on anticheat flags + /fivem screenshot (needs screenshot-basic)
--   set datrenches_clips "true"                     -- screen clips: /fivem clip and the Clip button (built in, no other resource)
--   set datrenches_auto_clips "true"                -- also a clip on anticheat flags, cheat checks and Reaper detections
--   set datrenches_cheat_checks "true"              -- check everyone for signs of a mod menu (super jump, damage multipliers,
--                                                      health/armour above the max, resources the server doesn't have,
--                                                      server resources stopped in their game); staff are skipped
--   add_ace identifier.license:xxxx datrenches.exempt allow -- never flag this player in the cheat checks
--   set datrenches_postal_resource "nearest-postal" -- the resource with your postal list (for "Nearest Postal"); found
--                                                      by itself in nearest-postal, a resource with "postal" in its
--                                                      name, or jg-hud (datrenches_postal_file picks the file)
--   set datrenches_poll "auto"                      -- fetch /fivem commands through datrenches_url (auto: if https)
--   set datrenches_follow_relay "true"              -- if the bot's relay address changes, find the new one by itself
--                                                      (the bot posts it in Discord, signed with the secret; see below)

local BOT_URL = GetConvar('datrenches_url', 'http://127.0.0.1:30125/fivem')
local SECRET = GetConvar('datrenches_secret', '')
local ALLOWED_IP = GetConvar('datrenches_allowed_ip', '') -- optional: only accept commands from this IP
local REPORT_COMMAND = GetConvar('datrenches_report_command', 'report')
local SCREENSHOTS = GetConvar('datrenches_screenshots', 'true') == 'true'
local CLIPS = GetConvar('datrenches_clips', 'true') == 'true'
local AUTO_CLIPS = GetConvar('datrenches_auto_clips', 'true') == 'true'
local CHEAT_CHECKS = GetConvar('datrenches_cheat_checks', 'true') == 'true'

local function flag(name, default)
  return GetConvar('datrenches_log_' .. name, default and 'true' or 'false') == 'true'
end
local LOG = {
  chat = flag('chat', true), commands = flag('commands', true), deaths = flag('deaths', true), damage = flag('damage', true),
  shooting = flag('shooting', true), vehicles = flag('vehicles', true), explosions = flag('explosions', true),
  anticheat = flag('anticheat', true), economy = flag('economy', true), resources = flag('resources', true),
  adminmenu = flag('adminmenu', true), reaper = flag('reaper', true), ip = flag('ip', false), tokens = flag('tokens', false),
  weapons = flag('weapons', true), items = flag('items', true),
}
-- anticheat thresholds: how many of each a single player may create within 10 seconds before it's logged
local LIMITS = {
  entities = GetConvarInt('datrenches_limit_entities', 40),
  particles = GetConvarInt('datrenches_limit_particles', 40),
  projectiles = GetConvarInt('datrenches_limit_projectiles', 30),
  fires = GetConvarInt('datrenches_limit_fires', 20),
}

local RESOURCE = GetCurrentResourceName()
-- Same as the version in fxmanifest.lua. The version the bot sees comes from this file, so an old fxmanifest.lua left
-- behind can't hide which server.lua runs. (3.6.1 needs the new fxmanifest.lua too: it loads clip.html and sign.js.)
local VERSION = '3.6.5'
local bootTime = os.time()
local joinTimes = {}

-- /fivem commands from Discord: the bot can send them to /cmd on this server (see the bottom of this file), but some
-- hosts' DDoS protection doesn't let it connect. So the bridge also fetches them from the bot through datrenches_url,
-- the same way the logs go. Only over https or to this machine, so nobody along the way can slip commands in.
--   set datrenches_poll "auto"   -- auto (default), true (also over plain http) or false
local POLL = GetConvar('datrenches_poll', 'auto')
local function pollOn()
  if POLL == 'true' then return true end
  if POLL ~= 'auto' then return false end
  return BOT_URL:find('^https://') ~= nil or BOT_URL:find('^http://127%.0%.0%.1[:/]') ~= nil or BOT_URL:find('^http://localhost[:/]') ~= nil
end

if SECRET == '' then
  print('^1[Da Trenches] datrenches_secret is not set in server.cfg — logs and Discord commands are disabled.^0')
end

-- ── Delivery: queued, batched, retried. Nothing is lost while the bot restarts (up to 500 events). ──
local queue, nextSeq, sending, retryAt, warned = {}, 0, false, 0, false

local function push(eventType, data)
  if SECRET == '' then return end
  if #queue >= 500 then table.remove(queue, 1) end
  nextSeq = nextSeq + 1
  queue[#queue + 1] = { seq = nextSeq, type = eventType, data = data, time = os.time() }
end

-- ── Following the relay (3.6.1) ──
-- A bot behind a relay (a Cloudflare quick tunnel) gets a new address whenever the relay starts again. The bot posts its
-- address in Discord (one message, by a webhook), signed with the secret, and says where that message is in its poll
-- answers. When the bot hasn't answered for 90 seconds, this reads the message (at most once a minute) and switches to
-- the address on it, if it's newer than the one this server has and signed with datrenches_secret (checked by sign.js).
-- The address it found is kept for the next start, until datrenches_url in server.cfg is changed.
--   set datrenches_follow_relay "false"   -- turns it off
local FOLLOW = GetConvar('datrenches_follow_relay', 'true') == 'true'
local CONFIG_URL = BOT_URL -- datrenches_url as server.cfg has it
local relay = {
  board = GetResourceKvpString('relay_board'),
  at = tonumber(GetResourceKvpString('relay_at') or '') or 0,
  key = GetResourceKvpString('relay_key') or '',
}
local failingSince, lastBoardRead = nil, nil

do
  local learned = GetResourceKvpString('relay_url')
  if learned and learned ~= '' then
    if FOLLOW and GetResourceKvpString('relay_cfg') == CONFIG_URL then
      BOT_URL = learned
      print(('^5[Da Trenches] Using the relay address the bot posted in Discord: %s (server.cfg still has %s)^0'):format(BOT_URL, CONFIG_URL))
    else -- datrenches_url in server.cfg changed since: that one wins
      DeleteResourceKvp('relay_url')
      DeleteResourceKvp('relay_cfg')
    end
  end
end

local BOARD_HEADERS = { ['User-Agent'] = ('DiscordBot (datrenches_bridge, %s)'):format(VERSION) }

local function relaySignature(text)
  local ok, sig = pcall(function() return exports[RESOURCE]:relaySignature(text) end)
  return ok and type(sig) == 'string' and sig ~= '' and sig or nil
end

-- The line on the message: the address, its time, and whether it's signed with this server's datrenches_secret
local function boardLine(body)
  if type(body) ~= 'string' then return nil end
  local text = body:gsub('\\/', '/')
  local base, at, sig = text:match('datrenches%-relay|(https://[%w%-%.]+)|(%d+)|(%x+)')
  if not base then return nil end
  return base, at, relaySignature(base .. '|' .. at) == sig:lower()
end

-- A poll answer said where the bot posts its relay address. A new place is read once right away, so a problem
-- (discord.com blocked, sign.js not loaded) shows up in Discord now, not when the relay changes.
local function learnBoard(r)
  if type(r) ~= 'table' then return end
  local board, at, key = r.board, tostring(r.at or ''), tostring(r.key or '')
  if type(board) ~= 'string' or not board:match('^https://[%w%.]*discord[%w]*%.com/api/[%w/]*webhooks/%d+/[%w_%-]+/messages/%d+$') then return end
  if not at:match('^%d+$') then return end
  local isNew = board ~= relay.board
  relay.board, relay.at, relay.key = board, tonumber(at), key
  SetResourceKvp('relay_board', board)
  SetResourceKvp('relay_at', at)
  SetResourceKvp('relay_key', key)
  if isNew and FOLLOW then
    PerformHttpRequest(board, function(status, body)
      local base, _, signed = boardLine(status == 200 and body or nil)
      push('relayBoard', { status = status, found = base ~= nil, signed = signed == true, signer = relaySignature('check') ~= nil })
    end, 'GET', '', BOARD_HEADERS)
  end
end

-- Read the relay address the bot posted, and switch to it if it's newer and signed with this server's secret
local function readBoard()
  lastBoardRead = GetGameTimer()
  PerformHttpRequest(relay.board, function(status, body)
    if status ~= 200 then return end
    local base, at, signed = boardLine(body)
    local atNum = tonumber(at or '')
    -- Older than the address this server already took: ignored (an old signed line posted again). The same one is taken
    -- (3.6.2): after a restart, server.cfg can still have an old address that was only fixed in the console last time,
    -- while this server had already learned the current one from the bot.
    if not base or not atNum or atNum < relay.at then return end
    if not signed then
      print('^1[Da Trenches] The relay address posted in Discord is not signed with this server\'s datrenches_secret (or sign.js is not running), so it was ignored.^0')
      return
    end
    relay.at = atNum
    SetResourceKvp('relay_at', at)
    local url = base .. '/fivem'
    if url == BOT_URL then return end
    local from, after = BOT_URL, failingSince and math.floor((GetGameTimer() - failingSince) / 1000) or nil
    BOT_URL = url
    SetResourceKvp('relay_url', url)
    SetResourceKvp('relay_cfg', CONFIG_URL)
    failingSince, retryAt = nil, 0
    print(('^2[Da Trenches] The bot\'s relay has a new address, found in Discord: sending to %s now.^0'):format(url))
    push('relayFollowed', { from = from, to = url, after = after })
  end, 'GET', '', BOARD_HEADERS)
end

-- Every request to the bot: once it hasn't answered for 90 seconds, look for a new relay address. A dead quick tunnel
-- doesn't resolve (0), Cloudflare's own errors are 5xx; anything else came from the bot.
local function noteBot(status)
  if status ~= 0 and status ~= 404 and status < 500 then
    failingSince = nil
    return
  end
  local now = GetGameTimer()
  failingSince = failingSince or now
  if FOLLOW and SECRET ~= '' and relay.board and now - failingSince >= 90000 and (not lastBoardRead or now - lastBoardRead >= 60000) then
    readBoard()
  end
end

CreateThread(function()
  while true do
    Wait(1000)
    if #queue > 0 and not sending and GetGameTimer() >= retryAt then
      sending = true
      local batch = {}
      for i = 1, math.min(#queue, 50) do batch[i] = queue[i] end
      local lastSeq = batch[#batch].seq
      PerformHttpRequest(BOT_URL, function(status)
        sending = false
        noteBot(tonumber(status) or 0)
        if status == 200 then
          while queue[1] and queue[1].seq <= lastSeq do table.remove(queue, 1) end
          if warned then print('^2[Da Trenches] Connected to the bot again.^0') end
          warned = false
        else
          retryAt = GetGameTimer() + 10000
          if not warned then
            print(('^3[Da Trenches] The bot did not accept logs (HTTP %s). Is it running, and do the secrets match? Retrying every 10s.^0'):format(tostring(status)))
            warned = true
          end
        end
      end, 'POST', json.encode({ secret = SECRET, events = batch }), { ['Content-Type'] = 'application/json' })
    end
  end
end)

-- Send what's queued right now (used just before a restart shuts the server down)
local function flushNow()
  if SECRET == '' or #queue == 0 then return end
  local batch = {}
  for i = 1, math.min(#queue, 50) do batch[i] = queue[i] end
  PerformHttpRequest(BOT_URL, function() end, 'POST', json.encode({ secret = SECRET, events = batch }), { ['Content-Type'] = 'application/json' })
end

-- txAdmin runs its own resource called "monitor"; it starts the server again whenever it shuts down
local function underTxAdmin()
  return GetResourceState('monitor') == 'started'
end

-- ── Helpers ──────────────────────────────────────────────────
local function filterIds(list)
  local out = {}
  for _, id in ipairs(list or {}) do
    if LOG.ip or not tostring(id):find('^ip:') then out[#out + 1] = id end
  end
  return out
end

local function round(n) return math.floor((tonumber(n) or 0) * 10 + 0.5) / 10 end

local function coordsOf(entity)
  if not entity or entity == 0 or not DoesEntityExist(entity) then return nil end
  local c = GetEntityCoords(entity)
  return { x = round(c.x), y = round(c.y), z = round(c.z) }
end

local function distance(a, b)
  if not a or not b then return nil end
  return round(math.sqrt((a.x - b.x) ^ 2 + (a.y - b.y) ^ 2 + (a.z - b.z) ^ 2))
end

-- Weapon hash -> name (so logs say "Combat Pistol" instead of a number)
local WEAPON_NAMES = {}
for _, w in ipairs({
  'WEAPON_UNARMED', 'WEAPON_KNIFE', 'WEAPON_NIGHTSTICK', 'WEAPON_HAMMER', 'WEAPON_BAT', 'WEAPON_GOLFCLUB', 'WEAPON_CROWBAR', 'WEAPON_BOTTLE',
  'WEAPON_DAGGER', 'WEAPON_HATCHET', 'WEAPON_KNUCKLE', 'WEAPON_MACHETE', 'WEAPON_SWITCHBLADE', 'WEAPON_WRENCH', 'WEAPON_BATTLEAXE',
  'WEAPON_POOLCUE', 'WEAPON_STONE_HATCHET', 'WEAPON_FLASHLIGHT', 'WEAPON_PISTOL', 'WEAPON_PISTOL_MK2', 'WEAPON_COMBATPISTOL',
  'WEAPON_APPISTOL', 'WEAPON_STUNGUN', 'WEAPON_PISTOL50', 'WEAPON_SNSPISTOL', 'WEAPON_SNSPISTOL_MK2', 'WEAPON_HEAVYPISTOL',
  'WEAPON_VINTAGEPISTOL', 'WEAPON_FLAREGUN', 'WEAPON_MARKSMANPISTOL', 'WEAPON_REVOLVER', 'WEAPON_REVOLVER_MK2', 'WEAPON_DOUBLEACTION',
  'WEAPON_CERAMICPISTOL', 'WEAPON_NAVYREVOLVER', 'WEAPON_GADGETPISTOL', 'WEAPON_MICROSMG', 'WEAPON_SMG', 'WEAPON_SMG_MK2',
  'WEAPON_ASSAULTSMG', 'WEAPON_COMBATPDW', 'WEAPON_MACHINEPISTOL', 'WEAPON_MINISMG', 'WEAPON_PUMPSHOTGUN', 'WEAPON_PUMPSHOTGUN_MK2',
  'WEAPON_SAWNOFFSHOTGUN', 'WEAPON_ASSAULTSHOTGUN', 'WEAPON_BULLPUPSHOTGUN', 'WEAPON_MUSKET', 'WEAPON_HEAVYSHOTGUN', 'WEAPON_DBSHOTGUN',
  'WEAPON_AUTOSHOTGUN', 'WEAPON_COMBATSHOTGUN', 'WEAPON_ASSAULTRIFLE', 'WEAPON_ASSAULTRIFLE_MK2', 'WEAPON_CARBINERIFLE',
  'WEAPON_CARBINERIFLE_MK2', 'WEAPON_ADVANCEDRIFLE', 'WEAPON_SPECIALCARBINE', 'WEAPON_SPECIALCARBINE_MK2', 'WEAPON_BULLPUPRIFLE',
  'WEAPON_BULLPUPRIFLE_MK2', 'WEAPON_COMPACTRIFLE', 'WEAPON_MILITARYRIFLE', 'WEAPON_HEAVYRIFLE', 'WEAPON_TACTICALRIFLE', 'WEAPON_MG',
  'WEAPON_COMBATMG', 'WEAPON_COMBATMG_MK2', 'WEAPON_GUSENBERG', 'WEAPON_SNIPERRIFLE', 'WEAPON_HEAVYSNIPER', 'WEAPON_HEAVYSNIPER_MK2',
  'WEAPON_MARKSMANRIFLE', 'WEAPON_MARKSMANRIFLE_MK2', 'WEAPON_PRECISIONRIFLE', 'WEAPON_RPG', 'WEAPON_GRENADELAUNCHER',
  'WEAPON_GRENADELAUNCHER_SMOKE', 'WEAPON_MINIGUN', 'WEAPON_FIREWORK', 'WEAPON_RAILGUN', 'WEAPON_HOMINGLAUNCHER', 'WEAPON_COMPACTLAUNCHER',
  'WEAPON_RAYMINIGUN', 'WEAPON_EMPLAUNCHER', 'WEAPON_GRENADE', 'WEAPON_BZGAS', 'WEAPON_MOLOTOV', 'WEAPON_STICKYBOMB', 'WEAPON_PROXMINE',
  'WEAPON_SNOWBALL', 'WEAPON_PIPEBOMB', 'WEAPON_BALL', 'WEAPON_SMOKEGRENADE', 'WEAPON_FLARE', 'WEAPON_PETROLCAN',
  'WEAPON_FIREEXTINGUISHER', 'WEAPON_HAZARDCAN', 'WEAPON_RUN_OVER_BY_CAR', 'WEAPON_RAMMED_BY_CAR', 'WEAPON_FALL', 'WEAPON_DROWNING',
  'WEAPON_DROWNING_IN_VEHICLE', 'WEAPON_EXPLOSION', 'WEAPON_FIRE', 'WEAPON_BLEEDING', 'WEAPON_BARBED_WIRE', 'WEAPON_EXHAUSTION',
  'WEAPON_ELECTRIC_FENCE', 'WEAPON_HIT_BY_WATER_CANNON', 'WEAPON_ANIMAL', 'WEAPON_COUGAR', 'WEAPON_VEHICLE_ROCKET',
  'WEAPON_STUNGUN_MP', 'WEAPON_STUNROD', 'WEAPON_CANDYCANE', 'WEAPON_FERTILIZERCAN', 'WEAPON_DIGISCANNER', 'WEAPON_METALDETECTOR',
  'WEAPON_HACKINGDEVICE', 'GADGET_PARACHUTE', 'WEAPON_RAYPISTOL', 'WEAPON_RAYCARBINE', 'WEAPON_PISTOLXM3', 'WEAPON_TECPISTOL',
  'WEAPON_BATTLERIFLE', 'WEAPON_SNOWLAUNCHER', 'WEAPON_ACIDPACKAGE',
}) do
  WEAPON_NAMES[GetHashKey(w) & 0xFFFFFFFF] = w
end

local function weaponName(hash)
  local n = math.tointeger(tonumber(hash) or 0)
  return n and WEAPON_NAMES[n & 0xFFFFFFFF] or nil
end

-- What your server calls each weapon, add-on guns too ("Glock 17" instead of a number): read from ox_inventory's items,
-- QBCore's shared weapons or ESX's weapon list (whichever is running), again whenever one of them restarts
local WEAPON_LABELS = {}
local function addWeapon(name, label)
  if type(name) ~= 'string' or name == '' then return false end
  local upper = name:upper()
  local hash = GetHashKey(upper) & 0xFFFFFFFF
  WEAPON_NAMES[hash] = WEAPON_NAMES[hash] or upper
  if type(label) == 'string' and label ~= '' then WEAPON_LABELS[hash] = label end
  return true
end

local weaponLabelCount = 0
local function loadWeaponLabels()
  local n = 0
  if GetResourceState('ox_inventory') == 'started' then
    pcall(function()
      for name, item in pairs(exports.ox_inventory:Items() or {}) do
        if (item.weapon or tostring(name):upper():find('^WEAPON_')) and addWeapon(tostring(name), item.label) then n = n + 1 end
      end
    end)
  end
  if GetResourceState('qb-core') == 'started' then
    pcall(function()
      for _, w in pairs(exports['qb-core']:GetCoreObject().Shared.Weapons or {}) do
        if type(w) == 'table' and addWeapon(w.name, w.label) then n = n + 1 end
      end
    end)
  end
  if GetResourceState('es_extended') == 'started' then
    pcall(function()
      local ESX = exports.es_extended:getSharedObject()
      for _, w in pairs(ESX.GetWeaponList and ESX.GetWeaponList() or {}) do
        if type(w) == 'table' and addWeapon(w.name, w.label) then n = n + 1 end
      end
    end)
  end
  weaponLabelCount = n
  return n
end

local function weaponLabel(hash)
  local n = math.tointeger(tonumber(hash) or 0)
  return n and WEAPON_LABELS[n & 0xFFFFFFFF] or nil
end

local UNARMED = GetHashKey('WEAPON_UNARMED') & 0xFFFFFFFF

-- ── Nearest postal: from the postal list (code, x, y) of a postal resource on the server ──
-- Looked for in (3.6.4): datrenches_postal_resource, nearest-postal, any resource with "postal" in its name, and last
-- jg-hud, which comes with nearest-postal's list in data/nearest-postal. The first list found is used.
local postals = {}
local postalFrom = nil
local POSTAL_FILES = { 'new-postals.json', 'postals.json', 'ocrp-postals.json', 'old-postals.json' }
local POSTAL_DIRS = { '', 'data/nearest-postal/', 'data/', 'nearest-postal/', 'data/postals/' }

local function readPostals(res, file)
  local ok, list = pcall(json.decode, LoadResourceFile(res, file) or '')
  if not ok or type(list) ~= 'table' then return nil end
  local loaded = {}
  for _, p in ipairs(list) do
    local x, y = tonumber(type(p) == 'table' and p.x), tonumber(type(p) == 'table' and p.y)
    if x and y and p.code ~= nil then loaded[#loaded + 1] = { code = tostring(p.code), x = x, y = y } end
  end
  return #loaded > 0 and loaded or nil
end

local function postalResources()
  local list, seen = {}, {}
  local function add(res)
    if res and res ~= '' and not seen[res] and GetResourceState(res) ~= 'missing' then
      seen[res] = true
      list[#list + 1] = res
    end
  end
  add(GetConvar('datrenches_postal_resource', ''))
  add('nearest-postal')
  for i = 0, GetNumResources() - 1 do
    local res = GetResourceByFindIndex(i)
    if res and res:lower():find('postal', 1, true) then add(res) end
  end
  add('jg-hud')
  return list
end

local function loadPostals()
  local custom = GetConvar('datrenches_postal_file', '')
  for _, res in ipairs(postalResources()) do
    local files = {}
    if custom ~= '' then files[#files + 1] = custom end
    local meta = GetResourceMetadata(res, 'postal_file', 0)
    if meta and meta ~= '' then files[#files + 1] = meta end
    for _, dir in ipairs(POSTAL_DIRS) do
      for _, f in ipairs(POSTAL_FILES) do files[#files + 1] = dir .. f end
    end
    files[#files + 1] = 'data/nearest-postal.json'
    for _, file in ipairs(files) do
      local loaded = readPostals(res, file)
      if loaded then
        postals, postalFrom = loaded, res .. '/' .. file
        print(('^5[Da Trenches] Loaded %d postals from %s^0'):format(#postals, postalFrom))
        return true
      end
    end
  end
  return false
end
loadPostals()

local function nearestPostal(c)
  if not c or #postals == 0 then return nil end
  local best, bestDist = nil, math.huge
  for i = 1, #postals do
    local p = postals[i]
    local dx, dy = c.x - p.x, c.y - p.y
    local d = dx * dx + dy * dy
    if d < bestDist then best, bestDist = p, d end
  end
  return best and { code = best.code, dist = math.floor(math.sqrt(bestDist) + 0.5) } or nil
end

-- Short info (for busy logs like chat/vehicles): name, server ID, identifiers, nearest postal
local function lightInfo(src)
  src = tonumber(src)
  if not src or src <= 0 or not GetPlayerName(src) then return nil end
  local info = { id = src, name = GetPlayerName(src), identifiers = filterIds(GetPlayerIdentifiers(src)) }
  pcall(function() info.postal = nearestPostal(coordsOf(GetPlayerPed(src))) end)
  return info
end

-- Full info: identifiers, hardware tokens, ping, health, armour, position + postal, weapon, vehicle, routing bucket
local function playerInfo(src)
  local info = lightInfo(src)
  if not info then return nil end
  pcall(function()
    info.ping = GetPlayerPing(info.id)
    info.tokens = GetNumPlayerTokens(info.id)
    info.bucket = GetPlayerRoutingBucket(info.id)
    if joinTimes[info.id] then info.sessionMs = (os.time() - joinTimes[info.id]) * 1000 end
    if LOG.tokens then
      info.tokenList = {}
      for i = 0, math.min(info.tokens - 1, 4) do info.tokenList[#info.tokenList + 1] = GetPlayerToken(info.id, i) end
    end
    if LOG.ip then info.endpoint = GetPlayerEndpoint(info.id) end
    local ped = GetPlayerPed(info.id)
    if ped and ped ~= 0 and DoesEntityExist(ped) then
      info.health = GetEntityHealth(ped)
      info.maxHealth = GetEntityMaxHealth(ped)
      info.armor = GetPedArmour(ped)
      info.coords = coordsOf(ped)
      info.postal = nearestPostal(info.coords)
      local held = GetSelectedPedWeapon(ped)
      info.weapon = weaponName(held)
      info.weaponLabel = weaponLabel(held)
      if not info.weapon and held and (held & 0xFFFFFFFF) ~= UNARMED and held ~= 0 then info.weaponHash = held & 0xFFFFFFFF end
      local veh = GetVehiclePedIsIn(ped, false)
      if veh and veh ~= 0 then
        info.vehicle = { plate = GetVehicleNumberPlateText(veh), model = GetEntityModel(veh), driver = GetPedInVehicleSeat(veh, -1) == ped }
      end
    end
  end)
  return info
end

-- The player who owns a ped, if that ped is a *different* player than `sender`
local function otherPlayer(pedNetId, sender)
  local ent = NetworkGetEntityFromNetworkId(tonumber(pedNetId) or 0)
  if not ent or ent == 0 or not DoesEntityExist(ent) or not IsPedAPlayer(ent) then return nil end
  local owner = NetworkGetEntityOwner(ent)
  if not owner or owner <= 0 or owner == tonumber(sender) then return nil end
  return owner
end

-- ── Cheat signs ──────────────────────────────────────────────
-- What the server itself can see about a player that mod menus change: godmode, super jump, invisible, no collision
-- (noclip), damage multipliers, health or armour above the maximum, and how far their camera is from their character
-- (freecam or spectating). It goes with every screenshot and clip; the strongest ones are also checked for everyone
-- every 15 seconds (see "Cheat checks" below). These come from the server's own copy of the player (OneSync), not from
-- their game, so a menu can't simply hide them.
local FREEMODE = { [GetHashKey('mp_m_freemode_01') & 0xFFFFFFFF] = true, [GetHashKey('mp_f_freemode_01') & 0xFFFFFFFF] = true }

local function call(fn, ...) -- a native that may not exist on an older server build: nil instead of an error
  if type(fn) ~= 'function' then return nil end
  local ok, v = pcall(fn, ...)
  if ok then return v end
  return nil
end
local function round2(n)
  n = tonumber(n)
  return n and math.floor(n * 100 + 0.5) / 100 or nil
end

-- Staff use admin menus that do the same things as mod menus (noclip, godmode, super jump), so the cheat checks skip
-- them: txAdmin admins who used its menu in the last hour, Luxu Admin staff online, and anyone with the `command` or
-- `datrenches.exempt` ACE permission.
local adminMenuAt = {} -- server ID -> when they last used the txAdmin menu (allowed)
local function staffSet()
  local set = {}
  local now = os.time()
  for src, at in pairs(adminMenuAt) do
    if now - at < 3600 then set[src] = 'txAdmin menu' end
  end
  for _, id in ipairs(GetPlayers()) do
    local src = tonumber(id)
    if not set[src] and (IsPlayerAceAllowed(tostring(id), 'command') or IsPlayerAceAllowed(tostring(id), 'datrenches.exempt')) then set[src] = 'admin' end
  end
  if GetResourceState('luxu_admin') == 'started' then
    local ok, list = pcall(function() return exports.luxu_admin:getOnlineStaff() end)
    if ok and type(list) == 'table' then
      for _, s in ipairs(list) do
        local src = tonumber(type(s) == 'table' and s.source or nil)
        if src and not set[src] then set[src] = 'Luxu Admin staff' end
      end
    end
  end
  return set
end

local function signsOf(src, staff)
  src = tonumber(src)
  local s = {}
  if not src or not GetPlayerName(src) then return s end
  local ped = GetPlayerPed(src)
  if not ped or ped == 0 or not DoesEntityExist(ped) then return s end
  s.godmode = call(GetPlayerInvincible, src)
  s.superJump = call(IsPlayerUsingSuperJump, src)
  s.visible = call(IsEntityVisible, ped)
  s.noCollision = call(GetEntityCollisionDisabled, ped)
  s.weaponDamage = round2(call(GetPlayerWeaponDamageModifier, src))
  s.meleeDamage = round2(call(GetPlayerMeleeWeaponDamageModifier, src))
  s.weaponDefense = round2(call(GetPlayerWeaponDefenseModifier, src))
  s.vehicleDamage = round2(call(GetPlayerVehicleDamageModifier, src))
  s.health = call(GetEntityHealth, ped)
  s.maxHealth = call(GetEntityMaxHealth, ped)
  s.armour = call(GetPedArmour, ped)
  s.maxArmour = call(GetPlayerMaxArmour, src)
  local pos = call(GetEntityCoords, ped)
  local focus = call(GetPlayerFocusPos, src)
  if pos and focus then
    local ok, d = pcall(function() return #(focus - pos) end)
    if ok and d then s.cameraDist = math.floor(d + 0.5) end
  end
  local v = call(GetEntityVelocity, ped)
  if v then
    pcall(function()
      s.speed = round(math.sqrt(v.x * v.x + v.y * v.y))
      s.climb = round(v.z)
    end)
  end
  local veh = call(GetVehiclePedIsIn, ped, false)
  s.inVehicle = veh ~= nil and veh ~= 0
  local model = call(GetEntityModel, ped)
  if model then s.freemode = FREEMODE[math.tointeger(model) and (math.tointeger(model) & 0xFFFFFFFF) or -1] == true end
  s.staff = (staff or staffSet())[src]
  return s
end

-- The resources started in their game (client.lua) next to the server's: ones the server doesn't have (what an
-- injected mod menu looks like) and server resources with client scripts that aren't running in their game (what
-- turning off an anticheat looks like). At most 10 names of each.
local function resourceCheck(list)
  local out = { count = 0, notOnServer = {}, stoppedInGame = {} }
  if type(list) ~= 'table' then return out end
  local seen = {}
  for i, name in ipairs(list) do
    if i > 2000 then break end
    name = tostring(name):sub(1, 64)
    seen[name] = true
    out.count = out.count + 1
    if not name:find('^_cfx') and GetResourceState(name) == 'missing' and #out.notOnServer < 10 then
      out.notOnServer[#out.notOnServer + 1] = name
    end
  end
  for i = 0, GetNumResources() - 1 do
    local name = GetResourceByFindIndex(i)
    if name and not seen[name] and GetResourceState(name) == 'started' and #out.stoppedInGame < 10
      and (GetNumResourceMetadata(name, 'client_script') or 0) + (GetNumResourceMetadata(name, 'shared_script') or 0) > 0 then
      out.stoppedInGame[#out.stoppedInGame + 1] = name
    end
  end
  return out
end

-- ── Screenshots (needs the screenshot-basic resource) ────────
-- The server asks the player's game for its screen (client.lua). screenshot-basic takes the picture there and hands it
-- to client.lua, which sends it here over the game connection (a latent event: a bit at a time, in the background).
-- screenshot-basic's own way (requestClientScreenshot) has the game upload the picture to http://<server address>/,
-- which some hosts' DDoS protection blocks, and then no picture ever comes back.
-- When staff asked from Discord, the bot also hears how far it got (stage: their game got the request / took the
-- picture), so a picture that doesn't come says where it got stuck. Failures go to the bot as a code (fail).
local shotsPending, shotSeq = {}, 0 -- token -> { src, requestId, reason, p, at, answered }

local function shotPost(s, fields)
  local body = { secret = SECRET, requestId = s.requestId, reason = s.reason, p = s.p }
  for k, v in pairs(fields) do body[k] = v end
  PerformHttpRequest(BOT_URL .. '/screenshot', function() end, 'POST', json.encode(body), { ['Content-Type'] = 'application/json' })
end

local function screenshot(src, reason, requestId)
  src = tonumber(src)
  if SECRET == '' then return false, 'datrenches_secret is not set' end
  if not src or not GetPlayerName(src) then return false, 'No player with that server ID' end
  if not SCREENSHOTS then return false, 'Screenshots are turned off (datrenches_screenshots)' end
  if GetResourceState('screenshot-basic') ~= 'started' then return false, 'screenshot-basic is not running on the server' end
  local now, busy = os.time(), 0
  for token, s in pairs(shotsPending) do
    if now - s.at > 300 then shotsPending[token] = nil elseif s.src == src then busy = busy + 1 end
  end
  if busy >= 3 then return false, 'Their game is still busy with earlier screenshots. Try again in a minute.' end
  shotSeq = shotSeq + 1
  local token = ('%d.%d.%d'):format(shotSeq, now, math.random(100000, 999999))
  local s = { src = src, requestId = requestId, reason = reason, p = playerInfo(src), signs = signsOf(src), at = now }
  shotsPending[token] = s
  TriggerClientEvent('datrenches_bridge:takeShot', src, token, { encoding = 'jpg', quality = 0.7 })
  SetTimeout(15000, function() -- client.lua answers as soon as the request reaches it
    if shotsPending[token] == s and not s.answered then
      shotsPending[token] = nil
      if requestId then shotPost(s, { fail = 'noAnswer' }) end
    end
  end)
  return true
end

-- From client.lua: 'taking' = the request reached their game, 'sending' = the picture is taken and on its way
-- (info = its size), 'failed' = screenshot-basic couldn't take it (info = why)
RegisterNetEvent('datrenches_bridge:shotStage', function(token, stage, info)
  local src = tonumber(source)
  local s = type(token) == 'string' and shotsPending[token] or nil
  if not s or s.src ~= src then return end -- only from the player who was asked, while the request is open
  if stage == 'failed' then
    shotsPending[token] = nil
    if s.requestId then shotPost(s, { error = tostring(info or '?'):sub(1, 200) }) end
    return
  end
  if stage ~= 'taking' and stage ~= 'sending' then return end
  s.answered = true
  if s.requestId then shotPost(s, { stage = stage, size = math.floor(tonumber(info) or 0) }) end
end)

-- The picture itself (a data URI), from client.lua
RegisterNetEvent('datrenches_bridge:shot', function(token, data)
  local src = tonumber(source)
  local s = type(token) == 'string' and shotsPending[token] or nil
  if not s or s.src ~= src then return end
  shotsPending[token] = nil
  if type(data) ~= 'string' or not data:find('^data:image/') then
    if s.requestId then shotPost(s, { fail = 'notPicture' }) end
  elseif #data > 11500000 then
    if s.requestId then shotPost(s, { fail = 'tooBig' }) end
  else
    shotPost(s, { image = data, signs = s.signs, game = s.game })
  end
end)

AddEventHandler('playerDropped', function()
  local src = tonumber(source)
  for token, s in pairs(shotsPending) do
    if s.src == src then
      shotsPending[token] = nil
      if s.requestId then shotPost(s, { fail = 'left' }) end
    end
  end
end)

-- Anticheat flags take one screenshot of the player's screen (at most one per player per minute)
local lastAutoShot = {}
local function autoScreenshot(src, reason)
  src = tonumber(src)
  if not src then return false end
  local now = os.time()
  if lastAutoShot[src] and now - lastAutoShot[src] < 60 then return false end
  local ok = screenshot(src, reason)
  if ok then lastAutoShot[src] = now end
  return ok == true
end

-- ── Screen clips (built in: clip.html records the game, no other resource needed) ──
-- The server asks the player's game for a clip (client.lua → clip.html, this resource's own invisible page). Their
-- game records it, then sends it here in pieces over the game connection in the background, and it goes to the bot in
-- one go (POST <datrenches_url>/clip, tried up to 3 times). When staff asked from Discord, the bot also hears how far
-- it got (stage: their game got the request / is recording / is sending it), so a clip that doesn't come says where
-- it got stuck. Failures go to the bot as a code (fail) or in words (error).
local MAX_CLIP = 9500000 -- bytes: Discord takes files up to 10 MB
local clipsPending, clipSeq = {}, 0 -- token -> { src, requestId, reason, p, signs, game, at, seconds, parts, got, n, size }

local function clipPost(c, fields, tries)
  local body = { secret = SECRET, requestId = c.requestId, reason = c.reason, p = c.p, seconds = c.seconds }
  for k, v in pairs(fields) do body[k] = v end
  local okEncode, payload = pcall(json.encode, body)
  if not okEncode then return end
  local function send(left)
    PerformHttpRequest(BOT_URL .. '/clip', function(status)
      if status ~= 200 and left > 1 then SetTimeout(5000, function() send(left - 1) end) end
    end, 'POST', payload, { ['Content-Type'] = 'application/json' })
  end
  send(tries or 1)
end

local function clip(src, reason, requestId, seconds)
  src = tonumber(src)
  if SECRET == '' then return false, 'datrenches_secret is not set' end
  if not src or not GetPlayerName(src) then return false, 'No player with that server ID' end
  if not CLIPS then return false, 'Clips are turned off on the server (datrenches_clips)' end
  local now = os.time()
  for token, c in pairs(clipsPending) do
    if now - c.at > 180 then clipsPending[token] = nil
    elseif c.src == src then return false, 'Their game is still recording or sending a clip. Try again in a minute.' end
  end
  seconds = math.max(5, math.min(60, math.floor(tonumber(seconds) or 15))) -- up to a minute since 3.6.5
  clipSeq = clipSeq + 1
  local token = ('c%d.%d.%d'):format(clipSeq, now, math.random(100000, 999999))
  local c = { src = src, requestId = requestId, reason = reason, p = playerInfo(src), signs = signsOf(src), at = now, seconds = seconds, parts = {}, got = 0 }
  clipsPending[token] = c
  TriggerClientEvent('datrenches_bridge:takeClip', src, token, { seconds = seconds })
  SetTimeout(15000, function() -- client.lua answers as soon as the request reaches it
    if clipsPending[token] == c and not c.answered then
      clipsPending[token] = nil
      if requestId then clipPost(c, { fail = 'noAnswer' }) end
    end
  end)
  return true
end

-- From client.lua / clip.html: 'starting' = the request reached their game, 'recording' = recording now (info =
-- seconds), 'sending' = recorded and on its way (info = bytes, more.parts = pieces), 'failed' = it couldn't (info = why)
RegisterNetEvent('datrenches_bridge:clipStage', function(token, stage, info, more)
  local src = tonumber(source)
  local c = type(token) == 'string' and clipsPending[token] or nil
  if not c or c.src ~= src then return end -- only from the player who was asked, while the request is open
  if stage == 'failed' then
    clipsPending[token] = nil
    if c.requestId then clipPost(c, { error = tostring(info or '?'):sub(1, 200) }) end
    return
  end
  if stage ~= 'starting' and stage ~= 'recording' and stage ~= 'sending' then return end
  c.answered = true
  if stage == 'sending' then
    more = type(more) == 'table' and more or {}
    c.size = math.floor(tonumber(info) or 0)
    c.n = math.floor(tonumber(more.parts) or 0)
    c.ms = math.floor(tonumber(more.ms) or 0)
    c.frames = math.floor(tonumber(more.frames) or 0)
    c.codec = type(more.codec) == 'string' and more.codec:sub(1, 40) or nil
    if c.size < 1 or c.size > MAX_CLIP or c.n < 1 or c.n > 80 then
      clipsPending[token] = nil
      if c.requestId then clipPost(c, { fail = 'tooBig' }) end
      return
    end
  end
  if c.requestId then clipPost(c, { stage = stage, size = c.size }) end
end)

-- One piece of the video (base64), from client.lua. Once every piece is in, the whole clip goes to the bot.
RegisterNetEvent('datrenches_bridge:clipChunk', function(token, i, data)
  local src = tonumber(source)
  local c = type(token) == 'string' and clipsPending[token] or nil
  if not c or c.src ~= src or not c.n then return end
  i = math.tointeger(tonumber(i) or 0)
  if not i or i < 1 or i > c.n or c.parts[i] or type(data) ~= 'string' or #data > 600000 or data:find('[^%w%+/=]') then return end
  c.parts[i] = data
  c.got = c.got + 1
  if c.got < c.n then return end
  clipsPending[token] = nil
  clipPost(c, { video = table.concat(c.parts), mime = 'video/webm', ms = c.ms, frames = c.frames, codec = c.codec, signs = c.signs, game = c.game }, 3)
end)

AddEventHandler('playerDropped', function()
  local src = tonumber(source)
  for token, c in pairs(clipsPending) do
    if c.src == src and not c.n then -- one that's already being sent can still arrive
      clipsPending[token] = nil
      if c.requestId then clipPost(c, { fail = 'left' }) end
    end
  end
end)

-- Anticheat flags, cheat checks and Reaper detections record a clip too (at most one per player per 5 minutes)
local lastAutoClip = {}
local function autoClip(src, reason)
  src = tonumber(src)
  if not src or not AUTO_CLIPS then return false end
  local now = os.time()
  if lastAutoClip[src] and now - lastAutoClip[src] < 300 then return false end
  local ok = clip(src, reason, nil, 15)
  if ok then lastAutoClip[src] = now end
  return ok == true
end

-- What their game said about itself when a screenshot or clip was asked for (client.lua: fps, paused, camera,
-- spectating, the resources it runs). The resource list is checked against the server's here; only the odd ones go on.
RegisterNetEvent('datrenches_bridge:gameInfo', function(token, info)
  local src = tonumber(source)
  local pending = type(token) == 'string' and (shotsPending[token] or clipsPending[token]) or nil
  if not pending or pending.src ~= src or pending.game or type(info) ~= 'table' then return end
  local check = resourceCheck(info.resources)
  pending.game = {
    fps = tonumber(info.fps), paused = info.paused == true, nuiFocus = info.nuiFocus == true, spectating = info.spectating == true,
    screen = type(info.screen) == 'string' and info.screen:sub(1, 20) or nil, camDist = tonumber(info.camDist), alpha = tonumber(info.alpha),
    resources = check.count, notOnServer = check.notOnServer, stoppedInGame = check.stoppedInGame,
  }
end)

-- ── Cheat checks (set datrenches_cheat_checks "false" to turn off) ──
-- Every 15 seconds the server looks at everyone for the strongest signs: super jump, a weapon damage multiplier above
-- ×1.5 (melee above ×3), health or armour above the maximum. Every 10 minutes their game also sends the resources it
-- runs (client.lua): one the server doesn't have, or a server resource that isn't running in their game, is checked
-- again 20 seconds later and then reported. Each finding goes to the anticheat log with a screenshot and a clip, at
-- most once per player per kind of sign every 15 minutes. Staff are skipped (see staffSet), except for the resources:
-- their game runs the same ones as everyone's. Only the datrenches.exempt ACE skips that check too.
local signReported = {} -- server ID -> { sign = when it was last reported }
local function raiseSigns(src, found, s, check)
  local now = os.time()
  local mine = signReported[src] or {}
  signReported[src] = mine
  local new, level = {}, 'medium'
  for _, f in ipairs(found) do
    if not mine[f.key] or now - mine[f.key] >= 900 then
      mine[f.key] = now
      new[#new + 1] = f.key
      if f.level == 'high' then level = 'high' end
    end
  end
  if #new == 0 then return end
  local reason = ('Cheat check: %s'):format(table.concat(new, ', '))
  push('cheatSign', {
    p = playerInfo(src), found = new, level = level, signs = s,
    notOnServer = check and check.notOnServer or nil, stoppedInGame = check and check.stoppedInGame or nil, resources = check and check.count or nil,
    screenshot = autoScreenshot(src, reason), clip = autoClip(src, reason),
  })
end

local function strongSigns(s)
  local found = {}
  if s.superJump then found[#found + 1] = { key = 'superJump', level = 'high' } end
  if s.weaponDamage and s.weaponDamage > 1.5 then found[#found + 1] = { key = 'weaponDamage', level = 'high' } end
  if s.meleeDamage and s.meleeDamage > 3 then found[#found + 1] = { key = 'meleeDamage', level = 'medium' } end
  -- above the maximum by more than a heal script puts it (some set 200 when a character's maximum is 175)
  if s.health and s.maxHealth and s.maxHealth > 0 and s.health > s.maxHealth + 25 and s.health > 200 then found[#found + 1] = { key = 'health', level = 'high' } end
  if s.armour and s.maxArmour and s.maxArmour > 0 and s.armour > s.maxArmour then found[#found + 1] = { key = 'armour', level = 'high' } end
  return found
end

if CHEAT_CHECKS then
  CreateThread(function()
    Wait(30000)
    while true do
      Wait(15000)
      if SECRET ~= '' and LOG.anticheat then
        local hits, count, players = {}, {}, 0
        for _, id in ipairs(GetPlayers()) do
          local src = tonumber(id)
          players = players + 1
          local ok, s = pcall(signsOf, src, {})
          if ok and s then
            local found = strongSigns(s)
            if #found > 0 then
              hits[#hits + 1] = { src = src, s = s, found = found }
              for _, f in ipairs(found) do count[f.key] = (count[f.key] or 0) + 1 end
            end
          end
        end
        local staff = nil
        for _, h in ipairs(hits) do
          -- the same sign on most of the server at once is a server setting (a damage or health script), not a cheat
          local kept = {}
          for _, f in ipairs(h.found) do
            if not (count[f.key] >= 4 and count[f.key] * 2 >= players) then kept[#kept + 1] = f end
          end
          if #kept > 0 then
            staff = staff or staffSet()
            if not staff[h.src] then
              h.s.staff = nil
              raiseSigns(h.src, kept, h.s)
            end
          end
        end
      end
    end
  end)
end

local lastResourceReport, recheckAt = {}, {}
RegisterNetEvent('datrenches_bridge:resources', function(list, again)
  local src = tonumber(source)
  if not src or not CHEAT_CHECKS or SECRET == '' or not LOG.anticheat or type(list) ~= 'table' or #list > 2000 then return end
  if IsPlayerAceAllowed(tostring(src), 'datrenches.exempt') then return end -- staff otherwise run the same resources as everyone
  local now = os.time()
  if lastResourceReport[src] and now - lastResourceReport[src] < 10 then return end -- a game spamming this is ignored
  lastResourceReport[src] = now
  local check = resourceCheck(list)
  if #check.notOnServer == 0 and #check.stoppedInGame == 0 then return end
  if not again then -- a resource may be starting or stopping right now: their game is asked again in 20 seconds
    if recheckAt[src] and now - recheckAt[src] < 120 then return end
    recheckAt[src] = now
    SetTimeout(20000, function()
      if GetPlayerName(src) then TriggerClientEvent('datrenches_bridge:recheck', src) end
    end)
    return
  end
  local found = {}
  if #check.notOnServer > 0 then found[#found + 1] = { key = 'notOnServer', level = 'high' } end
  if #check.stoppedInGame > 0 then found[#found + 1] = { key = 'stoppedInGame', level = 'high' } end
  raiseSigns(src, found, signsOf(src), check)
end)

AddEventHandler('playerDropped', function()
  local src = tonumber(source)
  signReported[src], lastResourceReport[src], recheckAt[src], adminMenuAt[src], lastAutoClip[src] = nil, nil, nil, nil, nil
end)

-- ── Reaper AntiCheat v4 (ReaperV4) ───────────────────────────
-- Reaper publishes no events, but it prints every detection in the server console ("<name> has been detected for
-- <reason>"). The bridge listens to the console, finds the player, asks Reaper for its own screenshot and screen
-- recording of them (exports.ReaperV4:InvokeSPlayer(src, 'getScreenshot' / 'getScreenRecording')) and sends it all.
-- Players Reaper removes are recognised by their drop message ("You have been banned for possibly cheating.").
local REAPER = GetConvar('datrenches_reaper_resource', 'ReaperV4')
local REAPER_EVIDENCE = GetConvar('datrenches_reaper_evidence', 'true') == 'true'
local reaperRecent = {} -- server ID -> { reason, at, screenshot, clip }: the last Reaper detection of each player
local recentDrops = {} -- lowercase name -> { p, at }: Reaper sometimes prints after the player is already gone
local reaperFlood = { window = 0, count = 0 } -- other console lines from Reaper, per 10 seconds

local function reaperRunning() return GetResourceState(REAPER) == 'started' end
local function plainText(s) return (tostring(s or ''):gsub('\27%[[%d;]*m', ''):gsub('%^%d', '')) end

-- the first link among whatever an export returned (a string, err + string, or a table with a url)
local function asUrl(...)
  for i = 1, select('#', ...) do
    local v = select(i, ...)
    if type(v) == 'table' then v = v.url or v.link or v.clip or v.screenshot end
    if type(v) == 'string' and v:match('^https?://') then return v end
  end
  return nil
end

-- Reaper's own evidence of a player's screen (links). Taking it can take a few seconds, so call it from a thread.
local function reaperEvidence(src)
  if not reaperRunning() or not src or not GetPlayerName(src) then return nil, nil end
  local shot, clip
  pcall(function() shot = asUrl(exports[REAPER]:InvokeSPlayer(src, 'getScreenshot')) end)
  pcall(function() clip = asUrl(exports[REAPER]:InvokeSPlayer(src, 'getScreenRecording')) end)
  return shot, clip
end

-- The player Reaper printed: by name, or by a server ID next to it ("Name (12)", "[12] Name", "Name #12")
local function playerByName(printed)
  local name = tostring(printed or ''):lower()
  if name == '' then return nil, name end
  for _, s in ipairs(GetPlayers()) do
    if (GetPlayerName(s) or ''):lower() == name then return tonumber(s), name end
  end
  local id, rest = name:match('^[%(%[#](%d+)[%)%]]?%s*(.+)$')
  if not id then rest, id = name:match('^(.-)%s*[%(%[#]+(%d+)[%)%]]?$') end
  id = tonumber(id)
  local found = id and (GetPlayerName(id) or ''):lower()
  if found and found ~= '' and rest and rest ~= '' and (found == rest or found:find(rest, 1, true) or rest:find(found, 1, true)) then
    return id, rest
  end
  return nil, (rest and rest ~= '') and rest or name
end

local function onReaperDetection(name, reason)
  local src, plain = playerByName(name)
  local gone = (not src) and (recentDrops[tostring(name):lower()] or recentDrops[plain]) or nil
  local p = (src and playerInfo(src)) or (gone and gone.p) or { name = name }
  CreateThread(function()
    local shot, clip
    if REAPER_EVIDENCE then shot, clip = reaperEvidence(src) end
    -- no picture from Reaper: take one with screenshot-basic (it goes to the screenshots log)
    if not shot and src and GetPlayerName(src) then autoScreenshot(src, ('Reaper detection: %s'):format(reason)) end
    -- and a clip of our own (a video in the screenshots log), if they're still on
    local ownClip = (src and GetPlayerName(src) and autoClip(src, ('Reaper detection: %s'):format(reason))) or false
    if src then reaperRecent[src] = { reason = reason, at = os.time(), screenshot = shot, clip = clip } end
    push('reaper', { kind = 'detection', name = name, reason = reason, p = p, online = src ~= nil, left = gone ~= nil, screenshot = shot, clip = clip, ownClip = ownClip })
  end)
end

if LOG.reaper and RegisterConsoleListener then
  RegisterConsoleListener(function(channel, message)
    local fromReaper = tostring(channel or ''):lower():find('reaper', 1, true) ~= nil
    if not fromReaper and not tostring(message or ''):find('has been detected for', 1, true) then return end
    local text = plainText(message):gsub('^%s+', ''):gsub('%s+$', '')
    if text == '' then return end
    local body = text:gsub('^%[[^%]]*%]%s*', '') -- drop a leading [ReaperV4] tag
    local name, reason = body:match('^(.-) has been detected for (.+)$')
    if name and reason then return onReaperDetection(name, (reason:gsub('%.$', ''))) end
    -- anything else Reaper prints (warnings, uncommon events…), at most 20 lines per 10 seconds
    local now = GetGameTimer()
    if now - reaperFlood.window > 10000 then reaperFlood.window, reaperFlood.count = now, 0 end
    reaperFlood.count = reaperFlood.count + 1
    if reaperFlood.count <= 20 then push('reaper', { kind = 'console', text = text:sub(1, 400), channel = tostring(channel) }) end
  end)
end

-- When a player leaves: did Reaper remove them? Newer servers say which resource dropped the player; otherwise it's
-- Reaper's ban message, or a Reaper detection just before they left (and not a normal quit, crash or timeout).
local function reaperOnDrop(src, p, reason, sessionMs, dropper)
  if not LOG.reaper then return end
  local recent = reaperRecent[src]
  reaperRecent[src] = nil
  local now = os.time()
  for name, d in pairs(recentDrops) do
    if now - d.at > 120 then recentDrops[name] = nil end
  end
  if p and p.name then recentDrops[tostring(p.name):lower()] = { p = p, at = now } end
  local why = tostring(reason or '')
  local lower = why:lower()
  dropper = tostring(dropper or '')
  local normalLeave = lower:find('exiting', 1, true) or lower:find('disconnected', 1, true) or lower:find('timed out', 1, true)
    or lower:find('crash', 1, true) or lower:find('quit', 1, true)
  local byReaper = dropper == REAPER or lower:find('possibly cheating', 1, true) or lower:find('reaper', 1, true)
    or (recent and now - recent.at <= 30 and not normalLeave and dropper == '')
  if byReaper and p then
    push('reaper', { kind = 'removed', banned = lower:find('ban', 1, true) ~= nil, reason = why, p = p, last = recent, sessionMs = sessionMs })
  end
end

-- ── Joins & leaving ──────────────────────────────────────────
AddEventHandler('playerConnecting', function(name)
  local src = source
  local data = { name = name, identifiers = filterIds(GetPlayerIdentifiers(src)) }
  pcall(function()
    data.tokens = GetNumPlayerTokens(src)
    if LOG.tokens then
      data.tokenList = {}
      for i = 0, math.min(data.tokens - 1, 4) do data.tokenList[#data.tokenList + 1] = GetPlayerToken(src, i) end
    end
    if LOG.ip then data.endpoint = GetPlayerEndpoint(src) end
  end)
  push('playerConnecting', data)
end)

AddEventHandler('playerJoining', function()
  local src = source
  joinTimes[src] = os.time()
  SetTimeout(5000, function() -- give the ped a moment to spawn so position/health are real
    local p = playerInfo(src)
    if p then push('playerJoined', { p = p, playerCount = #GetPlayers() }) end
  end)
end)

local lastReport, lastShots, lastExplosion, suppressed, counters = {}, {}, {}, {}, {}
local lastHeld, weaponSeen = {}, {} -- the weapon watcher (below): what each player had out last, and when each gun was last logged

AddEventHandler('playerDropped', function(reason, resourceName) -- resourceName: who dropped them (newer servers)
  local src = source
  local p = playerInfo(src)
  local session = joinTimes[src] and (os.time() - joinTimes[src]) * 1000 or nil
  joinTimes[src], lastReport[src], lastShots[src], lastExplosion[src], suppressed[src], lastAutoShot[src] = nil, nil, nil, nil, nil, nil
  lastHeld[tonumber(src)], weaponSeen[tonumber(src)] = nil, nil
  for _, perPlayer in pairs(counters) do perPlayer[tonumber(src)] = nil end
  if p then push('playerDropped', { p = p, reason = reason, sessionMs = session, playerCount = math.max(#GetPlayers() - 1, 0) }) end
  reaperOnDrop(tonumber(src), p, reason, session, resourceName)
end)

-- ── In-game reports: /report <what happened> ─────────────────
local function chatTo(src, text)
  TriggerClientEvent('chat:addMessage', src, { color = { 168, 85, 247 }, multiline = true, args = { 'Report', text } })
end

local function nearbyPlayers(src, radius)
  local list = {}
  local me = coordsOf(GetPlayerPed(src))
  if not me then return list end
  for _, id in ipairs(GetPlayers()) do
    id = tonumber(id)
    if id and id ~= src then
      local dist = distance(me, coordsOf(GetPlayerPed(id)))
      if dist and dist <= radius then list[#list + 1] = { id = id, name = GetPlayerName(id), dist = dist } end
    end
  end
  table.sort(list, function(a, b) return a.dist < b.dist end)
  while #list > 10 do table.remove(list) end
  return list
end

if REPORT_COMMAND ~= '' then
  CreateThread(function()
    Wait(3000) -- let other resources register their commands first, so we never take over theirs
    local okList, registered = pcall(GetRegisteredCommands)
    for _, c in ipairs(okList and registered or {}) do
      if c.name == REPORT_COMMAND and c.resource ~= RESOURCE then
        print(('^3[Da Trenches] /%s already belongs to %s, so the in-game report command is off. Pick another name with datrenches_report_command.^0'):format(REPORT_COMMAND, tostring(c.resource)))
        return
      end
    end
    RegisterCommand(REPORT_COMMAND, function(src, args)
      src = tonumber(src)
      if not src or src <= 0 then return end
      local message = table.concat(args, ' '):sub(1, 1000)
      if message:gsub('%s', '') == '' then return chatTo(src, ('Usage: /%s what happened'):format(REPORT_COMMAND)) end
      if lastReport[src] and os.time() - lastReport[src] < 60 then return chatTo(src, 'Please wait a minute before sending another report.') end
      lastReport[src] = os.time()
      push('report', { p = playerInfo(src), message = message, nearby = nearbyPlayers(src, 50) })
      chatTo(src, 'Thanks! Your report was sent to the staff team.')
    end, false)
  end)
end

-- ── Chat & commands ──────────────────────────────────────────
AddEventHandler('chatMessage', function(src, _, message)
  if LOG.chat then push('chat', { p = lightInfo(src), message = message }) end
end)

-- Commands players run that are handled on the server side (e.g. /car, /tp, /revive from admin scripts)
RegisterNetEvent('__cfx_internal:commandFallback')
AddEventHandler('__cfx_internal:commandFallback', function(command)
  local src = tonumber(source)
  if LOG.commands and src and src > 0 then push('command', { p = lightInfo(src), command = tostring(command):sub(1, 200) }) end
end)

-- ── Kills & deaths (need the default "baseevents" resource: ensure baseevents) ──
RegisterNetEvent('baseevents:onPlayerKilled')
RegisterNetEvent('baseevents:onPlayerDied')

AddEventHandler('baseevents:onPlayerKilled', function(killerId, data)
  if not LOG.deaths then return end
  data = type(data) == 'table' and data or {}
  local victim, killer = playerInfo(source), playerInfo(killerId)
  push('kill', {
    victim = victim, killer = killer, weapon = data.weaponhash, weaponName = weaponName(data.weaponhash), weaponLabel = weaponLabel(data.weaponhash),
    distance = victim and killer and distance(victim.coords, killer.coords) or nil,
    killerInVehicle = data.killerinveh, killerVehicle = data.killervehname, killerSeat = data.killervehseat,
  })
end)

AddEventHandler('baseevents:onPlayerDied', function()
  if not LOG.deaths then return end
  local src = source
  local cause
  pcall(function() cause = GetPedCauseOfDeath(GetPlayerPed(src)) end)
  push('death', { victim = playerInfo(src), cause = weaponName(cause), causeHash = cause, causeLabel = weaponLabel(cause) })
end)

-- ── Damage: the hits one player lands on another within a few seconds become one log ──
-- (health and armour before the first hit vs. after the last one, weapons, distance)
local damage = {}
AddEventHandler('weaponDamageEvent', function(sender, data)
  if not LOG.damage or type(data) ~= 'table' then return end
  local attacker = tonumber(sender)
  for _, netId in ipairs(data.hitGlobalIds or { data.hitGlobalId }) do
    local ent = NetworkGetEntityFromNetworkId(tonumber(netId) or 0)
    if ent and ent ~= 0 and DoesEntityExist(ent) and IsPedAPlayer(ent) then
      local victim = NetworkGetEntityOwner(ent)
      if victim and victim > 0 and victim ~= attacker then
        local key = attacker .. ':' .. victim
        local d = damage[key]
        if not d then
          d = {
            attacker = attacker, victim = victim, hits = 0, dmg = 0, weapons = {}, first = GetGameTimer(),
            healthBefore = GetEntityHealth(ent), armorBefore = GetPedArmour(ent),
            distance = distance(coordsOf(GetPlayerPed(attacker)), coordsOf(ent)),
          }
          damage[key] = d
        end
        d.hits = d.hits + 1
        d.dmg = d.dmg + (tonumber(data.weaponDamage) or 0)
        d.last = GetGameTimer()
        d.weapons[weaponName(data.weaponType) or tostring(data.weaponType)] = weaponLabel(data.weaponType) or false
        d.killed = d.killed or data.willKill == true
      end
    end
  end
end)

CreateThread(function()
  while true do
    Wait(1000)
    local now = GetGameTimer()
    for key, d in pairs(damage) do
      if now - d.last >= 3000 or now - d.first >= 15000 then
        damage[key] = nil
        local weapons, labels = {}, {}
        for w, label in pairs(d.weapons) do
          weapons[#weapons + 1] = w
          labels[#labels + 1] = label or '' -- '' instead of nil, so the list has no holes
        end
        push('damage', {
          attacker = playerInfo(d.attacker) or { id = d.attacker }, victim = playerInfo(d.victim) or { id = d.victim },
          hits = d.hits, damage = d.dmg, weapons = weapons, weaponLabels = labels, killed = d.killed,
          seconds = math.max(1, math.floor((d.last - d.first) / 1000 + 0.5)),
          healthBefore = d.healthBefore, armorBefore = d.armorBefore, distance = d.distance,
        })
      end
    end
  end
end)

-- ── Shooting: the client counts shots fired and reports them every few seconds (client.lua) ──
RegisterNetEvent('datrenches_bridge:shots', function(weaponHash, count, ms, silenced, driveBy)
  local src = tonumber(source)
  if not LOG.shooting or not src or src <= 0 then return end
  local now = GetGameTimer()
  if lastShots[src] and now - lastShots[src] < 1000 then return end -- a client can't flood the logs
  lastShots[src] = now
  count = math.floor(tonumber(count) or 0)
  if count <= 0 then return end
  push('shooting', {
    p = lightInfo(src), weapon = weaponName(weaponHash), weaponHash = math.tointeger(tonumber(weaponHash) or 0), weaponLabel = weaponLabel(weaponHash),
    shots = math.min(count, 1000), seconds = math.max(1, math.floor((tonumber(ms) or 0) / 1000 + 0.5)),
    silenced = silenced == true, driveBy = driveBy == true,
  })
end)

-- ── Guns players pull out: checked every 3 seconds, each gun logged once per player per 10 minutes ──
-- (the bot flags a new player who has a gun; knives, bats and other melee are left out by the bot)
CreateThread(function()
  while true do
    Wait(3000)
    if LOG.weapons and SECRET ~= '' then
      local now = os.time()
      for _, id in ipairs(GetPlayers()) do
        local src = tonumber(id)
        local ped = src and GetPlayerPed(src)
        if ped and ped ~= 0 then
          local held = math.tointeger(GetSelectedPedWeapon(ped) or 0) or 0
          held = held & 0xFFFFFFFF
          if held ~= lastHeld[src] then
            lastHeld[src] = held
            if held ~= 0 and held ~= UNARMED then
              local seen = weaponSeen[src] or {}
              weaponSeen[src] = seen
              local p = (not seen[held] or now - seen[held] >= 600) and lightInfo(src)
              if p then
                seen[held] = now
                push('weaponOut', { p = p, weapon = weaponName(held), weaponLabel = weaponLabel(held), hash = held })
              end
            end
          end
        end
      end
    end
  end
end)

-- ── Explosions & anticheat signals ───────────────────────────
AddEventHandler('explosionEvent', function(sender, ev)
  if not LOG.explosions then return end
  local src = tonumber(sender)
  local now = GetGameTimer()
  if lastExplosion[src] and now - lastExplosion[src] < 3000 then
    suppressed[src] = (suppressed[src] or 0) + 1
    return
  end
  lastExplosion[src] = now
  local suspicious = ev.isInvisible or (tonumber(ev.damageScale) or 1) > 1
  push('explosion', {
    p = playerInfo(src), type = ev.explosionType, x = round(ev.posX), y = round(ev.posY), z = round(ev.posZ),
    postal = nearestPostal({ x = tonumber(ev.posX) or 0, y = tonumber(ev.posY) or 0 }),
    invisible = ev.isInvisible, audible = ev.isAudible, damageScale = ev.damageScale, cameraShake = ev.cameraShake, suppressed = suppressed[src],
    screenshot = suspicious and autoScreenshot(src, 'Anticheat: suspicious explosion') or false,
    clip = suspicious and autoClip(src, 'Anticheat: suspicious explosion') or false,
  })
  suppressed[src] = nil
end)

AddEventHandler('giveWeaponEvent', function(sender, data)
  if not LOG.anticheat then return end
  local target = otherPlayer(data.pedId, sender)
  if target then
    push('giveWeapon', {
      p = playerInfo(sender), target = lightInfo(target), weapon = data.weaponType, weaponName = weaponName(data.weaponType),
      weaponLabel = weaponLabel(data.weaponType), ammo = data.ammo,
      pickup = data.givenAsPickup, screenshot = autoScreenshot(sender, 'Anticheat: gave a weapon to another player'),
      clip = autoClip(sender, 'Anticheat: gave a weapon to another player'),
    })
  end
end)

AddEventHandler('removeWeaponEvent', function(sender, data)
  if not LOG.anticheat then return end
  local target = otherPlayer(data.pedId, sender)
  if target then
    push('removeWeapon', {
      p = playerInfo(sender), target = lightInfo(target), weapon = data.weaponType, weaponName = weaponName(data.weaponType), weaponLabel = weaponLabel(data.weaponType),
    })
  end
end)

AddEventHandler('removeAllWeaponsEvent', function(sender, data)
  if not LOG.anticheat then return end
  local target = otherPlayer(data.pedId, sender)
  if target then
    push('removeAllWeapons', {
      p = playerInfo(sender), target = lightInfo(target), screenshot = autoScreenshot(sender, 'Anticheat: removed all weapons from another player'),
      clip = autoClip(sender, 'Anticheat: removed all weapons from another player'),
    })
  end
end)

AddEventHandler('clearPedTasksEvent', function(sender, data)
  if not LOG.anticheat then return end
  local target = otherPlayer(data.pedId, sender)
  if target then push('clearTasks', { p = playerInfo(sender), target = lightInfo(target), immediately = data.immediately }) end
end)

-- Rate counters: one log per player per 10s window once they pass the limit
local function count(kind, src, detail)
  src = tonumber(src)
  if not src or src <= 0 or not LOG.anticheat then return end
  local now = os.time()
  counters[kind] = counters[kind] or {}
  local c = counters[kind][src]
  if not c or now - c.since >= 10 then
    c = { n = 0, since = now, reported = false }
    counters[kind][src] = c
  end
  c.n = c.n + 1
  if c.n >= LIMITS[kind] and not c.reported then
    c.reported = true
    local serious = kind == 'projectiles' or kind == 'fires'
    push('spam', {
      kind = kind, p = playerInfo(src), count = c.n, seconds = math.max(now - c.since, 1), detail = detail,
      screenshot = serious and autoScreenshot(src, ('Anticheat: %s spam'):format(kind)) or false,
      clip = serious and autoClip(src, ('Anticheat: %s spam'):format(kind)) or false,
    })
  end
end

AddEventHandler('ptFxEvent', function(sender, data) count('particles', sender, data and data.effectHash) end)
AddEventHandler('startProjectileEvent', function(sender, data) count('projectiles', sender, data and weaponName(data.weaponHash)) end)
AddEventHandler('fireEvent', function(sender) count('fires', sender) end)
AddEventHandler('entityCreated', function(entity)
  if not LOG.anticheat or not DoesEntityExist(entity) then return end
  if GetEntityPopulationType(entity) ~= 7 then return end -- only script-spawned entities, not normal traffic
  local owner = NetworkGetEntityOwner(entity)
  if owner and owner > 0 then count('entities', owner, ({ 'ped', 'vehicle', 'object' })[GetEntityType(entity)]) end
end)

-- ── Vehicles (needs baseevents) ──────────────────────────────
RegisterNetEvent('baseevents:enteredVehicle')
RegisterNetEvent('baseevents:leftVehicle')
local function vehicleEvent(kind, src, seat, displayName, netId)
  if not LOG.vehicles then return end
  local plate
  pcall(function()
    local ent = NetworkGetEntityFromNetworkId(tonumber(netId) or 0)
    if ent and ent ~= 0 and DoesEntityExist(ent) then plate = GetVehicleNumberPlateText(ent) end
  end)
  push(kind, { p = lightInfo(src), vehicle = displayName, plate = plate, seat = seat })
end
AddEventHandler('baseevents:enteredVehicle', function(_, seat, displayName, netId) vehicleEvent('vehicleEnter', source, seat, displayName, netId) end)
AddEventHandler('baseevents:leftVehicle', function(_, seat, displayName, netId) vehicleEvent('vehicleExit', source, seat, displayName, netId) end)

-- ── Items (ox_inventory): what enters a player's inventory, and how ──
-- Spawned in by a script or an admin, bought, crafted, given by another player, taken from someone (searching or robbing
-- them), picked up, or taken out of a stash / trunk / glovebox. Each one is checked a second later (did it really
-- arrive? a purchase can still fail) and then logged once. The bot flags guns and big money on new players.
local itemLabels, itemHooks, pendingItems, crafting = {}, false, {}, {}
local oxRun, hooksRun = 0, -1 -- oxRun goes up each time ox_inventory starts (a restart forgets every hook)

local function countOf(src, name)
  local ok, n = pcall(function() return exports.ox_inventory:GetItemCount(src, name) end)
  return ok and tonumber(n) or nil
end

local function itemArriving(src, name, label, count, how, extra)
  src = tonumber(src)
  if not src or src <= 0 or type(name) ~= 'string' or not GetPlayerName(src) then return end
  local key = src .. ':' .. name:lower()
  local pending = pendingItems[key]
  if pending then
    if how == 'created' and pending.created then
      pending.data.count = pending.data.count + (tonumber(count) or 1) -- another one made within the same second
    elseif how ~= 'created' then -- the same item seen by two hooks (created + bought): keep the one that says how
      pending.data.how = how
      for k, v in pairs(extra or {}) do pending.data[k] = v end
    end
    pending.created = pending.created or how == 'created'
    return
  end
  if how == 'created' and crafting[key] and crafting[key] >= GetGameTimer() then
    crafting[key], how = nil, 'crafted'
  end
  pending = { before = countOf(src, name) or 0, created = how == 'created', data = { item = name, label = label or itemLabels[name], count = tonumber(count) or 1, how = how } }
  for k, v in pairs(extra or {}) do pending.data[k] = v end
  pendingItems[key] = pending
  SetTimeout(1000, function()
    pendingItems[key] = nil
    local after = countOf(src, name)
    if after and after <= pending.before then return end -- never arrived (couldn't pay, no room, cancelled…)
    local p = lightInfo(src)
    if not p then return end
    pending.data.p = p
    push('itemGot', pending.data)
  end)
end

local function registerItemHooks()
  if itemHooks and hooksRun == oxRun then return true end -- already in place for this run of ox_inventory
  itemHooks = false
  if not LOG.items or SECRET == '' or GetResourceState('ox_inventory') ~= 'started' then return false end
  local ox = exports.ox_inventory
  pcall(function() ox:removeHooks() end) -- ours from before, if the bridge registered them already
  pcall(function()
    for name, item in pairs(ox:Items() or {}) do
      if type(item) == 'table' and type(item.label) == 'string' then itemLabels[tostring(name)] = item.label end
    end
  end)
  local ok, err = pcall(function()
    local quiet = { print = false }
    -- Every new item (AddItem from any script or admin menu, shops and crafting too: those get their own "how" below)
    ox:registerHook('createItem', function(payload)
      pcall(function()
        local item = payload.item
        if type(payload.inventoryId) == 'number' and type(item) == 'table' then
          itemArriving(payload.inventoryId, item.name, item.label, payload.count, 'created')
        end
      end)
    end, quiet)
    ox:registerHook('buyItem', function(payload)
      pcall(function()
        itemArriving(payload.source, payload.itemName, nil, payload.count, 'bought', {
          shop = payload.shopType and tostring(payload.shopType) or nil, price = tonumber(payload.totalPrice), currency = payload.currency,
        })
      end)
    end, quiet)
    -- Crafting takes a few seconds: the item it makes is "crafted", not "created"
    ox:registerHook('craftItem', function(payload)
      pcall(function()
        local src, recipe = tonumber(payload.source), payload.recipe
        if src and type(recipe) == 'table' and recipe.name then
          crafting[src .. ':' .. tostring(recipe.name):lower()] = GetGameTimer() + (tonumber(recipe.duration) or 3000) + 10000
        end
      end)
    end, quiet)
    -- Items moved into a player's inventory from somewhere else
    ox:registerHook('swapItems', function(payload)
      pcall(function()
        local slot = payload.fromSlot
        if payload.toType ~= 'player' or payload.fromInventory == payload.toInventory or type(slot) ~= 'table' then return end
        local to = tonumber(payload.toInventory)
        local extra = {}
        local how
        if payload.fromType == 'player' then
          extra.from = lightInfo(payload.fromInventory)
          how = (tonumber(payload.source) == to and payload.action ~= 'give') and 'taken' or 'given'
        elseif payload.fromType == 'drop' then
          how = 'pickup'
        else
          how, extra.container = 'container', tostring(payload.fromType or 'stash')
        end
        itemArriving(to, slot.name, slot.label, payload.count or slot.count, how, extra)
      end)
    end, quiet)
  end)
  if not ok then print(('^3[Da Trenches] Could not add the ox_inventory item logs: %s^0'):format(tostring(err))) end
  itemHooks = ok
  if ok then hooksRun = oxRun end
  return ok
end

-- ── Resources & bridge status ────────────────────────────────
local function inventoryResource()
  for _, res in ipairs({ 'ox_inventory', 'qb-inventory', 'ps-inventory', 'lj-inventory', 'qs-inventory', 'codem-inventory', 'core_inventory' }) do
    if GetResourceState(res) == 'started' then return res end
  end
  return false
end

AddEventHandler('onResourceStart', function(res)
  if res == RESOURCE then
    SetTimeout(5000, function() -- let the other resources start, so the screenshot check is right
      loadWeaponLabels()
      registerItemHooks()
      push('bridgeOnline', {
        hostname = GetConvar('sv_hostname', ''), resources = GetNumResources(), maxClients = GetConvarInt('sv_maxclients', 0),
        onesync = GetConvar('onesync', 'off'), gameBuild = GetConvar('sv_enforceGameBuild', ''), version = GetConvar('version', ''),
        postals = #postals, postalFrom = postalFrom, screenshots = SCREENSHOTS and GetResourceState('screenshot-basic') == 'started',
        txadmin = underTxAdmin(), reaper = reaperRunning(), luxu = GetResourceState('luxu_admin') == 'started',
        bridgeVersion = VERSION, poll = SECRET ~= '' and pollOn(),
        inventory = inventoryResource(), itemHooks = itemHooks, weaponLabels = weaponLabelCount, weaponWatch = LOG.weapons,
        clips = CLIPS, autoClips = CLIPS and AUTO_CLIPS, cheatChecks = CHEAT_CHECKS and LOG.anticheat,
        followRelay = FOLLOW,
      })
    end)
    return
  end
  -- (3.6.4) a postal resource started after the bridge (or was just installed): read its postal list now
  if #postals == 0 and (res == 'nearest-postal' or res == 'jg-hud' or res:lower():find('postal', 1, true)
      or res == GetConvar('datrenches_postal_resource', '')) then
    SetTimeout(1000, loadPostals)
  end
  if res == 'ox_inventory' then oxRun = oxRun + 1 end
  if res == 'ox_inventory' or res == 'qb-core' or res == 'es_extended' then
    SetTimeout(3000, function() -- they restarted: read their weapon names again (and ox_inventory forgot our hooks)
      loadWeaponLabels()
      if res == 'ox_inventory' then registerItemHooks() end
    end)
  end
  if LOG.resources and os.time() - bootTime > 60 then -- skip the flood of starts while the server boots
    push('resource', { name = res, state = 'started' })
  end
end)

AddEventHandler('onResourceStop', function(res)
  if LOG.resources and res ~= RESOURCE then push('resource', { name = res, state = 'stopped' }) end
end)

AddEventHandler('onResourceListRefresh', function()
  if LOG.resources then push('resource', { name = 'resource list', state = 'refreshed' }) end
end)

-- ── Economy & jobs (QBCore / ESX — only fires if your framework triggers these standard events) ──
local function qbBalance(src, account)
  local ok, value = pcall(function()
    local P = exports['qb-core']:GetCoreObject().Functions.GetPlayer(tonumber(src))
    return P and P.PlayerData.money[account]
  end)
  return ok and value or nil
end

if LOG.economy then
  AddEventHandler('QBCore:Server:PlayerLoaded', function(Player)
    pcall(function()
      local pd = Player.PlayerData
      push('charLoaded', {
        framework = 'QBCore', p = playerInfo(pd.source), citizenid = pd.citizenid,
        char = pd.charinfo and ((pd.charinfo.firstname or '') .. ' ' .. (pd.charinfo.lastname or '')) or nil,
        job = pd.job and pd.job.label, grade = pd.job and pd.job.grade and pd.job.grade.name, gang = pd.gang and pd.gang.label,
        cash = pd.money and pd.money.cash, bank = pd.money and pd.money.bank,
      })
    end)
  end)
  AddEventHandler('QBCore:Server:OnJobUpdate', function(src, job)
    push('jobChange', { p = lightInfo(src), name = job and job.label, grade = job and job.grade and job.grade.name, onduty = job and job.onduty })
  end)
  AddEventHandler('QBCore:Server:OnGangUpdate', function(src, gang)
    push('gangChange', { p = lightInfo(src), name = gang and gang.label, grade = gang and gang.grade and gang.grade.name })
  end)
  AddEventHandler('QBCore:Server:OnMoneyChange', function(src, account, amount, action, reason)
    push('money', { p = lightInfo(src), account = account, amount = amount, action = action, reason = reason, balance = qbBalance(src, account) })
  end)

  AddEventHandler('esx:playerLoaded', function(playerId, xPlayer, isNew)
    pcall(function()
      push('charLoaded', {
        framework = 'ESX', p = playerInfo(playerId), isNew = isNew, char = xPlayer.getName and xPlayer.getName() or nil,
        job = xPlayer.job and xPlayer.job.label, grade = xPlayer.job and xPlayer.job.grade_label,
        cash = xPlayer.getMoney and xPlayer.getMoney() or nil,
        bank = xPlayer.getAccount and (xPlayer.getAccount('bank') or {}).money or nil,
        dirty = xPlayer.getAccount and (xPlayer.getAccount('black_money') or {}).money or nil,
      })
    end)
  end)
  AddEventHandler('esx:setJob', function(playerId, job, lastJob)
    push('jobChange', { p = lightInfo(playerId), name = job and job.label, grade = job and job.grade_label, last = lastJob and lastJob.label })
  end)
  -- (with ox_inventory's item logs on, these would log the same items twice)
  AddEventHandler('esx:onAddInventoryItem', function(playerId, item, itemCount)
    if not itemHooks then push('item', { p = lightInfo(playerId), item = item, count = itemCount, action = 'add' }) end
  end)
  AddEventHandler('esx:onRemoveInventoryItem', function(playerId, item, itemCount)
    if not itemHooks then push('item', { p = lightInfo(playerId), item = item, count = itemCount, action = 'remove' }) end
  end)

  -- ESX money (cash, bank, black money): every add / remove, with the reason the script gave and the new balance
  local ESX
  local function esxBalance(src, account)
    local ok, value = pcall(function()
      ESX = ESX or exports.es_extended:getSharedObject()
      local xPlayer = ESX.GetPlayerFromId(tonumber(src))
      local acc = xPlayer and xPlayer.getAccount(account)
      return acc and acc.money
    end)
    return ok and value or nil
  end
  local function esxMoney(src, account, amount, action, reason)
    if type(account) ~= 'string' or not tonumber(amount) then return end -- (ESX's client event of the same name passes a table)
    local p = lightInfo(src)
    if not p then return end
    push('money', {
      p = p, account = account, amount = tonumber(amount), action = action, reason = reason and tostring(reason):sub(1, 120) or nil,
      balance = action == 'set' and tonumber(amount) or esxBalance(src, account),
    })
  end
  AddEventHandler('esx:addAccountMoney', function(src, account, amount, reason) esxMoney(src, account, amount, 'add', reason) end)
  AddEventHandler('esx:removeAccountMoney', function(src, account, amount, reason) esxMoney(src, account, amount, 'remove', reason) end)
  AddEventHandler('esx:setAccountMoney', function(src, account, amount, reason) esxMoney(src, account, amount, 'set', reason) end)
end

-- ── Log API for your own scripts ─────────────────────────────
--   exports.datrenches_bridge:log('Car bought', 'Bought a Sultan', { Price = '$25,000', Dealer = 'PDM' }, source, 'economy')
--   TriggerEvent('datrenches:log', 'Car bought', 'Bought a Sultan', { Price = '$25,000' }, source, 'economy')
-- category (optional): reports, joins, leaving, deaths, damage, shooting, explosions, anticheat, kicks, bans, warnings,
-- staff, txadmin, chat, commands, vehicles, economy, screenshots, server or custom (default)
local function customLog(title, description, fields, src, category)
  push('custom', {
    title = tostring(title or 'Log'), description = description and tostring(description) or nil,
    fields = type(fields) == 'table' and fields or nil, p = src and playerInfo(src) or nil,
    category = category, resource = GetInvokingResource(),
  })
end
exports('log', customLog)
AddEventHandler('datrenches:log', customLog) -- server-side only (not a net event), so clients can't fake it

-- ── txAdmin events (https://github.com/tabarra/txAdmin/blob/master/docs/events.md) ──
local txEvents = {
  'announcement', 'serverShuttingDown', 'scheduledRestart', 'scheduledRestartSkipped',
  'playerBanned', 'playerKicked', 'playerWarned', 'playerDirectMessage', 'playerHealed',
  'whitelistPlayer', 'whitelistPreApproval', 'whitelistRequest',
  'actionRevoked', 'adminAuth', 'adminsUpdated', 'configChanged', 'consoleCommand',
}
for _, name in ipairs(txEvents) do
  AddEventHandler('txAdmin:events:' .. name, function(eventData)
    local data = type(eventData) == 'table' and eventData or {}
    if name == 'adminsUpdated' then
      -- (3.6.3) txAdmin's admin list changed: it sends the server IDs of the admins in the server, the bot gets their names too
      local admins = {}
      for _, id in pairs(data) do
        local n = tonumber(id)
        if n and GetPlayerName(n) then admins[#admins + 1] = { id = n, name = GetPlayerName(n) } end
      end
      data = { admins = admins }
    end
    if data.targetIds then data.targetIds = filterIds(data.targetIds) end
    if data.playerIds then data.playerIds = filterIds(data.playerIds) end
    local target = tonumber(data.target or data.netid or data.targetNetId)
    if target and target > 0 and GetPlayerName(target) then data._player = playerInfo(target) end
    push('tx', { event = name, data = data })
    -- A ban (3.6.2): Reaper's screenshot and screen recording of them as it goes through, kept with the ban for their
    -- appeal. txAdmin kicks them at the same moment, so this often comes back empty; the bot also keeps the
    -- screenshots and clips it had of them from before the ban.
    if name == 'playerBanned' and data._player and data.actionId and REAPER_EVIDENCE and reaperRunning() then
      local p, banId = data._player, tostring(data.actionId)
      CreateThread(function()
        local shot, clip = reaperEvidence(target)
        if shot or clip then push('reaper', { kind = 'evidence', banId = banId, p = p, screenshot = shot, clip = clip }) end
      end)
    end
  end)
end

-- ── txAdmin in-game menu: noclip/godmode, spectate, teleport, bring, freeze, troll actions, vehicles, clear area ──
-- txAdmin's menu reports every action to its own logger with this server event (src = the admin), also when it
-- refused the action because the admin had no permission for it.
local TX_TARGETED = { healPlayer = true, summonPlayer = true, spectatePlayer = true, freezePlayer = true, drunkEffect = true, setOnFire = true, wildAttack = true }
AddEventHandler('txsv:logger:menuEvent', function(src, action, allowed, data)
  if allowed and tonumber(src) then adminMenuAt[tonumber(src)] = os.time() end -- staff: the cheat checks skip them
  if not LOG.adminmenu then return end
  src = tonumber(src)
  if not src or type(action) ~= 'string' then return end
  local ev = { action = action, allowed = allowed and true or false, p = playerInfo(src) or { id = src, name = GetPlayerName(src) } }
  local targetId
  if type(data) == 'table' then
    if data.x and data.y then
      ev.coords = { x = round(data.x), y = round(data.y), z = round(data.z) }
      pcall(function() ev.postal = nearestPostal({ x = tonumber(data.x), y = tonumber(data.y) }) end)
    end
    targetId = tonumber(data.target)
  elseif TX_TARGETED[action] then
    targetId = tonumber(data)
  elseif data ~= nil then
    ev.value = tostring(data):sub(1, 100)
  end
  if targetId then
    ev.targetId = targetId
    ev.target = playerInfo(targetId)
  end
  push('txMenu', ev)
end)

-- ── Luxu Admin v2 (luxu_admin): bans, unbans, kicks, warnings, jail, reports, staff duty ──
-- Luxu Admin's "server hooks" (luxu.gg/docs/luxu-admin-v2/api-exports/server-hooks). Luxu doesn't publish its other
-- tools (noclip, spectate, teleport…), so these are the Luxu actions that can be logged.
local function luxuStaff(staffId, staffName)
  local info = { staffId = staffId, name = staffName }
  if staffId == nil or GetResourceState('luxu_admin') ~= 'started' then return info end
  local ok, list = pcall(function() return exports.luxu_admin:getOnlineStaff() end)
  if ok and type(list) == 'table' then
    for _, s in ipairs(list) do
      if tostring(s.staffId) == tostring(staffId) then
        info.name = info.name or s.nickname
        info.group = s.group
        info.p = playerInfo(tonumber(s.source))
        break
      end
    end
  end
  return info
end

-- The character ID Luxu's jail uses: QBCore / Qbox citizenid or the ESX identifier
local function charIdOf(src)
  local ok, id = pcall(function()
    if GetResourceState('qbx_core') == 'started' then
      local P = exports.qbx_core:GetPlayer(src)
      return P and P.PlayerData.citizenid
    elseif GetResourceState('qb-core') == 'started' then
      local P = exports['qb-core']:GetCoreObject().Functions.GetPlayer(src)
      return P and P.PlayerData.citizenid
    elseif GetResourceState('es_extended') == 'started' then
      local P = exports.es_extended:getSharedObject().GetPlayerFromId(src)
      return P and P.identifier
    end
  end)
  return ok and id or nil
end

local function playerByCharId(charId)
  if charId == nil then return nil end
  for _, s in ipairs(GetPlayers()) do
    local src = tonumber(s)
    if tostring(charIdOf(src)) == tostring(charId) then return playerInfo(src) end
  end
  return nil
end

local function asTable(d) return type(d) == 'table' and d or {} end

local function luxu(hook, build)
  AddEventHandler('luxu_admin:server:' .. hook, function(...)
    if not LOG.adminmenu then return end
    local ok, ev = pcall(build, ...)
    if ok and ev then
      push('luxu', ev)
    elseif not ok then
      print(('^3[Da Trenches] Could not log the Luxu Admin %s event: %s^0'):format(hook, tostring(ev)))
    end
  end)
end

luxu('player_banned', function(d)
  d = asTable(d)
  return {
    event = 'banned', banId = d.banId, playerName = d.playerName, playerId = d.playerId, reason = d.reason,
    identifiers = filterIds(d.identifiers), staff = luxuStaff(d.staffId, d.staffName), createdAt = d.createdAt, expiresAt = d.expiresAt,
  }
end)
luxu('player_unbanned', function(d)
  d = asTable(d)
  return { event = 'unbanned', playerName = d.playerName, reason = d.reason, identifiers = filterIds(d.identifiers), staff = luxuStaff(d.staffId, d.staffName) }
end)
luxu('player_kicked', function(d)
  d = asTable(d)
  return { event = 'kicked', targetId = tonumber(d.target), target = playerInfo(tonumber(d.target)), reason = d.reason, staff = luxuStaff(d.staffId, d.staffName) }
end)
luxu('player_warned', function(d)
  d = asTable(d)
  return { event = 'warned', targetId = tonumber(d.target), target = playerInfo(tonumber(d.target)), reason = d.reason, staff = luxuStaff(d.staffId, d.staffName) }
end)
luxu('player_jailed', function(d)
  d = asTable(d)
  return {
    event = 'jailed', charId = d.targetCharId, target = playerByCharId(d.targetCharId), duration = tonumber(d.duration),
    reason = d.reason, staff = luxuStaff(d.staffId, d.staffName),
  }
end)
luxu('player_unjailed', function(d)
  d = asTable(d)
  return { event = 'unjailed', charId = d.targetCharId, target = playerByCharId(d.targetCharId), staff = luxuStaff(d.staffId, d.staffName) }
end)
luxu('report_created', function(d)
  d = asTable(d)
  local author = tonumber(d.author_source)
  return { event = 'reportCreated', reportId = d.reportId, author = playerInfo(author) or { id = author, name = d.author_name } }
end)
luxu('report_closed', function(d)
  d = asTable(d)
  return { event = 'reportClosed', reportId = d.reportId, closedBy = d.closed_by, staff = d.staffId and luxuStaff(d.staffId) or nil }
end)
luxu('staff:duty', function(src, state)
  local s = tonumber(src) or tonumber(source)
  return { event = 'duty', on = state == true, staffSource = s, p = playerInfo(s) }
end)

-- ── Commands from Discord (POST http://SERVER:30120/datrenches_bridge/cmd) ──
local commands = {}

function commands.announce(d)
  TriggerClientEvent('chat:addMessage', -1, {
    color = { 168, 85, 247 }, multiline = true,
    args = { ('[Announcement] %s'):format(d.author or 'Staff'), tostring(d.message or '') },
  })
  return { ok = true }
end

function commands.dm(d)
  local id = tonumber(d.id)
  if not id or not GetPlayerName(id) then return { ok = false, error = 'No player with that server ID' } end
  TriggerClientEvent('chat:addMessage', id, {
    color = { 192, 132, 252 }, multiline = true,
    args = { ('[Staff DM] %s'):format(d.author or 'Staff'), tostring(d.message or '') },
  })
  return { ok = true, name = GetPlayerName(id) }
end

function commands.kick(d)
  local id = tonumber(d.id)
  if not id or not GetPlayerName(id) then return { ok = false, error = 'No player with that server ID' } end
  local name = GetPlayerName(id)
  DropPlayer(tostring(id), tostring(d.reason or 'Kicked by staff'))
  return { ok = true, name = name }
end

function commands.players()
  local list = {}
  for _, src in ipairs(GetPlayers()) do
    local p = lightInfo(src)
    if p then
      p.ping = GetPlayerPing(p.id)
      local joined = joinTimes[p.id]
      if joined then p.sessionMs = (os.time() - joined) * 1000 end
      list[#list + 1] = p
    end
  end
  -- the rest is for the bot's status panel when it can't ask the server directly
  return {
    ok = true, players = list, max = GetConvarInt('sv_maxclients', 0), hostname = GetConvar('sv_hostname', ''),
    server = GetConvar('version', ''), bannerDetail = GetConvar('banner_detail', ''),
  }
end

-- The picture arrives at the bot separately (POST <datrenches_url>/screenshot) a few seconds later
function commands.screenshot(d)
  local id = tonumber(d.id)
  if not id or not GetPlayerName(id) then return { ok = false, error = 'No player with that server ID' } end
  local ok, err = screenshot(id, ('Requested by %s from Discord'):format(tostring(d.by or 'staff')), d.requestId and tostring(d.requestId) or nil)
  if not ok then return { ok = false, error = err } end
  return { ok = true, name = GetPlayerName(id) }
end

-- A clip of their screen (5-60 seconds; up to 30 before 3.6.5). Their game records it first, so it arrives at the bot (POST
-- <datrenches_url>/clip) the clip's length plus some seconds later.
function commands.clip(d)
  local id = tonumber(d.id)
  if not id or not GetPlayerName(id) then return { ok = false, error = 'No player with that server ID' } end
  local ok, err = clip(id, ('Requested by %s from Discord'):format(tostring(d.by or 'staff')), d.requestId and tostring(d.requestId) or nil, d.seconds)
  if not ok then return { ok = false, error = err } end
  return { ok = true, name = GetPlayerName(id) }
end

-- What the server can see about a player right now (cheat signs), for /fivem check
function commands.signs(d)
  local id = tonumber(d.id)
  if not id or not GetPlayerName(id) then return { ok = false, error = 'No player with that server ID' } end
  return { ok = true, name = GetPlayerName(id), p = playerInfo(id), signs = signsOf(id) }
end

-- Reaper's screenshot + latest screen recording of a player, on request from Discord (/fivem reaper). The links
-- arrive at the bot a few seconds later as a 'reaper' event with the same requestId.
function commands.reaper(d)
  local id = tonumber(d.id)
  if not id or not GetPlayerName(id) then return { ok = false, error = 'No player with that server ID' } end
  if not reaperRunning() then return { ok = false, error = ('%s (Reaper AntiCheat) is not running on the server'):format(REAPER) } end
  local p = playerInfo(id)
  CreateThread(function()
    local shot, clip = reaperEvidence(id)
    push('reaper', { kind = 'evidence', requestId = d.requestId and tostring(d.requestId) or nil, by = tostring(d.by or 'staff'), p = p, screenshot = shot, clip = clip })
  end)
  return { ok = true, name = GetPlayerName(id) }
end

function commands.console(d)
  local cmd = tostring(d.command or '')
  if cmd == '' then return { ok = false, error = 'Empty command' } end
  print(('[Da Trenches] Console command from Discord: %s'):format(cmd))
  ExecuteCommand(cmd)
  return { ok = true }
end

-- ── Restarts from Discord (/restart): warnings in chat, then everyone is kicked with a message and the server
-- shuts down. txAdmin starts it again by itself (it restarts the server whenever it stops without an admin
-- pressing Stop), so this only runs on servers managed by txAdmin.
local restartPlan = nil -- { id, at, reason, by }
local restartSeq = 0 -- every countdown gets its own id, so a cancelled one can never come back to life
local RESTART_WARNINGS = { 600, 300, 240, 180, 120, 60, 30, 10, 5 } -- seconds before the restart

local function announceAll(text)
  TriggerClientEvent('chat:addMessage', -1, { color = { 168, 85, 247 }, multiline = true, args = { '[Server]', text } })
end

local function timeLeft(s)
  if s >= 60 then
    local m = math.floor(s / 60)
    return ('%d minute%s'):format(m, m == 1 and '' or 's')
  end
  return ('%d second%s'):format(s, s == 1 and '' or 's')
end

function commands.restart(d)
  if not underTxAdmin() then
    return { ok = false, error = 'This server is not run by txAdmin, so nothing would start it again after a restart. Restart it from your host panel instead.' }
  end
  local seconds = math.max(0, math.min(3600, math.floor(tonumber(d.seconds) or 300)))
  local reason = tostring(d.reason or ''):sub(1, 150)
  restartSeq = restartSeq + 1
  local id = restartSeq
  restartPlan = { id = id, at = os.time() + seconds, reason = reason, by = tostring(d.by or 'Staff'):sub(1, 64) }
  print(('[Da Trenches] Restart in %ds requested from Discord by %s'):format(seconds, restartPlan.by))
  announceAll(('The server restarts in %s%s'):format(timeLeft(math.max(seconds, 1)), reason ~= '' and (' (' .. reason .. ')') or ''))

  CreateThread(function()
    local warned = {}
    for _, w in ipairs(RESTART_WARNINGS) do
      if w >= seconds then warned[w] = true end -- the first announcement already covered these
    end
    while restartPlan and restartPlan.id == id do
      local left = restartPlan.at - os.time()
      if left <= 0 then break end
      for _, w in ipairs(RESTART_WARNINGS) do
        if not warned[w] and left <= w then
          warned[w] = true
          announceAll(('The server restarts in %s. Get somewhere safe!'):format(timeLeft(w)))
        end
      end
      Wait(1000)
    end
    if not restartPlan or restartPlan.id ~= id then return end -- cancelled
    local plan = restartPlan
    restartPlan = nil
    local players = GetPlayers()
    push('restarting', { by = plan.by, reason = plan.reason, players = #players })
    flushNow()
    local name = GetConvar('sv_projectName', '')
    if name == '' then name = 'The server' end
    local message = ('%s is restarting%s. Back in a minute or two, see you soon!'):format(name:gsub('%^%d', ''), plan.reason ~= '' and (' (' .. plan.reason .. ')') or '')
    for _, src in ipairs(players) do DropPlayer(src, message) end
    Wait(3000) -- let the kicks and the last logs go out
    print(('[Da Trenches] Restarting now (requested from Discord by %s). txAdmin will start the server again.'):format(plan.by))
    ExecuteCommand('quit "Restart requested from Discord"')
  end)
  return { ok = true, at = restartPlan.at, players = #GetPlayers() }
end

function commands.restartCancel(d)
  if not restartPlan then return { ok = false, error = 'No restart countdown is running' } end
  restartPlan = nil
  print(('[Da Trenches] Restart cancelled from Discord by %s'):format(tostring(d.by or 'Staff')))
  announceAll('The restart was cancelled. Carry on!')
  return { ok = true }
end

SetHttpHandler(function(req, res)
  local function reply(code, body)
    res.writeHead(code, { ['Content-Type'] = 'application/json' })
    res.send(json.encode(body))
  end

  if req.method ~= 'POST' or req.path ~= '/cmd' then return reply(404, { ok = false, error = 'Not found' }) end
  if ALLOWED_IP ~= '' then
    local ip = tostring(req.address or ''):match('^%[?([^%]]+)%]?:%d+$') or tostring(req.address or '')
    if ip ~= ALLOWED_IP then return reply(403, { ok = false, error = 'Forbidden' }) end
  end

  req.setDataHandler(function(body)
    local okDecode, data = pcall(json.decode, body)
    if not okDecode or type(data) ~= 'table' then return reply(400, { ok = false, error = 'Bad JSON' }) end
    if SECRET == '' or data.secret ~= SECRET then return reply(401, { ok = false, error = 'Wrong secret' }) end
    local handler = commands[data.action]
    if not handler then return reply(400, { ok = false, error = 'Unknown action' }) end
    local okRun, result = pcall(handler, data)
    if not okRun then return reply(500, { ok = false, error = tostring(result) }) end
    reply(result.ok == false and 400 or 200, result)
  end)
end)

-- ── Commands fetched through datrenches_url (see datrenches_poll at the top) ──
-- POST <datrenches_url>/poll: the bot answers as soon as a command is waiting (or after ~20 s with none). Each command
-- runs here like one sent to /cmd, and its answer goes back with the next poll, which starts straight away.
-- A relay can drop a request now and then. So answers are kept until a poll carrying them gets through, and a command
-- the bot sends again (its answer got lost) is answered from memory instead of running twice.
if SECRET ~= '' and pollOn() then
  local results = {} -- answers still to send to the bot
  local answered, answeredOrder = {}, {} -- pullId -> answer, for the last 100 commands
  local current, failures = 0, 0

  local function runCommand(c)
    local id = c.pullId ~= nil and tostring(c.pullId) or nil
    if id and answered[id] then return answered[id] end -- sent again: the same answer, not run twice
    local handler = commands[c.action]
    local result
    if not handler then
      result = { ok = false, error = 'Unknown action: update datrenches_bridge' }
    else
      local okRun, r = pcall(handler, c)
      if not okRun then result = { ok = false, error = tostring(r) }
      else result = type(r) == 'table' and r or { ok = true } end
    end
    if id then
      answered[id] = result
      answeredOrder[#answeredOrder + 1] = id
      if #answeredOrder > 100 then answered[table.remove(answeredOrder, 1)] = nil end
    end
    return result
  end

  local pollBot
  pollBot = function()
    current = current + 1
    local me, sent, started, finished = current, results, GetGameTimer(), false
    results = {}
    local okEncode, payload = pcall(json.encode, { secret = SECRET, version = VERSION, results = sent, relayKey = relay.key })
    if not okEncode then -- an answer that isn't valid JSON: report those commands as failed, and keep polling
      local failed = {}
      for i, r in ipairs(sent) do failed[i] = { pullId = r.pullId, result = { ok = false, error = 'The server could not send its answer back' } } end
      sent = failed
      payload = json.encode({ secret = SECRET, version = VERSION, results = failed, relayKey = relay.key })
    end
    local function again(delay) -- this poll didn't get through: its answers go with the next one
      for _, r in ipairs(sent) do results[#results + 1] = r end
      SetTimeout(delay, pollBot)
    end
    -- the bot always answers within ~20 s: a poll stuck for longer is given up on, and a new one starts
    SetTimeout(30000, function()
      if finished or me ~= current then return end
      finished = true
      noteBot(0)
      again(0)
    end)
    PerformHttpRequest(BOT_URL .. '/poll', function(status, body)
      if finished or me ~= current then return end -- given up on already (the bot sends its commands again)
      finished = true
      noteBot(tonumber(status) or 0)
      if status ~= 200 then
        failures = failures + 1
        -- 404: an older bot that doesn't hand out commands this way. Otherwise the bot is restarting or the request
        -- got lost: ask again in 1, 2, 4, 8, then every 10 seconds (the log sender warns if it lasts)
        return again(status == 404 and 60000 or math.floor(math.min(1000 * 2 ^ (failures - 1), 10000)))
      end
      failures = 0
      local okDecode, data = pcall(json.decode, body or '')
      if okDecode and type(data) == 'table' and data.relay ~= nil then learnBoard(data.relay) end
      local list = okDecode and type(data) == 'table' and type(data.commands) == 'table' and data.commands or {}
      local got = 0
      for _, c in ipairs(list) do
        if type(c) == 'table' then
          got = got + 1
          results[#results + 1] = { pullId = c.pullId, result = runCommand(c) }
        end
      end
      SetTimeout((got == 0 and GetGameTimer() - started < 1000) and 1000 or 0, pollBot) -- never a tight loop
    end, 'POST', payload, { ['Content-Type'] = 'application/json' })
  end
  SetTimeout(3000, pollBot)
end

print(('^5[Da Trenches] Ready — sending logs to %s%s^0'):format(BOT_URL, (SECRET ~= '' and pollOn()) and ' and fetching /fivem commands from it' or ''))
