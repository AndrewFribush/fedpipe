/**
 * FEC SDK — typed API client for OpenFEC (Federal Election Commission).
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { searchCandidates, getCandidateFinancials } from "fedpipe/sdk/fec";
 *
 * Requires DATA_GOV_API_KEY env var. Get one at https://api.data.gov/signup/
 * Docs: https://api.open.fec.gov/developers/
 */

import { z } from "zod";
import { createClient, qp, type Params } from "../../shared/client.js";

// ─── Client ──────────────────────────────────────────────────────────

const api = createClient({
  baseUrl: "https://api.open.fec.gov/v1",
  name: "fec",
  auth: { type: "query", envParams: { api_key: "DATA_GOV_API_KEY" } },
  rateLimit: { perSecond: 3, burst: 10 }, // 1000 req/hour ≈ ~0.28/s, burst for interactive use
  cacheTtlMs: 30 * 60 * 1000, // 30 min
});

// ─── Types ───────────────────────────────────────────────────────────

/** Fec Pagination. */
export interface FecPagination {
  page: number;
  per_page: number;
  count: number;
  pages: number;
  is_count_exact?: boolean;
  last_indexes?: Record<string, string | number | boolean | null> | null;
}

/** Fec Candidate. */
export interface FecCandidate {
  candidate_id: string;
  name: string;
  party: string;
  party_full?: string;
  office: string;
  office_full?: string;
  state?: string;
  district?: string;
  election_years?: number[];
  candidate_status?: string;
  incumbent_challenge?: string;
  incumbent_challenge_full?: string;
  has_raised_funds?: boolean;
  [key: string]: unknown;
}

/** Fec Committee. */
export interface FecCommittee {
  committee_id: string;
  name: string;
  committee_type: string;
  committee_type_full?: string;
  party?: string;
  party_full?: string;
  state?: string;
  designation?: string;
  designation_full?: string;
  filing_frequency?: string;
  [key: string]: unknown;
}

/** Fec Financial Totals. */
export interface FecFinancialTotals {
  cycle: number;
  receipts: number;
  disbursements: number;
  cash_on_hand_end_period?: number;
  last_cash_on_hand_end_period?: number;
  debts_owed_by_committee?: number;
  last_debts_owed_by_committee?: number;
  individual_contributions?: number;
  other_political_committee_contributions?: number;
  political_party_committee_contributions?: number;
  independent_expenditures?: number;
  coverage_start_date?: string;
  coverage_end_date?: string;
  committee_type?: string;
  committee_type_full?: string;
  [key: string]: unknown;
}

/** Fec Candidate Totals. */
export interface FecCandidateTotals {
  name: string;
  candidate_id?: string;
  party?: string;
  party_full?: string;
  state?: string;
  receipts: number;
  disbursements: number;
  cash_on_hand_end_period?: number;
  [key: string]: unknown;
}

/** Fec Search Result. */
export interface FecSearchResult<T> {
  pagination: FecPagination;
  results: T[];
}

/** Fec Disbursement. */
export interface FecDisbursement {
  committee_id: string;
  committee: { name: string; committee_id: string; party?: string } | null;
  recipient_name: string;
  recipient_committee_id: string | null;
  recipient_committee: { name: string; committee_id: string; party?: string; committee_type_full?: string } | null;
  disbursement_amount: number;
  disbursement_date: string;
  disbursement_description: string;
  recipient_state: string | null;
  line_number_label: string | null;
  memo_text: string | null;
  [key: string]: unknown;
}

/** Itemized individual contribution (Schedule A). */
export interface FecContribution {
  committee_id: string;
  committee_name: string | null;
  committee?: { name?: string; committee_id?: string } | null;
  contributor_name: string | null;
  contributor_employer: string | null;
  contributor_occupation: string | null;
  contributor_city: string | null;
  contributor_state: string | null;
  contributor_zip: string | null;
  contribution_receipt_amount: number | null;
  contribution_receipt_date: string | null;
  receipt_type_full: string | null;
  is_individual: boolean | null;
  candidate_id: string | null;
  candidate_name: string | null;
  memo_text: string | null;
  [key: string]: unknown;
}

/** Itemized independent expenditure line item (Schedule E). */
export interface FecIndependentExpenditure {
  committee_id: string;
  committee_name: string | null;
  committee?: { name?: string; committee_id?: string } | null;
  payee_name: string | null;
  expenditure_amount: number | null;
  expenditure_date: string | null;
  support_oppose_indicator: string | null; // "S" = support, "O" = oppose
  candidate_id: string | null;
  candidate_name: string | null;
  candidate_office_full: string | null;
  expenditure_description: string | null;
  category_code_full: string | null;
  election_type: string | null;
  most_recent?: boolean | null;
  amendment_indicator?: string | null;
  amendment_number?: number | null;
  transaction_id?: string | null;
  back_reference_transaction_id?: string | null;
  file_number?: number | null;
  sub_id?: string | null;
  [key: string]: unknown;
}

/** Independent expenditure totals for a candidate, split by support/oppose (Schedule E totals/by_candidate). */
export interface FecIETotalsByCandidate {
  candidate_id: string;
  cycle: number;
  support_oppose_indicator: string | null;
  total: number;
  [key: string]: unknown;
}
// ─── Reference Data ──────────────────────────────────────────────────────

/** FEC candidate status codes. */
export const CANDIDATE_STATUS = {
  C: "Current candidate",
  F: "Future candidate",
  N: "Not yet a candidate",
  P: "Prior candidate",
} as const;

/** FEC committee type codes. */
export const COMMITTEE_TYPES = {
  P: "Presidential",
  H: "House",
  S: "Senate",
  N: "PAC - Nonqualified",
  Q: "PAC - Qualified",
  X: "Party - Nonqualified",
  Y: "Party - Qualified",
  I: "Independent Expenditor",
  O: "Super PAC",
} as const;

/** FEC office name codes. */
export const OFFICE_NAMES = {
  H: "House",
  S: "Senate",
  P: "President",
} as const;
// ─── Public API ──────────────────────────────────────────────────────

/** Search for federal election candidates by name, state, party, office, or election year. */
export async function searchCandidates(opts: {
  name?: string;
  state?: string;
  party?: string;
  office?: string;
  election_year?: number;
  page?: number;
  per_page?: number;
} = {}): Promise<FecSearchResult<FecCandidate>> {
  return api.get<FecSearchResult<FecCandidate>>("/candidates/search/", {
    q: opts.name,
    state: opts.state,
    party: opts.party,
    office: opts.office,
    election_year: opts.election_year,
    page: opts.page ?? 1,
    per_page: opts.per_page ?? 20,
    sort: "-first_file_date",
  });
}

/** Search for political committees (PACs, campaign committees, party committees). */
export async function searchCommittees(opts: {
  name?: string;
  state?: string;
  committee_type?: string;
  cycle?: number;
  page?: number;
  per_page?: number;
} = {}): Promise<FecSearchResult<FecCommittee>> {
  return api.get<FecSearchResult<FecCommittee>>("/committees/", {
    q: opts.name,
    state: opts.state,
    committee_type: opts.committee_type,
    cycle: opts.cycle,
    page: opts.page ?? 1,
    per_page: opts.per_page ?? 20,
  });
}

/** Get financial summary for a candidate. */
export async function getCandidateFinancials(
  candidateId: string,
  cycle?: number,
): Promise<FecFinancialTotals[]> {
  const params: Record<string, string | number | undefined> = {};
  if (cycle) params.cycle = cycle;
  const res = await api.get<FecSearchResult<FecFinancialTotals>>(
    `/candidate/${candidateId}/totals/`, params,
  );
  return res.results ?? [];
}

/** Get financial totals for a committee (PAC, campaign, party). */
export async function getCommitteeFinancials(
  committeeId: string,
  cycle?: number,
): Promise<FecFinancialTotals[]> {
  const params: Record<string, string | number | undefined> = {};
  if (cycle) params.cycle = cycle;
  const res = await api.get<FecSearchResult<FecFinancialTotals>>(
    `/committee/${committeeId}/totals/`, params,
  );
  return res.results ?? [];
}

/** Get top candidates ranked by total money raised for a given office and cycle. */
export async function getTopCandidates(opts: {
  office: string;
  election_year: number;
  state?: string;
  per_page?: number;
}): Promise<FecSearchResult<FecCandidateTotals>> {
  return api.get<FecSearchResult<FecCandidateTotals>>("/candidates/totals/", {
    office: opts.office,
    election_year: opts.election_year,
    state: opts.state,
    sort: "-receipts",
    sort_null_only: "false",
    per_page: opts.per_page ?? 20,
    page: 1,
  });
}

const cursorIndex = z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]);
const cursorDate = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:[T ].+)?$/)
  .refine(date => Number.isFinite(Date.parse(date)));
const cursorAmount = z.union([z.number(), z.string().regex(/^-?\d+(?:\.\d+)?$/)]);
const cursorBase = {
  last_index: cursorIndex.optional().describe("Last index from pagination.last_indexes"),
  sort_null_only: z.boolean().optional().describe("Cursor is in the null-valued portion of the sort"),
  sort: z.string().regex(/^-?[a-z][a-z0-9_]*$/i).optional().describe("OpenFEC sort field, prefixed by - for descending. Reuse the same sort on later pages."),
};
export const contributionCursor = z.object({
  ...cursorBase,
  last_contribution_receipt_date: cursorDate.nullish(),
  last_contribution_receipt_amount: cursorAmount.nullish(),
});
export const disbursementCursor = z.object({
  ...cursorBase,
  last_disbursement_date: cursorDate.nullish(),
  last_disbursement_amount: cursorAmount.nullish(),
});
export const expenditureCursor = z.object({
  ...cursorBase,
  last_expenditure_date: cursorDate.nullish(),
  last_expenditure_amount: cursorAmount.nullish(),
  last_office_total_ytd: cursorAmount.nullish(),
  last_support_oppose_indicator: z.enum(["S", "O"]).nullish(),
});

function scheduleParams(cursor: Partial<Record<string, string | number | boolean | null>>, defaultSort: string) {
  const { sort, last_index, sort_null_only, ...values } = cursor;
  const sortField = String(sort ?? defaultSort).replace(/^-/, "");
  const sortKey = `last_${sortField}`;
  const sortValue = values[sortKey];
  const cursorFields = Object.keys(values).filter(key => values[key] !== undefined);
  const inNulls = sort_null_only ?? (sortValue === null);
  const invalidCursor = last_index === undefined
    ? cursorFields.length > 0 || inNulls
    : (sortValue == null && sortField !== "sub_id" && !inNulls) || (sortValue != null && inNulls);
  if (cursorFields.some(key => key !== sortKey) || invalidCursor) {
    throw new Error("Use last_index and the OpenFEC cursor value for the selected sort, or sort_null_only for a null sort value.");
  }
  return qp({ [sortKey]: sortValue, sort: sort ?? defaultSort, last_index, sort_null_only: inNulls });
}

async function getSchedule<T>(path: string, params: Params): Promise<FecSearchResult<T>> {
  const data = await api.get<FecSearchResult<T>>(path, params);
  if (!Array.isArray(data?.results) || !data.pagination ||
      !Number.isSafeInteger(data.pagination.count) || data.pagination.count < 0) {
    throw new Error("OpenFEC returned an invalid schedules response.");
  }
  return data;
}

/** Get itemized disbursements (Schedule B) for a committee — shows exactly who received money. */
export async function getCommitteeDisbursements(opts: {
  committee_id: string;
  cycle?: number;
  recipient_name?: string;
  per_page?: number;
} & z.infer<typeof disbursementCursor>): Promise<FecSearchResult<FecDisbursement>> {
  const params: Params = {
    committee_id: opts.committee_id,
    per_page: opts.per_page ?? 20,
    ...scheduleParams(disbursementCursor.parse(opts), "-disbursement_date"),
  };
  if (opts.cycle) params.two_year_transaction_period = opts.cycle;
  if (opts.recipient_name) params.recipient_name = opts.recipient_name;

  return getSchedule<FecDisbursement>("/schedules/schedule_b/", params);
}

/**
 * Get itemized individual contributions (Schedule A) — who donated, their
 * employer/occupation, amount, and date. Filter by recipient committee and/or
 * contributor attributes. The full dataset is ~123M records, so a filter
 * (committee_id or contributor_name) is strongly recommended.
 */
export async function getIndividualContributions(opts: {
  committee_id?: string;
  contributor_name?: string;
  contributor_employer?: string;
  contributor_occupation?: string;
  contributor_state?: string;
  cycle?: number;          // two_year_transaction_period, e.g. 2024
  min_amount?: number;
  max_amount?: number;
  per_page?: number;
} & z.infer<typeof contributionCursor>): Promise<FecSearchResult<FecContribution>> {
  const params: Params = {
    committee_id: opts.committee_id,
    contributor_name: opts.contributor_name,
    contributor_employer: opts.contributor_employer,
    contributor_occupation: opts.contributor_occupation,
    contributor_state: opts.contributor_state,
    min_amount: opts.min_amount,
    max_amount: opts.max_amount,
    is_individual: "true",
    per_page: opts.per_page ?? 20,
    ...scheduleParams(contributionCursor.parse(opts), "-contribution_receipt_date"),
  };
  if (opts.cycle) params.two_year_transaction_period = opts.cycle;
  return getSchedule<FecContribution>("/schedules/schedule_a/", params);
}

/**
 * Get itemized independent expenditures (Schedule E) — outside spending (Super
 * PACs, etc.) for or against a candidate. Filter by candidate, spending
 * committee, and/or support/oppose indicator.
 */
export async function getIndependentExpenditures(opts: {
  candidate_id?: string;
  committee_id?: string;
  support_oppose?: string; // "S" = support, "O" = oppose
  cycle?: number;
  per_page?: number;
} & z.infer<typeof expenditureCursor>): Promise<FecSearchResult<FecIndependentExpenditure>> {
  return getSchedule<FecIndependentExpenditure>("/schedules/schedule_e/", {
    candidate_id: opts.candidate_id,
    committee_id: opts.committee_id,
    support_oppose_indicator: opts.support_oppose,
    most_recent: "true",
    cycle: opts.cycle,
    per_page: opts.per_page ?? 20,
    ...scheduleParams(expenditureCursor.parse(opts), "-expenditure_date"),
  });
}

/**
 * Get total independent expenditures for a candidate, split into supporting vs.
 * opposing (Schedule E totals/by_candidate). Fetches every page before returning.
 */
export async function getOutsideSpendingTotals(opts: {
  candidate_id: string;
  cycle?: number;
  election_full?: boolean; // aggregate across the full election period (default true)
}): Promise<FecIETotalsByCandidate[]> {
  const rows: FecIETotalsByCandidate[] = [];
  let pages = 1;
  let count = 0;
  for (let page = 1; page <= pages; page++) {
    const { pagination, results } = await api.get<FecSearchResult<FecIETotalsByCandidate>>(
      "/schedules/schedule_e/totals/by_candidate/",
      {
        candidate_id: opts.candidate_id, cycle: opts.cycle, page,
        election_full: String(opts.election_full ?? true),
        sort: ["-cycle", "candidate_id", "support_oppose_indicator"],
      },
    );
    if (!Array.isArray(results) || !pagination || pagination.page !== page ||
        !Number.isSafeInteger(pagination.pages) || pagination.pages < 0 ||
        !Number.isSafeInteger(pagination.count) || pagination.count < 0 ||
        pagination.is_count_exact === false || (pagination.count > 0 && !results.length)) {
      throw new Error("OpenFEC returned incomplete outside-spending pagination.");
    }
    if (page === 1) {
      pages = pagination.pages;
      count = pagination.count;
    } else if (pages !== pagination.pages || count !== pagination.count) {
      throw new Error("OpenFEC outside-spending pagination changed between requests. Retry the query.");
    }
    if (results.some(row => !row || !Number.isFinite(row.total))) {
      throw new Error("OpenFEC returned an invalid outside-spending amount.");
    }
    rows.push(...results);
  }
  if (rows.length !== count) throw new Error("OpenFEC returned fewer or more outside-spending rows than advertised.");
  return rows;
}

/** Clear cached responses. */
export function clearCache(): void {
  api.clearCache();
}
