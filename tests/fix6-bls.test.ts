import { beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/bls/tools.js";

const { getText, post } = vi.hoisted(() => ({ getText: vi.fn(), post: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ getText, post }) }));
beforeEach(() => { getText.mockReset(); post.mockReset(); });

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}
function column(result: any, key: string) {
  return result.data.rows.map((record: unknown[]) => record[result.data.columns.indexOf(key)]);
}

it("BLS-01 distinguishes reported zero from invalid and missing observations", async () => {
  const seriesID = "LAUCN483010000000004";
  post.mockResolvedValue({ status: "REQUEST_SUCCEEDED", Results: { series: [{ seriesID, data: [
    { year: "2025", period: "M01", value: "0" },
    { year: "2024", period: "M01", value: "4" },
    { year: "2024", period: "M02", value: " " },
    { year: "2024", period: "M03", value: "-" },
  ] }] } });
  const result = await execute("bls_series_data", { series_ids: seriesID, start_year: 2024, end_year: 2025 });
  expect(column(result, "value")).toEqual([0, 4, null, null]);
});

it("BLS-02 preserves tenths of a thousand jobs in year-over-year changes", async () => {
  post.mockResolvedValue({ status: "REQUEST_SUCCEEDED", Results: { series: [{ seriesID: "CES5000000001", data: [
    { year: "2025", period: "M01", value: "500.4" },
    { year: "2024", period: "M01", value: "500.0" },
  ] }] } });
  const result = await execute("bls_employment_by_industry", { start_year: 2024, end_year: 2025 });
  expect(column(result, "valueThousands")).toEqual([500.4]);
  expect(column(result, "yoyChangeThousands")).toEqual([0.4]);
});

it("BLS-03 exposes the pay location quotient in the county wages table", async () => {
  getText.mockResolvedValue("area_fips,industry_code,own_code,year,qtr,annual_avg_emplvl,avg_annual_pay,lq_avg_annual_pay\n17031,5415,5,2024,A,12,35000,1.56");
  const result = await execute("bls_county_wages", { area: "17031", year: 2024, quarter: "a" });
  expect(column(result, "lq_avg_pay")).toEqual([1.56]);
  expect(result.summary).toMatch(/2024 annual/);
});
