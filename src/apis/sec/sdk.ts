/**
 * SEC EDGAR SDK — typed API client for SEC EDGAR data.
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { getCompanyByCik, getCompanyFacts, searchEdgar } from "fedpipe/sdk/sec";
 *
 * No API key required. Must include User-Agent with contact info.
 * Rate limit: 10 requests/second.
 */

import { createClient } from "../../shared/client.js";
import { XMLParser } from "fast-xml-parser";
import he from "he";

// ─── Clients ─────────────────────────────────────────────────────────

const USER_AGENT = `fedpipe/2.0 (${process.env.SEC_CONTACT_EMAIL || "contact@example.com"})`;

const dataApi = createClient({
  baseUrl: "https://data.sec.gov",
  name: "sec-data",
  defaultHeaders: { "User-Agent": USER_AGENT, Accept: "application/json" },
  rateLimit: { perSecond: 3, burst: 5 }, // SEC fair-access: 10 req/s TOTAL across sec.gov — three clients share that budget
  cacheTtlMs: 30 * 60 * 1000, // 30 min
});

/** www.sec.gov — filing archives and the ticker→CIK table. */
const wwwApi = createClient({
  baseUrl: "https://www.sec.gov",
  name: "sec-www",
  defaultHeaders: { "User-Agent": USER_AGENT },
  rateLimit: { perSecond: 3, burst: 5 }, // SEC fair-access: 10 req/s TOTAL across sec.gov — three clients share that budget
  cacheTtlMs: 24 * 60 * 60 * 1000, // filings are immutable once published
});

const searchApi = createClient({
  baseUrl: "https://efts.sec.gov/LATEST",
  name: "sec-search",
  defaultHeaders: { "User-Agent": USER_AGENT, Accept: "application/json" },
  rateLimit: { perSecond: 3, burst: 5 }, // SEC fair-access: 10 req/s TOTAL across sec.gov — three clients share that budget
  cacheTtlMs: 30 * 60 * 1000,
});

// ─── Types ───────────────────────────────────────────────────────────

/** Sec Company. */
export interface SecCompany {
  cik: string;
  name: string;
  tickers: string[];
  exchanges: string[];
  sic: string;
  sicDescription: string;
  stateOfIncorporation: string;
  entityType: string;
  category: string;
  fiscalYearEnd: string;
  formerNames: { name: string; from: string; to: string }[];
  filings: {
    recent: {
      form: string[];
      filingDate: string[];
      primaryDocDescription: string[];
      accessionNumber: string[];
    };
  };
}

/** Sec Filing. */
export interface SecFiling {
  form: string;
  date: string;
  description: string;
  accessionNumber: string;
}

/** Sec Company Facts. */
export interface SecCompanyFacts {
  cik: number;
  entityName: string;
  facts: {
    "us-gaap"?: Record<string, SecXbrlConcept>;
    [namespace: string]: Record<string, SecXbrlConcept> | undefined;
  };
}

/** Sec Xbrl Concept. */
export interface SecXbrlConcept {
  label?: string;
  description?: string;
  units: Record<string, SecXbrlObservation[]>;
}

/** Sec Xbrl Observation. */
export interface SecXbrlObservation {
  start?: string;
  end?: string;
  val: number;
  accn: string;
  fy: number;
  fp: string;
  form: string;
  filed: string;
  frame?: string;
}

/** Sec Search Result. */
export interface SecSearchResult {
  total: number;
  totalIsLowerBound: boolean;
  startDate?: string;
  endDate?: string;
  hits: {
    names: string[];
    form: string;
    date: string;
    description: string;
  }[];
}

/** A single XBRL concept's latest observations per period in the requested window. */
export interface SecCompanyConcept {
  cik: number;
  entityName: string;
  taxonomy: string;
  tag: string;
  label: string;
  description: string;
  unit: string;
  annual: SecXbrlObservation[];
  quarterly: SecXbrlObservation[];
  yearToDate: SecXbrlObservation[];
  annualTotal: number;
  quarterlyTotal: number;
  yearToDateTotal: number;
}

/** One company's value for a concept in a reporting frame (frames API). */
export interface SecFrameDatum {
  accn: string;
  cik: number;
  entityName: string;
  loc: string | null;
  start?: string;
  end: string;
  val: number;
}

/** One XBRL concept across all reporting companies for a single period (frames API). */
export interface SecFrame {
  taxonomy: string;
  tag: string;
  label: string;
  description: string;
  unit: string;
  period: string; // ccp, e.g. "CY2023" or "CY2023Q1I"
  count: number;
  data: SecFrameDatum[];
}

/** One row of the SEC ticker table. */
export interface SecTickerEntry { cik: string; ticker: string; name: string }

/** A filing from a company's submissions feed. */
export interface SecRecentFiling {
  form: string;
  filingDate: string;
  reportDate: string | null;
  accessionNumber: string;
  primaryDocument: string;
  description: string;
  /** 8-K item codes, e.g. ["2.02", "9.01"]. */
  items: string[];
  /** Plain-English meaning of each 8-K item. */
  events: string[];
  url: string;
  isXBRL: boolean;
}

/** One non-derivative transaction reported on a Form 4. */
export interface SecInsiderTransaction {
  form?: string;
  derivative?: boolean;
  reportingOwnerId?: string;
  filingDate: string;
  accessionNumber: string;
  owner: string;
  relationship: string;
  security: string;
  transactionDate: string | null;
  code: string;
  codeMeaning: string;
  acquiredOrDisposed: "A" | "D" | string | null;
  shares: number | null;
  pricePerShare: number | null;
  value: number | null;
  sharesOwnedAfter: number | null;
  ownership: "D" | "I" | string;
  url: string;
}

/** Aggregated insider activity. */
export interface SecInsiderSummary {
  filings: number;
  transactions: number;
  unpricedOpenMarketTransactions: number;
  openMarketBuys: { count: number; shares: number; value: number };
  openMarketSells: { count: number; shares: number; value: number };
  byOwner: { owner: string; reportingOwnerId?: string; relationship: string; bought: number; sold: number; netShares: number; lastTransaction: string }[];
}

// ─── Reference data ──────────────────────────────────────────────────

/** 8-K item codes → material event categories (Regulation S-K, Form 8-K). */
export const EIGHT_K_ITEMS: Record<string, string> = {
  "1.01": "Entry into a Material Definitive Agreement",
  "1.02": "Termination of a Material Definitive Agreement",
  "1.03": "Bankruptcy or Receivership",
  "1.04": "Mine Safety — Reporting of Shutdowns and Patterns of Violations",
  "1.05": "Material Cybersecurity Incident",
  "2.01": "Completion of Acquisition or Disposition of Assets",
  "2.02": "Results of Operations and Financial Condition (earnings release)",
  "2.03": "Creation of a Direct Financial Obligation or Off-Balance-Sheet Arrangement",
  "2.04": "Triggering Events That Accelerate a Financial Obligation",
  "2.05": "Costs Associated with Exit or Disposal Activities (restructuring)",
  "2.06": "Material Impairments",
  "3.01": "Notice of Delisting or Failure to Satisfy a Listing Rule",
  "3.02": "Unregistered Sales of Equity Securities",
  "3.03": "Material Modification to Rights of Security Holders",
  "4.01": "Changes in Registrant's Certifying Accountant",
  "4.02": "Non-Reliance on Previously Issued Financial Statements (restatement)",
  "5.01": "Changes in Control of Registrant",
  "5.02": "Departure/Election of Directors or Officers; Compensatory Arrangements",
  "5.03": "Amendments to Articles of Incorporation or Bylaws; Change in Fiscal Year",
  "5.04": "Temporary Suspension of Trading Under Employee Benefit Plans",
  "5.05": "Amendments to or Waiver of Code of Ethics",
  "5.06": "Change in Shell Company Status",
  "5.07": "Submission of Matters to a Vote of Security Holders",
  "5.08": "Shareholder Director Nominations",
  "6.01": "ABS Informational and Computational Material",
  "6.02": "Change of Servicer or Trustee",
  "6.03": "Change in Credit Enhancement or Other External Support",
  "6.04": "Failure to Make a Required Distribution",
  "6.05": "Securities Act Updating Disclosure",
  "7.01": "Regulation FD Disclosure",
  "8.01": "Other Events",
  "9.01": "Financial Statements and Exhibits",
};

/** Form 4 transaction codes. */
export const FORM4_CODES: Record<string, string> = {
  P: "Open-market or private purchase",
  S: "Open-market or private sale",
  A: "Grant, award, or other acquisition from the issuer",
  D: "Disposition to the issuer (e.g. forfeiture)",
  F: "Payment of exercise price or tax liability by delivering/withholding shares",
  M: "Exercise or conversion of derivative security (option exercise)",
  C: "Conversion of derivative security",
  X: "Exercise of in-the-money or at-the-money derivative",
  G: "Bona fide gift",
  V: "Transaction voluntarily reported earlier than required",
  J: "Other acquisition or disposition (see footnotes)",
  I: "Discretionary transaction under an employee benefit plan",
  W: "Acquisition or disposition by will or laws of descent",
  Z: "Deposit into or withdrawal from voting trust",
  K: "Equity swap or similar instrument",
  L: "Small acquisition under Rule 16a-6",
  U: "Disposition pursuant to a tender of shares in a change-of-control transaction",
};

/** 10-K / 10-Q section headings (Regulation S-K items), for filing text extraction. */
export const FILING_SECTIONS: Record<string, { pattern: RegExp; title: string }> = {
  business: { pattern: /item\s*1\.?\s*[—–-]?\s*business/i, title: "Item 1. Business" },
  risk_factors: { pattern: /item\s*1a\.?\s*[—–-]?\s*risk\s*factors/i, title: "Item 1A. Risk Factors" },
  legal_proceedings: { pattern: /item\s*3\.?\s*[—–-]?\s*legal\s*proceedings/i, title: "Item 3. Legal Proceedings" },
  mdna: { pattern: /item\s*7\.?\s*[—–-]?\s*management.s\s*discussion/i, title: "Item 7. Management's Discussion and Analysis" },
  market_risk: { pattern: /item\s*7a\.?\s*[—–-]?\s*quantitative\s*and\s*qualitative/i, title: "Item 7A. Quantitative and Qualitative Disclosures About Market Risk" },
  financial_statements: { pattern: /item\s*8\.?\s*[—–-]?\s*financial\s*statements/i, title: "Item 8. Financial Statements" },
  controls: { pattern: /item\s*9a\.?\s*[—–-]?\s*controls\s*and\s*procedures/i, title: "Item 9A. Controls and Procedures" },
  // 10-Q numbering
  q_mdna: { pattern: /item\s*2\.?\s*[—–-]?\s*management.s\s*discussion/i, title: "Item 2. Management's Discussion and Analysis (10-Q)" },
  q_risk_factors: { pattern: /item\s*1a\.?\s*[—–-]?\s*risk\s*factors/i, title: "Item 1A. Risk Factors (10-Q)" },
};

/** SEC XBRL financial concept codes to human-readable labels. */
export const xbrlConcepts = {
  Revenues: "Total revenue",
  RevenueFromContractWithCustomerExcludingAssessedTax: "Revenue from contracts (ASC 606)",
  NetIncomeLoss: "Net income (loss)",
  OperatingIncomeLoss: "Operating income",
  GrossProfit: "Gross profit",
  Assets: "Total assets",
  Liabilities: "Total liabilities",
  StockholdersEquity: "Total stockholders equity",
  CashAndCashEquivalentsAtCarryingValue: "Cash and cash equivalents",
  LongTermDebt: "Long-term debt",
  EarningsPerShareBasic: "Basic earnings per share",
  EarningsPerShareDiluted: "Diluted earnings per share",
  CommonStockSharesOutstanding: "Common shares outstanding",
  Goodwill: "Goodwill",
  ResearchAndDevelopmentExpense: "R&D expense",
  SellingGeneralAndAdministrativeExpense: "SG&A expense",
  InterestExpense: "Interest expense",
  IncomeTaxExpenseBenefit: "Income tax expense",
} as const;

// ─── Helpers ─────────────────────────────────────────────────────────

function padCik(cik: string): string {
  return cik.padStart(10, "0");
}

// ─── Public API ──────────────────────────────────────────────────────

/** Look up a company by CIK number. */
export async function getCompanyByCik(cik: string): Promise<SecCompany> {
  return dataApi.get<SecCompany>(`/submissions/CIK${padCik(cik)}.json`);
}

/** Get company financial facts (XBRL data). */
/**
 * Search the XBRL concepts a company actually reports, by keyword — solves
 * "what's the exact concept name?" before calling getCompanyConcept.
 */
export async function searchConcepts(cik: string, keyword: string, maxResults = 25) {
  return (await queryConcepts(cik, keyword, maxResults)).rows;
}

export async function queryConcepts(cik: string, keyword: string, maxResults = 25) {
  const facts = await getCompanyFacts(cik);
  const tokens = keyword.toLowerCase().split(/\s+/).filter(Boolean);
  const out: Array<{ taxonomy: string; concept: string; label: string | null; unit: string; latestValue: number | null; latestPeriod: string | null; hits: number }> = [];
  for (const [taxonomy, concepts] of Object.entries(facts.facts ?? {})) {
    for (const [concept, info] of Object.entries(concepts ?? {})) {
      const hay = `${concept} ${info.label ?? ""}`.toLowerCase();
      const hits = tokens.filter(t => hay.includes(t)).length;
      if (hits === 0) continue;
      const unit = preferredUnit(info.units ?? {}) ?? "";
      const latest = latestObservation(info.units?.[unit] ?? []);
      out.push({ taxonomy, concept, label: info.label ?? null, unit, latestValue: latest?.val ?? null, latestPeriod: latest?.end ?? null, hits });
    }
  }
  const rows = out
    .sort((a, b) => b.hits - a.hits || (a.concept.length - b.concept.length))
    .slice(0, maxResults)
    .map(({ hits: _h, ...r }) => r);
  return { rows, total: out.length };
}

export async function getCompanyFacts(cik: string): Promise<SecCompanyFacts> {
  return dataApi.get<SecCompanyFacts>(`/api/xbrl/companyfacts/CIK${padCik(cik)}.json`);
}

/** Full-text search across EDGAR filings. */
export async function searchEdgar(
  query: string,
  opts: { forms?: string; startDate?: string; endDate?: string } = {},
): Promise<SecSearchResult> {
  // EFTS silently ignores a lone startdt/enddt — both bounds or neither.
  let { startDate, endDate } = opts;
  if (startDate && !endDate) endDate = new Date().toISOString().slice(0, 10);
  if (endDate && !startDate) startDate = "2001-01-01"; // EDGAR full-text epoch
  const params: Record<string, string | undefined> = {
    q: query,
    forms: opts.forms,
    startdt: startDate,
    enddt: endDate,
    dateRange: startDate && endDate ? "custom" : "all",
  };
  const raw = await searchApi.get<Record<string, unknown>>("/search-index", params);
  const hits = raw.hits as Record<string, unknown> | undefined;
  const hitCount = hits?.total as { value?: number; relation?: string } | undefined;
  const total = hitCount?.value ?? 0;
  const rawHits = (hits?.hits as Record<string, unknown>[]) || [];

  return {
    total, totalIsLowerBound: hitCount?.relation === "gte", startDate, endDate,
    hits: rawHits.map(hit => {
      const source = hit._source as Record<string, unknown>;
      return {
        names: (source.display_names as string[]) || [],
        form: String(source.form || "?"),
        date: String(source.file_date || "?"),
        description: String(source.file_description || ""),
      };
    }),
  };
}

function preferredUnit(units: Record<string, SecXbrlObservation[]>): string | undefined {
  return units.USD?.length ? "USD" : Object.keys(units).find(unit => units[unit]?.length);
}

function filingOrder(a: SecXbrlObservation, b: SecXbrlObservation): number {
  return (a.filed ?? "").localeCompare(b.filed ?? "") ||
    Number(a.form.endsWith("/A")) - Number(b.form.endsWith("/A")) ||
    (a.accn ?? "").localeCompare(b.accn ?? "");
}

function latestObservation(obs: SecXbrlObservation[]): SecXbrlObservation | undefined {
  return obs.reduce<SecXbrlObservation | undefined>((best, row) =>
    row.end && (!best || row.end > best.end! || (row.end === best.end && filingOrder(row, best) > 0)) ? row : best,
  undefined);
}

function comparablePeriods(obs: SecXbrlObservation[], kind: "annual" | "quarterly" | "yearToDate"): SecXbrlObservation[] {
  const periods = new Map<string, SecXbrlObservation>();
  const form = kind === "annual" ? /^(?:10-K|20-F|40-F)(?:\/A)?$/ : /^10-Q(?:\/A)?$/;
  const [minDays, maxDays] = kind === "annual" ? [330, 400] : kind === "quarterly" ? [70, 110] : [150, 310];
  for (const row of obs) {
    if (!row.end || !form.test(row.form)) continue;
    if (row.start) {
      const days = (Date.parse(row.end) - Date.parse(row.start)) / 86_400_000;
      // Allow 52/53-week years and fiscal quarters with unequal month lengths.
      if (!(days >= minDays && days <= maxDays)) continue;
    } else if (kind === "yearToDate") continue;
    const key = `${row.start ?? ""}/${row.end}`;
    const prior = periods.get(key);
    if (!prior || filingOrder(row, prior) > 0) periods.set(key, row);
  }
  return [...periods.values()].sort((a, b) => a.end!.localeCompare(b.end!));
}

function conceptPeriods(obs: SecXbrlObservation[], quarterlyLimit: number) {
  const annual = comparablePeriods(obs, "annual");
  const quarterly = comparablePeriods(obs, "quarterly");
  const yearToDate = comparablePeriods(obs, "yearToDate");
  return {
    annual: annual.slice(-20), quarterly: quarterly.slice(-quarterlyLimit), yearToDate: yearToDate.slice(-quarterlyLimit),
    annualTotal: annual.length, quarterlyTotal: quarterly.length, yearToDateTotal: yearToDate.length,
  };
}

/**
 * Extract a specific XBRL concept from company facts.
 * Traverses facts["us-gaap"][concept].units.USD
 */
export function extractConceptData(
  facts: SecCompanyFacts,
  concept: string,
): ({ concept: string; label: string; description: string; unit: string } & ReturnType<typeof conceptPeriods>) | null {
  const usgaap = facts.facts["us-gaap"];
  if (!usgaap) return null;

  // Try exact match, then case-insensitive
  let conceptData = usgaap[concept];
  let resolvedName = concept;
  if (!conceptData) {
    const key = Object.keys(usgaap).find(k => k.toLowerCase() === concept.toLowerCase());
    if (!key) return null;
    conceptData = usgaap[key];
    resolvedName = key;
  }

  const unitKey = preferredUnit(conceptData.units);
  if (!unitKey) return null;

  const allData = conceptData.units[unitKey];
  return {
    concept: resolvedName,
    label: conceptData.label || resolvedName,
    description: conceptData.description || "",
    unit: unitKey,
    ...conceptPeriods(allData, 8),
  };
}

/**
 * Get a summary of key financial metrics from company facts.
 */
export function summarizeFinancials(facts: SecCompanyFacts): {
  entityName: string;
  totalMetrics: number;
  keyMetrics: { concept: string; label: string; value: number | null; unit: string | null; period: string | null }[];
} {
  const usgaap = facts.facts["us-gaap"];
  if (!usgaap) return { entityName: facts.entityName, totalMetrics: 0, keyMetrics: [] };

  const keyMetrics = Object.keys(xbrlConcepts)
    .filter(m => usgaap[m])
    .map(m => {
      const concept = usgaap[m];
      const unitKey = preferredUnit(concept.units);
      const data = unitKey ? concept.units[unitKey] : [];
      const latest = latestObservation(data);
      return {
        concept: m,
        label: (xbrlConcepts as Record<string, string>)[m],
        value: latest ? latest.val : null,
        unit: unitKey || null,
        period: latest?.end || null,
      };
    });

  return {
    entityName: facts.entityName,
    totalMetrics: Object.keys(usgaap).length,
    keyMetrics,
  };
}

/**
 * Get one XBRL concept, optionally filtered by observation end date (inclusive).
 * Returns up to 20 annual, 12 quarterly and 12 year-to-date observations in one
 * reported unit, with totals before those caps.
 */
export async function getCompanyConcept(
  cik: string,
  tag: string,
  taxonomy = "us-gaap",
  window: { startDate?: string; endDate?: string } = {},
): Promise<SecCompanyConcept | null> {
  const { startDate, endDate } = window;
  for (const date of [startDate, endDate]) {
    if (date === undefined) continue;
    const parsed = new Date(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) {
      throw new Error("SEC concept dates must be valid YYYY-MM-DD values.");
    }
  }
  if (startDate && endDate && startDate > endDate) throw new Error("SEC concept start date must be on or before its end date.");
  const raw = await dataApi.get<{
    cik: number; entityName: string; taxonomy?: string; tag?: string;
    label?: string; description?: string; units: Record<string, SecXbrlObservation[]>;
  }>(`/api/xbrl/companyconcept/CIK${padCik(cik)}/${taxonomy}/${tag}.json`);
  if (!raw?.units || typeof raw.units !== "object" || Array.isArray(raw.units)) {
    throw new Error("SEC returned an invalid Company Concept response.");
  }
  const unit = preferredUnit(raw.units);
  if (!unit) return null;
  return {
    cik: raw.cik,
    entityName: raw.entityName,
    taxonomy: raw.taxonomy ?? taxonomy,
    tag: raw.tag ?? tag,
    label: raw.label ?? tag,
    description: raw.description ?? "",
    unit,
    ...conceptPeriods(raw.units[unit].filter(row => row.end &&
      (!startDate || row.end >= startDate) && (!endDate || row.end <= endDate)), 12),
  };
}

/**
 * Get a single XBRL concept reported by every company for one calendar period
 * (frames API) — the basis for cross-company comparison and screening.
 *
 * Period formats:
 *   - "CY2023"      annual (calendar year, duration concept like Revenues)
 *   - "CY2023Q1"    quarterly duration
 *   - "CY2023Q1I"   instantaneous / point-in-time (balance-sheet concepts like Assets)
 *
 * Units: "USD" (default), "shares", "USD-per-shares" (e.g. EarningsPerShareBasic).
 */
export async function getFrame(opts: {
  tag: string;
  period: string;
  taxonomy?: string;
  unit?: string;
}): Promise<SecFrame> {
  const taxonomy = opts.taxonomy ?? "us-gaap";
  const unit = opts.unit ?? "USD";
  const raw = await dataApi.get<{
    taxonomy: string; tag: string; label?: string; description?: string;
    ccp: string; uom: string; pts?: number; data: SecFrameDatum[];
  }>(`/api/xbrl/frames/${taxonomy}/${opts.tag}/${unit}/${opts.period}.json`);
  const data = raw.data ?? [];
  return {
    taxonomy: raw.taxonomy ?? taxonomy,
    tag: raw.tag ?? opts.tag,
    label: raw.label ?? opts.tag,
    description: raw.description ?? "",
    unit: raw.uom ?? unit,
    period: raw.ccp ?? opts.period,
    count: raw.pts ?? data.length,
    data,
  };
}

/** Clear cached responses from both clients. */
// ─── Ticker → CIK ────────────────────────────────────────────────────

/** Normalize punctuation and spacing in SEC registrant names. */
export function normalizeRegistrantName(value: string): string {
  return value.toLowerCase().replace(/['’.,]/g, " ").replace(/\s+/g, " ").trim();
}

/** Look up companies by ticker or name fragment using SEC's official ticker table. */
export async function lookupTicker(query: string, limit = 10): Promise<SecTickerEntry[]> {
  return (await queryTicker(query, limit)).rows;
}

export async function queryTicker(query: string, limit = 10) {
  const q = normalizeRegistrantName(query);
  if (!q) return { rows: [], total: 0 };
  const table = await wwwApi.get<Record<string, { cik_str: number; ticker: string; title: string }>>("/files/company_tickers.json");
  const rows = Object.values(table).map(r => ({ cik: String(r.cik_str).padStart(10, "0"), ticker: r.ticker, name: r.title }));
  const exactTicker = rows.filter(r => r.ticker.toLowerCase() === query.trim().toLowerCase());
  if (exactTicker.length) return { rows: exactTicker.slice(0, limit).map(row => ({ ...row, match: "ticker" as const })), total: exactTicker.length };
  const nameHits = rows.filter(r => normalizeRegistrantName(r.name).includes(q) || r.ticker.toLowerCase().startsWith(q));
  const labeled = nameHits.map(row => ({
    ...row, match: normalizeRegistrantName(row.name) === q ? "name" as const : "partial" as const,
  }));
  labeled.sort((a, b) => Number(a.match === "partial") - Number(b.match === "partial") ||
    Number(!normalizeRegistrantName(a.name).startsWith(q)) - Number(!normalizeRegistrantName(b.name).startsWith(q)) || a.name.length - b.name.length);
  return { rows: labeled.slice(0, limit), total: labeled.length };
}

// ─── Filings ─────────────────────────────────────────────────────────

function filingUrl(cik: string, accession: string, doc: string): string {
  return `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replace(/-/g, "")}/${doc}`;
}

/** Recent filings for a company, optionally filtered by form type, with 8-K items decoded. */
export async function getRecentFilings(cik: string, opts: { forms?: string[]; excludeForms?: string[]; limit?: number; since?: string } = {}): Promise<{ company: string; filings: SecRecentFiling[]; total: number }> {
  const sub = await getCompanyByCik(cik);
  const r = sub.filings?.recent as unknown as Record<string, string[]> | undefined;
  if (!r) return { company: sub.name, filings: [], total: 0 };
  const wanted = opts.forms?.map(f => f.toUpperCase());
  const excluded = new Set(opts.excludeForms);
  const out: SecRecentFiling[] = [];
  let total = 0;
  for (let i = 0; i < r.form.length; i++) {
    const form = r.form[i];
    if (wanted && !wanted.some(w => form.toUpperCase() === w || form.toUpperCase() === `${w}/A`)) continue;
    if (excluded.has(form) || (opts.since && r.filingDate[i] < opts.since)) continue;
    total++;
    if (out.length >= (opts.limit ?? 25)) continue;
    const items = (r.items?.[i] ?? "").split(",").map(s => s.trim()).filter(Boolean);
    out.push({
      form, filingDate: r.filingDate[i], reportDate: r.reportDate?.[i] || null,
      accessionNumber: r.accessionNumber[i], primaryDocument: r.primaryDocument?.[i] ?? "",
      description: r.primaryDocDescription?.[i] ?? "",
      items, events: items.map(code => EIGHT_K_ITEMS[code] ?? `Item ${code}`),
      url: filingUrl(sub.cik, r.accessionNumber[i], r.primaryDocument?.[i] ?? ""),
      isXBRL: r.isXBRL?.[i] === "1" || (r.isXBRL?.[i] as unknown) === 1,
    });
  }
  return { company: sub.name, filings: out, total };
}

// ─── Insider transactions (Forms 3/4/5) ──────────────────────────────

const xml = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true });
const num = (v: unknown): number | null => {
  const value = typeof v === "object" && v ? (v as { value?: unknown }).value : v;
  if (value == null || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string => (typeof v === "object" && v ? String((v as { value?: unknown }).value ?? "") : v == null ? "" : String(v));
const arr = <T>(v: T | T[] | undefined): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);

function describeRelationship(o: Record<string, unknown> | undefined): string {
  if (!o) return "";
  const parts: string[] = [];
  const t = (k: string) => ["1", "true"].includes(String(o[k]).toLowerCase());
  if (t("isDirector")) parts.push("Director");
  if (t("isOfficer")) parts.push(String(o.officerTitle || "Officer"));
  if (t("isTenPercentOwner")) parts.push("10% owner");
  if (t("isOther")) parts.push(String(o.otherText || "Other"));
  return parts.join("; ");
}

interface OwnershipFiling {
  filing: SecRecentFiling;
  ownerId: string;
  originalDate: string;
  rows: SecInsiderTransaction[];
}

function transactionKey(row: SecInsiderTransaction): string {
  return JSON.stringify([
    row.security.toLowerCase().replace(/\s+/g, " ").trim(), row.transactionDate, row.code,
    row.acquiredOrDisposed, row.ownership, row.derivative,
  ]);
}

function foldOwnershipAmendments(filings: OwnershipFiling[]) {
  const roots: OwnershipFiling[] = [];
  let amendmentsFolded = 0;
  let amendmentsUnresolved = 0;
  for (const current of [...filings].reverse()) {
    const { filing, ownerId, originalDate, rows } = current;
    if (!filing.form.endsWith("/A")) {
      roots.push(current);
      continue;
    }
    const keys = new Set(rows.map(transactionKey));
    const matches = roots.filter(prior =>
      ownerId && prior.ownerId === ownerId && prior.filing.form === filing.form.slice(0, -2) &&
      (originalDate ? prior.filing.filingDate === originalDate
        : filing.reportDate && prior.filing.reportDate === filing.reportDate) &&
      prior.rows.some(row => keys.has(transactionKey(row))),
    );
    if (matches.length !== 1) {
      amendmentsUnresolved++;
      roots.push(current);
      continue;
    }

    const prior = matches[0];
    const remaining = [...prior.rows];
    const changes = new Map<string, SecInsiderTransaction[]>();
    let replaced = 0;
    for (const row of rows) {
      const key = transactionKey(row);
      const same = remaining.findIndex(previous =>
        transactionKey(previous) === key && previous.shares === row.shares &&
        previous.pricePerShare === row.pricePerShare && previous.sharesOwnedAfter === row.sharesOwnedAfter,
      );
      if (same >= 0) {
        remaining.splice(same, 1);
        replaced++;
      } else {
        const group = changes.get(key) ?? [];
        group.push(row);
        changes.set(key, group);
      }
    }
    for (const [key, corrected] of changes) {
      const matching = remaining.filter(row => transactionKey(row) === key);
      if (matching.length === 1 && corrected.length === 1) {
        remaining.splice(remaining.indexOf(matching[0]), 1);
        replaced++;
      } else if (matching.length) {
        // Several trades look alike. Keep their rows and signal the ambiguity.
        amendmentsUnresolved++;
        break;
      }
    }
    if (replaced) amendmentsFolded++;
    prior.rows = [...remaining, ...rows];
  }
  const byAccession = new Map(filings.map(({ filing }, index) => [filing.accessionNumber, index]));
  const transactions = roots.flatMap(root => root.rows).sort((a, b) =>
    (byAccession.get(a.accessionNumber) ?? 0) - (byAccession.get(b.accessionNumber) ?? 0),
  );
  return { transactions, amendmentsFolded, amendmentsUnresolved };
}

/**
 * Parse insider transactions from a company's recent Form 4 (and optionally 3/5) filings.
 * Fetches each filing's XML from the EDGAR archive — one request per filing.
 */
export async function getInsiderTransactions(cik: string, opts: { filings?: number; forms?: string[]; since?: string; includeDerivatives?: boolean } = {}): Promise<{ company: string; transactions: SecInsiderTransaction[]; filingsParsed: number; filingsAvailable: number; filingsSelected: number; unavailableFilings: { accessionNumber: string; reason: string }[]; amendmentsFolded: number; amendmentsUnresolved: number }> {
  const forms = opts.forms ?? ["4"];
  const { company, filings, total } = await getRecentFilings(cik, { forms, limit: opts.filings ?? 10, since: opts.since });
  const parsed: OwnershipFiling[] = [];
  const unavailableFilings: { accessionNumber: string; reason: string }[] = [];
  for (const f of filings) {
    // primaryDocument is the styled view ("xslF345X06/form4.xml"); the raw XML is the bare filename
    const rawDoc = f.primaryDocument.replace(/^xsl[^/]+\//, "");
    let doc;
    try {
      if (!/\.xml$/i.test(rawDoc)) throw new Error("Ownership XML filename missing.");
      const text = await wwwApi.getText(`/Archives/edgar/data/${Number(cik)}/${f.accessionNumber.replace(/-/g, "")}/${rawDoc}`);
      doc = xml.parse(text)?.ownershipDocument;
      if (!doc || typeof doc !== "object") throw new Error("Ownership document missing from filing.");
    } catch (error) {
      unavailableFilings.push({ accessionNumber: f.accessionNumber, reason: String((error as Error).message ?? error) });
      continue;
    }
    const transactions: SecInsiderTransaction[] = [];
    const owners = arr<Record<string, unknown>>(doc.reportingOwner);
    const owner = owners.map(o => str((o.reportingOwnerId as Record<string, unknown>)?.rptOwnerName)).filter(Boolean).join("; ");
    const ownerIds = owners.map(o => str((o.reportingOwnerId as Record<string, unknown>)?.rptOwnerCik));
    const reportingOwnerId = ownerIds.length && ownerIds.every(Boolean) ? [...new Set(ownerIds)].sort().join(",") : undefined;
    const relationship = owners.map(o => describeRelationship(o.reportingOwnerRelationship as Record<string, unknown>)).filter(Boolean).join("; ");
    const tables = [{ table: doc.nonDerivativeTable, prefix: "nonDerivative", derivative: false }];
    if (opts.includeDerivatives) tables.push({ table: doc.derivativeTable, prefix: "derivative", derivative: true });

    // Forms 3 (and sometimes 4/5) report positions as holdings.
    for (const { table, prefix, derivative } of tables) {
      for (const h of arr<Record<string, unknown>>(table?.[`${prefix}Holding`])) {
        const post = h.postTransactionAmounts as Record<string, unknown> | undefined;
        transactions.push({
          filingDate: f.filingDate, accessionNumber: f.accessionNumber, form: f.form, derivative, owner, reportingOwnerId, relationship,
          security: str(h.securityTitle), transactionDate: null,
          code: "H", codeMeaning: "Holding (reported position, no transaction)",
          acquiredOrDisposed: null, shares: null, pricePerShare: null, value: null,
          sharesOwnedAfter: num(post?.sharesOwnedFollowingTransaction),
          ownership: str((h.ownershipNature as Record<string, unknown>)?.directOrIndirectOwnership),
          url: f.url,
        });
      }
      for (const tx of arr<Record<string, unknown>>(table?.[`${prefix}Transaction`])) {
        const amounts = tx.transactionAmounts as Record<string, unknown> | undefined;
        const post = tx.postTransactionAmounts as Record<string, unknown> | undefined;
        const coding = tx.transactionCoding as Record<string, unknown> | undefined;
        const code = str(coding?.transactionCode);
        const shares = num(amounts?.transactionShares);
        const price = num(amounts?.transactionPricePerShare);
        transactions.push({
          filingDate: f.filingDate, accessionNumber: f.accessionNumber, form: f.form, derivative, owner, reportingOwnerId, relationship,
          security: str(tx.securityTitle), transactionDate: str(tx.transactionDate),
          code, codeMeaning: FORM4_CODES[code] ?? code,
          acquiredOrDisposed: str(amounts?.transactionAcquiredDisposedCode),
          shares, pricePerShare: price, value: shares != null && price != null ? Math.round(shares * price * 100) / 100 : null,
          sharesOwnedAfter: num(post?.sharesOwnedFollowingTransaction),
          ownership: str((tx.ownershipNature as Record<string, unknown>)?.directOrIndirectOwnership),
          url: f.url,
        });
      }
    }
    parsed.push({
      filing: f, ownerId: reportingOwnerId ?? "",
      originalDate: str(doc.dateOfOriginalSubmission), rows: transactions,
    });
  }
  if (unavailableFilings.length && !parsed.length) {
    throw new Error(`${unavailableFilings.length} SEC ownership filings unavailable: ${unavailableFilings[0].reason}`);
  }
  return {
    company, ...foldOwnershipAmendments(parsed), filingsParsed: parsed.length,
    filingsAvailable: total, filingsSelected: filings.length, unavailableFilings,
  };
}

/** Aggregate insider transactions into buys/sells and per-owner totals. */
export function summarizeInsiderTransactions(txs: SecInsiderTransaction[], filings: number): SecInsiderSummary {
  const buys = { count: 0, shares: 0, value: 0 }, sells = { count: 0, shares: 0, value: 0 };
  const owners = new Map<string, SecInsiderSummary["byOwner"][number]>();
  let unpricedOpenMarketTransactions = 0;
  for (const t of txs) {
    const ownerKey = t.reportingOwnerId ? `cik:${t.reportingOwnerId}` : `name:${t.owner || t.accessionNumber}`;
    const o = owners.get(ownerKey) ?? { owner: t.owner, reportingOwnerId: t.reportingOwnerId, relationship: t.relationship, bought: 0, sold: 0, netShares: 0, lastTransaction: t.transactionDate ?? "" };
    if ((t.code === "P" || t.code === "S") && t.value == null) unpricedOpenMarketTransactions++;
    if (t.code === "P") { buys.count++; buys.shares += t.shares ?? 0; buys.value += t.value ?? 0; }
    if (t.code === "S") { sells.count++; sells.shares += t.shares ?? 0; sells.value += t.value ?? 0; }
    if (t.acquiredOrDisposed === "A") { o.bought += t.shares ?? 0; o.netShares += t.shares ?? 0; }
    if (t.acquiredOrDisposed === "D") { o.sold += t.shares ?? 0; o.netShares -= t.shares ?? 0; }
    if (t.transactionDate && t.transactionDate > o.lastTransaction) o.lastTransaction = t.transactionDate;
    owners.set(ownerKey, o);
  }
  const round = (x: { count: number; shares: number; value: number }) => ({ ...x, value: Math.round(x.value) });
  return { filings, transactions: txs.length, unpricedOpenMarketTransactions, openMarketBuys: round(buys), openMarketSells: round(sells), byOwner: [...owners.values()].sort((a, b) => Math.abs(b.netShares) - Math.abs(a.netShares)) };
}

// ─── Filing text ─────────────────────────────────────────────────────

/** Strip HTML/iXBRL to readable text. */
export function htmlToText(html: string): string {
  return he.decode(
    html
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<head[\s\S]*?<\/head>/gi, " ")
      .replace(/<ix:header[\s\S]*?<\/ix:header>/gi, " ")
      .replace(/<\/(p|div|tr|li|h[1-6]|table|br)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      // Inline tags vanish without a space — XBRL viewers wrap single words in
      // nested spans, and a space here split words mid-letter ("RIS K FACTORS"
      // in MSFT's 10-K), breaking section extraction.
      .replace(/<\/?(span|font|b|i|u|em|strong|a|ix:[a-z]+|sup|sub)\b[^>]*>/gi, "")
      .replace(/<[^>]+>/g, " "),
  ).replace(/[ \t\u00a0]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
}

/** Locate a section (e.g. risk factors) in filing text. Skips the table of contents by taking the LAST heading match that has substantial body. */
export function extractSection(text: string, section: keyof typeof FILING_SECTIONS): { title: string; text: string } | null {
  const spec = FILING_SECTIONS[section];
  const re = new RegExp(spec.pattern.source, "gi");
  const starts: Array<{ index: number; own: string }> = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const own = /item\s*(\d+[a-c]?)/i.exec(m[0])?.[1]?.toLowerCase() ?? "";
    starts.push({ index: m.index, own });
  }
  if (!starts.length) return null;
  // The next DIFFERENT "Item N." heading marks the end — filings repeat the
  // section's own item number as a running page header/footer.
  const nextItem = /\n\s*item\s*(\d+[a-c]?)\.?\s+[A-Z]/gi;
  let best: { start: number; end: number } | null = null;
  for (const st of starts) {
    nextItem.lastIndex = st.index + 20;
    let end = text.length;
    for (let n = nextItem.exec(text); n; n = nextItem.exec(text)) {
      if (n[1].toLowerCase() !== st.own) { end = n.index; break; }
    }
    if (!best || end - st.index > best.end - best.start) best = { start: st.index, end };
  }
  if (!best) return null;
  return { title: spec.title, text: text.slice(best.start, best.end).trim() };
}

/** Fetch a filing's primary document as plain text. Pass the accession number from sec_recent_filings. */
export async function getFilingText(cik: string, accessionNumber: string): Promise<{ form: string; filingDate: string; url: string; text: string }> {
  const { filings } = await getRecentFilings(cik, { limit: 1000 });
  const f = filings.find(x => x.accessionNumber === accessionNumber || x.accessionNumber.replace(/-/g, "") === accessionNumber.replace(/-/g, ""));
  if (!f) throw new Error(`sec: accession ${accessionNumber} not found in recent filings for CIK ${cik}`);
  const html = await wwwApi.getText(`/Archives/edgar/data/${Number(cik)}/${f.accessionNumber.replace(/-/g, "")}/${f.primaryDocument}`);
  return { form: f.form, filingDate: f.filingDate, url: f.url, text: htmlToText(html) };
}

/** Clear cached responses from all clients. */
export function clearCache(): void {
  dataApi.clearCache();
  searchApi.clearCache();
  wwwApi.clearCache();
}
