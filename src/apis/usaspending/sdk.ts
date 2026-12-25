/**
 * USAspending SDK — typed API client for USAspending.gov API v2.
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { searchAwards, spendingByAgency } from "fedpipe/sdk/usaspending";
 *
 *   const awards = await searchAwards({ keyword: "solar energy", awardType: "contracts" });
 *   console.log(awards.total, awards.awards);
 *
 * No API key required — completely open.
 */

import { createClient } from "../../shared/client.js";

// ─── Client ──────────────────────────────────────────────────────────

const api = createClient({
  baseUrl: "https://api.usaspending.gov/api/v2",
  name: "usaspending",
  // No auth — completely open API
  rateLimit: { perSecond: 5, burst: 15 },
  cacheTtlMs: 30 * 60 * 1000, // 30 min — data updates nightly
  timeoutMs: 60_000, // USAspending POST search endpoints can be slow
});

// ─── Types ───────────────────────────────────────────────────────────

/** Award. */
export interface Award {
  recipientName: string | null;
  awardId: string | null;
  awardAmount: number | null;
  totalOutlays: number | null;
  loanValue?: number | null;
  subsidyCost?: number | null;
  descriptionTruncated?: boolean;
  awardingAgency: string | null;
  awardType: string | null;
  description: string | null;
  startDate: string | null;
  endDate: string | null;
  state: string | null;
}

/** Award Search Result. */
export interface AwardSearchResult {
  /** Result count for this page — the API does not report an overall total. */
  total: number;
  /** Whether another page of results exists. */
  hasNext: boolean;
  awardType: string;
  period: { start_date: string; end_date: string };
  page: number;
  awards: Award[];
}

/** Category Item. */
export interface CategoryItem {
  name: string | null;
  amount: number | null;
}

/** State Spending Detail. */
export interface StateSpendingDetail {
  fiscalYear: number;
  scope: "place_of_performance";
  populationYear: number | null;
  medianHouseholdIncomeYear: number | null;
  name: string | null;
  totalAwards: number | null;
  totalFaceValueLoans: number | null;
  awardCount: number | null;
  population: number | null;
  perCapita: number | null;
  medianHouseholdIncome: number | null;
}

/** State Spending Summary. */
export interface StateSpendingSummary {
  name: string | null;
  amount: number | null;
  perCapita: number | null;
  population: number | null;
}

/** Spending Period. */
export interface SpendingPeriod {
  fiscalYear: number | null;
  calendarYear?: number | null;
  month: number | null;
  quarter: number | null;
  amount: number | null;
}

/** Agency Overview. */
export interface AgencyOverview {
  name: string | null;
  agencyCode: string;
  fiscalYear: number;
  mission: string | null;
  website: string | null;
  totalBudgetaryResources: number | null;
  obligationsIncurred: number | null;
  budgetStatus?: string;
}

// ─── Reference Data ──────────────────────────────────────────────────

/** Award type code groupings. */
export const awardTypes: Record<string, string[]> = {
  contracts: ["A", "B", "C", "D"],
  grants: ["02", "03", "04", "05"],
  loans: ["07", "08"],
  direct_payments: ["06", "10"],
  insurance: ["09"],
  other: ["11"],
};

/** Common toptier agency codes. */
export const agencyCodes = {
  "097": "Department of Defense",
  "075": "Department of Health and Human Services",
  "069": "Department of the Treasury",
  "089": "Department of Energy",
  "012": "Department of Agriculture",
  "015": "Department of Justice",
  "036": "Department of Veterans Affairs",
  "013": "Department of Commerce",
  "070": "Department of Homeland Security",
  "080": "NASA",
  "068": "Environmental Protection Agency",
  "014": "Department of the Interior",
  "086": "Department of Housing and Urban Development",
  "049": "National Science Foundation",
  "028": "Department of State",
  "073": "Small Business Administration",
  "024": "Department of Transportation",
  "091": "Department of Education",
  "016": "Department of Labor",
} as const;

/** US state/territory two-letter codes to FIPS codes. */
export const stateFips = {
  AL: "01", AK: "02", AZ: "04", AR: "05", CA: "06", CO: "08", CT: "09",
  DE: "10", DC: "11", FL: "12", GA: "13", HI: "15", ID: "16", IL: "17",
  IN: "18", IA: "19", KS: "20", KY: "21", LA: "22", ME: "23", MD: "24",
  MA: "25", MI: "26", MN: "27", MS: "28", MO: "29", MT: "30", NE: "31",
  NV: "32", NH: "33", NJ: "34", NM: "35", NY: "36", NC: "37", ND: "38",
  OH: "39", OK: "40", OR: "41", PA: "42", RI: "44", SC: "45", SD: "46",
  TN: "47", TX: "48", UT: "49", VT: "50", VA: "51", WA: "53", WV: "54",
  WI: "55", WY: "56", PR: "72", VI: "78", GU: "66", AS: "60", MP: "69",
} as const;

// ─── Helpers ─────────────────────────────────────────────────────────

/** Get the current federal fiscal year (Oct 1 – Sep 30). */
export function currentFiscalYear(): number {
  return fiscalYearFor(new Date());
}

function fiscalYearFor(date: Date): number {
  return date.getUTCFullYear() + Number(date.getUTCMonth() >= 9);
}

/** Resolve an award_type string to API codes. */
export function resolveAwardTypeCodes(awardType: string): string[] {
  const lower = awardType.toLowerCase().trim();
  return (awardTypes as Record<string, string[]>)[lower] || awardType.split(",").map(s => s.trim());
}

function buildFiscalYearPeriod(fy: number): { start_date: string; end_date: string }[] {
  return [{ start_date: `${fy - 1}-10-01`, end_date: `${fy}-09-30` }];
}

function numeric(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function calendarDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function dateWindow(start_date: string, end_date: string) {
  for (const date of [start_date, end_date]) {
    const parsed = new Date(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || calendarDay(parsed) !== date) {
      throw new Error("USAspending dates must be valid YYYY-MM-DD values.");
    }
  }
  if (start_date > end_date) throw new Error("USAspending start date must be on or before its end date.");
  return { start_date, end_date };
}

// ─── Public API ──────────────────────────────────────────────────────

/** Search federal spending awards (contracts, grants, loans, direct payments). */
export async function searchAwards(params: {
  keyword?: string;
  awardType?: string;
  agency?: string;
  recipient?: string;
  state?: string;
  startDate?: string;
  endDate?: string;
  minAmount?: number;
  maxAmount?: number;
  limit?: number;
  page?: number;
  sortField?: string;
}): Promise<AwardSearchResult> {
  const filters: Record<string, unknown> = {};

  if (params.keyword) filters.keywords = [params.keyword];
  // award_type_codes is required by the API and must all come from ONE group
  // (mixing e.g. contracts + grants returns HTTP 422) — default to contracts
  const awardType = params.awardType?.trim().toLowerCase() || "contracts";
  const codes = resolveAwardTypeCodes(awardType);
  filters.award_type_codes = codes;
  if (params.agency) filters.agencies = [{ type: "awarding", tier: "toptier", name: params.agency }];
  if (params.recipient) filters.recipient_search_text = [params.recipient];
  if (params.state) filters.place_of_performance_locations = [{ country: "USA", state: params.state.toUpperCase() }];

  // Date range — API minimum is 2007-10-01
  const endDate = params.endDate || calendarDay(new Date());
  dateWindow(endDate, endDate);
  const fy = fiscalYearFor(new Date(endDate));
  const requestedPeriod = dateWindow(params.startDate || `${fy - 1}-10-01`, endDate);
  const period = dateWindow(requestedPeriod.start_date < "2007-10-01" ? "2007-10-01" : requestedPeriod.start_date, requestedPeriod.end_date);
  filters.time_period = [period];

  if (params.minAmount !== undefined || params.maxAmount !== undefined) {
    filters.award_amounts = [{ lower_bound: params.minAmount, upper_bound: params.maxAmount }];
  }

  const isLoan = codes.length > 0 && codes.every(code => awardTypes.loans.includes(code));
  const page = params.page ?? 1;
  const body: Record<string, unknown> = {
    filters,
    fields: [
      "Award ID", "Recipient Name", "Awarding Agency",
      ...(isLoan ? ["Loan Value", "Subsidy Cost"] : ["Award Amount"]),
      "Total Outlays", "Description", "Start Date", "End Date",
      "Award Type", "recipient_id", "Place of Performance State Code",
    ],
    limit: params.limit || 25,
    page,
    sort: params.sortField || (isLoan ? "Loan Value" : "Award Amount"),
    order: "desc",
  };

  const res = await api.post<{ results?: Record<string, unknown>[]; page_metadata?: { total?: number; hasNext?: boolean } }>(
    "/search/spending_by_award/", body,
  );

  // spending_by_award does not return a total count — only hasNext for pagination
  return {
    total: res.page_metadata?.total ?? res.results?.length ?? 0,
    awardType, period, page,
    hasNext: res.page_metadata?.hasNext ?? false,
    awards: (res.results ?? []).map(r => ({
      recipientName: (r["Recipient Name"] as string) || null,
      awardId: (r["Award ID"] as string) || null,
      awardAmount: numeric(r["Award Amount"]),
      totalOutlays: numeric(r["Total Outlays"]),
      ...(isLoan ? { loanValue: numeric(r["Loan Value"]), subsidyCost: numeric(r["Subsidy Cost"]) } : {}),
      awardingAgency: (r["Awarding Agency"] as string) || null,
      awardType: (r["Award Type"] as string) || null,
      description: r["Description"] ? String(r["Description"]).slice(0, 300) : null,
      descriptionTruncated: r["Description"] && String(r["Description"]).length > 300 ? true : undefined,
      startDate: (r["Start Date"] as string) || null,
      endDate: (r["End Date"] as string) || null,
      state: (r["Place of Performance State Code"] as string) || null,
    })),
  };
}

/** Get federal spending broken down by awarding agency. */
interface AgencySpendingOptions {
  fiscalYear?: number;
  state?: string;
  keyword?: string;
  awardType?: string;
  limit?: number;
  page?: number;
}

export async function spendingByAgency(params: AgencySpendingOptions): Promise<CategoryItem[]> {
  return (await queryAgencySpending(params)).items;
}

export async function queryAgencySpending(params: AgencySpendingOptions) {
  const fy = params.fiscalYear || currentFiscalYear();
  const filters: Record<string, unknown> = { time_period: buildFiscalYearPeriod(fy) };

  if (params.state) filters.place_of_performance_locations = [{ country: "USA", state: params.state.toUpperCase() }];
  if (params.keyword) filters.keywords = [params.keyword];
  if (params.awardType && (awardTypes as Record<string, string[]>)[params.awardType.toLowerCase()]) {
    filters.award_type_codes = (awardTypes as Record<string, string[]>)[params.awardType.toLowerCase()];
  }

  return spendingByCategory("awarding_agency", filters, params.limit ?? 20, params.page ?? 1);
}

/** Get federal spending for a single state (GET) or all states (POST). */
export async function spendingByState(params: {
  state?: string;
  fiscalYear?: number;
}): Promise<{ detail: StateSpendingDetail } | { states: StateSpendingSummary[]; scope: "place_of_performance" }> {
  const fy = params.fiscalYear ?? currentFiscalYear();
  if (params.state) {
    const fips = (stateFips as Record<string, string>)[params.state.toUpperCase()];
    const path = `/recipient/state/${fips || params.state.toUpperCase()}/`;
    const res = await api.get<Record<string, unknown>>(path, { year: fy });
    if (!res || typeof res.name !== "string") throw new Error("USAspending returned an invalid state profile.");
    return {
      detail: {
        fiscalYear: fy,
        scope: "place_of_performance",
        populationYear: numeric(res.pop_year),
        medianHouseholdIncomeYear: numeric(res.mhi_year),
        name: (res.name as string) || null,
        totalAwards: numeric(res.total_prime_amount),
        totalFaceValueLoans: numeric(res.total_face_value_loan_amount),
        awardCount: numeric(res.total_prime_awards),
        population: numeric(res.population),
        perCapita: numeric(res.award_amount_per_capita),
        medianHouseholdIncome: numeric(res.median_household_income),
      },
    };
  }

  // All states via geography
  const res = await api.post<{ results?: Record<string, unknown>[] }>(
    "/search/spending_by_geography/",
    {
      scope: "place_of_performance",
      geo_layer: "state",
      filters: { time_period: buildFiscalYearPeriod(fy) },
    },
  );

  if (!Array.isArray(res?.results)) throw new Error("USAspending returned an invalid state geography response.");
  return {
    scope: "place_of_performance",
    states: res.results.map(r => ({
      name: (r.display_name as string) || (r.shape_code as string) || null,
      amount: numeric(r.aggregated_amount),
      perCapita: numeric(r.per_capita),
      population: numeric(r.population),
    })).sort((a, b) => (b.amount ?? -Infinity) - (a.amount ?? -Infinity)),
  };
}

/** Get the top recipients of federal spending. */
interface RecipientSpendingOptions {
  fiscalYear?: number;
  awardType?: string;
  state?: string;
  agency?: string;
  limit?: number;
  page?: number;
}

export async function topRecipients(params: RecipientSpendingOptions): Promise<CategoryItem[]> {
  return (await queryRecipientSpending(params)).items;
}

export async function queryRecipientSpending(params: RecipientSpendingOptions) {
  const fy = params.fiscalYear || currentFiscalYear();
  const filters: Record<string, unknown> = { time_period: buildFiscalYearPeriod(fy) };

  if (params.awardType && (awardTypes as Record<string, string[]>)[params.awardType.toLowerCase()]) {
    filters.award_type_codes = (awardTypes as Record<string, string[]>)[params.awardType.toLowerCase()];
  }
  if (params.state) filters.place_of_performance_locations = [{ country: "USA", state: params.state.toUpperCase() }];
  if (params.agency) filters.agencies = [{ type: "awarding", tier: "toptier", name: params.agency }];

  return spendingByCategory("recipient", filters, params.limit ?? 25, params.page ?? 1);
}

async function spendingByCategory(category: "awarding_agency" | "recipient", filters: Record<string, unknown>, limit: number, page: number) {
  const res = await api.post<{ results?: Record<string, unknown>[]; page_metadata?: { hasNext?: boolean; total?: number } }>(
    `/search/spending_by_category/${category}/`, { category, filters, limit, page },
  );
  return {
    page,
    hasNext: res.page_metadata?.hasNext,
    total: res.page_metadata?.total,
    items: (res.results ?? []).map(r => ({
      name: (r.name as string) || null,
      amount: numeric(r.amount),
    })),
  };
}

/** Get federal spending aggregated by time period. */
interface SpendingOverTimeOptions {
  group?: string;
  startDate?: string;
  endDate?: string;
  agency?: string;
  awardType?: string;
  state?: string;
  keyword?: string;
}

export async function spendingOverTime(params: SpendingOverTimeOptions): Promise<SpendingPeriod[]> {
  return (await querySpendingOverTime(params)).rows;
}

export async function querySpendingOverTime(params: SpendingOverTimeOptions) {
  const now = new Date();
  const defaultStart = new Date(now);
  defaultStart.setUTCFullYear(defaultStart.getUTCFullYear() - 3);
  const period = dateWindow(params.startDate || calendarDay(defaultStart), params.endDate || calendarDay(now));
  const filters: Record<string, unknown> = { time_period: [period] };
  const group = params.group ?? "month";

  if (params.agency) filters.agencies = [{ type: "awarding", tier: "toptier", name: params.agency }];
  if (params.awardType && (awardTypes as Record<string, string[]>)[params.awardType.toLowerCase()]) {
    filters.award_type_codes = (awardTypes as Record<string, string[]>)[params.awardType.toLowerCase()];
  }
  if (params.state) filters.place_of_performance_locations = [{ country: "USA", state: params.state.toUpperCase() }];
  if (params.keyword) filters.keywords = [params.keyword];

  const res = await api.post<{ results?: Record<string, unknown>[] }>(
    "/search/spending_over_time/",
    { group, filters },
  );

  const rows = (res.results ?? []).map(r => {
    const monthOrQuarter = r.time_period as Record<string, unknown> | undefined;
    return {
      fiscalYear: numeric(monthOrQuarter?.fiscal_year),
      ...(group === "calendar_year" ? { calendarYear: numeric(monthOrQuarter?.calendar_year) } : {}),
      month: numeric(monthOrQuarter?.month),
      quarter: numeric(monthOrQuarter?.quarter),
      amount: numeric(r.aggregated_amount),
    };
  }).sort((a, b) => (a.fiscalYear ?? a.calendarYear ?? 0) - (b.fiscalYear ?? b.calendarYear ?? 0) ||
    (a.quarter ?? 0) - (b.quarter ?? 0) || (a.month ?? 0) - (b.month ?? 0));
  return { rows, period, group };
}

/** Get an overview of a federal agency's spending, including budgetary resources. */
export async function agencyOverview(
  agencyCode: string,
  fiscalYear?: number,
): Promise<AgencyOverview> {
  const queryParams: Record<string, string | number | undefined> = {};
  if (fiscalYear) queryParams.fiscal_year = fiscalYear;

  const res = await api.get<Record<string, unknown>>(`/agency/${agencyCode}/`, queryParams);

  const fy = fiscalYear ?? numeric(res.fiscal_year) ?? currentFiscalYear();

  let totalBudgetaryResources: number | null = null;
  let obligationsIncurred: number | null = null;
  let budgetStatus: string | undefined;
  try {
    const budgetRes = await api.get<{ agency_data_by_year?: Record<string, unknown>[] }>(
      `/agency/${agencyCode}/budgetary_resources/`,
    );
    const resource = budgetRes.agency_data_by_year?.find(row => numeric(row.fiscal_year) === fy);
    if (resource) {
      totalBudgetaryResources = numeric(resource.agency_budgetary_resources);
      obligationsIncurred = numeric(resource.agency_total_obligated);
    } else {
      budgetStatus = `Budget endpoint returned no agency resource row for FY ${fy}.`;
    }
  } catch (error) {
    budgetStatus = `Budget lookup failed: ${error instanceof Error ? error.message : String(error)}`;
  }

  return {
    name: (res.name as string) || null,
    agencyCode,
    fiscalYear: fy,
    mission: (res.mission as string) || null,
    website: (res.website as string) || null,
    totalBudgetaryResources,
    obligationsIncurred,
    budgetStatus,
  };
}

/** Clear cached responses. */
export function clearCache(): void {
  api.clearCache();
}
