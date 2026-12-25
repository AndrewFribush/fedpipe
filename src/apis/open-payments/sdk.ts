/**
 * Open Payments SDK — typed API client for CMS Open Payments (Sunshine Act) data.
 *
 * Tracks payments from pharmaceutical and medical device companies to doctors and teaching hospitals.
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { searchPayments, getTopCompanies } from "fedpipe/sdk/open-payments";
 *
 *   const payments = await searchPayments({ company: "Pfizer", limit: 10 });
 *   const top = await getTopCompanies({ year: "2024" });
 *
 * No API key required.
 * Docs: https://openpaymentsdata.cms.gov/about/api
 */

import { createClient } from "../../shared/client.js";

// ─── Client ──────────────────────────────────────────────────────────

const api = createClient({
  baseUrl: "https://openpaymentsdata.cms.gov/api/1",
  // CMS's edge returns 403 to Node's default User-Agent ("node") and to bare
  // browser strings (checked 2026-12-15); a descriptive product/URL agent is allowed.
  defaultHeaders: { "User-Agent": "fedpipe (https://github.com/AndrewFribush/fedpipe)" },
  name: "open-payments",
  rateLimit: { perSecond: 5, burst: 10 },
  cacheTtlMs: 60 * 60 * 1000, // 1 hour -- data updates periodically
  timeoutMs: 60_000, // CMS dataset is large; default 30s times out on sort queries
});

// ─── Types ───────────────────────────────────────────────────────────

/** General Payment. */
export interface GeneralPayment {
  change_type?: string;
  covered_recipient_type?: string;
  covered_recipient_profile_id?: string;
  covered_recipient_npi?: string;
  covered_recipient_first_name?: string;
  covered_recipient_last_name?: string;
  covered_recipient_primary_type_1?: string;
  covered_recipient_specialty_1?: string;
  recipient_city?: string;
  recipient_state?: string;
  recipient_zip_code?: string;
  submitting_applicable_manufacturer_or_applicable_gpo_name?: string;
  applicable_manufacturer_or_applicable_gpo_making_payment_name?: string;
  total_amount_of_payment_usdollars?: string;
  date_of_payment?: string;
  nature_of_payment_or_transfer_of_value?: string;
  form_of_payment_or_transfer_of_value?: string;
  name_of_drug_or_biological_or_device_or_medical_supply_1?: string;
  indicate_drug_or_biological_or_device_or_medical_supply_1?: string;
  product_category_or_therapeutic_area_1?: string;
  teaching_hospital_name?: string;
  teaching_hospital_id?: string;
  program_year?: string;
  payment_publication_date?: string;
  [key: string]: unknown;
}

/** Payment Query Result. */
export interface PaymentQueryResult {
  results: GeneralPayment[];
  count: number;
  schema: Record<string, unknown>;
  query: Record<string, unknown>;
  dataset?: { programYear: string; paymentType: PaymentType };
  coveragePeriod?: string;
}

/** Grouped Payment. */
export interface GroupedPayment {
  reporting_entity_name?: string;
  total_payment_amount?: string;
  number_of_payments?: string;
  nature_of_payment?: string;
  covered_recipient_type?: string;
  [key: string]: unknown;
}

// ─── Dataset Discovery ───────────────────────────────────────────────
// Auto-discovers dataset IDs from the CMS metastore instead of hardcoding.
// The shared client caches catalog requests for the configured TTL.

interface DatasetEntry {
  identifier: string;
  title: string;
  temporal?: string;
  distribution?: Array<{ identifier: string }>;
}

export type PaymentType = "general" | "research" | "ownership";

async function getDatasets(): Promise<DatasetEntry[]> {
  const data = await api.get<DatasetEntry[]>("/metastore/schemas/dataset/items", {
    "show-reference-ids": "true",
  });
  if (!Array.isArray(data)) throw new Error("CMS returned an invalid Open Payments catalog.");
  return data;
}

function findDataset(datasets: DatasetEntry[], pattern: RegExp): string | null {
  const match = datasets.find(d => pattern.test(d.title));
  // The datastore/query endpoint needs the DISTRIBUTION ID, not the dataset ID
  return match?.distribution?.[0]?.identifier ?? match?.identifier ?? null;
}

async function selectPaymentDataset(paymentType: PaymentType, year?: string) {
  const datasets = await getDatasets();
  const titlePattern = /^(\d{4})\s+(general|research|ownership)\s+payment\s+data$/i;
  const matches = datasets.flatMap(entry => {
    const match = titlePattern.exec(entry?.title);
    if (!match || match[2].toLowerCase() !== paymentType || (year !== undefined && match[1] !== year)) return [];
    const id = entry.distribution?.[0]?.identifier ?? entry.identifier;
    return id ? [{ id, programYear: match[1], paymentType }] : [];
  });
  matches.sort((a, b) => b.programYear.localeCompare(a.programYear));
  if (!matches.length) {
    throw new Error(`CMS Open Payments catalog has no ${paymentType} payment dataset${year === undefined ? "" : ` for ${year}`}.`);
  }
  return matches[0];
}

/** Resolve the requested program year and payment type, or the latest year of that type. */
export async function resolveDatasetId(type: PaymentType, year?: string): Promise<string> {
  return (await selectPaymentDataset(type, year)).id;
}

function withDataset(response: PaymentQueryResult, dataset: { programYear: string; paymentType: PaymentType }): PaymentQueryResult {
  if (!Array.isArray(response?.results) || response.results.some(row => !row || typeof row !== "object" || Array.isArray(row)) ||
      (response.count !== undefined && (!Number.isSafeInteger(response.count) || response.count < response.results.length))) {
    throw new Error("CMS returned an invalid Open Payments query response.");
  }
  return { ...response, dataset: { programYear: dataset.programYear, paymentType: dataset.paymentType } };
}

async function resolveSummaryDatasetId(pattern: RegExp, fallback: string): Promise<string> {
  const datasets = await getDatasets();
  return findDataset(datasets, pattern) ?? fallback;
}

/** Get list of all available dataset years and types. */
export async function listAvailableDatasets(): Promise<Array<{ id: string; title: string }>> {
  const datasets = await getDatasets();
  return datasets
    .filter(d => /payment|profile|summary|dashboard/i.test(d.title))
    .map(d => ({ id: d.identifier, title: d.title }))
    .sort((a, b) => b.title.localeCompare(a.title));
}

/** Nature of payment categories. */
export const PAYMENT_TYPES = {
  "Food and Beverage": "Meals provided at meetings, conferences, etc.",
  "Travel and Lodging": "Travel, hotels, transportation",
  "Consulting Fee": "Paid to consult/advise the company",
  "Compensation for services other than consulting": "Speaking fees, advisory boards",
  "Honoraria": "Payments for speaking or presentations",
  "Gift": "Gifts to physicians",
  "Education": "Educational materials, textbooks",
  "Research": "Research funding (separate dataset)",
  "Royalty or License": "Royalties from patents or licenses",
  "Current or prospective ownership or investment interest": "Ownership stake (separate dataset)",
  "Charitable Contribution": "Charitable donations",
  "Grant": "Grants for education or research",
} as const;

// ─── Condition Builders ──────────────────────────────────────────────

interface FilterOpts {
  company?: string;
  doctor?: string;
  state?: string;
  specialty?: string;
  product?: string;
}

/**
 * A payment records its associated drug/device across two parallel columns, so a
 * product filter must match EITHER one. These are the two columns; the filter is
 * an OR group over both.
 */
const DRUG_COLS = [
  "name_of_drug_or_biological_or_device_or_medical_supply_1",
  "name_of_drug_or_biological_or_device_or_medical_supply_2",
] as const;

type Condition = { property: string; value: string; operator: string };
type ConditionGroup = { groupOperator: "or"; conditions: Condition[] };

function substringCondition(property: string, value: string): Condition {
  // CMS supports a literal contains operator. Preserve the equivalent LIKE
  // query for ordinary text, where there are no pattern characters to escape.
  return /[%_\\]/.test(value)
    ? { property, value, operator: "contains" }
    : { property, value: `%${value}%`, operator: "LIKE" };
}

/** Encode the same conditions for the GET and POST datastore endpoints. */
function buildGetConditions(opts: FilterOpts, params: Record<string, string | number | undefined>): void {
  const add = (prefix: string, condition: Condition) => {
    params[`${prefix}[property]`] = condition.property;
    params[`${prefix}[value]`] = condition.value;
    params[`${prefix}[operator]`] = condition.operator;
  };
  buildPostConditions(opts).forEach((condition, i) => {
    const prefix = `conditions[${i}]`;
    if ("groupOperator" in condition) {
      params[`${prefix}[groupOperator]`] = condition.groupOperator;
      condition.conditions.forEach((item, j) => add(`${prefix}[conditions][${j}]`, item));
    } else {
      add(prefix, condition);
    }
  });
}

function buildPostConditions(opts: FilterOpts): Array<Condition | ConditionGroup> {
  const conditions: Array<Condition | ConditionGroup> = [];
  if (opts.company) conditions.push(substringCondition("submitting_applicable_manufacturer_or_applicable_gpo_name", opts.company));
  if (opts.doctor) conditions.push({ property: "covered_recipient_last_name", value: opts.doctor.toUpperCase(), operator: "=" });
  if (opts.state) conditions.push({ property: "recipient_state", value: opts.state.toUpperCase(), operator: "=" });
  if (opts.specialty) conditions.push(substringCondition("covered_recipient_specialty_1", opts.specialty));
  if (opts.product) {
    const product = opts.product;
    conditions.push({ groupOperator: "or", conditions: DRUG_COLS.map(property => substringCondition(property, product)) });
  }
  return conditions;
}

// ─── Public API ──────────────────────────────────────────────────────

/**
 * Search general payment data — pharma/device company payments to doctors.
 *
 * Example:
 *   const data = await searchPayments({ company: "Pfizer", year: "2024", limit: 10 });
 *   const data = await searchPayments({ doctor: "Smith", state: "CA" });
 */
export async function searchPayments(opts?: {
  company?: string;
  doctor?: string;
  state?: string;
  specialty?: string;
  product?: string;
  year?: string;
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const dataset = await selectPaymentDataset("general", opts?.year);

  const params: Record<string, string | number | undefined> = {
    limit: opts?.limit ?? 20,
    offset: opts?.offset,
  };
  buildGetConditions(opts ?? {}, params);

  return withDataset(await api.get<PaymentQueryResult>(`/datastore/query/${dataset.id}`, params), dataset);
}

/**
 * Get summary data grouped by reporting entity (company) for all years.
 *
 * Example:
 *   const data = await getPaymentsByCompany({ limit: 10 });
 */
export async function getPaymentsByCompany(opts?: {
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const datasetId = await resolveSummaryDatasetId(
    /payments grouped by reporting entities$/i,
    "6a1444f2-7475-5560-9688-d397221c57e6",
  );
  return api.get<PaymentQueryResult>(`/datastore/query/${datasetId}`, {
    limit: opts?.limit ?? 20,
    offset: opts?.offset,
  });
}

/**
 * Get national-level payment totals and averages for all years.
 */
export async function getNationalTotals(opts?: {
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const catalog = await getDatasets();
  const dataset = catalog.find(entry => /^national level payment totals?(?: and averages for all years)?$/i.test(entry?.title));
  const datasetId = dataset?.distribution?.[0]?.identifier ?? dataset?.identifier;
  if (!datasetId) throw new Error("CMS Open Payments catalog has no national summary dataset.");
  const data = await api.get<PaymentQueryResult>(`/datastore/query/${datasetId}`, {
    limit: opts?.limit ?? 20,
    offset: opts?.offset,
  });
  return { ...data, coveragePeriod: dataset?.temporal };
}

/**
 * Get state-level payment totals and averages for all years.
 */
export async function getStateTotals(opts?: {
  limit?: number;
}): Promise<PaymentQueryResult> {
  const datasetId = await resolveSummaryDatasetId(
    /state level payment total/i,
    "6edba161-b520-5b8c-80bc-f6acef1aab23",
  );
  return api.get<PaymentQueryResult>(`/datastore/query/${datasetId}`, {
    limit: opts?.limit ?? 60,
  });
}

/**
 * Search research payment data — grants and research funding to doctors.
 * Separate from general payments — these are for clinical research.
 *
 * Example:
 *   const data = await searchResearchPayments({ company: "Pfizer", year: "2024", limit: 10 });
 */
export async function searchResearchPayments(opts?: {
  company?: string;
  doctor?: string;
  state?: string;
  year?: string;
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const dataset = await selectPaymentDataset("research", opts?.year);
  const params: Record<string, string | number | undefined> = {
    limit: opts?.limit ?? 20,
    offset: opts?.offset,
  };
  buildGetConditions(opts ?? {}, params);
  return withDataset(await api.get<PaymentQueryResult>(`/datastore/query/${dataset.id}`, params), dataset);
}

/**
 * Search ownership payment data — doctors with ownership/investment stakes in pharma companies.
 * The deepest form of conflict of interest.
 *
 * Example:
 *   const data = await searchOwnershipPayments({ company: "Pfizer", year: "2024", limit: 10 });
 */
export async function searchOwnershipPayments(opts?: {
  company?: string;
  doctor?: string;
  state?: string;
  year?: string;
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const dataset = await selectPaymentDataset("ownership", opts?.year);
  const params: Record<string, string | number | undefined> = {
    limit: opts?.limit ?? 20,
    offset: opts?.offset,
  };
  buildGetConditions(opts ?? {}, params);
  return withDataset(await api.get<PaymentQueryResult>(`/datastore/query/${dataset.id}`, params), dataset);
}

/**
 * Get payments grouped by individual physician across all years.
 * Pre-aggregated — shows total payments per doctor without needing client-side grouping.
 *
 * Example:
 *   const data = await getPaymentsByPhysician({ limit: 20 });
 */
export async function getPaymentsByPhysician(opts?: {
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const datasetId = await resolveSummaryDatasetId(
    /payments grouped by physician.*all years/i,
    "37e410c6-8a6d-5080-b4d0-273b9fa4281c",
  );
  return api.get<PaymentQueryResult>(`/datastore/query/${datasetId}`, {
    limit: opts?.limit ?? 20,
    offset: opts?.offset,
  });
}

/**
 * Get payments grouped by teaching hospital.
 * Shows total payments to teaching hospitals from pharma companies.
 *
 * Example:
 *   const data = await getPaymentsByTeachingHospital({ limit: 20 });
 */
export async function getPaymentsByTeachingHospital(opts?: {
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const datasetId = await resolveSummaryDatasetId(
    /payments grouped by teaching hospital/i,
    "31c2e685-0f15-5a46-b035-35ef39c3295a",
  );
  return api.get<PaymentQueryResult>(`/datastore/query/${datasetId}`, {
    limit: opts?.limit ?? 20,
    offset: opts?.offset,
  });
}

/**
 * Get national averages by provider specialty for all years.
 * Shows which medical specialties receive the most pharma money.
 *
 * Example:
 *   const data = await getPaymentsBySpecialty({ limit: 30 });
 */
export async function getPaymentsBySpecialty(opts?: {
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const datasetId = await resolveSummaryDatasetId(
    /national level payment total.*by provider specialty/i,
    "306e29af-4ffd-59ee-9aaa-95a0961de6dc",
  );
  return api.get<PaymentQueryResult>(`/datastore/query/${datasetId}`, {
    limit: opts?.limit ?? 30,
    offset: opts?.offset,
  });
}

/**
 * Get physician/provider profile information.
 * Supplements payment data with doctor profile details.
 *
 * Example:
 *   const data = await getProviderProfiles({ limit: 10 });
 */
export async function getProviderProfiles(opts?: {
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const datasetId = await resolveSummaryDatasetId(
    /profile information$/i,
    "6bb57518-b78e-5e8c-9f23-1f3a651e95fa",
  );
  return api.get<PaymentQueryResult>(`/datastore/query/${datasetId}`, {
    limit: opts?.limit ?? 20,
    offset: opts?.offset,
  });
}

/** Clear cached responses. */
export function clearCache(): void {
  api.clearCache();
}

// ─── SQL Query (fast sorted/filtered queries) ───────────────────

/**
 * Run a SQL-like query against a datastore resource.
 * Faster than POST for simple sorted/filtered queries.
 * Note: amounts are stored as strings, so ORDER BY sorts lexicographically.
 * For proper numeric sorting, use searchPaymentsAdvanced (POST with sorts).
 *
 * Example:
 *   await sqlQuery(distId, {
 *     select: "covered_recipient_last_name,total_amount_of_payment_usdollars",
 *     where: 'recipient_state = "CA"',
 *     orderBy: "total_amount_of_payment_usdollars DESC",
 *     limit: 10,
 *   });
 */
export async function sqlQuery(
  distributionId: string,
  opts: { select?: string; where?: string; orderBy?: string; limit?: number; offset?: number },
): Promise<Record<string, unknown>[]> {
  const clauses: string[] = [];
  clauses.push(`[SELECT ${opts.select || "*"} FROM ${distributionId}]`);
  if (opts.where) clauses.push(`[WHERE ${opts.where}]`);
  if (opts.orderBy) clauses.push(`[ORDER BY ${opts.orderBy}]`);
  const limit = opts.limit ?? 20;
  const offset = opts.offset ?? 0;
  clauses.push(`[LIMIT ${limit} OFFSET ${offset}]`);

  return api.get<Record<string, unknown>[]>("/datastore/sql", {
    query: clauses.join(""),
  });
}

/**
 * Search the Open Payments catalog using fulltext search with facets.
 * Searches across all dataset metadata (titles, descriptions, keywords).
 */
export async function searchCatalog(opts: {
  query?: string;
  keyword?: string;
  theme?: string;
  pageSize?: number;
  page?: number;
} = {}): Promise<{ total: number; results: Record<string, unknown> }> {
  return api.get<{ total: number; results: Record<string, unknown> }>("/search", {
    fulltext: opts.query || "",
    keyword: opts.keyword,
    theme: opts.theme,
    "page-size": opts.pageSize ?? 20,
    page: opts.page ?? 1,
  });
}

// ─── Advanced Query (POST with sorting/grouping) ─────────────────────

/**
 * Advanced search with sorting — find the highest-paid doctors, biggest company payments, etc.
 * Uses POST to support sorting by amount (GET doesn't support sorts).
 */
export async function searchPaymentsAdvanced(opts: {
  company?: string;
  doctor?: string;
  state?: string;
  specialty?: string;
  product?: string;
  year?: string;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  limit?: number;
  offset?: number;
}): Promise<PaymentQueryResult> {
  const dataset = await selectPaymentDataset("general", opts.year);
  const body: Record<string, unknown> = {
    limit: opts.limit ?? 20,
    offset: opts.offset ?? 0,
    conditions: buildPostConditions(opts),
    sorts: opts.sortBy ? [{ property: opts.sortBy, order: opts.sortOrder ?? "desc" }] : [],
  };
  return withDataset(await api.post<PaymentQueryResult>(`/datastore/query/${dataset.id}`, body), dataset);
}

/**
 * Rank CMS covered-recipient profiles by total matching general payments.
 * Recipients without a profile ID are excluded. Each descriptive field is a
 * representative value across the group's matching rows.
 */
export async function getTopDoctorTotals(opts: {
  state?: string;
  specialty?: string;
  company?: string;
  product?: string;
  year?: string;
  limit?: number;
}): Promise<PaymentQueryResult> {
  const dataset = await selectPaymentDataset("general", opts?.year);
  const profileId = "covered_recipient_profile_id";
  const labels = [
    "covered_recipient_first_name",
    "covered_recipient_last_name",
    "covered_recipient_specialty_1",
    "recipient_city",
    "recipient_state",
  ];

  const body: Record<string, unknown> = {
    conditions: [...buildPostConditions(opts ?? {}), { property: profileId, operator: "<>", value: "" }],
    properties: [
      profileId,
      ...labels.map(label => ({ expression: { operator: "min", operands: [label] }, alias: label })),
      {
        expression: { operator: "sum", operands: ["total_amount_of_payment_usdollars"] },
        alias: "total_payments",
      },
      {
        expression: { operator: "count", operands: ["total_amount_of_payment_usdollars"] },
        alias: "payment_count",
      },
    ],
    groupings: [profileId],
    sorts: [{ property: "total_payments", order: "desc" }, { property: profileId, order: "asc" }],
    limit: opts?.limit ?? 20,
    offset: 0,
  };

  const data = withDataset(await api.post<PaymentQueryResult>(`/datastore/query/${dataset.id}`, body), dataset);
  const ids = data.results.map(row => row.covered_recipient_profile_id);
  if (ids.some(id => id == null || !String(id).trim()) || new Set(ids.map(String)).size !== ids.length) {
    throw new Error("CMS returned missing or duplicate profile IDs in a grouped payment response.");
  }
  return data;
}
