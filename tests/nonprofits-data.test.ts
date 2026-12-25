import { expect, it, vi } from "vitest";
import { searchNonprofits } from "../src/apis/nonprofits/sdk.js";
import { tools } from "../src/apis/nonprofits/tools.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it("returns a nine-digit string from search and financials even when the source sends a numeric EIN", async () => {
  get.mockImplementation(async (path: string) => path.endsWith("/search.json")
    ? { organizations: [{ ein: 12345678, strein: "01-2345678" }] }
    : { organization: { ein: 12345678 } });
  expect((await searchNonprofits({ query: "test" })).hits[0].ein).toBe("012345678");
  expect((await execute("nonprofits_search", { query: "test" })).data.items[0].ein).toBe("012345678");
  const detail = await execute("nonprofit_financials", { ein: "01-2345678" });
  expect(detail.record.ein).toBe("012345678");
  expect(detail.summary).toContain("EIN 012345678");
});

it("applies the years limit to distinct tax years and prefers the latest dated version of a tax period", async () => {
  get.mockResolvedValue({
    organization: { ein: 12345678 },
    filings_with_data: [
      { tax_prd_yr: 2024, tax_prd: 202412, filing_date: "2025-03-11", formtype: 0, totrevenue: 100 },
      { tax_prd_yr: 2024, tax_prd: 202412, filing_date: "2025-06-01", formtype: 0, totrevenue: 150 },
      { tax_prd_yr: 2023, tax_prd: 202312, formtype: 0, totrevenue: 90 },
      { tax_prd_yr: 2022, tax_prd: 202212, formtype: 0, totrevenue: 60 },
    ],
  });
  const detail = await execute("nonprofit_financials", { ein: "012345678", years: 2 });
  expect(detail.record.filings.map((filing: { year: number; revenue: string }) => [filing.year, filing.revenue])).toEqual([[2024, "$150"], [2023, "$90"]]);
  expect(detail.summary).toMatch(/2 of 3.*tax years/i);
});

it("labels competing same-period filings when the source does not identify the current version", async () => {
  get.mockResolvedValue({
    organization: { ein: 12345678 },
    filings_with_data: [
      { tax_prd_yr: 2024, tax_prd: 202412, formtype: 0, totrevenue: 100 },
      { tax_prd_yr: 2024, tax_prd: 202412, formtype: 0, totrevenue: 150 },
    ],
  });
  const detail = await execute("nonprofit_financials", { ein: "012345678", years: 1 });
  expect(detail.record.filings).toHaveLength(2);
  expect(detail.summary).toMatch(/multiple.*filings.*same tax period/i);
  expect(detail.summary).not.toContain("revenue $100");
});

it("rejects a malformed detail response instead of returning an empty successful organization", async () => {
  get.mockResolvedValue({ filings_with_data: [] });
  await expect(execute("nonprofit_financials", { ein: "012345678" })).rejects.toThrow(/organization record/i);
});
