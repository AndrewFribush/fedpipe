import { z } from "zod";
import type { Tool } from "fastmcp";
import { latestCotPage, cotHistoryPage, CotMarketAmbiguityError } from "./sdk.js";
import type { CotReport } from "./sdk.js";
import { listResponse, recordResponse, emptyResponse } from "../../shared/response.js";

const fmt = (n: number | null) => (n == null ? undefined : n.toLocaleString());

function brief(r: CotReport): Record<string, unknown> {
  return {
    market: r.market,
    contractMarketCode: r.contractMarketCode,
    reportDate: r.reportDate,
    openInterest: fmt(r.openInterest),
    speculatorsLong: fmt(r.nonCommercialLong),
    speculatorsShort: fmt(r.nonCommercialShort),
    speculatorsNet: fmt(r.nonCommercialNet),
    hedgersLong: fmt(r.commercialLong),
    hedgersShort: fmt(r.commercialShort),
  };
}

export const tools: Tool<any, any>[] = [
  {
    name: "cftc_cot",
    description:
      "Latest CFTC Commitments of Traders (COT) positioning for a futures market by name — long/short/net positions of speculators (non-commercial) vs hedgers (commercial). Keyless.",
    annotations: { title: "CFTC: Latest COT", readOnlyHint: true },
    parameters: z.object({
      market: z.string().trim().min(1).describe("Market/commodity name substring, e.g. 'gold', 'crude oil', 'E-MINI S&P', 'wheat'"),
      limit: z.number().int().min(1).max(50).default(10).describe("Max matching markets (default 10)"),
      offset: z.number().int().nonnegative().default(0).describe("Zero-based offset. Use meta.nextOffset for the next page."),
    }),
    execute: async (args) => {
      const { rows, total, nextOffset } = await latestCotPage(args.market, args.limit, args.offset);
      const meta = { total, offset: args.offset, limit: args.limit, returned: rows.length, nextOffset,
        positionsUnit: "contracts", reportBasis: "Legacy COT futures only" };
      if (!rows.length) return emptyResponse(total
        ? `No COT markets at offset ${args.offset} of ${total} matching "${args.market}".`
        : `No COT market matches "${args.market}".`, meta);
      return listResponse(
        `${total} COT market(s) match "${args.market}", showing ${rows.length} latest reports at offset ${args.offset}`,
        { items: rows.map(brief), total, meta },
      );
    },
  },
  {
    name: "cftc_cot_history",
    description:
      "Weekly Commitments of Traders history for one futures market, showing the trend in speculator vs hedger positioning over recent weeks. Use an exact market name or contract market code, or a unique name substring.",
    annotations: { title: "CFTC: COT History", readOnlyHint: true },
    parameters: z.object({
      market: z.string().trim().min(1).describe("Market-name substring (specific enough to pick one market), e.g. 'GOLD - COMMODITY'"),
      weeks: z.number().int().min(1).max(104).default(12).describe("Weeks of history (default 12)"),
    }),
    execute: async (args) => {
      try {
        const { rows, hasOlderReports } = await cotHistoryPage(args.market, args.weeks);
        if (!rows.length) return emptyResponse(`No COT history for "${args.market}".`);
        const first = rows[0], last = rows.at(-1)!;
        const meta = { market: first.market, contractMarketCode: first.contractMarketCode,
          requestedWeeks: args.weeks, returned: rows.length, hasOlderReports,
          startDate: last.reportDate, endDate: first.reportDate, positionsUnit: "contracts", reportBasis: "Legacy COT futures only" };
        return listResponse(
          `${rows.length} weekly COT report(s) for ${first.market} from ${last.reportDate} through ${first.reportDate}, newest first`,
          { items: rows.map(brief), total: rows.length, meta },
        );
      } catch (error) {
        if (!(error instanceof CotMarketAmbiguityError)) throw error;
        return recordResponse("Multiple COT markets match. Select a market name or contract market code.",
          { candidates: error.candidates });
      }
    },
  },
];
