/**
 * NHTSA SDK — typed API client for vehicle recalls, complaints, safety ratings,
 * VIN decoding, and car seat inspection stations.
 *
 * Standalone — no MCP server required. Usage:
 *
 *   import { getRecalls, getComplaints, decodeVin } from "fedpipe/sdk/nhtsa";
 *
 * No API key required.
 * Docs: https://www.nhtsa.gov/nhtsa-datasets-and-apis
 */

import { createClient } from "../../shared/client.js";

// ─── Clients ─────────────────────────────────────────────────────────

const api = createClient({
  baseUrl: "https://api.nhtsa.gov",
  name: "nhtsa",
  rateLimit: { perSecond: 5, burst: 10 },
  cacheTtlMs: 60 * 60 * 1000,
});

const vpicApi = createClient({
  baseUrl: "https://vpic.nhtsa.dot.gov/api",
  name: "nhtsa-vpic",
  rateLimit: { perSecond: 5, burst: 10 },
  cacheTtlMs: 24 * 60 * 60 * 1000,
});

// ─── Types ───────────────────────────────────────────────────────────

/** Standard NHTSA API response wrapper. */
interface NhtsaResponse<T> { Count?: number; count?: number; Message?: string; message?: string; results?: T[]; Results?: T[] }

/** Extract results from either `results` or `Results` field. */
function extractResults<T>(res: NhtsaResponse<T>): T[] { return res?.results ?? res?.Results ?? []; }

function requireVehicleResults<T>(res: NhtsaResponse<T>): T[] {
  const results = res?.results ?? res?.Results;
  if (!Array.isArray(results) || (!results.length && (res.count ?? res.Count ?? 0) > 0)) {
    throw new Error("NHTSA: unexpected response without vehicle records");
  }
  return results;
}

/** Recall record. */
export interface Recall {
  Manufacturer?: string;
  NHTSACampaignNumber?: string;
  parkIt?: boolean;
  parkOutSide?: boolean;
  ReportReceivedDate?: string;
  Component?: string;
  Summary?: string;
  Consequence?: string;
  Remedy?: string;
  Notes?: string;
  ModelYear?: string;
  Make?: string;
  Model?: string;
  NHTSAActionNumber?: string;
  [key: string]: unknown;
}

/** Complaint record. */
export interface Complaint {
  odiNumber?: number;
  manufacturer?: string;
  crash?: boolean;
  fire?: boolean;
  numberOfInjuries?: number;
  numberOfDeaths?: number;
  dateOfIncident?: string;
  dateComplaintFiled?: string;
  vin?: string;
  components?: string;
  summary?: string;
  products?: { type?: string; productYear?: string; productMake?: string; productModel?: string; manufacturer?: string }[];
  [key: string]: unknown;
}

/** VIN decode result. */
export interface VinResult {
  Make?: string; Model?: string; ModelYear?: string; Manufacturer?: string;
  VehicleType?: string; BodyClass?: string; DriveType?: string;
  FuelTypePrimary?: string; EngineModel?: string; EngineCylinders?: string;
  DisplacementL?: string; TransmissionStyle?: string;
  PlantCity?: string; PlantCountry?: string;
  ErrorCode?: string; ErrorText?: string;
  [key: string]: unknown;
}

/** Safety rating vehicle variant. */
export interface SafetyRatingVehicle {
  VehicleId?: number; VehicleDescription?: string;
  ModelYear?: number; Make?: string; Model?: string;
  [key: string]: unknown;
}

/** Safety rating detail. */
export interface SafetyRating {
  VehicleId?: number; VehicleDescription?: string;
  OverallRating?: string; OverallFrontCrashRating?: string;
  FrontCrashDriversideRating?: string; FrontCrashPassengersideRating?: string;
  OverallSideCrashRating?: string; SideCrashDriversideRating?: string;
  SideCrashPassengersideRating?: string; RolloverRating?: string;
  RolloverPossibility?: number; ComplaintsCount?: number;
  RecallsCount?: number; InvestigationCount?: number;
  NHTSAElectronicStabilityControl?: string;
  NHTSAForwardCollisionWarning?: string;
  NHTSALaneDepartureWarning?: string;
  [key: string]: unknown;
}

/** Car seat inspection station. */
export interface CssiStation {
  Organization?: string; AddressLine1?: string; AddressLine2?: string | null;
  City?: string; State?: string; Zip?: string; Phone1?: string | null; Email?: string | null;
  ContactFirstName?: string | null; ContactLastName?: string | null;
  LocationLatitude?: number | null; LocationLongitude?: number | null;
  CPSWeekEventFlag?: string; MobileStationFlag?: string; CountiesServed?: string | null;
  LastUpdatedDate?: string;
  [key: string]: unknown;
}

/** Product listing (model year, make, or model). */
export interface ProductItem {
  modelYear?: number; make?: string; model?: string;
  [key: string]: unknown;
}

// ═══════════════════════════════════════════════════════════════════════
// RECALLS
// ═══════════════════════════════════════════════════════════════════════

interface VehicleQuery {
  make: string;
  model: string;
  modelYear: number;
}

interface VehicleSearch<T> {
  records: T[];
  resolvedVehicle: VehicleQuery;
}

/** Look up registry spelling for an empty reply or a rejected vehicle query. */
async function withModelResolution<T>(
  opts: VehicleQuery,
  issueType: "r" | "c",
  query: (model: string) => Promise<T[]>,
): Promise<VehicleSearch<T>> {
  const model = opts.model.trim();
  if (!model) throw new Error("model is required. Use nhtsa_models to list models for a make/year.");
  let rejected: Error | undefined;
  try {
    const records = await query(model);
    if (records.length) return { records, resolvedVehicle: { ...opts, model } };
  } catch (error) {
    // Only a rejected vehicle filter can be corrected by resolving the model.
    if (!(error instanceof Error) || !/^nhtsa: HTTP 400(?:$| )/.test(error.message)) throw error;
    rejected = error;
  }

  const models = await getProductModels({ modelYear: opts.modelYear, make: opts.make, issueType });
  const byModel = new Map<string, ProductItem>();
  for (const candidate of models) {
    if (candidate.model?.trim()) byModel.set(candidate.model.trim().toUpperCase(), candidate);
  }
  const want = model.toUpperCase();
  const exact = byModel.get(want);
  const tokens = (value: string) => value.split(/[^A-Z0-9]+/).filter(Boolean).join(" ");
  const candidates = [...byModel.entries()].filter(([name]) =>
    ` ${tokens(name)} `.includes(` ${tokens(want)} `));
  if (!exact && candidates.length > 1) {
    const names = candidates.map(([, candidate]) => candidate.model).sort();
    throw new Error(`Ambiguous ${opts.modelYear} ${opts.make} model "${model}". Select one: ${names.join(", ")}.`);
  }
  const match = exact ?? candidates[0]?.[1];
  if (!match?.model) {
    if (rejected) throw rejected;
    if (!byModel.size) return { records: [], resolvedVehicle: { ...opts, model } };
    throw new Error(`No ${opts.modelYear} ${opts.make} model matches "${model}". Registered models: ${[...byModel.keys()].sort().join(", ")}.`);
  }

  const resolvedVehicle = { ...opts, make: match.make ?? opts.make, model: match.model };
  if (exact && !rejected) return { records: [], resolvedVehicle };
  if (rejected && match.model === model) throw rejected;
  return { records: await query(match.model), resolvedVehicle };
}

/** Search vehicle recalls and identify the make, model and model year used. */
export async function searchVehicleRecalls(opts: VehicleQuery): Promise<VehicleSearch<Recall>> {
  return withModelResolution(opts, "r", async model => {
    const res = await api.get<NhtsaResponse<Recall>>("/recalls/recallsByVehicle", {
      make: opts.make, model, modelYear: String(opts.modelYear),
    });
    return requireVehicleResults(res);
  });
}

/** Search vehicle recalls by make, model and model year. */
export async function getRecalls(opts: VehicleQuery): Promise<Recall[]> {
  return (await searchVehicleRecalls(opts)).records;
}

/**
 * Get recall details by NHTSA campaign number.
 *
 * Example:
 *   await getRecallByCampaign("23V838000");
 */
export async function getRecallByCampaign(campaignNumber: string): Promise<Recall[]> {
  const res = await api.get<NhtsaResponse<Recall>>("/recalls/campaignNumber", { campaignNumber });
  return requireVehicleResults(res);
}

// ═══════════════════════════════════════════════════════════════════════
// COMPLAINTS
// ═══════════════════════════════════════════════════════════════════════

/** Search vehicle complaints and identify the make, model and model year used. */
export async function searchVehicleComplaints(opts: VehicleQuery): Promise<VehicleSearch<Complaint>> {
  return withModelResolution(opts, "c", async model => {
    const res = await api.get<NhtsaResponse<Complaint>>("/complaints/complaintsByVehicle", {
      make: opts.make, model, modelYear: String(opts.modelYear),
    });
    return requireVehicleResults(res);
  });
}

/** Search vehicle complaints by make, model and model year. */
export async function getComplaints(opts: VehicleQuery): Promise<Complaint[]> {
  return (await searchVehicleComplaints(opts)).records;
}

/**
 * Get complaint details by ODI number.
 *
 * Example:
 *   await getComplaintByOdi(11184030);
 */
export async function getComplaintByOdi(odiNumber: number): Promise<Complaint | null> {
  const res = await api.get<NhtsaResponse<Complaint>>("/complaints/odinumber", { odinumber: String(odiNumber) });
  return extractResults(res)[0] ?? null;
}

// ═══════════════════════════════════════════════════════════════════════
// PRODUCT BROWSING (model years, makes, models)
// ═══════════════════════════════════════════════════════════════════════

/**
 * List available model years that have recalls or complaints.
 * issueType: 'r' for recalls, 'c' for complaints.
 *
 * Example:
 *   await getProductModelYears("r"); // years with recalls
 *   await getProductModelYears("c"); // years with complaints
 */
export async function getProductModelYears(issueType: "r" | "c"): Promise<ProductItem[]> {
  const res = await api.get<NhtsaResponse<ProductItem>>("/products/vehicle/modelYears", { issueType });
  return extractResults(res);
}

/**
 * List makes for a model year that have recalls or complaints.
 *
 * Example:
 *   await getProductMakes({ modelYear: 2024, issueType: "r" });
 */
export async function getProductMakes(opts: {
  modelYear: number;
  issueType: "r" | "c";
}): Promise<ProductItem[]> {
  const res = await api.get<NhtsaResponse<ProductItem>>("/products/vehicle/makes", {
    modelYear: String(opts.modelYear), issueType: opts.issueType,
  });
  return extractResults(res);
}

/**
 * List models for a make and year that have recalls or complaints.
 *
 * Example:
 *   await getProductModels({ modelYear: 2024, make: "tesla", issueType: "r" });
 */
export async function getProductModels(opts: {
  modelYear: number;
  make: string;
  issueType: "r" | "c";
}): Promise<ProductItem[]> {
  const res = await api.get<NhtsaResponse<ProductItem>>("/products/vehicle/models", {
    modelYear: String(opts.modelYear), make: opts.make, issueType: opts.issueType,
  });
  return extractResults(res);
}

// ═══════════════════════════════════════════════════════════════════════
// VIN DECODE
// ═══════════════════════════════════════════════════════════════════════

/**
 * Decode a VIN to get vehicle specifications.
 *
 * Example:
 *   await decodeVin("1HGCM82633A123456");
 */
export async function decodeVin(vin: string): Promise<VinResult> {
  const res = await vpicApi.get<{ Results?: VinResult[] }>(`/vehicles/DecodeVinValues/${encodeURIComponent(vin)}`, { format: "json" });
  return res?.Results?.[0] ?? {};
}

/**
 * Get all vehicle makes from the vPIC database.
 */
export async function getAllMakes(): Promise<Array<{ Make_ID: number; Make_Name: string }>> {
  const res = await vpicApi.get<{ Results?: Array<{ Make_ID: number; Make_Name: string }> }>("/vehicles/GetAllMakes", { format: "json" });
  return res?.Results ?? [];
}

/**
 * Get models for a specific make and optional year.
 */
export async function getModelsForMake(opts: {
  make: string;
  modelYear?: number;
}): Promise<Array<{ Make_ID: number; Make_Name: string; Model_ID: number; Model_Name: string }>> {
  const path = opts.modelYear
    ? `/vehicles/GetModelsForMakeYear/make/${encodeURIComponent(opts.make)}/modelyear/${opts.modelYear}`
    : `/vehicles/GetModelsForMake/${encodeURIComponent(opts.make)}`;
  const res = await vpicApi.get<{ Results?: Array<{ Make_ID: number; Make_Name: string; Model_ID: number; Model_Name: string }> }>(path, { format: "json" });
  return res?.Results ?? [];
}

// ═══════════════════════════════════════════════════════════════════════
// SAFETY RATINGS (NCAP 5-Star)
// ═══════════════════════════════════════════════════════════════════════

/**
 * Browse safety ratings — list model years, makes for a year, models for make+year,
 * or vehicle variants for make+model+year.
 *
 * Example:
 *   await getSafetyRatingVehicles({ modelYear: 2024, make: "Tesla", model: "Model 3" });
 */
export async function getSafetyRatingVehicles(opts: {
  make: string;
  model: string;
  modelYear: number;
}): Promise<SafetyRatingVehicle[]> {
  const res = await api.get<NhtsaResponse<SafetyRatingVehicle>>(
    `/SafetyRatings/modelyear/${opts.modelYear}/make/${encodeURIComponent(opts.make)}/model/${encodeURIComponent(opts.model)}`,
  );
  return extractResults(res);
}

/**
 * Get detailed safety ratings for a vehicle by VehicleId.
 *
 * Example:
 *   await getSafetyRatingDetail(19950);
 */
export async function getSafetyRatingDetail(vehicleId: number): Promise<SafetyRating | null> {
  const res = await api.get<NhtsaResponse<SafetyRating>>(`/SafetyRatings/VehicleId/${vehicleId}`);
  return extractResults(res)[0] ?? null;
}

// ═══════════════════════════════════════════════════════════════════════
// CAR SEAT INSPECTION STATIONS
// ═══════════════════════════════════════════════════════════════════════

/**
 * Find car seat inspection stations by ZIP code, state, or geo coordinates.
 *
 * Example:
 *   await getCarSeatStations({ state: "CA" });
 *   await getCarSeatStations({ zip: "90210" });
 *   await getCarSeatStations({ lat: 30.1783, long: -96.3911, miles: 50 });
 */
export async function getCarSeatStations(opts: {
  zip?: string;
  state?: string;
  lat?: number;
  long?: number;
  miles?: number;
}): Promise<CssiStation[]> {
  let path: string;
  if (opts.zip) {
    path = `/CSSIStation/zip/${opts.zip}`;
  } else if (opts.state) {
    path = `/CSSIStation/state/${opts.state.toUpperCase()}`;
  } else if (opts.lat != null && opts.long != null) {
    const res = await api.get<NhtsaResponse<CssiStation>>("/CSSIStation", {
      lat: String(opts.lat), long: String(opts.long), miles: String(opts.miles ?? 25),
    });
    return extractResults(res);
  } else {
    throw new Error("Provide zip, state, or lat+long");
  }
  const res = await api.get<NhtsaResponse<CssiStation>>(path);
  return extractResults(res);
}

/** Clear both NHTSA caches. */
export function clearCache(): void {
  api.clearCache();
  vpicApi.clearCache();
}
