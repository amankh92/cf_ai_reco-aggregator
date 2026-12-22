import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  browseTable,
  checkReadOnly,
  describeTables,
  isDataTable,
  MAX_CELL_CHARS,
  MAX_QUERY_CHARS,
  runReadOnly,
  sqlErrorMessage,
  toCell,
} from "../src/worker/agent/sql";
import { VideoStore } from "../src/worker/agent/store";
import { nodeRawSql, nodeSql } from "./helpers";

describe("checkReadOnly", () => {
  it.each([
    "SELECT 1",
    "select * from items",
    "  -- my query\n  SELECT 1;",
    "/* note */ WITH x AS (SELECT 1) SELECT * FROM x",
    "EXPLAIN QUERY PLAN SELECT * FROM items",
    "VALUES (1), (2)",
    "SELECT ';' AS semicolon",
    'SELECT "a;b" FROM [we;ird]',
    "SELECT 1; -- trailing comment",
    "SELECT 1;  ;  ",
  ])("accepts %s", (query) => {
    expect(checkReadOnly(query).ok).toBe(true);
  });

  it("drops the trailing semicolon", () => {
    expect(checkReadOnly("SELECT 1;  ")).toEqual({ ok: true, query: "SELECT 1" });
  });

  it.each([
    ["DELETE FROM videos", "read_only"],
    ["insert into items values (1)", "read_only"],
    ["PRAGMA table_info(items)", "read_only"],
    ["ATTACH DATABASE 'x' AS y", "read_only"],
    ["(SELECT 1)", "read_only"],
    ["SELECT 1; DELETE FROM videos", "multiple"],
    ["SELECT 'a;b'; DROP TABLE items", "multiple"],
    ["SELECT 1;/* c */SELECT 2", "multiple"],
    ["   ", "empty"],
    [42, "empty"],
  ])("refuses %s", (query, error) => {
    expect(checkReadOnly(query)).toMatchObject({ ok: false, error });
  });

  it("refuses long queries", () => {
    expect(checkReadOnly(`SELECT ${"1,".repeat(MAX_QUERY_CHARS)}1`)).toMatchObject({ ok: false, error: "too_long" });
  });
});

describe("runReadOnly", () => {
  let db: DatabaseSync;
  let tx: ReturnType<typeof nodeSql>["tx"];
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    tx = nodeSql(db).tx;
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, data BLOB)");
    for (let i = 1; i <= 5; i++) db.prepare("INSERT INTO t (name) VALUES (?)").run(`row ${i}`);
  });
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;

  it("returns columns and rows", () => {
    const r = runReadOnly(nodeRawSql(db), tx, "SELECT id, name, name AS name FROM t WHERE id <= 2");
    expect(r).toEqual({ columns: ["id", "name", "name"], rows: [[1, "row 1", "row 1"], [2, "row 2", "row 2"]], truncated: false });
  });

  it("stops after the row limit", () => {
    const r = runReadOnly(nodeRawSql(db), tx, "SELECT id FROM t", 3);
    expect(r.rows).toHaveLength(3);
    expect(r.truncated).toBe(true);
  });

  it("rolls back a write hidden behind WITH", () => {
    expect(checkReadOnly("WITH x AS (SELECT 1) DELETE FROM t").ok).toBe(true);
    runReadOnly(nodeRawSql(db), tx, "WITH x AS (SELECT 1) DELETE FROM t");
    expect(count()).toBe(5);
  });

  it("rolls back any statement it is given", () => {
    runReadOnly(nodeRawSql(db), tx, "DELETE FROM t RETURNING id");
    runReadOnly(nodeRawSql(db), tx, "DROP TABLE t");
    expect(count()).toBe(5);
  });

  it("passes SQL errors through", () => {
    expect(() => runReadOnly(nodeRawSql(db), tx, "SELECT nope FROM t")).toThrow(/no such column/);
    expect(count()).toBe(5);
  });
});

describe("cells and messages", () => {
  it("shortens long text and labels blobs", () => {
    expect(toCell("x".repeat(MAX_CELL_CHARS + 10))).toBe(`${"x".repeat(MAX_CELL_CHARS)}…`);
    expect(toCell(new Uint8Array(12))).toBe("<blob 12 bytes>");
    expect(toCell(undefined)).toBeNull();
    expect(toCell(7n)).toBe(7);
  });

  it("drops the engine code from SQLite errors", () => {
    expect(sqlErrorMessage(new Error("no such column: titel: SQLITE_ERROR"))).toBe("no such column: titel");
  });
});

describe("app tables", () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    const { sql, tx } = nodeSql(db);
    const store = new VideoStore(sql, tx);
    store.migrate();
    store.insertVideo("AAAAAAAAAAA", "https://youtu.be/AAAAAAAAAAA", null, 1000);
    store.insertVideo("BBBBBBBBBBB", "https://youtu.be/BBBBBBBBBBB", "notes", 2000);
  });

  it("knows only the four app tables", () => {
    expect(isDataTable("videos")).toBe(true);
    expect(isDataTable("chat_turns")).toBe(false);
    expect(isDataTable("videos; DROP TABLE items")).toBe(false);
  });

  it("describes tables with counts and columns", () => {
    const tables = describeTables(nodeRawSql(db));
    expect(tables.map((t) => [t.name, t.rows])).toEqual([["videos", 2], ["items", 0], ["mentions", 0], ["lookups", 0]]);
    expect(tables[0]!.columns[0]).toEqual({ name: "id", type: "TEXT", pk: true });
  });

  it("browses newest rows first, one page at a time", () => {
    const { tx } = nodeSql(db);
    const page = browseTable(nodeRawSql(db), tx, "videos", 0);
    expect(page.total).toBe(2);
    expect(page.rows.map((r) => r[0])).toEqual(["BBBBBBBBBBB", "AAAAAAAAAAA"]);
    expect(browseTable(nodeRawSql(db), tx, "videos", 1).rows.map((r) => r[0])).toEqual(["AAAAAAAAAAA"]);
  });
});

describe("toCsv", () => {
  it("quotes, escapes and guards formulas", async () => {
    const { toCsv } = await import("../src/web/csv");
    const csv = toCsv({
      columns: ["title", "n", "note"],
      rows: [
        ['Say "hi", then go', -3, null],
        ["=HYPERLINK(1)", 2.5, "line\nbreak"],
      ],
      truncated: false,
    });
    expect(csv).toBe('title,n,note\r\n"Say ""hi"", then go",-3,\r\n\'=HYPERLINK(1),2.5,"line\nbreak"');
  });
});
