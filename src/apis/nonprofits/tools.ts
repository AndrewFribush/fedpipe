/**
 * IRS Form 990 nonprofit MCP tools (ProPublica Nonprofit Explorer).
 *
 * API: https://projects.propublica.org/nonprofits/api
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import { searchNonprofits, getNonprofit, type FilingYear } from "./sdk.js";
import { listResponse, recordResponse, emptyResponse } from "../../shared/response.js";

const SUBSECTIONS: Record<number, string> = {
  3: "501(c)(3) charity",
  4: "501(c)(4) social welfare",
  5: "501(c)(5) labor/agricultural",
  6: "501(c)(6) trade association",
  7: "501(c)(7) social club",
};

const fmtUsd = (n: number | null) => (n == null ? null : `$${n.toLocaleString()}`);

function currentFilings(filings: FilingYear[]) {
  const byPeriod = new Map<string, FilingYear[]>();
  for (const filing of filings) {
    const key = `${filing.taxPeriod ?? filing.year}/${filing.formType}`;
    const rows = byPeriod.get(key) ?? [];
    rows.push(filing);
    byPeriod.set(key, rows);
  }
  let uncertainPeriods = 0;
  let superseded = 0;
  const current = [...byPeriod.values()].flatMap(rows => {
    if (rows.length === 1) return rows;
    if (rows.every(row => row.taxPeriod && row.filed) && rows[0].filed !== rows[1].filed) {
      superseded += rows.length - 1;
      return [rows[0]];
    }
    uncertainPeriods++;
    return rows;
  });
  return { current, uncertainPeriods, superseded };
}

export const tools: Tool<any, any>[] = [
  {
    name: "nonprofits_search",
    description:
      "Search 1.8M+ U.S. tax-exempt organizations (IRS Form 990 filers) by name: charities, foundations, hospital systems, universities, trade associations, and politically active 501(c)(4)s. Returns nine-digit EIN strings for nonprofit_financials. Source: IRS bulk data via ProPublica Nonprofit Explorer.",
    annotations: { title: "Nonprofits: Search", readOnlyHint: true },
    parameters: z.object({
      query: z.string().describe("Organization name — e.g. 'Red Cross', 'Gates Foundation', 'NRA'"),
      state: z.string().optional().describe("2-letter state filter — e.g. 'NY'"),
      subsection: z.number().int().optional().describe("IRS subsection: 3 = 501(c)(3) charity, 4 = 501(c)(4) social welfare (politically active), 6 = trade association"),
      limit: z.number().int().min(1).max(25).default(10).describe("Max results (default 10; API pages at 25)"),
    }),
    execute: async (args) => {
      const res = await searchNonprofits({ query: args.query, state: args.state, subsection: args.subsection });
      if (!res.hits.length) {
        return emptyResponse(`No tax-exempt orgs match "${args.query}"${args.state ? ` in ${args.state}` : ""}. Names are as registered with the IRS — try a shorter form.`);
      }
      return listResponse(
        `${res.total.toLocaleString()} org(s) match "${args.query}", showing ${Math.min(args.limit, res.hits.length)}`,
        {
          items: res.hits.slice(0, args.limit).map(h => ({
            ein: h.ein,
            name: h.name,
            location: [h.city, h.state].filter(Boolean).join(", ") || undefined,
            type: h.subsection != null ? (SUBSECTIONS[h.subsection] ?? `501(c)(${h.subsection})`) : undefined,
            ntee: h.nteeCode ?? undefined,
          })),
          total: res.total,
        },
      );
    },
  },
  {
    name: "nonprofit_financials",
    description:
      "Multi-year Form 990 financials for one nonprofit by EIN: revenue, expenses, assets, liabilities, contributions vs program revenue, officer compensation share, and links to the filed 990 PDFs. Small orgs filing 990-N postcards have no financial detail.",
    annotations: { title: "Nonprofits: 990 Financials", readOnlyHint: true },
    parameters: z.object({
      ein: z.string().describe("9-digit EIN, with or without dash — e.g. '53-0196605' (from nonprofits_search)"),
      years: z.number().int().min(1).max(20).default(5).describe("How many most-recent filing years to return (default 5)"),
    }),
    execute: async (args) => {
      const org = await getNonprofit(args.ein);
      if (!org) return emptyResponse(`No IRS record for EIN ${args.ein}. Find the right EIN with nonprofits_search.`);
      const allYears = [...new Set(org.filings.map(f => f.year))];
      const years = allYears.slice(0, args.years);
      const { current: filings, uncertainPeriods, superseded } = currentFilings(org.filings.filter(f => years.includes(f.year)));
      const latest = filings[0];
      const multipleLatest = latest && filings.filter(f => (f.taxPeriod ?? f.year) === (latest.taxPeriod ?? latest.year)).length > 1;
      const pdfOnlyCount = filings.filter(f => f.hasFinancialExtract === false).length;
      const type = org.subsection != null ? (SUBSECTIONS[org.subsection] ?? `501(c)(${org.subsection})`) : "unknown type";
      return recordResponse(
        `${org.name} (${type}, EIN ${org.ein}). Showing ${years.length} of ${allYears.length} tax years with available filings.` +
          (pdfOnlyCount ? ` ${pdfOnlyCount} filed PDF(s) lack financial extracts.` : "") +
          (latest?.totalRevenue != null && !multipleLatest
            ? ` ${latest.taxPeriod ? `Fiscal period ${latest.taxPeriod}` : `FY${latest.year}`}: revenue ${fmtUsd(latest.totalRevenue)}` +
              (latest.totalExpenses == null ? "" : `, expenses ${fmtUsd(latest.totalExpenses)}`) +
              (latest.totalAssets == null ? "" : `, assets ${fmtUsd(latest.totalAssets)}`) + "."
            : "") +
          (uncertainPeriods ? " Multiple filings can describe the same tax period. The source lacks enough information to choose a current filing for those periods." : ""),
        {
          ein: org.ein,
          name: org.name,
          location: [org.city, org.state].filter(Boolean).join(", ") || null,
          type,
          nteeCode: org.nteeCode,
          rulingDate: org.rulingDate,
          taxYearsReturned: years.length,
          taxYearsAvailable: allYears.length,
          uncertainPeriods,
          supersededFilings: superseded,
          pdfOnlyFilingsReturned: pdfOnlyCount,
          financialUnit: "USD",
          filings: filings.map(f => ({
            year: f.year,
            taxPeriod: f.taxPeriod,
            filed: f.filed,
            hasFinancialExtract: f.hasFinancialExtract,
            form: f.formType,
            revenue: fmtUsd(f.totalRevenue),
            expenses: fmtUsd(f.totalExpenses),
            assets: fmtUsd(f.totalAssets),
            liabilities: fmtUsd(f.totalLiabilities),
            contributions: fmtUsd(f.contributions),
            programRevenue: fmtUsd(f.programRevenue),
            officerCompPct: f.officerCompPct,
            pdf: f.pdfUrl,
          })),
        },
      );
    },
  },
];
