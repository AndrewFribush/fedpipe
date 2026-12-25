/**
 * CFTC Commitments of Traders (COT) SDK — typed client for the CFTC's weekly
 * futures-positioning report, served via its Socrata open-data platform.
 *
 * API: {@link https://publicreporting.cftc.gov/resource/6dca-aqww.json} (Socrata; no key)
 * Docs: {@link https://publicreporting.cftc.gov/}
 *
 * Weekly breakdown of long/short futures positions by trader category
 * (commercial hedgers vs non-commercial speculators) per market — the standard
 * dataset for tracking positioning in commodities, rates, and FX futures.
 */

import { createClient } from "../../shared/client.js";

const api = createClient({
  baseUrl: "https://publicreporting.cftc.gov",
  name: "cftc",
  rateLimit: { perSecond: 2, burst: 5 },
  cacheTtlMs: 6 * 60 * 60 * 1000,
  timeoutMs: 30_000,
});

export interface CotReport {
  market: string;
  contractMarketCode: string;
  reportDate: string;
  openInterest: number | null;
  nonCommercialLong: number | null;
  nonCommercialShort: number | null;
  commercialLong: number | null;
  commercialShort: number | null;
  nonCommercialNet: number | null;
}

interface CotMarket {
  market: string;
  contractMarketCode: string;
  latestReportDate: string;
}

export class CotMarketAmbiguityError extends Error {
  constructor(readonly candidates: CotMarket[]) {
    super(`Multiple COT markets match. Select a market name or contract market code: ${candidates.map(c => `${c.market} (${c.contractMarketCode})`).join(", ")}.`);
  }
}

const path = "/resource/6dca-aqww.json";
const codeField = "cftc_contract_market_code";
const nameField = "market_and_exchange_names";
const dateField = "report_date_as_yyyy_mm_dd";
const select = `${codeField},${nameField},${dateField},open_interest_all,noncomm_positions_long_all,noncomm_positions_short_all,comm_positions_long_all,comm_positions_short_all`;
const marketFields = `${codeField},${nameField}`;
const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;

function numeric(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function marketRow(row: Record<string, unknown>, dateKey: string): CotMarket {
  const code = row?.[codeField], market = row?.[nameField], date = row?.[dateKey];
  if (typeof code !== "string" || !code.trim() || typeof market !== "string" || !market.trim() ||
    typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(date)) {
    throw new Error("CFTC: incomplete contract market or report date in the source response");
  }
  return { market: market.trim(), contractMarketCode: code.trim(), latestReportDate: date };
}

function mapRow(row: Record<string, unknown>): CotReport {
  const { market, contractMarketCode, latestReportDate } = marketRow(row, dateField);
  const ncl = numeric(row.noncomm_positions_long_all), ncs = numeric(row.noncomm_positions_short_all);
  return {
    market, contractMarketCode, reportDate: latestReportDate.slice(0, 10),
    openInterest: numeric(row.open_interest_all),
    nonCommercialLong: ncl,
    nonCommercialShort: ncs,
    commercialLong: numeric(row.comm_positions_long_all),
    commercialShort: numeric(row.comm_positions_short_all),
    nonCommercialNet: ncl != null && ncs != null ? ncl - ncs : null,
  };
}

async function sourceRows(params: Record<string, string | number>): Promise<Record<string, unknown>[]> {
  const rows = await api.get<Record<string, unknown>[]>(path, params);
  if (!Array.isArray(rows)) throw new Error("CFTC: unexpected report response");
  return rows;
}

async function matchingMarkets(market: string) {
  const term = market.trim().toUpperCase();
  if (!term) throw new Error("A CFTC market name or contract market code is required.");

  const matches = new Map<string, { candidate: CotMarket; exactName: boolean }>();
  const literal = quote(term);
  const pageSize = 500;
  const seen = new Set<string>();
  for (let offset = 0; ; offset += pageSize) {
    const rows = await sourceRows({
      $select: `${marketFields},max(${dateField}) as latest_report_date`,
      $group: marketFields,
      $where: `upper(${nameField}) like ${quote(`%${term}%`)} OR ${codeField} = ${literal}`,
      $order: `${codeField} ASC, ${nameField} ASC`,
      $limit: pageSize,
      $offset: offset,
    });
    for (const row of rows) {
      const candidate = marketRow(row, "latest_report_date");
      const { contractMarketCode: code, market: name, latestReportDate } = candidate;
      const key = JSON.stringify([code, name]);
      if (seen.has(key)) throw new Error("CFTC: contract market catalog repeated a row during pagination");
      seen.add(key);
      if (code.toUpperCase() !== term && !name.toUpperCase().includes(term)) continue;
      const existing = matches.get(code);
      matches.set(code, {
        candidate: existing && existing.candidate.latestReportDate >= latestReportDate ? existing.candidate : candidate,
        exactName: name.toUpperCase() === term || !!existing?.exactName,
      });
    }
    if (rows.length < pageSize) break;
  }
  return [...matches.values()].sort(({ candidate: a }, { candidate: b }) =>
    b.latestReportDate.localeCompare(a.latestReportDate) || a.contractMarketCode.localeCompare(b.contractMarketCode));
}

async function latestMarketRows(markets: CotMarket[]): Promise<CotReport[]> {
  const reports = [];
  const batchSize = 10;
  for (let i = 0; i < markets.length; i += batchSize) {
    const batch = markets.slice(i, i + batchSize);
    const where = batch.map(({ contractMarketCode, latestReportDate }) =>
      `(${codeField} = ${quote(contractMarketCode)} AND ${dateField} = ${quote(latestReportDate)})`).join(" OR ");
    const rows = await sourceRows({
      $select: select,
      $where: where,
      $order: `${dateField} DESC, ${codeField} ASC, :id ASC`,
      $limit: 1000,
    });
    const byCode = new Map<string, CotReport>();
    for (const row of rows) {
      const report = mapRow(row);
      const market = batch.find(candidate => candidate.contractMarketCode === report.contractMarketCode &&
        candidate.latestReportDate.slice(0, 10) === report.reportDate);
      if (market && !byCode.has(report.contractMarketCode)) byCode.set(report.contractMarketCode, report);
    }
    for (const market of batch) {
      const row = byCode.get(market.contractMarketCode);
      if (!row) throw new Error("CFTC: a latest report advertised by the market catalog is unavailable");
      reports.push(row);
    }
  }
  return reports;
}

/** Latest report per matching contract market with a market count and paging. */
export async function latestCotPage(market: string, limit = 10, offset = 0): Promise<{
  rows: CotReport[]; total: number; nextOffset?: number;
}> {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("CFTC market limit must be a positive integer and offset must be a nonnegative integer.");
  }
  const markets = await matchingMarkets(market);
  const end = offset + Math.min(limit, 50);
  const rows = await latestMarketRows(markets.slice(offset, end).map(match => match.candidate));
  return { rows, total: markets.length, nextOffset: end < markets.length ? end : undefined };
}

/** Latest COT reports for markets whose name or code matches the query. */
export async function latestCot(market: string, limit = 10): Promise<CotReport[]> {
  return (await latestCotPage(market, limit)).rows;
}

/** Weekly history for a single contract market, with a continuation indicator. */
export async function cotHistoryPage(market: string, weeks = 12): Promise<{ rows: CotReport[]; hasOlderReports: boolean }> {
  if (!Number.isSafeInteger(weeks) || weeks < 1) throw new Error("CFTC weeks must be a positive integer.");
  const markets = await matchingMarkets(market);
  const term = market.trim().toUpperCase();
  const codeMatch = markets.find(({ candidate }) => candidate.contractMarketCode.toUpperCase() === term);
  const exactNames = markets.filter(match => match.exactName);
  const candidates = (codeMatch ? [codeMatch] : exactNames.length ? exactNames : markets).map(match => match.candidate);
  if (!candidates.length) return { rows: [], hasOlderReports: false };
  if (candidates.length > 1) throw new CotMarketAmbiguityError(candidates);

  const limit = Math.min(weeks, 260);
  const [selected] = candidates;
  const reports = new Map<string, CotReport>();
  const pageSize = limit + 1;
  for (let offset = 0; reports.size <= limit; offset += pageSize) {
    const rows = await sourceRows({
      $select: select,
      $where: `${codeField} = ${quote(selected.contractMarketCode)}`,
      $order: `${dateField} DESC, :id ASC`,
      $limit: pageSize,
      $offset: offset,
    });
    const before = reports.size;
    for (const raw of rows) {
      const report = mapRow(raw);
      if (report.contractMarketCode !== selected.contractMarketCode) throw new Error("CFTC: unexpected contract market in history response");
      if (!reports.has(report.reportDate)) reports.set(report.reportDate, report);
    }
    if (rows.length < pageSize) break;
    if (reports.size === before) throw new Error("CFTC: weekly reports did not advance during pagination");
  }
  if (!reports.size) throw new Error("CFTC: history for the selected contract market is unavailable");
  return { rows: [...reports.values()].slice(0, limit), hasOlderReports: reports.size > limit };
}

/** Weekly history for a single contract market. */
export async function cotHistory(market: string, weeks = 12): Promise<CotReport[]> {
  return (await cotHistoryPage(market, weeks)).rows;
}

export function clearCache(): void {
  api.clearCache();
}
