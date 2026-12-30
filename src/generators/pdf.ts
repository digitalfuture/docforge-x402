import { createHash } from "node:crypto";
import zlib from "node:zlib";
import type {
  GenerateInvoiceInput,
  GenerateInvoiceResult,
  GeneratePdfInput,
  GeneratePdfResult,
  InvoiceLineItemOutput,
  TableSpec,
} from "../types.js";

const PAGE_DIMS = {
  A4: { width: 595.28, height: 841.89 },
  Letter: { width: 612, height: 792 },
};

const MARGIN_X = 48;
const MARGIN_TOP = 54;
const MARGIN_BOTTOM = 54;

function sanitizePdfText(input: string): string {
  return String(input ?? "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u00A0/g, " ")
    .replace(/[^\x20-\x7E]/g, (ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0xA1 && code <= 0xFF ? ch : "?";
    });
}

function pdfEscape(text: string): string {
  return sanitizePdfText(text)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function wrapText(text: string, maxWidthPt: number, fontSize: number, avgCharFactor = 0.52): string[] {
  const safe = sanitizePdfText(text);
  const maxChars = Math.max(8, Math.floor(maxWidthPt / (fontSize * avgCharFactor)));
  const out: string[] = [];
  for (const rawLine of safe.split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd();
    if (!trimmed) {
      out.push("");
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = "";
    for (const word of words) {
      if (!current) {
        if (word.length <= maxChars) current = word;
        else {
          for (let i = 0; i < word.length; i += maxChars) out.push(word.slice(i, i + maxChars));
        }
      } else if (current.length + 1 + word.length <= maxChars) {
        current += " " + word;
      } else {
        out.push(current);
        if (word.length <= maxChars) current = word;
        else {
          for (let i = 0; i < word.length; i += maxChars) {
            const slice = word.slice(i, i + maxChars);
            if (i + maxChars < word.length) out.push(slice);
            else current = slice;
          }
        }
      }
    }
    if (current) out.push(current);
  }
  return out;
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

class PdfDocBuilder {
  readonly width: number;
  readonly height: number;
  readonly contentWidth: number;
  readonly pages: string[][] = [[]];
  y: number;
  readonly footer?: string;
  readonly showPageNumbers: boolean;

  constructor(pageSize: "A4" | "Letter" = "A4", opts: { footer?: string; showPageNumbers?: boolean } = {}) {
    const dims = PAGE_DIMS[pageSize] || PAGE_DIMS.A4;
    this.width = dims.width;
    this.height = dims.height;
    this.contentWidth = this.width - MARGIN_X * 2;
    this.y = this.height - MARGIN_TOP;
    this.footer = opts.footer;
    this.showPageNumbers = opts.showPageNumbers ?? true;
  }

  private current(): string[] {
    return this.pages[this.pages.length - 1];
  }

  newPage(): void {
    this.pages.push([]);
    this.y = this.height - MARGIN_TOP;
  }

  ensureSpace(neededPt: number): void {
    if (this.y - neededPt < MARGIN_BOTTOM) {
      this.newPage();
    }
  }

  drawText(x: number, y: number, text: string, size = 10, font: "F1" | "F2" | "F3" = "F1", rgb = "0.1 0.12 0.16"): void {
    this.current().push(
      `BT /${font} ${size.toFixed(1)} Tf ${rgb} rg 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${pdfEscape(text)}) Tj ET`
    );
  }

  drawLine(x1: number, y1: number, x2: number, y2: number, width = 0.6, rgb = "0.78 0.82 0.88"): void {
    this.current().push(
      `q ${width.toFixed(2)} w ${rgb} RG ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S Q`
    );
  }

  drawRect(x: number, y: number, w: number, h: number, fillRgb?: string, strokeRgb?: string, lineWidth = 0.6): void {
    const op = fillRgb && strokeRgb ? "B" : fillRgb ? "f" : "S";
    const parts = ["q", `${lineWidth.toFixed(2)} w`];
    if (fillRgb) parts.push(`${fillRgb} rg`);
    if (strokeRgb) parts.push(`${strokeRgb} RG`);
    parts.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${op} Q`);
    this.current().push(parts.join(" "));
  }

  addParagraph(text: string, opts: { size?: number; font?: "F1" | "F2" | "F3"; rgb?: string; lineHeight?: number; spaceAfter?: number; indent?: number } = {}): void {
    const size = opts.size ?? 10;
    const font = opts.font ?? "F1";
    const rgb = opts.rgb ?? "0.12 0.15 0.2";
    const lineHeight = opts.lineHeight ?? size * 1.45;
    const indent = opts.indent ?? 0;
    const factor = font === "F3" ? 0.6 : font === "F2" ? 0.56 : 0.52;
    const lines = wrapText(text, this.contentWidth - indent, size, factor);
    for (const line of lines) {
      this.ensureSpace(lineHeight);
      if (line) this.drawText(MARGIN_X + indent, this.y - size, line, size, font, rgb);
      this.y -= lineHeight;
    }
    this.y -= opts.spaceAfter ?? 4;
  }

  addTable(table: TableSpec): void {
    const cols = Math.max(
      table.headers.length,
      ...table.rows.map((r) => r.length),
      0
    );
    if (cols === 0) return;

    if (table.title) {
      this.ensureSpace(24);
      this.addParagraph(table.title, { size: 11, font: "F2", spaceAfter: 4 });
    }

    const colWidth = this.contentWidth / cols;
    const padX = 6;
    const padY = 5;
    const fontSize = 8.5;
    const lineH = 11.5;

    const drawRow = (cells: string[], isHeader: boolean, rowIdx: number) => {
      const wrapped = Array.from({ length: cols }, (_, ci) =>
        wrapText(cells[ci] ?? "", colWidth - padX * 2, fontSize, isHeader ? 0.56 : 0.52)
      );
      const maxLines = Math.max(1, ...wrapped.map((w) => w.length));
      const rowH = maxLines * lineH + padY * 2;
      this.ensureSpace(rowH);

      const topY = this.y;
      const bottomY = topY - rowH;
      const fill = isHeader ? "0.09 0.14 0.23" : rowIdx % 2 === 1 ? "0.95 0.97 0.99" : "1 1 1";
      this.drawRect(MARGIN_X, bottomY, this.contentWidth, rowH, fill, "0.78 0.82 0.88", 0.5);

      for (let ci = 0; ci < cols; ci++) {
        const cx = MARGIN_X + ci * colWidth;
        if (ci > 0) this.drawLine(cx, topY, cx, bottomY, 0.4, "0.8 0.84 0.9");
        const cellLines = wrapped[ci];
        for (let li = 0; li < cellLines.length; li++) {
          const textY = topY - padY - fontSize - li * lineH + 1;
          this.drawText(
            cx + padX,
            textY,
            cellLines[li],
            fontSize,
            isHeader ? "F2" : "F1",
            isHeader ? "1 1 1" : "0.12 0.15 0.2"
          );
        }
      }
      this.y = bottomY;
    };

    const headers = Array.from({ length: cols }, (_, i) => String(table.headers[i] ?? `Col ${i + 1}`));
    drawRow(headers, true, -1);
    table.rows.forEach((row, idx) => {
      drawRow(
        Array.from({ length: cols }, (_, i) => (row[i] === null || row[i] === undefined ? "" : String(row[i]))),
        false,
        idx
      );
    });
    this.y -= 10;
  }

  finalize(meta: { title?: string; author?: string } = {}): { buffer: Buffer; pageCount: number } {
    const totalPages = this.pages.length;
    for (let i = 0; i < totalPages; i++) {
      const pageCmds = this.pages[i];
      if (this.footer || this.showPageNumbers) {
        const fy = 26;
        if (this.footer) {
          pageCmds.push(
            `BT /F1 8.0 Tf 0.45 0.5 0.58 rg 1 0 0 1 ${MARGIN_X.toFixed(2)} ${fy.toFixed(2)} Tm (${pdfEscape(this.footer)}) Tj ET`
          );
        }
        if (this.showPageNumbers) {
          const label = `Page ${i + 1} of ${totalPages}`;
          const px = this.width - MARGIN_X - label.length * 4.2;
          pageCmds.push(
            `BT /F1 8.0 Tf 0.45 0.5 0.58 rg 1 0 0 1 ${px.toFixed(2)} ${fy.toFixed(2)} Tm (${pdfEscape(label)}) Tj ET`
          );
        }
      }
    }

    // Object numbering:
    // 1: Catalog, 2: Pages, 3: Info, 4: Helvetica, 5: Helvetica-Bold, 6: Courier
    // Then pairs per page: pageObj, contentObj
    const objects: Buffer[] = [];
    const addObj = (body: Buffer | string): number => {
      const id = objects.length + 1;
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
      objects.push(Buffer.concat([Buffer.from(`${id} 0 obj\n`, "utf8"), buf, Buffer.from("\nendobj\n", "utf8")]));
      return id;
    };

    const pageObjIds: number[] = [];
    for (let i = 0; i < totalPages; i++) {
      pageObjIds.push(7 + i * 2);
    }

    addObj(`<< /Type /Catalog /Pages 2 0 R >>`);
    addObj(`<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${totalPages} >>`);
    addObj(
      `<< /Title (${pdfEscape(meta.title || "DocForge Document")}) /Author (${pdfEscape(meta.author || "DigitalFuture DocForge")}) /Producer (DocForge v0.1.0) >>`
    );
    addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`);
    addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`);
    addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>`);

    for (let i = 0; i < totalPages; i++) {
      const pageId = 7 + i * 2;
      const contentId = pageId + 1;
      const streamPlain = Buffer.from(this.pages[i].join("\n"), "utf8");
      const streamDeflated = zlib.deflateSync(streamPlain, { level: 6 });

      addObj(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.width.toFixed(2)} ${this.height.toFixed(2)}] ` +
          `/Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents ${contentId} 0 R >>`
      );
      addObj(
        Buffer.concat([
          Buffer.from(`<< /Length ${streamDeflated.length} /Filter /FlateDecode >>\nstream\n`, "utf8"),
          streamDeflated,
          Buffer.from("\nendstream", "utf8"),
        ])
      );
    }

    const header = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1");
    const offsets: number[] = [0];
    const parts: Buffer[] = [header];
    let pos = header.length;

    for (const obj of objects) {
      offsets.push(pos);
      parts.push(obj);
      pos += obj.length;
    }

    const xrefStart = pos;
    let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
      xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    }
    const trailer =
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 3 0 R >>\n` +
      `startxref\n${xrefStart}\n%%EOF\n`;

    parts.push(Buffer.from(xref + trailer, "utf8"));
    return { buffer: Buffer.concat(parts), pageCount: totalPages };
  }
}

export function generatePdfDocument(input: GeneratePdfInput): GeneratePdfResult {
  const markdown = String(input.markdown ?? "");
  if (!markdown.trim() && !(input.tables && input.tables.length) && !input.title) {
    throw new Error("Provide markdown content, title, or tables to generate a PDF.");
  }

  const doc = new PdfDocBuilder(input.pageSize || "A4", {
    footer: input.footer || "Generated by DigitalFuture DocForge (docforge.cloud.run)",
    showPageNumbers: input.showPageNumbers ?? true,
  });

  if (input.title) {
    doc.addParagraph(input.title, { size: 20, font: "F2", rgb: "0.06 0.09 0.16", spaceAfter: 3 });
  }
  if (input.subtitle) {
    doc.addParagraph(input.subtitle, { size: 11, font: "F1", rgb: "0.35 0.42 0.52", spaceAfter: 6 });
  }
  if (input.title || input.subtitle) {
    doc.drawLine(MARGIN_X, doc.y, doc.width - MARGIN_X, doc.y, 1.0, "0.22 0.74 0.97");
    doc.y -= 14;
  }

  const lines = markdown.split(/\r?\n/);
  let i = 0;
  let inCode = false;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().startsWith("```")) {
      inCode = !inCode;
      i += 1;
      continue;
    }
    if (inCode) {
      doc.addParagraph(line || " ", { size: 8.5, font: "F3", rgb: "0.1 0.14 0.2", indent: 10, spaceAfter: 1, lineHeight: 11 });
      i += 1;
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      doc.y -= 6;
      i += 1;
      continue;
    }

    // Markdown table block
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
        doc.addTable({ headers: parsedRows[0], rows: parsedRows.slice(1) });
      }
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,3})\s+(.*)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      const size = lvl === 1 ? 16 : lvl === 2 ? 13 : 11;
      doc.y -= lvl === 1 ? 6 : 4;
      doc.addParagraph(hMatch[2], { size, font: "F2", rgb: "0.08 0.11 0.18", spaceAfter: 4 });
      i += 1;
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      doc.addParagraph(`• ${trimmed.replace(/^[-*+]\s+/, "")}`, { size: 10, indent: 10, spaceAfter: 2 });
      i += 1;
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      doc.drawLine(MARGIN_X, doc.y - 2, doc.width - MARGIN_X, doc.y - 2, 0.5, "0.8 0.84 0.9");
      doc.y -= 10;
      i += 1;
      continue;
    }

    // Plain paragraph (strip basic bold/inline code markers cleanly)
    const plain = trimmed.replace(/\*\*(.*?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
    doc.addParagraph(plain, { size: 10, spaceAfter: 4 });
    i += 1;
  }

  for (const tbl of input.tables || []) {
    doc.addTable(tbl);
  }

  const { buffer, pageCount } = doc.finalize({ title: input.title, author: input.author });
  const base64 = buffer.toString("base64");
  return {
    format: "pdf",
    filename: safeFilename(input.filename || input.title, "document", ".pdf"),
    mimeType: "application/pdf",
    pageCount,
    byteLength: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    base64,
    dataUri: `data:application/pdf;base64,${base64}`,
  };
}

function money(cents: number, currency: string): string {
  const sym =
    currency === "USD" ? "$" : currency === "EUR" ? "EUR " : currency === "GBP" ? "GBP " : `${currency} `;
  return `${sym}${(cents / 100).toFixed(2)}`;
}

export function generateInvoicePdf(input: GenerateInvoiceInput): GenerateInvoiceResult {
  if (!input.invoiceNumber?.trim()) throw new Error("invoiceNumber is required.");
  if (!input.seller?.name?.trim()) throw new Error("seller.name is required.");
  if (!input.buyer?.name?.trim()) throw new Error("buyer.name is required.");
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error("items must contain at least one line item.");
  }

  const currency = (input.currency || "USD").toUpperCase();
  const issueDate = input.issueDate || new Date().toISOString().slice(0, 10);
  const taxRatePct = Number.isFinite(input.taxRatePct) ? Math.max(0, Number(input.taxRatePct)) : 0;
  const discountCents = Number.isFinite(input.discountAmount)
    ? Math.max(0, Math.round(Number(input.discountAmount) * 100))
    : 0;

  let subtotalCents = 0;
  const lineItems: InvoiceLineItemOutput[] = input.items.map((item) => {
    const qty = Number(item.quantity);
    const unitCents = Math.round(Number(item.unitPrice) * 100);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(unitCents) || unitCents < 0) {
      throw new Error(`Invalid quantity or unitPrice for item: ${item.description}`);
    }
    const lineCents = Math.round(unitCents * qty);
    subtotalCents += lineCents;
    return {
      description: String(item.description || "Item"),
      quantity: qty,
      unitPrice: Number((unitCents / 100).toFixed(2)),
      lineTotal: Number((lineCents / 100).toFixed(2)),
    };
  });

  const effectiveDiscountCents = Math.min(discountCents, subtotalCents);
  const taxableCents = subtotalCents - effectiveDiscountCents;
  const taxCents = Math.round((taxableCents * taxRatePct) / 100);
  const grandTotalCents = taxableCents + taxCents;

  const doc = new PdfDocBuilder(input.pageSize || "A4", {
    footer: `Invoice ${input.invoiceNumber} · Generated by DocForge`,
    showPageNumbers: true,
  });

  // Accent header band
  doc.drawRect(MARGIN_X, doc.y - 54, doc.contentWidth, 54, "0.06 0.09 0.16");
  doc.drawText(MARGIN_X + 16, doc.y - 28, "INVOICE", 20, "F2", "1 1 1");
  doc.drawText(MARGIN_X + 16, doc.y - 44, `#${input.invoiceNumber}`, 10, "F1", "0.65 0.75 0.88");
  const dateLabel = `Issued: ${issueDate}`;
  doc.drawText(doc.width - MARGIN_X - 16 - dateLabel.length * 5.2, doc.y - 24, dateLabel, 9.5, "F2", "1 1 1");
  if (input.dueDate) {
    const dueLabel = `Due: ${input.dueDate}`;
    doc.drawText(doc.width - MARGIN_X - 16 - dueLabel.length * 5.0, doc.y - 40, dueLabel, 9, "F1", "0.75 0.82 0.92");
  }
  doc.y -= 72;

  // Seller / Buyer two-column block
  const blockTopY = doc.y;
  const halfW = doc.contentWidth / 2 - 12;
  const writeParty = (x: number, heading: string, party: InvoiceInvoicePartySafe) => {
    let py = blockTopY;
    doc.drawText(x, py - 9, heading, 8.5, "F2", "0.42 0.48 0.56");
    py -= 14;
    doc.drawText(x, py - 10, party.name, 11, "F2", "0.08 0.11 0.18");
    py -= 15;
    for (const extra of [party.address, party.email, party.taxId ? `Tax ID: ${party.taxId}` : ""]) {
      if (!extra) continue;
      for (const wl of wrapText(extra, halfW, 9)) {
        doc.drawText(x, py - 9, wl, 9, "F1", "0.3 0.35 0.44");
        py -= 12;
      }
    }
    return py;
  };
  const leftEnd = writeParty(MARGIN_X, "FROM", input.seller);
  const rightEnd = writeParty(MARGIN_X + doc.contentWidth / 2 + 12, "BILL TO", input.buyer);
  doc.y = Math.min(leftEnd, rightEnd) - 18;

  // Line items table
  doc.addTable({
    headers: ["Description", "Qty", "Unit Price", "Amount"],
    rows: lineItems.map((it) => [
      it.description,
      String(it.quantity),
      money(Math.round(it.unitPrice * 100), currency),
      money(Math.round(it.lineTotal * 100), currency),
    ]),
  });

  // Totals box (right-aligned)
  const boxW = 220;
  const boxX = doc.width - MARGIN_X - boxW;
  const drawTotalRow = (label: string, val: string, bold = false, highlight = false) => {
    doc.ensureSpace(22);
    if (highlight) {
      doc.drawRect(boxX, doc.y - 22, boxW, 22, "0.06 0.09 0.16");
    }
    doc.drawText(boxX + 10, doc.y - 14, label, bold ? 10 : 9.5, bold ? "F2" : "F1", highlight ? "1 1 1" : "0.25 0.3 0.38");
    doc.drawText(
      boxX + boxW - 10 - val.length * (bold ? 5.6 : 5.2),
      doc.y - 14,
      val,
      bold ? 10 : 9.5,
      bold ? "F2" : "F1",
      highlight ? "0.22 0.74 0.97" : "0.08 0.11 0.18"
    );
    doc.y -= 22;
  };

  drawTotalRow("Subtotal", money(subtotalCents, currency));
  if (effectiveDiscountCents > 0) {
    drawTotalRow("Discount", `-${money(effectiveDiscountCents, currency)}`);
  }
  if (taxRatePct > 0) {
    drawTotalRow(`${input.taxLabel || "Tax"} (${taxRatePct}%)`, money(taxCents, currency));
  }
  drawTotalRow("TOTAL DUE", money(grandTotalCents, currency), true, true);
  doc.y -= 16;

  if (input.paymentInstructions) {
    doc.addParagraph("Payment Instructions", { size: 9.5, font: "F2", spaceAfter: 2 });
    doc.addParagraph(input.paymentInstructions, { size: 9, rgb: "0.3 0.35 0.44", spaceAfter: 8 });
  }
  if (input.notes) {
    doc.addParagraph("Notes", { size: 9.5, font: "F2", spaceAfter: 2 });
    doc.addParagraph(input.notes, { size: 9, rgb: "0.3 0.35 0.44", spaceAfter: 4 });
  }

  const { buffer, pageCount } = doc.finalize({
    title: `Invoice ${input.invoiceNumber}`,
    author: input.seller.name,
  });
  const base64 = buffer.toString("base64");
  return {
    format: "pdf",
    filename: safeFilename(input.filename || `invoice-${input.invoiceNumber}`, "invoice", ".pdf"),
    mimeType: "application/pdf",
    invoiceNumber: input.invoiceNumber,
    currency,
    pageCount,
    totals: {
      subtotal: Number((subtotalCents / 100).toFixed(2)),
      discount: Number((effectiveDiscountCents / 100).toFixed(2)),
      taxableAmount: Number((taxableCents / 100).toFixed(2)),
      taxRatePct,
      taxAmount: Number((taxCents / 100).toFixed(2)),
      grandTotal: Number((grandTotalCents / 100).toFixed(2)),
    },
    lineItems,
    byteLength: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    base64,
    dataUri: `data:application/pdf;base64,${base64}`,
  };
}

type InvoiceInvoicePartySafe = { name: string; address?: string; email?: string; taxId?: string };
