fx_version 'cerulean'
game 'gta5'
lua54 'yes'

name 'datrenches_bridge'
description 'Sends in-game (incl. guns pulled out, ox_inventory items and ESX money), txAdmin (incl. its admin menu), Luxu Admin and Reaper AntiCheat events to the Da Trenches Discord bots, takes screenshots and screen clips for staff, checks players for signs of mod menus, and lets the bots run commands (/fivem, /restart), fetched through datrenches_url when the bots cannot reach the server'
version '3.6.5'

server_scripts {
  'sign.js', -- checks the bot's signature on a new relay address (see "Following the relay" in server.lua)
  'server.lua',
}
client_script 'client.lua' -- counts shots fired (shooting log), takes screenshots and clips when the server asks, reports running resources

ui_page 'clip.html' -- the screen clip recorder: invisible, and it only does something while a clip is recorded
files { 'clip.html' }
