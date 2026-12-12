// The panel's database: one SQLite file on the VPS (Node's built-in node:sqlite), behind the small D1-style API the
// routes use (prepare().bind().first() / all() / run(), and batch()). migrations/*.sql run once each at startup.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

type Value = string | number | bigint | null | Uint8Array;
const norm = (v: unknown): Value => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : (v as Value));
const plain = <T>(row: unknown) => ({ ...(row as object) }) as T;

export interface RunResult {
  success: true;
  results: any[];
  meta: { changes: number; last_row_id: number };
}

export class Statement {
  constructor(private db: Database, readonly sql: string, private args: Value[] = []) {}

  bind(...args: unknown[]) {
    return new Statement(this.db, this.sql, args.map(norm));
  }

  private stmt(): StatementSync {
    return this.db.compiled(this.sql);
  }

  async first<T = any>(column?: string): Promise<T | null> {
    const row = this.stmt().get(...this.args) as Record<string, any> | undefined;
    if (!row) return null;
    return column ? (row[column] ?? null) : plain<T>(row);
  }

  async all<T = any>(): Promise<{ results: T[]; success: true }> {
    return { results: this.stmt().all(...this.args).map((r) => plain<T>(r)), success: true };
  }

  async run(): Promise<RunResult> {
    return this.runSync();
  }

  runSync(): RunResult {
    const s = this.stmt();
    if (s.columns().length) return { success: true, results: s.all(...this.args).map((r) => plain(r)), meta: { changes: 0, last_row_id: 0 } };
    const r = s.run(...this.args);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export class Database {
  private db: DatabaseSync;
  private cache = new Map<string, StatementSync>();

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  }

  compiled(sql: string) {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      if (this.cache.size > 500) this.cache.clear();
      this.cache.set(sql, s);
    }
    return s;
  }

  prepare(sql: string) {
    return new Statement(this, sql);
  }

  /** Runs the statements in one transaction; SELECTs give { results }, like D1. */
  async batch(statements: Statement[]): Promise<RunResult[]> {
    this.db.exec("BEGIN");
    try {
      const out = statements.map((s) => s.runSync());
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async exec(sql: string) {
    this.db.exec(sql);
  }

  /** Applies migrations/NNNN_name.sql files that haven't run yet, in order. */
  migrate(dir: string) {
    this.db.exec("CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    const done = new Set((this.db.prepare("SELECT name FROM _migrations").all() as { name: string }[]).map((r) => r.name));
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      this.db.exec("BEGIN");
      try {
        this.db.exec(fs.readFileSync(path.join(dir, name), "utf8"));
        this.db.prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)").run(name, Date.now());
        this.db.exec("COMMIT");
        console.log(`database: applied ${name}`);
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw new Error(`migration ${name} failed: ${(e as Error).message}`);
      }
    }
  }
}
