import type { Env, GenerateDocxInput, GenerateInvoiceInput, GeneratePdfInput, GenerateXlsxInput } from "../types.js";
import type { DocForgeStore } from "../storage/memory.js";
import { generateInvoicePdf, generatePdfDocument } from "../generators/pdf.js";
import { generateDocxDocument, generateXlsxWorkbook } from "../generators/office.js";
import { enforceX402Payment, sanitizeVerifyReason, type X402RouteSpec } from "../x402/middleware.js";
import { claimUsdcApiKey, lookupApiKeyBalance } from "../keys/usdc-keys.js";
import { isPolarApiKey, POLAR_CHECKOUT_URL, resolvePolarApiKey } from "../keys/polar-keys.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Strictly follows AGENTS.md Section 6 (TDQS 4.5+ / Grade A from Day 1):
 * - 100% snake_case verb_noun naming across all 7 tools
 * - Top-level title + full annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint)
 * - Clear output format and error behavior descriptions
 * - Rich inputSchema property descriptions, constraints & examples
 */
export const MCP_TOOLS = [
  {
    name: "get_docforge_info",
    title: "Get DocForge Info & Pricing",
    description:
      "Free read-only discovery tool returning DocForge capabilities, supported output formats (PDF, Invoice PDF, XLSX, DOCX), dual-rail x402 USDC pricing, Polar.sh card checkout URL, and companion DocParse service link. Returns JSON object; never fails on valid empty input.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: {
      title: "Get DocForge Info & Pricing",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "claim_usdc_api_key",
    title: "Claim Prepaid Base USDC API Key",
    description:
      "Free tool to verify a Base Mainnet USDC transfer (>= $0.10) to DocForge PAY_TO_ADDRESS and issue or top up a prepaid X-API-Key (fg_live_...). Returns JSON with apiKey, balanceMicroUsdc, and balanceUsd; returns isError=true on invalid, missing, or already-claimed txHash.",
    inputSchema: {
      type: "object",
      required: ["txHash"],
      properties: {
        txHash: {
          type: "string",
          description: "Base Mainnet USDC Transfer transaction hash (0x + 64 hex chars, e.g. '0xabc...').",
        },
        apiKey: {
          type: "string",
          description: "Optional existing fg_live_... key to top up instead of generating a new key.",
        },
      },
    },
    annotations: {
      title: "Claim Prepaid Base USDC API Key",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "get_api_key_balance",
    title: "Get API Key Credit Balance",
    description:
      "Free read-only tool to inspect remaining micro-USD balance, total deposits, and call count for a prepaid fg_live_... (USDC) or DF_LIVE_-... (Polar.sh card) API key. Returns JSON balance summary; returns isError=true if the key is missing, invalid, or revoked.",
    inputSchema: {
      type: "object",
      required: ["apiKey"],
      properties: {
        apiKey: {
          type: "string",
          description: "Prepaid API key starting with 'fg_live_' or 'DF_LIVE_' (e.g. 'DF_LIVE_-XXXX-XXXX').",
        },
      },
    },
    annotations: {
      title: "Get API Key Credit Balance",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "generate_pdf_document",
    title: "Generate PDF Report from Markdown",
    description:
      "Paid ($0.005 USDC via x402 or X-API-Key). Renders Markdown (headings, bullets, code blocks, pipe tables) and optional structured tables[] into a real binary PDF 1.4 document with FlateDecode compression, vector table borders, and pagination. Returns JSON { format, filename, mimeType, pageCount, byteLength, sha256, base64, dataUri }. Returns HTTP 402 if unpaid or error JSON (never charged) on empty input.",
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: {
        markdown: {
          type: "string",
          description: "Markdown document body (headings #, ##, ###, bullets, code blocks, and | pipe | tables supported).",
        },
        title: {
          type: "string",
          description: "Optional report title displayed at the top of page 1 (e.g. 'Q4 AI Agent Audit').",
        },
        subtitle: {
          type: "string",
          description: "Optional subtitle beneath the title.",
        },
        author: {
          type: "string",
          description: "Optional PDF metadata Author string.",
        },
        pageSize: {
          type: "string",
          enum: ["A4", "Letter"],
          description: "PDF page size ('A4' default or 'Letter').",
        },
        footer: {
          type: "string",
          description: "Optional custom footer text printed at the bottom of every page.",
        },
        filename: {
          type: "string",
          description: "Optional suggested filename (e.g. 'q4-report.pdf').",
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
              rows: { type: "array", items: { type: "array" }, description: "Array of row arrays." },
            },
          },
        },
      },
    },
    annotations: {
      title: "Generate PDF Report from Markdown",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "generate_invoice_pdf",
    title: "Generate Exact-Math Invoice PDF",
    description:
      "Paid ($0.005 USDC via x402 or X-API-Key). Generates a crisp business Invoice PDF with exact integer-cent arithmetic (subtotal, discount, tax, grandTotal) plus Seller/Buyer blocks, itemized table, and payment instructions. Returns JSON { format, filename, invoiceNumber, currency, pageCount, totals, lineItems[], byteLength, sha256, base64, dataUri }. Never charged on validation errors.",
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
            taxId: { type: "string", description: "Optional VAT/EIN/Tax identifier." },
          },
        },
        buyer: {
          type: "object",
          required: ["name"],
          description: "Customer details.",
          properties: {
            name: { type: "string", description: "Buyer name or company." },
            address: { type: "string", description: "Optional billing address." },
            email: { type: "string", description: "Optional billing email." },
            taxId: { type: "string", description: "Optional VAT/Tax ID." },
          },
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
              unitPrice: { type: "number", description: "Unit price in major currency units (e.g. 19.99)." },
            },
          },
        },
        discountAmount: { type: "number", description: "Optional fixed discount deducted before tax (e.g. 5.00)." },
        taxRatePct: { type: "number", description: "Optional percentage tax rate applied after discount (e.g. 10 or 19)." },
        taxLabel: { type: "string", description: "Optional tax label (default 'Tax', e.g. 'VAT' or 'GST')." },
        paymentInstructions: { type: "string", description: "Optional wallet, IBAN, or checkout instructions." },
        notes: { type: "string", description: "Optional footer notes or terms." },
      },
    },
    annotations: {
      title: "Generate Exact-Math Invoice PDF",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "generate_xlsx_workbook",
    title: "Generate Excel XLSX Workbook",
    description:
      "Paid ($0.003 USDC via x402 or X-API-Key). Builds a real multi-sheet OOXML Excel (.xlsx) workbook with styled header rows, typed numbers/booleans/strings, and optional real Excel =SUM() formulas on numeric columns. Returns JSON { format, filename, mimeType, sheetCount, totalRows, byteLength, sha256, base64, dataUri }. Never charged on errors.",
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
              includeTotalsRow: { type: "boolean", description: "When true, appends a bold Totals row using real =SUM() Excel formulas for numeric columns." },
            },
          },
        },
      },
    },
    annotations: {
      title: "Generate Excel XLSX Workbook",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "generate_docx_document",
    title: "Generate Word DOCX Document",
    description:
      "Paid ($0.003 USDC via x402 or X-API-Key). Builds a real OOXML Microsoft Word (.docx) document from Markdown (Heading 1-3, paragraphs, bullets, pipe tables) and optional structured tables[] with shaded header rows and borders. Returns JSON { format, filename, mimeType, paragraphCount, tableCount, byteLength, sha256, base64, dataUri }. Never charged on errors.",
    inputSchema: {
      type: "object",
      required: ["markdown"],
      properties: {
        markdown: {
          type: "string",
          description: "Markdown content with headings (#, ##, ###), paragraphs, bullets, and pipe tables.",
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
              rows: { type: "array", items: { type: "array" }, description: "Array of row arrays." },
            },
          },
        },
      },
    },
    annotations: {
      title: "Generate Word DOCX Document",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

const TOOL_TO_ROUTE: Record<string, string> = {
  generate_pdf_document: "/v1/generate/pdf",
  generate_invoice_pdf: "/v1/generate/invoice",
  generate_xlsx_workbook: "/v1/generate/xlsx",
  generate_docx_document: "/v1/generate/docx",
};

export async function handleMcpJsonRpc(
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  origin: string,
  env: Env,
  store: DocForgeStore,
  specs: Record<string, X402RouteSpec>,
  fetchFn: typeof fetch = fetch
): Promise<{ status: number; headers?: Record<string, string>; body: Record<string, unknown> }> {
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(rawBody) as JsonRpcRequest;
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
          serverInfo: { name: env.APP_NAME || "DocForge", version: env.APP_VERSION || "0.1.0" },
        },
      },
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
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const rpcMeta =
      params._meta && typeof params._meta === "object"
        ? (params._meta as Record<string, unknown>)
        : undefined;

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
                    brandPortal: "https://digitalfuture.cloud.run",
                    companionParser: "https://docparse.cloud.run",
                    formats: ["pdf", "invoice-pdf", "xlsx", "docx"],
                    paidTools: {
                      generate_pdf_document: "$0.005 USDC",
                      generate_invoice_pdf: "$0.005 USDC",
                      generate_xlsx_workbook: "$0.003 USDC",
                      generate_docx_document: "$0.003 USDC",
                    },
                    cardPaymentUrl: POLAR_CHECKOUT_URL,
                    storefronts: {
                      agensiCompleteSuite: {
                        name: "Complete DigitalFuture AI Agent Suite (7 Pro Skills)",
                        priceUsd: 24,
                        savingsPct: 44,
                        url: "https://www.agensi.io/bundles/complete-digitalfuture-ai-agent-suite-7-pro-skills",
                      },
                      creatorStorefront: "https://www.agensi.io/creators/digitalfuture",
                    },
                    paymentMethods: [
                      `Card / Apple Pay Prepaid Key (X-API-Key: DF_LIVE_-... via ${POLAR_CHECKOUT_URL} — shared across all 10 DigitalFuture services)`,
                      "x402 v2 / v1 Dual-Rail USDC (Base eip155:8453 & Solana solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)",
                      "Prepaid Base USDC API Key (X-API-Key: fg_live_... via claim_usdc_api_key)",
                    ],
                  },
                  null,
                  2
                ),
              },
            ],
          },
        },
      };
    }

    if (toolName === "claim_usdc_api_key") {
      const claim = await claimUsdcApiKey(
        {
          txHash: typeof args.txHash === "string" ? args.txHash : undefined,
          apiKey: typeof args.apiKey === "string" ? args.apiKey : undefined,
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
          result: { isError: !claim.ok, content: [{ type: "text", text: JSON.stringify(claim, null, 2) }] },
        },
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
              result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: resolved.reason || "invalid_key" }) }] },
            },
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
          result: { isError: !bal.ok, content: [{ type: "text", text: JSON.stringify(bal.data, null, 2) }] },
        },
      };
    }

    const routePath = TOOL_TO_ROUTE[toolName];
    const spec = routePath ? specs[routePath] : undefined;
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

    let output: unknown;
    try {
      if (toolName === "generate_pdf_document") {
        output = generatePdfDocument(args as unknown as GeneratePdfInput);
      } else if (toolName === "generate_invoice_pdf") {
        output = generateInvoicePdf(args as unknown as GenerateInvoiceInput);
      } else if (toolName === "generate_xlsx_workbook") {
        output = generateXlsxWorkbook(args as unknown as GenerateXlsxInput);
      } else if (toolName === "generate_docx_document") {
        output = generateDocxDocument(args as unknown as GenerateDocxInput);
      }
    } catch (err) {
      await store.recordMetric(`/mcp:${toolName}`, "error");
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : "Generation failed" }) }] },
        },
      };
    }

    const extraHeaders: Record<string, string> = {};
    if (pay.paid && pay.settle) {
      const settled = await pay.settle();
      if (settled.paymentResponseHeader) extraHeaders["PAYMENT-RESPONSE"] = settled.paymentResponseHeader;
      if (settled.remainingBalanceMicroUsdc !== undefined) {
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
        result: { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] },
      },
    };
  }

  return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } } };
}
