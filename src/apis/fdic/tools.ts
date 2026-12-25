/**
 * fdic MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchInstitutions,
  getBankFailures,
  getFinancials,
  getSummary,
  getDeposits,
  getHistory,
  type FdicApiResponse,
} from "./sdk.js";
import { tableResponse, emptyResponse } from "../../shared/response.js";

function fdicPage(
  data: FdicApiResponse<object>,
  args: { filters?: string; offset?: number; limit: number },
  label: string,
  scope: { unit: string; period: string; moneyUnit?: string; yearFilterApplied?: boolean },
): string {
  const rows = data.data.map(row => row.data);
  const total = data.meta?.total;
  const offset = args.offset ?? 0;
  const end = offset + rows.length;
  const hasMore = total === undefined ? rows.length === args.limit : end < total;
  const meta = {
    ...scope, filters: args.filters, total, offset, limit: args.limit, returnedCount: rows.length,
    nextOffset: hasMore && rows.length ? end : undefined, hasMore, totals: data.totals,
  };
  const unit = scope.unit;
  const matched = total === undefined ? "" : `${total.toLocaleString()} matching ${unit}, `;
  const period = `Period: ${scope.period}.`;
  if (!rows.length) {
    const matches = total === undefined ? "" : ` Of ${total.toLocaleString()} overall matches, this page contains none.`;
    return emptyResponse(`${label}: no ${unit} returned at offset ${offset}.${matches} ${period}`, meta);
  }
  return tableResponse(
    `${label}: ${matched}showing ${rows.length}. ${period}` + (scope.moneyUnit ? ` Monetary values: ${scope.moneyUnit}.` : ""),
    { rows, total, meta },
  );
}

export const tools: Tool<any, any>[] = [
  {
    name: "fdic_search_institutions",
    description:
      "Search FDIC-insured banks and savings institutions.\n" +
      "Filter by state, name, charter type, asset size, active status.\n" +
      "Filters: STALP:\"CA\", ACTIVE:1, ASSET:[1000000 TO *], INSTNAME:\"Wells Fargo\", CHARTER_CLASS:\"N\".\n" +
      "Assets and deposits are in thousands of dollars.",
    annotations: { title: "FDIC: Search Banks", readOnlyHint: true },
    parameters: z.object({
      filters: z.string().optional().describe("Lucene-style filter: 'STALP:\"CA\" AND ACTIVE:1', 'ASSET:[1000000 TO *]'"),
      search: z.string().optional().describe("Free-text search across institution names"),
      fields: z.string().optional().describe("Comma-separated fields to return: 'INSTNAME,STALP,ASSET,DEP,NETINC'"),
      sort_by: z.string().optional().describe("Sort field: 'ASSET', 'DEP', 'INSTNAME', 'NETINC'"),
      sort_order: z.enum(["ASC", "DESC"]).optional().describe("Sort direction"),
      limit: z.number().int().positive().max(100).default(25).describe("Max results (default 25, max 100)"),
      offset: z.number().int().nonnegative().optional().describe("Pagination offset"),
    }),
    execute: async (args) => {
      const data = await searchInstitutions(args);
      return fdicPage(data, args, "FDIC institutions", { unit: "institutions", period: "institution records as supplied by FDIC", moneyUnit: "thousands of USD" });
    },
  },

  {
    name: "fdic_failures",
    description:
      "Get FDIC-insured bank failures — all failures since 1934.\n" +
      "Includes failure date, estimated cost to FDIC, resolution type, and acquiring institution.\n" +
      "Filter by state: PSTALP:\"GA\", by year range, or combine filters.",
    annotations: { title: "FDIC: Bank Failures", readOnlyHint: true },
    parameters: z.object({
      filters: z.string().optional().describe("Lucene-style filter: 'PSTALP:\"GA\"', 'FAILDATE:[2008-01-01 TO 2010-12-31]'"),
      sort_by: z.string().optional().describe("Sort field: 'FAILDATE' (default), 'COST', 'QBFASSET'"),
      sort_order: z.enum(["ASC", "DESC"]).optional().describe("Sort direction"),
      limit: z.number().int().positive().max(100).default(25).describe("Max results (default 25, max 100)"),
      offset: z.number().int().nonnegative().optional().describe("Pagination offset"),
    }),
    execute: async (args) => {
      const data = await getBankFailures(args);
      return fdicPage(data, args, "FDIC bank failures", { unit: "bank failures", period: "source history since 1934, subject to filters" });
    },
  },

  {
    name: "fdic_financials",
    description:
      "Get quarterly Call Report financial data for FDIC-insured banks.\n" +
      "Includes assets, deposits, net income, ROA, ROE, loan loss reserves.\n" +
      "Filter by CERT number (specific bank) or STALP (state). Dollar values in thousands.\n" +
      "Returns a compact column set by default (CERT, name, quarter, assets, deposits, net income, ROA, ROE); pass `fields` to widen.",
    annotations: { title: "FDIC: Bank Financials", readOnlyHint: true },
    parameters: z.object({
      filters: z.string().optional().describe("Filter: 'CERT:3511' (specific bank), 'STALP:\"CA\"', 'REPDTE:20240331' (quarter)"),
      fields: z.string().optional().describe("Comma-separated fields. Default: a compact set. Override to widen, e.g. 'CERT,INSTNAME,REPDTE,ASSET,DEP,NETINC,ROA,ROE,LNLSNET'"),
      sort_by: z.string().optional().describe("Sort field: 'REPDTE' (default), 'ASSET', 'NETINC'"),
      sort_order: z.enum(["ASC", "DESC"]).optional().describe("Sort direction"),
      limit: z.number().int().positive().max(100).default(25).describe("Max results (default 25)"),
      offset: z.number().int().nonnegative().optional().describe("Pagination offset"),
    }),
    execute: async (args) => {
      const data = await getFinancials(args);
      return fdicPage(data, args, "FDIC financial records", { unit: "quarterly institution records", period: "available reporting quarters, subject to filters", moneyUnit: "thousands of USD" });
    },
  },

  {
    name: "fdic_summary",
    description:
      "Get aggregate banking statistics — industry totals by state or charter type.\n" +
      "Useful for overview metrics: total banks, deposits, assets by state/year.\n" +
      "Returns a compact column set by default (year, state, bank count, assets, deposits, net income, offices/branches); pass `fields` to widen.",
    annotations: { title: "FDIC: Banking Summary", readOnlyHint: true },
    parameters: z.object({
      filters: z.string().optional().describe("Filter: 'STALP:\"TX\"', 'YEAR:2023'"),
      fields: z.string().optional().describe("Comma-separated fields to return. Default: a compact summary set. Pass your own (e.g. 'YEAR,STNAME,ASSET,DEP,NETINC,SAVINGS') to override."),
      sort_by: z.string().optional().describe("Sort field"),
      sort_order: z.enum(["ASC", "DESC"]).optional().describe("Sort direction"),
      limit: z.number().int().positive().max(100).default(25).describe("Max results (default 25)"),
      offset: z.number().int().nonnegative().optional().describe("Pagination offset"),
    }),
    execute: async (args) => {
      const data = await getSummary(args);
      return fdicPage(data, args, "FDIC banking summary", { unit: "summary records", period: "available reporting years, subject to filters" });
    },
  },

  {
    name: "fdic_deposits",
    description:
      "Get Summary of Deposits — branch-level deposit data from annual survey (June 30).\n" +
      "Each row describes one branch in one survey year. Use YEAR to select a survey year.\n" +
      "Useful for market share analysis and banking access by geography.",
    annotations: { title: "FDIC: Summary of Deposits", readOnlyHint: true },
    parameters: z.object({
      filters: z.string().optional().describe("Filter: 'STALP:\"NY\"', 'CERT:3511 AND YEAR:2025'"),
      sort_by: z.string().optional().describe("Sort field: 'DEPSUMBR' (branch deposits), 'INSTNAME'"),
      sort_order: z.enum(["ASC", "DESC"]).optional().describe("Sort direction"),
      limit: z.number().int().positive().max(100).default(25).describe("Max results (default 25)"),
      offset: z.number().int().nonnegative().optional().describe("Pagination offset"),
    }),
    execute: async (args) => {
      const data = await getDeposits(args);
      const unquotedFilters = (args.filters ?? "").replace(/"(?:\\.|[^"\\])*"/g, '""');
      const yearFilterApplied = /(?:^|[\s(])YEAR\s*:/i.test(unquotedFilters);
      const period = yearFilterApplied ? "June 30 surveys subject to the supplied YEAR filter" : "historical June 30 surveys across available years";
      return fdicPage(data, args, "FDIC branch deposits", { unit: "branch-year records", period, yearFilterApplied, moneyUnit: "thousands of USD" });
    },
  },

  {
    name: "fdic_history",
    description:
      "Get institution event history — mergers, acquisitions, name changes, charter conversions.\n" +
      "Filter by CERT number to trace a specific bank's history.",
    annotations: { title: "FDIC: Institution History", readOnlyHint: true },
    parameters: z.object({
      filters: z.string().optional().describe("Filter: 'CERT:3511', 'PSTALP:\"CA\"'"),
      sort_by: z.string().optional().describe("Sort field: 'EFFDATE' (effective date)"),
      sort_order: z.enum(["ASC", "DESC"]).optional().describe("Sort direction"),
      limit: z.number().int().positive().max(100).default(25).describe("Max results (default 25)"),
      offset: z.number().int().nonnegative().optional().describe("Pagination offset"),
    }),
    execute: async (args) => {
      const data = await getHistory(args);
      return fdicPage(data, args, "FDIC institution history", { unit: "institution events", period: "available event dates, subject to filters" });
    },
  },
];
