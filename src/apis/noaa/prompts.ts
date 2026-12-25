/**
 * noaa MCP prompts.
 */

import type { InputPrompt } from "fastmcp";

export const prompts: InputPrompt<any, any>[] = [
  {
    name: "climate_trends",
    description: "Temperature and precipitation trends for a U.S. location over time.",
    arguments: [
      { name: "location", description: "State or city name", required: false },
    ],
    load: async (args: any) => { const location = args?.location; return (
      `Analyze climate trends${location ? ` for ${location}` : " nationally"}:\n\n` +
      "1. Use noaa_stations with a two-letter state code or coordinates and dataset GSOM (monthly summary). Set the archive search dates to cover the period of interest.\n" +
      "2. Use noaa_climate_data with GSOM for TAVG (temperature in °F) and PRCP (precipitation in inches) for the last 10 years. Use the returned standard-unit values directly.\n" +
      "3. Compare recent years to historical averages, using the same months and stations. Report the dates shown, gaps, and any truncation.\n\n" +
      "If energy data would add context, use eia_state_energy for the same state."
    ); },
  },
];

// ─── Re-export cache control ─────────────────────────────────────────

export { clearCache } from "./sdk.js";
