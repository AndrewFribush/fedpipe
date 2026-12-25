/**
 * space-weather MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import { getSolarCycle, getGeomagneticCoverage, getCurrentConditions } from "./sdk.js";
import { timeseriesResponse, recordResponse, emptyResponse } from "../../shared/response.js";

export const tools: Tool<any, any>[] = [
  {
    name: "space_weather_solar_cycle",
    description:
      "Solar activity over time — monthly international sunspot number (SSN) and F10.7 cm " +
      "radio flux, the two canonical measures of the ~11-year solar cycle. Higher values mean " +
      "more flares and coronal mass ejections, and thus more frequent geomagnetic storms.\n\n" +
      "Source: NOAA SWPC, monthly back to 1749 (SSN); F10.7 flux is carried from 2004 onward.",
    annotations: { title: "Space Weather: Solar Cycle (Sunspots & F10.7)", readOnlyHint: true },
    parameters: z.object({
      start: z.string().optional().describe("Start (YYYY or YYYY-MM). Default: 45 years ago (~4 cycles)."),
      end: z.string().optional().describe("End (YYYY or YYYY-MM). Default: latest available."),
      smoothed: z.boolean().optional().describe("Also include 13-month smoothed SSN/F10.7 (the cycle trend line)."),
    }),
    execute: async ({ start, end, smoothed }) => {
      const data = await getSolarCycle({ start, end });
      if (!data.length) return emptyResponse("No solar-cycle data in that range.");

      const rows = data.map(d =>
        smoothed
          ? { period: d.period, ssn: d.ssn, f107: d.f107, smoothed_ssn: d.smoothed_ssn, smoothed_f107: d.smoothed_f107 }
          : { period: d.period, ssn: d.ssn, f107: d.f107 },
      );
      return timeseriesResponse(`Solar cycle (SSN & F10.7): ${rows.length} months`, {
        rows,
        dateKey: "period",
        valueKey: "ssn",
        extraFields: smoothed ? ["f107", "smoothed_ssn", "smoothed_f107"] : ["f107"],
        meta: { source: "NOAA SWPC", units: { ssn: "sunspot number", f107: "sfu" } },
      });
    },
  },

  {
    name: "space_weather_geomagnetic",
    description:
      "Geomagnetic disturbance over time — the Ap (daily) or Kp (3-hourly) planetary index, the " +
      "standard measures of geomagnetic-storm intensity. Storms drive auroras and induce currents " +
      "(GICs) that stress power grids, transformers, and pipelines.\n\n" +
      "Daily-Ap storm scale: <30 quiet, 30-50 minor (G1), 50-100 moderate/strong (G2-G3), " +
      "100-200 severe (G4), 200+ extreme (G5). The March 1989 Quebec grid collapse and the " +
      "October 2003 Halloween storms peaked near Ap 200+.\n\n" +
      "Set min_ap to return only storm days at/above a threshold. Source: GFZ Potsdam (official IAGA archive), since 1932.",
    annotations: { title: "Space Weather: Geomagnetic Index (Ap/Kp)", readOnlyHint: true },
    parameters: z.object({
      start: z.string().optional().describe("Start (YYYY, YYYY-MM, or YYYY-MM-DD). Default: 12 months ago."),
      end: z.string().optional().describe("End date. Default: today."),
      index: z.enum(["Ap", "Kp"]).optional().describe("'Ap' = daily geomagnetic index (default). 'Kp' = 3-hourly planetary K-index (0-9)."),
      frequency: z.enum(["daily", "monthly"]).optional().describe("For Ap only: 'daily' (default) or 'monthly' mean. Kp is always 3-hourly."),
      min_ap: z.number().optional().describe("Return observations at or above this threshold for the selected index. The threshold applies to the requested daily, monthly or 3-hourly observations."),
    }),
    execute: async ({ start, end, index, frequency, min_ap }) => {
      const coverage = await getGeomagneticCoverage({ start, end, index, frequency, minValue: min_ap });
      const { points, index: idx, frequency: freq } = coverage;
      const period = `${coverage.start} through ${coverage.end}`;
      const meta = {
        index: idx, frequency: freq, source: "GFZ Potsdam (IAGA)", sourceFailed: false,
        start: coverage.start, end: coverage.end, unit: `${idx} index`, minValue: min_ap,
        usableObservations: coverage.usableObservations, missingObservations: coverage.missingObservations,
        returnedCount: Math.min(points.length, 10_000),
      };
      if (!coverage.usableObservations) return emptyResponse(`No usable ${idx} observations for ${period}.`, meta);
      if (!points.length) return emptyResponse(`No ${idx} observations meeting the threshold of ${min_ap} for ${period}.`, meta);
      return timeseriesResponse(
        `Geomagnetic ${idx} index (${freq}, ${period}): showing ${meta.returnedCount} of ${points.length} points${min_ap != null ? ` at or above ${min_ap}` : ""}`,
        {
          rows: points.map(p => ({ period: p.time, value: p.value })),
          dateKey: "period",
          valueKey: "value",
          maxRows: 10_000,
          meta,
        },
      );
    },
  },

  {
    name: "space_weather_current",
    description:
      "The latest planetary Kp, the peak Kp in the 24 hours ending at the latest Kp timestamp, " +
      "and the current NOAA storm scales: G (geomagnetic), S (solar radiation), R (radio blackout), " +
      "each 0-5. Source: NOAA SWPC (updated hourly).",
    annotations: { title: "Space Weather: Current Conditions", readOnlyHint: true },
    parameters: z.object({}),
    execute: async () => {
      const c = await getCurrentConditions();
      return recordResponse(
        `NOAA SWPC: Kp ${c.kpNow ?? "unavailable"}, 24-hour peak ${c.kpMax24h ?? "unavailable"}${c.kpWindowEnd ? ` through ${c.kpWindowEnd} (${c.kpWindowObservations} readings)` : ""}. Storm scales G=${c.gScale}, S=${c.solarRadiation}, R=${c.radioBlackout}.`,
        {
          observed_at: c.observedAt,
          kp_now: c.kpNow,
          kp_max_24h: c.kpMax24h,
          kp_window_start: c.kpWindowStart,
          kp_window_end: c.kpWindowEnd,
          kp_window_observations: c.kpWindowObservations,
          recent_kp_truncated: c.recentKpTruncated,
          geomagnetic_storm_G: c.gScale,
          solar_radiation_S: c.solarRadiation,
          radio_blackout_R: c.radioBlackout,
          recent_kp_3h: c.recent,
        },
        { source: "NOAA SWPC", sourceFailed: false, unit: "Kp index and NOAA storm scale levels" },
      );
    },
  },
];
