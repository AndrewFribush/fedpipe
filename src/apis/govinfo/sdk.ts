/**
 * GovInfo SDK — typed API client for GovInfo (Government Publishing Office).
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { searchPublications, getBillText } from "fedpipe/sdk/govinfo";
 *
 *   const results = await searchPublications({ query: "infrastructure" });
 *   const bill = await getBillText({ congress: 117, billType: "hr", billNumber: 5376 });
 *
 * Requires DATA_GOV_API_KEY env var. Get one at https://api.data.gov/signup/
 * (Same key used by FBI Crime Data.)
 */

import { createClient } from "../../shared/client.js";
import he from "he";

// ─── Client ──────────────────────────────────────────────────────────

const api = createClient({
  baseUrl: "https://api.govinfo.gov",
  name: "govinfo",
  auth: { type: "query", envParams: { api_key: "DATA_GOV_API_KEY" } },
  rateLimit: { perSecond: 3, burst: 8 },
  cacheTtlMs: 60 * 60 * 1000, // 1 hour — published docs don't change
});

const publicContent = createClient({
  baseUrl: "https://www.govinfo.gov",
  name: "govinfo-content",
  rateLimit: { perSecond: 3, burst: 8 },
  cacheTtlMs: 60 * 60 * 1000,
});

// ─── Types ───────────────────────────────────────────────────────────

/** Publication Result. */
export interface PublicationResult {
  title: string;
  packageId: string;
  dateIssued: string;
  collectionCode: string;
}

/** Search Result. */
export interface SearchResult {
  total: number | null;
  results: PublicationResult[];
  nextPage?: string;
}

/** Bill Text Result. */
export interface BillTextResult {
  packageId: string;
  title: string;
  dateIssued: string | null;
  pages: number | string | null;
  textSource: string | null;
  textLength: number;
  truncated: boolean;
  text: string;
  failedRoutes?: string[];
}

// ─── Reference Data ──────────────────────────────────────────────────

/** GovInfo collection codes. */
export const collections = {
  BILLS: "Congressional Bills",
  BILLSTATUS: "Congressional Bill Status",
  BILLSUM: "Congressional Bill Summaries",
  PLAW: "Public Laws",
  STATUTE: "Statutes at Large",
  CRPT: "Congressional Reports (committee reports)",
  CREC: "Congressional Record (daily edition)",
  CRECB: "Congressional Record (bound edition)",
  CDOC: "Congressional Documents",
  CHRG: "Congressional Hearings",
  FR: "Federal Register",
  CFR: "Code of Federal Regulations",
  CPD: "Compilation of Presidential Documents",
  BUDGET: "United States Budget",
  ECFR: "Electronic Code of Federal Regulations",
  GAOREPORTS: "GAO Reports and Comptroller General Decisions",
  GOVPUB: "Government Publications",
  HJOURNAL: "House Journal",
  SJOURNAL: "Senate Journal",
  USCODE: "United States Code",
  USCOURTS: "United States Courts Opinions",
} as const;

/** Package ID format for bills. */
export const billVersions = {
  enr: "Enrolled (signed by President)",
  eh: "Engrossed in House (passed House)",
  es: "Engrossed in Senate (passed Senate)",
  ih: "Introduced in House",
  is: "Introduced in Senate",
  rh: "Reported in House",
  rs: "Reported in Senate",
  pcs: "Placed on Calendar Senate",
  ats: "Agreed to Senate",
} as const;

// ─── Internal Helpers ────────────────────────────────────────────────

const API_ORIGIN = "https://api.govinfo.gov";
const PUBLIC_ORIGIN = "https://www.govinfo.gov";

function fetchRawText(link: string): Promise<string> {
  const url = new URL(link, API_ORIGIN);
  if (url.username || url.password || (url.origin !== API_ORIGIN && url.origin !== PUBLIC_ORIGIN)) {
    throw new Error("GovInfo returned a text download link outside its published hosts.");
  }
  // A link can include its own authentication query. Use the existing client
  // configuration for the API host and no credentials for the public host.
  for (const field of [...url.searchParams.keys()]) {
    if (field.toLowerCase() === "api_key") url.searchParams.delete(field);
  }
  return (url.origin === API_ORIGIN ? api : publicContent).getText(url.pathname + url.search);
}

function nextOffsetMark(value: unknown, current: string): string | undefined {
  if (value && typeof value === "object" && "offsetMark" in value) value = value.offsetMark;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const mark = /^https?:\/\//i.test(value) || /^(?:\/[^?]*)?\?.*\boffsetMark=/.test(value)
    ? new URL(value, API_ORIGIN).searchParams.get("offsetMark")
    : value;
  return mark && mark !== current ? mark : undefined;
}

function notFound(error: unknown): boolean {
  return error instanceof Error && /\bHTTP (404|410)\b/.test(error.message);
}

export class GovInfoBillFailure extends Error {
  constructor(readonly packageId: string, readonly failedRoutes: string[]) {
    super(`GovInfo failed to retrieve bill text for ${packageId}. ${failedRoutes.join(" ")}`);
  }
}

/** Strip HTML wrapper tags and decode entities. GovInfo bill text is pre-formatted
 *  inside `<html><body><pre>...</pre></body></html>`, so this just removes those tags. */
function stripHtml(html: string): string {
  return he.decode(html.replace(/<[^>]+>/g, "")).trim();
}

// ─── Public API ──────────────────────────────────────────────────────

/** Search across all government publications. */
export async function searchPublications(params: {
  query: string;
  collection?: string;
  congress?: number;
  pageSize?: number;
  offsetMark?: string;
  sortBy?: "relevance" | "date";
}): Promise<SearchResult> {
  // The search service takes filters as field operators inside the query
  // string — top-level body fields like "collection" are silently ignored.
  let query = params.query;
  if (params.collection) query += ` collection:(${params.collection})`;
  if (params.congress) query += ` congress:${params.congress}`;
  // The API's implicit default (no `sorts`) is relevance ranking — and it
  // rejects an explicit {field:"relevance"} with a 500, so only send `sorts`
  // for the date option (newest published first).
  const body: Record<string, unknown> = {
    query,
    pageSize: params.pageSize ?? 10,
    offsetMark: params.offsetMark ?? "*",
    ...(params.sortBy === "date" ? { sorts: [{ field: "publishdate", sortOrder: "DESC" }] } : {}),
  };

  const res = await api.post<{ count?: number; results?: Record<string, unknown>[]; nextPage?: unknown }>("/search", body);
  if (!Array.isArray(res?.results) || res.results.some(row => !row || typeof row !== "object" || Array.isArray(row)) ||
      (res.count !== undefined && (!Number.isSafeInteger(res.count) || res.count < res.results.length))) {
    throw new Error("GovInfo returned an invalid search response.");
  }

  return {
    total: res.count ?? null,
    nextPage: nextOffsetMark(res.nextPage, params.offsetMark ?? "*"),
    results: res.results.map(r => ({
      title: (r.title as string) || "",
      packageId: (r.packageId as string) || "",
      dateIssued: (r.dateIssued as string) || "",
      collectionCode: (r.collectionCode as string) || "",
    })),
  };
}

/** Search for CBO cost estimates and committee reports. */
export async function searchCboReports(query: string, pageSize?: number, offsetMark?: string): Promise<SearchResult> {
  return searchPublications({
    query: `${query} CBO`,
    collection: "CRPT",
    pageSize: pageSize ?? 10,
    offsetMark,
  });
}

/** Get a package summary (metadata). */
export async function getPackageSummary(packageId: string): Promise<Record<string, unknown>> {
  return api.get<Record<string, unknown>>(`/packages/${packageId}/summary`);
}

/** Get sub-documents (granules) within a package. */
export async function getPackageGranules(packageId: string, pageSize = 5): Promise<Record<string, unknown>[]> {
  return (await getGranulePage(packageId, pageSize, "*")).granules;
}

async function getGranulePage(packageId: string, pageSize: number, offsetMark: string) {
  const res = await api.get<{ granules?: Record<string, unknown>[]; nextPage?: unknown }>(
    `/packages/${packageId}/granules`, { pageSize, offsetMark },
  );
  if (!Array.isArray(res?.granules) || res.granules.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error("GovInfo returned an invalid granule list.");
  }
  return { granules: res.granules, nextPage: nextOffsetMark(res.nextPage, offsetMark) };
}

/**
 * Get the full text of a bill or enacted law.
 *
 * GovInfo serves bill text as pre-formatted plain text wrapped in minimal HTML
 * (`<html><body><pre>`). Download links live under `meta.download`, not at the
 * top-level metadata. We try the htm link first (pre-formatted text), then
 * fall back to granules for older/uncommon packages.
 */
/** Bill text versions, most final first: enrolled → engrossed → reported → introduced. */
const BILL_VERSION_FALLBACK = ["enr", "eas", "eah", "eh", "es", "rs", "rh", "is", "ih"];

export async function getBillText(opts: {
  congress: number;
  billType: string;
  billNumber: number;
  version?: string;
  maxLength?: number;
}): Promise<BillTextResult> {
  // Most bills are never enrolled, so a fixed default of "enr" 404s. If no version was
  // requested, walk from the most final version to the introduced version until one exists.
  const candidates = opts.version ? [opts.version] : BILL_VERSION_FALLBACK;
  let packageId = "";
  let meta: Record<string, unknown> | undefined;
  let lastErr: unknown;
  for (const ver of candidates) {
    packageId = `BILLS-${opts.congress}${opts.billType.toLowerCase()}${opts.billNumber}${ver}`;
    try {
      meta = await getPackageSummary(packageId);
      break;
    } catch (e) {
      lastErr = e;
      if (!notFound(e)) {
        throw new GovInfoBillFailure(packageId, [`Package metadata: ${e instanceof Error ? e.message : "request failed"}`]);
      }
    }
  }
  if (!meta) throw lastErr;

  let text = "";
  let textSource = "";
  const failedRoutes: string[] = [];
  const seenLinks = new Set<string>();
  async function tryTextLinks(links: unknown[], source: string) {
    for (const link of links) {
      if (typeof link !== "string" || !link || seenLinks.has(link)) continue;
      seenLinks.add(link);
      try {
        text = stripHtml(await fetchRawText(link));
        if (text) {
          textSource = source;
          return;
        }
      } catch (error) {
        if (!notFound(error)) {
          failedRoutes.push(`${source}: ${error instanceof Error ? error.message : "download failed"}`);
        }
      }
    }
  }

  const download = (meta.download ?? {}) as Record<string, unknown>;
  await tryTextLinks([download.txtLink, download.htmlLink, meta.htmlLink, meta.txtLink], "GovInfo text");

  const seenOffsets = new Set<string>();
  let offset: string | undefined = "*";
  while (!text && offset !== undefined) {
    if (seenOffsets.has(offset)) {
      failedRoutes.push("GovInfo granule pagination repeated a cursor.");
      break;
    }
    seenOffsets.add(offset);
    try {
      const page = await getGranulePage(packageId, 5, offset);
      for (const granule of page.granules) {
        const granuleDownload = (granule.download ?? {}) as Record<string, unknown>;
        await tryTextLinks([granule.txtLink, granule.htmlLink, granuleDownload.txtLink, granuleDownload.htmlLink], "GovInfo granule");
        if (text) break;
      }
      offset = page.nextPage;
    } catch (error) {
      if (!notFound(error)) {
        failedRoutes.push(`GovInfo granules: ${error instanceof Error ? error.message : "request failed"}`);
      }
      break;
    }
  }

  if (!text && failedRoutes.length) throw new GovInfoBillFailure(packageId, failedRoutes);

  const maxLen = opts.maxLength === 0 ? Infinity : (opts.maxLength || 100_000);
  const truncated = text.length > maxLen;

  return {
    packageId,
    title: (meta.title as string) || packageId,
    dateIssued: (meta.dateIssued as string) || null,
    pages: (meta.pages as number | string) || null,
    textSource: textSource || null,
    textLength: text.length,
    truncated,
    text: truncated ? text.substring(0, maxLen) : text,
    ...(failedRoutes.length ? { failedRoutes } : {}),
  };
}

/** Clear cached responses. */
export function clearCache(): void {
  api.clearCache();
  publicContent.clearCache();
}
