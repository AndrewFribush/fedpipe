import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/bea/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  const output = JSON.parse(await tool.execute(tool.parameters.parse(input), {} as never) as string);
  const columns: string[] = output.data?.columns ?? [];
  const rows = output.data?.rows ?? [];
  return { ...output, rows: rows.map((row: unknown[]) =>
    Object.fromEntries(columns.map((column, i) => [column, row[i]]))) };
}

function regional(value: string, unit: string, unitMult: string, i = 0) {
  return { GeoName: `Area ${i}`, GeoFips: String(i), TimePeriod: "2024",
    DataValue: value, CL_UNIT: unit, UNIT_MULT: unitMult };
}
function feed(Data: unknown[], industry = false) {
  get.mockResolvedValue({ BEAAPI: { Results: industry ? [{ Data }] : { Data } } });
}

it("01 labels per capita income and population using the selected line and source units", async () => {
  feed([regional("50,123", "Dollars", "0")]);
  const income = await call("bea_personal_income", { year: "2024" });
  expect(income.meta).toMatchObject({ unit: "dollars per person", year: "2024" });
  expect(income.rows[0].value).toBe(50123);
  feed([regional("33,000", "Number of persons", "0")]);
  const population = await call("bea_personal_income", { year: "2024", line_code: "2" });
  expect(population.meta).toMatchObject({ unit: "persons", measure: "Population" });
  expect(population.rows[0].value).toBe(33000);
});

it("02 preserves chained-dollar units and puts actual millions in gdpMillions", async () => {
  feed([regional("250,000,000", "Thousands of chained 2017 dollars", "3")]);
  const result = await call("bea_gdp_by_state", { table_name: "SAGDP9", year: "2024" });
  expect(result.meta.unit).toBe("thousands of chained 2017 dollars");
  expect(result.rows[0]).toMatchObject({ value: 250000000, gdpMillions: 250000, unitMultiplier: 3 });
});

it.each([
  "bea_gdp_national", "bea_nipa_underlying_detail", "bea_fixed_assets",
])("03 %s retains all twelve observations", async toolName => {
  const periods = Array.from({ length: 12 }, (_, i) => `${2022 + Math.floor(i / 4)}Q${i % 4 + 1}`);
  feed(periods.map(TimePeriod => ({ TimePeriod, SeriesCode: "1", DataValue: "1" })));
  const result = await call(toolName, { year: "2022,2023,2024" });
  expect(JSON.parse(result.rows[0].observations).map((o: { period: string }) => o.period)).toEqual(periods);
  expect(result.data.truncated).toBe(false);
});

it.each(["bea_gdp_by_industry", "bea_underlying_gdp_by_industry"])("04 %s preserves each industry and its observations", async toolName => {
  feed(Array.from({ length: 26 * 20 }, (_, i) => ({
    Industry: String(i % 26), IndustrYDescription: `Industry ${i % 26}`,
    Year: String(2005 + Math.floor(i / 26)), DataValue: "1",
  })), true);
  const result = await call(toolName, { industry: "ALL", year: "ALL" });
  expect(result.data).toMatchObject({ total: 26, truncated: false });
  expect(result.rows[25].industry).toBe("Industry 25");
  expect(JSON.parse(result.rows[25].observations)).toHaveLength(20);
});

it("05 returns all 56 areas and identifies the period selected", async () => {
  feed(Array.from({ length: 56 }, (_, i) => regional(String(i + 1), "Dollars", "0", i)));
  const result = await call("bea_personal_income", { table_name: "CAINC1", geo_fips: "COUNTY", year: "2024" });
  expect(result.data).toMatchObject({ total: 56, truncated: false });
  expect(result.rows.at(-1)).toMatchObject({ name: "Area 0", value: 1 });
  expect(result.meta.year).toBe("2024");
});

it("06 keeps positive, zero and negative values and omits suppressed rows from the ranking", async () => {
  feed(["-0.20", "0", "+0.40", "(D)"].map((v, i) => regional(v, "Percentage points", "0", i)));
  const result = await call("bea_gdp_by_state", { table_name: "SAGDP11", line_code: "2", year: "2024" });
  expect(result.rows.map((row: { value: number }) => row.value)).toEqual([0.4, 0, -0.2]);
  expect(result.meta).toMatchObject({ unit: "percentage points", missingValues: 1 });
});

it.each([
  "bea_international_transactions", "bea_international_investment", "bea_intl_services_trade",
])("03 sibling %s keeps every observation and the reported scale", async toolName => {
  const periods = Array.from({ length: 16 }, (_, i) => String(2009 + i));
  feed(periods.map(TimePeriod => ({ TimePeriod, TimeSeriesId: "1", DataValue: "1", CL_UNIT: "Dollars", UNIT_MULT: "6" })));
  const result = await call(toolName, { year: "ALL" });
  const observations = JSON.parse(result.rows[0].observations);
  expect(observations.map((row: { period: string }) => row.period)).toEqual(periods);
  expect(observations[0]).toMatchObject({ unit: "Dollars", unitMultiplier: 6 });
});

it("rejects a missing data envelope and accepts a confirmed empty data array", async () => {
  get.mockResolvedValueOnce({ BEAAPI: { Results: {} } });
  await expect(call("bea_gdp_national", { year: "2024" })).rejects.toThrow(/without Data/);
  feed([]);
  expect((await call("bea_gdp_national", { year: "2024" })).dataType).toBe("empty");
});
