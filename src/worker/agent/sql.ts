import type { DataTableInfo, SqlCell, SqlError, SqlResult } from "../../shared/types";

/** The app tables the Data tab lists and browses. Internal tables (Pi, Agents SDK, limits) stay off the list. */
export const DATA_TABLES = ["videos", "items", "mentions", "lookups"] as const;
export type DataTable = (typeof DATA_TABLES)[number];

export const MAX_QUERY_CHARS = 10_000;
export const MAX_ROWS = 1_000;
export const MAX_CELL_CHARS = 500;
export const PAGE_ROWS = 100;
export const MAX_OFFSET = 1_000_000;

const READ_KEYWORDS = new Set(["SELECT", "WITH", "EXPLAIN", "VALUES"]);

/** The part of Durable Object SqlStorage this module uses: a cursor with column names and array rows. */
export interface RawCursor {
  readonly columnNames: string[];
  raw(): IterableIterator<unknown[]>;
}
export interface RawSql {
  exec(query: string, ...bindings: unknown[]): RawCursor;
}
export type Transaction = <T>(fn: () => T) => T;

export type CheckResult = { ok: true; query: string } | { ok: false; error: SqlError; message: string };

/**
 * Accept one read statement. This check gives a clear early error; the real
 * guarantee is the rolled-back transaction in runReadOnly, because SQLite also
 * allows writes after WITH (`WITH x AS (…) DELETE …`).
 */
export function checkReadOnly(input: unknown): CheckResult {
  if (typeof input !== "string" || !input.trim()) {
    return { ok: false, error: "empty", message: "Write a query first." };
  }
  if (input.length > MAX_QUERY_CHARS) {
    return { ok: false, error: "too_long", message: `Queries can be at most ${MAX_QUERY_CHARS} characters.` };
  }
  const scan = scanStatements(input);
  if (scan.extra) {
    return { ok: false, error: "multiple", message: "Run one statement at a time." };
  }
  const keyword = scan.firstWord.toUpperCase();
  if (!READ_KEYWORDS.has(keyword)) {
    return { ok: false, error: "read_only", message: "Read-only. Use one SELECT, WITH or EXPLAIN statement." };
  }
  return { ok: true, query: input.slice(0, scan.end).trim() };
}

/**
 * Walk the text once, skipping strings, quoted names and comments. Returns the
 * first word, where the first statement ends (its `;` or the end of the text),
 * and whether anything but whitespace and comments follows that `;`.
 */
function scanStatements(text: string): { firstWord: string; end: number; extra: boolean } {
  let firstWord = "";
  let wordDone = false;
  let end = text.length;
  let ended = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "-" && next === "-") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl + 1;
      if (!wordDone && firstWord) wordDone = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 2;
      if (!wordDone && firstWord) wordDone = true;
      continue;
    }
    if (ended) {
      if (!/\s/.test(ch) && ch !== ";") return { firstWord, end, extra: true };
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === close) {
          // A doubled quote is an escaped quote inside the string.
          if (close !== "]" && text[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      i = j + 1;
      wordDone = true;
      continue;
    }
    if (ch === ";") {
      end = i;
      ended = true;
      i++;
      continue;
    }
    if (!wordDone) {
      if (/[A-Za-z_]/.test(ch)) firstWord += ch;
      else if (firstWord || !/\s/.test(ch)) wordDone = true;
    }
    i++;
  }
  return { firstWord, end, extra: false };
}

class Rollback extends Error {}

/**
 * Run a query inside a transaction that always rolls back, so no statement can
 * change the data. Stops reading after `maxRows` rows.
 */
export function runReadOnly(
  sql: RawSql,
  tx: Transaction,
  query: string,
  maxRows = MAX_ROWS,
  bindings: unknown[] = [],
): SqlResult {
  let result: SqlResult | undefined;
  try {
    tx(() => {
      const cursor = sql.exec(query, ...bindings);
      const rows: SqlCell[][] = [];
      let truncated = false;
      for (const row of cursor.raw()) {
        if (rows.length >= maxRows) {
          truncated = true;
          break;
        }
        rows.push(row.map(toCell));
      }
      result = { columns: [...cursor.columnNames], rows, truncated };
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  return result!;
}

/** One cell for JSON: long text is shortened, blobs become a size label. */
export function toCell(value: unknown): SqlCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return `<blob ${(value as ArrayBuffer).byteLength} bytes>`;
  }
  const text = String(value);
  return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
}

/** SQLite's message without the engine's code suffix. */
export function sqlErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/:\s*SQLITE_[A-Z_]+$/, "").slice(0, 300) || "The query failed.";
}

export function isDataTable(name: unknown): name is DataTable {
  return typeof name === "string" && (DATA_TABLES as readonly string[]).includes(name);
}

/** Names, row counts and columns of the app tables. Table names come from the fixed list only. */
export function describeTables(sql: RawSql): DataTableInfo[] {
  return DATA_TABLES.map((name) => {
    const count = sql.exec(`SELECT COUNT(*) FROM "${name}"`).raw().next().value as unknown[] | undefined;
    const columns = [...sql.exec(`PRAGMA table_info("${name}")`).raw()].map((row) => ({
      name: String(row[1]),
      type: String(row[2] ?? ""),
      pk: Number(row[5]) > 0,
    }));
    return { name, rows: Number(count?.[0] ?? 0), columns };
  });
}

/** One page of a table, newest rows first. */
export function browseTable(sql: RawSql, tx: Transaction, name: DataTable, offset: number): SqlResult {
  const count = sql.exec(`SELECT COUNT(*) FROM "${name}"`).raw().next().value as unknown[] | undefined;
  const page = runReadOnly(sql, tx, `SELECT * FROM "${name}" ORDER BY rowid DESC LIMIT ? OFFSET ?`, PAGE_ROWS, [
    PAGE_ROWS,
    offset,
  ]);
  return { ...page, total: Number(count?.[0] ?? 0) };
}
