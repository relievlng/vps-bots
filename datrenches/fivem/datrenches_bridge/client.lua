-- datrenches_bridge (client side), v3.6.5:
-- • counts the shots a player fires and tells the server, for the shooting log;
-- • takes screenshots and screen clips when the server asks (staff from Discord, or the anticheat checks);
-- • tells the server which resources are running in their game, so one the server doesn't have (an injected mod menu)
--   or one of the server's that was stopped in their game (an anticheat turned off) shows up in the logs.
-- Shots are bundled per weapon: one report after 3 seconds without shooting, or every 10 seconds of non-stop fire.
-- Turn the shooting log off on the server with: set datrenches_log_shooting "false"

local shots, weapon, firstAt, lastAt, silenced, driveBy = 0, 0, 0, 0, false, false

local function report()
  if shots > 0 then
    TriggerServerEvent('datrenches_bridge:shots', weapon, shots, lastAt - firstAt, silenced, driveBy)
  end
  shots, silenced, driveBy = 0, false, false
end

CreateThread(function()
  while true do
    local ped = PlayerPedId()
    if IsPedArmed(ped, 4) then -- 4 = holding a gun: check every frame
      Wait(0)
      if IsPedShooting(ped) then
        local now = GetGameTimer()
        local current = GetSelectedPedWeapon(ped)
        if shots > 0 and current ~= weapon then report() end
        if shots == 0 then firstAt = now end
        weapon, lastAt = current, now
        shots = shots + 1
        silenced = silenced or IsPedCurrentWeaponSilenced(ped)
        driveBy = driveBy or IsPedInAnyVehicle(ped, false)
      end
    else
      Wait(250) -- not holding a gun: barely any work
    end
    if shots > 0 then
      local now = GetGameTimer()
      if now - lastAt > 3000 or now - firstAt > 10000 then report() end
    end
  end
end)

-- ── What their game is running ───────────────────────────────
local function startedResources()
  local list = {}
  for i = 0, GetNumResources() - 1 do
    local name = GetResourceByFindIndex(i)
    if name and GetResourceState(name) == 'started' then list[#list + 1] = name end
  end
  return list
end

-- Sent with every screenshot and clip: things only their own game knows (the server adds what it can see itself)
local function gameInfo()
  local info = {}
  pcall(function()
    local ped = PlayerPedId()
    info.fps = math.floor(1.0 / math.max(GetFrameTime(), 0.001) + 0.5)
    info.paused = IsPauseMenuActive() == true
    info.nuiFocus = IsNuiFocused() == true
    info.spectating = NetworkIsInSpectatorMode() == true
    local w, h = GetActiveScreenResolution()
    if w and h then info.screen = ('%dx%d'):format(w, h) end
    info.camDist = math.floor(#(GetFinalRenderedCamCoord() - GetEntityCoords(ped)) + 0.5)
    info.alpha = GetEntityAlpha(ped)
  end)
  info.resources = startedResources()
  return info
end

-- A minute after joining, then every 10 minutes (and again when the server double-checks something odd)
CreateThread(function()
  Wait(60000)
  while true do
    TriggerServerEvent('datrenches_bridge:resources', startedResources())
    Wait(600000)
  end
end)

RegisterNetEvent('datrenches_bridge:recheck', function()
  TriggerServerEvent('datrenches_bridge:resources', startedResources(), true)
end)

-- ── Screenshots ──────────────────────────────────────────────
-- (/fivem screenshot, the Screenshot button under the logs, anticheat flags). screenshot-basic takes the picture right
-- here and hands it back (requestScreenshot: nothing is uploaded), and it goes to the server over the game connection,
-- a bit at a time so the game doesn't stutter. screenshot-basic's own upload goes to http://<server address>/, which
-- some hosts' DDoS protection blocks. The server hears how far it got.
RegisterNetEvent('datrenches_bridge:takeShot', function(token, opts)
  if type(token) ~= 'string' or #token > 64 then return end
  TriggerServerEvent('datrenches_bridge:shotStage', token, 'taking')
  TriggerServerEvent('datrenches_bridge:gameInfo', token, gameInfo())
  if GetResourceState('screenshot-basic') ~= 'started' then
    TriggerServerEvent('datrenches_bridge:shotStage', token, 'failed', 'screenshot-basic is not running in their game')
    return
  end
  opts = type(opts) == 'table' and opts or {}
  local encoding = (opts.encoding == 'png' or opts.encoding == 'webp') and opts.encoding or 'jpg'
  local quality = math.min(math.max(tonumber(opts.quality) or 0.7, 0.1), 1.0)
  local ok, err = pcall(function()
    exports['screenshot-basic']:requestScreenshot({ encoding = encoding, quality = quality }, function(data)
      if type(data) ~= 'string' or data == '' then
        TriggerServerEvent('datrenches_bridge:shotStage', token, 'failed', 'screenshot-basic gave back no picture')
        return
      end
      TriggerServerEvent('datrenches_bridge:shotStage', token, 'sending', #data)
      TriggerLatentServerEvent('datrenches_bridge:shot', 200000, token, data)
    end)
  end)
  if not ok then TriggerServerEvent('datrenches_bridge:shotStage', token, 'failed', tostring(err)) end
end)

-- ── Screen clips ─────────────────────────────────────────────
-- (/fivem clip, the Clip buttons under the logs, anticheat flags). clip.html, this resource's own invisible page,
-- records the game's picture for 3 to 60 seconds (video only, no sound) and hands the video back here in pieces; each
-- piece goes to the server over the game connection in the background, like a screenshot.
local clipToken = nil

RegisterNetEvent('datrenches_bridge:takeClip', function(token, opts)
  if type(token) ~= 'string' or #token > 64 then return end
  if clipToken then
    TriggerServerEvent('datrenches_bridge:clipStage', token, 'failed', 'their game is already recording a clip')
    return
  end
  opts = type(opts) == 'table' and opts or {}
  local seconds = math.min(math.max(math.floor(tonumber(opts.seconds) or 15), 3), 60)
  clipToken = token
  TriggerServerEvent('datrenches_bridge:clipStage', token, 'starting')
  TriggerServerEvent('datrenches_bridge:gameInfo', token, gameInfo())
  SendNUIMessage({ type = 'datrenches:clip', token = token, seconds = seconds })
  SetTimeout((seconds + 120) * 1000, function() -- the page never finished (it didn't load, or broke)
    if clipToken == token then
      clipToken = nil
      TriggerServerEvent('datrenches_bridge:clipStage', token, 'failed', 'the recorder in their game never finished')
    end
  end)
end)

-- From clip.html: 'recording' (info = seconds), 'sending' (info = bytes, parts = pieces, ms = length), 'failed' (info = why)
RegisterNUICallback('clipStage', function(d, cb)
  cb('ok')
  if type(d) ~= 'table' or d.token == nil or d.token ~= clipToken then return end
  local stage = tostring(d.stage)
  if stage == 'failed' then clipToken = nil end
  if stage == 'recording' or stage == 'sending' or stage == 'failed' then
    TriggerServerEvent('datrenches_bridge:clipStage', d.token, stage, d.info, { parts = tonumber(d.parts), ms = tonumber(d.ms), frames = tonumber(d.frames), codec = d.codec })
  end
end)

RegisterNUICallback('clipChunk', function(d, cb)
  cb('ok')
  if type(d) ~= 'table' or d.token == nil or d.token ~= clipToken or type(d.data) ~= 'string' then return end
  TriggerLatentServerEvent('datrenches_bridge:clipChunk', 300000, d.token, tonumber(d.i), d.data)
  if tonumber(d.i) == tonumber(d.n) then clipToken = nil end -- the last piece is on its way
end)
