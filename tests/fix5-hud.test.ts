import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache } from "../src/apis/hud/sdk.js";
import { tools } from "../src/apis/hud/tools.js";

beforeEach(() => {
  vi.stubEnv("HUD_USER_TOKEN", undefined);
  clearCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function execute(toolName: string, args: Record<string, unknown>, data: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data })));
  const tool = tools.find(candidate => candidate.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it.each([
  ["hud_list_states", {}, { state_code: "VT", state_num: "05", state_name: "VT" }],
  ["hud_list_counties", { state: "VT" }, { fips_code: "0500199999", county_name: "01" }],
  ["hud_list_metro_areas", {}, { cbsa_code: "METRO00001M00001", area_name: "01" }],
])("11 unwraps and preserves string identifiers for %s", async (tool, args, row) => {
  const output = await execute(tool, args, [row]);
  expect(output.data.items).toEqual([row]);
});

it("12 returns metro-wide and ZIP Small Area FMRs in the entity record", async () => {
  const output = await execute("hud_fair_market_rents", { entity_id: "metro-fixture" }, {
    area_name: "01", year: "2025",
    basicdata: [
      { zip_code: "MSA level", "Two-Bedroom": 1400 },
      { zip_code: "00101", "Two-Bedroom": 2100 },
    ],
  });
  expect(output.record.rents).toMatchObject([
    { zip_code: "MSA level", twoBedroom: 1400 },
    { zip_code: "00101", twoBedroom: 2100 },
  ]);
});

it("13 keeps state FMR entity identifiers and distinct town labels", async () => {
  const output = await execute("hud_fair_market_rents", { state: "VT" }, {
    year: "2024",
    metroareas: [{ name: "01", code: "METRO00001M00001", rent_2br: 1100 }],
    counties: [
      { town_name: "02", metro_name: "01", county_name: "03", fips_code: "0500199999", rent_2br: 1200 },
      { town_name: "04", metro_name: "01", county_name: "03", fips_code: "0500399999", rent_2br: 1300 },
    ],
  });
  expect(output.data.items).toMatchObject([
    { area_name: "01", entity_id: "METRO00001M00001", twoBedroom: 1100 },
    { area_name: "02", entity_id: "0500199999", metro_name: "01", county_name: "03", twoBedroom: 1200 },
    { area_name: "04", entity_id: "0500399999", town_name: "04", twoBedroom: 1300 },
  ]);
});

it("14 keeps the fiscal year reported inside basicdata", async () => {
  const output = await execute("hud_fair_market_rents", { entity_id: "0500199999", year: 2017 }, {
    area_name: "01", basicdata: { year: "2017", "Two-Bedroom": 900 },
  });
  expect(output.record).toMatchObject({ year: "2017", twoBedroom: 900 });
});
