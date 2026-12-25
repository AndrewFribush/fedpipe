import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache } from "../src/apis/fec/sdk.js";
import { tools } from "../src/apis/fec/tools.js";

beforeEach(() => {
  vi.stubEnv("DATA_GOV_API_KEY", undefined);
  clearCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(candidate => candidate.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it("04 sums every OpenFEC outside-spending page and identifies the election period", async () => {
  const rows = Array.from({ length: 22 }, (_, i) => ({
    candidate_id: "fixture",
    cycle: 2024 - 2 * Math.floor(i / 2),
    support_oppose_indicator: i % 2 ? "O" : "S",
    total: 100,
  }));
  const pages: number[] = [];
  const fetch = vi.fn(async (input: string) => {
    const params = new URL(input).searchParams;
    expect(params.get("election_full")).toBe("true");
    const page = Number(params.get("page") ?? 1);
    const perPage = Number(params.get("per_page") ?? 20);
    pages.push(page);
    return Response.json({
      pagination: { page, per_page: perPage, count: rows.length, pages: Math.ceil(rows.length / perPage) },
      results: rows.slice((page - 1) * perPage, page * perPage),
    });
  });
  vi.stubGlobal("fetch", fetch);

  const output = await execute("fec_outside_spending_by_candidate", { candidate_id: "fixture" });
  expect(output.meta).toMatchObject({
    totalSupport: 1100, totalOppose: 1100, electionFull: true, unit: "USD", sourceFailed: false,
  });
  expect(output.data).toMatchObject({ total: 22, truncated: false });
  expect(pages).toEqual([1, 2]);
});

it.each([
  ["fec_committee_disbursements", "disbursement_date"],
  ["fec_individual_contributions", "contribution_receipt_date"],
  ["fec_independent_expenditures", "expenditure_date"],
])("01 continues %s using the returned keyset", async (tool, dateField) => {
  const lastIndexes = { last_index: "90071992547409931", [`last_${dateField}`]: "2024-06-03", sort_null_only: false };
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const params = new URL(input).searchParams;
    const continued = params.get("last_index") === lastIndexes.last_index &&
      params.get(`last_${dateField}`) === "2024-06-03" && params.get("sort_null_only") === "false";
    return Response.json({
      pagination: { per_page: 1, count: 2, pages: 2, last_indexes: continued ? null : lastIndexes },
      results: [{ [dateField]: continued ? "2024-06-02" : "2024-06-03" }],
    });
  }));

  const args = { committee_id: "fixture", per_page: 1 };
  const first = await execute(tool, args);
  expect(first.meta.pagination.last_indexes).toEqual(lastIndexes);
  const next = await execute(tool, { ...args, ...first.meta.pagination.last_indexes });
  expect(next.data.rows[0][next.data.columns.indexOf("date")]).toBe("2024-06-02");
});

it("02 queries individual-only Schedule A receipts", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const individual = { contribution_receipt_amount: 100, receipt_type_full: "Individual", is_individual: true };
    const other = { contribution_receipt_amount: 2000, receipt_type_full: "Committee", is_individual: false };
    const results = new URL(input).searchParams.get("is_individual") === "true" ? [individual] : [individual, other];
    return Response.json({ results, pagination: { count: results.length, pages: 1, per_page: 20 } });
  }));
  const output = await execute("fec_individual_contributions", { committee_id: "fixture" });
  expect(output.data.rows.map((row: unknown[]) => row[output.data.columns.indexOf("amount")])).toEqual([100]);
  expect(output.meta.individualOnly).toBe(true);
});

it("03 selects current Schedule E reports and exposes identifiers and version status", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const rows = [
      { expenditure_amount: 100, most_recent: false, file_number: 1, transaction_id: "T1" },
      { expenditure_amount: 120, most_recent: true, file_number: 2, transaction_id: "T2", amendment_indicator: "A" },
      { most_recent: null, file_number: 3, transaction_id: "T3" },
    ];
    const results = new URL(input).searchParams.get("most_recent") === "true" ? rows.slice(1) : rows;
    return Response.json({ results, pagination: { count: results.length, pages: 1, per_page: 20 } });
  }));
  const output = await execute("fec_independent_expenditures", { committee_id: "fixture", cycle: 2024 });
  expect(output.data.rows.map((row: unknown[]) => Object.fromEntries(output.data.columns.map((column: string, i: number) => [column, row[i]]))))
    .toMatchObject([
      { amount: 120, mostRecent: true, fileNumber: 2, transactionId: "T2", amendmentIndicator: "A", reportVersion: "current" },
      { amount: null, mostRecent: null, fileNumber: 3, transactionId: "T3", reportVersion: "unknown" },
    ]);
});

it("05 ranks all candidates by default including inactive candidates", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const rows = [{ receipts: 9000 }, { receipts: 4000 }];
    const results = new URL(input).searchParams.get("is_active_candidate") === "true" ? rows.slice(1) : rows;
    return Response.json({ results, pagination: { count: results.length, pages: 1, page: 1, per_page: 20 } });
  }));
  const output = await execute("fec_top_candidates", { office: "H", election_year: 2024 });
  expect(output.data.rows[0][output.data.columns.indexOf("receipts")]).toBe(9000);
  expect(output.meta.activeOnly).toBe(false);
});

it("01 forwards decimal and null-only continuations for an amount sort", async () => {
  const requests: URLSearchParams[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const params = new URL(input).searchParams;
    requests.push(params);
    return Response.json({ results: [], pagination: { count: 0, pages: 0, per_page: 20 } });
  }));
  const sort = "-contribution_receipt_amount";
  const args = { committee_id: "fixture", sort, last_index: "100" };
  await execute("fec_individual_contributions", { ...args, last_contribution_receipt_amount: "25.00" });
  await execute("fec_individual_contributions", { ...args, sort_null_only: true });
  expect(requests.map(params => [params.get("last_contribution_receipt_amount"), params.get("sort_null_only")]))
    .toEqual([["25.00", "false"], [null, "true"]]);
  await expect(execute("fec_individual_contributions", { ...args, last_contribution_receipt_date: "2024-01-01" }))
    .rejects.toThrow(/cursor value for the selected sort/);
});

it("04 rejects an incomplete aggregate when the next page fails", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const params = new URL(input).searchParams;
    expect(params.get("election_full")).toBe("false");
    if (params.get("page") === "2") return new Response(null, { status: 503, headers: { "Retry-After": "120" } });
    return Response.json({
      pagination: { count: 2, page: 1, pages: 2, per_page: 1 },
      results: [{ total: 200, support_oppose_indicator: "S" }],
    });
  }));
  await expect(execute("fec_outside_spending_by_candidate", { candidate_id: "fixture", election_full: false }))
    .rejects.toThrow(/HTTP 503/);
});
