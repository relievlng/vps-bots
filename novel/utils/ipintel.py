"""IP lookups for alt detection: VPN, proxy, Tor, hosting, ISP and ASN.

Results are cached in ip_intel so each IP is looked up at most once a week. The Tor exit list comes straight
from the Tor Project. VPN and ISP data comes from proxycheck.io (works without a key at a small daily limit;
set PROXYCHECK_KEY for more). Set IP_LOOKUP=off to turn the outside lookup off completely.
"""
import asyncio
import ipaddress
import logging
import time

import aiohttp

import config
from database.db import db

log = logging.getLogger("ipintel")

TOR_LIST = "https://check.torproject.org/torbulkexitlist"
TOR_REFRESH = 6 * 3600
CACHE_DAYS = 7

_tor: set[str] = set()
_tor_at = 0.0
_tor_lock = asyncio.Lock()
_session: aiohttp.ClientSession | None = None


def _http() -> aiohttp.ClientSession:
    global _session
    if _session is None or _session.closed:
        _session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=6),
                                         headers={"User-Agent": "novel-bot/1.0"})
    return _session


async def close():
    if _session and not _session.closed:
        await _session.close()


def is_public(ip: str | None) -> bool:
    try:
        return bool(ip) and ipaddress.ip_address(ip).is_global
    except ValueError:
        return False


async def _tor_exits() -> set[str]:
    global _tor, _tor_at
    if time.time() - _tor_at < TOR_REFRESH:
        return _tor
    async with _tor_lock:
        if time.time() - _tor_at < TOR_REFRESH:
            return _tor
        try:
            async with _http().get(TOR_LIST) as r:
                if r.status == 200:
                    text = await r.text()
                    _tor = {line.strip() for line in text.splitlines() if line.strip() and not line.startswith("#")}
                    log.info("Loaded %s Tor exit nodes", len(_tor))
        except (aiohttp.ClientError, asyncio.TimeoutError) as e:
            log.warning("Tor exit list unavailable: %s", e)
        _tor_at = time.time()  # on failure, wait for the next refresh instead of retrying every verify
    return _tor


async def _proxycheck(ip: str) -> dict | None:
    params = {"vpn": "1", "asn": "1", "risk": "1"}
    if config.PROXYCHECK_KEY:
        params["key"] = config.PROXYCHECK_KEY
    try:
        async with _http().get(f"https://proxycheck.io/v2/{ip}", params=params) as r:
            data = await r.json(content_type=None)
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as e:
        log.warning("proxycheck lookup failed: %s", e)
        return None
    info = data.get(ip) if isinstance(data, dict) else None
    if not isinstance(info, dict):
        log.warning("proxycheck: %s", (data or {}).get("message", "no data"))
        return None
    kind = (info.get("type") or "").strip()
    risk = info.get("risk")
    return {
        "asn": (info.get("asn") or "")[:20] or None,
        "isp": (info.get("provider") or "")[:120] or None,
        "org": (info.get("organisation") or "")[:120] or None,
        "country": (info.get("isocode") or "")[:2].upper() or None,
        "ip_type": kind.lower()[:20] or None,  # residential, business, wireless, hosting, vpn, tor, ...
        "proxy": info.get("proxy") == "yes",
        "risk": int(risk) if str(risk).isdigit() else None,
        "city": (info.get("city") or "")[:80] or None,
        "region": (info.get("region") or "")[:80] or None,
        "timezone": (info.get("timezone") or "")[:64] or None,
    }


async def lookup(ip: str | None) -> dict:
    """Everything known about an IP. Never raises; returns {} for private or unknown addresses."""
    if not is_public(ip):
        return {}
    try:
        cached = await db.fetchone(
            "SELECT * FROM ip_intel WHERE ip = %s AND checked_at > NOW() - INTERVAL %s DAY", ip, CACHE_DAYS)
        tor = ip in await _tor_exits()
        if cached:
            cached["tor"] = bool(cached["tor"]) or tor
            cached["proxy"] = bool(cached["proxy"])
            return cached
        info = (await _proxycheck(ip) if config.IP_LOOKUP else None) or {}
        info["tor"] = tor
        if tor:
            info["ip_type"] = "tor"
        info.setdefault("proxy", False)
        await db.execute(
            "INSERT INTO ip_intel (ip, asn, isp, org, country, ip_type, proxy, tor, risk, city, region, timezone) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) ON DUPLICATE KEY UPDATE asn = VALUES(asn), "
            "isp = VALUES(isp), org = VALUES(org), country = VALUES(country), ip_type = VALUES(ip_type), "
            "proxy = VALUES(proxy), tor = VALUES(tor), risk = VALUES(risk), city = VALUES(city), "
            "region = VALUES(region), timezone = VALUES(timezone), checked_at = NOW()",
            ip, info.get("asn"), info.get("isp"), info.get("org"), info.get("country"), info.get("ip_type"),
            int(info["proxy"]), int(tor), info.get("risk"), info.get("city"), info.get("region"), info.get("timezone"))
        return info
    except Exception:
        log.exception("IP lookup failed")
        return {}


def place(info: dict) -> str | None:
    """Like "Brisbane, Queensland, AU" from a lookup, or None."""
    parts = [p for p in (info.get("city"), info.get("region"), info.get("country")) if p]
    return ", ".join(dict.fromkeys(parts))[:160] or None


def label(info: dict) -> str | None:
    """Short description for staff, e.g. "VPN · NordVPN (AS212238)"."""
    if not info:
        return None
    kind = "Tor" if info.get("tor") else ("VPN" if info.get("ip_type") == "vpn" else
                                         "Proxy" if info.get("proxy") else (info.get("ip_type") or "").title())
    parts = [p for p in (kind, info.get("isp")) if p]
    return " · ".join(parts) + (f" ({info['asn']})" if info.get("asn") else "") if parts else None
