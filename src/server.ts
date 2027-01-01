import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Env,
  GenerateDocxInput,
  GenerateInvoiceInput,
  GeneratePdfInput,
  GenerateXlsxInput,
} from "./types.js";
import { MemoryDocForgeStore, type DocForgeStore } from "./storage/memory.js";
import { generateInvoicePdf, generatePdfDocument } from "./generators/pdf.js";
import { generateDocxDocument, generateXlsxWorkbook } from "./generators/office.js";
import { enforceX402Payment, sanitizeVerifyReason, type X402RouteSpec } from "./x402/middleware.js";
import { claimUsdcApiKey, extractApiKey, lookupApiKeyBalance } from "./keys/usdc-keys.js";
import { isPolarApiKey, resolvePolarApiKey } from "./keys/polar-keys.js";
import { handleMcpJsonRpc } from "./mcp/handler.js";
import {
  buildAgentCard,
  buildLlmsTxt,
  buildOpenApiJson,
  buildX402DiscoveryJson,
  renderLandingHtml,
} from "./web/landing.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB JSON body

export const ROUTE_SPECS: Record<string, X402RouteSpec> = {
  "/v1/generate/pdf": {
    path: "/v1/generate/pdf",
    method: "POST",
    priceMicroUsdc: 5000,
    description: "Generate a compressed PDF 1.4 report from Markdown and structured tables[] (returns base64 + dataUri + sha256).",
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: { markdown: { type: "string" }, title: { type: "string" }, pageSize: { type: "string", enum: ["A4", "Letter"] } },
    },
    outputExample: { format: "pdf", filename: "report.pdf", pageCount: 1, byteLength: 1840 },
  },
  "/v1/generate/invoice": {
    path: "/v1/generate/invoice",
    method: "POST",
    priceMicroUsdc: 5000,
    description: "Generate a business Invoice PDF with exact integer-cent math (subtotal, discount, tax, grandTotal).",
    inputSchema: {
      type: "object",
      required: ["invoiceNumber", "seller", "buyer", "items"],
      properties: {
        invoiceNumber: { type: "string" },
        seller: { type: "object" },
        buyer: { type: "object" },
        items: { type: "array" },
        taxRatePct: { type: "number" },
      },
    },
    outputExample: { format: "pdf", invoiceNumber: "INV-001", currency: "USD", totals: { grandTotal: 44.0 } },
  },
  "/v1/generate/xlsx": {
    path: "/v1/generate/xlsx",
    method: "POST",
    priceMicroUsdc: 3000,
    description: "Generate a multi-sheet OOXML Excel (.xlsx) workbook with bold headers, typed cells, and optional =SUM() formulas.",
    inputSchema: {
      type: "object",
      required: ["sheets"],
      properties: { sheets: { type: "array" }, filename: { type: "string" } },
    },
    outputExample: { format: "xlsx", filename: "workbook.xlsx", sheetCount: 1, totalRows: 3 },
  },
  "/v1/generate/docx": {
    path: "/v1/generate/docx",
    method: "POST",
    priceMicroUsdc: 3000,
    description: "Generate a native OOXML Microsoft Word (.docx) document from Markdown headings, bullets, and bordered tables.",
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: { markdown: { type: "string" }, title: { type: "string" }, tables: { type: "array" } },
    },
    outputExample: { format: "docx", filename: "document.docx", paragraphCount: 4, tableCount: 1 },
  },
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, PAYMENT-SIGNATURE, X-PAYMENT",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-DocForge-Balance-MicroUsdc",
};

function sendJson(res: ServerResponse, status: number, data: unknown, extraHeaders: Record<string, string> = {}) {
  res.writeHead(status, { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(JSON.stringify(data, null, 2));
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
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

function getOrigin(req: IncomingMessage, env: Env): string {
  if (env.PUBLIC_ORIGIN) return env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost:8080");
  const proto = String(req.headers["x-forwarded-proto"] || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https"));
  return `${proto}://${host}`;
}

export interface ServerDeps {
  store?: DocForgeStore;
  fetchFn?: typeof fetch;
  env?: Env;
}

export function createDocForgeServer(deps: ServerDeps = {}) {
  const store = deps.store ?? new MemoryDocForgeStore();
  const fetchFn = deps.fetchFn ?? fetch;
  const env: Env = deps.env ?? (process.env as unknown as Env);

  let faviconBuf: Buffer | null = null;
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
        metrics: await store.getMetricsSummary(),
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
        claim: "glama_claim_NRlLlGFXDK53uxJOhN-5QBigOwbXqXF9",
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

    // Free demo endpoint (max 2,000 chars Markdown or <= 3 invoice items)
    if (method === "POST" && pathname === "/demo/generate") {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readRawBody(req)) as Record<string, unknown>;
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
        return;
      }
      try {
        const mode = String(body.mode || "pdf").toLowerCase();
        if (mode === "invoice") {
          const items = Array.isArray(body.items) ? body.items.slice(0, 3) : [];
          const result = generateInvoicePdf({ ...(body as unknown as GenerateInvoiceInput), items: items as GenerateInvoiceInput["items"] });
          await store.recordMetric("/demo/generate", "free");
          sendJson(res, 200, result);
          return;
        }
        const md = String(body.markdown || "").slice(0, 2000);
        const result = generatePdfDocument({ ...(body as unknown as GeneratePdfInput), markdown: md });
        await store.recordMetric("/demo/generate", "free");
        sendJson(res, 200, result);
        return;
      } catch (err) {
        await store.recordMetric("/demo/generate", "error");
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Demo generation failed" });
        return;
      }
    }

    // Self-serve Base USDC API keys
    if (method === "POST" && pathname === "/v1/keys/claim") {
      let body: { txHash?: string; apiKey?: string };
      try {
        body = JSON.parse(await readRawBody(req)) as { txHash?: string; apiKey?: string };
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

    // Remote MCP endpoint
    if (method === "POST" && pathname === "/mcp") {
      let rawBody: string;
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

    // Paid REST routes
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

      let args: Record<string, unknown>;
      try {
        args = JSON.parse(await readRawBody(req)) as Record<string, unknown>;
      } catch (err) {
        await store.recordMetric(pathname, "error");
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON body" });
        return;
      }

      let result: unknown;
      try {
        if (pathname === "/v1/generate/pdf") {
          result = generatePdfDocument(args as unknown as GeneratePdfInput);
        } else if (pathname === "/v1/generate/invoice") {
          result = generateInvoicePdf(args as unknown as GenerateInvoiceInput);
        } else if (pathname === "/v1/generate/xlsx") {
          result = generateXlsxWorkbook(args as unknown as GenerateXlsxInput);
        } else if (pathname === "/v1/generate/docx") {
          result = generateDocxDocument(args as unknown as GenerateDocxInput);
        }
      } catch (err) {
        await store.recordMetric(pathname, "error");
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Generation failed" });
        return;
      }

      const extraHeaders: Record<string, string> = {};
      if (pay.paid && pay.settle) {
        const settled = await pay.settle();
        if (settled.paymentResponseHeader) extraHeaders["PAYMENT-RESPONSE"] = settled.paymentResponseHeader;
        if (settled.remainingBalanceMicroUsdc !== undefined) {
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

// Start server when executed directly (Cloud Run Starter / npm start)
const argv1 = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isMain =
  process.env.DOCFORGE_NO_LISTEN !== "1" &&
  argv1 === fileURLToPath(import.meta.url) &&
  /(?:^|[\\/])server\.(?:mjs|js|ts)$/.test(argv1);
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const server = createDocForgeServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`DocForge listening on http://0.0.0.0:${port}`);
  });
}
