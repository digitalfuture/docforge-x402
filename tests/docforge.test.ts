import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { createDocForgeServer } from "../src/server.js";
import { MemoryDocForgeStore } from "../src/storage/memory.js";
import { generateInvoicePdf, generatePdfDocument } from "../src/generators/pdf.js";
import { generateDocxDocument, generateXlsxWorkbook } from "../src/generators/office.js";

function extractZipEntryText(zipBuf: Buffer, targetName: string): string | null {
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (name === targetName) {
      const slice = zipBuf.subarray(dataStart, dataEnd);
      return (method === 8 ? zlib.inflateRawSync(slice) : slice).toString("utf8");
    }
    offset = dataEnd;
  }
  return null;
}

function inflateFirstPdfStreams(pdfBuf: Buffer): string {
  const chunks: string[] = [];
  let cursor = 0;
  const markerStart = Buffer.from("stream\n", "latin1");
  const markerEnd = Buffer.from("\nendstream", "latin1");
  while (cursor < pdfBuf.length) {
    const sIdx = pdfBuf.indexOf(markerStart, cursor);
    if (sIdx === -1) break;
    const dataStart = sIdx + markerStart.length;
    const eIdx = pdfBuf.indexOf(markerEnd, dataStart);
    if (eIdx === -1) break;
    try {
      chunks.push(zlib.inflateSync(pdfBuf.subarray(dataStart, eIdx)).toString("utf8"));
    } catch {
      // skip non-deflate
    }
    cursor = eIdx + markerEnd.length;
  }
  return chunks.join("\n");
}

test("PDF generator produces valid multi-page PDF 1.4 with FlateDecode headings & tables", () => {
  const longBody = Array.from({ length: 65 }, (_, i) => `Paragraph line ${i + 1} reporting verified metrics.`).join("\n\n");
  const res = generatePdfDocument({
    title: "Q4 Audit Report",
    subtitle: "Autonomous AI Infrastructure",
    markdown: `# Overview\n\n${longBody}\n\n| Service | Price |\n| --- | --- |\n| DocForge | $0.005 |`,
    pageSize: "A4",
  });
  assert.equal(res.format, "pdf");
  assert.equal(res.mimeType, "application/pdf");
  assert.ok(res.pageCount >= 2, `expected multi-page PDF, got ${res.pageCount}`);
  assert.equal(res.sha256.length, 64);
  const buf = Buffer.from(res.base64, "base64");
  assert.ok(buf.subarray(0, 8).toString("latin1").startsWith("%PDF-1.4"));
  const tail = buf.subarray(buf.length - 120).toString("utf8");
  assert.ok(tail.includes("startxref") && tail.includes("%%EOF"));
  assert.ok(buf.includes(Buffer.from("xref\n")));
  const decoded = inflateFirstPdfStreams(buf);
  assert.ok(decoded.includes("Q4 Audit Report"));
  assert.ok(decoded.includes("DocForge"));
});

test("Invoice PDF uses exact integer-cent math and renders itemized totals", () => {
  const inv = generateInvoicePdf({
    invoiceNumber: "INV-2026-0042",
    currency: "USD",
    seller: { name: "DigitalFuture", email: "contact@pulauberapi.workers.dev" },
    buyer: { name: "Acme AI Labs" },
    items: [
      { description: "Pro API Pack", quantity: 2, unitPrice: 19.99 },
      { description: "Setup Fee", quantity: 1, unitPrice: 5.02 },
    ],
    discountAmount: 5.0,
    taxRatePct: 10,
    taxLabel: "VAT",
  });
  assert.deepEqual(inv.totals, {
    subtotal: 45,
    discount: 5,
    taxableAmount: 40,
    taxRatePct: 10,
    taxAmount: 4,
    grandTotal: 44,
  });
  const buf = Buffer.from(inv.base64, "base64");
  assert.ok(buf.subarray(0, 8).toString("latin1").startsWith("%PDF-1.4"));
  const decoded = inflateFirstPdfStreams(buf);
  assert.ok(decoded.includes("INV-2026-0042") && decoded.includes("$44.00"));
});

test("XLSX and DOCX generators emit valid OOXML ZIP archives with SUM formulas and Word tables", () => {
  const xlsx = generateXlsxWorkbook({
    filename: "rev.xlsx",
    sheets: [
      {
        name: "Revenue",
        headers: ["Service", "Amount"],
        rows: [["AgentGuard", 12.5], ["DocForge", 7.5]],
        includeTotalsRow: true,
      },
    ],
  });
  const xBuf = Buffer.from(xlsx.base64, "base64");
  assert.equal(xBuf.readUInt32LE(0), 0x04034b50);
  const sheetXml = extractZipEntryText(xBuf, "xl/worksheets/sheet1.xml");
  assert.ok(sheetXml);
  assert.ok(sheetXml.includes("<f>SUM(B2:B3)</f>"));
  assert.ok(sheetXml.includes("AgentGuard"));

  const docx = generateDocxDocument({
    title: "Policy Brief",
    markdown: "# Section One\n\n- Bullet item\n\n| Key | Val |\n| --- | --- |\n| Status | Live |",
  });
  const dBuf = Buffer.from(docx.base64, "base64");
  assert.equal(dBuf.readUInt32LE(0), 0x04034b50);
  const docXml = extractZipEntryText(dBuf, "word/document.xml");
  assert.ok(docXml);
  assert.ok(docXml.includes('w:val="Heading1"') && docXml.includes("<w:tbl>") && docXml.includes("Status"));
});

test("HTTP server serves discovery, pure dual-rail x402 v2 402, Polar DF_LIVE_, fg_live_, demo & 7/7 TDQS MCP tools", async () => {
  const store = new MemoryDocForgeStore();
  let polarCalls = 0;
  const mockFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes("api.polar.sh")) {
      polarCalls += 1;
      return new Response(
        JSON.stringify({
          id: "lk_fg_1",
          customer_id: "cust_1",
          benefit_id: "264ca6aa-96c5-4e1b-8a08-b2554665327d",
          display_key: "DF_LIVE_-****-TEST",
          status: "granted",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("mainnet.base.org")) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            status: "0x1",
            logs: [
              {
                address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                topics: [
                  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
                  "0x0000000000000000000000001111111111111111111111111111111111111111",
                  "0x00000000000000000000000009e9519dc2b8492e5a272945e15d70199b8af6b4",
                ],
                data: "0x" + (250_000).toString(16),
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const server = createDocForgeServer({
    store,
    fetchFn: mockFetch,
    env: {
      APP_NAME: "DocForge",
      APP_VERSION: "0.1.0",
      PAY_TO_ADDRESS: "0x09E9519dC2b8492E5A272945e15d70199B8aF6B4",
      X402_ENABLED: "true",
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Discovery endpoints
    for (const p of ["/", "/health", "/openapi.json", "/.well-known/x402", "/.well-known/x402.json", "/.well-known/agent.json", "/llms.txt", "/favicon.ico"]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `Expected 200 on ${p}`);
    }
    const oapi = (await (await fetch(`${base}/openapi.json`)).json()) as {
      info: { contact: { email: string } };
      paths: Record<string, { post: { "x-payment-info": object } }>;
    };
    assert.equal(oapi.info.contact.email, "contact@pulauberapi.workers.dev");
    assert.equal(Object.keys(oapi.paths).length, 4);
    assert.ok(oapi.paths["/v1/generate/pdf"].post["x-payment-info"]);

    const wk = (await (await fetch(`${base}/.well-known/x402`)).json()) as { resources: string[] };
    assert.equal(wk.resources.length, 4);

    // 2. Pure dual-rail x402 v2 challenge (NO maxAmountRequired)
    const c402 = await fetch(`${base}/v1/generate/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markdown: "# Hi" }),
    });
    assert.equal(c402.status, 402);
    assert.ok(c402.headers.get("payment-required"));
    const body402 = (await c402.json()) as { accepts: Array<Record<string, unknown>> };
    assert.equal(body402.accepts.length, 2);
    assert.equal(body402.accepts[0].network, "eip155:8453");
    assert.equal(body402.accepts[1].network, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    assert.equal("maxAmountRequired" in body402.accepts[0], false);
    assert.equal("maxAmountRequired" in body402.accepts[1], false);

    // 3. Free demo endpoint
    const demo = await fetch(`${base}/demo/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "pdf", title: "Demo", markdown: "# Hello" }),
    });
    assert.equal(demo.status, 200);
    const demoJson = (await demo.json()) as { format: string; byteLength: number };
    assert.equal(demoJson.format, "pdf");
    assert.ok(demoJson.byteLength > 200);

    // 4. Polar.sh DF_LIVE_ key provisions & debits $0.005
    const polRes = await fetch(`${base}/v1/generate/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "DF_LIVE_-TEST-001" },
      body: JSON.stringify({ markdown: "# Paid PDF" }),
    });
    assert.equal(polRes.status, 200);
    assert.equal(polRes.headers.get("x-docforge-balance-microusdc"), "4995000");
    assert.equal(polarCalls, 1);

    // 5. Self-serve Base USDC fg_live_ key claim + balance + debit
    const claim = (await (
      await fetch(`${base}/v1/keys/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ txHash: "0x" + "ab".repeat(32) }),
      })
    ).json()) as { ok: boolean; apiKey: string; balanceMicroUsdc: number };
    assert.equal(claim.ok, true);
    assert.ok(claim.apiKey.startsWith("fg_live_"));
    assert.equal(claim.balanceMicroUsdc, 250_000);

    const xlsxPaid = await fetch(`${base}/v1/generate/xlsx`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": claim.apiKey },
      body: JSON.stringify({ sheets: [{ name: "S1", headers: ["A", "B"], rows: [["x", 5]], includeTotalsRow: true }] }),
    });
    assert.equal(xlsxPaid.status, 200);
    assert.equal(xlsxPaid.headers.get("x-docforge-balance-microusdc"), "247000");

    // 6. MCP tools/list (7/7 strict verb_noun + annotations) + tools/call
    const listJson = (await (
      await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    ).json()) as { result: { tools: Array<{ name: string; title: string; annotations: object }> } };
    assert.equal(listJson.result.tools.length, 7);
    for (const t of listJson.result.tools) {
      assert.ok(t.name.includes("_"), `Expected verb_noun snake_case: ${t.name}`);
      assert.ok(t.title && t.annotations);
    }

    const infoJson = (await (
      await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_docforge_info", arguments: {} } }),
      })
    ).json()) as { result: { content: Array<{ text: string }> } };
    const infoParsed = JSON.parse(infoJson.result.content[0].text) as { name: string; formats: string[] };
    assert.equal(infoParsed.name, "DocForge");
    assert.equal(infoParsed.formats.length, 4);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
