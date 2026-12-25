import { beforeEach, expect, it, vi } from "vitest";
import { prompts } from "../src/apis/noaa/prompts.js";
import { tools } from "../src/apis/noaa/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));
beforeEach(() => { get.mockReset(); });

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}
function station(id: string, lon: number, lat: number) {
  return { stations: [{ id }], centroid: { coordinates: [lon, lat] }, startDate: "1900-01-01", endDate: "2018-12-31" };
}
const climateArgs = {
  dataset_id: "GHCND", station_id: "USW00094728", start_date: "2026-02-04", end_date: "2026-02-05", datatypes: "TMAX,PRCP",
};
const daily = [
  { DATE: "2026-02-04", STATION: "USW00094728", TMAX: "70.0", PRCP: "2.00" },
  { DATE: "2026-02-05", STATION: "USW00094728", TMAX: "60.0", PRCP: "4.00" },
];

it.each([[61, -150, -149.3], [61, 179.8, -179.5]])(
  "NOAA-01 uses a true radius before limiting at latitude %s longitude %s", async (lat, lon, east) => {
    const candidates = [station("OUTSIDE", lon + 0.43, lat + 0.43), station("INSIDE", east, lat)];
    if (lon > 0) candidates[0].centroid.coordinates[0] -= 360;
    get.mockImplementation(async (_path, params) => {
      const [north, west, south, east] = params.bbox.split(",").map(Number);
      const matches = candidates.filter(r => {
        const [x, y] = r.centroid.coordinates;
        return y >= south && y <= north && x >= west && x <= east;
      });
      return { totalCount: matches.length, results: matches.slice(params.offset, params.offset + params.limit) };
    });
    const result = await execute("noaa_stations", { lat, lon, radius_km: 50, limit: 1 });
    expect(result.data?.items.map((row: any) => row.id)).toEqual(["INSIDE"]);
  },
);

it("NOAA-02 accepts an archive search interval and labels the default empty interval", async () => {
  get.mockImplementation(async (_path, query) => ({
    totalCount: Number(query.startDate === "1900-01-01"),
    results: query.startDate === "1900-01-01" ? [station("ARCHIVE", -72, 44)] : [],
  }));
  const missed = await execute("noaa_stations", { state: "VT" });
  const found = await execute("noaa_stations", { state: "VT", start_date: "1900-01-01", end_date: "2018-12-31" });
  expect(found.data?.items[0].id).toBe("ARCHIVE");
  expect(found.summary).toMatch(/1900-01-01.*2018-12-31/);
  expect(missed.summary).toMatch(/2020-01-01/);
});

it("NOAA-03 does not average temperatures with precipitation", async () => {
  get.mockResolvedValue(daily);
  const result = await execute("noaa_climate_data", climateArgs);
  expect(result.stats.mean ?? null).toBeNull();
  expect(result.meta.statistics).toEqual(expect.arrayContaining([
    expect.objectContaining({ datatype: "TMAX", unit: "°F", mean: 65 }),
    expect.objectContaining({ datatype: "PRCP", unit: "inches", mean: 3 }),
  ]));
});

it("NOAA-04 discloses the cut and displayed date range", async () => {
  get.mockResolvedValue(daily);
  const result = await execute("noaa_climate_data", { ...climateArgs, limit: 2 });
  expect(result.data).toMatchObject({ total: 4, truncated: true });
  expect(result.summary).toMatch(/showing 2 of 4/i);
  expect(result.meta).toMatchObject({ shownStartDate: "2026-02-04", shownEndDate: "2026-02-04" });
});

it("NOAA-05 directs callers to available station tools and uses standard-unit values", async () => {
  const prompt = await prompts.find(item => item.name === "climate_trends")!.load({ location: "NY" });
  for (const name of String(prompt).match(/\bnoaa_\w+/g) ?? []) {
    expect(tools.some(tool => tool.name === name)).toBe(true);
  }
  expect(prompt).toMatch(/°F.*inches/);
  get.mockResolvedValue([{ DATE: "2026-02", TAVG: "50", PRCP: "2" }]);
  const result = await execute("noaa_climate_data", { ...climateArgs, dataset_id: "GSOM" });
  expect(get.mock.calls[0][1].units).toBe("standard");
  expect(result.data.rows.map((row: unknown[]) => row[result.data.columns.indexOf("value")])).toEqual([50, 2]);
});

it("NOAA-01 uses the area-specific count and array centroid from the live search response", async () => {
  get.mockResolvedValue({
    count: 1, totalCount: 132895,
    results: [{ stations: [{ id: "INSIDE" }], centroid: [-150.02771, 61.16916], startDate: "2020-01-01" }],
  });
  const result = await execute("noaa_stations", { lat: 61, lon: -150, radius_km: 50 });
  expect(result.data.items[0]).toMatchObject({ id: "INSIDE", longitude: -150.02771, latitude: 61.16916 });
  expect(result.meta).toMatchObject({ candidatesChecked: 1, scanComplete: true, truncated: false });
  expect(get).toHaveBeenCalledTimes(1);
});
