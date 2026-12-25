/**
 * usda-nass MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import { queryStats, getCropProduction, getLivestockData, getPriceReceived, getParamValues, getCount } from "./sdk.js";
import { tableResponse, recordResponse, emptyResponse } from "../../shared/response.js";

const queryFilters = z.object({
  commodity_desc: z.string().optional().describe("Commodity: CORN, WHEAT, CATTLE, etc."),
  source_desc: z.string().optional().describe("SURVEY or CENSUS"),
  sector_desc: z.string().optional().describe("CROPS, ANIMALS & PRODUCTS, ECONOMICS, ENVIRONMENTAL"),
  statisticcat_desc: z.string().optional().describe("AREA PLANTED, PRODUCTION, YIELD, PRICE RECEIVED, INVENTORY"),
  state_alpha: z.string().optional().describe("State code: IA, IL, CA or US for national"),
  year: z.number().int().optional().describe("Year"),
  agg_level_desc: z.string().optional().describe("NATIONAL, STATE, COUNTY"),
  freq_desc: z.string().optional().describe("ANNUAL, MONTHLY, WEEKLY"),
});

const QUICK_STATS_LIMIT = 50_000;
const DISPLAY_LIMIT = 10_000;

export const tools: Tool<any, any>[] = [
  {
    name: "usda_crop_data",
    description: "Get crop production data — area planted, harvested, production, yield.\nCommodities: CORN, SOYBEANS, WHEAT, COTTON, RICE, SORGHUM",
    annotations: { title: "USDA: Crop Data", readOnlyHint: true },
    parameters: z.object({
      commodity: z.string().describe("Crop name: CORN, SOYBEANS, WHEAT, COTTON, RICE"),
      state: z.string().optional().describe("State code: IA, IL, CA, TX. Omit for national"),
      year: z.number().int().optional().describe("Year (omit for all recent years)"),
      category: z.string().optional().describe("PRODUCTION (default), AREA PLANTED, AREA HARVESTED, YIELD"),
    }),
    execute: async ({ commodity, state, year, category }) => {
      const data = await getCropProduction(commodity, { state, year, category });
      if (!data.length) return emptyResponse(`No crop data found for ${commodity}${state ? ` in ${state}` : ""}.`);
      return tableResponse(
        `${commodity.toUpperCase()} ${category ?? "PRODUCTION"}: ${data.length} records${state ? ` for ${state}` : " (national)"}`,
        {
          rows: data.map(r => ({
            year: r.year, state: r.state_alpha, value: r.Value, unit: r.unit_desc,
            description: r.short_desc, period: r.reference_period_desc,
          })),
          total: data.length,
        },
      );
    },
  },

  {
    name: "usda_livestock",
    description: "Get livestock data — inventory, slaughter, production.\nCommodities: CATTLE, HOGS, CHICKENS, MILK, EGGS",
    annotations: { title: "USDA: Livestock", readOnlyHint: true },
    parameters: z.object({
      commodity: z.string().describe("CATTLE, HOGS, CHICKENS, MILK, EGGS"),
      state: z.string().optional().describe("State code. Omit for national"),
      year: z.number().int().optional().describe("Year"),
      category: z.string().optional().describe("INVENTORY, PRODUCTION, SALES"),
    }),
    execute: async ({ commodity, state, year, category }) => {
      const data = await getLivestockData(commodity, { state, year, category });
      if (!data.length) return emptyResponse(`No livestock data for ${commodity}${state ? ` in ${state}` : ""}.`);
      return tableResponse(
        `${commodity.toUpperCase()}: ${data.length} records${state ? ` for ${state}` : " (national)"}`,
        {
          rows: data.map(r => ({
            year: r.year, state: r.state_alpha, value: r.Value, unit: r.unit_desc,
            description: r.short_desc, period: r.reference_period_desc,
          })),
          total: data.length,
        },
      );
    },
  },

  {
    name: "usda_prices",
    description: "Get annual prices received by farmers for agricultural commodities. Omit state for national coverage.\nWorks for any commodity: CORN, WHEAT, SOYBEANS, CATTLE, MILK, etc.",
    annotations: { title: "USDA: Prices Received", readOnlyHint: true },
    parameters: z.object({
      commodity: z.string().describe("Any commodity: CORN, WHEAT, SOYBEANS, CATTLE, HOGS, MILK"),
      state: z.string().optional().describe("State code. Omit for national average"),
      year: z.number().int().optional().describe("Year"),
    }),
    execute: async ({ commodity, state, year }) => {
      const data = await getPriceReceived(commodity, { state, year });
      const geographyLevel = state ? "STATE" : "NATIONAL";
      const scope = state?.toUpperCase() ?? "national";
      const period = year ?? "All source years matching the query";
      const meta = { geographyLevel, state, period, frequency: "ANNUAL", unitField: "unit", sourceFailed: false };
      if (!data.length) return emptyResponse(`No annual price data for ${commodity} in ${scope} (${period}).`, meta);
      return tableResponse(
        `${commodity.toUpperCase()} annual prices for ${scope} (${period}): showing ${Math.min(DISPLAY_LIMIT, data.length)} of ${data.length} records`,
        {
          rows: data.map(r => ({
            year: r.year, state: r.state_alpha, value: r.Value, unit: r.unit_desc,
            description: r.short_desc, period: r.reference_period_desc,
          })),
          total: data.length,
          maxRows: DISPLAY_LIMIT,
          meta,
        },
      );
    },
  },

  {
    name: "usda_ag_query",
    description: "Query USDA NASS QuickStats with any combination of supported filters.\nMax 50,000 records. Use usda_ag_count first for large queries.",
    annotations: { title: "USDA: Custom Query", readOnlyHint: true },
    parameters: queryFilters,
    execute: async (params) => {
      const data = await queryStats(params);
      const period = params.year ?? "All source years matching the query";
      const meta = { filters: params, period, unitField: "unit", sourceFailed: false };
      if (!data.length) return emptyResponse("No records found for this query.", meta);
      return tableResponse(
        `USDA QuickStats (${period}): showing ${Math.min(DISPLAY_LIMIT, data.length)} of ${data.length} returned records`,
        {
          rows: data.map(r => ({
            year: r.year, state: r.state_alpha, commodity: r.commodity_desc,
            category: r.statisticcat_desc, value: r.Value, unit: r.unit_desc,
            description: r.short_desc, geographyLevel: r.agg_level_desc,
            county: r.county_name, countyAnsi: r.county_ansi, countyCode: r.county_code, stateAnsi: r.state_ansi,
            period: r.reference_period_desc, frequency: r.freq_desc,
          })),
          total: data.length,
          maxRows: DISPLAY_LIMIT,
          meta,
        },
      );
    },
  },
  {
    name: "usda_ag_count",
    description: "Count matching USDA NASS QuickStats records with the same filters as usda_ag_query. The query limit is 50,000 records.",
    annotations: { title: "USDA: Record Count", readOnlyHint: true },
    parameters: queryFilters,
    execute: async (params) => {
      const count = await getCount(params);
      const period = params.year ?? "All source years matching the query";
      return recordResponse(
        `USDA QuickStats (${period}): ${count.toLocaleString()} matching records`,
        { count, queryLimit: QUICK_STATS_LIMIT, exceedsQueryLimit: count > QUICK_STATS_LIMIT },
        { filters: params, period, unit: "records", sourceFailed: false },
      );
    },
  },
];
