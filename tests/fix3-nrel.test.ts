import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/nrel/tools.js";

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fedpipe-fix3-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
  vi.stubEnv("DATA_GOV_API_KEY", undefined);
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function fixture(body: object) {
  const fetch = vi.fn(async (_url: string) => Response.json(body));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function call(tool: string, args: object) {
  const entry = tools.find(t => t.name === tool)!;
  return JSON.parse(await entry.execute(entry.parameters.parse(args), {}));
}

it("labels utility prices as 2012 annual averages with their source", async () => {
  fixture({ metadata: { sources: ["Ventyx Research (2012)"] }, outputs: { residential: 0.123, commercial: 0.09, industrial: 0.07, utility_name: "U1" } });
  const result = await call("nrel_utility_rates", { lat: 35.45, lon: -82.98 });
  expect(result.summary).toMatch(/2012 annual average/);
  expect(result.record).toMatchObject({ residential: 0.123, referenceYear: 2012, unit: "USD/kWh", sourceMetadata: { sources: ["Ventyx Research (2012)"] } });
});

it("labels solar values with the model period and unit", async () => {
  fixture({ metadata: { sources: ["Perez-SUNY/NREL, 2012"] }, outputs: { avg_ghi: { annual: 5 } } });
  const result = await call("nrel_solar", { lat: 40, lon: -105 });
  expect(result.record).toMatchObject({ referenceYears: "1998-2009", unit: "kWh/m²/day", sourceMetadata: { sources: ["Perez-SUNY/NREL, 2012"] } });
});

it("reports all 51 displayed station rows out of 53", async () => {
  fixture({ total_results: 53, fuel_stations: Array.from({ length: 51 }, (_, i) => ({ id: i, zip: "02108" })) });
  const result = await call("nrel_fuel_stations", { state: "MA", fuel_type: "ELEC", limit: 51 });
  expect(result.summary).toContain("showing 51");
  expect(result.data.rows).toHaveLength(51);
});

it("routes ZIP radius searches to nearest and statewide searches to All Stations", async () => {
  const fetch = fixture({ total_results: 0, fuel_stations: [] });
  await call("nrel_fuel_stations", { state: "MA", zip: "02108", radius: 2 });
  await call("nrel_fuel_stations", { state: "MA" });
  const urls = fetch.mock.calls.map(([url]) => new URL(url));
  expect(urls.map(u => u.pathname)).toEqual(["/api/alt-fuel-stations/v1/nearest.json", "/api/alt-fuel-stations/v1.json"]);
  expect(urls[0].searchParams.get("location")).toBe("02108");
  expect(urls[0].searchParams.get("radius")).toBe("2");
});
