/**
 * cms MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchDatasetsPage,
  queryDataset,
  queryByKey,
  type CmsQueryResult,
  DATASETS,
} from "./sdk.js";
import { tableResponse, listResponse, emptyResponse } from "../../shared/response.js";

function queryResponse(label: string, datasetId: string, result: CmsQueryResult) {
  const { results, count, offset = 0, limit } = result;
  const returned = results.length;
  const nextOffset = returned && (count !== undefined ? offset + returned < count : returned === limit)
    ? offset + returned : undefined;
  const meta = { datasetId, total: count, offset, limit, returned, nextOffset };
  if (!returned) {
    const message = count === 0 ? "No matching records." : `No records on the page at offset ${offset}.`;
    return emptyResponse(`${label}: ${message}`, meta);
  }
  const total = count === undefined ? "total unavailable" : `${count.toLocaleString()} total`;
  return tableResponse(`${label}: ${total}, showing ${returned} at offset ${offset}`, { rows: results, total: count, meta });
}

export const tools: Tool<any, any>[] = [
  {
    name: "cms_search",
    description:
      "Search for CMS provider data datasets by keyword. Returns dataset IDs, titles, and descriptions. Use the ID with cms_query to fetch data.",
    annotations: { title: "CMS: Dataset Search", readOnlyHint: true },
    parameters: z.object({
      keyword: z.string().describe("Search keyword (e.g. 'hospital', 'nursing home', 'dialysis', 'hospice', 'readmission', 'infection')"),
      offset: z.number().int().nonnegative().optional().describe("Zero-based offset. Use meta.nextOffset for the next page."),
      limit: z.number().int().min(1).max(100).default(25).describe("Datasets per page (default 25)"),
    }),
    execute: async (args) => {
      const { items, ...page } = await searchDatasetsPage(args.keyword, args.offset, args.limit + 1);
      const returned = Math.min(items.length, args.limit);
      const meta = { ...page, limit: args.limit, returned,
        nextOffset: page.offset + returned < page.total && returned ? page.offset + returned : undefined };
      if (!items.length) return emptyResponse(
        page.total ? `No CMS datasets at offset ${page.offset} of ${page.total} matches.` : "No CMS datasets match the keyword.", meta);
      return listResponse(`${page.total} CMS dataset(s) found, showing ${returned} at offset ${page.offset}`,
        { items, total: page.total, maxItems: args.limit, meta });
    },
  },
  {
    name: "cms_hospitals",
    description:
      "Query CMS hospital data: general info, quality ratings, mortality, readmissions, infections, patient surveys, Medicare spending. Filter by state or city.",
    annotations: { title: "CMS: Hospital Data", readOnlyHint: true },
    parameters: z.object({
      dataset: z
        .enum([
          "hospital_info",
          "hospital_mortality",
          "hospital_readmissions",
          "hospital_infections",
          "hospital_timely_care",
          "hospital_spending",
          "hospital_patient_survey",
        ])
        .default("hospital_info")
        .describe("Hospital dataset to query"),
      state: z.string().max(2).optional().describe("Two-letter state code (e.g. CA, TX, NY)"),
      city: z.string().trim().min(1).optional().describe("City name (available for all hospital datasets except readmissions)"),
      limit: z.number().int().positive().max(5000).default(50).describe("Max results (default 50)"),
      offset: z.number().int().nonnegative().optional().describe("Zero-based offset for pagination"),
    }),
    execute: async (args) => {
      const conditions: Array<{ property: string; value: string }> = [];
      if (args.state) conditions.push({ property: "state", value: args.state.toUpperCase() });
      if (args.city !== undefined) {
        if (args.dataset === "hospital_readmissions") {
          throw new Error("CMS hospital_readmissions does not support city filtering. Use state or select another dataset.");
        }
        conditions.push({ property: "citytown", value: args.city.toUpperCase() });
      }

      const result = await queryByKey(args.dataset, conditions, args.limit, args.offset);
      return queryResponse("CMS hospital data", args.dataset, result);
    },
  },
  {
    name: "cms_nursing_homes",
    description:
      "Query CMS nursing home data: provider info with five-star ratings, quality measures, health deficiencies/citations. Filter by state.",
    annotations: { title: "CMS: Nursing Home Data", readOnlyHint: true },
    parameters: z.object({
      dataset: z
        .enum(["nursing_home_info", "nursing_home_health_citations", "nursing_home_quality"])
        .default("nursing_home_info")
        .describe("Nursing home dataset to query"),
      state: z.string().max(2).optional().describe("Two-letter state code"),
      limit: z.number().int().positive().max(5000).default(50).describe("Max results (default 50)"),
      offset: z.number().int().nonnegative().optional().describe("Zero-based offset for pagination"),
    }),
    execute: async (args) => {
      const conditions: Array<{ property: string; value: string }> = [];
      if (args.state) conditions.push({ property: "state", value: args.state.toUpperCase() });

      const result = await queryByKey(args.dataset, conditions, args.limit, args.offset);
      return queryResponse("CMS nursing home data", args.dataset, result);
    },
  },
  {
    name: "cms_query",
    description:
      "General-purpose query against any CMS provider dataset by dataset identifier. Use cms_search to find available datasets and their IDs. Supports filtering by any field.",
    annotations: { title: "CMS: Query", readOnlyHint: true },
    parameters: z.object({
      dataset_id: z
        .string()
        .describe("CMS dataset identifier (e.g. 'xubh-q36u' for hospitals, '4pq5-n9py' for nursing homes) or catalog key"),
      filter_field: z.string().optional().describe("Field name to filter on (e.g. 'state', 'city', 'provider_name')"),
      filter_value: z.string().optional().describe("Value to filter for"),
      limit: z.number().int().positive().max(5000).default(50).describe("Max results (default 50)"),
      offset: z.number().int().nonnegative().optional().describe("Zero-based offset for pagination"),
    }),
    execute: async (args) => {
      // Check if dataset_id is a catalog key
      const catalogEntry = (DATASETS as Record<string, (typeof DATASETS)[keyof typeof DATASETS]>)[args.dataset_id];
      const datasetId = catalogEntry?.id ?? args.dataset_id;

      const conditions: Array<{ property: string; value: string }> = [];
      if (args.filter_field !== undefined || args.filter_value !== undefined) {
        if (!args.filter_field?.trim() || !args.filter_value?.trim()) {
          throw new Error("Supply both filter_field and filter_value as nonempty strings. CMS blank-value filters are unsupported.");
        }
        conditions.push({ property: args.filter_field.trim(), value: args.filter_value });
      }

      const result = await queryDataset({
        datasetId,
        conditions: conditions.length ? conditions : undefined,
        limit: args.limit,
        offset: args.offset,
      });
      return queryResponse("CMS query", datasetId, result);
    },
  },
];
