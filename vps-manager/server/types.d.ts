// The routes were written against Cloudflare D1's types; on the VPS the same API comes from lib/db.ts.
import type { Database, Statement } from "./lib/db";

declare global {
  type D1Database = Database;
  type D1PreparedStatement = Statement;
}

export {};
