// Settings come from .env in the control-panel folder (see .env.example); DB is the SQLite database.
export interface Env {
  DB: D1Database;

  APP_NAME?: string;
  /** The panel's public address, https://winksleftnut.men (Discord login, alert links and GitHub webhooks use it) */
  PUBLIC_URL: string;
  DISCORD_CLIENT_ID: string;
  DISCORD_CLIENT_SECRET: string;
  /** Discord user IDs that are always owners, comma-separated */
  OWNER_IDS?: string;
  GITHUB_TOKEN?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  /** Lets http://localhost log in as a local owner without Discord. Only for testing on the VPS itself. */
  DEV_LOGIN?: string;
  /** Novel's folder, for its shared login and top bar (default: ../Bot next to the panel) */
  NOVEL_DIR?: string;
}

/** The panel is served at the root of its own site, PUBLIC_URL (winksleftnut.men) */
export const BASE = "";

/**
 * Where it used to live: under /control on Novel's website (panel.logicoce.com/control; control.logicoce.com before that).
 * Pages there forward to PUBLIC_URL. Only what other programs call keeps answering there (see KEEP_ON_OLD in main.ts).
 */
export const OLD_BASE = "/control";

export type Role = "owner" | "admin" | "viewer";

export interface User {
  id: string;
  username: string;
  avatar: string | null;
  role: Role;
}

export type AppEnv = { Bindings: Env; Variables: { user: User; sessionId: string } };

export const VERSION = "2.0.0";
