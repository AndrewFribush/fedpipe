import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/usaspending/tools.js";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get, post }) }));

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

async function execute(toolName: string, args: Record<string, unknown> = {}) {
  const tool = tools.find(tool => tool.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it("labels the award search window, group and page, and distinguishes missing amounts from zero", async () => {
  post.mockResolvedValue({ results: [{ "Award ID": "A1", "Award Amount": null, "Total Outlays": 0 }], page_metadata: { hasNext: true } });
  const result = await execute("usa_spending_by_award", { page: 2 });
  expect(result.summary).toMatch(/contracts.*2026-10-01.*2026-10-15.*page 2.*more pages/i);
  expect(result.data.items[0]).toMatchObject({ awardId: "A1", totalOutlays: 0 });
  expect(result.data.items[0].awardAmount).toBeUndefined();
  post.mockResolvedValue({ results: [] });
  expect((await execute("usa_spending_by_award")).summary).toMatch(/contracts.*2026-10-01.*2026-10-15/i);
});

it("returns loan face value separately from subsidy cost", async () => {
  post.mockResolvedValue({ results: [{ "Loan Value": 700, "Subsidy Cost": 22 }] });
  const result = await execute("usa_spending_by_award", { award_type: "loans" });
  expect(post.mock.calls[0][1].fields).toEqual(expect.arrayContaining(["Loan Value", "Subsidy Cost"]));
  expect(result.data.items[0]).toMatchObject({ loanValue: 700, subsidyCost: 22 });
});

it("returns all state rows in descending order and labels the geography basis", async () => {
  post.mockResolvedValue({ results: Array.from({ length: 37 }, (_, n) => ({ shape_code: String(n), aggregated_amount: n })) });
  const result = await execute("usa_spending_by_state");
  expect(result.data.rows).toHaveLength(37);
  expect(result.data.rows[0][result.data.columns.indexOf("amount")]).toBe(36);
  expect(result.summary).toMatch(/FY 2027.*place of performance/i);
});

it("passes the requested fiscal year to a single-state lookup and labels the basis", async () => {
  get.mockResolvedValue({ name: "PA", total_prime_amount: 500 });
  const result = await execute("usa_spending_by_state", { state: "pa", fiscal_year: 2024 });
  expect(get).toHaveBeenCalledWith("/recipient/state/42/", { year: 2024 });
  expect(result.summary).toMatch(/FY 2024.*place of performance/i);
  expect(result.record).toMatchObject({ totalAwards: 500, fiscalYear: 2024 });
});

it("states the actual default window for spending over time and emits periods in order", async () => {
  post.mockResolvedValue({ results: [
    { time_period: { fiscal_year: 2025, quarter: 2 }, aggregated_amount: 12 },
    { time_period: { fiscal_year: 2025, quarter: 1 }, aggregated_amount: 10 },
  ] });
  const result = await execute("usa_spending_over_time", { group: "quarter" });
  expect(result.summary).toMatch(/2023-10-15.*2026-10-15.*quarter/i);
  expect(result.data.rows.map((row: unknown[]) => row[0])).toEqual(["FY2025-Q1", "FY2025-Q2"]);
});

it.each(["usa_spending_by_agency", "usa_spending_by_recipient"])("%s labels the ranked slice and preserves pagination", async toolName => {
  post.mockResolvedValue({ results: [{ name: "A", amount: 200 }], page_metadata: { hasNext: true } });
  const result = await execute(toolName, { limit: 1 });
  expect(result.summary).toMatch(/FY 2027.*showing 1.*more/i);
});

it("reports the requested agency's budget and obligations from the correct fiscal year", async () => {
  get.mockResolvedValueOnce({ fiscal_year: 2024 }).mockResolvedValueOnce({ agency_data_by_year: [
    { fiscal_year: 2025, agency_budgetary_resources: 900, agency_total_obligated: 800 },
    { fiscal_year: 2024, agency_budgetary_resources: 450, agency_total_obligated: 300, total_budgetary_resources: 999 },
  ] });
  const result = await execute("usa_agency_overview", { agency_code: "012", fiscal_year: 2024 });
  expect(result.record).toMatchObject({ fiscalYear: 2024, totalBudgetaryResources: 450, obligationsIncurred: 300 });
});

it("does not hide an unavailable agency budget as empty values", async () => {
  get.mockResolvedValueOnce({ fiscal_year: 2024 }).mockRejectedValueOnce(new Error("budget endpoint unavailable"));
  const result = await execute("usa_agency_overview", { agency_code: "012" });
  expect(result.record.budgetStatus).toMatch(/budget endpoint unavailable/);
});

it("formats calendar year groups separately from fiscal years", async () => {
  post.mockResolvedValue({ results: [{ time_period: { calendar_year: "2024" }, aggregated_amount: 16 }] });
  const result = await execute("usa_spending_over_time", { group: "calendar_year" });
  expect(result.data.rows[0][0]).toBe("CY2024");
});
