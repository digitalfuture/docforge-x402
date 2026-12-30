export interface Env {
  APP_NAME?: string;
  APP_VERSION?: string;
  PAY_TO_ADDRESS?: string;
  SOLANA_PAY_TO_ADDRESS?: string;
  SOLANA_FEE_PAYER?: string;
  X402_NETWORK?: string;
  X402_ASSET?: string;
  X402_FACILITATOR_URL?: string;
  X402_FACILITATOR_AUTH?: string;
  X402_ENABLED?: string;
  BASE_RPC_URL?: string;
  PUBLIC_ORIGIN?: string;
}

export interface ApiKeyRecord {
  keyHash: string;
  keyPrefix: string;
  balanceMicroUsdc: number;
  totalDepositedMicroUsdc: number;
  totalSpentMicroUsdc: number;
  callsCount: number;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface UsdcClaimRecord {
  txHash: string;
  keyHash: string;
  payerAddress: string;
  amountMicroUsdc: number;
  claimedAt: string;
}

export interface MetricEntry {
  day: string;
  route: string;
  paid_calls: number;
  free_calls: number;
  challenges_402: number;
  errors: number;
  revenue_micro_usdc: number;
}

export interface TableSpec {
  title?: string;
  headers: string[];
  rows: Array<Array<string | number | boolean | null>>;
}

export interface GeneratePdfInput {
  markdown: string;
  title?: string;
  subtitle?: string;
  author?: string;
  filename?: string;
  pageSize?: "A4" | "Letter";
  footer?: string;
  showPageNumbers?: boolean;
  tables?: TableSpec[];
}

export interface BinaryDocResult {
  format: "pdf" | "xlsx" | "docx";
  filename: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  base64: string;
  dataUri: string;
}

export interface GeneratePdfResult extends BinaryDocResult {
  format: "pdf";
  mimeType: "application/pdf";
  pageCount: number;
}

export interface InvoiceParty {
  name: string;
  address?: string;
  email?: string;
  taxId?: string;
}

export interface InvoiceLineItemInput {
  description: string;
  quantity: number;
  unitPrice: number;
}

export interface InvoiceLineItemOutput {
  description: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface GenerateInvoiceInput {
  invoiceNumber: string;
  issueDate?: string;
  dueDate?: string;
  currency?: string;
  seller: InvoiceParty;
  buyer: InvoiceParty;
  items: InvoiceLineItemInput[];
  discountAmount?: number;
  taxRatePct?: number;
  taxLabel?: string;
  notes?: string;
  paymentInstructions?: string;
  filename?: string;
  pageSize?: "A4" | "Letter";
}

export interface GenerateInvoiceResult extends BinaryDocResult {
  format: "pdf";
  mimeType: "application/pdf";
  invoiceNumber: string;
  currency: string;
  pageCount: number;
  totals: {
    subtotal: number;
    discount: number;
    taxableAmount: number;
    taxRatePct: number;
    taxAmount: number;
    grandTotal: number;
  };
  lineItems: InvoiceLineItemOutput[];
}

export interface XlsxSheetInput {
  name: string;
  headers: string[];
  rows: Array<Array<string | number | boolean | null>>;
  includeTotalsRow?: boolean;
}

export interface GenerateXlsxInput {
  sheets: XlsxSheetInput[];
  filename?: string;
}

export interface GenerateXlsxResult extends BinaryDocResult {
  format: "xlsx";
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  sheetCount: number;
  totalRows: number;
}

export interface GenerateDocxInput {
  markdown: string;
  title?: string;
  subtitle?: string;
  author?: string;
  filename?: string;
  tables?: TableSpec[];
}

export interface GenerateDocxResult extends BinaryDocResult {
  format: "docx";
  mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  paragraphCount: number;
  tableCount: number;
}
