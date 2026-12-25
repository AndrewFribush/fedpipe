import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache } from "../src/apis/space-weather/sdk.js";
import { tools } from "../src/apis/space-weather/tools.js";

beforeEach(() => clearCache());
afterEach(() => vi.unstubAllGlobals());

async function execute(toolName: string, args: Record<string, unknown> = {}) {
  const tool = tools.find(candidate => candidate.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it.each([
  [[], 50, /no usable Ap observations/i],
  [[-1], 50, /no usable Ap observations/i],
  [[12], 50, /no Ap observations meeting/i],
  [[90], 100, /no Ap observations meeting/i],
])("23 separates missing readings %j from readings below %s", async (values, min_ap, expected) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ datetime: values.map(() => "2026-12-01T00:00:00Z"), Ap: values })));
  const output = await execute("space_weather_geomagnetic", { start: "2026-12-01", end: "2026-12-01", min_ap });
  expect(output.summary).toMatch(expected);
  expect(output.summary).not.toMatch(/quiet/i);
  expect(output.meta).toMatchObject({ minValue: min_ap, sourceFailed: false });
});

const kp = [
  { time_tag: "2026-11-30 21:00:00", Kp: 8 },
  { time_tag: "2026-12-01 06:00:00", Kp: 3 },

  { time_tag: "2026-12-02 00:00:00", Kp: 2 },
];

function mockNoaa(scales: unknown, observations: unknown = kp) {
  vi.stubGlobal("fetch", vi.fn(async (input: string) =>
    Response.json(new URL(input).pathname.endsWith("noaa-scales.json") ? scales : observations)));
}

it("24 uses a rolling window ending at the latest valid UTC Kp timestamp", async () => {
  mockNoaa({ "-1": {} });
  const output = await execute("space_weather_current");
  expect(output.record).toMatchObject({ kp_now: 2, kp_max_24h: 3, kp_window_end: "2026-12-02T00:00:00.000Z" });
});

it("25 distinguishes missing and invalid NOAA bands from explicit zero", async () => {
  mockNoaa({ "-1": {} });
  const missing = await execute("space_weather_current");
  expect(missing.record).toMatchObject({
    geomagnetic_storm_G: "unavailable", solar_radiation_S: "unavailable", radio_blackout_R: "unavailable",
  });

  clearCache();
  mockNoaa({});
  expect((await execute("space_weather_current")).record.geomagnetic_storm_G).toBe("unavailable");

  clearCache();
  mockNoaa({ "-1": { G: { Scale: "0", Text: "none" }, S: { Scale: 6 }, R: { Scale: 0 } } });
  const mixed = await execute("space_weather_current");
  expect(mixed.record).toMatchObject({
    geomagnetic_storm_G: "0 (none)", solar_radiation_S: "unavailable", radio_blackout_R: "0",
  });
});

it("24 reads NOAA's column-header format and ignores invalid timestamps", async () => {
  mockNoaa({}, [
    ["time_tag", "Kp", "station_count"],
    ["2026-12-02 00:00:00", "2", "6"],
    ["2026-12-01 00:00:00", "9", "6"],
    ["invalid", "8", "6"],
    ["2026-12-01 03:00:00", "3", "6"],
  ]);
  const output = await execute("space_weather_current");
  expect(output.record).toMatchObject({ kp_now: 2, kp_max_24h: 3, kp_window_observations: 2 });
});
