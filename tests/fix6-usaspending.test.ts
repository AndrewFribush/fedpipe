import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/usaspending/tools.js";
import { searchAwards } from "../src/apis/usaspending/sdk.js";

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get, post }) }));
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
});
afterEach(() => vi.useRealTimers());

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it("USA-01 retains all reported states and territories in amount order", async () => {
  post.mockResolvedValue({ results: Array.from({ length: 31 }, (_, i) => ({
    shape_code: i === 0 ? "02" : String(i + 10), aggregated_amount: i,
  })) });
  const result = await execute("usa_spending_by_state", { fiscal_year: 2024 });
  const amountIndex = result.data.columns.indexOf("amount");
  expect(result.data).toMatchObject({ total: 31, truncated: false });
  expect(result.data.rows.map((row: unknown[]) => row[amountIndex])).toEqual(Array.from({ length: 31 }, (_, i) => 30 - i));
});

it("USA-02 identifies the geography basis on both views", async () => {
  get.mockResolvedValue({ name: "AK", total_prime_amount: 100 });
  post.mockResolvedValue({ results: [{ shape_code: "02", display_name: "AK", aggregated_amount: 100 }] });
  const one = await execute("usa_spending_by_state", { state: "AK", fiscal_year: 2024 });
  const all = await execute("usa_spending_by_state", { fiscal_year: 2024 });
  expect(get).toHaveBeenCalledWith("/recipient/state/02/", { year: 2024 });
  expect(post).toHaveBeenCalledWith("/search/spending_by_geography/", {
    scope: "place_of_performance", geo_layer: "state",
    filters: { time_period: [{ start_date: "2023-10-01", end_date: "2024-09-30" }] },
  });
  expect(one.record).toMatchObject({ totalAwards: 100, scope: "place_of_performance" });
  expect(all.meta.scope).toBe("place_of_performance");
  expect(all.data.rows[0][all.data.columns.indexOf("amount")]).toBe(one.record.totalAwards);
  expect(one.summary).toMatch(/FY 2024.*place of performance.*state profile/);
  expect(all.summary).toMatch(/FY 2024.*place of performance/);
});

it("USA-03 documents group names as the supported MCP award inputs", async () => {
  const tool = tools.find(item => item.name === "usa_spending_by_award")!;
  expect(tool.description).toMatch(/award type groups:.*grants/i);
  expect(tool.description).not.toMatch(/02,03,04,05/);
  expect(tool.parameters.safeParse({ award_type: "02,03,04,05" }).success).toBe(false);
  post.mockResolvedValue({ results: [] });
  await execute("usa_spending_by_award", { award_type: "grants" });
  await searchAwards({ awardType: "02,03,04,05" });
  expect(post.mock.calls.map(([, body]) => body.filters.award_type_codes)).toEqual(Array(2).fill(["02", "03", "04", "05"]));
});

it("USA-04 defaults an end-only award search to the fiscal year of that date", async () => {
  post.mockResolvedValue({ results: [{ "Award ID": "A1", "Award Amount": 100 }] });
  const result = await execute("usa_spending_by_award", { end_date: "2020-06-30" });
  expect(post.mock.calls[0][1].filters.time_period).toEqual([{ start_date: "2019-10-01", end_date: "2020-06-30" }]);
  expect(result.summary).toMatch(/2019-10-01.*2020-06-30/);
  await expect(execute("usa_spending_by_award", { start_date: "2020-07-01", end_date: "2020-06-30" })).rejects.toThrow(/start date.*end date/);
  expect(post).toHaveBeenCalledTimes(1);
});
