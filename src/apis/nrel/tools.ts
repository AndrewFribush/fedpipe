/**
 * nrel MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import { searchAltFuelStations, getUtilityRates, getSolarResource, FUEL_TYPES, STATUS_CODES } from "./sdk.js";
import { tableResponse, recordResponse, emptyResponse } from "../../shared/response.js";
import { keysEnum, describeEnum } from "../../shared/enum-utils.js";

export const tools: Tool<any, any>[] = [
  {
    name: "nrel_fuel_stations",
    description:
      "Search for EV charging stations, hydrogen stations, biodiesel, CNG, and other alternative fuel stations.\n" +
      "Covers all U.S. alt fuel infrastructure. Filter by state, zip, fuel type, radius.\n\n" +
      "Fuel types: 'ELEC' (EV), 'HY' (hydrogen), 'CNG' (natural gas), 'LPG' (propane), 'BD' (biodiesel), 'E85' (ethanol)",
    annotations: { title: "NREL: Alt Fuel Stations", readOnlyHint: true },
    parameters: z.object({
      state: z.string().optional().describe("Two-letter state code: 'CA', 'TX', 'NY'"),
      zip: z.string().optional().describe("ZIP code to search near"),
      fuel_type: z.enum(keysEnum(FUEL_TYPES)).optional().describe(`Fuel type: ${describeEnum(FUEL_TYPES)}`),
      radius: z.number().optional().describe("Search radius in miles from the ZIP code"),
      limit: z.number().int().positive().max(200).default(20).describe("Max results (default 20)"),
      status: z.enum(keysEnum(STATUS_CODES)).optional().describe(`Station status: ${describeEnum(STATUS_CODES)}`),
    }),
    execute: async ({ state, zip, fuel_type, radius, limit, status }) => {
      const data = await searchAltFuelStations({ state, zip, fuel_type, limit, radius, status });
      const meta = { matchedCount: data.total_results, returnedCount: data.fuel_stations.length,
        omittedCount: data.total_results - data.fuel_stations.length, limit, zip, radius, distanceUnit: zip ? "miles" : undefined };
      if (!data.fuel_stations.length) return emptyResponse(`No ${fuel_type || "alt fuel"} stations found${state ? ` in ${state}` : ""}.`, meta);
      return tableResponse(
        `Alt fuel stations: ${data.total_results} total${state ? ` in ${state}` : ""}${fuel_type ? ` (${fuel_type})` : ""}, showing ${data.fuel_stations.length}`,
        {
          rows: data.fuel_stations.map(s => ({
            name: s.station_name, address: s.street_address, city: s.city, state: s.state, zip: s.zip,
            fuelType: s.fuel_type_code, network: s.ev_network, status: s.status_code,
            evLevel2: s.ev_level2_evse_num, evDCFast: s.ev_dc_fast_num, accessCode: s.access_code, distanceMiles: s.distance,
          })),
          total: data.total_results,
          meta,
        },
      );
    },
  },

  {
    name: "nrel_utility_rates",
    description: "Get 2012 annual average residential, commercial, and industrial electricity rates (USD/kWh) by U.S. latitude and longitude.",
    annotations: { title: "NREL: Electricity Rates", readOnlyHint: true },
    parameters: z.object({
      lat: z.number().describe("Latitude (e.g. 40.7128 for NYC, 34.0522 for LA)"),
      lon: z.number().describe("Longitude (e.g. -74.0060 for NYC, -118.2437 for LA)"),
    }),
    execute: async ({ lat, lon }) => {
      const data = await getUtilityRates(lat, lon);
      if (data.errors?.length || !data.outputs) throw new Error("NREL utility rates source did not return rates.");
      return recordResponse(
        `2012 annual average utility rates for ${data.outputs.utility_name} (USD/kWh)`,
        { ...data.outputs, referenceYear: 2012, averagingPeriod: "annual", unit: "USD/kWh", sourceMetadata: data.metadata, warnings: data.warnings },
      );
    },
  },

  {
    name: "nrel_solar",
    description: "Get modeled monthly and annual solar irradiance averages for 1998-2009 (kWh/m²/day).",
    annotations: { title: "NREL: Solar Resource", readOnlyHint: true },
    parameters: z.object({
      lat: z.number().describe("Latitude"),
      lon: z.number().describe("Longitude"),
    }),
    execute: async ({ lat, lon }) => {
      const data = await getSolarResource(lat, lon);
      if (data.errors?.length || !data.outputs) throw new Error("NREL solar resource source did not return irradiance.");
      return recordResponse(
        `Modeled solar resource averages at ${lat}, ${lon} for 1998-2009 (kWh/m²/day)`,
        {
          globalHorizontalIrradiance: data.outputs.avg_ghi,
          directNormalIrradiance: data.outputs.avg_dni,
          tiltedAtLatitude: data.outputs.avg_lat_tilt,
          referenceYears: "1998-2009",
          averagingPeriod: "monthly and annual",
          unit: "kWh/m²/day",
          sourceMetadata: data.metadata,
          warnings: data.warnings,
        },
      );
    },
  },
];
