/**
 * Space Weather SDK — solar and geomagnetic activity from two open, keyless
 * upstreams:
 *
 *   - NOAA SWPC (services.swpc.noaa.gov): the U.S. Space Weather Prediction
 *     Center. Monthly solar-cycle indices (international sunspot number + F10.7
 *     cm radio flux) back to 1749, the recent planetary K-index, and the
 *     current NOAA G/S/R storm scales.
 *   - GFZ Potsdam (kp.gfz.de): the official IAGA geomagnetic index archive —
 *     Kp (3-hourly) and Ap (daily) since 1932, via its date-ranged JSON
 *     webservice. This is the canonical source NOAA, NASA, and ESA all cite
 *     for the long geomagnetic record.
 *
 * Standalone — no MCP or Zod required:
 *   import { getSolarCycle, getGeomagnetic, getCurrentConditions } from "fedpipe/sdk/space-weather";
 *
 *   const storms = await getGeomagnetic({ start: "2003-10", end: "2003-11", minValue: 100 });
 *   // → the Halloween 2003 severe-storm days (Ap peaked at 204 on Oct 29)
 *
 * Keyless: both SWPC and GFZ serve open data with no signup.
 */

import { createClient } from "../../shared/client.js";

// ─── Clients ─────────────────────────────────────────────────────────

const swpc = createClient({
  baseUrl: "https://services.swpc.noaa.gov",
  name: "space-weather-swpc",
  cacheTtlMs: 60 * 60 * 1000, // 1h — SWPC products refresh roughly hourly
});

const gfz = createClient({
  baseUrl: "https://kp.gfz.de",
  name: "space-weather-gfz",
  cacheTtlMs: 24 * 60 * 60 * 1000, // 1d — the geomagnetic archive is stable
});

// ─── Types ───────────────────────────────────────────────────────────

/** One month of solar-cycle activity. */
export interface SolarCyclePoint {
  /** YYYY-MM */
  period: string;
  /** International sunspot number (SSN). */
  ssn: number | null;
  /** F10.7 cm solar radio flux (sfu); carried from 2004 in this SWPC series. */
  f107: number | null;
  /** 13-month smoothed SSN (cycle trend); null until enough surrounding months exist. */
  smoothed_ssn: number | null;
  /** 13-month smoothed F10.7. */
  smoothed_f107: number | null;
}

/** One geomagnetic-index observation (daily Ap, or 3-hourly Kp). */
export interface GeomagneticPoint {
  /** ISO date (daily Ap) or datetime (3-hourly Kp). */
  time: string;
  value: number | null;
}

/** Current space-weather snapshot. */
export interface CurrentConditions {
  observedAt: string;
  /** Most recent planetary Kp (0–9). */
  kpNow: number | null;
  /** Peak observed Kp in the 24 hours ending at kpWindowEnd. */
  kpMax24h: number | null;
  kpWindowStart?: string;
  kpWindowEnd?: string;
  kpWindowObservations?: number;
  recentKpTruncated?: boolean;
  /** NOAA G-scale (geomagnetic storm), e.g. "0 (none)".."5 (extreme)". */
  gScale: string;
  /** NOAA S-scale (solar radiation storm). */
  solarRadiation: string;
  /** NOAA R-scale (radio blackout). */
  radioBlackout: string;
  /** Recent 3-hourly Kp points (last ~2 days). */
  recent: GeomagneticPoint[];
}

// ─── Reference ───────────────────────────────────────────────────────

/** Daily-Ap storm severity bands, aligned to the NOAA G-scale. */
export const AP_STORM_SCALE = {
  quiet: "< 30",
  G1_minor: "30–50",
  G2_G3_moderate_strong: "50–100",
  G4_severe: "100–200",
  G5_extreme: "200+",
} as const;

// ─── Helpers ─────────────────────────────────────────────────────────

function clean(value: unknown): number | null {
  const number = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** Normalize a YYYY / YYYY-MM bound for month-string comparison. */
function normMonth(v: string, isEnd: boolean): string {
  const s = String(v).trim();
  if (/^\d{4}$/.test(s)) return `${s}-${isEnd ? "12" : "01"}`;
  return s.slice(0, 7);
}

/** Normalize a YYYY / YYYY-MM / YYYY-MM-DD bound to an ISO instant for GFZ. */
function toISO(v: string, isEnd: boolean): string {
  const s = String(v).trim();
  if (s.includes("T")) {
    // GFZ accepts UTC timestamps to whole seconds, not JavaScript's fractional
    // seconds. Keep a supplied instant instead of appending another time to it.
    return new Date(s).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  if (/^\d{4}$/.test(s)) return `${s}-${isEnd ? "12-31T23:59:59Z" : "01-01T00:00:00Z"}`;
  if (/^\d{4}-\d{2}$/.test(s)) {
    if (!isEnd) return `${s}-01T00:00:00Z`;
    // last day of the month
    const [y, m] = s.split("-").map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return `${s}-${String(last).padStart(2, "0")}T23:59:59Z`;
  }
  return `${s}T${isEnd ? "23:59:59Z" : "00:00:00Z"}`;
}

function yearsAgo(n: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - n);
  return d.toISOString();
}

// ─── Public API ──────────────────────────────────────────────────────

/**
 * Monthly solar-cycle activity — international sunspot number and F10.7 flux.
 * Source: NOAA SWPC observed solar-cycle indices (since 1749).
 * Defaults to the last 45 years (~4 solar cycles) when no range is given.
 */
export async function getSolarCycle(
  opts: { start?: string; end?: string } = {},
): Promise<SolarCyclePoint[]> {
  const raw = await swpc.get<Array<Record<string, unknown>>>(
    "/json/solar-cycle/observed-solar-cycle-indices.json",
  );
  const start = normMonth(opts.start ?? `${new Date().getUTCFullYear() - 45}`, false);
  const end = normMonth(opts.end ?? "9999-12", true);
  const out: SolarCyclePoint[] = [];
  for (const r of raw) {
    const period = String(r["time-tag"]);
    if (period < start || period > end) continue;
    out.push({
      period,
      ssn: clean(r.ssn),
      f107: clean(r["f10.7"]),
      smoothed_ssn: clean(r.smoothed_ssn),
      smoothed_f107: clean(r["smoothed_f10.7"]),
    });
  }
  return out;
}

export interface GeomagneticOptions {
  start?: string;
  end?: string;
  index?: "Ap" | "Kp";
  frequency?: "daily" | "monthly";
  minValue?: number;
}

/**
 * Geomagnetic index over time — Ap (daily) or Kp (3-hourly).
 * Source: GFZ Potsdam IAGA archive (since 1932).
 *
 * - `index`: "Ap" (daily, default) or "Kp" (3-hourly planetary K, 0–9).
 * - `frequency`: for Ap, "daily" (default) or "monthly" mean. (Kp stays 3-hourly.)
 * - `minValue`: return only observations at/above this value — a storm filter.
 *
 * Defaults to the last 12 months when no range is given.
 */
export async function getGeomagnetic(opts: GeomagneticOptions = {}): Promise<{ points: GeomagneticPoint[]; index: string; frequency: string }> {
  const { points, index, frequency } = await getGeomagneticCoverage(opts);
  return { points, index, frequency };
}

/** Return the observations and coverage before applying a threshold. */
export async function getGeomagneticCoverage(opts: GeomagneticOptions = {}) {
  const index = opts.index === "Kp" ? "Kp" : "Ap";
  const start = toISO(opts.start ?? yearsAgo(1), false);
  const end = toISO(opts.end ?? new Date().toISOString().slice(0, 10), true);

  const raw = await gfz.get<Record<string, unknown>>("/app/json/", { start, end, index });
  const times = raw?.datetime;
  const values = raw?.[index];
  if (!Array.isArray(times) || !Array.isArray(values) || times.length !== values.length ||
      times.some(time => typeof time !== "string" || !Number.isFinite(Date.parse(time)))) {
    throw new Error("GFZ returned an invalid geomagnetic observation series.");
  }

  let points: GeomagneticPoint[] = times.map((time, i) => ({ time, value: clean(values[i]) }));
  const missingObservations = points.filter(point => point.value === null).length;

  let frequency = index === "Kp" ? "3-hourly" : "daily";
  if (index === "Ap" && opts.frequency === "monthly") {
    points = toMonthlyMean(points);
    frequency = "monthly";
  }
  const usableObservations = points.filter(point => point.value !== null).length;
  const minValue = opts.minValue;
  if (minValue != null) points = points.filter(p => p.value !== null && p.value >= minValue);
  return { points, index, frequency, start, end, missingObservations, usableObservations };
}

/** Aggregate daily points to monthly means (YYYY-MM). */
function toMonthlyMean(points: GeomagneticPoint[]): GeomagneticPoint[] {
  const buckets = new Map<string, number[]>();
  for (const p of points) {
    if (p.value == null) continue;
    const ym = p.time.slice(0, 7);
    let bucket = buckets.get(ym);
    if (!bucket) buckets.set(ym, (bucket = []));
    bucket.push(p.value);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ym, vs]) => ({
      time: ym,
      value: Math.round((vs.reduce((s, v) => s + v, 0) / vs.length) * 10) / 10,
    }));
}

function kpUtc(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) return NaN;
  const stamp = value.replace(" ", "T");
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(stamp) ? stamp : `${stamp}Z`);
}

function scaleBand(reading: { Scale?: unknown; Text?: unknown } | undefined): string {
  const level = clean(reading?.Scale);
  if (level === null || !Number.isInteger(level) || level > 5) return "unavailable";
  const label = typeof reading?.Text === "string" ? reading.Text.trim() : "";
  return label ? `${level} (${label})` : String(level);
}

/**
 * Current conditions include the latest planetary Kp, the 24-hour Kp peak
 * ending at the latest observation, and the current NOAA G/S/R storm scales. Source: NOAA SWPC (updated hourly).
 */
export async function getCurrentConditions(): Promise<CurrentConditions> {
  const [kp, scaleText] = await Promise.all([
    swpc.get<Array<Record<string, unknown> | unknown[]>>("/products/noaa-planetary-k-index.json"),
    // An empty scales object means no levels were available. Validate this
    // endpoint locally because the shared JSON client rejects empty objects.
    swpc.getText("/products/noaa-scales.json"),
  ]);

  if (!Array.isArray(kp)) throw new Error("NOAA SWPC returned an invalid Kp response.");
  let scales: Record<string, Record<string, any>>;
  try {
    scales = JSON.parse(scaleText);
    if (!scales || typeof scales !== "object" || Array.isArray(scales) ||
        (Object.keys(scales).length > 0 && !Object.keys(scales).some(key => /^-?\d+$/.test(key)))) {
      throw new Error("Unexpected scales shape.");
    }
  } catch {
    throw new Error("NOAA SWPC returned an invalid scales response.");
  }
  const header = Array.isArray(kp[0]) ? kp[0] : undefined;
  const timeColumn = header?.indexOf("time_tag") ?? -1;
  const kpColumn = header?.indexOf("Kp") ?? -1;
  if (header && (timeColumn < 0 || kpColumn < 0)) throw new Error("NOAA SWPC returned an unrecognized Kp table.");

  const points = new Map<number, GeomagneticPoint>();
  for (const row of header ? kp.slice(1) : kp) {
    const timeTag = Array.isArray(row) ? row[timeColumn] : row?.time_tag;
    const timestamp = kpUtc(timeTag);
    if (!Number.isFinite(timestamp)) continue;
    const reading = clean(Array.isArray(row) ? row[kpColumn] : row?.Kp);
    points.set(timestamp, { time: String(timeTag), value: reading !== null && reading <= 9 ? reading : null });
  }
  const ordered = [...points].sort(([a], [b]) => a - b);
  const last = ordered.at(-1);
  const start = last ? last[0] - 24 * 60 * 60 * 1000 : undefined;
  const last24 = ordered.flatMap(([timestamp, point]) =>
    start !== undefined && timestamp > start && point.value !== null ? [point.value] : []);

  const cur = scales["-1"] ?? {};
  const scaleTime = typeof cur.DateStamp === "string" && typeof cur.TimeStamp === "string"
    ? `${cur.DateStamp} ${cur.TimeStamp}` : undefined;
  return {
    observedAt: scaleTime ?? last?.[1].time ?? "",
    kpNow: last?.[1].value ?? null,
    kpMax24h: last24.length ? Math.max(...last24) : null,
    kpWindowStart: start === undefined ? undefined : new Date(start).toISOString(),
    kpWindowEnd: last ? new Date(last[0]).toISOString() : undefined,
    kpWindowObservations: last24.length,
    gScale: scaleBand(cur.G),
    solarRadiation: scaleBand(cur.S),
    radioBlackout: scaleBand(cur.R),
    recent: ordered.slice(-16).map(([, point]) => point),
    recentKpTruncated: ordered.length > 16,
  };
}

/** Clear cached responses (both upstreams). */
export function clearCache(): void {
  swpc.clearCache();
  gfz.clearCache();
}
