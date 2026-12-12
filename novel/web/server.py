"""The old ticket dashboard address (PUBLIC_URL). Everything now lives on the main site (SITE_URL), so this only
redirects old links, including ones in past Discord messages, to the matching page there."""
import re

from aiohttp import web

import config

ROUTES = [
    (re.compile(r"^/guild/(\d+)/ticket/(\d+)"), lambda m: f"/servers/{m[1]}#ticket/{m[2]}"),
    (re.compile(r"^/guild/(\d+)/members/(\d+)"), lambda m: f"/servers/{m[1]}#member/{m[2]}"),
    (re.compile(r"^/guild/(\d+)/members"), lambda m: f"/servers/{m[1]}#members"),
    (re.compile(r"^/guild/(\d+)"), lambda m: f"/servers/{m[1]}#inbox"),
    (re.compile(r"^/support/\d+(/ticket/\d+)?$"), lambda m: m[0]),
]


async def redirect(request: web.Request):
    target = "/tickets"
    for pattern, build in ROUTES:
        if m := pattern.match(request.path):
            target = build(m)
            break
    raise web.HTTPFound(config.SITE_URL + target)


async def start_web(bot) -> web.AppRunner:
    app = web.Application()
    app.router.add_route("GET", "/{tail:.*}", redirect)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    await web.TCPSite(runner, config.WEB_HOST, config.WEB_PORT).start()
    return runner
