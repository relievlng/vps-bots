"""Cloudflare helpers shared by the settings site and the ticket dashboard."""
import ipaddress
import logging

import aiohttp
from aiohttp import web

import config

log = logging.getLogger("cloudflare")
SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify"


def _is_local(addr: str | None) -> bool:
    try:
        return ipaddress.ip_address(addr or "").is_loopback
    except ValueError:
        return False


def client_ip(request: web.Request) -> str:
    """The visitor's real IP. Proxy headers are only believed when the connection comes from this machine
    (cloudflared / a local reverse proxy) - a direct visitor can't fake them."""
    ip = request.remote or ""
    if config.TRUST_PROXY and _is_local(ip):
        if config.TRUST_PROXY == "cloudflare":
            ip = request.headers.get("CF-Connecting-IP", "").strip() or ip
        else:
            ip = request.headers.get("X-Forwarded-For", "").split(",")[0].strip() or ip
    return ip


def client_country(request: web.Request) -> str | None:
    """Two-letter country from Cloudflare (only when the request really came through the tunnel)."""
    if config.TRUST_PROXY == "cloudflare" and _is_local(request.remote):
        cc = request.headers.get("CF-IPCountry", "").strip().upper()
        if len(cc) == 2 and cc not in ("XX", "T1"):
            return cc
    return None


async def turnstile_ok(request: web.Request, token: str | None) -> bool:
    """Validate a Turnstile token server-side. Always True when Turnstile isn't configured."""
    if not config.TURNSTILE:
        return True
    if not token:
        return False
    try:
        async with aiohttp.ClientSession() as http:
            async with http.post(SITEVERIFY, data={
                "secret": config.TURNSTILE_SECRET_KEY, "response": token, "remoteip": client_ip(request),
            }, timeout=aiohttp.ClientTimeout(total=10)) as r:
                result = await r.json()
    except (aiohttp.ClientError, TimeoutError) as e:
        log.warning("Turnstile check failed to reach Cloudflare: %s", e)
        return False
    if not result.get("success"):
        log.info("Turnstile rejected: %s", result.get("error-codes"))
    return bool(result.get("success"))
