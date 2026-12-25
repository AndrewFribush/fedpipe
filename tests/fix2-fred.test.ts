import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/fred/tools.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function execute(name: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === name)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

it("13 accepts a release cursor returned by the tool", async () => {
  get.mockImplementation(async (_path, params) => params.next_cursor === "page-2"
    ? { series: [{ series_id: "SERIES_B" }], has_more: false }
    : { series: [{ series_id: "SERIES_A" }], has_more: true, next_cursor: "page-2" });
  const first = await execute("fred_release_data", { release_id: 53 });
  expect(first.meta).toMatchObject({ nextCursor: "page-2", hasMore: true });
  const second = await execute("fred_release_data", { release_id: 53, cursor: first.meta.nextCursor });
  expect(second.data.items[0].series_id).toBe("SERIES_B");
});

it("14 preserves historical end-only ranges and rejects inverted explicit dates", async () => {
  get.mockImplementation(async (_path, params) => ({
    count: 1, observation_start: params.observation_start ?? "1776-07-04", observation_end: params.observation_end,
    observations: !params.observation_start || params.observation_start <= params.observation_end ? [{ date: "2000-10-01", value: "10" }] : [],
  }));
  const historical = await execute("fred_series_data", { series_id: "GDP", end_date: "2000-12-31" });
  expect(historical.dataType).toBe("timeseries");
  await expect(execute("fred_series_data", { series_id: "GDP", start_date: "2001-01-01", end_date: "2000-12-31" })).rejects.toThrow(/date range/i);
});

it("15 exposes total, returned size, and an observation offset for continuation", async () => {
  const observations = ["2024-06-03", "2024-06-04", "2024-06-05"].map((date, i) => ({ date, value: String(i) }));
  get.mockImplementation(async (_path, { offset = 0, limit }) => ({ count: 3, offset, limit, observations: observations.slice(offset, offset + limit) }));
  const args = { series_id: "DGS10", start_date: "2024-06-01", end_date: "2024-06-06", sort_order: "asc", limit: 2 };
  const first = await execute("fred_series_data", args);
  expect(first.meta).toMatchObject({ returnedCount: 2, total: 3, nextOffset: 2 });
  const second = await execute("fred_series_data", { ...args, offset: first.meta.nextOffset });
  expect(second.data.rows).toEqual([["2024-06-05", "2"]]);
  expect(get.mock.lastCall?.[1].offset).toBe(2);
  const empty = await execute("fred_series_data", { ...args, offset: 3 });
  expect(empty).toMatchObject({ dataType: "empty", meta: { offset: 3, returnedCount: 0, total: 3 } });
});

it("16 keeps real-time bounds and omits stats for mixed revisions", async () => {
  const observations = [
    { date: "2020-01-01", value: "100", realtime_start: "2020-04-29", realtime_end: "2020-05-27" },
    { date: "2020-01-01", value: "120", realtime_start: "2020-05-28", realtime_end: "2020-06-30" },
  ];
  get.mockResolvedValue({ count: 2, observations });
  const query = { series_id: "GDP", start_date: "2020-01-01", end_date: "2020-03-31", realtime_start: "2020-04-29", realtime_end: "2020-06-30" };
  const answer = await execute("fred_series_data", query);
  expect(answer.dataType).toBe("table");
  expect(answer.stats).toBeUndefined();
  for (const field of ["realtime_start", "realtime_end"]) {
    const i = answer.data.columns.indexOf(field);
    expect(answer.data.rows.map((row: string[]) => row[i])).toEqual(observations.map(row => row[field as keyof typeof row]));
  }
});
