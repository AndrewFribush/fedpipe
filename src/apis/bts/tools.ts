/**
 * bts MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  getTransportStats,
  getBorderCrossings,
  TRANSPORT_FIELDS,
  BORDER_MEASURES,
} from "./sdk.js";
import { tableResponse, emptyResponse } from "../../shared/response.js";
import { keysEnum, describeEnum } from "../../shared/enum-utils.js";

export const tools: Tool<any, any>[] = [
  {
    name: "bts_transport_stats",
    description:
      "Get Monthly Transportation Statistics — 50+ national indicators including:\n" +
      "• Airline passenger traffic and on-time performance %\n" +
      "• Transit ridership, highway vehicle miles\n" +
      "• Rail freight, Amtrak ridership and on-time %\n" +
      "• Truck tonnage, fuel prices, vehicle sales\n" +
      "• Transportation Services Index (freight, passenger, combined)\n" +
      "• Border crossing summaries (trucks, persons)\n" +
      "• Safety fatalities (air, rail)\n" +
      "Monthly data going back to 1947 for some series.",
    annotations: { title: "BTS: Transport Statistics", readOnlyHint: true },
    parameters: z.object({
      start_date: z.string().optional().describe("Start date: '2020-01-01'"),
      end_date: z.string().optional().describe("End date: '2024-12-31'"),
      limit: z.number().int().min(1).max(120).default(24).describe("Months of data (default 24 = 2 years)"),
    }),
    execute: async (args) => {
      const data = await getTransportStats({
        startDate: args.start_date,
        endDate: args.end_date,
        limit: args.limit,
      });
      if (!data.length) return emptyResponse("No transportation statistics found for the given criteria.");
      // The raw series carries ~65 unlabeled per-state capital-expenditure
      // columns (capital_expenditures_state, _1.._65) that don't belong in a
      // national-indicators view, plus columns that are null across the whole
      // window. Drop both so the table is the actual national indicators.
      const rows = data as Record<string, unknown>[];
      const isStateCapex = (k: string) => /^capital_expenditures_state(_\d+)?$/.test(k);
      const populated = new Set<string>();
      for (const r of rows) for (const [k, v] of Object.entries(r)) {
        if (isStateCapex(k)) continue;
        if (v !== null && v !== undefined && v !== "") populated.add(k);
      }
      const pruned = rows.map(r => {
        const o: Record<string, unknown> = {};
        for (const k of Object.keys(r)) if (populated.has(k)) o[k] = r[k];
        return o;
      });
      const columnDescriptions = Object.fromEntries(
        Object.entries(TRANSPORT_FIELDS).filter(([column]) => populated.has(column)));
      const dates = data.flatMap(row => row.date ? [row.date] : []).sort();
      const meta = { columnDescriptions, firstMonth: dates[0]?.slice(0, 7), lastMonth: dates.at(-1)?.slice(0, 7),
        period: "monthly", limit: args.limit, omittedColumns: "State capital expenditures and entirely empty columns" };
      return tableResponse(
        `${data.length} month(s) of transportation data (${populated.size} populated indicators)`,
        { rows: pruned, total: data.length, meta },
      );
    },
  },

  {
    name: "bts_border_crossings",
    description:
      "Get border crossing data at U.S. ports of entry: trucks, personal vehicles, pedestrians, train passengers, containers.\n" +
      "Covers U.S.-Mexico and U.S.-Canada borders. Monthly data by port, state, and measure type.",
    annotations: { title: "BTS: Border Crossings", readOnlyHint: true },
    parameters: z.object({
      state: z.string().optional().describe("State full name: 'Texas', 'California', 'New York'"),
      border: z.enum(["US-Mexico Border", "US-Canada Border"]).optional().describe("Border"),
      port_name: z.string().optional().describe("Port of entry name: 'El Paso', 'San Ysidro', 'Detroit'"),
      measure: z.enum(keysEnum(BORDER_MEASURES)).optional().describe(`Measure type: ${describeEnum(BORDER_MEASURES)}`),
      limit: z.number().int().min(1).max(100).default(20).describe("Max results (default 20)"),
      offset: z.number().int().nonnegative().default(0).describe("Zero-based offset. Use meta.nextOffset for the next page."),
    }),
    execute: async (args) => {
      const { offset, limit, state, border, port_name, measure } = args;
      const data = await getBorderCrossings({
        state, border, portName: port_name, measure, offset, limit: limit + 1,
      });
      const rows = data.slice(0, limit);
      const hasMore = data.length > limit;
      const meta = { offset, limit, returned: rows.length, hasMore, nextOffset: hasMore ? offset + limit : undefined,
        firstMonth: rows.at(-1)?.date?.slice(0, 7), lastMonth: rows[0]?.date?.slice(0, 7), period: "monthly",
        state, border, portName: port_name, measure, valueUnit: "count in the row's measure", totalScope: "page" };
      if (!rows.length) return emptyResponse(`No border crossing data at offset ${offset} for these filters.`, meta);
      return tableResponse(
        `${rows.length} border crossing record(s) at offset ${offset}${hasMore ? ", more records available" : ""}`,
        { rows, total: rows.length, meta },
      );
    },
  },
];
