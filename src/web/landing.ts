import type { Env } from "../types.js";
import type { X402RouteSpec } from "../x402/middleware.js";
import {
  DEFAULT_ASSET_BASE,
  DEFAULT_FACILITATOR,
  DEFAULT_NETWORK_BASE,
  DEFAULT_PAY_TO_BASE,
  DEFAULT_SOLANA_ASSET,
  DEFAULT_SOLANA_NETWORK,
  DEFAULT_SOLANA_PAY_TO,
} from "../x402/middleware.js";
import { POLAR_CHECKOUT_URL } from "../keys/polar-keys.js";

export function buildAgentCard(origin: string, env: Env): Record<string, unknown> {
  return {
    name: env.APP_NAME || "DocForge",
    description:
      "Zero-dependency binary document generator for AI agents: PDF reports, exact-math invoices, Excel .xlsx workbooks (with SUM formulas), and Word .docx files via x402 v2 (Base & Solana USDC) and Remote MCP.",
    url: origin,
    version: env.APP_VERSION || "0.1.0",
    protocols: {
      mcp: `${origin}/mcp`,
      x402: {
        version: 2,
        discovery: `${origin}/.well-known/x402.json`,
        networks: [DEFAULT_NETWORK_BASE, DEFAULT_SOLANA_NETWORK],
      },
    },
    skills: [
      { id: "generate-pdf", name: "PDF Report Generator", endpoint: `${origin}/v1/generate/pdf`, priceUsd: 0.005 },
      { id: "generate-invoice", name: "Exact-Math Invoice PDF Generator", endpoint: `${origin}/v1/generate/invoice`, priceUsd: 0.005 },
      { id: "generate-xlsx", name: "Excel XLSX Workbook Generator", endpoint: `${origin}/v1/generate/xlsx`, priceUsd: 0.003 },
      { id: "generate-docx", name: "Word DOCX Document Generator", endpoint: `${origin}/v1/generate/docx`, priceUsd: 0.003 },
    ],
  };
}

export function buildX402DiscoveryJson(origin: string, specs: X402RouteSpec[], env: Env): Record<string, unknown> {
  return {
    x402Version: 2,
    provider: {
      name: env.APP_NAME || "DocForge",
      website: origin,
      repository: "https://github.com/digitalfuture/docforge-x402",
      mcp: `${origin}/mcp`,
      agentCard: `${origin}/.well-known/agent.json`,
      tags: ["pdf", "invoice", "xlsx", "docx", "documents", "generator", "x402", "mcp"],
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
      description: s.description,
    })),
  };
}

export function buildOpenApiJson(origin: string, specs: X402RouteSpec[], env: Env): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of specs) {
    paths[r.path] = {
      [r.method.toLowerCase()]: {
        operationId: r.path.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9]+/g, "_"),
        summary: r.description.slice(0, 100),
        description: r.description,
        requestBody: {
          required: true,
          content: { "application/json": { schema: r.inputSchema } },
        },
        responses: {
          "200": {
            description: "Generated binary document (base64 + dataUri + sha256)",
            content: { "application/json": { schema: { type: "object" }, example: r.outputExample } },
          },
          "402": { description: "Payment Required (x402 v2 Base & Solana USDC or Polar DF_LIVE_ key)" },
        },
        "x-payment-info": {
          protocols: [{ x402: {} }],
          price: { mode: "fixed", currency: "USD", amount: (r.priceMicroUsdc / 1e6).toFixed(3) },
        },
      },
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
        url: "https://github.com/digitalfuture/docforge-x402",
      },
    },
    servers: [{ url: origin }],
    paths,
  };
}

export function buildLlmsTxt(origin: string): string {
  return `# DocForge — Binary PDF, Invoice, DOCX & XLSX Generator (x402 v2 + Remote MCP)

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
- Brand Portal: https://digitalfuture.cloud.run
`;
}

export function renderLandingHtml(origin: string, env: Env): string {
  const version = env.APP_VERSION || "0.1.0";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DocForge — PDF, Invoice, DOCX &amp; XLSX Generator (x402 + MCP)</title>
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
    <span class="badge">Cloud Run · Zero-Dep Node.js · x402 v2 (Base &amp; Solana) · MCP TDQS 4.5+ · v${version}</span>
    <h1>DocForge</h1>
    <p class="sub">Generate real binary <strong>PDF reports</strong>, exact-math <strong>Invoices</strong>, multi-sheet <strong>Excel .xlsx workbooks</strong> (with real <code>=SUM()</code> formulas), and <strong>Word .docx documents</strong> from Markdown or JSON. Mirror companion to <a href="https://docparse.cloud.run" style="color:var(--accent)">DocParse</a>.</p>

    <div class="cta">
      <div style="max-width:520px;">
        <div style="font-size:16px;font-weight:700;margin-bottom:4px;">One Prepaid Key Across All 10 DigitalFuture APIs</div>
        <div style="font-size:13px;color:var(--muted);">Pay by Visa, Mastercard, or Apple Pay via Polar.sh ($5 / $10 / $20) or per call with Base &amp; Solana USDC.</div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:10px;">
        <a class="btn" href="${POLAR_CHECKOUT_URL}" target="_blank" rel="noopener">Buy Credits ($5–$20) →</a>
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
      <a href="https://digitalfuture.cloud.run">DigitalFuture Hub</a>
      <a href="https://github.com/digitalfuture/docforge-x402">GitHub</a>
    </div>

    <div class="grid">
      <div class="card"><h3>POST /v1/generate/pdf</h3><div class="price">$0.005 USDC / doc</div><p>Markdown + vector-bordered tables → compressed PDF 1.4 with pagination &amp; page numbers.</p></div>
      <div class="card"><h3>POST /v1/generate/invoice</h3><div class="price">$0.005 USDC / invoice</div><p>Exact integer-cent math (subtotal, discount, tax, total) → crisp business Invoice PDF.</p></div>
      <div class="card"><h3>POST /v1/generate/xlsx</h3><div class="price">$0.003 USDC / workbook</div><p>Multi-sheet OOXML Excel with bold headers, typed cells &amp; real <code>=SUM()</code> formulas.</p></div>
      <div class="card"><h3>POST /v1/generate/docx</h3><div class="price">$0.003 USDC / doc</div><p>Markdown headings, bullets &amp; bordered tables → native Word .docx binary.</p></div>
    </div>

    <h2>Free Live Demo — Markdown to PDF</h2>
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
