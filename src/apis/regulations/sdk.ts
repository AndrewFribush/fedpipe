/**
 * Regulations.gov SDK — typed API client for the Regulations.gov API (v4).
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { searchDocuments, searchComments, searchDockets } from "fedpipe/sdk/regulations";
 *
 *   const docs = await searchDocuments({ searchTerm: "water", agencyId: "EPA", pageSize: 10 });
 *   console.log(docs.data);
 *
 *   const comments = await searchComments({ searchTerm: "climate", pageSize: 5 });
 *   console.log(comments.data);
 *
 * Requires DATA_GOV_API_KEY env var. Get one at https://api.data.gov/signup/
 * Docs: https://open.gsa.gov/api/regulationsgov/
 */

import { createClient } from "../../shared/client.js";

// ─── Client ──────────────────────────────────────────────────────────

const api = createClient({
  baseUrl: "https://api.regulations.gov/v4",
  name: "regulations",
  auth: { type: "query", envParams: { api_key: "DATA_GOV_API_KEY" } },
  rateLimit: { perSecond: 3, burst: 10 },
  cacheTtlMs: 30 * 60 * 1000, // 30 min
});

// ─── Types ───────────────────────────────────────────────────────────

/** Regulations Document. */
export interface RegulationsDocument {
  id: string;
  type: string;
  attributes: {
    agencyId: string;
    commentEndDate?: string;
    commentStartDate?: string;
    docketId: string;
    documentType: string;
    frDocNum?: string;
    lastModifiedDate: string;
    objectId: string;
    postedDate: string;
    subtype?: string;
    title: string;
    withdrawn: boolean;
    [key: string]: unknown;
  };
  links?: { self: string };
}

/** Regulations Comment. */
export interface RegulationsComment {
  id: string;
  type: string;
  attributes: {
    agencyId: string;
    comment?: string;
    docketId: string;
    documentType: string;
    lastModifiedDate: string;
    objectId: string;
    postedDate: string;
    title: string;
    withdrawn: boolean;
    [key: string]: unknown;
  };
  links?: { self: string };
}

/** Regulations Docket. */
export interface RegulationsDocket {
  id: string;
  type: string;
  attributes: {
    agencyId: string;
    docketType: string;
    lastModifiedDate: string;
    objectId: string;
    title: string;
    [key: string]: unknown;
  };
  links?: { self: string };
}

/** Regulations List Response. */
export interface RegulationsListResponse<T> {
  data: T[];
  meta?: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    numberOfElements: number;
    pageNumber: number;
    pageSize: number;
    totalElements: number;
    totalPages: number;
    firstPage: boolean;
    lastPage: boolean;
  };
}

/** Regulations Detail Response. */
export interface RegulationsDetailResponse<T> {
  data: T;
}

// ─── Reference Data ──────────────────────────────────────────────────

/** Regulations.gov document type filters. */
export const DOCUMENT_TYPES = {
  "Proposed Rule": "Proposed Rule",
  "Rule": "Final Rule",
  "Supporting & Related Material": "Supporting & Related Material",
  "Other": "Other",
} as const;

// ─── Public API ──────────────────────────────────────────────────────

/**
 * Search for regulatory documents (proposed rules, final rules, supporting materials).
 */
export async function searchDocuments(opts: {
  searchTerm?: string;
  agencyId?: string;
  docketId?: string;
  documentType?: string;
  postedDate?: string;
  postedDateGe?: string;
  postedDateLe?: string;
  sort?: string;
  pageSize?: number;
  pageNumber?: number;
} = {}): Promise<RegulationsListResponse<RegulationsDocument>> {
  return api.get<RegulationsListResponse<RegulationsDocument>>("/documents", {
    "filter[searchTerm]": opts.searchTerm,
    "filter[agencyId]": opts.agencyId,
    "filter[docketId]": opts.docketId,
    "filter[documentType]": opts.documentType,
    "filter[postedDate]": opts.postedDate,
    "filter[postedDate][ge]": opts.postedDateGe,
    "filter[postedDate][le]": opts.postedDateLe,
    sort: opts.sort,
    "page[size]": opts.pageSize ? Math.max(5, opts.pageSize) : undefined, // API minimum is 5
    "page[number]": opts.pageNumber,
  });
}

/**
 * Get detailed information for a single document by its document ID.
 */
export async function getDocument(documentId: string): Promise<RegulationsDetailResponse<RegulationsDocument>> {
  return api.get<RegulationsDetailResponse<RegulationsDocument>>(`/documents/${encodeURIComponent(documentId)}`);
}

/**
 * Search for public comments on regulatory documents.
 * Continue past the 5,000-record window using sort "lastModifiedDate,documentId".
 * Use the last record's modification timestamp as an inclusive lower bound in
 * Eastern time (YYYY-MM-DD HH:mm:ss), restart at page 1, and deduplicate by ID.
 */
export async function searchComments(opts: {
  searchTerm?: string;
  agencyId?: string;
  docketId?: string;
  commentOnId?: string;
  postedDate?: string;
  postedDateGe?: string;
  postedDateLe?: string;
  lastModifiedDateGe?: string;
  lastModifiedDateLe?: string;
  sort?: string;
  pageSize?: number;
  pageNumber?: number;
} = {}): Promise<RegulationsListResponse<RegulationsComment>> {
  if (opts.pageNumber !== undefined && (!Number.isSafeInteger(opts.pageNumber) || opts.pageNumber < 1 || opts.pageNumber > 20)) {
    throw new Error("Regulations.gov comments accept pages 1 through 20. Continue with sort lastModifiedDate,documentId and an inclusive lastModifiedDateGe filter.");
  }
  const result = await api.get<RegulationsListResponse<RegulationsComment>>("/comments", {
    "filter[searchTerm]": opts.searchTerm,
    "filter[agencyId]": opts.agencyId,
    "filter[docketId]": opts.docketId,
    "filter[commentOnId]": opts.commentOnId,
    "filter[postedDate]": opts.postedDate,
    "filter[postedDate][ge]": opts.postedDateGe,
    "filter[postedDate][le]": opts.postedDateLe,
    "filter[lastModifiedDate][ge]": opts.lastModifiedDateGe,
    "filter[lastModifiedDate][le]": opts.lastModifiedDateLe,
    sort: opts.sort,
    "page[size]": opts.pageSize ? Math.max(5, opts.pageSize) : undefined, // API minimum is 5
    "page[number]": opts.pageNumber,
  });
  if (!Array.isArray(result?.data) || result.data.some(comment => typeof comment?.id !== "string" || !comment.attributes)) {
    throw new Error("Regulations.gov: unexpected comments response shape");
  }
  return result;
}

/**
 * Get detailed information for a single comment.
 */
export async function getComment(commentId: string): Promise<RegulationsDetailResponse<RegulationsComment>> {
  return api.get<RegulationsDetailResponse<RegulationsComment>>(`/comments/${encodeURIComponent(commentId)}`);
}

/**
 * Search for regulatory dockets.
 */
export async function searchDockets(opts: {
  searchTerm?: string;
  agencyId?: string;
  docketType?: string;
  sort?: string;
  pageSize?: number;
  pageNumber?: number;
} = {}): Promise<RegulationsListResponse<RegulationsDocket>> {
  return api.get<RegulationsListResponse<RegulationsDocket>>("/dockets", {
    "filter[searchTerm]": opts.searchTerm,
    "filter[agencyId]": opts.agencyId,
    "filter[docketType]": opts.docketType,
    sort: opts.sort,
    "page[size]": opts.pageSize ? Math.max(5, opts.pageSize) : undefined, // API minimum is 5
    "page[number]": opts.pageNumber,
  });
}

/**
 * Get detailed information for a single docket.
 */
export async function getDocket(docketId: string): Promise<RegulationsDetailResponse<RegulationsDocket>> {
  return api.get<RegulationsDetailResponse<RegulationsDocket>>(`/dockets/${encodeURIComponent(docketId)}`);
}

/** Clear cached responses. */
export function clearCache(): void {
  api.clearCache();
}
