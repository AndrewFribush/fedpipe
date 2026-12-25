/**
 * EIA SDK — typed API client for the U.S. Energy Information Administration API v2.
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { queryEia } from "fedpipe/sdk/eia";
 *
 * Requires EIA_API_KEY env var — register at https://www.eia.gov/opendata/register.php
 */

import { createClient, qp } from "../../shared/client.js";

// ─── Client ──────────────────────────────────────────────────────────

const api = createClient({
  baseUrl: "https://api.eia.gov/v2",
  name: "eia",
  auth: {
    type: "query",
    envParams: { api_key: "EIA_API_KEY" },
  },
  rateLimit: { perSecond: 5, burst: 10 },
  cacheTtlMs: 60 * 60 * 1000, // 1 hour — EIA data updates infrequently
  checkError: (data) => (data as any)?.error ?? null,
});

// ─── Types ───────────────────────────────────────────────────────────

type EiaQueryParams = Record<string, string | number | string[] | undefined>;

/** Eia Response. */
export interface EiaResponse {
  response: {
    total: number;
    data: EiaObservation[];
    description?: string;
    dateFormat?: string;
    frequency?: string;
  };
  request?: Record<string, unknown>;
  coverage?: { start?: string; end?: string; frequency?: string; offset: number };
}

/** Eia Observation. */
export interface EiaObservation {
  period: string;
  value: number | string | null;
  units?: string;
  unit?: string;
  "series-description"?: string;
  seriesDescription?: string;
  series?: string;
  stateDescription?: string;
  stateid?: string;
  stateId?: string;
  sectorName?: string;
  sectorid?: string;
  msn?: string;
  process?: string;
  [key: string]: unknown;
}

/** Eia Route. */
export interface EiaRoute {
  path: string;
  description: string;
  frequency: string[];
  facets?: string[];
}

// ─── Reference data ──────────────────────────────────────────────────

/** EIA State Energy Data System (SEDS) MSN codes for state energy profiles. */
export const sedsMsnCodes = {
  TETCB: "Total energy consumption (trillion BTU)",
  TETCD: "Total energy consumption per capita",
  TEPRB: "Total energy production (trillion BTU)",
  ESTCB: "Electricity total consumption",
  CLTCB: "Coal consumption",
  NNTCB: "Natural gas consumption",
  PATCB: "Petroleum consumption (all products)",
  RETCB: "Renewable energy consumption",
  NUETB: "Nuclear energy consumption",
  ELISB: "Electricity interstate flow",
  TETXB: "Total energy expenditures",
} as const;

/** Routes. */
export const routes: EiaRoute[] = [
  { path: "/petroleum/pri/spt/data", description: "Petroleum spot prices (WTI, Brent)", frequency: ["daily", "weekly", "monthly", "annual"], facets: ["series"] },
  { path: "/petroleum/pri/gnd/data", description: "Retail gasoline and diesel prices", frequency: ["weekly", "monthly", "annual"], facets: ["series", "product", "duoarea"] },
  { path: "/petroleum/crd/crpdn/data", description: "Crude oil production", frequency: ["monthly", "annual"], facets: ["duoarea", "product"] },
  { path: "/petroleum/sum/snd/data", description: "Petroleum supply and disposition", frequency: ["weekly", "monthly", "annual"] },
  { path: "/petroleum/stoc/wstk/data", description: "Weekly petroleum stocks", frequency: ["weekly"], facets: ["product", "duoarea"] },
  { path: "/petroleum/move/imp/data", description: "Petroleum imports", frequency: ["monthly", "annual"], facets: ["product", "originCountry"] },
  { path: "/electricity/retail-sales/data", description: "Electricity retail sales, revenue, prices, customers", frequency: ["monthly", "annual"], facets: ["stateid", "sectorid"] },
  { path: "/electricity/electric-power-operational-data/data", description: "Power plant operational data", frequency: ["monthly", "annual"], facets: ["stateid", "sectorid", "fueltypeid"] },
  { path: "/electricity/state-electricity-profiles/emissions-by-state-by-fuel/data", description: "CO2 emissions by state and fuel", frequency: ["annual"], facets: ["stateid"] },
  { path: "/natural-gas/pri/sum/data", description: "Natural gas prices summary", frequency: ["monthly", "annual"], facets: ["process", "duoarea"] },
  { path: "/natural-gas/sum/snd/data", description: "Natural gas supply and disposition", frequency: ["monthly", "annual"] },
  { path: "/natural-gas/prod/sum/data", description: "Natural gas production", frequency: ["monthly", "annual"] },
  { path: "/coal/production/data", description: "Coal production", frequency: ["quarterly", "annual"] },
  { path: "/coal/consumption-and-quality/data", description: "Coal consumption", frequency: ["quarterly", "annual"] },
  { path: "/seds/data", description: "State energy profiles (SEDS)", frequency: ["annual"], facets: ["stateId", "msn"] },
  { path: "/total-energy/data", description: "Monthly Energy Review — total US energy overview", frequency: ["monthly", "annual"], facets: ["msn"] },
  { path: "/aeo/data", description: "Annual Energy Outlook projections", frequency: ["annual"] },
  { path: "/international/data", description: "International energy data", frequency: ["monthly", "annual"] },
  { path: "/nuclear/status-operable-units/data", description: "Nuclear power plant status", frequency: ["monthly"] },
];

// ─── Public API ──────────────────────────────────────────────────────

/**
 * Query the EIA API v2.
 * Uses bracket-style params: data[0], facets[series][], sort[0][column], etc.
 * String arrays produce repeated keys automatically via createClient.
 */
export async function queryEia(
  route: string,
  params: EiaQueryParams = {},
): Promise<EiaResponse> {
  const normalizedRoute = route.startsWith("/") ? route : `/${route}`;
  return api.get<EiaResponse>(normalizedRoute, params);
}

async function queryEnergyPage(route: string, params: EiaQueryParams): Promise<EiaResponse> {
  const offset = Number(params.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("EIA offset must be a nonnegative integer.");
  const data = await queryEia(route, params);
  const rawTotal: number | string | undefined = data?.response?.total;
  const total = typeof rawTotal === "string" && /^\d+$/.test(rawTotal) ? Number(rawTotal) : rawTotal;
  const rows = data?.response?.data;
  if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0 ||
      rows.length > Math.max(0, total - offset) || (rows.length === 0 && offset < total) ||
      rows.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error("EIA returned an incomplete or invalid observations response.");
  }
  return { ...data, response: { ...data.response, total }, coverage: {
    start: typeof params.start === "string" ? params.start : undefined,
    end: typeof params.end === "string" ? params.end : undefined,
    frequency: data.response.frequency ?? (typeof params.frequency === "string" ? params.frequency : undefined),
    offset,
  } };
}

function dateBounds(opts: { start?: string; end?: string }, frequency: string, yearsBack: number) {
  const year = new Date().getFullYear() - yearsBack;
  const defaultStart = frequency === "annual" ? String(year)
    : frequency === "daily" || frequency === "weekly" ? `${year}-01-01` : `${year}-01`;
  const start = opts.start ?? (opts.end === undefined ? defaultStart : undefined);
  const end = opts.end;
  const datePattern = /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/;
  if ([start, end].some(value => value !== undefined && (!datePattern.test(value) ||
      (value.length === 10 && new Date(value).toISOString().slice(0, 10) !== value)))) {
    throw new Error("EIA dates must use YYYY, YYYY-MM, or YYYY-MM-DD.");
  }
  if (start && end && start > end && !start.startsWith(`${end}-`)) {
    throw new Error("EIA start must be on or before end.");
  }
  return { start, end };
}

/** Get petroleum data (spot prices, gasoline, diesel). */
export async function getPetroleum(opts: {
  product?: string;
  frequency?: string;
  start?: string;
  end?: string;
  length?: number;
  offset?: number;
} = {}): Promise<EiaResponse> {
  // route + spot/retail series for each friendly product name. Spot-price
  // (spt) series ids: RWTC = Cushing WTI, RBRTE = Europe Brent.
  const productMap: Record<string, { route: string; facet?: [string, string] }> = {
    crude: { route: "/petroleum/pri/spt/data", facet: ["series", "RWTC"] },
    wti: { route: "/petroleum/pri/spt/data", facet: ["series", "RWTC"] },
    brent: { route: "/petroleum/pri/spt/data", facet: ["series", "RBRTE"] },
    gasoline: { route: "/petroleum/pri/gnd/data", facet: ["series", "EMM_EPMRU_PTE_NUS_DPG"] },
    diesel: { route: "/petroleum/pri/gnd/data", facet: ["series", "EMD_EPD2D_PTE_NUS_DPG"] },
    jet: { route: "/petroleum/pri/spt/data", facet: ["series", "EER_EPJK_PF4_RGC_DPG"] },
    propane: { route: "/petroleum/pri/spt/data", facet: ["series", "EER_EPLLPA_PF4_Y44MB_DPG"] },
    heating_oil: { route: "/petroleum/pri/spt/data", facet: ["series", "EER_EPD2F_PF4_Y35NY_DPG"] },
    all: { route: "/petroleum/pri/spt/data" },
  };

  const product = opts.product ?? "crude";
  const prod = product.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const series = product.trim().toUpperCase();
  const entry = (Object.hasOwn(productMap, prod) ? productMap[prod] : undefined)
    ?? Object.values(productMap).find(item => item.facet?.[1] === series)
    ?? (/^EER_[A-Z0-9]+(?:_[A-Z0-9]+){2,}$/.test(series)
      ? { route: "/petroleum/pri/spt/data", facet: ["series", series] } : undefined);
  if (!entry) throw new Error(`Unknown petroleum product "${product}". Use a listed product or a petroleum series ID.`);
  const route = entry.route;

  const params = qp({
    frequency: opts.frequency || "monthly",
    "data[0]": "value",
    ...dateBounds(opts, opts.frequency || "monthly", 2),
    "sort[0][column]": "period",
    "sort[0][direction]": "desc",
    length: opts.length,
    offset: opts.offset,
  });

  if (entry.facet) params[`facets[${entry.facet[0]}][]`] = entry.facet[1];

  return queryEnergyPage(route, params);
}

/** Get electricity data (retail sales, prices, etc.). */
export async function getElectricity(opts: {
  state?: string;
  sector?: string;
  dataType?: string;
  fuelType?: string;
  frequency?: string;
  start?: string;
  end?: string;
  length?: number;
  offset?: number;
} = {}): Promise<EiaResponse> {
  // "generation" lives on the operational-data route (facets: location,
  // fueltypeid); price/revenue/sales/customers on retail-sales (stateid).
  const generation = opts.dataType === "generation";
  const params = qp({
    frequency: opts.frequency || "monthly",
    "data[0]": generation ? "generation" : (opts.dataType || "price"),
    ...dateBounds(opts, opts.frequency || "monthly", 2),
    "sort[0][column]": "period",
    "sort[0][direction]": "desc",
    length: opts.length,
    offset: opts.offset,
    [generation ? "facets[location][]" : "facets[stateid][]"]: opts.state?.toUpperCase(),
    "facets[sectorid][]": generation ? (opts.sector ?? "98") : opts.sector?.toUpperCase(), // 98 = electric power total
    "facets[fueltypeid][]": generation ? opts.fuelType?.toUpperCase() : undefined,
  });

  return queryEnergyPage(generation ? "/electricity/electric-power-operational-data/data" : "/electricity/retail-sales/data", params);
}

/** Get natural gas prices. */

// Friendly name → natural-gas price process code (facet values are codes
// like PRS, not words — "RESIDENTIAL" matches nothing).
export const GAS_PROCESS: Readonly<Record<string, string>> = {
  residential: "PRS", commercial: "PCS", industrial: "PIN",
  citygate: "PG1", city_gate: "PG1", electric: "PEU", electric_power: "PEU",
  wellhead: "FWA", imports: "PM0", exports: "PEX", lng_imports: "PML", lng_exports: "PNG",
};

export async function getNaturalGas(opts: {
  process?: string;
  frequency?: string;
  start?: string;
  end?: string;
  length?: number;
  offset?: number;
} = {}): Promise<EiaResponse> {
  const process = opts.process?.trim().toLowerCase();
  const params = qp({
    frequency: opts.frequency || "monthly",
    "data[0]": "value",
    ...dateBounds(opts, opts.frequency || "monthly", 2),
    "sort[0][column]": "period",
    "sort[0][direction]": "desc",
    length: opts.length,
    offset: opts.offset,
    "facets[process][]": process ? (Object.hasOwn(GAS_PROCESS, process) ? GAS_PROCESS[process] : process.toUpperCase()) : undefined,
  });

  return queryEnergyPage("/natural-gas/pri/sum/data", params);
}

/** Get state energy profile data (SEDS). */
export async function getStateEnergy(opts: {
  state?: string;
  msn?: string;
  start?: string;
  end?: string;
  length?: number;
  offset?: number;
} = {}): Promise<EiaResponse> {
  const params = qp({
    frequency: "annual",
    "data[0]": "value",
    ...dateBounds(opts, "annual", 5),
    "sort[0][column]": "period",
    "sort[0][direction]": "desc",
    length: opts.length,
    offset: opts.offset,
    "facets[stateId][]": opts.state?.toUpperCase(),
    "facets[seriesId][]": (opts.msn || "TETCB").toUpperCase(),
  });

  return queryEnergyPage("/seds/data", params);
}

/** Get total energy overview. */
export async function getTotalEnergy(opts: {
  msn?: string;
  frequency?: string;
  start?: string;
  end?: string;
  length?: number;
  offset?: number;
} = {}): Promise<EiaResponse> {
  const params = qp({
    frequency: opts.frequency || "monthly",
    "data[0]": "value",
    ...dateBounds(opts, opts.frequency || "monthly", 2),
    "sort[0][column]": "period",
    "sort[0][direction]": "desc",
    length: opts.length,
    offset: opts.offset,
    "facets[msn][]": opts.msn?.toUpperCase(),
  });

  return queryEnergyPage("/total-energy/data", params);
}

/** Clear cached responses. */
export function clearCache(): void {
  api.clearCache();
}
