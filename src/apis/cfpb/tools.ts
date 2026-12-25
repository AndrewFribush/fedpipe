/**
 * cfpb MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchComplaints,
  complaintTotal,
  getComplaintAggregations,
  getComplaintTrends,
  getComplaintById,
  getStateComplaints,
  suggestCompany,
  suggestSearch,
  PRODUCTS,
  AGG_FIELDS,
} from "./sdk.js";
import { tableResponse, listResponse, recordResponse, emptyResponse } from "../../shared/response.js";

/**
 * The CFPB `_meta` carries a ~100-entry `break_points` array (internal
 * pagination cursors). Search exposes only the relevant next cursor.
 */
function cleanMeta(meta: unknown): Record<string, unknown> | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const { break_points: _drop, ...rest } = meta as Record<string, unknown>;
  return rest;
}


/**
 * Flatten Elasticsearch-style buckets into compact
 * {key, count, [nested series]} rows.
 */
function digestEsAggs(aggs: Record<string, any> | undefined): Record<string, unknown> {
  const digestBucket = (b: any): Record<string, unknown> => {
    const row: Record<string, unknown> = { key: b.key_as_string ?? b.key, count: b.doc_count };
    for (const [name, node] of Object.entries(b)) {
      const nested = (node as any)?.buckets;
      if (Array.isArray(nested)) row[name] = nested.slice(0, 60).map(digestBucket);
    }
    return row;
  };
  const out: Record<string, unknown> = {};
  for (const [name, node] of Object.entries(aggs ?? {})) {
    const inner = (node as any)?.[name] ?? node;
    const buckets = inner?.buckets ?? (node as any)?.buckets;
    if (!Array.isArray(buckets)) continue;
    out[name] = buckets.slice(0, 60).map(digestBucket);
  }
  return out;
}

function complaintPeriod(args: { date_received_min?: string; date_received_max?: string }) {
  return {
    field: "date received",
    start: args.date_received_min,
    end: args.date_received_max,
    scope: args.date_received_min || args.date_received_max ? "requested date bounds" : "all available complaint dates",
  };
}

export const tools: Tool<any, any>[] = [
  {
    name: "cfpb_search_complaints",
    description:
      "Search the CFPB consumer complaint database (13M+ records).\n" +
      "Find complaints by company, product, state, issue, date, or keyword.\n" +
      "Returns individual complaints with company responses.\n" +
      "The company filter uses the official company name. For other spellings, try the company suggestions tool.\n" +
      "Products: 'Mortgage', 'Debt collection', 'Credit card or prepaid card', 'Checking or savings account', " +
      "'Student loan', 'Vehicle loan or lease', 'Credit reporting, credit repair services, or other personal consumer reports'.",
    annotations: { title: "CFPB: Search Complaints", readOnlyHint: true },
    parameters: z.object({
      search_term: z.string().optional().describe("Free-text search across complaint narratives"),
      product: z.string().optional().describe("Financial product: 'Mortgage', 'Debt collection', 'Credit card or prepaid card', etc."),
      company: z.string().optional().describe("Company name: 'Wells Fargo', 'Bank of America', 'Equifax', etc."),
      state: z.string().optional().describe("Two-letter state code: 'CA', 'TX', 'NY'"),
      issue: z.string().optional().describe("Issue type: 'Incorrect information on your report', 'Loan modification', etc."),
      date_received_min: z.string().optional().describe("Start date (YYYY-MM-DD): '2020-01-01'"),
      date_received_max: z.string().optional().describe("End date (YYYY-MM-DD): '2024-12-31'"),
      has_narrative: z.boolean().optional().describe("Only complaints with consumer narrative text (true/false)"),
      submitted_via: z.enum(["Web", "Referral", "Phone", "Postal mail", "Fax", "Email"]).optional().describe("Submission channel"),
      timely: z.enum(["Yes", "No"]).optional().describe("Whether company responded timely"),
      zip_code: z.string().optional().describe("Filter by ZIP code"),
      tags: z.enum(["Older American", "Servicemember"]).optional().describe("Tag filter"),
      size: z.number().int().min(0).max(100).optional().describe("Results per page (max 100)"),
      frm: z.number().int().min(0).max(100_000).optional().describe("Result offset. Use meta.nextPage.frm with the original filters, sort, and size."),
      page: z.number().int().min(1).optional().describe("Provider page number. Use meta.nextPage.page."),
      search_after: z.string().optional().describe("Provider cursor. Pass meta.nextPage.search_after when supplied."),
      sort: z.enum(["created_date_desc", "created_date_asc", "relevance_desc", "relevance_asc"]).optional().describe("Sort order"),
    }),
    execute: async (args) => {
      const data = await searchComplaints({ ...args, no_aggs: true });
      const { value: total, exact } = complaintTotal(data);
      const complaints = data.hits.hits.map(hit => hit._source);
      const offset = args.frm ?? 0;
      const page = args.page ?? 1;
      const nextOffset = offset + complaints.length;
      const nextPageNumber = page + 1;
      const point = data._meta?.break_points?.[String(nextPageNumber)];
      const cursor = Array.isArray(point) && point.length === 2 && point.every(
        part => (typeof part === "string" && part.length > 0) || (typeof part === "number" && Number.isFinite(part)))
        ? point.join("_") : undefined;
      const moreIndicated = total > nextOffset || Boolean(cursor);
      const hasMore = moreIndicated || (exact ? false : undefined);
      if (args.size === 0) return recordResponse(
        `CFPB complaint count: ${exact ? "" : "at least "}${total.toLocaleString()} matches`,
        { total }, { unit: "complaints", period: complaintPeriod(args), totalRelation: exact ? "exact" : "lower bound", sourceStatus: "ok" },
      );
      if (!complaints.length && hasMore) throw new Error("CFPB: search advertised results beyond an empty page");
      const nextPage = hasMore && nextOffset <= 100_000
        ? { frm: nextOffset, page: nextPageNumber, search_after: cursor } : undefined;
      const meta = {
        ...cleanMeta(data._meta), unit: "complaints", sourceStatus: "ok", period: complaintPeriod(args), returned: complaints.length,
        totalRelation: exact ? "exact" : "lower bound", hasMore, nextPage,
        continuationUnavailable: hasMore && !nextPage ? "Provider offset limit reached. Narrow the search with date filters." : undefined,
      };
      if (!complaints.length) return emptyResponse("No complaints on this page matching the search criteria.", meta);
      return listResponse(
        `CFPB complaints: ${exact ? "" : "at least "}${total.toLocaleString()} total matches, showing ${complaints.length}`,
        { items: complaints, total, meta },
      );
    },
  },

  {
    name: "cfpb_complaint_aggregations",
    description:
      "Get complaint counts grouped by a field (product, company, state, issue, etc.).\n" +
      "Useful for ranking companies by complaint volume, identifying top issues, or comparing states.\n" +
      "Aggregation fields: 'product', 'company', 'state', 'issue', 'company_response', 'timely', 'submitted_via', 'tags'.",
    annotations: { title: "CFPB: Complaint Aggregations", readOnlyHint: true },
    parameters: z.object({
      field: z.enum(["product", "company", "state", "issue", "company_response", "timely", "submitted_via", "tags"]).describe("Field to group by"),
      product: z.string().optional().describe("Filter by product: 'Mortgage', 'Debt collection', etc."),
      company: z.string().optional().describe("Filter by company: 'Wells Fargo', 'Bank of America', etc."),
      state: z.string().optional().describe("Filter by state: 'CA', 'TX', 'NY'"),
      issue: z.string().optional().describe("Filter by issue type"),
      date_received_min: z.string().optional().describe("Start date (YYYY-MM-DD)"),
      date_received_max: z.string().optional().describe("End date (YYYY-MM-DD)"),
    }),
    execute: async (args) => {
      const data = await getComplaintAggregations(args);
      const { value: total, exact } = complaintTotal(data);
      const aggs = (data as any).aggregations ?? (data as any).aggs;
      const outer = aggs?.[args.field];
      const facet = Array.isArray(outer?.[args.field]?.buckets) ? outer[args.field] : outer;
      const buckets: Record<string, unknown>[] | undefined = Array.isArray(facet?.buckets) ? facet.buckets : undefined;
      if (!buckets && total > 0) throw new Error(`CFPB: missing '${args.field}' aggregation buckets`);
      const omitted = facet?.sum_other_doc_count ?? outer?.sum_other_doc_count;
      const errorBound = facet?.doc_count_error_upper_bound ?? outer?.doc_count_error_upper_bound;
      const bucketError = buckets?.some(bucket => typeof bucket.doc_count_error_upper_bound === "number" && bucket.doc_count_error_upper_bound !== 0);
      const incomplete = (Number.isSafeInteger(omitted) && omitted > 0) ||
        (Number.isSafeInteger(errorBound) && errorBound !== 0) || bucketError;
      const complete = incomplete ? false : omitted === 0 && errorBound === 0 ? true : undefined;
      const meta = {
        ...cleanMeta(data._meta), unit: "complaints per group", sourceStatus: "ok", period: complaintPeriod(args),
        totalComplaints: total, totalRelation: exact ? "exact" : "lower bound",
        facet: { complete, sum_other_doc_count: omitted, doc_count_error_upper_bound: errorBound },
      };
      const coverage = complete === false ? " (incomplete upstream facet)" : complete === undefined ? " (facet completeness unknown)" : "";
      const groups = buckets ?? [];
      return tableResponse(
        `CFPB aggregation by '${args.field}': ${exact ? "" : "at least "}${total.toLocaleString()} total complaints, ${groups.length} groups${coverage}`,
        { rows: groups, total: total >= groups.length ? total : undefined, meta },
      );
    },
  },

  {
    name: "cfpb_complaint_trends",
    description:
      "Get exact complaint counts over time using the supported CFPB search API.\n" +
      "Defaults to the last 12 calendar months including the current partial month. Maximum 60 intervals; one upstream query per interval.\n" +
      "trend_interval defaults to 'month' ('quarter' and 'year' also accepted).\n" +
      "Lens options: 'overview' (total counts), 'product' (by product), 'issue' (by issue), 'tags' (by tag).\n" +
      "Native drilldowns: product/sub_product and issue/sub_issue. Other cross-lens drilldowns are no longer available.\n" +
      "Returns the top 10 lens series and explicit date coverage and omitted-series counts.",
    annotations: { title: "CFPB: Complaint Trends", readOnlyHint: true },
    parameters: z.object({
      lens: z.enum(["overview", "product", "issue", "tags"]).optional().describe("Trend lens (default: overview)"),
      trend_interval: z.enum(["month", "quarter", "year"]).default("month").describe("Time bucket size for trend aggregation (default 'month')"),
      sub_lens: z.enum(["issue", "product", "sub_product", "sub_issue", "tags"]).optional().describe("Only sub_product with product lens, or sub_issue with issue lens, is supported; other combinations return an error"),
      sub_lens_depth: z.number().int().min(1).max(60).optional().describe("Top N native subcategories to return (default 10, max 60)"),
      focus: z.string().optional().describe("Exact value of the selected product, issue, or tags lens; unavailable for overview"),
      product: z.string().optional().describe("Financial product: 'Mortgage', 'Debt collection', etc."),
      company: z.string().optional().describe("Company name: 'Wells Fargo', 'Equifax', etc."),
      state: z.string().optional().describe("Two-letter state code: 'CA', 'TX', 'NY'"),
      issue: z.string().optional().describe("Issue type filter"),
      date_received_min: z.string().optional().describe("Inclusive start date (YYYY-MM-DD); default first day of the 12-month window ending at date_received_max"),
      date_received_max: z.string().optional().describe("Inclusive end date (YYYY-MM-DD); default today in UTC"),
    }),
    execute: async (args) => {
      const data = await getComplaintTrends(args);
      if (!data) return emptyResponse(`No complaint trend data found for lens '${args.lens ?? "overview"}'.`);
      const items = (data as any)?.dataByTopic ?? (data as any)?.trends ?? (data as any)?.results;
      if (Array.isArray(items) && items.length) {
        return listResponse(
          `CFPB complaint trends (${args.lens ?? "overview"}): ${items.length} series`,
          { items },
        );
      }
      const d: any = data;
      return recordResponse(`CFPB complaint trends (${args.lens ?? "overview"})`, {
        totalComplaints: d?.hits?.total?.value ?? null,
        aggregations: digestEsAggs(d?.aggregations),
      }, cleanMeta(d?._meta));
    },
  },

  {
    name: "cfpb_complaint_detail",
    description:
      "Get full details for a specific complaint by its Complaint ID.\n" +
      "Returns all fields: product, issue, company, narrative (if consented), response, dates, etc.",
    annotations: { title: "CFPB: Complaint Detail", readOnlyHint: true },
    parameters: z.object({
      complaint_id: z.number().int().describe("CFPB Complaint ID number"),
    }),
    execute: async ({ complaint_id }) => {
      const data = await getComplaintById(complaint_id);
      if (!data) return emptyResponse(`No complaint found with ID ${complaint_id}.`);
      return recordResponse(`CFPB complaint #${complaint_id}`, data as Record<string, unknown>);
    },
  },

  {
    name: "cfpb_state_complaints",
    description:
      "Get complaint information broken down by state (geographic view).\n" +
      "Returns complaint counts and data for each state. Useful for maps and state comparisons.\n" +
      "Applies the same filters as search (product, company, date, etc.).",
    annotations: { title: "CFPB: Complaints by State", readOnlyHint: true },
    parameters: z.object({
      product: z.string().optional().describe("Filter by product: 'Mortgage', 'Debt collection', etc."),
      company: z.string().optional().describe("Filter by company: 'Wells Fargo', etc."),
      issue: z.string().optional().describe("Filter by issue type"),
      date_received_min: z.string().optional().describe("Start date (YYYY-MM-DD)"),
      date_received_max: z.string().optional().describe("End date (YYYY-MM-DD)"),
      tags: z.enum(["Older American", "Servicemember"]).optional().describe("Tag filter"),
    }),
    execute: async (args) => {
      const data = await getStateComplaints(args);
      const response = data as any;
      const facet = response?.aggregations?.state?.state;
      if (response?.timed_out || response?._shards?.failed || facet?.sum_other_doc_count || facet?.doc_count_error_upper_bound) {
        throw new Error("CFPB search returned incomplete state counts; narrow the filters or retry.");
      }
      const buckets = facet?.buckets;
      if (!Array.isArray(buckets)) {
        throw new Error("CFPB search response is missing its state aggregation.");
      }
      const states = buckets.map((bucket: any) => {
        if (typeof bucket.key !== "string" || !Number.isSafeInteger(bucket.doc_count) || bucket.doc_count < 0) {
          throw new Error("CFPB search response contains an invalid state count.");
        }
        return { state: bucket.key, complaints: bucket.doc_count };
      });
      if (!states.length) return emptyResponse("No state complaint data found.");
      return tableResponse(`CFPB complaints by state: ${states.length} states and territories`, { rows: states });
    },
  },

  {
    name: "cfpb_suggest_company",
    description:
      "Autocomplete/suggest company names from the CFPB complaint database.\n" +
      "Useful for finding the exact company name before searching complaints.",
    annotations: { title: "CFPB: Suggest Company", readOnlyHint: true },
    parameters: z.object({
      text: z.string().describe("Partial company name to search: 'wells', 'bank of', 'equi'"),
      size: z.number().int().max(20).optional().describe("Max suggestions (default 10)"),
    }),
    execute: async ({ text, size }) => {
      const data = await suggestCompany(text, size);
      const suggestions = Array.isArray(data) ? data : [];
      if (!suggestions.length) return emptyResponse(`No company name suggestions for "${text}".`);
      return listResponse(
        `Company suggestions for "${text}": ${suggestions.length} matches`,
        { items: suggestions.map(s => ({ name: s })) },
      );
    },
  },
];
