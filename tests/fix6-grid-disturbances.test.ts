import { beforeEach, expect, it, vi } from "vitest";
import { getSummary } from "../src/apis/grid-disturbances/sdk.js";
import { tools } from "../src/apis/grid-disturbances/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));
beforeEach(() => { get.mockReset(); });

async function execute(toolName: string, args: Record<string, unknown> = {}) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}
const event = { date_event_began: "2023-08-01", event_month: "August", event_type: "Severe Weather" };

it("GRID-01 keeps unknown impact distinct from an explicitly reported zero", async () => {
  get.mockResolvedValueOnce({ total_count: 1, results: [{ ...event, demand_loss_mw: null, number_of_customers_affected: null }] });
  expect(await getSummary()).toMatchObject({ total: 1, totalDemandLossMw: null, totalCustomersAffected: null });
  get.mockResolvedValueOnce({ total_count: 2, results: [
    { ...event, demand_loss_mw: null, number_of_customers_affected: 10 },
    { ...event, demand_loss_mw: 0, number_of_customers_affected: null },
  ] });
  const result = await execute("grid_disturbances_summary", { start_date: "2023-08-01" });
  expect(result.record).toMatchObject({ total_demand_loss_mw: 0, total_customers_affected: 10, demand_loss_reported_events: 1, customers_affected_reported_events: 1 });
  expect(result.summary).toMatch(/2023-08-01.*0 MW.*reported.*1 of 2.*10 customers.*reported.*1 of 2/);
});

it("GRID-02 rejects a second-page error or a short aggregate instead of reporting partial totals", async () => {
  const args = { start_date: "2023-08-01" };
  const pageOne = { total_count: 101, results: Array.from({ length: 100 }, () => event) };
  get.mockImplementation(async (_path, query) => query.offset === 0 ? pageOne : { error_code: "query_error" });
  await expect(execute("grid_disturbances_summary", args)).rejects.toThrow(/100 of 101.*offset 100/);
  get.mockImplementation(async (_path, query) => query.offset === 0 ? pageOne : { total_count: 101, results: [] });
  await expect(execute("grid_disturbances_summary", args)).rejects.toThrow(/100 of 101/);
  get.mockImplementation(async (_path, query) => query.offset === 0 ? pageOne : { total_count: 101, results: [event] });
  expect((await execute("grid_disturbances_summary", args)).record.total_events).toBe(101);
  get.mockResolvedValue({ error_code: "query_error" });
  await expect(execute("grid_disturbances_search", args)).rejects.toThrow(/invalid.*page/i);
});
