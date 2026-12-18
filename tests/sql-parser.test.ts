import { describe, expect, it } from "bun:test";

import { getParserForPath, parseDocument } from "../packages/indexer/src/parsers";
import { maskSqlNonCode, parseSql, SqlParser } from "../packages/indexer/src/parsers/sql-parser";

const symbols = (source: string) =>
  parseSql(source).definedSymbols.map(
    (s) => `${s.symbolType} ${s.name} ${s.startLine}-${s.endLine}`,
  );

describe("SqlParser", () => {
  it("is picked for .sql files", async () => {
    expect(getParserForPath("db/schema.sql")).toBeInstanceOf(SqlParser);
    const parsed = await parseDocument({
      relativePath: "db/schema.sql",
      absolutePath: "/x/db/schema.sql",
      content: "CREATE TABLE users (id int);\n",
      targetTokens: 400,
      overlapTokens: 0,
    });
    expect(parsed.parser).toBe("sql");
    expect(parsed.language).toBe("sql");
    expect(parsed.definedSymbols.map((s) => s.name)).toEqual(["users"]);
  });

  it("finds Postgres tables, indexes, functions and views, and keeps other lines", () => {
    const source = [
      "-- schema", // 1
      "CREATE TABLE IF NOT EXISTS public.orders (", // 2
      "  id serial PRIMARY KEY,", // 3
      "  note text DEFAULT 'a;b CREATE TABLE fake (x int)'", // 4
      ");", // 5
      "", // 6
      "CREATE UNIQUE INDEX idx_orders_note ON orders (note);", // 7
      "", // 8
      "INSERT INTO orders (note) VALUES ('x');", // 9
      "", // 10
      "CREATE OR REPLACE FUNCTION get_total(p_id int) RETURNS numeric AS $$", // 11
      "BEGIN", // 12
      "  IF p_id IS NULL THEN RETURN 0; END IF;", // 13
      "  RETURN 1;", // 14
      "END;", // 15
      "$$ LANGUAGE plpgsql;", // 16
      "", // 17
      "ALTER TABLE orders ADD COLUMN y int;", // 18
      "CREATE MATERIALIZED VIEW v_orders AS SELECT * FROM orders;", // 19
    ].join("\n");
    expect(symbols(source)).toEqual([
      "table public.orders 2-5",
      "index idx_orders_note 7-7",
      "function get_total 11-16",
      "view v_orders 19-19",
    ]);
    const chunks = parseSql(source).chunks;
    const plain = chunks.filter((chunk) => !chunk.symbolName);
    expect(plain.map((chunk) => [chunk.metadata?.startLine, chunk.metadata?.endLine])).toEqual([
      [1, 1],
      [9, 9],
      [18, 18],
    ]);
    // Chunks come in file order with their own line numbers.
    const starts = chunks.map((chunk) => Number(chunk.metadata?.startLine));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it("ends T-SQL routines at GO and MySQL ones at the custom delimiter", () => {
    const source = [
      "CREATE PROCEDURE [dbo].[ArchiveOldOrders]", // 1
      "  @days int", // 2
      "AS", // 3
      "BEGIN", // 4
      "  BEGIN TRAN;", // 5
      "  DELETE FROM dbo.Orders WHERE Created < GETDATE();", // 6
      "  IF @@ERROR <> 0 BEGIN ROLLBACK; RETURN; END", // 7
      "  COMMIT;", // 8
      "END", // 9
      "GO", // 10
      "CREATE OR ALTER TRIGGER trg_orders ON dbo.Orders AFTER INSERT AS", // 11
      "BEGIN", // 12
      "  SET NOCOUNT ON;", // 13
      "END", // 14
      "GO", // 15
      "DELIMITER $$", // 16
      "CREATE PROCEDURE `shop`.`add_item`(IN n INT)", // 17
      "BEGIN", // 18
      "  INSERT INTO items VALUES (n);", // 19
      "END$$", // 20
      "DELIMITER ;", // 21
    ].join("\n");
    expect(symbols(source)).toEqual([
      "procedure dbo.ArchiveOldOrders 1-9",
      "trigger trg_orders 11-14",
      "procedure shop.add_item 17-20",
    ]);
  });

  it("ends a BEGIN ... END routine at the semicolon after its END", () => {
    const source = [
      "CREATE FUNCTION f() RETURNS int", // 1
      "BEGIN", // 2
      "  DECLARE x int;", // 3
      "  SET x = CASE WHEN 1 = 1 THEN 1 ELSE 2 END;", // 4
      "  RETURN x;", // 5
      "END;", // 6
      "CREATE TABLE after_f (id int);", // 7
    ].join("\n");
    expect(symbols(source)).toEqual(["function f 1-6", "table after_f 7-7"]);
  });

  it("does not take a transaction's BEGIN for a routine body", () => {
    const source = [
      "CREATE FUNCTION add_one(x int) RETURNS int AS $$ SELECT x + 1 $$ LANGUAGE sql;", // 1
      "BEGIN;", // 2
      "INSERT INTO t VALUES (1);", // 3
      "COMMIT;", // 4
    ].join("\n");
    expect(symbols(source)).toEqual(["function add_one 1-1"]);
  });

  it("reads headers that wrap or have comments between their words", () => {
    const source = [
      "CREATE TABLE", // 1
      "  billing.invoices (", // 2
      "  id int", // 3
      ");", // 4
      "CREATE /* audit */ VIEW -- recent", // 5
      "  recent_invoices AS SELECT * FROM billing.invoices;", // 6
    ].join("\n");
    expect(symbols(source)).toEqual(["table billing.invoices 1-4", "view recent_invoices 5-6"]);
  });

  it("keeps a CREATE inside a routine body in that routine", () => {
    const source = [
      "CREATE PROCEDURE dbo.Rebuild AS", // 1
      "BEGIN", // 2
      "  CREATE TABLE #work (id int);", // 3
      "  INSERT INTO #work SELECT id FROM dbo.Orders;", // 4
      "  DROP TABLE #work;", // 5
      "END", // 6
      "", // 7
      "CREATE PROCEDURE dbo.Next AS", // 8
      "BEGIN", // 9
      "  SELECT 1;", // 10
      "END", // 11
    ].join("\n");
    expect(symbols(source)).toEqual(["procedure dbo.Rebuild 1-6", "procedure dbo.Next 8-11"]);
  });

  it("ends a statement without a semicolon at the next CREATE", () => {
    const source = ["CREATE TABLE a (id int)", "CREATE TABLE b (id int);"].join("\n");
    expect(symbols(source)).toEqual(["table a 1-1", "table b 2-2"]);
  });

  it("honours backslash escapes in MySQL files only", () => {
    const mysql = [
      "INSERT INTO `notes` VALUES ('it\\'s", // 1
      "CREATE TABLE fake (id int)');", // 2
      "CREATE TABLE `real_one` (id int);", // 3
    ].join("\n");
    expect(symbols(mysql)).toEqual(["table real_one 3-3"]);
    const postgres = [
      "INSERT INTO paths VALUES ('C:\\');",
      "CREATE TABLE after_path (id int);",
    ].join("\n");
    expect(symbols(postgres)).toEqual(["table after_path 2-2"]);
  });

  it("ignores CREATE inside comments and strings", () => {
    const source = [
      "/* CREATE TABLE hidden (id int); */",
      "-- CREATE VIEW hidden_view AS SELECT 1;",
      "SELECT 'CREATE TABLE nope (id int)';",
    ].join("\n");
    expect(symbols(source)).toEqual([]);
    expect(parseSql(source).chunks.length).toBe(1);
  });

  it("masks comments and strings without moving lines", () => {
    const source = "a -- x\n'b\nc' $$d;$$ e";
    const masked = maskSqlNonCode(source);
    expect(masked.length).toBe(source.length);
    expect(masked.split("\n").length).toBe(source.split("\n").length);
    expect(masked).not.toContain("x");
    expect(masked).not.toContain("d;");
  });

  it("keeps a T-SQL routine without BEGIN, or with TRY ... CATCH, whole up to GO", () => {
    const source = [
      "CREATE PROCEDURE dbo.Report AS", // 1
      "SELECT 1;", // 2
      "SELECT 2;", // 3
      "GO", // 4
      "CREATE PROCEDURE dbo.Safe AS", // 5
      "BEGIN TRY", // 6
      "  SELECT 1;", // 7
      "END TRY", // 8
      "BEGIN CATCH", // 9
      "  SELECT 2;", // 10
      "END CATCH", // 11
      "GO", // 12
    ].join("\n");
    expect(symbols(source)).toEqual(["procedure dbo.Report 1-3", "procedure dbo.Safe 5-11"]);
  });

  it("does not let an apostrophe in a double-quoted span hide later statements", () => {
    const source = [
      'CREATE TABLE "O\'Reilly" (id int);',
      `INSERT INTO notes VALUES ("it's");`,
      "CREATE TABLE inventory (id int);",
    ].join("\n");
    expect(symbols(source)).toEqual(["table O'Reilly 1-1", "table inventory 3-3"]);
  });

  it("does not switch to MySQL escapes for a backtick in a comment or string", () => {
    const source = [
      "-- copied from `orders`",
      "INSERT INTO notes VALUES ('`x`', \"a`b\");",
      "INSERT INTO paths VALUES ('C:\\');",
      "CREATE TABLE inventory (id int);",
    ].join("\n");
    expect(symbols(source)).toEqual(["table inventory 4-4"]);
  });

  it("honours a backslash-escaped double quote in a MySQL file", () => {
    const source = [
      "DELIMITER ;", // 1
      'INSERT INTO notes VALUES ("a\\"b\'c");', // 2
      "CREATE TABLE inventory (id int);", // 3
    ].join("\n");
    expect(symbols(source)).toEqual(["table inventory 3-3"]);
  });

  it("does not end a routine at a quoted name that reads END", () => {
    const source = [
      "CREATE PROCEDURE p()", // 1
      "BEGIN", // 2
      '  SELECT "END", [END] FROM t;', // 3
      "  SELECT 2;", // 4
      "END;", // 5
    ].join("\n");
    expect(symbols(source)).toEqual(["procedure p 1-5"]);
  });

  it("never throws on unbalanced input", () => {
    expect(() => parseSql("CREATE FUNCTION broken() AS $$ BEGIN\n")).not.toThrow();
    expect(() => parseSql("'unterminated\nCREATE TABLE t (")).not.toThrow();
    expect(() => parseSql("")).not.toThrow();
  });
});
