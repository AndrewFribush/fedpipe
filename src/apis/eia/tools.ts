/**
 * eia MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  getPetroleum,
  getElectricity,
  getNaturalGas,
  getStateEnergy,
  getTotalEnergy,
  GAS_PROCESS,
  type EiaResponse,
  type EiaObservation,
} from "./sdk.js";
import { timeseriesResponse, emptyResponse } from "../../shared/response.js";

function numericObservation(value: unknown): number | null {
  if (value == null || String(value).trim() === "") return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function formatObservations(data: EiaObservation[]) {
  return data.map(row => ({
    period: row.period || null,
    value: numericObservation(row.value),
    units: String(row.units || row.unit || ""),
    series: String(row["series-description"] || row.seriesDescription || row.series || ""),
    state: String(row.stateDescription || row.stateid || row.stateId || ""),
    sector: String(row.sectorName || row.sectorid || ""),
  }));
}

const gasProcessHelp = ["citygate", "electric_power", "commercial", "industrial", "residential"]
  .map(name => `${GAS_PROCESS[name]} (${name.replace("_", " ")})`).join(", ");

function responsePage(label: string, response: EiaResponse, rows: Record<string, unknown>[],
  extraFields: string[], filters: Record<string, unknown> = {}): string {
  const { total } = response.response;
  const offset = response.coverage?.offset ?? 0;
  const nextOffset = offset + rows.length;
  const meta = { ...filters, ...response.coverage, matchedCount: total, returnedCount: rows.length,
    omittedCount: total - rows.length, nextOffset: rows.length && nextOffset < total ? nextOffset : undefined };
  const bounds = ` (${meta.start ?? "earliest available"} to ${meta.end ?? "latest available"})`;
  if (!rows.length) return emptyResponse(total
    ? `${label}${bounds}: no observations at offset ${offset} of ${total}.`
    : `${label}${bounds}: no matching observations.`, meta);
  return timeseriesResponse(`${label}${bounds}: showing ${rows.length} of ${total} observations at offset ${offset}`, {
    rows, dateKey: "period", valueKey: "value", extraFields, total, meta,
  });
}

export const tools: Tool<any, any>[] = [
  {
    name: "eia_petroleum",
    description:
      "Get petroleum/oil prices — crude oil spot prices (WTI, Brent), " +
      "retail gasoline prices, diesel, heating oil.\n\n" +
      "Products: crude/wti (Cushing WTI spot), brent (Europe Brent spot), gasoline (US retail regular), " +
      "diesel (US retail), jet, propane, heating_oil, all (every spot series).",
    annotations: { title: "EIA: Petroleum Prices", readOnlyHint: true },
    parameters: z.object({
      product: z.string().optional().describe(
        "Product: 'crude'/'wti' (default), 'brent', 'gasoline', 'diesel', 'jet', 'propane', 'heating_oil', 'all'. " +
        "Or a specific spot series ID like 'RWTC' or 'RBRTE'.",
      ),
      frequency: z.enum(["daily", "weekly", "monthly", "annual"]).optional().describe("Frequency (default: monthly)"),
      start: z.string().optional().describe("Start date (YYYY-MM or YYYY-MM-DD). Defaults to 2 years ago if no end is given"),
      end: z.string().optional().describe("End date (YYYY-MM or YYYY-MM-DD). Omit for no upper date bound"),
      length: z.number().int().positive().max(5000).optional().describe("Max rows to return (API max: 5000). Omit to use the API page size."),
      offset: z.number().int().nonnegative().optional().describe("Row offset for pagination (use with length)"),
    }),
    execute: async ({ product, frequency, start, end, length, offset }) => {
      const res = await getPetroleum({ product, frequency, start, end, length, offset });
      return responsePage(`EIA petroleum prices (${product ?? "crude"})`, res, formatObservations(res.response.data),
        ["units", "series", "state", "sector"], { product: product ?? "crude" });
    },
  },

  {
    name: "eia_electricity",
    description:
      "Get electricity retail prices, generation, or consumption by state and sector.\n\n" +
      "Sectors: residential (RES), commercial (COM), industrial (IND), transportation (TRA), all (ALL).\n" +
      "Data types: 'price' (cents/kWh), 'revenue' (M$), 'sales' (MWh), 'customers'",
    annotations: { title: "EIA: Electricity Prices & Generation", readOnlyHint: true },
    parameters: z.object({
      state: z.string().optional().describe("Two-letter state code (e.g., 'CA', 'TX'). Omit to include all returned locations."),
      sector: z.enum(["RES", "COM", "IND", "ALL"]).optional().describe("Sector: RES=residential, COM=commercial, IND=industrial, ALL=all-sector series"),
      fuel_type: z.string().optional().describe("For data_type=generation: fuel code — ALL, COW (coal), NG (gas), NUC (nuclear), WND (wind), SUN (solar), HYC (hydro), WWW (wood), GEO (geothermal)"),
      data_type: z.enum(["price", "revenue", "sales", "customers", "generation"]).optional().describe("Data type (default: price in cents/kWh)"),
      frequency: z.enum(["monthly", "annual"]).optional().describe("Frequency (default: monthly)"),
      start: z.string().optional().describe("Start date (YYYY-MM or YYYY). Defaults to 2 years ago if no end is given"),
      end: z.string().optional().describe("End date (YYYY-MM or YYYY). Omit for no upper date bound"),
      length: z.number().int().positive().max(5000).optional().describe("Max rows (API max: 5000). Default 500 (rows are newest-first). A national query fans out across every state × sector, so raise this only with a state/sector filter."),
      offset: z.number().int().nonnegative().optional().describe("Row offset for pagination"),
    }),
    execute: async ({ state, sector, data_type, fuel_type, frequency, start, end, length, offset }) => {
      // The API returns up to 5000 rows by default — a national, all-sector query
      // over a 2-year window blows past any context budget. Cap unspecified
      // requests to the 500 newest rows (the API sorts by period desc); callers
      // narrow with state/sector or raise `length` when they need more.
      const res = await getElectricity({ state, sector, dataType: data_type, fuelType: fuel_type, frequency, start, end, length: length ?? 500, offset });
      const observations = res.response.data.map(row => ({
        period: row.period || null,
        state: String(row.stateDescription || row.stateid || row.location || ""),
        sector: String(row.sectorName || row.sectorid || ""),
        value: numericObservation(row[data_type || "price"] ?? row.value),
        units: String(row[`${data_type || "price"}-units`] || row.units || ""),
      }));

      return responsePage(`EIA electricity ${data_type || "price"}${state ? ` (${state.toUpperCase()})` : ""}`, res, observations,
        ["state", "sector", "units"], { dataType: data_type || "price", state: state?.toUpperCase() });
    },
  },

  {
    name: "eia_natural_gas",
    description:
      `Get natural gas prices by process. Process codes: ${gasProcessHelp}.`,
    annotations: { title: "EIA: Natural Gas Prices", readOnlyHint: true },
    parameters: z.object({
      process: z.string().optional().describe(
        `Price type: ${gasProcessHelp}. Omit to query all processes.`,
      ),
      frequency: z.enum(["monthly", "annual"]).optional().describe("Frequency (default: monthly)"),
      start: z.string().optional().describe("Start date (YYYY-MM). Defaults to 2 years ago if no end is given"),
      end: z.string().optional().describe("End date (YYYY-MM). Omit for no upper date bound"),
      length: z.number().int().positive().max(5000).optional().describe("Max rows (API max: 5000). Omit to use the API page size."),
      offset: z.number().int().nonnegative().optional().describe("Row offset for pagination"),
    }),
    execute: async ({ process, frequency, start, end, length, offset }) => {
      const res = await getNaturalGas({ process, frequency, start, end, length, offset });
      return responsePage("EIA natural gas prices", res, formatObservations(res.response.data),
        ["units", "series", "state", "sector"], { process });
    },
  },

  {
    name: "eia_state_energy",
    description:
      "Get state-level energy data from the State Energy Data System (SEDS). " +
      "Covers production, consumption, expenditures, and prices by energy source for all 50 states.\n\n" +
      "MSN codes (energy data codes):\n" +
      "- TETCB: Total energy consumption (trillion BTU)\n" +
      "- TETCD: Total energy consumption per capita\n" +
      "- TEPRB: Total energy production (trillion BTU)\n" +
      "- ESTCB: Electricity total consumption\n" +
      "- CLTCB: Coal consumption\n" +
      "- NNTCB: Natural gas consumption\n" +
      "- PATCB: Petroleum consumption\n" +
      "- RETCB: Renewable energy consumption\n" +
      "- NUETB: Nuclear energy consumption",
    annotations: { title: "EIA: State Energy Profile", readOnlyHint: true },
    parameters: z.object({
      state: z.string().optional().describe("Two-letter state code (e.g., 'CA'). Omit for all states."),
      msn: z.string().optional().describe(
        "MSN energy data code. 'TETCB' (total consumption, default), 'TETCD' (per capita), " +
        "'TEPRB' (production), 'RETCB' (renewables), 'PATCB' (petroleum)",
      ),
      start: z.string().optional().describe("Start year (YYYY). Defaults to 5 years ago if no end is given"),
      end: z.string().optional().describe("End year (YYYY). Omit for no upper date bound"),
      length: z.number().int().positive().max(5000).optional().describe("Max rows (API max: 5000). Omit to use the API page size."),
      offset: z.number().int().nonnegative().optional().describe("Row offset for pagination"),
    }),
    execute: async ({ state, msn, start, end, length, offset }) => {
      const res = await getStateEnergy({ state, msn, start, end, length, offset });
      const observations = res.response.data.map(row => ({
        period: row.period || null,
        state: String(row.stateDescription || row.stateId || row.stateid || ""),
        value: numericObservation(row.value),
        units: String(row.unit || row.units || ""),
        series: String(row.seriesDescription || row.msn || ""),
      }));

      return responsePage(`EIA state energy (${msn || "TETCB"})${state ? ` for ${state.toUpperCase()}` : ""}`, res, observations,
        ["state", "units", "series"], { msn: msn || "TETCB", state: state?.toUpperCase() });
    },
  },

  {
    name: "eia_total_energy",
    description:
      "Get the monthly/annual U.S. energy overview — total production, consumption, imports, exports, " +
      "and prices across all energy sources.\n\n" +
      "MSN codes:\n" +
      "- ELETPUS: Electricity net generation\n" +
      "- ELNIPUS: Electricity net imports\n" +
      "- CLTCPUS: Coal consumption\n" +
      "- NNTCPUS: Natural gas consumption\n" +
      "- PATCPUS: All petroleum consumption\n" +
      "- RETCPUS: Renewable energy consumption\n" +
      "- NUETPUS: Nuclear electric power",
    annotations: { title: "EIA: Total Energy Overview", readOnlyHint: true },
    parameters: z.object({
      msn: z.string().optional().describe("MSN code to filter by. Omit for overview of major categories."),
      frequency: z.enum(["monthly", "annual"]).optional().describe("Frequency (default: monthly)"),
      start: z.string().optional().describe("Start date (YYYY-MM or YYYY). Defaults to 2 years ago if no end is given"),
      end: z.string().optional().describe("End date (YYYY-MM or YYYY). Omit for no upper date bound"),
      length: z.number().int().positive().max(5000).optional().describe("Max rows (API max: 5000). Omit to use the API page size."),
      offset: z.number().int().nonnegative().optional().describe("Row offset for pagination"),
    }),
    execute: async ({ msn, frequency, start, end, length, offset }) => {
      const res = await getTotalEnergy({ msn, frequency, start, end, length, offset });
      const observations = res.response.data.map(row => ({
        period: row.period || null,
        value: numericObservation(row.value),
        units: String(row.unit || row.units || ""),
        series: String(row.seriesDescription || row.msn || ""),
      }));

      return responsePage(`EIA total energy overview (${frequency || "monthly"})`, res, observations,
        ["units", "series"], { msn });
    },
  },
];
