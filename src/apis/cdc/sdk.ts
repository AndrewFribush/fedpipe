/**
 * CDC Open Data SDK — health statistics from data.cdc.gov (Socrata SODA API).
 *
 * API docs: https://dev.socrata.com/foundry/data.cdc.gov/
 * No auth required (optional app token for higher rate limits).
 * Rate limit: 1,000 req/hour without token, 20x with token.
 *
 * Usage:
 *   import { queryDataset, getLeadingCausesOfDeath } from "fedpipe/sdk/cdc";
 *   const data = await getLeadingCausesOfDeath({ state: "New York", year: 2021 });
 */

import { createClient } from "../../shared/client.js";

const api = createClient({
  baseUrl: "https://data.cdc.gov/resource",
  name: "cdc",
  rateLimit: { perSecond: 2, burst: 5 },
  cacheTtlMs: 24 * 60 * 60 * 1000, // 24 hours — CDC data updates slowly
});

// ─── Dataset IDs ─────────────────────────────────────────────────────

/** Available datasets with Socrata endpoint IDs. */

// ── State matching ──────────────────────────────────────────────────────
// CDC datasets are inconsistent: some store "OH", others "Ohio". Match both
// forms regardless of which the caller passed.

export const STATE_NAMES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California",
  CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan",
  MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
  NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota",
  OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee",
  TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington",
  WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", PR: "Puerto Rico",
};

/** SoQL clause matching a state whether the column stores "OH" or "Ohio". */
function stateClause(column: string, input: string): string {
  const up = input.trim().toUpperCase();
  const abbr = STATE_NAMES[up]
    ? up
    : Object.keys(STATE_NAMES).find(a => STATE_NAMES[a].toUpperCase() === up);
  const forms = new Set([input.trim()]);
  if (abbr) { forms.add(abbr); forms.add(STATE_NAMES[abbr]); }
  return `${column} in (${[...forms].map(f => `'${f.replace(/'/g, "''")}'`).join(", ")})`;
}


/** Escape a value for interpolation inside single quotes (SoQL doubles '). */
function esc(v: string | number): string {
  return String(v).replace(/'/g, "''");
}

export const DATASETS = {
  leading_death: { id: "bi63-dtpu", name: "Leading Causes of Death", description: "U.S. leading causes of death by geography and year (1999–2017)" },
  life_expectancy: { id: "w9j2-ggv5", name: "Life Expectancy", description: "Life expectancy at birth by race (All Races, Black, White) and sex (1900–2018)" },
  mortality_rates: { id: "489q-934x", name: "Provisional Mortality Rates", description: "Age-adjusted death rates by cause, sex, and state for 12 months ending with each quarter" },
  places_county: { id: "swc5-untb", name: "PLACES: County Health", description: "County-level health indicators: obesity, diabetes, smoking, depression, sleep, etc. (BRFSS-based)" },
  places_city: { id: "dxpw-cm5u", name: "500 Cities: City Health", description: "2019 release with 27 city-level measures using 2016 and 2017 BRFSS data" },
  covid_cases: { id: "pwn4-m3yp", name: "COVID-19 Cases & Deaths", description: "COVID-19 weekly cases and deaths by state (through early 2023)" },
  covid_conditions: { id: "hk9y-quqm", name: "COVID-19 Conditions", description: "COVID-19 deaths by contributing condition, age group, and state" },
  weekly_deaths: { id: "r8kw-7aab", name: "Weekly Death Surveillance", description: "Provisional weekly death counts by state: COVID-19, pneumonia, influenza, total deaths (updated weekly, 2020–present)" },
  disability: { id: "s2qv-b27b", name: "Disability Prevalence", description: "Disability status and types by state: mobility, cognitive, hearing, vision, self-care (BRFSS)" },
  weekly_deaths_by_cause: { id: "muzy-jte6", name: "Weekly Deaths by Cause", description: "Weekly deaths by state and cause: heart disease, cancer, diabetes, stroke, COVID, respiratory (2020–2023)" },
  drug_overdose_state: { id: "xbxb-epbu", name: "Drug Poisoning Mortality by State", description: "Drug poisoning/overdose death rates by state, sex, race, and age (1999–2016)" },
  nutrition_obesity: { id: "hn4x-zwk7", name: "Nutrition, Physical Activity & Obesity", description: "Adult obesity, physical inactivity, and fruit/vegetable consumption by state from BRFSS" },
  death_rates_historical: { id: "6rkc-nb2q", name: "Historical Death Rates by Cause", description: "Age-adjusted death rates for major causes (heart disease, cancer, stroke, etc.) since 1900" },
  birth_indicators: { id: "76vv-a7x8", name: "Quarterly Birth Indicators", description: "Provisional quarterly birth rates, teen births, preterm births, cesarean rates by race/ethnicity" },
} as const;

// ─── Types ───────────────────────────────────────────────────────────

/** Cdc Record. */
export interface CdcRecord { [key: string]: string | number | null; }

// ─── Public API ──────────────────────────────────────────────────────

/** Generic Socrata SODA query against any CDC dataset. */
export async function queryDataset(datasetId: string, opts: {
  where?: string;    // SODA $where clause: "year = '2021' AND state = 'New York'"
  select?: string;   // SODA $select: "year, state, deaths"
  group?: string;    // SODA $group: "year, state"
  order?: string;    // SODA $order: "year DESC"
  limit?: number;    // max rows (default 1000)
} = {}): Promise<CdcRecord[]> {
  const rows = await api.get<CdcRecord[]>(`/${datasetId}.json`, {
    "$where": opts.where,
    "$select": opts.select,
    "$group": opts.group,
    "$order": opts.order,
    "$limit": opts.limit ?? 1000,
  });
  if (!Array.isArray(rows)) throw new Error("CDC Socrata returned an invalid query response.");
  return rows;
}

/** Leading causes of death by state/year. */
export async function getLeadingCausesOfDeath(opts?: {
  state?: string; year?: number; limit?: number; excludeAllCauses?: boolean;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.state) clauses.push(stateClause("state", opts.state));
  if (opts?.year) clauses.push(`year = '${esc(opts.year)}'`);
  if (opts?.excludeAllCauses) clauses.push("cause_name != 'All causes'");
  return queryDataset(DATASETS.leading_death.id, {
    where: clauses.length ? clauses.join(" AND ") : undefined,
    order: "deaths DESC",
    limit: opts?.limit ?? 200,
  });
}

/** Life expectancy at birth by race and sex (dataset w9j2-ggv5, 1900–2018). */
export async function getLifeExpectancy(opts?: {
  year?: number; race?: string; sex?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.year) clauses.push(`year = '${esc(opts.year)}'`);
  if (opts?.race) clauses.push(`race = '${esc(opts.race)}'`);
  if (opts?.sex) clauses.push(`sex = '${esc(opts.sex)}'`);
  return queryDataset(DATASETS.life_expectancy.id, {
    where: clauses.length ? clauses.join(" AND ") : undefined,
    order: "year DESC",
    limit: opts?.limit ?? 200,
  });
}

/** Provisional mortality rates for the 12 months ending with each quarter (dataset 489q-934x). */
export async function getMortalityRates(opts?: {
  quarter?: string; cause?: string; rateType?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.quarter) clauses.push(`year_and_quarter = '${esc(opts.quarter)}'`);
  if (opts?.cause) clauses.push(`cause_of_death = '${esc(opts.cause)}'`);
  if (opts?.rateType) clauses.push(`rate_type = '${esc(opts.rateType)}'`);
  else clauses.push(`rate_type = 'Age-adjusted'`);
  clauses.push(`time_period = '12 months ending with quarter'`);
  return queryDataset(DATASETS.mortality_rates.id, {
    where: clauses.join(" AND "),
    order: "year_and_quarter DESC",
    limit: opts?.limit ?? 200,
  });
}

/** PLACES county-level health indicators (obesity, diabetes, smoking, depression, etc.). */
export async function getPlacesHealth(opts?: {
  state?: string; measure?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.state) clauses.push(stateClause("stateabbr", opts.state));
  if (opts?.measure) clauses.push(`measureid = '${esc(opts.measure.toUpperCase())}'`);
  clauses.push("data_value_type = 'Crude prevalence'");
  return queryDataset(DATASETS.places_county.id, {
    where: clauses.join(" AND "),
    select: "stateabbr, statedesc, locationname, measureid, short_question_text, data_value, data_value_type, totalpopulation, category, year, data_value_unit",
    order: "data_value DESC",
    limit: opts?.limit ?? 200,
  });
}

/** 500 Cities 2019 release: 27 city-level measures using 2016 and 2017 BRFSS data. */
export async function getPlacesCityHealth(opts?: {
  state?: string; measure?: string; city?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.state) clauses.push(stateClause("stateabbr", opts.state));
  if (opts?.measure) clauses.push(`${opts.measure.toLowerCase()}_crudeprev IS NOT NULL`);
  if (opts?.city) clauses.push(`upper(placename) LIKE '%${esc(opts.city.toUpperCase())}%'`);
  return queryDataset(DATASETS.places_city.id, {
    where: clauses.length ? clauses.join(" AND ") : undefined,
    order: "stateabbr, placename",
    limit: opts?.limit ?? 200,
  });
}

/** COVID-19 weekly cases and deaths by state. */
export async function getCovidData(opts?: {
  state?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.state) clauses.push(stateClause("state", opts.state));
  return queryDataset(DATASETS.covid_cases.id, {
    where: clauses.length ? clauses.join(" AND ") : undefined,
    order: "date_updated DESC",
    limit: opts?.limit ?? 200,
  });
}

/** Weekly provisional death counts by state — COVID, pneumonia, influenza, total. Updated weekly. */
export async function getWeeklyDeaths(opts?: {
  state?: string; year?: number; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  clauses.push("`group` = 'By Week'"); // `group` is a SoQL reserved word — must be backticked
  if (opts?.state) clauses.push(stateClause("state", opts.state));
  if (opts?.year) clauses.push(`year = '${esc(opts.year)}'`);
  return queryDataset(DATASETS.weekly_deaths.id, {
    where: clauses.join(" AND "),
    order: "end_date DESC",
    limit: opts?.limit ?? 200,
  });
}

/** Disability prevalence by state and type from BRFSS. */
export async function getDisabilityData(opts?: {
  state?: string; disabilityType?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  clauses.push(`stratificationcategoryid1 = 'CAT1'`); // Overall (not by age/race subgroup)
  if (opts?.state) clauses.push(stateClause("locationabbr", opts.state));
  if (opts?.disabilityType) clauses.push(`response = '${esc(opts.disabilityType)}'`);
  return queryDataset(DATASETS.disability.id, {
    where: clauses.join(" AND "),
    select: "locationabbr, locationdesc, response, data_value, data_value_type, year, number, weightednumber",
    order: "year DESC, locationabbr",
    limit: opts?.limit ?? 200,
  });
}

/**
 * Clear Cache.
 */
export function clearCache(): void { api.clearCache(); }

// ─── Additional high-value SDK functions ─────────────────────────────

/** Drug overdose/poisoning mortality by state (1999–2016). */
export async function getDrugOverdoseData(opts?: {
  state?: string; year?: number; sex?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.state) clauses.push(stateClause("state", opts.state));
  if (opts?.year) clauses.push(`year = '${esc(opts.year)}'`);
  if (opts?.sex) clauses.push(`sex = '${esc(opts.sex)}'`);
  return queryDataset(DATASETS.drug_overdose_state.id, {
    where: clauses.length ? clauses.join(" AND ") : undefined,
    order: "year DESC",
    limit: opts?.limit ?? 200,
  });
}

/** Nutrition, physical activity, and obesity by state from BRFSS. */
export async function getNutritionObesityData(opts?: {
  state?: string; topic?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  clauses.push(`data_value IS NOT NULL`);
  if (opts?.state) clauses.push(stateClause("locationabbr", opts.state));
  if (opts?.topic) clauses.push(`upper(class) LIKE '%${esc(opts.topic.toUpperCase())}%'`);
  return queryDataset(DATASETS.nutrition_obesity.id, {
    where: clauses.join(" AND "),
    select: "yearstart, yearend, locationabbr, locationdesc, class, topic, question, data_value, data_value_unit, stratificationcategory1, stratification1",
    order: "yearend DESC",
    limit: opts?.limit ?? 200,
  });
}

/** Historical age-adjusted death rates for major causes since 1900. */
export async function getHistoricalDeathRates(opts?: {
  cause?: string; startYear?: number; endYear?: number; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.cause) clauses.push(`leading_causes = '${esc(opts.cause)}'`);
  if (opts?.startYear) clauses.push(`year >= '${esc(opts.startYear)}'`);
  if (opts?.endYear) clauses.push(`year <= '${esc(opts.endYear)}'`);
  return queryDataset(DATASETS.death_rates_historical.id, {
    where: clauses.length ? clauses.join(" AND ") : undefined,
    order: "year DESC",
    limit: opts?.limit ?? 200,
  });
}

/** Quarterly provisional birth indicators (birth rates, teen births, preterm, cesarean). */
export async function getBirthIndicators(opts?: {
  topic?: string; raceEthnicity?: string; limit?: number;
}): Promise<CdcRecord[]> {
  const clauses: string[] = [];
  if (opts?.topic) clauses.push(`upper(topic_subgroup) LIKE '%${esc(opts.topic.toUpperCase())}%'`);
  if (opts?.raceEthnicity) clauses.push(`race_ethnicity = '${esc(opts.raceEthnicity)}'`);
  return queryDataset(DATASETS.birth_indicators.id, {
    where: clauses.length ? clauses.join(" AND ") : undefined,
    order: "year_and_quarter DESC",
    limit: opts?.limit ?? 200,
  });
}
