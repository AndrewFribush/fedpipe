/**
 * CMS SDK — typed API client for Centers for Medicare & Medicaid Services provider data.
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { searchDatasets, queryDataset } from "fedpipe/sdk/cms";
 *
 * No API key required.
 * Docs: https://data.cms.gov/provider-data/
 */

import { createClient } from "../../shared/client.js";

// ─── Client ──────────────────────────────────────────────────────────

const api = createClient({
  baseUrl: "https://data.cms.gov/provider-data/api/1",
  // CMS's edge returns 403 to Node's default User-Agent ("node") and to bare
  // browser strings (checked 2026-12-15); a descriptive product/URL agent is allowed.
  defaultHeaders: { "User-Agent": "fedpipe (https://github.com/AndrewFribush/fedpipe)" },
  name: "cms",
  rateLimit: { perSecond: 5, burst: 10 },
  cacheTtlMs: 24 * 60 * 60 * 1000, // 24 hours — provider data updates monthly/quarterly
});

// ─── Types ───────────────────────────────────────────────────────────

/** Cms Dataset Summary. */
export interface CmsDatasetSummary {
  identifier: string;
  title: string;
  description: string;
  modified?: string;
  theme?: string[];
  keyword?: string[];
}

/** Cms Distribution. */
export interface CmsDistribution {
  identifier: string;
  downloadURL?: string;
  mediaType?: string;
}

/** Cms Dataset Detail. */
export interface CmsDatasetDetail {
  identifier: string;
  title: string;
  description: string;
  modified?: string;
  distribution?: CmsDistribution[];
  keyword?: Array<{ data: string }>;
  theme?: Array<{ data: string }>;
}

/** Cms Query Result. */
export interface CmsQueryResult {
  results: Record<string, unknown>[];
  count?: number;
  limit?: number;
  offset?: number;
}

// ─── Dataset Catalog ─────────────────────────────────────────────────
// Key CMS Provider Data datasets with their identifiers (short IDs).
// Use searchDatasets to discover more.

/** Available datasets with Socrata endpoint IDs. */
export const DATASETS = {
  hospital_info: {
    id: "xubh-q36u",
    name: "Hospital General Information",
    description: "All Medicare-certified hospitals: name, address, phone, type, ownership, star ratings, emergency services",
    theme: "Hospitals",
  },
  nursing_home_info: {
    id: "4pq5-n9py",
    name: "Nursing Home Provider Information",
    description: "All nursing homes: beds, quality ratings, staffing, penalties, five-star ratings",
    theme: "Nursing homes",
  },
  home_health_info: {
    id: "6jpm-sxkc",
    name: "Home Health Agency Information",
    description: "Medicare-registered home health agencies: addresses, quality ratings",
    theme: "Home health services",
  },
  hospice_info: {
    id: "yc9t-dgbk",
    name: "Hospice General Information",
    description: "Medicare-certified hospice providers: addresses, phone numbers",
    theme: "Hospice care",
  },
  dialysis_info: {
    id: "23ew-n7w9",
    name: "Dialysis Facility Information",
    description: "Dialysis facilities: addresses, services, quality of care measures",
    theme: "Dialysis facilities",
  },
  hospital_mortality: {
    id: "ynj2-r877",
    name: "Complications and Deaths - Hospital",
    description: "Hospital-level mortality rates, hip/knee complications, patient safety indicators",
    theme: "Hospitals",
  },
  hospital_readmissions: {
    id: "9n3s-kdb3",
    name: "Hospital Readmissions Reduction Program",
    description: "Excess readmission ratios and payment reductions for hospitals",
    theme: "Hospitals",
  },
  hospital_infections: {
    id: "77hc-ibv8",
    name: "Healthcare Associated Infections - Hospital",
    description: "HAI measures: CLABSI, CAUTI, SSI, MRSA, C.difficile rates by hospital",
    theme: "Hospitals",
  },
  hospital_timely_care: {
    id: "yv7e-xc69",
    name: "Timely and Effective Care - Hospital",
    description: "ED wait times, heart attack/stroke care, preventive care, immunization measures",
    theme: "Hospitals",
  },
  hospital_spending: {
    id: "rrqw-56er",
    name: "Medicare Spending Per Beneficiary - Hospital",
    description: "Medicare spending per episode of care compared to national average",
    theme: "Hospitals",
  },
  hospital_patient_survey: {
    id: "dgck-syfz",
    name: "Patient Survey (HCAHPS) - Hospital",
    description: "HCAHPS patient experience scores: communication, responsiveness, cleanliness, recommendations",
    theme: "Hospitals",
  },
  nursing_home_health_citations: {
    id: "r5ix-sfxw",
    name: "Nursing Home Health Deficiencies",
    description: "Health inspection citations in the last 3 years: tag codes, scope/severity, correction dates",
    theme: "Nursing homes",
  },
  nursing_home_quality: {
    id: "djen-97ju",
    name: "Nursing Home Quality Measures (MDS)",
    description: "Quality measures from the Minimum Data Set: falls, pressure ulcers, pain, UTIs, restraints",
    theme: "Nursing homes",
  },
} as const;

// ─── Helpers ─────────────────────────────────────────────────────────

function simplifyDataset(raw: Record<string, unknown>): CmsDatasetSummary {
  const keywords = Array.isArray(raw.keyword)
    ? raw.keyword.map((k: any) => (typeof k === "string" ? k : k?.data ?? "")).filter(Boolean)
    : [];
  const themes = Array.isArray(raw.theme)
    ? raw.theme.map((t: any) => (typeof t === "string" ? t : t?.data ?? "")).filter(Boolean)
    : [];
  return {
    identifier: (raw.identifier as string) ?? "",
    title: (raw.title as string) ?? "",
    description: (raw.description as string) ?? "",
    modified: (raw.modified as string) ?? undefined,
    theme: themes.length ? themes : undefined,
    keyword: keywords.length ? keywords : undefined,
  };
}

// ─── Public API ──────────────────────────────────────────────────────

/** Search CMS Provider Data catalog. The legacy array returns the first 25 matches. */
export async function searchDatasets(keyword: string): Promise<CmsDatasetSummary[]> {
  return (await searchDatasetsPage(keyword)).items;
}

/** Search the catalog and return the total and position of the next page. */
export async function searchDatasetsPage(keyword: string, offset = 0, limit = 25): Promise<{
  items: CmsDatasetSummary[]; total: number; offset: number; limit: number; nextOffset?: number;
}> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("CMS catalog offset must be a nonnegative integer and limit must be a positive integer.");
  }
  const res = await api.get<Record<string, unknown>[]>("/metastore/schemas/dataset/items");

  if (!Array.isArray(res) || res.some(item => typeof item?.identifier !== "string" || typeof item?.title !== "string")) {
    throw new Error("CMS: unexpected dataset catalog response");
  }

  const kw = keyword.toLowerCase();
  const matches = res.map(simplifyDataset).filter(item =>
    item.title.toLowerCase().includes(kw) || item.description.toLowerCase().includes(kw) ||
    item.keyword?.some(value => value.toLowerCase().includes(kw)));
  const items = matches.slice(offset, offset + limit);
  return { items, total: matches.length, offset, limit,
    nextOffset: offset + limit < matches.length ? offset + limit : undefined };
}

/**
 * Get details for a specific CMS dataset by identifier.
 */
export async function getDatasetDetails(datasetId: string): Promise<CmsDatasetDetail | null> {
  try {
    const res = (await api.get(`/metastore/schemas/dataset/items/${datasetId}`, {
      "show-reference-ids": "",
    })) as Record<string, unknown>;
    if (typeof res?.identifier !== "string" || !res.identifier) {
      throw new Error("CMS: unexpected dataset detail response");
    }

    const distributions = Array.isArray(res.distribution)
      ? res.distribution.map((d: any) => ({
          identifier: d?.identifier ?? d?.data?.identifier ?? "",
          downloadURL: d?.data?.downloadURL ?? d?.downloadURL ?? "",
          mediaType: d?.data?.mediaType ?? d?.mediaType ?? "",
        }))
      : [];

    return {
      identifier: res.identifier as string,
      title: (res.title as string) ?? "",
      description: (res.description as string) ?? "",
      modified: (res.modified as string) ?? undefined,
      distribution: distributions,
    };
  } catch (error) {
    if (error instanceof Error && error.message === "cms: HTTP 404") return null;
    throw error;
  }
}

/**
 * Query the datastore directly using the CMS dataset identifier.
 */
export async function queryDataset(opts: {
  datasetId: string;
  conditions?: Array<{ property: string; value: string; operator?: string }>;
  limit?: number;
  offset?: number;
}): Promise<CmsQueryResult> {
  // The DKAN datastore accepts the dataset identifier directly as
  // /datastore/query/{datasetId}/0 — no distribution-UUID resolution needed
  // (the old metastore round-trip silently broke when DKAN stopped honoring
  // "show-reference-ids=" with an empty value, making every query return []).
  const distId = opts.datasetId;

  // Query the DKAN datastore
  const params: Record<string, string> = {
    limit: String(opts.limit ?? 50),
    offset: String(opts.offset ?? 0),
  };

  // Add conditions
  if (opts.conditions) {
    opts.conditions.forEach((cond, i) => {
      if (!cond.property.trim() || !cond.value.trim()) {
        throw new Error("CMS filter property and value must both be nonempty.");
      }
      params[`conditions[${i}][property]`] = cond.property;
      params[`conditions[${i}][value]`] = cond.value;
      if (cond.operator) params[`conditions[${i}][operator]`] = cond.operator;
    });
  }

  const res = (await api.get(`/datastore/query/${distId}/0`, params)) as Record<string, unknown>;
  if (!Array.isArray(res?.results)) throw new Error("CMS: unexpected datastore response without results");
  const results = res.results as Record<string, unknown>[];
  const count = res.count;
  if (count !== undefined && (typeof count !== "number" || !Number.isSafeInteger(count) || count < results.length)) {
    throw new Error("CMS: unexpected datastore record count");
  }

  return { results, count, limit: opts.limit ?? 50, offset: opts.offset ?? 0 };
}

/**
 * Query a dataset using its short key from the DATASETS catalog.
 */
export async function queryByKey(
  key: string,
  conditions?: Array<{ property: string; value: string; operator?: string }>,
  limit?: number,
  offset?: number
): Promise<CmsQueryResult> {
  const entry = (DATASETS as Record<string, (typeof DATASETS)[keyof typeof DATASETS]>)[key];
  if (!entry) {
    return { results: [], count: 0 };
  }
  return queryDataset({ datasetId: entry.id, conditions, limit, offset });
}

/** Clear the CMS SDK cache. */
export function clearCache(): void {
  api.clearCache();
}
