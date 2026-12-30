import { createHash } from "node:crypto";
import { buildZip } from "./zip.js";
import type {
  GenerateDocxInput,
  GenerateDocxResult,
  GenerateXlsxInput,
  GenerateXlsxResult,
  TableSpec,
} from "../types.js";

function xmlEscape(val: unknown): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function safeFilename(raw: string | undefined, fallback: string, ext: string): string {
  const base = (raw || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const finalBase = base || fallback;
  return finalBase.endsWith(ext) ? finalBase : `${finalBase}${ext}`;
}

function colIndexToLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sanitizeSheetName(raw: string, fallbackIdx: number): string {
  const cleaned = String(raw || `Sheet${fallbackIdx}`)
    .replace(/[\\/?*[\]:]/g, " ")
    .trim()
    .slice(0, 31);
  return cleaned || `Sheet${fallbackIdx}`;
}

export function generateXlsxWorkbook(input: GenerateXlsxInput): GenerateXlsxResult {
  if (!Array.isArray(input.sheets) || input.sheets.length === 0) {
    throw new Error("sheets must contain at least one worksheet.");
  }

  const sheetCount = input.sheets.length;
  let totalRows = 0;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${input.sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join("\n  ")}
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${input.sheets
      .map(
        (s, i) =>
          `<sheet name="${xmlEscape(sanitizeSheetName(s.name, i + 1))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
      )
      .join("\n    ")}
  </sheets>
</workbook>`;

  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${input.sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
    )
    .join("\n  ")}
  <Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  // Minimal styles: style 0 = default, style 1 = bold header on light blue fill
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/></patternFill></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
  </cellXfs>
</styleSheet>`;

  const zipEntries: Array<{ name: string; content: string }> = [
    { name: "[Content_Types].xml", content: contentTypes },
    { name: "_rels/.rels", content: rootRels },
    { name: "xl/workbook.xml", content: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", content: wbRels },
    { name: "xl/styles.xml", content: stylesXml },
  ];

  input.sheets.forEach((sheet, sIdx) => {
    const headers = Array.isArray(sheet.headers) ? sheet.headers : [];
    const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
    totalRows += rows.length;
    const cols = Math.max(headers.length, ...rows.map((r) => r.length), 0);

    const rowXmlParts: string[] = [];
    // Header row (row 1)
    if (headers.length > 0) {
      const cells = headers.map((h, ci) => {
        const ref = `${colIndexToLetter(ci)}1`;
        return `<c r="${ref}" t="inlineStr" s="1"><is><t xml:space="preserve">${xmlEscape(h)}</t></is></c>`;
      });
      rowXmlParts.push(`<row r="1">${cells.join("")}</row>`);
    }

    const dataStartRow = headers.length > 0 ? 2 : 1;
    const numericCols = new Array<boolean>(cols).fill(rows.length > 0);
    rows.forEach((row, ri) => {
      const excelRow = dataStartRow + ri;
      const cells: string[] = [];
      for (let ci = 0; ci < cols; ci++) {
        const val = row[ci];
        const ref = `${colIndexToLetter(ci)}${excelRow}`;
        if (typeof val === "number" && Number.isFinite(val)) {
          cells.push(`<c r="${ref}"><v>${val}</v></c>`);
        } else if (typeof val === "boolean") {
          numericCols[ci] = false;
          cells.push(`<c r="${ref}" t="b"><v>${val ? 1 : 0}</v></c>`);
        } else if (val === null || val === undefined || val === "") {
          numericCols[ci] = false;
        } else {
          numericCols[ci] = false;
          cells.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(val)}</t></is></c>`);
        }
      }
      rowXmlParts.push(`<row r="${excelRow}">${cells.join("")}</row>`);
    });

    if (sheet.includeTotalsRow && rows.length > 0 && cols > 0) {
      const totalsRow = dataStartRow + rows.length;
      const cells: string[] = [];
      let labelPlaced = false;
      for (let ci = 0; ci < cols; ci++) {
        const letter = colIndexToLetter(ci);
        const ref = `${letter}${totalsRow}`;
        if (numericCols[ci]) {
          cells.push(`<c r="${ref}" s="1"><f>SUM(${letter}${dataStartRow}:${letter}${totalsRow - 1})</f></c>`);
        } else if (!labelPlaced && ci === 0) {
          labelPlaced = true;
          cells.push(`<c r="${ref}" t="inlineStr" s="1"><is><t>Total</t></is></c>`);
        }
      }
      if (cells.length > 0) {
        rowXmlParts.push(`<row r="${totalsRow}">${cells.join("")}</row>`);
      }
    }

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    ${rowXmlParts.join("\n    ")}
  </sheetData>
</worksheet>`;
    zipEntries.push({ name: `xl/worksheets/sheet${sIdx + 1}.xml`, content: sheetXml });
  });

  const buffer = buildZip(zipEntries);
  const base64 = buffer.toString("base64");
  const mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" as const;
  return {
    format: "xlsx",
    filename: safeFilename(input.filename, "workbook", ".xlsx"),
    mimeType,
    sheetCount,
    totalRows,
    byteLength: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    base64,
    dataUri: `data:${mimeType};base64,${base64}`,
  };
}

function docxParagraph(text: string, style?: "Heading1" | "Heading2" | "Heading3"): string {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : "";
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}

function docxTable(table: TableSpec): string {
  const cols = Math.max(table.headers.length, ...table.rows.map((r) => r.length), 0);
  if (cols === 0) return "";
  const buildRow = (cells: string[], isHeader: boolean) =>
    `<w:tr>${cells
      .map(
        (c) =>
          `<w:tc><w:tcPr>${isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="0F172A"/>' : ""}</w:tcPr>` +
          `<w:p><w:r>${isHeader ? '<w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>' : ""}` +
          `<w:t xml:space="preserve">${xmlEscape(c)}</w:t></w:r></w:p></w:tc>`
      )
      .join("")}</w:tr>`;

  const hdr = buildRow(Array.from({ length: cols }, (_, i) => String(table.headers[i] ?? "")), true);
  const body = table.rows
    .map((r) => buildRow(Array.from({ length: cols }, (_, i) => (r[i] === null || r[i] === undefined ? "" : String(r[i]))), false))
    .join("");
  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:color="CBD5E1"/></w:tblBorders></w:tblPr>${hdr}${body}</w:tbl>`;
}

export function generateDocxDocument(input: GenerateDocxInput): GenerateDocxResult {
  const markdown = String(input.markdown ?? "");
  if (!markdown.trim() && !(input.tables && input.tables.length) && !input.title) {
    throw new Error("Provide markdown content, title, or tables to generate a DOCX.");
  }

  const bodyParts: string[] = [];
  let paragraphCount = 0;
  let tableCount = 0;

  if (input.title) {
    bodyParts.push(docxParagraph(input.title, "Heading1"));
    paragraphCount += 1;
  }
  if (input.subtitle) {
    bodyParts.push(docxParagraph(input.subtitle));
    paragraphCount += 1;
  }

  const lines = markdown.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("|") && trimmed.includes("|", 1)) {
      const tblLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        tblLines.push(lines[i].trim());
        i += 1;
      }
      const parsedRows = tblLines
        .filter((l) => !/^\|[\s:|-]+\|$/.test(l))
        .map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      if (parsedRows.length >= 1) {
        bodyParts.push(docxTable({ headers: parsedRows[0], rows: parsedRows.slice(1) }));
        tableCount += 1;
      }
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,3})\s+(.*)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      const style = lvl === 1 ? "Heading1" : lvl === 2 ? "Heading2" : "Heading3";
      bodyParts.push(docxParagraph(hMatch[2], style));
      paragraphCount += 1;
      i += 1;
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      bodyParts.push(docxParagraph(`• ${trimmed.replace(/^[-*+]\s+/, "")}`));
      paragraphCount += 1;
      i += 1;
      continue;
    }

    const plain = trimmed.replace(/\*\*(.*?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
    bodyParts.push(docxParagraph(plain));
    paragraphCount += 1;
    i += 1;
  }

  for (const tbl of input.tables || []) {
    if (tbl.title) {
      bodyParts.push(docxParagraph(tbl.title, "Heading2"));
      paragraphCount += 1;
    }
    bodyParts.push(docxTable(tbl));
    tableCount += 1;
  }

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
</w:styles>`;

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyParts.join("\n    ")}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`;

  const buffer = buildZip([
    { name: "[Content_Types].xml", content: contentTypes },
    { name: "_rels/.rels", content: rootRels },
    { name: "word/_rels/document.xml.rels", content: docRels },
    { name: "word/styles.xml", content: stylesXml },
    { name: "word/document.xml", content: docXml },
  ]);

  const base64 = buffer.toString("base64");
  const mimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const;
  return {
    format: "docx",
    filename: safeFilename(input.filename || input.title, "document", ".docx"),
    mimeType,
    paragraphCount,
    tableCount,
    byteLength: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    base64,
    dataUri: `data:${mimeType};base64,${base64}`,
  };
}
