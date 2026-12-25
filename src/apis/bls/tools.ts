/**
 * bls MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  getSeriesData,
  searchPopularSeries,
  getStateEmploymentSeries,
  getAvailableTopics,
  cpiSeries,
  industrySeries,
  type BlsSeries,
  queryQcewArea,
  queryQcewIndustry,
} from "./sdk.js";
import { tableResponse, listResponse, emptyResponse } from "../../shared/response.js";

function observationNumber(value: string | number | undefined): number | null {
  if (value == null || String(value).trim() === "") return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function monthlyComparison(series: BlsSeries) {
  const monthly = series.data.filter(d => /^M(?:0[1-9]|1[0-2])$/.test(d.period));
  const [latest] = monthly.sort((a, b) => Number(b.year) - Number(a.year) || b.period.localeCompare(a.period));
  const previous = latest && monthly.find(d => d.period === latest.period && Number(d.year) === Number(latest.year) - 1);
  return {
    period: latest ? `${latest.year}-${latest.period}` : null,
    periodName: latest?.periodName ?? null,
    year: latest ? Number(latest.year) : null,
    value: observationNumber(latest?.value),
    previousValue: observationNumber(previous?.value),
    reportedChange: observationNumber(latest?.calculations?.pct_changes?.["12"]),
  };
}

function computeYoy(s: BlsSeries, labels: Record<string, string>) {
  const { value, previousValue, reportedChange, ...period } = monthlyComparison(s);
  const yoyPercent = value != null && previousValue != null && previousValue !== 0
    ? Number(((value - previousValue) / previousValue * 100).toFixed(1))
    : reportedChange;
  return { seriesId: s.seriesID, label: labels[s.seriesID] ?? s.seriesID, value, ...period, yoyPercent };
}

function computeEmploymentYoy(s: BlsSeries, labels: Record<string, string>) {
  const { value, previousValue, reportedChange: _reportedChange, ...period } = monthlyComparison(s);
  const yoyChangeThousands = value != null && previousValue != null ? Number((value - previousValue).toFixed(3)) : null;
  return { seriesId: s.seriesID, label: labels[s.seriesID] ?? s.seriesID, valueThousands: value, ...period, yoyChangeThousands };
}

function seriesWindow(start: number | undefined, end: number | undefined, defaultYears: number) {
  const endYear = end ?? new Date().getUTCFullYear();
  const startYear = start ?? endYear - defaultYears;
  if (startYear > endYear) throw new Error("BLS start_year must be on or before end_year.");
  return { startYear, endYear };
}

function missingSeries(ids: string[], series: BlsSeries[]): string {
  const available = new Set(series.filter(s => s.data?.length).map(s => s.seriesID));
  const missing = ids.filter(id => !available.has(id));
  return missing.length ? ` No observations returned for ${missing.join(", ")}.` : "";
}

export const tools: Tool<any, any>[] = [
  {
    name: "bls_series_data",
    description:
      "Fetch time series data from the Bureau of Labor Statistics. " +
      "Returns monthly/quarterly/annual observations for employment, wages, prices, and more.\n\n" +
      "Popular series IDs:\n" +
      "- CES0000000001: Total nonfarm employment (thousands)\n" +
      "- LNS14000000: Unemployment rate\n" +
      "- CUUR0000SA0: CPI-U All Items\n" +
      "- CES0500000003: Average hourly earnings, total private\n" +
      "- JTS000000000000000JOR: Job openings rate (JOLTS)\n" +
      "- PRS85006092: Nonfarm business labor productivity\n\n" +
      "Series ID prefixes: CES (jobs by industry), LNS (unemployment), CU (CPI), WP (PPI), OE (wages), JT (JOLTS)",
    annotations: { title: "BLS: Get Series Data", readOnlyHint: true },
    parameters: z.object({
      series_ids: z.string().describe(
        "Comma-separated BLS series IDs (max 50). Example: 'CES0000000001,LNS14000000,CUUR0000SA0'",
      ),
      start_year: z.number().int().optional().describe("Start year (default: 3 years ago). Max 20 year range with API key, 10 without."),
      end_year: z.number().int().optional().describe("End year (default: current year)"),
    }),
    execute: async ({ series_ids, start_year, end_year }) => {
      const ids = [...new Set<string>(series_ids.split(",").map((s: string) => s.trim()).filter(Boolean))];
      if (!ids.length) return emptyResponse("No series IDs provided.");

      const window = seriesWindow(start_year, end_year, 3);
      const data = await getSeriesData(ids, window);
      const series = data.Results?.series ?? [];
      const messages = data.message?.join(", ");
      const coverage = `${window.startYear} to ${window.endYear}.${missingSeries(ids, series)}${messages ? ` ${messages}` : ""}`;
      // Each series becomes a separate table with period+value columns
      const allObs = series.flatMap(s =>
        s.data.map(d => ({
          seriesId: s.seriesID,
          period: `${d.year}-${d.period}`,
          periodName: d.periodName,
          year: Number(d.year),
          value: observationNumber(d.value),
          pctChange12Mo: observationNumber(d.calculations?.pct_changes?.["12"]),
        }))
      );
      return tableResponse(
        `BLS data: ${allObs.length} observations for ${coverage}`,
        {
          rows: allObs,
          columns: ["seriesId", "period", "periodName", "year", "value", "pctChange12Mo"],
          meta: { ...window, notes: messages, units: "Units are specific to each series. CES employment levels are in thousands of jobs." },
        },
      );
    },
  },

  {
    name: "bls_search_series",
    description:
      "Look up popular BLS series IDs by topic. BLS doesn't have a search API, " +
      "so this provides curated series IDs for common topics.\n\n" +
      "Topics: employment, unemployment, wages, cpi, cpi_components, ppi, productivity, jolts, state_employment",
    annotations: { title: "BLS: Popular Series Lookup", readOnlyHint: true },
    parameters: z.object({
      topic: z.string().describe(
        "Topic to look up: 'employment', 'unemployment', 'wages', 'cpi', " +
        "'cpi_components', 'ppi', 'productivity', 'jolts', 'state_employment'",
      ),
      state: z.string().optional().describe("Two-letter state code for state-level data (e.g., 'CA', 'TX')"),
    }),
    execute: async ({ topic, state }) => {
      // State employment uses LAUS codes
      if (topic === "state_employment" && state) {
        const series = getStateEmploymentSeries(state);
        if (!series) return emptyResponse(`Unknown state code: ${state}`);
        return listResponse(
          `BLS state employment series for ${state.toUpperCase()}: ${series.length} series. Use these IDs with bls_series_data.`,
          { items: series },
        );
      }

      const series = searchPopularSeries(topic);
      if (!series.length) {
        const available = getAvailableTopics();
        return emptyResponse(`Unknown topic: "${topic}". Available: ${available.join(", ")}`);
      }

      return listResponse(
        `BLS series for "${topic}": ${series.length} series. Use these IDs with bls_series_data.`,
        { items: series },
      );
    },
  },

  {
    name: "bls_cpi_breakdown",
    description:
      "Get a breakdown of Consumer Price Index by component — food, shelter, energy, " +
      "medical care, transportation, etc. Shows which categories are driving inflation.",
    annotations: { title: "BLS: CPI Inflation Breakdown", readOnlyHint: true },
    parameters: z.object({
      start_year: z.number().int().optional().describe("Start year (default: 2 years ago)"),
      end_year: z.number().int().optional().describe("End year (default: current year)"),
    }),
    execute: async ({ start_year, end_year }) => {
      const window = seriesWindow(start_year, end_year, 2);
      const ids = Object.keys(cpiSeries);
      const data = await getSeriesData(ids, window);
      const series = data.Results?.series ?? [];
      const coverage = `${window.startYear} to ${window.endYear}.${missingSeries(ids, series)}`;
      if (!series.some(s => s.data.length)) return emptyResponse(`No cpi inflation breakdown observations for ${coverage}`);
      const components = series.map(s => computeYoy(s, cpiSeries as Record<string, string>));
      return tableResponse(
        `CPI inflation breakdown: ${components.length} components with latest monthly values and YoY change. ${coverage}`,
        {
          rows: components,
          columns: ["seriesId", "label", "value", "period", "periodName", "year", "yoyPercent"],
        },
      );
    },
  },

  {
    name: "bls_employment_by_industry",
    description:
      "Get employment numbers broken down by major industry sector. " +
      "Shows which sectors are growing or shrinking.",
    annotations: { title: "BLS: Employment by Industry", readOnlyHint: true },
    parameters: z.object({
      start_year: z.number().int().optional().describe("Start year (default: 3 years ago)"),
      end_year: z.number().int().optional().describe("End year (default: current year)"),
    }),
    execute: async ({ start_year, end_year }) => {
      const window = seriesWindow(start_year, end_year, 3);
      const ids = Object.keys(industrySeries);
      const data = await getSeriesData(ids, window);
      const series = data.Results?.series ?? [];
      const coverage = `${window.startYear} to ${window.endYear}.${missingSeries(ids, series)}`;
      if (!series.some(s => s.data.length)) return emptyResponse(`No employment by industry observations for ${coverage}`);
      const industries = series.map(s => computeEmploymentYoy(s, industrySeries as Record<string, string>));
      return tableResponse(
        `Employment by industry: ${industries.length} sectors with latest monthly values and YoY change (thousands of jobs). ${coverage}`,
        {
          rows: industries,
          columns: ["seriesId", "label", "valueThousands", "period", "periodName", "year", "yoyChangeThousands"],
        },
      );
    },
  },
  {
    name: "bls_county_wages",
    description:
      "County/state/metro employment and wages from QCEW (Quarterly Census of Employment and Wages) — " +
      "establishment counts, employment level, total and average weekly wages, with year-over-year % changes. " +
      "No API key needed. Area: 5-digit county FIPS ('17031' = Cook County IL), 2-letter state, MSA code ('C1642'), or 'US'. " +
      "industry_code: NAICS ('10' = all industries, '722511' = restaurants, '5415' = computer services).",
    annotations: { title: "BLS: County Wages (QCEW)", readOnlyHint: true },
    parameters: z.object({
      area: z.string().describe("County FIPS, state code, MSA code, or 'US'"),
      year: z.number().int().describe("Year (data from 1990; latest quarters lag ~5 months)"),
      quarter: z.union([z.number().int().min(1).max(4), z.literal("a")]).optional().describe("Quarter 1-4, or 'a' for annual averages (default 1)"),
      industry_code: z.string().optional().describe("NAICS code filter ('10' = total all industries). Omit for the area's industry breakdown."),
      own_code: z.string().optional().describe("Ownership: '0' total, '5' private, '1' federal, '2' state, '3' local government"),
      limit: z.number().int().min(1).max(500).default(100).describe("Max rows (default 100)"),
    }),
    execute: async ({ area, year, quarter, industry_code, own_code, limit }) => {
      const period = quarter === "a" ? `${year} annual` : `${year} Q${quarter ?? 1}`;
      const ownership = own_code ? `ownership ${own_code}` : industry_code ? "all available ownership codes" : "total and private ownership";
      const scope = `${period}, ${ownership}${industry_code ? `, industry ${industry_code}` : ""}`;
      const { rows, total } = await queryQcewArea({ area, year, quarter, industry: industry_code, ownCode: own_code, limit });
      if (!rows.length) return emptyResponse(`No QCEW data for area ${area}, ${scope}. County FIPS must be 5 digits; recent quarters publish ~5 months after they end.`);
      return tableResponse(
        `QCEW ${area} ${scope}: showing ${rows.length} of ${total} matching rows by employment (jobs), highest first. Industry and ownership totals can overlap.`,
        { rows, total, columns: ["area_fips", "own_code", "industry_code", "qtrly_estabs", "employment", "total_wages", "avg_pay", "pay_basis", "oty_employment_pct_chg", "oty_avg_pay_pct_chg", "lq_avg_pay"],
          meta: { payLocationQuotientUnit: "dimensionless ratio" } },
      );
    },
  },

  {
    name: "bls_industry_wages",
    description:
      "One industry's employment and wages across areas (QCEW) — compare counties or states for a NAICS industry. " +
      "No API key needed. E.g. industry_code '5415' (computer systems design) across Texas counties shows where tech jobs and pay concentrate.",
    annotations: { title: "BLS: Industry Wages by Area (QCEW)", readOnlyHint: true },
    parameters: z.object({
      industry_code: z.string().describe("NAICS industry code: '10' all, '23' construction, '5415' computer services, '722511' restaurants"),
      year: z.number().int().describe("Year"),
      quarter: z.union([z.number().int().min(1).max(4), z.literal("a")]).optional().describe("Quarter 1-4 or 'a' annual (default 1)"),
      state: z.string().optional().describe("Restrict to a state (2-letter code) — otherwise national list"),
      own_code: z.string().optional().describe("Ownership code (default '5' private)"),
      limit: z.number().int().min(1).max(500).default(100).describe("Max rows (default 100)"),
    }),
    execute: async ({ industry_code, year, quarter, state, own_code, limit }) => {
      const period = quarter === "a" ? `${year} annual` : `${year} Q${quarter ?? 1}`;
      const ownership = !own_code || own_code === "5" ? "private ownership" : `ownership ${own_code}`;
      const scope = `${period}${state ? ` in ${state}` : ""}, ${ownership}`;
      const { rows, total } = await queryQcewIndustry({ industry: industry_code, year, quarter, state, ownCode: own_code, limit });
      if (!rows.length) return emptyResponse(`No QCEW data for industry ${industry_code}, ${scope}.`);
      return tableResponse(
        `QCEW industry ${industry_code} ${scope}: showing ${rows.length} of ${total} matching areas by employment (jobs), highest first. State and county rows can overlap.`,
        { rows, total, columns: ["area_fips", "agglvl_code", "qtrly_estabs", "employment", "total_wages", "avg_pay", "pay_basis", "lq_avg_pay", "oty_avg_pay_pct_chg"] },
      );
    },
  },
];
