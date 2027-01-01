# DocForge — PDF, Invoice, DOCX & XLSX Generator (`x402 v2` + Remote MCP)

[![Glama MCP Connector](https://glama.ai/mcp/connectors/io.github.digitalfuture/docforge-x402/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.digitalfuture/docforge-x402)
[![DocForge — Serverdex Report Card](https://serverdex.io/server/io-github-digitalfuture-docforge-x402/report-badge.svg)](https://serverdex.io/server/io-github-digitalfuture-docforge-x402?utm_source=report-badge)

Zero-dependency Node.js binary document generator engineered for **Google Cloud Run Starter Tier** (`--no-build`), AI agents, and Remote MCP clients. Mirror companion to [**DocParse**](https://docparse.cloud.run) (`PDF/DOCX/XLSX/HTML → Markdown`). Follows the **DigitalFuture TDQS 4.5+ standard** (`7/7` `verb_noun` annotated MCP tools).

## Payment Options
- **Card / Apple Pay (`$5 / $10 / $20`, shared across all 11 DigitalFuture APIs):** [Polar.sh Checkout](https://buy.polar.sh/polar_cl_FJa66QZyMpP1QpVxGxYcrYiz4Qd4GBmGywNSV1uySi6) → `X-API-Key: DF_LIVE_-...`
- **Dual-Rail `x402 v2` USDC (Pay-Per-Call, Zero API Key):**
  - Base Mainnet (`eip155:8453`): `0x09E9519dC2b8492E5A272945e15d70199B8aF6B4`
  - Solana Mainnet (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`): `5Krb4iAfhSUapx3Bq6P21WDRLGgCkpGPfHMexaM1kqKy`
- **Offline Standalone Skill (`$6` on Agensi.io):** [Offline PDF, Invoice, DOCX & XLSX Document Generator](https://www.agensi.io/skills/offline-pdf-invoice-docx-xlsx-document-generator)
- **All 7 Pro Offline Agent Skills (`$24`, save 44%):** [Agensi.io Suite](https://www.agensi.io/bundles/complete-digitalfuture-ai-agent-suite-7-pro-skills)
- **🚀 30-Second Quickstart (Claude Code, Cursor, LangGraph, OpenAI Agents):** https://github.com/digitalfuture/mcp-x402-quickstart
- **Agents Index (Verified + Partner):** [io.github.digitalfuture/docforge-x402](https://agentsindex.org/agents/io-github-digitalfuture-docforge-x402/) · [Leave a Review](https://agentsindex.org/review/?agent=io-github-digitalfuture-docforge-x402&invite=353a80ae12b437cf)

## Endpoints & MCP Tools
| Endpoint | MCP Tool (`verb_noun`) | Price (USDC) | Description |
| :--- | :--- | :---: | :--- |
| `POST /demo/generate` | — | **Free** | Preview Markdown → PDF (<= 2,000 chars) or <= 3-item invoice |
| `POST /v1/generate/pdf` | `generate_pdf_document` | **$0.005** | Markdown + vector-bordered tables → compressed PDF 1.4 |
| `POST /v1/generate/invoice` | `generate_invoice_pdf` | **$0.005** | Exact integer-cent Invoice PDF (subtotal, discount, tax, total) |
| `POST /v1/generate/xlsx` | `generate_xlsx_workbook` | **$0.003** | Multi-sheet OOXML Excel `.xlsx` with real `=SUM()` formulas |
| `POST /v1/generate/docx` | `generate_docx_document` | **$0.003** | Native Word `.docx` with headings, bullets & bordered tables |
| `POST /v1/keys/claim` | `claim_usdc_api_key` | **Free** | Claim prepaid `fg_live_...` key from Base USDC transfer |
| `GET /v1/keys/balance` | `get_api_key_balance` | **Free** | Check remaining balance (`fg_live_` or `DF_LIVE_`) |

## Run Locally / Deploy to Cloud Run
```bash
npm start   # runs node dist/server.mjs on $PORT (default 8080)
npm test    # runs unit & HTTP integration tests
```

## License
MIT
