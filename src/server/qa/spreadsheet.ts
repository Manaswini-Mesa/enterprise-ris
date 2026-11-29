import type { QaReport } from "./reports";

/** XML-escape and drop characters that are invalid in XML 1.0. */
function xml(v: unknown) {
  return String(v ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
const cell = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? `<Cell><Data ss:Type="Number">${v}</Data></Cell>` : `<Cell><Data ss:Type="String">${xml(v)}</Data></Cell>`;

/** SpreadsheetML 2003 (opens in Excel as .xls). */
export function toSpreadsheetML(r: QaReport) {
  const sheet = xml(r.title).slice(0, 31);
  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="h"><Font ss:Bold="1"/></Style></Styles>
<Worksheet ss:Name="${sheet}"><Table>
<Row>${cell(`${r.title} — ${r.from} to ${r.to}`)}</Row>
${r.notes.map((n) => `<Row>${cell(n)}</Row>`).join("\n")}
<Row ss:StyleID="h">${r.columns.map((c) => cell(c.label)).join("")}</Row>
${r.rows.map((row) => `<Row>${r.columns.map((c) => cell(row[c.key])).join("")}</Row>`).join("\n")}
</Table></Worksheet></Workbook>`;
}

