/**
 * IRS Form 990 SDK - typed client for ProPublica's Nonprofit Explorer API,
 * which mirrors IRS tax-exempt bulk data and 990 e-file extracts.
 *
 * API: {@link https://projects.propublica.org/nonprofits/api}
 *
 * No API key required. Be gentle: ProPublica asks for reasonable use.
 */

import { createClient } from "../../shared/client.js";

const api = createClient({
  baseUrl: "https://projects.propublica.org",
  name: "nonprofits",
  rateLimit: { perSecond: 1, burst: 3 },
  cacheTtlMs: 24 * 60 * 60 * 1000, // IRS bulk data updates monthly
  timeoutMs: 30_000,
});

// ─── Types ───────────────────────────────────────────────────────────

export interface NonprofitHit {
  ein: string;
  einFormatted: string;
  name: string;
  city: string | null;
  state: string | null;
  nteeCode: string | null;
  subsection: number | null; // 3 = 501(c)(3), 4 = 501(c)(4), ...
}

export interface NonprofitSearchResult {
  total: number;
  hits: NonprofitHit[];
}

/** One Form 990 filing or available PDF. Financial fields are absent for PDF-only filings. */
export interface FilingYear {
  year: number;
  taxPeriod: string | null;
  filed: string | null;
  formType: string;
  totalRevenue: number | null;
  totalExpenses: number | null;
  totalAssets: number | null;
  totalLiabilities: number | null;
  contributions: number | null;
  programRevenue: number | null;
  officerCompPct: number | null;
  pdfUrl: string | null;
  hasFinancialExtract?: boolean;
}

export interface NonprofitDetail {
  ein: string;
  name: string;
  address: string | null;
  city: string | null;
  state: string | null;
  subsection: number | null;
  nteeCode: string | null;
  rulingDate: string | null;
  latestAssetAmount: number | null;
  filings: FilingYear[];
}

// ─── API functions ───────────────────────────────────────────────────

function normalizeEin(value: number | string): string {
  const text = String(value).trim();
  if (!/^(?:\d{1,9}|\d{2}-\d{7})$/.test(text)) throw new Error("Provide a valid nine-digit EIN.");
  return text.replace("-", "").padStart(9, "0");
}

/** Search tax-exempt organizations by name. */
export async function searchNonprofits(params: {
  query: string;
  state?: string;      // 2-letter
  nteePrefix?: number; // 1-10, ProPublica's major NTEE grouping
  subsection?: number; // 3, 4, 6, ...
  page?: number;
}): Promise<NonprofitSearchResult> {
  const q: Record<string, string | number> = { q: params.query };
  if (params.state) q["state[id]"] = params.state.toUpperCase();
  if (params.nteePrefix != null) q["ntee[id]"] = params.nteePrefix;
  if (params.subsection != null) q["c_code[id]"] = params.subsection;
  if (params.page) q.page = params.page;

  const res = await api.get<Record<string, any>>("/nonprofits/api/v2/search.json", q);
  if (!Array.isArray(res.organizations)) throw new Error("Nonprofit Explorer search returned no organizations array.");
  const orgs = res.organizations;
  return {
    total: Number(res.total_results ?? orgs.length),
    hits: orgs.map((o: Record<string, any>) => ({
      ein: normalizeEin(o.ein ?? o.strein),
      einFormatted: String(o.strein ?? o.ein),
      name: String(o.name ?? ""),
      city: o.city ?? null,
      state: o.state ?? null,
      nteeCode: o.ntee_code ?? null,
      subsection: o.subseccd != null ? Number(o.subseccd) : null,
    })),
  };
}

const FORM_TYPES: Record<number, string> = { 0: "990", 1: "990-EZ", 2: "990-PF" };

function mapFilings(rows: unknown, hasFinancialExtract: boolean): FilingYear[] {
  if (rows === undefined) return [];
  if (!Array.isArray(rows)) throw new Error("Nonprofit Explorer returned an invalid filings collection.");
  return rows
    .map((f: Record<string, any>): FilingYear => ({
      year: Number(f.tax_prd_yr),
      taxPeriod: /^\d{6}$/.test(String(f.tax_prd ?? "")) ? String(f.tax_prd) : null,
      filed: /^\d{4}-\d{2}-\d{2}/.exec(String(f.filing_date ?? ""))?.[0] ?? null,
      formType: FORM_TYPES[Number(f.formtype)] ?? String(f.formtype),
      totalRevenue: hasFinancialExtract ? f.totrevenue ?? null : null,
      totalExpenses: hasFinancialExtract ? f.totfuncexpns ?? null : null,
      totalAssets: hasFinancialExtract ? f.totassetsend ?? null : null,
      totalLiabilities: hasFinancialExtract ? f.totliabend ?? null : null,
      contributions: hasFinancialExtract ? f.totcntrbgfts ?? null : null,
      programRevenue: hasFinancialExtract ? f.totprgmrevnue ?? null : null,
      officerCompPct: hasFinancialExtract && f.pct_compnsatncurrofcr != null ? Number(f.pct_compnsatncurrofcr) : null,
      pdfUrl: f.pdf_url ?? null,
      hasFinancialExtract,
    }))
    .filter(filing => Number.isInteger(filing.year) && filing.year > 0);
}

/** Full organization record with multi-year 990 financials, by EIN. */
export async function getNonprofit(ein: number | string): Promise<NonprofitDetail | null> {
  const id = normalizeEin(ein);
  let res: Record<string, any>;
  try {
    res = await api.get<Record<string, any>>(`/nonprofits/api/v2/organizations/${id}.json`, {});
  } catch (e) {
    if (/\bHTTP 404\b/i.test(String((e as Error).message))) return null;
    throw e;
  }
  const o = res.organization;
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("Nonprofit Explorer returned no organization record.");
  const returnedEin = normalizeEin(o.ein ?? id);
  if (returnedEin !== id) throw new Error("Nonprofit Explorer returned an organization record with a different EIN.");
  const extracted = mapFilings(res.filings_with_data, true);
  const documents = mapFilings(res.filings_without_data, false);
  const key = (filing: FilingYear) => filing.taxPeriod ? `${filing.taxPeriod}/${filing.formType}` : undefined;
  const pdfOnly: FilingYear[] = [];
  const extractedByPeriod = new Map<string, FilingYear[]>();
  const documentsByPeriod = new Map<string, FilingYear[]>();
  for (const [records, index] of [[extracted, extractedByPeriod], [documents, documentsByPeriod]] as const) {
    for (const filing of records) {
      const period = key(filing);
      if (!period) continue;
      const rows = index.get(period) ?? [];
      rows.push(filing);
      index.set(period, rows);
    }
  }
  for (const document of documents) {
    const period = key(document);
    const matches = period ? extractedByPeriod.get(period) ?? [] : [];
    if (matches.length && !document.pdfUrl) continue;
    if (document.pdfUrl && matches.some(filing => filing.pdfUrl === document.pdfUrl)) continue;
    if (period && matches.length === 1 && !matches[0].pdfUrl && documentsByPeriod.get(period)?.length === 1) {
      matches[0].pdfUrl = document.pdfUrl;
    } else {
      pdfOnly.push(document);
    }
  }
  const filings = [...extracted, ...pdfOnly].sort((a, b) => b.year - a.year ||
    (b.taxPeriod ?? "").localeCompare(a.taxPeriod ?? "") || (b.filed ?? "").localeCompare(a.filed ?? ""));

  return {
    ein: returnedEin,
    name: String(o.name ?? ""),
    address: o.address ?? null,
    city: o.city ?? null,
    state: o.state ?? null,
    subsection: o.subsection_code != null ? Number(o.subsection_code) : null,
    nteeCode: o.ntee_code ?? null,
    rulingDate: o.ruling_date ?? null,
    latestAssetAmount: o.asset_amount != null ? Number(o.asset_amount) : null,
    filings,
  };
}

// ─── Cache management ────────────────────────────────────────────────

export function clearCache(): void {
  api.clearCache();
}
