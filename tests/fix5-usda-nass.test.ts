import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache, getCount } from "../src/apis/usda-nass/sdk.js";
import { tools } from "../src/apis/usda-nass/tools.js";

beforeEach(() => {
  vi.stubEnv("USDA_NASS_API_KEY", undefined);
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

it("19 requests annual national or state prices explicitly", async () => {
  const national = { agg_level_desc: "NATIONAL", Value: "4.0", unit_desc: "$ / BU" };
  const state = { agg_level_desc: "STATE", state_alpha: "IA", Value: "4.3", unit_desc: "$ / BU" };
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const params = new URL(input).searchParams;
    expect(params.get("freq_desc")).toBe("ANNUAL");
    const scope = params.get("agg_level_desc");
    return Response.json({ data: scope === "NATIONAL" ? [national] : scope === "STATE" ? [state] : [national, state] });
  }));
  const args = { commodity: "CORN", year: 2024 };
  expect((await execute("usda_prices", args)).data.rows).toHaveLength(1);
  expect((await execute("usda_prices", { ...args, state: "IA" })).meta).toMatchObject({ frequency: "ANNUAL", geographyLevel: "STATE" });
});

it("20 registers the QuickStats count with the same filters as the query", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input);
    expect(url.pathname).toMatch(/\/get_counts\/?$/);
    expect(url.searchParams.get("agg_level_desc")).toBe("COUNTY");
    return Response.json({ count: "27" });
  }));
  const count = tools.find(tool => tool.name === "usda_ag_count");
  expect(count?.parameters).toBe(tools.find(tool => tool.name === "usda_ag_query")!.parameters);
  const result = await execute("usda_ag_count", { agg_level_desc: "COUNTY" });
  expect(result.record).toMatchObject({ count: 27, queryLimit: 50000 });
});

it("21 parses documented string counts and rejects malformed counts", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const year = new URL(input).searchParams.get("year");
    return Response.json({ count: year === "2023" ? "5.2" : year === "2024" ? "5" : "27" });
  }));
  const commodity_desc = "CORN";
  expect(await getCount({ commodity_desc }) + await getCount({ commodity_desc, year: 2024 })).toBe(32);
  await expect(getCount({ commodity_desc, year: 2023 })).rejects.toThrow(/invalid.*count/i);
});

it("22 retains county identifiers and subannual periods in projected results", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const params = new URL(input).searchParams;
    const data = params.get("agg_level_desc") === "COUNTY"
      ? [{ county_name: "01", county_ansi: "001" }, { county_name: "02", county_ansi: "003" }]
      : [{ reference_period_desc: "JAN", freq_desc: "MONTHLY" }, { reference_period_desc: "FEB", freq_desc: "MONTHLY" }];
    return Response.json({ data: data.map(row => ({ ...row, year: 2024, Value: "4" })) });
  }));
  const county = await execute("usda_ag_query", { agg_level_desc: "COUNTY" });
  const months = await execute("usda_ag_query", { freq_desc: "MONTHLY" });
  expect(county.data.rows.map((row: unknown[]) => row[county.data.columns.indexOf("county")])).toEqual(["01", "02"]);
  expect(county.data.rows.map((row: unknown[]) => row[county.data.columns.indexOf("countyAnsi")])).toEqual(["001", "003"]);
  expect(months.data.rows.map((row: unknown[]) => row[months.data.columns.indexOf("period")])).toEqual(["JAN", "FEB"]);
  expect(months.data.columns).toContain("frequency");
});
