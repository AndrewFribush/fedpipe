/**
 * college-scorecard MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchSchools,
  getSchoolById,
  scorecardSchoolName,
  type ScorecardResponse,
  querySchools,
  getMostExpensive,
  getHighestEarners,
  getHighestGraduationRates,
  OWNERSHIP,
} from "./sdk.js";
import { tableResponse, emptyResponse } from "../../shared/response.js";

const schoolMetrics = {
  unit: "institution",
  sourceStatus: "ok",
  dataVintage: "latest available per Scorecard metric",
  earnings: { unit: "USD", yearsAfterEntry: [6, 10] },
  costAndDebtUnit: "USD",
};

function schoolPage(result: ScorecardResponse) {
  const { results, metadata } = result;
  if (!Array.isArray(results) || !Number.isSafeInteger(metadata?.total) || metadata.total < results.length ||
      (metadata.total > 0 && !results.length)) throw new Error("College Scorecard: invalid school results or metadata");
  return { rows: results.map(formatSchool), total: metadata.total, returned: results.length };
}

function formatRate(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : null;
}

function formatSchool(r: Record<string, unknown>) {
  return {
    id: r.id ?? r["id"],
    name: r["school.name"],
    state: r["school.state"],
    city: r["school.city"],
    ownership: (OWNERSHIP as Record<number, string>)[r["school.ownership"] as number] ?? r["school.ownership"],
    admissionRate: formatRate(r["latest.admissions.admission_rate.overall"]),
    tuitionInState: r["latest.cost.tuition.in_state"],
    tuitionOutOfState: r["latest.cost.tuition.out_of_state"],
    avgNetPrice: r["latest.cost.avg_net_price.overall"],
    graduationRate: formatRate(r["latest.completion.rate_suppressed.overall"]),
    medianEarnings10yr: r["latest.earnings.10_yrs_after_entry.median"],
    medianEarnings6yr: r["latest.earnings.6_yrs_after_entry.median"],
    medianDebt: r["latest.aid.median_debt.completers.overall"],
    pellGrantRate: formatRate(r["latest.aid.pell_grant_rate"]),
    studentSize: r["latest.student.size"],
  };
}

export const tools: Tool<any, any>[] = [
  {
    name: "scorecard_search",
    description:
      "Search U.S. colleges and universities from the College Scorecard.\n" +
      "Returns tuition, admission rate, graduation rate, median earnings in USD six and ten years after entry, student debt.\n\n" +
      "Search by name, state, or school type. Sort by cost, earnings, or graduation rate.",
    annotations: { title: "College Scorecard: Search Schools", readOnlyHint: true },
    parameters: z.object({
      name: z.string().optional().describe("School name (partial match): 'Harvard', 'community college', 'MIT'"),
      state: z.string().optional().describe("Two-letter state code: 'CA', 'NY', 'TX'"),
      ownership: z.number().int().optional().describe("1=Public, 2=Private nonprofit, 3=Private for-profit"),
      sort: z.string().optional().describe("Sort field: 'latest.cost.tuition.out_of_state:desc', 'latest.earnings.10_yrs_after_entry.median:desc', 'latest.completion.rate_suppressed.overall:desc'"),
      per_page: z.number().int().max(100).default(20).describe("Results per page (default 20, max 100)"),
    }),
    execute: async ({ name, state, ownership, sort, per_page }) => {
      const page = schoolPage(await searchSchools({ name, state, ownership, sort, perPage: per_page }));
      const meta = { ...schoolMetrics, returned: page.returned, hasMore: page.total > page.returned };
      return tableResponse(`College Scorecard: ${page.total} schools found, showing ${page.returned}`, { ...page, meta });
    },
  },

  {
    name: "scorecard_compare",
    description:
      "Compare specific colleges side-by-side on cost, graduation rate, earnings, and debt.\n" +
      "Provide institution names or numeric Scorecard IDs. When a name is ambiguous, use the reported IDs.",
    annotations: { title: "College Scorecard: Compare Schools", readOnlyHint: true },
    parameters: z.object({
      schools: z.string().describe("Comma-separated institution names or numeric Scorecard IDs: 'Harvard,MIT,Stanford' or 'Ohio State,Michigan'"),
    }),
    execute: async ({ schools }) => {
      const names = schools.split(",").map((s: string) => s.trim()).filter(Boolean);
      const results = await Promise.all(
        names.map(async (n: string) => {
          const numericId = /^\d+$/.test(n) ? Number(n) : undefined;
          if (numericId !== undefined && !Number.isSafeInteger(numericId)) throw new Error("Invalid Scorecard ID");
          const data = numericId === undefined ? await searchSchools({ name: n, perPage: 100 }) : await getSchoolById(numericId);
          schoolPage(data);
          const normalized = (value: unknown) => String(value ?? "").trim().toLowerCase();
          const exact = numericId === undefined
            ? data.results.filter(row => normalized(row["school.name"]) === normalized(scorecardSchoolName(n)))
            : data.results.filter(row => row.id === numericId);
          const complete = data.metadata.total === data.results.length;
          const candidates = exact.length && complete ? exact : data.results;
          if (complete && candidates.length === 1 && (numericId === undefined || exact.length === 1)) {
            return formatSchool(candidates[0]);
          }
          if (!candidates.length) return { name: n, error: "Not found" };
          return {
            name: n, error: "Ambiguous institution; retry with a Scorecard ID",
            candidateCount: complete ? candidates.length : data.metadata.total,
            candidates: candidates.slice(0, 10).map(row => ({ id: row.id, name: row["school.name"], state: row["school.state"] })),
            candidatesTruncated: !complete || candidates.length > 10,
          };
        })
      );
      return tableResponse(
        `Resolved ${results.filter(row => !("error" in row)).length} of ${results.length} requested institutions`,
        { rows: results, meta: schoolMetrics },
      );
    },
  },

  {
    name: "scorecard_top",
    description:
      "Get top-ranked colleges by earnings, graduation rate, or highest out-of-state tuition.\n" +
      "Rankings: 'earnings' (highest median pay 10yr after entry), 'graduation' (highest completion rate), 'expensive' (highest tuition)",
    annotations: { title: "College Scorecard: Rankings", readOnlyHint: true },
    parameters: z.object({
      ranking: z.enum(["earnings", "graduation", "expensive"]).describe("Ranking metric"),
      state: z.string().optional().describe("Filter to state: 'CA', 'NY', 'TX'"),
      ownership: z.number().int().optional().describe("1=Public, 2=Private nonprofit, 3=Private for-profit"),
      per_page: z.number().int().max(100).default(20).describe("Number of schools (default 20)"),
    }),
    execute: async ({ ranking, state, ownership, per_page }) => {
      const rank = { earnings: getHighestEarners, graduation: getHighestGraduationRates, expensive: getMostExpensive } as const;
      const page = schoolPage(await rank[ranking as keyof typeof rank]({ state, ownership, perPage: per_page }));
      return tableResponse(`Top schools by ${ranking}: showing ${page.returned} of ${page.total}`, {
        ...page, meta: { ...schoolMetrics, ranking, state, ownership, returned: page.returned, hasMore: page.total > page.returned },
      });
    },
  },

  {
    name: "scorecard_query",
    description:
      "Advanced College Scorecard query with custom field filters and ranges.\n\n" +
      "Filter examples:\n" +
      "- 'latest.admissions.admission_rate.overall__range=0..0.10' (schools with <10% admission rate)\n" +
      "- 'latest.cost.tuition.in_state__range=..5000' (tuition under $5K)\n" +
      "- 'school.degrees_awarded.predominant=3' (bachelor's-granting)\n" +
      "- 'latest.earnings.10_yrs_after_entry.median__range=80000..' (high median earnings ten years after entry)",
    annotations: { title: "College Scorecard: Advanced Query", readOnlyHint: true },
    parameters: z.object({
      filters: z.string().describe("Semicolon-separated filter params: 'school.state=CA;latest.admissions.admission_rate.overall__range=0..0.20;school.degrees_awarded.predominant=3'"),
      sort: z.string().optional().describe("Sort: 'latest.earnings.10_yrs_after_entry.median:desc'"),
      per_page: z.number().int().max(100).default(20).describe("Results per page (default 20)"),
    }),
    execute: async ({ filters, sort, per_page }) => {
      // Comma-joined filters aren't an error to the API — it silently
      // misparses them and returns wrong results. Catch the common mistake.
      if (/,[a-z_][a-z0-9_.]*=/i.test(filters)) {
        throw new Error(
          `Filters look comma-separated — use ';' between filters: ` +
          `'school.state=CA;school.degrees_awarded.predominant=3'. Got: "${filters}"`,
        );
      }
      const params: Record<string, string | number | undefined> = {};
      for (const f of filters.split(";")) {
        const [key, ...rest] = f.split("=");
        if (key && rest.length) params[key.trim()] = rest.join("=").trim();
      }
      if (sort) params.sort = sort;
      if (per_page) params.per_page = per_page;
      const page = schoolPage(await querySchools(params));
      return tableResponse(`College Scorecard query: ${page.total} schools found, showing ${page.returned}`, {
        ...page, meta: { ...schoolMetrics, returned: page.returned, hasMore: page.total > page.returned },
      });
    },
  },
];
