/**
 * CFPB SDK — typed API client for the Consumer Financial Protection Bureau
 * Consumer Complaint Database.
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { searchComplaints, getCompanyComplaints, getComplaintTrends } from "fedpipe/sdk/cfpb";
 *
 *   const data = await searchComplaints({ product: "Mortgage", state: "CA" });
 *   console.log(data);
 *
 * No API key required.
 * Docs: https://cfpb.github.io/api/ccdb/
 * Database: https://www.consumerfinance.gov/data-research/consumer-complaints/
 */

import { createClient, qp } from "../../shared/client.js";
import { searchComplaintTrends } from "./trends.js";

// ─── Client ──────────────────────────────────────────────────────────

const client = createClient({
  baseUrl: "https://www.consumerfinance.gov/data-research/consumer-complaints/search/api/v1",
  name: "cfpb",
  rateLimit: { perSecond: 5, burst: 10 },
  cacheTtlMs: 60 * 60 * 1000, // 1 hour
});

// ─── Types ───────────────────────────────────────────────────────────

/** Complaint. */
export interface Complaint {
  complaint_id?: number;
  date_received?: string;
  product?: string;
  sub_product?: string;
  issue?: string;
  sub_issue?: string;
  company?: string;
  state?: string;
  zip_code?: string;
  company_response?: string;
  company_public_response?: string;
  consumer_consent_provided?: string;
  consumer_disputed?: string;
  consumer_complaint_narrative?: string;
  timely?: string;
  date_sent_to_company?: string;
  submitted_via?: string;
  tags?: string;
  has_narrative?: boolean;
  [key: string]: unknown;
}

/** Complaint Search Result. */
export interface ComplaintSearchResult {
  timed_out?: boolean;
  _shards?: { failed?: number };
  hits: {
    total: number | { value: number; relation: string };
    hits: Array<{
      _source: Complaint;
      [key: string]: unknown;
    }>;
  };
  _meta?: {
    total_record_count?: number;
    last_updated?: string;
    last_indexed?: string;
    license?: string;
    break_points?: Record<string, [string | number, string | number]>;
    resolvedCompany?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Aggregation Bucket. */
export interface AggregationBucket {
  key: string;
  doc_count: number;
  [key: string]: unknown;
}

/** Suggest Result. */
/** The suggest endpoints return a bare JSON array of strings. */
export type SuggestResult = string[];

// ─── Reference Data ──────────────────────────────────────────────────

/** Financial product categories tracked by CFPB. */
export const PRODUCTS = {
  "Credit reporting, credit repair services, or other personal consumer reports": "Credit reporting & repair",
  "Debt collection": "Debt collection practices",
  "Mortgage": "Home mortgage complaints",
  "Credit card or prepaid card": "Credit/prepaid card issues",
  "Checking or savings account": "Bank account problems",
  "Student loan": "Student loan servicing",
  "Vehicle loan or lease": "Auto loans and leases",
  "Money transfer, virtual currency, or money service": "Transfers & crypto",
  "Payday loan, title loan, or personal loan": "Payday/personal loans",
  "Credit card": "Legacy credit card category",
} as const;

/** Fields available for aggregation. */
export const AGG_FIELDS = {
  product: "Financial product category",
  sub_product: "Product subcategory",
  issue: "Issue type",
  company: "Company name",
  state: "State abbreviation",
  company_response: "Company response type",
  timely: "Whether company responded timely (Yes/No)",
  consumer_disputed: "Whether consumer disputed (Yes/No)",
  submitted_via: "Submission channel (Web, Referral, Phone, etc.)",
  tags: "Special tags (Older American, Servicemember, etc.)",
} as const;

// ─── Public API ──────────────────────────────────────────────────────

/**
 * Search consumer complaints with filters.
 * Note: The `company` parameter requires the exact official name (e.g. "WELLS FARGO & COMPANY").
 * If an exact company match returns zero results, checks company suggestions
 * for a unique case-insensitive exact name and retries the company filter.
 *
 * Example:
 *   const data = await searchComplaints({ product: "Mortgage", state: "CA", size: 25 });
 *   const recent = await searchComplaints({ company: "Wells Fargo", sort: "created_date_desc" });
 */
export async function searchComplaints(opts: {
  search_term?: string;
  product?: string;
  company?: string;
  state?: string;
  issue?: string;
  date_received_min?: string;
  date_received_max?: string;
  company_received_min?: string;
  company_received_max?: string;
  company_response?: string;
  company_public_response?: string;
  consumer_consent_provided?: string;
  consumer_disputed?: string;
  has_narrative?: boolean;
  submitted_via?: string;
  timely?: string;
  tags?: string;
  zip_code?: string;
  size?: number;
  frm?: number;
  page?: number;
  sort?: string;
  field?: string;
  no_aggs?: boolean;
  no_highlight?: boolean;
  search_after?: string;
}): Promise<ComplaintSearchResult> {
  const params = qp(opts);

  const result = await client.get<ComplaintSearchResult>("/", params);

  const total = complaintTotal(result);
  if (total.value === 0 && opts.company) {
    const normalize = (company: string) => company.trim().toUpperCase();
    const suggestions = await suggestCompany(opts.company);
    const matches = [...new Set(suggestions.filter(company => normalize(company) === normalize(opts.company!)))];
    if (matches.length === 1 && matches[0] !== opts.company) {
      const retry = await client.get<ComplaintSearchResult>("/", { ...params, company: matches[0] });
      complaintTotal(retry);
      return { ...retry, _meta: { ...retry._meta, resolvedCompany: matches[0] } };
    }
  }

  return result;
}

/** Validate the search envelope and preserve whether the source count is exact. */
export function complaintTotal(result: ComplaintSearchResult): { value: number; exact: boolean } {
  if (result?.timed_out || result?._shards?.failed) throw new Error("CFPB: source returned partial complaint results");
  const raw = result?.hits?.total;
  const value = typeof raw === "number" ? raw : raw?.value;
  if (value === undefined || !Number.isSafeInteger(value) || value < 0 || !Array.isArray(result.hits?.hits)) {
    throw new Error("CFPB: unexpected complaint search response shape");
  }
  return { value, exact: typeof raw === "number" || raw.relation === "eq" };
}

/**
 * Get complaint aggregations/counts grouped by a field.
 * Uses the search endpoint with size=0 to return only aggregations.
 *
 * Example:
 *   const byProduct = await getComplaintAggregations({ field: "product" });
 *   const byCompany = await getComplaintAggregations({ field: "company", state: "TX", size: 20 });
 */
export async function getComplaintAggregations(opts: {
  field: string;
  search_term?: string;
  product?: string;
  company?: string;
  state?: string;
  issue?: string;
  date_received_min?: string;
  date_received_max?: string;
  tags?: string;
  submitted_via?: string;
  timely?: string;
  zip_code?: string;
  size?: number;
}): Promise<ComplaintSearchResult> {
  // `field` here is the aggregation to read, NOT the API's `field` search-scope param
  // (which only accepts all|complaint_what_happened|company|company_public_response and
  // returns HTTP 400 otherwise). All aggregations come back when no_aggs=false.
  const { field: _field, ...rest } = opts;
  return searchComplaints({ ...rest, size: 0, no_aggs: false });
}

/**
 * Get complaint trends from exact, date-bounded search counts. The upstream
 * /trends endpoint was retired. Defaults to the last 12 calendar months,
 * including the current partial month; at most 60 month/quarter/year buckets.
 * Product/sub_product and issue/sub_issue drilldowns are supported. Cross-lens
 * drilldowns are unavailable. `focus` selects an exact value of the chosen lens.
 * Coverage and top-series limits are reported in the returned `_meta`.
 *
 * Example:
 *   const trends = await getComplaintTrends({ lens: "overview", date_received_min: "2020-01-01" });
 *   const byProduct = await getComplaintTrends({ lens: "product", company: "Wells Fargo" });
 */
export async function getComplaintTrends(opts: {
  lens?: string;
  sub_lens?: string;
  sub_lens_depth?: number;
  focus?: string;
  search_term?: string;
  product?: string;
  company?: string;
  state?: string;
  issue?: string;
  date_received_min?: string;
  date_received_max?: string;
  tags?: string;
  submitted_via?: string;
  timely?: string;
  zip_code?: string;
  trend_interval?: string;
}): Promise<unknown> {
  return searchComplaintTrends(client, opts);
}

/**
 * Get a specific complaint by its ID.
 *
 * Example:
 *   const complaint = await getComplaintById(1234567);
 */
export async function getComplaintById(complaintId: number): Promise<unknown> {
  return client.get<unknown>(`/${complaintId}`);
}

/**
 * Get complaint information broken down by state (geographic view).
 * Useful for building maps or comparing complaint rates across states.
 *
 * Example:
 *   const states = await getStateComplaints({ product: "Mortgage" });
 */
export async function getStateComplaints(opts?: {
  search_term?: string;
  product?: string;
  company?: string;
  issue?: string;
  date_received_min?: string;
  date_received_max?: string;
  tags?: string;
  submitted_via?: string;
  timely?: string;
}): Promise<unknown> {
  // CFPB removed /geo/states. The supported search endpoint supplies the
  // state facet when aggregations are enabled. Keep company filters exact.
  return client.get<ComplaintSearchResult>("/", qp({ ...opts, size: 0, no_aggs: false }));
}

/**
 * Get company name suggestions/autocomplete.
 *
 * Example:
 *   const suggestions = await suggestCompany("wells");
 */
export async function suggestCompany(text: string, size?: number): Promise<SuggestResult> {
  const result = await client.get<SuggestResult>("/_suggest_company/", {
    text,
    size: size ?? 10,
  });
  if (!Array.isArray(result) || result.some(company => typeof company !== "string")) {
    throw new Error("CFPB: unexpected company suggestions response");
  }
  return result;
}

/**
 * Get general search suggestions/autocomplete.
 *
 * Example:
 *   const suggestions = await suggestSearch("mortgage fraud");
 */
export async function suggestSearch(text: string, size?: number): Promise<SuggestResult> {
  return client.get<SuggestResult>("/_suggest/", {
    text,
    size: size ?? 10,
  });
}

/** Clear cached responses. */
export function clearCache(): void {
  client.clearCache();
}
