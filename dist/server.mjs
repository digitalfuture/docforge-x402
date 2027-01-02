// docforge/src/server.ts
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// docforge/src/storage/memory.ts
var MemoryDocForgeStore = class {
  keys = /* @__PURE__ */ new Map();
  claims = /* @__PURE__ */ new Map();
  metrics = /* @__PURE__ */ new Map();
  async getApiKey(keyHash) {
    return this.keys.get(keyHash) ?? null;
  }
  async getUsdcClaim(txHash) {
    return this.claims.get(txHash.toLowerCase()) ?? null;
  }
  async creditApiKeyFromClaim(claim, keyPrefix) {
    const normTx = claim.txHash.toLowerCase();
    if (this.claims.has(normTx)) {
      return { credited: false, key: this.keys.get(claim.keyHash) ?? null };
    }
    this.claims.set(normTx, { ...claim, txHash: normTx });
    const existing = this.keys.get(claim.keyHash);
    if (existing) {
      const updated = {
        ...existing,
        balanceMicroUsdc: existing.balanceMicroUsdc + claim.amountMicroUsdc,
        totalDepositedMicroUsdc: existing.totalDepositedMicroUsdc + claim.amountMicroUsdc
      };
      this.keys.set(claim.keyHash, updated);
      return { credited: true, key: updated };
    }
    const created = {
      keyHash: claim.keyHash,
      keyPrefix,
      balanceMicroUsdc: claim.amountMicroUsdc,
      totalDepositedMicroUsdc: claim.amountMicroUsdc,
      totalSpentMicroUsdc: 0,
      callsCount: 0,
      createdAt: claim.claimedAt,
      lastUsedAt: null
    };
    this.keys.set(claim.keyHash, created);
    return { credited: true, key: created };
  }
  async debitApiKey(keyHash, amountMicroUsdc) {
    const existing = this.keys.get(keyHash);
    if (!existing || existing.balanceMicroUsdc < amountMicroUsdc) {
      return { ok: false, balanceMicroUsdc: existing?.balanceMicroUsdc ?? 0 };
    }
    const updated = {
      ...existing,
      balanceMicroUsdc: existing.balanceMicroUsdc - amountMicroUsdc,
      totalSpentMicroUsdc: existing.totalSpentMicroUsdc + amountMicroUsdc,
      callsCount: existing.callsCount + 1,
      lastUsedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.keys.set(keyHash, updated);
    return { ok: true, balanceMicroUsdc: updated.balanceMicroUsdc };
  }
  async recordMetric(route, kind, revenueMicroUsdc = 0) {
    const day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    const id = `${day}::${route}`;
    const entry = this.metrics.get(id) ?? {
      day,
      route,
      paid_calls: 0,
      free_calls: 0,
      challenges_402: 0,
      errors: 0,
      revenue_micro_usdc: 0
    };
    if (kind === "paid") entry.paid_calls += 1;
    else if (kind === "free") entry.free_calls += 1;
    else if (kind === "challenge_402") entry.challenges_402 += 1;
    else entry.errors += 1;
    entry.revenue_micro_usdc += revenueMicroUsdc;
    this.metrics.set(id, entry);
  }
  async getMetricsSummary() {
    return Array.from(this.metrics.values()).sort(
      (a, b) => b.day.localeCompare(a.day) || a.route.localeCompare(b.route)
    );
  }
};

// docforge/src/generators/pdf.ts
import { createHash } from "node:crypto";
import zlib from "node:zlib";
var PAGE_DIMS = {
  A4: { width: 595.28, height: 841.89 },
  Letter: { width: 612, height: 792 }
};
var MARGIN_X = 48;
var MARGIN_TOP = 54;
var MARGIN_BOTTOM = 54;
function sanitizePdfText(input) {
  return String(input ?? "").replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/\u2026/g, "...").replace(/\u00A0/g, " ").replace(/[^\x20-\x7E]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return code >= 161 && code <= 255 ? ch : "?";
  });
}
function pdfEscape(text) {
  return sanitizePdfText(text).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}
function wrapText(text, maxWidthPt, fontSize, avgCharFactor = 0.52) {
  const safe = sanitizePdfText(text);
  const maxChars = Math.max(8, Math.floor(maxWidthPt / (fontSize * avgCharFactor)));
  const out = [];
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
function safeFilename(raw, fallback, ext) {
  const base = (raw || fallback).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  const finalBase = base || fallback;
  return finalBase.endsWith(ext) ? finalBase : `${finalBase}${ext}`;
}
var PdfDocBuilder = class {
  width;
  height;
  contentWidth;
  pages = [[]];
  y;
  footer;
  showPageNumbers;
  constructor(pageSize = "A4", opts = {}) {
    const dims = PAGE_DIMS[pageSize] || PAGE_DIMS.A4;
    this.width = dims.width;
    this.height = dims.height;
    this.contentWidth = this.width - MARGIN_X * 2;
    this.y = this.height - MARGIN_TOP;
    this.footer = opts.footer;
    this.showPageNumbers = opts.showPageNumbers ?? true;
  }
  current() {
    return this.pages[this.pages.length - 1];
  }
  newPage() {
    this.pages.push([]);
    this.y = this.height - MARGIN_TOP;
  }
  ensureSpace(neededPt) {
    if (this.y - neededPt < MARGIN_BOTTOM) {
      this.newPage();
    }
  }
  drawText(x, y, text, size = 10, font = "F1", rgb = "0.1 0.12 0.16") {
    this.current().push(
      `BT /${font} ${size.toFixed(1)} Tf ${rgb} rg 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${pdfEscape(text)}) Tj ET`
    );
  }
  drawLine(x1, y1, x2, y2, width = 0.6, rgb = "0.78 0.82 0.88") {
    this.current().push(
      `q ${width.toFixed(2)} w ${rgb} RG ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S Q`
    );
  }
  drawRect(x, y, w, h, fillRgb, strokeRgb, lineWidth = 0.6) {
    const op = fillRgb && strokeRgb ? "B" : fillRgb ? "f" : "S";
    const parts = ["q", `${lineWidth.toFixed(2)} w`];
    if (fillRgb) parts.push(`${fillRgb} rg`);
    if (strokeRgb) parts.push(`${strokeRgb} RG`);
    parts.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${op} Q`);
    this.current().push(parts.join(" "));
  }
  addParagraph(text, opts = {}) {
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
  addTable(table) {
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
    const drawRow = (cells, isHeader, rowIdx) => {
      const wrapped = Array.from(
        { length: cols },
        (_, ci) => wrapText(cells[ci] ?? "", colWidth - padX * 2, fontSize, isHeader ? 0.56 : 0.52)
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
        Array.from({ length: cols }, (_, i) => row[i] === null || row[i] === void 0 ? "" : String(row[i])),
        false,
        idx
      );
    });
    this.y -= 10;
  }
  finalize(meta = {}) {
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
    const objects = [];
    const addObj = (body) => {
      const id = objects.length + 1;
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
      objects.push(Buffer.concat([Buffer.from(`${id} 0 obj
`, "utf8"), buf, Buffer.from("\nendobj\n", "utf8")]));
      return id;
    };
    const pageObjIds = [];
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
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.width.toFixed(2)} ${this.height.toFixed(2)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents ${contentId} 0 R >>`
      );
      addObj(
        Buffer.concat([
          Buffer.from(`<< /Length ${streamDeflated.length} /Filter /FlateDecode >>
stream
`, "utf8"),
          streamDeflated,
          Buffer.from("\nendstream", "utf8")
        ])
      );
    }
    const header = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1");
    const offsets = [0];
    const parts = [header];
    let pos = header.length;
    for (const obj of objects) {
      offsets.push(pos);
      parts.push(obj);
      pos += obj.length;
    }
    const xrefStart = pos;
    let xref = `xref
0 ${objects.length + 1}
0000000000 65535 f 
`;
    for (let i = 1; i <= objects.length; i++) {
      xref += `${String(offsets[i]).padStart(10, "0")} 00000 n 
`;
    }
    const trailer = `trailer
<< /Size ${objects.length + 1} /Root 1 0 R /Info 3 0 R >>
startxref
${xrefStart}
%%EOF
`;
    parts.push(Buffer.from(xref + trailer, "utf8"));
    return { buffer: Buffer.concat(parts), pageCount: totalPages };
  }
};
function generatePdfDocument(input) {
  const markdown = String(input.markdown ?? "");
  if (!markdown.trim() && !(input.tables && input.tables.length) && !input.title) {
    throw new Error("Provide markdown content, title, or tables to generate a PDF.");
  }
  const doc = new PdfDocBuilder(input.pageSize || "A4", {
    footer: input.footer || "Generated by DigitalFuture DocForge (docforge.cloud.run)",
    showPageNumbers: input.showPageNumbers ?? true
  });
  if (input.title) {
    doc.addParagraph(input.title, { size: 20, font: "F2", rgb: "0.06 0.09 0.16", spaceAfter: 3 });
  }
  if (input.subtitle) {
    doc.addParagraph(input.subtitle, { size: 11, font: "F1", rgb: "0.35 0.42 0.52", spaceAfter: 6 });
  }
  if (input.title || input.subtitle) {
    doc.drawLine(MARGIN_X, doc.y, doc.width - MARGIN_X, doc.y, 1, "0.22 0.74 0.97");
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
    if (trimmed.startsWith("|") && trimmed.includes("|", 1)) {
      const tblLines = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        tblLines.push(lines[i].trim());
        i += 1;
      }
      const parsedRows = tblLines.filter((l) => !/^\|[\s:|-]+\|$/.test(l)).map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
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
      doc.addParagraph(`\u2022 ${trimmed.replace(/^[-*+]\s+/, "")}`, { size: 10, indent: 10, spaceAfter: 2 });
      i += 1;
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      doc.drawLine(MARGIN_X, doc.y - 2, doc.width - MARGIN_X, doc.y - 2, 0.5, "0.8 0.84 0.9");
      doc.y -= 10;
      i += 1;
      continue;
    }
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
    dataUri: `data:application/pdf;base64,${base64}`
  };
}
function money(cents, currency) {
  const sym = currency === "USD" ? "$" : currency === "EUR" ? "EUR " : currency === "GBP" ? "GBP " : `${currency} `;
  return `${sym}${(cents / 100).toFixed(2)}`;
}
function generateInvoicePdf(input) {
  if (!input.invoiceNumber?.trim()) throw new Error("invoiceNumber is required.");
  if (!input.seller?.name?.trim()) throw new Error("seller.name is required.");
  if (!input.buyer?.name?.trim()) throw new Error("buyer.name is required.");
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error("items must contain at least one line item.");
  }
  const currency = (input.currency || "USD").toUpperCase();
  const issueDate = input.issueDate || (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  const taxRatePct = Number.isFinite(input.taxRatePct) ? Math.max(0, Number(input.taxRatePct)) : 0;
  const discountCents = Number.isFinite(input.discountAmount) ? Math.max(0, Math.round(Number(input.discountAmount) * 100)) : 0;
  let subtotalCents = 0;
  const lineItems = input.items.map((item) => {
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
      lineTotal: Number((lineCents / 100).toFixed(2))
    };
  });
  const effectiveDiscountCents = Math.min(discountCents, subtotalCents);
  const taxableCents = subtotalCents - effectiveDiscountCents;
  const taxCents = Math.round(taxableCents * taxRatePct / 100);
  const grandTotalCents = taxableCents + taxCents;
  const doc = new PdfDocBuilder(input.pageSize || "A4", {
    footer: `Invoice ${input.invoiceNumber} \xB7 Generated by DocForge`,
    showPageNumbers: true
  });
  doc.drawRect(MARGIN_X, doc.y - 54, doc.contentWidth, 54, "0.06 0.09 0.16");
  doc.drawText(MARGIN_X + 16, doc.y - 28, "INVOICE", 20, "F2", "1 1 1");
  doc.drawText(MARGIN_X + 16, doc.y - 44, `#${input.invoiceNumber}`, 10, "F1", "0.65 0.75 0.88");
  const dateLabel = `Issued: ${issueDate}`;
  doc.drawText(doc.width - MARGIN_X - 16 - dateLabel.length * 5.2, doc.y - 24, dateLabel, 9.5, "F2", "1 1 1");
  if (input.dueDate) {
    const dueLabel = `Due: ${input.dueDate}`;
    doc.drawText(doc.width - MARGIN_X - 16 - dueLabel.length * 5, doc.y - 40, dueLabel, 9, "F1", "0.75 0.82 0.92");
  }
  doc.y -= 72;
  const blockTopY = doc.y;
  const halfW = doc.contentWidth / 2 - 12;
  const writeParty = (x, heading, party) => {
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
  doc.addTable({
    headers: ["Description", "Qty", "Unit Price", "Amount"],
    rows: lineItems.map((it) => [
      it.description,
      String(it.quantity),
      money(Math.round(it.unitPrice * 100), currency),
      money(Math.round(it.lineTotal * 100), currency)
    ])
  });
  const boxW = 220;
  const boxX = doc.width - MARGIN_X - boxW;
  const drawTotalRow = (label, val, bold = false, highlight = false) => {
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
    author: input.seller.name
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
      grandTotal: Number((grandTotalCents / 100).toFixed(2))
    },
    lineItems,
    byteLength: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    base64,
    dataUri: `data:application/pdf;base64,${base64}`
  };
}

// docforge/src/generators/office.ts
import { createHash as createHash2 } from "node:crypto";

// docforge/src/generators/zip.ts
import zlib2 from "node:zlib";
var CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf) {
  let c = 4294967295;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 255] ^ c >>> 8;
  }
  return (c ^ 4294967295) >>> 0;
}
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/^\/+/, ""), "utf8");
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const deflated = zlib2.deflateRawSync(rawBuf, { level: 6 });
    const useDeflate = deflated.length < rawBuf.length;
    const dataBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(67324752, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(2048, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(22561, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(33639248, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(2048, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(22561, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(101010256, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// docforge/src/generators/office.ts
function xmlEscape(val) {
  return String(val ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function safeFilename2(raw, fallback, ext) {
  const base = (raw || fallback).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  const finalBase = base || fallback;
  return finalBase.endsWith(ext) ? finalBase : `${finalBase}${ext}`;
}
function colIndexToLetter(index) {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}
function sanitizeSheetName(raw, fallbackIdx) {
  const cleaned = String(raw || `Sheet${fallbackIdx}`).replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31);
  return cleaned || `Sheet${fallbackIdx}`;
}
function generateXlsxWorkbook(input) {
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
  ${input.sheets.map(
    (_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  ).join("\n  ")}
</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${input.sheets.map(
    (s, i) => `<sheet name="${xmlEscape(sanitizeSheetName(s.name, i + 1))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
  ).join("\n    ")}
  </sheets>
</workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${input.sheets.map(
    (_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
  ).join("\n  ")}
  <Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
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
  const zipEntries = [
    { name: "[Content_Types].xml", content: contentTypes },
    { name: "_rels/.rels", content: rootRels },
    { name: "xl/workbook.xml", content: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", content: wbRels },
    { name: "xl/styles.xml", content: stylesXml }
  ];
  input.sheets.forEach((sheet, sIdx) => {
    const headers = Array.isArray(sheet.headers) ? sheet.headers : [];
    const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
    totalRows += rows.length;
    const cols = Math.max(headers.length, ...rows.map((r) => r.length), 0);
    const rowXmlParts = [];
    if (headers.length > 0) {
      const cells = headers.map((h, ci) => {
        const ref = `${colIndexToLetter(ci)}1`;
        return `<c r="${ref}" t="inlineStr" s="1"><is><t xml:space="preserve">${xmlEscape(h)}</t></is></c>`;
      });
      rowXmlParts.push(`<row r="1">${cells.join("")}</row>`);
    }
    const dataStartRow = headers.length > 0 ? 2 : 1;
    const numericCols = new Array(cols).fill(rows.length > 0);
    rows.forEach((row, ri) => {
      const excelRow = dataStartRow + ri;
      const cells = [];
      for (let ci = 0; ci < cols; ci++) {
        const val = row[ci];
        const ref = `${colIndexToLetter(ci)}${excelRow}`;
        if (typeof val === "number" && Number.isFinite(val)) {
          cells.push(`<c r="${ref}"><v>${val}</v></c>`);
        } else if (typeof val === "boolean") {
          numericCols[ci] = false;
          cells.push(`<c r="${ref}" t="b"><v>${val ? 1 : 0}</v></c>`);
        } else if (val === null || val === void 0 || val === "") {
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
      const cells = [];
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
  const mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  return {
    format: "xlsx",
    filename: safeFilename2(input.filename, "workbook", ".xlsx"),
    mimeType,
    sheetCount,
    totalRows,
    byteLength: buffer.length,
    sha256: createHash2("sha256").update(buffer).digest("hex"),
    base64,
    dataUri: `data:${mimeType};base64,${base64}`
  };
}
function docxParagraph(text, style) {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : "";
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}
function docxTable(table) {
  const cols = Math.max(table.headers.length, ...table.rows.map((r) => r.length), 0);
  if (cols === 0) return "";
  const buildRow = (cells, isHeader) => `<w:tr>${cells.map(
    (c) => `<w:tc><w:tcPr>${isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="0F172A"/>' : ""}</w:tcPr><w:p><w:r>${isHeader ? '<w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>' : ""}<w:t xml:space="preserve">${xmlEscape(c)}</w:t></w:r></w:p></w:tc>`
  ).join("")}</w:tr>`;
  const hdr = buildRow(Array.from({ length: cols }, (_, i) => String(table.headers[i] ?? "")), true);
  const body = table.rows.map((r) => buildRow(Array.from({ length: cols }, (_, i) => r[i] === null || r[i] === void 0 ? "" : String(r[i])), false)).join("");
  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:color="CBD5E1"/></w:tblBorders></w:tblPr>${hdr}${body}</w:tbl>`;
}
function generateDocxDocument(input) {
  const markdown = String(input.markdown ?? "");
  if (!markdown.trim() && !(input.tables && input.tables.length) && !input.title) {
    throw new Error("Provide markdown content, title, or tables to generate a DOCX.");
  }
  const bodyParts = [];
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
      const tblLines = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        tblLines.push(lines[i].trim());
        i += 1;
      }
      const parsedRows = tblLines.filter((l) => !/^\|[\s:|-]+\|$/.test(l)).map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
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
      bodyParts.push(docxParagraph(`\u2022 ${trimmed.replace(/^[-*+]\s+/, "")}`));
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
    { name: "word/document.xml", content: docXml }
  ]);
  const base64 = buffer.toString("base64");
  const mimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  return {
    format: "docx",
    filename: safeFilename2(input.filename || input.title, "document", ".docx"),
    mimeType,
    paragraphCount,
    tableCount,
    byteLength: buffer.length,
    sha256: createHash2("sha256").update(buffer).digest("hex"),
    base64,
    dataUri: `data:${mimeType};base64,${base64}`
  };
}

// docforge/src/keys/usdc-keys.ts
import { createHash as createHash3, randomBytes } from "node:crypto";

// docforge/src/keys/polar-keys.ts
var POLAR_ORG_ID = "7b94deb2-f8f5-4248-a1f7-4692422053f1";
var POLAR_CHECKOUT_URL = "https://buy.polar.sh/polar_cl_FJa66QZyMpP1QpVxGxYcrYiz4Qd4GBmGywNSV1uySi6";
var POLAR_VALIDATE_URL = "https://api.polar.sh/v1/customer-portal/license-keys/validate";
var POLAR_BENEFIT_CREDITS = {
  "264ca6aa-96c5-4e1b-8a08-b2554665327d": 5e6,
  // $5 Starter
  "a9f6e073-4646-45cd-a264-b42a70c6fadd": 1e7,
  // $10 Builder
  "e37a7037-d592-46d7-84c3-110ea7c2eb12": 2e7
  // $20 Pro
};
function isPolarApiKey(key) {
  return /^DF_LIVE_/i.test(key.trim());
}
function buildPolarCardCheckoutInfo() {
  return {
    provider: "Polar.sh (Visa / Mastercard / Apple Pay)",
    checkoutUrl: POLAR_CHECKOUT_URL,
    packsUsd: [5, 10, 20],
    sharedAcrossAllServices: true,
    header: "X-API-Key: DF_LIVE_-...",
    description: "Pay by card ($5/$10/$20) and receive an instant DF_LIVE_ API key valid across all 10 DigitalFuture REST & Remote MCP services."
  };
}
async function resolvePolarApiKey(apiKey, store, fetchFn = fetch) {
  const normalizedKey = apiKey.trim();
  const keyHash = await sha256Hex(normalizedKey);
  const existing = await store.getApiKey(keyHash);
  if (existing) {
    return { ok: true, keyHash, record: existing, provisioned: false };
  }
  let res;
  try {
    res = await fetchFn(POLAR_VALIDATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: normalizedKey, organization_id: POLAR_ORG_ID })
    });
  } catch {
    return { ok: false, reason: "polar_validate_error" };
  }
  if (!res.ok) {
    return { ok: false, reason: res.status === 404 ? "api_key_invalid" : "polar_validate_error" };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, reason: "polar_validate_error" };
  }
  if (String(data.status || "") !== "granted") {
    return { ok: false, reason: "api_key_revoked" };
  }
  if (data.expires_at) {
    const expMs = Date.parse(String(data.expires_at));
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return { ok: false, reason: "api_key_expired" };
    }
  }
  const credits = POLAR_BENEFIT_CREDITS[String(data.benefit_id || "")];
  if (!credits) {
    return { ok: false, reason: "api_key_invalid_tier" };
  }
  const claimTx = `polar:${String(data.id || keyHash)}`.toLowerCase();
  const payer = `polar:${String(data.customer_id || "customer")}`;
  const keyPrefix = String(data.display_key || `${normalizedKey.slice(0, 14)}...`);
  await store.creditApiKeyFromClaim(
    {
      txHash: claimTx,
      keyHash,
      payerAddress: payer,
      amountMicroUsdc: credits,
      claimedAt: (/* @__PURE__ */ new Date()).toISOString()
    },
    keyPrefix
  );
  const record = await store.getApiKey(keyHash);
  if (!record) {
    return { ok: false, reason: "api_key_provision_failed" };
  }
  return { ok: true, keyHash, record, provisioned: true };
}

// docforge/src/keys/usdc-keys.ts
var BASE_USDC_CONTRACT = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
var TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
var DEFAULT_BASE_RPC = "https://mainnet.base.org";
var MIN_CLAIM_MICRO_USDC = 1e5;
var KEY_PREFIX_TOKEN = "fg_live_";
async function sha256Hex(input) {
  return createHash3("sha256").update(input, "utf8").digest("hex");
}
function generateApiKey() {
  return `${KEY_PREFIX_TOKEN}${randomBytes(18).toString("hex")}`;
}
function extractApiKey(headers, rpcMeta) {
  const getHeader = (name) => {
    const val = headers[name.toLowerCase()];
    if (Array.isArray(val)) return (val[0] || "").trim();
    return (val || "").trim();
  };
  const xApiKey = getHeader("x-api-key");
  if (xApiKey && (xApiKey.startsWith(KEY_PREFIX_TOKEN) || isPolarApiKey(xApiKey))) {
    return xApiKey;
  }
  const auth = getHeader("authorization");
  if (auth && /^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, "").trim();
    if (token.startsWith(KEY_PREFIX_TOKEN) || isPolarApiKey(token)) return token;
  }
  if (rpcMeta && typeof rpcMeta === "object") {
    const metaKey = rpcMeta["x-api-key"] ?? rpcMeta["apiKey"] ?? rpcMeta["docforge/apiKey"];
    if (typeof metaKey === "string" && (metaKey.trim().startsWith(KEY_PREFIX_TOKEN) || isPolarApiKey(metaKey.trim()))) {
      return metaKey.trim();
    }
  }
  return null;
}
function normalizeTopicAddress(topic) {
  const clean = topic.toLowerCase().replace(/^0x/, "");
  return clean.length < 40 ? "" : `0x${clean.slice(-40)}`;
}
async function claimUsdcApiKey(input, env, store, fetchFn = fetch) {
  const txHash = String(input.txHash || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
    return { ok: false, status: 400, error: "Invalid Base Mainnet txHash (expected 0x + 64 hex chars)." };
  }
  const payTo = (env.PAY_TO_ADDRESS || "0x09E9519dC2b8492E5A272945e15d70199B8aF6B4").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(payTo) || payTo === "0x0000000000000000000000000000000000000000") {
    return { ok: false, status: 500, error: "Server PAY_TO_ADDRESS is not configured." };
  }
  if (await store.getUsdcClaim(txHash)) {
    return { ok: false, status: 409, error: "This Base USDC transaction hash has already been claimed." };
  }
  const rpcUrl = env.BASE_RPC_URL || DEFAULT_BASE_RPC;
  let receipt = null;
  try {
    const rpcRes = await fetchFn(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [txHash] })
    });
    if (!rpcRes.ok) return { ok: false, status: 502, error: `Base RPC error: HTTP ${rpcRes.status}` };
    const rpcJson = await rpcRes.json();
    if (rpcJson.error) return { ok: false, status: 502, error: `Base RPC error: ${rpcJson.error.message || "unknown"}` };
    receipt = rpcJson.result ?? null;
  } catch (err) {
    return { ok: false, status: 502, error: err instanceof Error ? err.message : "Base RPC unreachable" };
  }
  if (!receipt) return { ok: false, status: 404, error: "Transaction receipt not found on Base Mainnet yet." };
  if (receipt.status !== "0x1") return { ok: false, status: 400, error: "Base transaction failed on-chain (status != 0x1)." };
  const usdcContract = (env.X402_ASSET || BASE_USDC_CONTRACT).trim().toLowerCase();
  let totalMicroUsdc = 0n;
  let payer = "";
  for (const log of receipt.logs || []) {
    if ((log.address || "").toLowerCase() !== usdcContract) continue;
    const topics = log.topics || [];
    if (topics.length < 3 || (topics[0] || "").toLowerCase() !== TRANSFER_TOPIC) continue;
    if (normalizeTopicAddress(topics[2]) !== payTo) continue;
    try {
      const value = BigInt(log.data || "0x0");
      if (value > 0n) {
        totalMicroUsdc += value;
        if (!payer) payer = normalizeTopicAddress(topics[1]);
      }
    } catch {
      continue;
    }
  }
  if (totalMicroUsdc <= 0n) {
    return { ok: false, status: 400, error: "No Base Mainnet USDC Transfer event to PAY_TO_ADDRESS found in this transaction." };
  }
  if (totalMicroUsdc < BigInt(MIN_CLAIM_MICRO_USDC)) {
    return { ok: false, status: 400, error: `Transfer amount ($${(Number(totalMicroUsdc) / 1e6).toFixed(6)}) is below minimum $0.10 USDC.` };
  }
  const creditedMicro = Number(totalMicroUsdc);
  const existingKeyArg = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  let issuedKey;
  let toppedUp = false;
  let keyHash;
  let keyPrefix;
  if (existingKeyArg && existingKeyArg.startsWith(KEY_PREFIX_TOKEN)) {
    keyHash = await sha256Hex(existingKeyArg);
    const existing = await store.getApiKey(keyHash);
    if (!existing) return { ok: false, status: 404, error: "Provided apiKey was not found. Omit apiKey to issue a new key." };
    toppedUp = true;
    keyPrefix = existing.keyPrefix;
  } else {
    issuedKey = generateApiKey();
    keyHash = await sha256Hex(issuedKey);
    keyPrefix = `${issuedKey.slice(0, 12)}...`;
  }
  const saved = await store.creditApiKeyFromClaim(
    { txHash, keyHash, payerAddress: payer || "unknown", amountMicroUsdc: creditedMicro, claimedAt: (/* @__PURE__ */ new Date()).toISOString() },
    keyPrefix
  );
  if (!saved.credited || !saved.key) {
    return { ok: false, status: 409, error: "Transaction hash has already been claimed." };
  }
  return {
    ok: true,
    status: 200,
    ...issuedKey ? { apiKey: issuedKey } : { toppedUpExistingKey: true },
    keyPrefix: saved.key.keyPrefix,
    txHash,
    payer: payer || "unknown",
    creditedMicroUsdc: creditedMicro,
    creditedUsd: Number((creditedMicro / 1e6).toFixed(6)),
    balanceMicroUsdc: saved.key.balanceMicroUsdc,
    balanceUsd: Number((saved.key.balanceMicroUsdc / 1e6).toFixed(6)),
    usage: { header: "X-API-Key: fg_live_...", balanceEndpoint: "GET /v1/keys/balance" }
  };
}
async function lookupApiKeyBalance(apiKey, store) {
  if (!apiKey) {
    return { ok: false, status: 401, data: { error: "Missing X-API-Key header (fg_live_... or DF_LIVE_-...)." } };
  }
  const keyHash = await sha256Hex(apiKey.trim());
  const rec = await store.getApiKey(keyHash);
  if (!rec) return { ok: false, status: 404, data: { error: "API key not found." } };
  return {
    ok: true,
    status: 200,
    data: {
      keyPrefix: rec.keyPrefix,
      balanceMicroUsdc: rec.balanceMicroUsdc,
      balanceUsd: Number((rec.balanceMicroUsdc / 1e6).toFixed(6)),
      totalDepositedMicroUsdc: rec.totalDepositedMicroUsdc,
      totalSpentMicroUsdc: rec.totalSpentMicroUsdc,
      callsCount: rec.callsCount,
      createdAt: rec.createdAt,
      lastUsedAt: rec.lastUsedAt
    }
  };
}

// docforge/src/x402/middleware.ts
var DEFAULT_PAY_TO_BASE = "0x09E9519dC2b8492E5A272945e15d70199B8aF6B4";
var DEFAULT_NETWORK_BASE = "eip155:8453";
var DEFAULT_ASSET_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
var DEFAULT_FACILITATOR = "https://facilitator.payai.network";
var DEFAULT_SOLANA_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
var DEFAULT_SOLANA_ASSET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
var DEFAULT_SOLANA_PAY_TO = "5Krb4iAfhSUapx3Bq6P21WDRLGgCkpGPfHMexaM1kqKy";
var DEFAULT_SOLANA_FEE_PAYER = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
var DEFAULT_AGENTSTATS_INGEST_URL = "https://agentstats.pulauberapi.workers.dev/api/ingest/paid";
function reportSettledPaidEvent(serviceId, route, txHash, network, fetchFn) {
  if (!txHash || fetchFn !== fetch) return;
  const url = (process.env.AGENTSTATS_INGEST_URL || DEFAULT_AGENTSTATS_INGEST_URL).trim();
  if (!url || url.toLowerCase() === "off") return;
  void fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ service: serviceId, route, txHash, network }),
    signal: AbortSignal.timeout(4e3)
  }).catch(() => {
  });
}
function encodeBase64Json(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}
function decodeBase64Json(raw) {
  try {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) return JSON.parse(trimmed);
    return JSON.parse(Buffer.from(trimmed, "base64").toString("utf8"));
  } catch {
    return null;
  }
}
function sanitizeVerifyReason(reason) {
  return String(reason || "unknown").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || "unknown";
}
function mapNetworkForVersion(network, version) {
  if (version === 1) {
    if (network === "eip155:8453") return "base";
    if (network === "eip155:84532") return "base-sepolia";
    if (network === DEFAULT_SOLANA_NETWORK) return "solana";
  } else {
    if (network === "base") return "eip155:8453";
    if (network === "base-sepolia") return "eip155:84532";
    if (network === "solana") return DEFAULT_SOLANA_NETWORK;
  }
  return network;
}
function normalizeObjectSchema(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const clone = { ...src };
  delete clone.$schema;
  delete clone.$id;
  if (!clone.type) clone.type = "object";
  if (clone.type === "object" && (!clone.properties || typeof clone.properties !== "object")) {
    clone.properties = {};
  }
  return clone;
}
function synthesizeValueFromSchema(schema, keyName = "", depth = 0) {
  if (depth > 5 || !schema || typeof schema !== "object" || Array.isArray(schema)) {
    return "example";
  }
  const s = schema;
  if ("example" in s && s.example !== void 0) return s.example;
  if (Array.isArray(s.examples) && s.examples.length > 0) return s.examples[0];
  if ("default" in s && s.default !== void 0) return s.default;
  if ("const" in s && s.const !== void 0) return s.const;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  if (Array.isArray(s.oneOf) && s.oneOf.length > 0) {
    return synthesizeValueFromSchema(s.oneOf[0], keyName, depth + 1);
  }
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    return synthesizeValueFromSchema(s.anyOf[0], keyName, depth + 1);
  }
  let t = s.type;
  if (Array.isArray(t)) {
    t = t.find((x) => x !== "null") ?? t[0];
  }
  if (!t) {
    if (s.properties && typeof s.properties === "object") t = "object";
    else if (s.items) t = "array";
    else t = "string";
  }
  if (t === "null") return null;
  if (t === "boolean") return true;
  if (t === "integer" || t === "number") {
    let val = 1;
    if (typeof s.minimum === "number") val = Math.max(val, s.minimum);
    if (typeof s.exclusiveMinimum === "number") val = Math.max(val, s.exclusiveMinimum + 1);
    if (typeof s.maximum === "number") val = Math.min(val, s.maximum);
    if (t === "integer") val = Math.round(val);
    return val;
  }
  if (t === "array") {
    const minItems = typeof s.minItems === "number" && s.minItems > 0 ? Math.min(s.minItems, 3) : 0;
    if (minItems === 0) return [];
    return Array.from(
      { length: minItems },
      () => synthesizeValueFromSchema(s.items, keyName, depth + 1)
    );
  }
  if (t === "object") {
    const props = s.properties && typeof s.properties === "object" && !Array.isArray(s.properties) ? s.properties : {};
    const required = Array.isArray(s.required) ? s.required.filter((k) => typeof k === "string") : [];
    const keys = required.length > 0 ? required : Object.keys(props).slice(0, 3);
    const obj = {};
    for (const k of keys) {
      obj[k] = synthesizeValueFromSchema(props[k], k, depth + 1);
    }
    return obj;
  }
  const lk = keyName.toLowerCase();
  let str = "example";
  if (s.format === "uri" || s.format === "url" || lk === "url" || lk.endsWith("url") || lk.endsWith("uri")) {
    str = "https://example.com";
  } else if (s.format === "email" || lk.includes("email")) {
    str = "agent@example.com";
  } else if (s.format === "date") {
    str = "2027-01-01";
  } else if (s.format === "date-time") {
    str = "2027-01-01T00:00:00Z";
  }
  if (typeof s.minLength === "number" && str.length < s.minLength) {
    str = str + "x".repeat(s.minLength - str.length);
  }
  if (typeof s.maxLength === "number" && str.length > s.maxLength) {
    str = str.slice(0, Math.max(0, s.maxLength));
  }
  return str;
}
function synthesizeExampleFromSchema(schema) {
  const val = synthesizeValueFromSchema(normalizeObjectSchema(schema), "", 0);
  return val && typeof val === "object" && !Array.isArray(val) ? val : {};
}
function buildBazaarExtension(spec) {
  const inputObjSchema = normalizeObjectSchema(spec.inputSchema);
  const exampleInput = synthesizeExampleFromSchema(inputObjSchema);
  const outputSpec = { type: "json", example: spec.outputExample };
  if (spec.method === "GET") {
    return {
      info: {
        input: { type: "http", method: "GET", queryParams: exampleInput },
        output: outputSpec
      },
      schema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          input: {
            type: "object",
            properties: {
              type: { type: "string", const: "http" },
              method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
              queryParams: inputObjSchema
            },
            required: ["type", "method"],
            additionalProperties: false
          },
          output: {
            type: "object",
            properties: { type: { type: "string" }, example: { type: "object" } },
            required: ["type"]
          }
        },
        required: ["input"]
      }
    };
  }
  return {
    info: {
      input: { type: "http", method: spec.method, bodyType: "json", body: exampleInput },
      output: outputSpec
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            type: { type: "string", const: "http" },
            method: { type: "string", enum: ["POST", "PUT", "PATCH"] },
            bodyType: { type: "string", enum: ["json", "form-data", "text"] },
            body: inputObjSchema
          },
          required: ["type", "method", "bodyType", "body"],
          additionalProperties: false
        },
        output: {
          type: "object",
          properties: { type: { type: "string" }, example: { type: "object" } },
          required: ["type"]
        }
      },
      required: ["input"]
    }
  };
}
function buildV1OutputSchema(spec) {
  const inputObjSchema = normalizeObjectSchema(spec.inputSchema);
  if (spec.method === "GET") {
    return {
      input: {
        type: "http",
        method: "GET",
        discoverable: true,
        queryParams: inputObjSchema
      },
      output: spec.outputExample
    };
  }
  return {
    input: {
      type: "http",
      method: spec.method,
      discoverable: true,
      bodyType: "json",
      bodyFields: inputObjSchema
    },
    output: spec.outputExample
  };
}
function buildPaymentRequiredPayload(requestUrl, spec, env) {
  const network = env.X402_NETWORK || DEFAULT_NETWORK_BASE;
  const asset = env.X402_ASSET || DEFAULT_ASSET_BASE;
  const payTo = env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE;
  const amount = String(spec.priceMicroUsdc);
  const origin = new URL(requestUrl).origin;
  const solanaPayTo = (env.SOLANA_PAY_TO_ADDRESS ?? DEFAULT_SOLANA_PAY_TO).trim();
  const solanaFeePayer = (env.SOLANA_FEE_PAYER ?? DEFAULT_SOLANA_FEE_PAYER).trim();
  const accepts = [
    {
      scheme: "exact",
      network,
      asset,
      amount,
      payTo,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2" }
    }
  ];
  if (solanaPayTo && solanaPayTo !== "disabled") {
    accepts.push({
      scheme: "exact",
      network: DEFAULT_SOLANA_NETWORK,
      asset: DEFAULT_SOLANA_ASSET,
      amount,
      payTo: solanaPayTo,
      maxTimeoutSeconds: 60,
      extra: { feePayer: solanaFeePayer }
    });
  }
  return {
    x402Version: 2,
    error: "Payment required to access this DocForge endpoint",
    resource: { url: requestUrl, description: spec.description, mimeType: "application/json" },
    accepts,
    alternativePayment: {
      type: "prepaid_usdc_api_key",
      description: "No x402 wallet? Send >= $0.10 USDC on Base Mainnet to payTo, claim an instant key via POST /v1/keys/claim (or MCP tool claim_usdc_api_key), then pass X-API-Key header.",
      network,
      asset,
      payTo,
      minDepositUsd: 0.1,
      claimEndpoint: `${origin}/v1/keys/claim`,
      balanceEndpoint: `${origin}/v1/keys/balance`,
      mcpTool: "claim_usdc_api_key",
      header: "X-API-Key: fg_live_...",
      cardCheckout: buildPolarCardCheckoutInfo(),
      storefronts: {
        agensiCompleteSuite: {
          name: "Complete DigitalFuture AI Agent Suite (7 Pro Skills)",
          priceUsd: 24,
          savingsPct: 44,
          url: "https://www.agensi.io/bundles/complete-digitalfuture-ai-agent-suite-7-pro-skills"
        },
        companionParser: {
          name: "DocParse \u2014 PDF, DOCX, XLSX & HTML to Markdown",
          url: "https://docparse.cloud.run"
        },
        creatorStorefront: "https://www.agensi.io/creators/digitalfuture"
      }
    },
    extensions: {
      bazaar: buildBazaarExtension(spec)
    }
  };
}
function make402(payload, errorOverride) {
  const body = errorOverride ? { ...payload, error: errorOverride } : payload;
  return {
    status: 402,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "PAYMENT-REQUIRED": encodeBase64Json(payload)
    },
    body
  };
}
function headerValue(headers, name) {
  const raw = headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0]?.trim() || null;
  return raw?.trim() || null;
}
async function enforceX402Payment(headers, requestUrl, spec, env, fetchFn = fetch, options = {}) {
  if (env.X402_ENABLED === "false") {
    return { allowed: true, paid: false, paymentMethod: "free" };
  }
  const requiredPayload = buildPaymentRequiredPayload(requestUrl, spec, env);
  const apiKey = extractApiKey(headers, options.rpcMeta);
  if (apiKey && isPolarApiKey(apiKey)) {
    if (!options.store) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: "billing_store_unavailable",
        challenge: make402(requiredPayload, `Billing store unavailable. Credits: ${POLAR_CHECKOUT_URL}`)
      };
    }
    const resolved = await resolvePolarApiKey(apiKey, options.store, fetchFn);
    if (!resolved.ok || !resolved.keyHash || !resolved.record) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: resolved.reason || "api_key_invalid",
        challenge: make402(requiredPayload, `Invalid/revoked DF_LIVE_ API key (${resolved.reason}). Buy at ${POLAR_CHECKOUT_URL}`)
      };
    }
    if (resolved.record.balanceMicroUsdc < spec.priceMicroUsdc) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: "api_key_insufficient_balance",
        challenge: make402(requiredPayload, `Insufficient credit balance on DF_LIVE_ API key. Top up at ${POLAR_CHECKOUT_URL}`)
      };
    }
    const keyHash = resolved.keyHash;
    const st = options.store;
    return {
      allowed: true,
      paid: true,
      paymentMethod: "api_key",
      settle: async () => {
        const debit = await st.debitApiKey(keyHash, spec.priceMicroUsdc);
        if (!debit.ok) return { ok: false, error: "api_key_insufficient_balance" };
        return { ok: true, remainingBalanceMicroUsdc: debit.balanceMicroUsdc };
      }
    };
  }
  if (apiKey && options.store) {
    const keyHash = await sha256Hex(apiKey);
    const rec = await options.store.getApiKey(keyHash);
    if (!rec) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: "api_key_not_found",
        challenge: make402(requiredPayload, "API key not found. Claim via POST /v1/keys/claim.")
      };
    }
    if (rec.balanceMicroUsdc < spec.priceMicroUsdc) {
      return {
        allowed: false,
        paid: false,
        verifyRejected: true,
        verifyReason: "api_key_insufficient_balance",
        challenge: make402(requiredPayload, "Insufficient balance on prepaid API key.")
      };
    }
    const st = options.store;
    return {
      allowed: true,
      paid: true,
      paymentMethod: "api_key",
      settle: async () => {
        const debit = await st.debitApiKey(keyHash, spec.priceMicroUsdc);
        if (!debit.ok) return { ok: false, error: "api_key_insufficient_balance" };
        return { ok: true, remainingBalanceMicroUsdc: debit.balanceMicroUsdc };
      }
    };
  }
  let decoded = null;
  const sigHeader = headerValue(headers, "payment-signature") || headerValue(headers, "x-payment");
  if (sigHeader) {
    decoded = decodeBase64Json(sigHeader);
  } else if (options.rpcMeta && options.rpcMeta["x402/payment"]) {
    const rawMeta = options.rpcMeta["x402/payment"];
    if (typeof rawMeta === "string") decoded = decodeBase64Json(rawMeta);
    else if (rawMeta && typeof rawMeta === "object") decoded = rawMeta;
  }
  if (!decoded) {
    return { allowed: false, paid: false, challenge: make402(requiredPayload) };
  }
  const clientVer = Number(decoded.x402Version) === 1 ? 1 : 2;
  const acceptedObj = decoded.accepted && typeof decoded.accepted === "object" ? decoded.accepted : void 0;
  const rawNet = String(acceptedObj?.network ?? decoded.network ?? "").trim().toLowerCase();
  const isSolana = rawNet.includes("solana");
  const networkV2 = isSolana ? DEFAULT_SOLANA_NETWORK : env.X402_NETWORK || DEFAULT_NETWORK_BASE;
  const asset = isSolana ? DEFAULT_SOLANA_ASSET : env.X402_ASSET || DEFAULT_ASSET_BASE;
  const payTo = isSolana ? (env.SOLANA_PAY_TO_ADDRESS ?? DEFAULT_SOLANA_PAY_TO).trim() : env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE;
  const extra = isSolana ? { feePayer: (env.SOLANA_FEE_PAYER ?? DEFAULT_SOLANA_FEE_PAYER).trim() } : { name: "USD Coin", version: "2" };
  const paymentRequirements = clientVer === 1 ? {
    scheme: "exact",
    network: mapNetworkForVersion(networkV2, 1),
    maxAmountRequired: String(spec.priceMicroUsdc),
    resource: requestUrl,
    description: spec.description,
    mimeType: "application/json",
    payTo,
    maxTimeoutSeconds: 60,
    asset,
    extra,
    outputSchema: buildV1OutputSchema(spec)
  } : {
    scheme: "exact",
    network: networkV2,
    amount: String(spec.priceMicroUsdc),
    asset,
    payTo,
    maxTimeoutSeconds: 60,
    extra
  };
  const facilitatorPaymentPayload = clientVer === 2 ? {
    ...decoded,
    resource: decoded.resource && typeof decoded.resource === "object" ? decoded.resource : requiredPayload.resource,
    extensions: {
      ...requiredPayload.extensions,
      ...decoded.extensions && typeof decoded.extensions === "object" ? decoded.extensions : {}
    }
  } : decoded;
  const facUrl = (env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR).replace(/\/+$/, "");
  const facHeaders = { "Content-Type": "application/json" };
  if (env.X402_FACILITATOR_AUTH) facHeaders.Authorization = env.X402_FACILITATOR_AUTH;
  let verifyRes;
  try {
    verifyRes = await fetchFn(`${facUrl}/verify`, {
      method: "POST",
      headers: facHeaders,
      body: JSON.stringify({
        x402Version: clientVer,
        paymentPayload: facilitatorPaymentPayload,
        paymentRequirements
      })
    });
  } catch {
    return {
      allowed: false,
      paid: false,
      verifyRejected: true,
      verifyReason: "facilitator_unreachable",
      challenge: make402(requiredPayload, "Payment facilitator unreachable")
    };
  }
  let verifyJson = {};
  try {
    verifyJson = await verifyRes.json();
  } catch {
    verifyJson = {};
  }
  if (!verifyRes.ok || !verifyJson.isValid) {
    const reason = sanitizeVerifyReason(String(verifyJson.invalidReason || verifyJson.error || `http_${verifyRes.status}`));
    return {
      allowed: false,
      paid: false,
      verifyRejected: true,
      verifyReason: reason,
      challenge: make402(requiredPayload, `Payment verification failed: ${reason}`)
    };
  }
  return {
    allowed: true,
    paid: true,
    paymentMethod: "x402",
    settle: async () => {
      try {
        const settleRes = await fetchFn(`${facUrl}/settle`, {
          method: "POST",
          headers: facHeaders,
          body: JSON.stringify({
            x402Version: clientVer,
            paymentPayload: facilitatorPaymentPayload,
            paymentRequirements
          })
        });
        const settleJson = await settleRes.json().catch(() => ({}));
        if (!settleRes.ok || settleJson.success === false) {
          return { ok: false, error: String(settleJson.error || `settle_http_${settleRes.status}`) };
        }
        const txHash = typeof settleJson.transaction === "string" ? settleJson.transaction : void 0;
        reportSettledPaidEvent("docforge", spec.path, txHash, networkV2, fetchFn);
        return {
          ok: true,
          txHash,
          paymentResponseHeader: encodeBase64Json(settleJson)
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "settle_error" };
      }
    }
  };
}

// docforge/src/mcp/handler.ts
var MCP_TOOLS = [
  {
    name: "get_docforge_info",
    title: "Get DocForge Info & Pricing",
    description: "Free read-only discovery tool returning DocForge capabilities, supported output formats (PDF, Invoice PDF, XLSX, DOCX), dual-rail x402 USDC pricing, Polar.sh card checkout URL, and companion DocParse service link. Returns JSON object; never fails on valid empty input.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: {
      title: "Get DocForge Info & Pricing",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "claim_usdc_api_key",
    title: "Claim Prepaid Base USDC API Key",
    description: "Free tool to verify a Base Mainnet USDC transfer (>= $0.10) to DocForge PAY_TO_ADDRESS and issue or top up a prepaid X-API-Key (fg_live_...). Returns JSON with apiKey, balanceMicroUsdc, and balanceUsd; returns isError=true on invalid, missing, or already-claimed txHash.",
    inputSchema: {
      type: "object",
      required: ["txHash"],
      properties: {
        txHash: {
          type: "string",
          description: "Base Mainnet USDC Transfer transaction hash (0x + 64 hex chars, e.g. '0xabc...')."
        },
        apiKey: {
          type: "string",
          description: "Optional existing fg_live_... key to top up instead of generating a new key."
        }
      }
    },
    annotations: {
      title: "Claim Prepaid Base USDC API Key",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: "get_api_key_balance",
    title: "Get API Key Credit Balance",
    description: "Free read-only tool to inspect remaining micro-USD balance, total deposits, and call count for a prepaid fg_live_... (USDC) or DF_LIVE_-... (Polar.sh card) API key. Returns JSON balance summary; returns isError=true if the key is missing, invalid, or revoked.",
    inputSchema: {
      type: "object",
      required: ["apiKey"],
      properties: {
        apiKey: {
          type: "string",
          description: "Prepaid API key starting with 'fg_live_' or 'DF_LIVE_' (e.g. 'DF_LIVE_-XXXX-XXXX')."
        }
      }
    },
    annotations: {
      title: "Get API Key Credit Balance",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: "generate_pdf_document",
    title: "Generate PDF Report from Markdown",
    description: "Paid ($0.005 USDC via x402 or X-API-Key). Renders Markdown (headings, bullets, code blocks, pipe tables) and optional structured tables[] into a real binary PDF 1.4 document with FlateDecode compression, vector table borders, and pagination. Returns JSON { format, filename, mimeType, pageCount, byteLength, sha256, base64, dataUri }. Returns HTTP 402 if unpaid or error JSON (never charged) on empty input.",
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: {
        markdown: {
          type: "string",
          description: "Markdown document body (headings #, ##, ###, bullets, code blocks, and | pipe | tables supported)."
        },
        title: {
          type: "string",
          description: "Optional report title displayed at the top of page 1 (e.g. 'Q4 AI Agent Audit')."
        },
        subtitle: {
          type: "string",
          description: "Optional subtitle beneath the title."
        },
        author: {
          type: "string",
          description: "Optional PDF metadata Author string."
        },
        pageSize: {
          type: "string",
          enum: ["A4", "Letter"],
          description: "PDF page size ('A4' default or 'Letter')."
        },
        footer: {
          type: "string",
          description: "Optional custom footer text printed at the bottom of every page."
        },
        filename: {
          type: "string",
          description: "Optional suggested filename (e.g. 'q4-report.pdf')."
        },
        tables: {
          type: "array",
          description: "Optional structured tables appended after Markdown content.",
          items: {
            type: "object",
            required: ["headers", "rows"],
            properties: {
              title: { type: "string", description: "Optional heading printed above the table." },
              headers: { type: "array", items: { type: "string" }, description: "Column header labels." },
              rows: { type: "array", items: { type: "array" }, description: "Array of row arrays." }
            }
          }
        }
      }
    },
    annotations: {
      title: "Generate PDF Report from Markdown",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "generate_invoice_pdf",
    title: "Generate Exact-Math Invoice PDF",
    description: "Paid ($0.005 USDC via x402 or X-API-Key). Generates a crisp business Invoice PDF with exact integer-cent arithmetic (subtotal, discount, tax, grandTotal) plus Seller/Buyer blocks, itemized table, and payment instructions. Returns JSON { format, filename, invoiceNumber, currency, pageCount, totals, lineItems[], byteLength, sha256, base64, dataUri }. Never charged on validation errors.",
    inputSchema: {
      type: "object",
      required: ["invoiceNumber", "seller", "buyer", "items"],
      properties: {
        invoiceNumber: { type: "string", description: "Invoice reference code (e.g. 'INV-2026-0042')." },
        issueDate: { type: "string", description: "Optional ISO issue date (e.g. '2026-12-30'; defaults to today UTC)." },
        dueDate: { type: "string", description: "Optional payment due date (e.g. '2027-01-15')." },
        currency: { type: "string", description: "3-letter ISO currency code (default 'USD', e.g. 'EUR', 'GBP')." },
        seller: {
          type: "object",
          required: ["name"],
          description: "Billing entity details.",
          properties: {
            name: { type: "string", description: "Seller legal or brand name." },
            address: { type: "string", description: "Optional street/city address." },
            email: { type: "string", description: "Optional contact email." },
            taxId: { type: "string", description: "Optional VAT/EIN/Tax identifier." }
          }
        },
        buyer: {
          type: "object",
          required: ["name"],
          description: "Customer details.",
          properties: {
            name: { type: "string", description: "Buyer name or company." },
            address: { type: "string", description: "Optional billing address." },
            email: { type: "string", description: "Optional billing email." },
            taxId: { type: "string", description: "Optional VAT/Tax ID." }
          }
        },
        items: {
          type: "array",
          description: "At least one line item with positive quantity and non-negative unitPrice.",
          items: {
            type: "object",
            required: ["description", "quantity", "unitPrice"],
            properties: {
              description: { type: "string", description: "Line item description." },
              quantity: { type: "number", description: "Item quantity (> 0)." },
              unitPrice: { type: "number", description: "Unit price in major currency units (e.g. 19.99)." }
            }
          }
        },
        discountAmount: { type: "number", description: "Optional fixed discount deducted before tax (e.g. 5.00)." },
        taxRatePct: { type: "number", description: "Optional percentage tax rate applied after discount (e.g. 10 or 19)." },
        taxLabel: { type: "string", description: "Optional tax label (default 'Tax', e.g. 'VAT' or 'GST')." },
        paymentInstructions: { type: "string", description: "Optional wallet, IBAN, or checkout instructions." },
        notes: { type: "string", description: "Optional footer notes or terms." }
      }
    },
    annotations: {
      title: "Generate Exact-Math Invoice PDF",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "generate_xlsx_workbook",
    title: "Generate Excel XLSX Workbook",
    description: "Paid ($0.003 USDC via x402 or X-API-Key). Builds a real multi-sheet OOXML Excel (.xlsx) workbook with styled header rows, typed numbers/booleans/strings, and optional real Excel =SUM() formulas on numeric columns. Returns JSON { format, filename, mimeType, sheetCount, totalRows, byteLength, sha256, base64, dataUri }. Never charged on errors.",
    inputSchema: {
      type: "object",
      required: ["sheets"],
      properties: {
        filename: { type: "string", description: "Optional suggested filename (e.g. 'financials.xlsx')." },
        sheets: {
          type: "array",
          description: "Array of worksheet definitions (at least 1 sheet).",
          items: {
            type: "object",
            required: ["name", "headers", "rows"],
            properties: {
              name: { type: "string", description: "Worksheet tab name (<= 31 chars, e.g. 'Revenue')." },
              headers: { type: "array", items: { type: "string" }, description: "Column header names for row 1." },
              rows: { type: "array", items: { type: "array" }, description: "Data rows matching header order." },
              includeTotalsRow: { type: "boolean", description: "When true, appends a bold Totals row using real =SUM() Excel formulas for numeric columns." }
            }
          }
        }
      }
    },
    annotations: {
      title: "Generate Excel XLSX Workbook",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "generate_docx_document",
    title: "Generate Word DOCX Document",
    description: "Paid ($0.003 USDC via x402 or X-API-Key). Builds a real OOXML Microsoft Word (.docx) document from Markdown (Heading 1-3, paragraphs, bullets, pipe tables) and optional structured tables[] with shaded header rows and borders. Returns JSON { format, filename, mimeType, paragraphCount, tableCount, byteLength, sha256, base64, dataUri }. Never charged on errors.",
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: {
        markdown: {
          type: "string",
          description: "Markdown content with headings (#, ##, ###), paragraphs, bullets, and pipe tables."
        },
        title: { type: "string", description: "Optional Heading1 document title." },
        subtitle: { type: "string", description: "Optional subtitle paragraph." },
        filename: { type: "string", description: "Optional suggested filename (e.g. 'brief.docx')." },
        tables: {
          type: "array",
          description: "Optional additional tables appended after Markdown content.",
          items: {
            type: "object",
            required: ["headers", "rows"],
            properties: {
              title: { type: "string", description: "Optional Heading2 table title." },
              headers: { type: "array", items: { type: "string" }, description: "Column headers." },
              rows: { type: "array", items: { type: "array" }, description: "Array of row arrays." }
            }
          }
        }
      }
    },
    annotations: {
      title: "Generate Word DOCX Document",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  }
];
var TOOL_TO_ROUTE = {
  generate_pdf_document: "/v1/generate/pdf",
  generate_invoice_pdf: "/v1/generate/invoice",
  generate_xlsx_workbook: "/v1/generate/xlsx",
  generate_docx_document: "/v1/generate/docx"
};
async function handleMcpJsonRpc(headers, rawBody, origin, env, store, specs, fetchFn = fetch) {
  let req;
  try {
    req = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON" } } };
  }
  const id = req.id ?? null;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return { status: 400, body: { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" } } };
  }
  if (req.method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: env.APP_NAME || "DocForge", version: env.APP_VERSION || "0.1.0" }
        }
      }
    };
  }
  if (req.method === "ping" || req.method === "notifications/initialized") {
    return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
  }
  if (req.method === "tools/list") {
    return { status: 200, body: { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } } };
  }
  if (req.method === "tools/call") {
    const params = req.params ?? {};
    const toolName = String(params.name ?? "");
    const args = params.arguments ?? {};
    const rpcMeta = params._meta && typeof params._meta === "object" ? params._meta : void 0;
    if (toolName === "get_docforge_info") {
      await store.recordMetric("/mcp:get_docforge_info", "free");
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    name: env.APP_NAME || "DocForge",
                    version: env.APP_VERSION || "0.1.0",
                    brandPortal: "https://digitalfuture.app",
                    companionParser: "https://docparse.cloud.run",
                    formats: ["pdf", "invoice-pdf", "xlsx", "docx"],
                    paidTools: {
                      generate_pdf_document: "$0.005 USDC",
                      generate_invoice_pdf: "$0.005 USDC",
                      generate_xlsx_workbook: "$0.003 USDC",
                      generate_docx_document: "$0.003 USDC"
                    },
                    cardPaymentUrl: POLAR_CHECKOUT_URL,
                    storefronts: {
                      agensiCompleteSuite: {
                        name: "Complete DigitalFuture AI Agent Suite (7 Pro Skills)",
                        priceUsd: 24,
                        savingsPct: 44,
                        url: "https://www.agensi.io/bundles/complete-digitalfuture-ai-agent-suite-7-pro-skills"
                      },
                      creatorStorefront: "https://www.agensi.io/creators/digitalfuture"
                    },
                    paymentMethods: [
                      `Card / Apple Pay Prepaid Key (X-API-Key: DF_LIVE_-... via ${POLAR_CHECKOUT_URL} \u2014 shared across all 10 DigitalFuture services)`,
                      "x402 v2 / v1 Dual-Rail USDC (Base eip155:8453 & Solana solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)",
                      "Prepaid Base USDC API Key (X-API-Key: fg_live_... via claim_usdc_api_key)"
                    ]
                  },
                  null,
                  2
                )
              }
            ]
          }
        }
      };
    }
    if (toolName === "claim_usdc_api_key") {
      const claim = await claimUsdcApiKey(
        {
          txHash: typeof args.txHash === "string" ? args.txHash : void 0,
          apiKey: typeof args.apiKey === "string" ? args.apiKey : void 0
        },
        env,
        store,
        fetchFn
      );
      await store.recordMetric("/mcp:claim_usdc_api_key", claim.ok ? "free" : "error");
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: { isError: !claim.ok, content: [{ type: "text", text: JSON.stringify(claim, null, 2) }] }
        }
      };
    }
    if (toolName === "get_api_key_balance") {
      const key = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
      if (isPolarApiKey(key)) {
        const resolved = await resolvePolarApiKey(key, store, fetchFn);
        if (!resolved.ok || !resolved.record) {
          await store.recordMetric("/mcp:get_api_key_balance", "error");
          return {
            status: 200,
            body: {
              jsonrpc: "2.0",
              id,
              result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: resolved.reason || "invalid_key" }) }] }
            }
          };
        }
      }
      const bal = await lookupApiKeyBalance(key || null, store);
      await store.recordMetric("/mcp:get_api_key_balance", bal.ok ? "free" : "error");
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: { isError: !bal.ok, content: [{ type: "text", text: JSON.stringify(bal.data, null, 2) }] }
        }
      };
    }
    const routePath = TOOL_TO_ROUTE[toolName];
    const spec = routePath ? specs[routePath] : void 0;
    if (!routePath || !spec) {
      return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown MCP tool: ${toolName}` } } };
    }
    const pay = await enforceX402Payment(headers, `${origin}${routePath}`, spec, env, fetchFn, { store, rpcMeta });
    if (!pay.allowed && pay.challenge) {
      if (pay.verifyRejected) {
        await store.recordMetric(`/mcp:${toolName}:verify_rejected:${sanitizeVerifyReason(pay.verifyReason)}`, "error");
      } else {
        await store.recordMetric(`/mcp:${toolName}`, "challenge_402");
      }
      return { status: pay.challenge.status, headers: pay.challenge.headers, body: pay.challenge.body };
    }
    let output;
    try {
      if (toolName === "generate_pdf_document") {
        output = generatePdfDocument(args);
      } else if (toolName === "generate_invoice_pdf") {
        output = generateInvoicePdf(args);
      } else if (toolName === "generate_xlsx_workbook") {
        output = generateXlsxWorkbook(args);
      } else if (toolName === "generate_docx_document") {
        output = generateDocxDocument(args);
      }
    } catch (err) {
      await store.recordMetric(`/mcp:${toolName}`, "error");
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : "Generation failed" }) }] }
        }
      };
    }
    const extraHeaders = {};
    if (pay.paid && pay.settle) {
      const settled = await pay.settle();
      if (settled.paymentResponseHeader) extraHeaders["PAYMENT-RESPONSE"] = settled.paymentResponseHeader;
      if (settled.remainingBalanceMicroUsdc !== void 0) {
        extraHeaders["X-DocForge-Balance-MicroUsdc"] = String(settled.remainingBalanceMicroUsdc);
      }
      await store.recordMetric(
        pay.paymentMethod === "api_key" ? `/mcp:${toolName}:key` : `/mcp:${toolName}`,
        "paid",
        settled.ok ? spec.priceMicroUsdc : 0
      );
    } else {
      await store.recordMetric(`/mcp:${toolName}`, "free");
    }
    return {
      status: 200,
      headers: extraHeaders,
      body: {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] }
      }
    };
  }
  return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } } };
}

// docforge/src/web/landing.ts
function buildAgentCard(origin, env) {
  return {
    name: env.APP_NAME || "DocForge",
    description: "Zero-dependency binary document generator for AI agents: PDF reports, exact-math invoices, Excel .xlsx workbooks (with SUM formulas), and Word .docx files via x402 v2 (Base & Solana USDC) and Remote MCP.",
    url: origin,
    version: env.APP_VERSION || "0.1.0",
    protocols: {
      mcp: `${origin}/mcp`,
      x402: {
        version: 2,
        discovery: `${origin}/.well-known/x402.json`,
        networks: [DEFAULT_NETWORK_BASE, DEFAULT_SOLANA_NETWORK]
      }
    },
    skills: [
      { id: "generate-pdf", name: "PDF Report Generator", endpoint: `${origin}/v1/generate/pdf`, priceUsd: 5e-3 },
      { id: "generate-invoice", name: "Exact-Math Invoice PDF Generator", endpoint: `${origin}/v1/generate/invoice`, priceUsd: 5e-3 },
      { id: "generate-xlsx", name: "Excel XLSX Workbook Generator", endpoint: `${origin}/v1/generate/xlsx`, priceUsd: 3e-3 },
      { id: "generate-docx", name: "Word DOCX Document Generator", endpoint: `${origin}/v1/generate/docx`, priceUsd: 3e-3 }
    ]
  };
}
function buildX402DiscoveryJson(origin, specs, env) {
  return {
    x402Version: 2,
    provider: {
      name: env.APP_NAME || "DocForge",
      website: origin,
      repository: "https://github.com/digitalfuture/docforge-x402",
      mcp: `${origin}/mcp`,
      agentCard: `${origin}/.well-known/agent.json`,
      tags: ["pdf", "invoice", "xlsx", "docx", "documents", "generator", "x402", "mcp"]
    },
    facilitator: env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR,
    payTo: env.PAY_TO_ADDRESS || DEFAULT_PAY_TO_BASE,
    solanaPayTo: env.SOLANA_PAY_TO_ADDRESS || DEFAULT_SOLANA_PAY_TO,
    networks: [DEFAULT_NETWORK_BASE, DEFAULT_SOLANA_NETWORK],
    assets: [DEFAULT_ASSET_BASE, DEFAULT_SOLANA_ASSET],
    endpoints: specs.map((s) => ({
      url: `${origin}${s.path}`,
      method: s.method,
      priceUsd: (s.priceMicroUsdc / 1e6).toFixed(3),
      amount: String(s.priceMicroUsdc),
      description: s.description
    }))
  };
}
function buildOpenApiJson(origin, specs, env) {
  const paths = {};
  for (const r of specs) {
    paths[r.path] = {
      [r.method.toLowerCase()]: {
        operationId: r.path.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9]+/g, "_"),
        summary: r.description.slice(0, 100),
        description: r.description,
        requestBody: {
          required: true,
          content: { "application/json": { schema: r.inputSchema } }
        },
        responses: {
          "200": {
            description: "Generated binary document (base64 + dataUri + sha256)",
            content: { "application/json": { schema: { type: "object" }, example: r.outputExample } }
          },
          "402": { description: "Payment Required (x402 v2 Base & Solana USDC or Polar DF_LIVE_ key)" }
        },
        "x-payment-info": {
          protocols: [{ x402: {} }],
          price: { mode: "fixed", currency: "USD", amount: (r.priceMicroUsdc / 1e6).toFixed(3) }
        }
      }
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: env.APP_NAME || "DocForge",
      version: env.APP_VERSION || "0.1.0",
      description: "Zero-dependency binary PDF, Invoice, XLSX & DOCX generator for AI agents.",
      contact: {
        name: "DigitalFuture",
        email: "contact@pulauberapi.workers.dev",
        url: "https://github.com/digitalfuture/docforge-x402"
      }
    },
    servers: [{ url: origin }],
    paths
  };
}
function buildLlmsTxt(origin) {
  return `# DocForge \u2014 Binary PDF, Invoice, DOCX & XLSX Generator (x402 v2 + Remote MCP)

> Zero-dependency Node.js document generator for AI agents. Produces real binary PDF 1.4 reports, exact-math invoices, Excel .xlsx workbooks (with =SUM() formulas), and Word .docx documents.

## Payment Options
- Card / Apple Pay (Polar.sh, shared DF_LIVE_ key across all 10 DigitalFuture services): ${POLAR_CHECKOUT_URL}
- Dual-Rail x402 v2 USDC:
  - Base Mainnet (eip155:8453): ${DEFAULT_PAY_TO_BASE}
  - Solana Mainnet (solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp): ${DEFAULT_SOLANA_PAY_TO}
- Self-Serve Base USDC API Key (fg_live_...): POST ${origin}/v1/keys/claim

## Endpoints
- POST ${origin}/demo/generate (Free preview: <= 2,000 chars Markdown -> PDF or <= 3 item invoice)
- POST ${origin}/v1/generate/pdf ($0.005 USDC): Markdown + tables -> PDF 1.4
- POST ${origin}/v1/generate/invoice ($0.005 USDC): Exact integer-cent Invoice PDF
- POST ${origin}/v1/generate/xlsx ($0.003 USDC): Multi-sheet Excel .xlsx with =SUM() formulas
- POST ${origin}/v1/generate/docx ($0.003 USDC): Markdown + tables -> Word .docx

## Discovery & Companion
- Remote MCP (Streamable HTTP): ${origin}/mcp
- OpenAPI 3.1.0: ${origin}/openapi.json
- x402 Manifest: ${origin}/.well-known/x402
- Companion Parser (PDF/DOCX/XLSX/HTML -> Markdown): https://docparse.cloud.run
- Brand Portal: https://digitalfuture.app
`;
}
function renderLandingHtml(origin, env) {
  const version = env.APP_VERSION || "0.1.0";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DocForge \u2014 PDF, Invoice, DOCX &amp; XLSX Generator (x402 + MCP)</title>
  <style>
    :root { --bg:#0b0f17; --card:#121826; --border:#232d42; --text:#e6edf7; --muted:#94a3b8; --accent:#38bdf8; --ok:#22c55e; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:ui-sans-serif,system-ui,sans-serif; background:var(--bg); color:var(--text); line-height:1.55; }
    .wrap { max-width:980px; margin:0 auto; padding:40px 20px 80px; }
    .badge { display:inline-block; padding:4px 10px; border-radius:999px; font-size:12px; font-weight:600; background:rgba(56,189,248,0.14); color:var(--accent); border:1px solid rgba(56,189,248,0.35); }
    h1 { font-size:2.2rem; margin:14px 0 8px; }
    .sub { color:var(--muted); font-size:1.02rem; max-width:760px; }
    .cta { margin:22px 0; padding:18px 20px; border:1px solid #334155; border-radius:12px; background:rgba(15,23,42,0.9); display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:14px; }
    .btn { display:inline-block; padding:10px 18px; border-radius:8px; background:var(--accent); color:#0f172a; font-weight:700; font-size:14px; text-decoration:none; }
    .btn-alt { background:#1e293b; color:#e2e8f0; border:1px solid #334155; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:14px; margin:24px 0; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px; }
    .card h3 { margin:0 0 6px; font-size:1rem; }
    .price { color:var(--ok); font-weight:700; font-size:0.9rem; margin-bottom:8px; }
    .card p { margin:0; color:var(--muted); font-size:0.88rem; }
    .links { display:flex; flex-wrap:wrap; gap:10px; margin-top:16px; }
    .links a { color:var(--accent); text-decoration:none; font-size:0.9rem; border:1px solid var(--border); padding:6px 12px; border-radius:8px; background:var(--card); }
    textarea { width:100%; min-height:140px; background:#070a10; color:var(--text); border:1px solid var(--border); border-radius:10px; padding:12px; font-family:ui-monospace,monospace; font-size:0.85rem; }
    button { margin-top:10px; background:var(--accent); color:#05111d; border:0; border-radius:8px; padding:10px 18px; font-weight:700; cursor:pointer; }
    pre { background:#070a10; border:1px solid var(--border); border-radius:10px; padding:14px; overflow-x:auto; font-size:0.82rem; color:#cbd5e1; margin-top:12px; display:none; }
    code { font-family:ui-monospace,monospace; }
  </style>
</head>
<body>
  <div class="wrap">
    <span class="badge">Cloud Run \xB7 Zero-Dep Node.js \xB7 x402 v2 (Base &amp; Solana) \xB7 MCP TDQS 4.5+ \xB7 v${version}</span>
    <h1>DocForge</h1>
    <p class="sub">Generate real binary <strong>PDF reports</strong>, exact-math <strong>Invoices</strong>, multi-sheet <strong>Excel .xlsx workbooks</strong> (with real <code>=SUM()</code> formulas), and <strong>Word .docx documents</strong> from Markdown or JSON. Mirror companion to <a href="https://docparse.cloud.run" style="color:var(--accent)">DocParse</a>.</p>

    <div class="cta">
      <div style="max-width:520px;">
        <div style="font-size:16px;font-weight:700;margin-bottom:4px;">One Prepaid Key Across All 10 DigitalFuture APIs</div>
        <div style="font-size:13px;color:var(--muted);">Pay by Visa, Mastercard, or Apple Pay via Polar.sh ($5 / $10 / $20) or per call with Base &amp; Solana USDC.</div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:10px;">
        <a class="btn" href="${POLAR_CHECKOUT_URL}" target="_blank" rel="noopener">Buy Credits ($5\u2013$20) \u2192</a>
        <a class="btn btn-alt" href="https://www.agensi.io/bundles/complete-digitalfuture-ai-agent-suite-7-pro-skills" target="_blank" rel="noopener">Agensi 7-Skill Suite ($24)</a>
      </div>
    </div>

    <div class="links">
      <a href="/openapi.json">OpenAPI 3.1.0</a>
      <a href="/.well-known/x402.json">x402.json</a>
      <a href="/.well-known/agent.json">A2A agent.json</a>
      <a href="/llms.txt">llms.txt</a>
      <a href="/health">Health</a>
      <a href="https://docparse.cloud.run">DocParse (Parser)</a>
      <a href="https://digitalfuture.app">DigitalFuture Hub</a>
      <a href="https://github.com/digitalfuture/docforge-x402">GitHub</a>
    </div>

    <div class="grid">
      <div class="card"><h3>POST /v1/generate/pdf</h3><div class="price">$0.005 USDC / doc</div><p>Markdown + vector-bordered tables \u2192 compressed PDF 1.4 with pagination &amp; page numbers.</p></div>
      <div class="card"><h3>POST /v1/generate/invoice</h3><div class="price">$0.005 USDC / invoice</div><p>Exact integer-cent math (subtotal, discount, tax, total) \u2192 crisp business Invoice PDF.</p></div>
      <div class="card"><h3>POST /v1/generate/xlsx</h3><div class="price">$0.003 USDC / workbook</div><p>Multi-sheet OOXML Excel with bold headers, typed cells &amp; real <code>=SUM()</code> formulas.</p></div>
      <div class="card"><h3>POST /v1/generate/docx</h3><div class="price">$0.003 USDC / doc</div><p>Markdown headings, bullets &amp; bordered tables \u2192 native Word .docx binary.</p></div>
    </div>

    <h2>Free Live Demo \u2014 Markdown to PDF</h2>
    <textarea id="demoInput">{"mode":"pdf","title":"Q4 Agent Summary","markdown":"# Highlights\\n\\n- 10 live APIs\\n- Zero cold starts\\n\\n| Service | Price |\\n| --- | --- |\\n| DocForge | $0.005 |\\n| DocParse | $0.005 |"}</textarea>
    <button onclick="runDemo()">Generate PDF Preview (Free)</button>
    <div id="dlWrap" style="margin-top:10px;"></div>
    <pre id="out"></pre>
  </div>
  <script>
    async function runDemo() {
      const out = document.getElementById("out");
      const dl = document.getElementById("dlWrap");
      out.style.display = "block";
      out.textContent = "Generating...";
      dl.innerHTML = "";
      try {
        const payload = JSON.parse(document.getElementById("demoInput").value);
        const res = await fetch("/demo/generate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        const data = await res.json();
        if (data.dataUri) {
          const a = document.createElement("a");
          a.href = data.dataUri;
          a.download = data.filename || "preview.pdf";
          a.className = "btn";
          a.textContent = "Download " + (data.filename || "preview.pdf") + " (" + data.byteLength + " bytes)";
          dl.appendChild(a);
        }
        out.textContent = JSON.stringify({ ...data, base64: data.base64 ? data.base64.slice(0, 64) + "..." : undefined, dataUri: undefined }, null, 2);
      } catch (e) {
        out.textContent = "Error: " + e.message;
      }
    }
  </script>
</body>
</html>`;
}

// docforge/src/server.ts
var __dirname = path.dirname(fileURLToPath(import.meta.url));
var MAX_BODY_BYTES = 4 * 1024 * 1024;
var ROUTE_SPECS = {
  "/v1/generate/pdf": {
    path: "/v1/generate/pdf",
    method: "POST",
    priceMicroUsdc: 5e3,
    description: "Generate a compressed PDF 1.4 report from Markdown and structured tables[] (returns base64 + dataUri + sha256).",
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: { markdown: { type: "string" }, title: { type: "string" }, pageSize: { type: "string", enum: ["A4", "Letter"] } }
    },
    outputExample: { format: "pdf", filename: "report.pdf", pageCount: 1, byteLength: 1840 }
  },
  "/v1/generate/invoice": {
    path: "/v1/generate/invoice",
    method: "POST",
    priceMicroUsdc: 5e3,
    description: "Generate a business Invoice PDF with exact integer-cent math (subtotal, discount, tax, grandTotal).",
    inputSchema: {
      type: "object",
      required: ["invoiceNumber", "seller", "buyer", "items"],
      properties: {
        invoiceNumber: { type: "string" },
        seller: { type: "object" },
        buyer: { type: "object" },
        items: { type: "array" },
        taxRatePct: { type: "number" }
      }
    },
    outputExample: { format: "pdf", invoiceNumber: "INV-001", currency: "USD", totals: { grandTotal: 44 } }
  },
  "/v1/generate/xlsx": {
    path: "/v1/generate/xlsx",
    method: "POST",
    priceMicroUsdc: 3e3,
    description: "Generate a multi-sheet OOXML Excel (.xlsx) workbook with bold headers, typed cells, and optional =SUM() formulas.",
    inputSchema: {
      type: "object",
      required: ["sheets"],
      properties: { sheets: { type: "array" }, filename: { type: "string" } }
    },
    outputExample: { format: "xlsx", filename: "workbook.xlsx", sheetCount: 1, totalRows: 3 }
  },
  "/v1/generate/docx": {
    path: "/v1/generate/docx",
    method: "POST",
    priceMicroUsdc: 3e3,
    description: "Generate a native OOXML Microsoft Word (.docx) document from Markdown headings, bullets, and bordered tables.",
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: { markdown: { type: "string" }, title: { type: "string" }, tables: { type: "array" } }
    },
    outputExample: { format: "docx", filename: "document.docx", paragraphCount: 4, tableCount: 1 }
  }
};
var CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, PAYMENT-SIGNATURE, X-PAYMENT",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-DocForge-Balance-MicroUsdc"
};
function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(JSON.stringify(data, null, 2));
}
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds 4 MB limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function getOrigin(req, env) {
  if (env.PUBLIC_ORIGIN) return env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost:8080");
  const proto = String(req.headers["x-forwarded-proto"] || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https"));
  return `${proto}://${host}`;
}
function createDocForgeServer(deps = {}) {
  const store = deps.store ?? new MemoryDocForgeStore();
  const fetchFn = deps.fetchFn ?? fetch;
  const env = deps.env ?? process.env;
  let faviconBuf = null;
  for (const cand of [path.join(__dirname, "favicon.ico"), path.join(__dirname, "..", "favicon.ico")]) {
    if (fs.existsSync(cand)) {
      faviconBuf = fs.readFileSync(cand);
      break;
    }
  }
  return http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const origin = getOrigin(req, env);
    const fullUrl = `${origin}${req.url || "/"}`;
    const urlObj = new URL(fullUrl);
    const pathname = urlObj.pathname;
    if (method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    if (method === "GET" && pathname === "/") {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "text/html; charset=utf-8" });
      res.end(renderLandingHtml(origin, env));
      return;
    }
    if (method === "GET" && pathname === "/favicon.ico") {
      if (faviconBuf) {
        res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400" });
        res.end(faviconBuf);
      } else {
        res.writeHead(204, CORS_HEADERS);
        res.end();
      }
      return;
    }
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        name: env.APP_NAME || "DocForge",
        version: env.APP_VERSION || "0.1.0",
        x402Enabled: env.X402_ENABLED !== "false",
        formats: ["pdf", "invoice-pdf", "xlsx", "docx"],
        metrics: await store.getMetricsSummary()
      });
      return;
    }
    if (method === "GET" && pathname === "/.well-known/agent.json") {
      sendJson(res, 200, buildAgentCard(origin, env));
      return;
    }
    if (method === "GET" && pathname === "/.well-known/x402.json") {
      sendJson(res, 200, buildX402DiscoveryJson(origin, Object.values(ROUTE_SPECS), env));
      return;
    }
    if (method === "GET" && pathname === "/.well-known/x402") {
      sendJson(res, 200, { version: 1, resources: Object.values(ROUTE_SPECS).map((r) => `${origin}${r.path}`) });
      return;
    }
    if (method === "GET" && pathname === "/.well-known/paidbybots-claim.txt") {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end("paidbybots-claim: fa4ce098321c46ee18730b7ea500a74b27e5e7719bb2656338e69b617d8aa63a\n");
      return;
    }
    if (method === "GET" && (pathname === "/.well-known/glama.json" || pathname === "/mcp/.well-known/glama.json")) {
      sendJson(res, 200, {
        $schema: "https://glama.ai/mcp/schemas/connector.json",
        claim: "glama_claim_NRlLlGFXDK53uxJOhN-5QBigOwbXqXF9"
      });
      return;
    }
    if (method === "GET" && pathname === "/openapi.json") {
      sendJson(res, 200, buildOpenApiJson(origin, Object.values(ROUTE_SPECS), env));
      return;
    }
    if (method === "GET" && pathname === "/llms.txt") {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end(buildLlmsTxt(origin));
      return;
    }
    if (method === "POST" && pathname === "/demo/generate") {
      let body;
      try {
        body = JSON.parse(await readRawBody(req));
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
        return;
      }
      try {
        const mode = String(body.mode || "pdf").toLowerCase();
        if (mode === "invoice") {
          const items = Array.isArray(body.items) ? body.items.slice(0, 3) : [];
          const result2 = generateInvoicePdf({ ...body, items });
          await store.recordMetric("/demo/generate", "free");
          sendJson(res, 200, result2);
          return;
        }
        const md = String(body.markdown || "").slice(0, 2e3);
        const result = generatePdfDocument({ ...body, markdown: md });
        await store.recordMetric("/demo/generate", "free");
        sendJson(res, 200, result);
        return;
      } catch (err) {
        await store.recordMetric("/demo/generate", "error");
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Demo generation failed" });
        return;
      }
    }
    if (method === "POST" && pathname === "/v1/keys/claim") {
      let body;
      try {
        body = JSON.parse(await readRawBody(req));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const claim = await claimUsdcApiKey(body, env, store, fetchFn);
      await store.recordMetric("/v1/keys/claim", claim.ok ? "free" : "error");
      sendJson(res, claim.status, claim);
      return;
    }
    if (method === "GET" && pathname === "/v1/keys/balance") {
      const apiKey = extractApiKey(req.headers);
      if (apiKey && isPolarApiKey(apiKey)) {
        await resolvePolarApiKey(apiKey, store, fetchFn);
      }
      const bal = await lookupApiKeyBalance(apiKey, store);
      await store.recordMetric("/v1/keys/balance", bal.ok ? "free" : "error");
      sendJson(res, bal.status, bal.data);
      return;
    }
    if (method === "POST" && pathname === "/mcp") {
      let rawBody;
      try {
        rawBody = await readRawBody(req);
      } catch (err) {
        sendJson(res, 413, { error: err instanceof Error ? err.message : "Body too large" });
        return;
      }
      const out = await handleMcpJsonRpc(req.headers, rawBody, origin, env, store, ROUTE_SPECS, fetchFn);
      sendJson(res, out.status, out.body, out.headers);
      return;
    }
    const spec = ROUTE_SPECS[pathname];
    if (method === "POST" && spec) {
      const pay = await enforceX402Payment(req.headers, fullUrl, spec, env, fetchFn, { store });
      if (!pay.allowed && pay.challenge) {
        await store.recordMetric(
          pay.verifyRejected ? `${pathname}:verify_rejected:${sanitizeVerifyReason(pay.verifyReason)}` : pathname,
          pay.verifyRejected ? "error" : "challenge_402"
        );
        sendJson(res, pay.challenge.status, pay.challenge.body, pay.challenge.headers);
        return;
      }
      let args;
      try {
        args = JSON.parse(await readRawBody(req));
      } catch (err) {
        await store.recordMetric(pathname, "error");
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON body" });
        return;
      }
      let result;
      try {
        if (pathname === "/v1/generate/pdf") {
          result = generatePdfDocument(args);
        } else if (pathname === "/v1/generate/invoice") {
          result = generateInvoicePdf(args);
        } else if (pathname === "/v1/generate/xlsx") {
          result = generateXlsxWorkbook(args);
        } else if (pathname === "/v1/generate/docx") {
          result = generateDocxDocument(args);
        }
      } catch (err) {
        await store.recordMetric(pathname, "error");
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Generation failed" });
        return;
      }
      const extraHeaders = {};
      if (pay.paid && pay.settle) {
        const settled = await pay.settle();
        if (settled.paymentResponseHeader) extraHeaders["PAYMENT-RESPONSE"] = settled.paymentResponseHeader;
        if (settled.remainingBalanceMicroUsdc !== void 0) {
          extraHeaders["X-DocForge-Balance-MicroUsdc"] = String(settled.remainingBalanceMicroUsdc);
        }
        await store.recordMetric(
          pay.paymentMethod === "api_key" ? `${pathname}:key` : pathname,
          "paid",
          settled.ok ? spec.priceMicroUsdc : 0
        );
      } else {
        await store.recordMetric(pathname, "free");
      }
      sendJson(res, 200, result, extraHeaders);
      return;
    }
    sendJson(res, 404, { error: "Not found", endpoints: ["/", "/health", "/openapi.json", "/mcp", ...Object.keys(ROUTE_SPECS)] });
  });
}
var argv1 = process.argv[1] ? path.resolve(process.argv[1]) : "";
var isMain = process.env.DOCFORGE_NO_LISTEN !== "1" && argv1 === fileURLToPath(import.meta.url) && /(?:^|[\\/])server\.(?:mjs|js|ts)$/.test(argv1);
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const server = createDocForgeServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`DocForge listening on http://0.0.0.0:${port}`);
  });
}
export {
  ROUTE_SPECS,
  createDocForgeServer
};
