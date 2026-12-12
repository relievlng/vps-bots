// Extra pages on the bot's web server: the one datrenches_bridge posts to (bridge.js, BRIDGE_PORT), which the relay
// (relay.js, a Cloudflare quick tunnel) makes reachable from the internet. Other files add their pages here, e.g. the
// faction bot's turf drawing page (faction/turf.js). The bridge's own routes are unchanged.
const routes = []; // { prefix, handle(req, res, url) }
let listening = false;

/** Handle every request whose path is `prefix` or starts with `prefix/` (any method) */
export function addWebRoute(prefix, handle) {
  if (!routes.some((r) => r.prefix === prefix)) routes.push({ prefix, handle });
}

/** For the web server: true when one of the added pages took the request (it answers it) */
export function webRoute(req, res) {
  let url;
  try {
    url = new URL(req.url ?? '/', 'http://bot.local');
  } catch {
    return false;
  }
  const route = routes.find((r) => url.pathname === r.prefix || url.pathname.startsWith(`${r.prefix}/`));
  if (!route) return false;
  req.on('error', () => null); // the browser hung up: nothing to do
  Promise.resolve().then(() => route.handle(req, res, url)).catch((err) => {
    console.warn(`[web] ${route.prefix}: ${err.message}`);
    if (!res.headersSent && !res.writableEnded && !res.destroyed) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Something went wrong.');
  });
  return true;
}

/** Whether the web server is up (the pages can be opened) */
export const webListening = () => listening;
export function setWebListening(on) {
  listening = !!on;
}

/** Reads a request's body (at most `limit` bytes; null when it was bigger or broke off) */
export function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        finish(null);
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => finish(Buffer.concat(chunks)));
    req.on('error', () => finish(null));
    req.on('close', () => finish(null)); // (after 'end' this changes nothing; before it, the request broke off)
  });
}
