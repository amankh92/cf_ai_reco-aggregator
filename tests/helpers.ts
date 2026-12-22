import type { DatabaseSync } from "node:sqlite";
import type { Sql } from "../src/worker/agent/store";
import type { RawSql } from "../src/worker/agent/sql";

/** Adapter: node:sqlite behind the same interface as Durable Object SqlStorage. */
export function nodeSql(db: DatabaseSync): { sql: Sql; tx: <T>(fn: () => T) => T } {
  const sql: Sql = {
    exec<T>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const isRead = /^\s*(SELECT|WITH)/i.test(query);
      const rows = (isRead ? stmt.all(...(bindings as never[])) : (stmt.run(...(bindings as never[])), [])) as T[];
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
          return rows[0]!;
        },
      };
    },
  };
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  return { sql, tx };
}


/** Adapter: node:sqlite behind the cursor shape (column names, array rows) the Data tab uses. */
export function nodeRawSql(db: DatabaseSync): RawSql {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      stmt.setReturnArrays(true);
      const columnNames = stmt.columns().map((c) => c.name);
      let iterator: IterableIterator<unknown[]> | undefined;
      const raw = () => (iterator ??= stmt.iterate(...(bindings as never[])) as unknown as IterableIterator<unknown[]>);
      return { columnNames, raw };
    },
  };
}
