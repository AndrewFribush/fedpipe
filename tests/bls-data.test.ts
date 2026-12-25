import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/bls/tools.js";

const { getText, post } = vi.hoisted(() => ({ getText: vi.fn(), post: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ getText, post }) }));

it.each(["bls_county_wages", "bls_industry_wages"])("%s ranks all matching rows before limiting and states the total", async toolName => {
  const areaQuery = toolName === "bls_county_wages";
  getText.mockResolvedValue([
    "area_fips,industry_code,own_code,year,qtr,annual_avg_emplvl",
    ...Array.from({ length: 150 }, (_, i) => [
      areaQuery ? "48001" : String(48001 + i), areaQuery ? String(100 + i) : "5415",
      "5", "2024", "A", i === 139 ? 10_000 : i,
    ].join(",")),
  ].join("\n"));
  const tool = tools.find(tool => tool.name === toolName)!;
  const args = tool.parameters.parse({ year: 2024, quarter: "a", ...(areaQuery ? { area: "48001" } : { state: "TX", industry_code: "5415" }) });
  const result = JSON.parse(await tool.execute(args, {} as never) as string);
  expect(result.data.rows[0][result.data.columns.indexOf("employment")]).toBe(10_000);
  expect(result.data.rows).toHaveLength(100);
  expect(result.data.total).toBe(150);
  expect(result.summary).toMatch(/2024 annual.*showing 100 of 150/i);
});

it("keeps valid zero values and reports missing series and the years queried", async () => {
  post.mockResolvedValue({ Results: { series: [{ seriesID: "A", data: [{ year: "2025", period: "M01", value: "0" }] }] } });
  const tool = tools.find(t => t.name === "bls_series_data")!;
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ series_ids: "A,B", start_year: 2024, end_year: 2025 }), {} as never) as string);
  expect(result.data.rows[0][result.data.columns.indexOf("value")]).toBe(0);
  expect(result.summary).toMatch(/2024.*2025.*B/);
});

it.each([
  ["bls_cpi_breakdown", "CUUR0000SA0", "value", "yoyPercent", 10, -100],
  ["bls_employment_by_industry", "CES0000000001", "valueThousands", "yoyChangeThousands", 10.4, -10.4],
])("%s uses latest comparable month and preserves data precision", async (toolName, seriesID, value, yoy, previous, change) => {
  post.mockResolvedValue({ Results: { series: [{ seriesID, data: [
    { year: "2025", period: "M13", value: "99" },
    { year: "2024", period: "M12", value: String(previous) },
    { year: "2025", period: "M12", value: "0" },
  ] }] } });
  const tool = tools.find(t => t.name === toolName)!;
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ start_year: 2024, end_year: 2025 }), {} as never) as string);
  expect(result.data.rows[0][result.data.columns.indexOf("period")]).toBe("2025-M12");
  expect(result.data.rows[0][result.data.columns.indexOf(value)]).toBe(0);
  expect(result.data.rows[0][result.data.columns.indexOf(yoy)]).toBe(change);
  expect(result.summary).toMatch(/2024.*2025/);
});

it("preserves QCEW suppression as missing data while ranking real zero employment", async () => {
  getText.mockResolvedValue([
    "area_fips,industry_code,own_code,year,qtr,disclosure_code,month3_emplvl,total_qtrly_wages",
    "48001,5415,5,2024,1,N,0,0",
    "48003,5415,5,2024,1,,0,0",
  ].join("\n"));
  const tool = tools.find(t => t.name === "bls_industry_wages")!;
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ industry_code: "5415", year: 2024 }), {} as never) as string);
  expect(result.data.rows.map((row: unknown[]) => row[result.data.columns.indexOf("employment")])).toEqual([0, null]);
});

it("states default ownership and explains that state and county rows can overlap", async () => {
  getText.mockResolvedValue("area_fips,industry_code,own_code,month3_emplvl\n48000,5415,5,30\n48001,5415,5,10");
  const tool = tools.find(t => t.name === "bls_industry_wages")!;
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ industry_code: "5415", state: "TX", year: 2024 }), {} as never) as string);
  expect(result.summary).toMatch(/Q1.*private.*state and county.*overlap/i);
});
