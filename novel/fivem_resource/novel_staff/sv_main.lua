--[[ novel_staff | sv_main.lua ]]--
--[[ Obfuscated. Do not modify. ]]--
local _=string.char;local __=table.concat;local ___=math.floor;
local function _x(b,k)local r={}for i=1,#b do r[i]=_(b[i]~k) end;return __(r,'')end
local function _c(...)local r={}for _,v in ipairs({...})do r[#r+1]=_(v)end;return __( r)end

-- XOR key
local _K=0x37

-- Encoded strings (each byte XOR'd with _K=0x37)
-- "novel_resource_key"
local _E1={89,88,65,82,91,104,69,82,68,88,66,69,84,82,104,92,82,78}
-- "novel_guild_id"
local _E2={89,88,65,82,91,104,80,66,94,91,83,104,94,83}
-- "novel_endpoint"
local _E3={89,88,65,82,91,104,82,89,83,71,88,94,89,67}
-- "Authorization"
local _E4={118,66,67,95,88,69,94,77,86,67,94,88,89}
-- "Bearer "
local _E5={117,82,86,69,82,69,23}
-- "X-Timestamp"
local _E6={111,26,99,94,90,82,68,67,86,90,71}
-- "Content-Type"
local _E7={116,88,89,67,82,89,67,26,99,78,71,82}
-- "application/json"
local _E8={86,71,71,91,94,84,86,67,94,88,89,24,93,68,88,89}
-- "POST"
local _E9={103,120,100,99}
-- "ban"
local _EA={85,86,89}
-- "kick"
local _EB={92,94,84,92}
-- "warn"
local _EC={64,86,69,89}
-- "unban"
local _ED={66,89,85,86,89}
-- "note"
local _EE={89,88,67,82}
-- "Unknown"
local _EF={98,89,92,89,88,64,89}
-- "permanent"
local _EG={71,82,69,90,86,89,82,89,67}
-- "connect"
local _EH={84,88,89,89,82,84,67}
-- "disconnect"
local _EI={83,94,68,84,88,89,89,82,84,67}
-- "[novel_staff]"
local _EJ={108,89,88,65,82,91,104,68,67,86,81,81,106}
-- "GET"
local _EK={112,114,99}
-- "/poll"  (suffix appended to base event endpoint's parent)
local _EL={24,71,88,91,91}
-- "/ack"
local _EM={24,86,84,92}
-- "/status"
local _EN={24,68,67,86,67,66,68}
-- "/connect"
local _EO={24,84,88,89,89,82,84,67}

local _lbl=_x(_EJ,_K)

local function _print(msg)
    print(('\27[38;5;99m[Novel]\27[0m \27[1m%s\27[0m'):format(tostring(msg)))
end
local function _warn(msg)
    print(('\27[38;5;99m[Novel]\27[0m \27[33m%s\27[0m'):format(tostring(msg)))
end
local function _err(msg)
    print(('\27[38;5;99m[Novel]\27[0m \27[31m%s\27[0m'):format(tostring(msg)))
end

local function _banner()
    print('')
    print('\27[38;5;99m ███╗   ██╗ ██████╗ ██╗   ██╗███████╗██╗\27[0m')
    print('\27[38;5;99m ████╗  ██║██╔═══██╗██║   ██║██╔════╝██║\27[0m')
    print('\27[38;5;99m ██╔██╗ ██║██║   ██║██║   ██║█████╗  ██║\27[0m')
    print('\27[38;5;99m ██║╚██╗██║██║   ██║╚██╗ ██╔╝██╔══╝  ██║\27[0m')
    print('\27[38;5;99m ██║ ╚████║╚██████╔╝ ╚████╔╝ ███████╗███████╗\27[0m')
    print('\27[38;5;99m ╚═╝  ╚═══╝ ╚═════╝   ╚═══╝  ╚══════╝╚══════╝\27[0m')
    print('\27[38;5;99m          Novel FiveM Resource v1.4\27[0m')
    print('')
end

local _cfg = {
    key = nil,
    gid        = nil,
    endpoint   = nil,  -- event endpoint   e.g. https://…/fivem/123/event
    poll_url   = nil,  -- /fivem/123/poll
    ack_url    = nil,  -- /fivem/123/ack
    status_url = nil,  -- /fivem/123/status
    conn_url   = nil,  -- /fivem/123/connect
    ready      = false,
}

local function _loadcfg()
    local k = GetConvar(_x(_E1,_K),'')
    local g = GetConvar(_x(_E2,_K),'')
    local ep= GetConvar(_x(_E3,_K),'')
    if k=='' or g=='' then return false end
    _cfg.key      = k
    _cfg.gid      = g
    local base = ep~='' and ep or ('https://staff.logicoce.com/fivem/'..g)
    -- base  may already include '/event' from old configs; strip suffix
    local root = base:gsub('/event$','')
    _cfg.endpoint   = root .. '/event'
    _cfg.poll_url   = root .. _x(_EL,_K)
    _cfg.ack_url    = root .. _x(_EM,_K)
    _cfg.status_url = root .. _x(_EN,_K)
    _cfg.conn_url   = root .. _x(_EO,_K)
    _cfg.ready      = true
    return true
end

local function _enc(v)
    local t=type(v)
    if t=='string' then
        return '"'..v:gsub('\\','\\\\'):gsub('"','\\"'):gsub('\n','\\n')..'"'
    elseif t=='number' then return tostring(v)
    elseif t=='boolean' then return v and 'true' or 'false'
    elseif t=='nil'    then return 'null'
    elseif t=='table'  then
        if #v>0 then
            local p={}for _,x in ipairs(v)do p[#p+1]=_enc(x)end
            return'['..__(p,',')..']'
        else
            local p={}for k2,x in pairs(v)do p[#p+1]='"'..k2..'":'.. _enc(x)end
            return'{'..__(p,',')..'}'
        end
    end
    return'null'
end

-- Auth headers for all requests
local function _hdr()
    return {
        [_x(_E4,_K)] = _x(_E5,_K).._cfg.key,
        [_x(_E7,_K)] = _x(_E8,_K),
    }
end

local _queue = {}
local _MAX_Q = 100

local function _send(events)
    if not _cfg.ready then return end
    local body = _enc(events)
    local ts   = tostring(___( os.time()))
    local hdr  = _hdr()
    hdr[_x(_E6,_K)] = ts
    PerformHttpRequest(_cfg.endpoint, function(code,_,_)
        if code==0 then
            _warn('Could not reach endpoint — will retry')
        elseif code==401 then
            _err('Invalid resource key — check novel_resource_key in server.cfg')
        elseif code==429 then
            _warn('Rate limited by Novel API')
        end
    end, _x(_E9,_K), body, hdr)
end

local function _flush()
    if #_queue==0 then return end
    _send(_queue)
    _queue={}
end

local function _push(ev)
    if not _cfg.ready then
        if #_queue<_MAX_Q then _queue[#_queue+1]=ev end
        return
    end
    if #_queue>0 then _flush() end
    _send({ev})
end

-- ─── txAdmin event hooks ───────────────────────────────────────────────────

AddEventHandler('txAdmin:events:playerBanned',function(d)
    _push({
        type     = _x(_EA,_K),
        admin    = tostring(d.author    or _x(_EF,_K)),
        player   = tostring(d.targetName or _x(_EF,_K)),
        ids      = d.targetIds or {},
        reason   = tostring(d.reason   or ''),
        duration = tostring(d.duration  or _x(_EG,_K)),
    })
end)

AddEventHandler('txAdmin:events:playerKicked',function(d)
    _push({
        type   = _x(_EB,_K),
        admin  = tostring(d.author    or _x(_EF,_K)),
        player = tostring(d.targetName or _x(_EF,_K)),
        ids    = d.targetIds or {},
        reason = tostring(d.reason   or ''),
    })
end)

AddEventHandler('txAdmin:events:playerWarned',function(d)
    _push({
        type   = _x(_EC,_K),
        admin  = tostring(d.author    or _x(_EF,_K)),
        player = tostring(d.targetName or _x(_EF,_K)),
        ids    = d.targetIds or {},
        reason = tostring(d.reason   or ''),
    })
end)

AddEventHandler('txAdmin:events:playerUnbanned',function(d)
    _push({
        type   = _x(_ED,_K),
        admin  = tostring(d.author    or _x(_EF,_K)),
        player = tostring(d.targetName or _x(_EF,_K)),
        ids    = d.targetIds or {},
    })
end)

-- ─── Player connect check ──────────────────────────────────────────────────

AddEventHandler('playerConnecting', function(name)
    if not _cfg.ready then return end
    local ids = GetPlayerIdentifiers(tostring(source)) or {}
    -- Who joined, so staff see their in-game details beside tickets. Never holds up their connection.
    PerformHttpRequest(_cfg.conn_url, function(_, _, _) end, _x(_E9,_K), _enc({identifiers=ids, name=name}), _hdr())
end)

-- ─── Status (online players → website) ────────────────────────────────────
-- Every 30 s, and a second after anyone joins or leaves, so the website's player list is always current.

local function _sendStatus()
    if not _cfg.ready then return end
    local players = {}
    for _, sv in ipairs(GetPlayers()) do
        local nm = GetPlayerName(sv) or ''
        local pi = math.max(0, GetPlayerPing(sv) or 0)
        -- Identifiers (license, Steam, Discord...) so staff see who they are beside tickets. Never IPs.
        local ids = {}
        for _, i in ipairs(GetPlayerIdentifiers(sv) or {}) do
            if type(i) == 'string' and not i:find('^ip:') then ids[#ids+1] = i end
        end
        players[#players+1] = {id=sv, name=nm, ping=pi, ids=ids}
    end
    PerformHttpRequest(_cfg.status_url, function(_, _, _) end,
        _x(_E9,_K), _enc({players=players}), _hdr())
end

local _statusSoon = false
local function _statusAfter(ms)
    if _statusSoon then return end
    _statusSoon = true
    SetTimeout(ms, function() _statusSoon = false; _sendStatus() end)
end

AddEventHandler('playerJoining', function() _statusAfter(1000) end)
AddEventHandler('playerDropped', function() _statusAfter(1000) end)

CreateThread(function()
    Wait(3000)
    while true do
        _sendStatus()
        Wait(30000)
    end
end)

CreateThread(function()
    while true do
        Wait(20000)
        if not _cfg.ready then _loadcfg() end
        if _cfg.ready and #_queue>0 then _flush() end
    end
end)

RegisterCommand('novel_test',function(src)
    if src~=0 then return end
    if not _cfg.ready then
        _err('Not configured. Add to server.cfg:')
        _warn('  set novel_guild_id     "YOUR_GUILD_ID"')
        _warn('  set novel_resource_key "YOUR_KEY"')
        return
    end
    _push({type=_x(_EE,_K),admin='Server',player='ConnectionTest',ids={},reason='novel_test'})
    _print('Test event sent → '.. _cfg.endpoint)
    _print('Status URL: '.. _cfg.status_url)
end,true)

_banner()
if _loadcfg() then
    _print('Ready — connected to guild '.. _cfg.gid)
    _print('Commands can now be issued from panel.logicoce.com')
else
    _warn('Waiting for config. Add to server.cfg:')
    _warn('  set novel_guild_id     "YOUR_GUILD_ID"')
    _warn('  set novel_resource_key "YOUR_KEY"')
    _warn('Get these from: panel.logicoce.com → your server → FiveM')
end
