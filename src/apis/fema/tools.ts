/**
 * fema MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  getDisasterDeclarations,
  getHousingAssistance,
  getPublicAssistance,
  getFemaRegions,
  queryDataset,
} from "./sdk.js";
import { tableResponse, listResponse, emptyResponse } from "../../shared/response.js";

async function pageResponse(
  unit: string, skip: number, top: number, read: (skip: number, top: number) => Promise<unknown[]>,
  scope: Record<string, unknown>,
) {
  const rows = await read(skip, top);
  const nextSkip = skip + rows.length;
  const hasMore = rows.length > 0 && (await read(nextSkip, 1)).length > 0;
  return tableResponse(
    rows.length ? `OpenFEMA returned ${rows.length} ${unit} on this page.${hasMore ? " More matching rows are available." : ""}`
      : `No ${unit} on this OpenFEMA page.`,
    { rows: rows as Record<string, unknown>[], meta: {
      ...scope, unit, skip, requestedPageSize: top, returned: rows.length, totalScope: "page", sourceStatus: "ok",
      hasMore, nextSkip: hasMore ? nextSkip : undefined,
    } },
  );
}

export const tools: Tool<any, any>[] = [
  {
    name: "fema_disaster_declarations",
    description:
      "Search FEMA disaster declarations (since 1953). Filter by state, year, incident type, or declaration type. Returns disaster name, type, affected area, programs declared.",
    annotations: { title: "FEMA: Disaster Declarations", readOnlyHint: true },
    parameters: z.object({
      state: z.string().max(2).optional().describe("Two-letter state code (e.g. TX, FL, CA)"),
      year: z.number().optional().describe("Filter by year of declaration"),
      incident_type: z.string().optional().describe("Incident type: Hurricane, Flood, Fire, Severe Storm(s), Tornado, Earthquake, Snow, Biological"),
      declaration_type: z.string().optional().describe("DR=Major Disaster, EM=Emergency, FM=Fire Management"),
      top: z.number().int().min(1).default(50).describe("Max results (default 50)"),
      skip: z.number().int().nonnegative().optional().describe("Number of records to skip for pagination"),
    }),
    execute: async (args) => {
      return pageResponse("disaster declaration rows", args.skip ?? 0, args.top,
        (skip, top) => getDisasterDeclarations({
          state: args.state, year: args.year, incidentType: args.incident_type, declarationType: args.declaration_type, top, skip,
        }), { declarationYear: args.year, period: args.year ? String(args.year) : "all available declaration dates" });
    },
  },
  {
    name: "fema_housing_assistance",
    description:
      "Get FEMA Individual Housing Program (IHP) assistance data for homeowners. Shows approved assistance amounts, inspections, and damage by county/zip for a disaster.",
    annotations: { title: "FEMA: Housing Assistance", readOnlyHint: true },
    parameters: z.object({
      disaster_number: z.number().optional().describe("FEMA disaster number (from disaster declarations)"),
      state: z.string().max(2).optional().describe("Two-letter state code"),
      county: z.string().optional().describe("County name"),
      top: z.number().int().min(1).default(50).describe("Max results (default 50)"),
      skip: z.number().int().nonnegative().optional().describe("Number of records to skip"),
    }),
    execute: async (args) => {
      return pageResponse("homeowner housing assistance records", args.skip ?? 0, args.top,
        (skip, top) => getHousingAssistance({ disasterNumber: args.disaster_number, state: args.state, county: args.county, top, skip }),
        { disasterNumber: args.disaster_number, period: "all available dates for the selected records", amountUnit: "USD" });
    },
  },
  {
    name: "fema_public_assistance",
    description:
      "Get FEMA Public Assistance (PA) grant awards. Shows project-level grants to state/local/tribal governments and nonprofits for debris removal, emergency work, and permanent repair.",
    annotations: { title: "FEMA: Public Assistance", readOnlyHint: true },
    parameters: z.object({
      disaster_number: z.number().optional().describe("FEMA disaster number"),
      state: z.string().max(2).optional().describe("Two-letter state code"),
      top: z.number().int().min(1).default(50).describe("Max results (default 50)"),
      skip: z.number().int().nonnegative().optional().describe("Number of records to skip"),
    }),
    execute: async (args) => {
      return pageResponse("public assistance grant award activities", args.skip ?? 0, args.top,
        (skip, top) => getPublicAssistance({ disasterNumber: args.disaster_number, state: args.state, top, skip }),
        { disasterNumber: args.disaster_number, period: "all available obligation dates for the selected records", amountUnit: "USD" });
    },
  },
  {
    name: "fema_regions",
    description: "Get FEMA region boundaries and associated states. 10 FEMA regions cover all U.S. states and territories.",
    annotations: { title: "FEMA: Regions", readOnlyHint: true },
    parameters: z.object({}),
    execute: async () => {
      const data = await getFemaRegions();
      if (!data.length) return emptyResponse("No FEMA region data found.");
      return listResponse(`${data.length} FEMA region(s)`, { items: data as Record<string, unknown>[], total: data.length });
    },
  },
  {
    name: "fema_query",
    description:
      "General-purpose query against OpenFEMA datasets using their alias or an optional version prefix on a raw endpoint. Use this for NFIP flood insurance claims/policies, hazard mitigation grants, mission assignments, IHP registrations, etc. Supports OData $filter syntax.",
    annotations: { title: "FEMA: Query", readOnlyHint: true },
    parameters: z.object({
      dataset: z
        .string()
        .describe(
          "Dataset key (disaster_declarations, housing_owners, housing_renters, public_assistance, nfip_claims, nfip_policies, hazard_mitigation, mission_assignments, fema_regions, registrations) or raw endpoint name"
        ),
      filter: z.string().optional().describe("OData $filter expression (e.g. \"state eq 'TX' and yearOfLoss eq '2017'\")"),
      select: z.string().optional().describe("Comma-separated fields to return (OData $select)"),
      order_by: z.string().optional().describe("OData $orderby expression (e.g. 'dateOfLoss desc')"),
      top: z.number().int().min(1).default(50).describe("Max results (default 50)"),
      skip: z.number().int().nonnegative().optional().describe("Offset for pagination"),
    }),
    execute: async (args) => {
      return pageResponse("dataset records", args.skip ?? 0, args.top,
        (skip, top) => queryDataset({
          dataset: args.dataset, filter: args.filter, select: args.select, orderBy: args.order_by, top, skip,
        }), { dataset: args.dataset, period: args.filter ? "dates defined by the supplied filter" : "all available dates",
          filter: args.filter, selectedFields: args.select });
    },
  },
];
