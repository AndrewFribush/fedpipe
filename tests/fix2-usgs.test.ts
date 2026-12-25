import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/usgs/tools.js";

const { get, getText } = vi.hoisted(() => ({ get: vi.fn(), getText: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get, getText }) }));

async function execute(name: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === name)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

it("09 exposes one-based earthquake page continuation and labels returned earthquakes", async () => {
  const features = [5, 6].map(mag => ({ properties: { mag }, geometry: { coordinates: [0, 0, 4] } }));
  get.mockImplementation(async (_path, { offset = 1, limit }) => ({ metadata: { count: 1 }, features: features.slice(offset - 1, offset - 1 + limit) }));
  const query = { starttime: "2024-06-01", endtime: "2024-06-03", limit: 1 };
  const first = await execute("usgs_earthquakes", query);
  expect(first.summary).toMatch(/1 earthquake.*returned/i);
  expect(first.meta).toMatchObject({ offset: 1, limit: 1, nextOffset: 2, returnedCount: 1, totalScope: "returned page" });
  const second = await execute("usgs_earthquakes", { ...query, offset: first.meta.nextOffset });
  expect(second.data.items[0].magnitude).toBe(6);
});

it("10 states the USGS default and explicit count windows", async () => {
  get.mockImplementation(async (_path, params) => ({ count: params.starttime ? 3 : 17 }));
  const defaults = await execute("usgs_earthquake_count", { minmagnitude: 5 });
  expect(defaults.summary).toMatch(/past 30 days/i);
  expect(defaults.record).toMatchObject({ count: 17, unit: "earthquakes" });
  const dated = await execute("usgs_earthquake_count", { starttime: "2024-06-01", endtime: "2024-06-03" });
  expect(dated.record).toMatchObject({ count: 3, period: { starttime: "2024-06-01", endtime: "2024-06-03" } });
});

it("11 preserves leading-zero site IDs from rows in source order", async () => {
  getText.mockResolvedValue("site_no\tmonth_nu\tday_nu\tmean_va\n8s\t2n\t2n\t8n\n01647000\t6\t1\t8400\n01646500\t6\t1\t300");
  const answer = await execute("usgs_water_statistics", { sites: "01646500,01647000", month: 6, day: 1 });
  const site = answer.data.columns.indexOf("site_no");
  const mean = answer.data.columns.indexOf("mean");
  expect(answer.data.rows.map((row: unknown[]) => [row[site], row[mean]])).toEqual([["01647000", "8400"], ["01646500", "300"]]);
});

it("12 forwards the advertised HUC and county filters", async () => {
  get.mockResolvedValue({ value: { timeSeries: [] } });
  getText.mockResolvedValue("site_no\thuc_cd\n8s\t8s\n01646500\t02070008");
  await execute("usgs_water_data", { huc: "02070008" });
  expect(get.mock.lastCall).toMatchObject(["/iv/", { huc: "02070008" }]);
  await execute("usgs_water_data", { county_cd: "01001" });
  expect(get.mock.lastCall).toMatchObject(["/iv/", { countyCd: "01001" }]);
  await execute("usgs_water_sites", { huc: "02070008" });
  expect(getText.mock.lastCall).toMatchObject(["/site/", { huc: "02070008" }]);
});
