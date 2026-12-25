import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/nonprofits/tools.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function financials(years: number) {
  const tool = tools.find(tool => tool.name === "nonprofit_financials")!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse({ ein: "12-3456789", years }), {} as never) as string);
}

it("34 exposes PDF-only filings and merges the PDF for a matching extracted return", async () => {
  get.mockResolvedValue({
    organization: { ein: 123456789 },
    filings_with_data: [{ tax_prd: 202312, tax_prd_yr: 2023, formtype: 2, totrevenue: 0 }],
    filings_without_data: [
      { tax_prd: 202412, tax_prd_yr: 2024, formtype: 2, pdf_url: "https://example.test/2024.pdf" },
      { tax_prd: 202312, tax_prd_yr: 2023, formtype: 2, pdf_url: "https://example.test/2023.pdf" },
    ],
  });
  const answer = await financials(2);
  expect(answer.record.filings).toMatchObject([
    { taxPeriod: "202412", form: "990-PF", pdf: "https://example.test/2024.pdf", hasFinancialExtract: false },
    { taxPeriod: "202312", form: "990-PF", pdf: "https://example.test/2023.pdf", hasFinancialExtract: true, revenue: "$0" },
  ]);
  expect(answer.record.filings[0].revenue).toBeNull();
});

it("35 orders full fiscal periods and selects distinct filing years", async () => {
  get.mockResolvedValue({
    organization: { ein: 123456789 },
    filings_with_data: [202401, 202412, 202312].map(tax_prd => ({
      tax_prd, tax_prd_yr: Math.floor(tax_prd / 100), formtype: 0, totrevenue: tax_prd,
    })),
  });
  for (const [years, periods] of [[1, ["202412", "202401"]], [2, ["202412", "202401", "202312"]]] as const) {
    const answer = await financials(years);
    expect(answer.record.filings.map((row: { taxPeriod: string }) => row.taxPeriod)).toEqual(periods);
    expect(answer.record.taxYearsReturned).toBe(years);
  }
});
