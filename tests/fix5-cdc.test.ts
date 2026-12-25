import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache } from "../src/apis/cdc/sdk.js";
import { tools } from "../src/apis/cdc/tools.js";
import { prompts } from "../src/apis/cdc/prompts.js";

beforeEach(() => clearCache());
afterEach(() => vi.unstubAllGlobals());

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(candidate => candidate.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

function mockRows(rowsForQuery: (query: URLSearchParams) => Record<string, unknown>[]) {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const params = new URL(input).searchParams;
    return Response.json(rowsForQuery(params).slice(0, Number(params.get("$limit"))));
  }));
}

it("06 filters for crude county prevalence before the limit", async () => {
  const rows = [
    { data_value_type: "Age-adjusted prevalence", data_value: "28.1" },
    { data_value_type: "Crude prevalence", data_value: "22.5" },
  ];
  mockRows(params => /data_value_type = 'Crude prevalence'/i.test(params.get("$where") ?? "") ? rows.slice(1) : rows);

  const output = await execute("cdc_places_health", { state: "MA", measure: "OBESITY", limit: 1 });
  expect(output.data.rows.map((row: unknown[]) => row[output.data.columns.indexOf("data_value")])).toEqual(["22.5"]);
});

it("07 identifies city survey years, release and scope", async () => {
  mockRows(() => [{ obesity_crudeprev: "24.0" }]);
  const output = await execute("cdc_places_city", { state: "MA" });
  expect(output.meta).toMatchObject({ releaseYear: 2019, surveyYears: [2016, 2017], measureCount: 27, unit: "%" });
  expect(tools.find(tool => tool.name === "cdc_places_city")!.description).toMatch(/27 measures/);
});

it("08 identifies the trailing annual mortality window in description, schema and reply", async () => {
  mockRows(params => {
    expect(params.get("$where")).toContain("time_period = '12 months ending with quarter'");
    return [{ time_period: "12 months ending with quarter", rate_overall: "300", unit: "Deaths per 100,000 population" }];
  });
  const tool = tools.find(tool => tool.name === "cdc_mortality_rates")!;
  const output = await execute(tool.name, { quarter: "2024 Q4" });
  expect(tool.description).toMatch(/12 months/);
  expect(tool.parameters.shape.quarter.description).toMatch(/12.month/);
  expect(output.summary).toMatch(/12 months ending (?:with )?2024 Q4/);
});

it("09 reports a truncated weekly page only when a look-ahead week exists", async () => {
  mockRows(() => [3, 2, 1].map(mmwr_week => ({ mmwr_week })));
  const partial = await execute("cdc_weekly_deaths", { year: 2024, limit: 2 });
  expect(partial.data).toMatchObject({ total: null, truncated: true });
  expect(partial.data.rows).toHaveLength(2);
  expect(partial.meta).toMatchObject({ returnedCount: 2, moreAvailable: true });
  const complete = await execute("cdc_weekly_deaths", { year: 2024, limit: 3 });
  expect(complete.data).toMatchObject({ total: 3, truncated: false });
});

it("10 follows the national prompt with only national distinct causes", async () => {
  const national = Array.from({ length: 10 }, (_, i) => ({ cause_name: String(i + 1), state: "United States", deaths: 100 - i }));
  mockRows(params => {
    const where = params.get("$where") ?? "";
    const rows = [{ cause_name: "All causes", state: "United States", deaths: 900 }, ...national];
    if (!where.includes("'United States'")) rows.unshift({ cause_name: "All causes", state: "California", deaths: 1000 });
    return /cause_name != 'All causes'/i.test(where) ? rows.filter(row => row.cause_name !== "All causes") : rows;
  });

  const prompt = await prompts.find(prompt => prompt.name === "health_overview")!.load({} as never);
  const match = String(prompt).match(/cdc_causes_of_death\((\{[^\n]+\})\)/);
  const args = match ? JSON.parse(match[1]) : { year: 2017, limit: 10 };
  const output = await execute("cdc_causes_of_death", args);
  expect(output.data.rows.map((row: unknown[]) => row[output.data.columns.indexOf("cause_name")])).toEqual(national.map(row => row.cause_name));
});
