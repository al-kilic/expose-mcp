import fs from "node:fs";
import path from "node:path";

export type SqlValue = string | number | null | Uint8Array;

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface PreparedStmt {
  run(...params: SqlValue[]): RunResult;
  get<T = Record<string, unknown>>(...params: SqlValue[]): T | undefined;
  all<T = Record<string, unknown>>(...params: SqlValue[]): T[];
}

export interface DbHandle {
  readonly engine: "node:sqlite" | "sql.js";
  readonly hasFts5: boolean;
  readonly dbPath: string;
  exec(sql: string): void;
  prepare(sql: string): PreparedStmt;
  transaction<T>(fn: () => T): T;
  flush(): void;
  close(): void;
}

interface NodeSqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

async function openNodeSqlite(dbPath: string): Promise<DbHandle> {
  const mod = (await import("node:sqlite")) as unknown as {
    DatabaseSync: new (path: string) => NodeSqliteDatabase;
  };
  const db = new mod.DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  let hasFts5 = false;
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS _fts5_probe USING fts5(x); DROP TABLE _fts5_probe;");
    hasFts5 = true;
  } catch {
    hasFts5 = false;
  }

  let txDepth = 0;

  return {
    engine: "node:sqlite",
    hasFts5,
    dbPath,
    exec(sql: string) {
      db.exec(sql);
    },
    prepare(sql: string): PreparedStmt {
      const stmt = db.prepare(sql);
      return {
        run(...params: SqlValue[]): RunResult {
          const res = stmt.run(...params);
          return {
            changes: Number(res.changes),
            lastInsertRowid: Number(res.lastInsertRowid),
          };
        },
        get<T = Record<string, unknown>>(...params: SqlValue[]): T | undefined {
          return stmt.get(...params) as T | undefined;
        },
        all<T = Record<string, unknown>>(...params: SqlValue[]): T[] {
          return stmt.all(...params) as T[];
        },
      };
    },
    transaction<T>(fn: () => T): T {
      const isOuter = txDepth === 0;
      const savepoint = `sp_${txDepth}`;
      txDepth++;
      if (isOuter) {
        db.exec("BEGIN IMMEDIATE");
      } else {
        db.exec(`SAVEPOINT ${savepoint}`);
      }
      try {
        const result = fn();
        if (isOuter) {
          db.exec("COMMIT");
        } else {
          db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        }
        return result;
      } catch (err) {
        try {
          if (isOuter) {
            db.exec("ROLLBACK");
          } else {
            db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          }
        } catch {
          // ignore secondary rollback failure
        }
        throw err;
      } finally {
        txDepth--;
      }
    },
    flush() {
      // WAL handles persistence automatically
    },
    close() {
      db.close();
    },
  };
}

async function openSqlJs(dbPath: string): Promise<DbHandle> {
  const initSqlJs = (await import("sql.js")).default;
  const SQL = await initSqlJs();
  let initial: Uint8Array | undefined;
  if (fs.existsSync(dbPath)) {
    initial = new Uint8Array(fs.readFileSync(dbPath));
  }
  const db = new SQL.Database(initial);
  db.run("PRAGMA foreign_keys = ON;");

  let hasFts5 = false;
  try {
    db.run("CREATE VIRTUAL TABLE IF NOT EXISTS _fts5_probe USING fts5(x); DROP TABLE _fts5_probe;");
    hasFts5 = true;
  } catch {
    hasFts5 = false;
  }

  let dirty = false;
  let txDepth = 0;

  const persist = () => {
    if (!dirty) return;
    const data = db.export();
    const tmp = `${dbPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(data));
    fs.renameSync(tmp, dbPath);
    dirty = false;
  };

  return {
    engine: "sql.js",
    hasFts5,
    dbPath,
    exec(sql: string) {
      db.exec(sql);
      dirty = true;
      if (txDepth === 0) persist();
    },
    prepare(sql: string): PreparedStmt {
      return {
        run(...params: SqlValue[]): RunResult {
          const stmt = db.prepare(sql);
          try {
            stmt.bind(params);
            stmt.step();
          } finally {
            stmt.free();
          }
          const changes = db.getRowsModified();
          const rowidRes = db.exec("SELECT last_insert_rowid() AS id");
          const lastInsertRowid =
            rowidRes.length > 0 && rowidRes[0].values.length > 0
              ? Number(rowidRes[0].values[0][0])
              : 0;
          dirty = true;
          if (txDepth === 0) persist();
          return { changes, lastInsertRowid };
        },
        get<T = Record<string, unknown>>(...params: SqlValue[]): T | undefined {
          const stmt = db.prepare(sql);
          try {
            stmt.bind(params);
            if (!stmt.step()) return undefined;
            return stmt.getAsObject() as T;
          } finally {
            stmt.free();
          }
        },
        all<T = Record<string, unknown>>(...params: SqlValue[]): T[] {
          const stmt = db.prepare(sql);
          const rows: T[] = [];
          try {
            stmt.bind(params);
            while (stmt.step()) {
              rows.push(stmt.getAsObject() as T);
            }
          } finally {
            stmt.free();
          }
          return rows;
        },
      };
    },
    transaction<T>(fn: () => T): T {
      const isOuter = txDepth === 0;
      const savepoint = `sp_${txDepth}`;
      txDepth++;
      if (isOuter) {
        db.run("BEGIN");
      } else {
        db.run(`SAVEPOINT ${savepoint}`);
      }
      try {
        const res = fn();
        if (isOuter) {
          db.run("COMMIT");
          persist();
        } else {
          db.run(`RELEASE SAVEPOINT ${savepoint}`);
        }
        return res;
      } catch (err) {
        try {
          if (isOuter) {
            db.run("ROLLBACK");
          } else {
            db.run(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          }
        } catch {
          // ignore
        }
        throw err;
      } finally {
        txDepth--;
      }
    },
    flush() {
      persist();
    },
    close() {
      persist();
      db.close();
    },
  };
}

export async function openDatabase(dataDir: string): Promise<DbHandle> {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "library.db");
  const forceSqlJs = process.env.EXPOSE_FORCE_SQLJS === "1";

  if (!forceSqlJs) {
    try {
      return await openNodeSqlite(dbPath);
    } catch {
      // Fall back to sql.js WASM when node:sqlite is unavailable
    }
  }
  return await openSqlJs(dbPath);
}
