import { AlertTriangle, Terminal } from "lucide-react";
import { BASE } from "../lib/api";
import { Code, CopyButton, LogoMark } from "../components/ui";

const ERRORS: Record<string, string> = {
  denied: "That Discord account isn't on the VPS Manager team. Ask an owner to add your Discord user ID on the Team page, then log in again.",
  state: "The login link expired. Try again.",
  discord: "Discord didn't accept the login. Try again.",
  cancelled: "Login was cancelled.",
  discord_not_configured: "Discord login isn't set up yet: the 048 bot's client ID and secret go in the panel's .env on the VPS.",
};

/** Discord's logo */
function DiscordLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
      <path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z" />
    </svg>
  );
}

/** The way in: Discord login through the 048 bot's app. Only people on the panel's Team get past it. */
export function Login({ denied }: { denied?: string | null }) {
  const params = new URLSearchParams(location.search);
  const error = denied !== undefined ? "denied" : params.get("error");
  const deniedId = denied !== undefined ? denied : params.get("id");
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  const isDenied = error === "denied";
  return (
    <main className="flex min-h-screen flex-col items-center justify-center px-5 py-14">
      {/* One narrow column on plain black. Everything in it starts on the same left edge. */}
      <div className="route-in w-full max-w-[360px]">
        <LogoMark size={40} />
        <h1 className="mt-6 text-[24px] font-semibold leading-tight tracking-tight">{isDenied ? "Access denied" : "Sign in to VPS Manager"}</h1>
        <p className="mt-1 text-[14.5px] text-dim">winksleftnut.men</p>

        {error && (
          <div className="mt-6 flex gap-2.5 rounded-xl border border-bad/30 bg-bad/[0.06] p-3.5 text-sm">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#f87171]" />
            <div className="min-w-0 flex-1 text-pretty text-fg/90">
              {ERRORS[error] || "Login failed."}
              {/* The ID gets its own line under a small label. Beside "Your ID:" the row filled this narrow box to the
                  pixel, so the button growing to "Copied" would have wrapped it and shifted the page for a moment. */}
              {isDenied && deniedId && (
                <div className="mt-3">
                  <div className="text-[12.5px] text-faint">Your ID</div>
                  <div className="flex flex-wrap items-center gap-1"><Code>{deniedId}</Code><CopyButton text={deniedId} /></div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* "scale" is in the transition list because Tailwind 4 writes active:scale-[…] as the CSS scale property, not transform */}
        <a href={isDenied ? `${BASE}auth/login?switch=1` : `${BASE}auth/login`} className="btn-primary mt-7 flex h-11 w-full items-center justify-center gap-2.5 rounded-lg text-[14px] font-medium transition-[background-color,scale] duration-150 active:scale-[0.99]">
          <DiscordLogo className="size-5" />
          {isDenied ? "Use another Discord account" : "Continue with Discord"}
        </a>
        <p className="mt-5 text-[13px] leading-relaxed text-faint">
          Only the VPS Manager team can sign in.<br />
          Login goes through the 048 bot on Discord.
        </p>
        {local && (
          <a href={`${BASE}auth/dev`} className="mt-4 flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-line-2 bg-white/[0.03] text-[13px] text-dim transition-colors hover:bg-white/[0.07] hover:text-fg">
            <Terminal className="size-3.5" /> Local test login
          </a>
        )}
      </div>
    </main>
  );
}
