import type { SqlCell, SqlResult } from "../shared/types";

/** CSV with quoting. Text that a spreadsheet would run as a formula gets a leading quote. */
export function toCsv(result: SqlResult): string {
  const field = (cell: SqlCell): string => {
    if (cell === null) return "";
    let text = String(cell);
    if (typeof cell === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [result.columns.map(field), ...result.rows.map((row) => row.map(field))].map((r) => r.join(",")).join("\r\n");
}
