/**
 * NTSB Aviation Accident MCP tools (bulk-ingest — see sdk.ts).
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import { findAccidentsByNNumber, searchAccidents, datasetInfo } from "./sdk.js";
import type { Accident } from "./sdk.js";
import { listResponse, recordResponse, emptyResponse } from "../../shared/response.js";

function brief(a: Accident): Record<string, unknown> {
  return {
    ntsbNo: a.ntsbNo,
    date: a.date,
    type: a.type,
    aircraft: [a.make, a.model].filter(Boolean).join(" ") || undefined,
    nNumber: a.nNumber ?? undefined,
    injury: a.injuryLevel,
    fatalities: a.fatalities ?? undefined,
    totalAboard: a.totalAboard ?? undefined,
    damage: a.damage,
    location: a.location ?? undefined,
  };
}

export const tools: Tool<any, any>[] = [
  {
    name: "ntsb_aircraft_history",
    description:
      "NTSB accident/incident history for one aircraft by N-number (tail number): every recorded event with date, injury severity, fatalities, and damage. Pairs with faa_aircraft (current registration) for the same tail number. First call downloads and indexes the NTSB dataset (~1-2 min once).",
    annotations: { title: "NTSB: Aircraft Accident History", readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    parameters: z.object({
      n_number: z.string().describe("Tail number, with or without the leading 'N' — e.g. 'N530NA'"),
    }),
    execute: async (args) => {
      const { data: rows, status } = await findAccidentsByNNumber(args.n_number);
      if (!rows.length) return emptyResponse(`No NTSB events for ${args.n_number.toUpperCase()} in the 2008-present extract. Older events are in separate NTSB archives.`, { ...status });
      const fatal = rows.filter(r => r.injuryLevel === "fatal").length;
      return listResponse(
        `${rows.length} NTSB event(s) for ${rows[0].nNumber}${fatal ? `, ${fatal} fatal` : ""}`,
        { items: rows.map(brief), total: rows.length, meta: { ...status } },
      );
    },
  },
  {
    name: "ntsb_search",
    description:
      "Search NTSB aviation accidents/incidents by aircraft make/model, state, year, or fatal-only. Returns one row per event with the aircraft that match the filters. Injury totals apply to the event. Ordered newest first.",
    annotations: { title: "NTSB: Search Accidents", readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    parameters: z.object({
      make: z.string().optional().describe("Aircraft make (substring) — e.g. 'Cessna', 'Boeing', 'Robinson'"),
      model: z.string().optional().describe("Aircraft model (substring) — e.g. '172', 'R44'"),
      state: z.string().optional().describe("2-letter state — e.g. 'AK'"),
      year: z.number().int().optional().describe("Event year — e.g. 2023"),
      fatal_only: z.boolean().optional().describe("Only events with a fatal highest-injury level"),
      limit: z.number().int().positive().max(100).default(20).describe("Max events (default 20)"),
      offset: z.number().int().nonnegative().default(0).describe("Number of matching events to skip (default 0)"),
    }),
    execute: async (args) => {
      if (!args.make && !args.model && !args.state && !args.year && !args.fatal_only) {
        return emptyResponse("Provide at least one of: make, model, state, year, or fatal_only.");
      }
      const { rows, total, ...status } = await searchAccidents({
        make: args.make, model: args.model, state: args.state, year: args.year,
        fatalOnly: args.fatal_only, limit: args.limit, offset: args.offset,
      });
      const period = args.year ? String(args.year) : "2008 to the latest indexed source data";
      const end = args.offset + rows.length;
      const meta = {
        ...status, period, unit: "events", injuryCountUnit: "people per event",
        aircraftScope: "aircraft matching the filters", limit: args.limit, offset: args.offset,
        returnedCount: rows.length, total, nextOffset: rows.length && end < total ? end : undefined,
      };
      const summary = `${total.toLocaleString()} NTSB event(s) match in ${period}, showing ${rows.length} at offset ${args.offset} (newest first)`;
      if (!rows.length) return emptyResponse(summary, meta);
      return listResponse(summary, {
        items: rows.map(row => ({ ...brief(row), eventId: row.eventId, matchedAircraft: row.matchedAircraft })),
        total, meta,
      });
    },
  },
  {
    name: "ntsb_dataset_info",
    description:
      "Report the local NTSB dataset status: event-aircraft row count, NTSB source date, and when it was last indexed. Triggers the one-time download/index if not yet built.",
    annotations: { title: "NTSB: Dataset Info", readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    parameters: z.object({}),
    execute: async () => {
      const info = await datasetInfo();
      return recordResponse(
        `NTSB aviation: ${info.rowCount.toLocaleString()} event-aircraft records indexed locally (NTSB source dated ${info.sourceLastModified || "unknown"})`,
        info as unknown as Record<string, unknown>,
      );
    },
  },
];
