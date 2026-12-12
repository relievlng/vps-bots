// datrenches_bridge v3.6.5 (server side): checks the bot's signature on the relay address it posts in Discord.
// server.lua calls this export before it switches to a new address. Lua has no HMAC built in, and FXServer's
// JavaScript runtime comes with Node's crypto, so it's done here.
const crypto = require('crypto');

// HMAC-SHA256 of text with datrenches_secret (the bot signs "address|time" with the same secret, BRIDGE_SECRET)
exports('relaySignature', (text) => {
  const secret = GetConvar('datrenches_secret', '');
  if (!secret) return '';
  return crypto.createHmac('sha256', secret).update(String(text)).digest('hex');
});
