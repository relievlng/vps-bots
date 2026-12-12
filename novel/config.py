import os

from dotenv import load_dotenv

load_dotenv()


def _req(name: str) -> str:
    value = os.getenv(name)
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


# Branding shown on the website, in DMs and transcripts
BRAND = "Novel"
BRAND_FULL = "Novel Management"
TAGLINE = "Leading Server Management"

DISCORD_TOKEN = _req("DISCORD_TOKEN")
CLIENT_ID = _req("DISCORD_CLIENT_ID")
CLIENT_SECRET = _req("DISCORD_CLIENT_SECRET")

DB_HOST = os.getenv("DB_HOST", "127.0.0.1")
DB_PORT = int(os.getenv("DB_PORT", "3306"))
DB_USER = _req("DB_USER")
DB_PASSWORD = _req("DB_PASSWORD")
DB_NAME = os.getenv("DB_NAME", "discordbot")

WEB_HOST = os.getenv("WEB_HOST", "0.0.0.0")
WEB_PORT = int(os.getenv("WEB_PORT", "8080"))
# Old ticket dashboard address. It only redirects old links to SITE_URL now.
PUBLIC_URL = os.getenv("PUBLIC_URL", f"http://localhost:{WEB_PORT}").rstrip("/")

# Settings website (site/app.py) - a separate process
SITE_HOST = os.getenv("SITE_HOST", "0.0.0.0")
SITE_PORT = int(os.getenv("SITE_PORT", "3000"))
SITE_URL = os.getenv("SITE_URL", f"http://localhost:{SITE_PORT}").rstrip("/")
# Extra hostnames (space or comma-separated) that this site also serves, e.g. staff.logicoce.com.
# Each is accepted as a valid OAuth redirect origin in addition to SITE_URL.
EXTRA_ORIGINS = [h.strip().rstrip("/") for h in os.getenv("EXTRA_ORIGINS", "").replace(",", " ").split() if h.strip()]
# Cookie domain for cross-subdomain session sharing (e.g. ".logicoce.com")
COOKIE_DOMAIN = os.getenv("COOKIE_DOMAIN", "").strip()
# How to find a visitor's real IP (used by alt detection):
#   cloudflare → CF-Connecting-IP header (site behind a Cloudflare Tunnel)
#   true       → first X-Forwarded-For entry (any other reverse proxy)
#   empty      → the connecting address
# Headers are only trusted on connections from this machine (the tunnel / proxy), so they can't be spoofed.
TRUST_PROXY = os.getenv("TRUST_PROXY", "").strip().lower()
if TRUST_PROXY in ("1", "yes"):
    TRUST_PROXY = "true"

# Cloudflare Turnstile bot check on the verify page and logins (leave empty to turn it off)
TURNSTILE_SITE_KEY = os.getenv("TURNSTILE_SITE_KEY", "").strip()
TURNSTILE_SECRET_KEY = os.getenv("TURNSTILE_SECRET_KEY", "").strip()
TURNSTILE = bool(TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY)

# Website holiday theme: auto (Christmas from 1 Dec to 6 Jan), christmas (always) or off
SEASON = os.getenv("SEASON", "auto").strip().lower()

# Private API the bot exposes to the settings site; only ever bound to localhost
INTERNAL_PORT = int(os.getenv("INTERNAL_PORT", "8090"))
INTERNAL_API_KEY = _req("INTERNAL_API_KEY")

# Comma-separated Discord user IDs that can see every guild in the dashboard
OWNER_IDS = {int(x) for x in os.getenv("OWNER_IDS", "").split(",") if x.strip().isdigit()}

# Bot staff (the people running/selling the bot) - can see the Verifications tab with IP addresses.
# Owners are always staff. Server owners who use the bot never see IPs.
BOT_STAFF_IDS = OWNER_IDS | {int(x) for x in os.getenv("BOT_STAFF_IDS", "").split(",") if x.strip().isdigit()}
# Raw IPs, countries and browsers in the verification log are wiped after this many days (0 = keep forever)
IP_RETENTION_DAYS = int(os.getenv("IP_RETENTION_DAYS", "30") or 0)
# VPN / proxy / ISP lookups for verifying IPs (proxycheck.io). The key is optional; "off" disables the lookup.
IP_LOOKUP = os.getenv("IP_LOOKUP", "on").strip().lower() not in ("0", "off", "false", "no")
PROXYCHECK_KEY = os.getenv("PROXYCHECK_KEY", "").strip()

# Outside ban lists for trust scores (utils/banlists.py). SocialGuard is a free, public list of known raiders and
# scammers; only the Discord ID being checked is sent to it. Set SOCIALGUARD=off to stop using it.
SOCIALGUARD = os.getenv("SOCIALGUARD", "on").strip().lower() not in ("0", "off", "false", "no")
# Web verification also asks Discord for the account's email so the same inbox (Gmail dots, +tags) is caught
# across accounts. Only a masked copy and a one-way match key are stored. "off" drops the email permission.
VERIFY_EMAIL = os.getenv("VERIFY_EMAIL", "on").strip().lower() not in ("0", "off", "false", "no")

# Subscriptions (plans and features are in utils/plans.py). New servers get a free Pro trial of this many days
# (0 = no trial). STORE_URL is where people buy a key (your shop); the plan page's buy buttons go there.
# Prices are only shown on the plans page: the amount, and what it's per ("month"). Empty hides a price.
TRIAL_DAYS = int(os.getenv("TRIAL_DAYS", "3") or 0)
STORE_URL = os.getenv("STORE_URL", "").strip()
PRICE_BASIC = os.getenv("PRICE_BASIC", "$5").strip()
PRICE_PRO = os.getenv("PRICE_PRO", "$10").strip()
PRICE_PERIOD = os.getenv("PRICE_PERIOD", "month").strip()

# Optional: sync slash commands instantly to one guild while developing
DEV_GUILD_ID = int(os.getenv("DEV_GUILD_ID")) if os.getenv("DEV_GUILD_ID", "").isdigit() else None

# Kick, Ban, Manage Channels/Roles/Messages, Audit Log, Timeout, send/embed/attach/history/reactions/ext emoji
INVITE_PERMISSIONS = 1099780451542
INVITE_URL = (
    f"https://discord.com/oauth2/authorize?client_id={CLIENT_ID}"
    f"&permissions={INVITE_PERMISSIONS}&scope=bot%20applications.commands"
)

EMBED_COLOR = 0x5865F2
WARN_TIMEOUT_AT = 3   # warnings → 1h timeout
WARN_KICK_AT = 5      # warnings → kick
