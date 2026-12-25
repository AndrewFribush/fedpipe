import { beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/sec/tools.js";

const { get, getText } = vi.hoisted(() => ({ get: vi.fn(), getText: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get, getText }) }));
beforeEach(() => { get.mockReset(); getText.mockReset(); });

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}
function fact(start: string, end: string, filed: string, val: number, form: string) {
  return { start, end, filed, val, form, accn: "001", fy: Number(end.slice(0, 4)), fp: "Q3" };
}
const conceptArgs = { cik: "1002", concept: "Revenues" };

it("SEC-01 computes annual growth across fiscal periods using the latest filing version", async () => {
  const units = { USD: [
    fact("2022-01-01", "2022-12-31", "2023-02-01", 100, "10-K"),
    fact("2023-01-01", "2023-12-31", "2024-02-01", 120, "10-K"),
    fact("2023-01-01", "2023-12-31", "2025-02-01", 125, "10-K"),
  ] };
  get.mockResolvedValue({ facts: { "us-gaap": { Revenues: { units } } } });
  const result = await execute("sec_company_financials", { cik: "1001", metric: "Revenues" });
  expect(result.record.unit).toBe("USD");
  expect(result.record.annual.map((row: any) => [row.period, row.value, row.yoyChange ?? null]))
    .toEqual([["2022-12-31", 100, null], ["2023-12-31", 125, 25]]);
});

it("SEC-02 separates standalone quarters from year-to-date facts with the same end date", async () => {
  get.mockResolvedValue({ units: { USD: [
    fact("2025-01-01", "2025-09-30", "2025-10-15", 300, "10-Q"),
    fact("2025-07-01", "2025-09-30", "2025-10-15", 110, "10-Q"),
  ] } });
  const result = await execute("sec_company_concept", conceptArgs);
  expect(result.record.quarterly).toEqual([expect.objectContaining({ start: "2025-07-01", period: "2025-09-30", value: 110 })]);
  expect(result.record.yearToDate).toEqual([expect.objectContaining({ start: "2025-01-01", period: "2025-09-30", value: 300 })]);
});

it("SEC-03 discloses the preview cap and can request the missing early periods", async () => {
  get.mockResolvedValue({ units: { USD: Array.from({ length: 13 }, (_, i) => {
    const year = 2012 + i;
    return fact(`${year}-01-01`, `${year}-03-31`, `${year}-05-01`, i, "10-Q");
  }) } });
  const preview = await execute("sec_company_concept", conceptArgs);
  expect(preview.meta).toMatchObject({ quarterlyTotal: 13, quarterlyShown: 12, truncated: true });
  const early = await execute("sec_company_concept", { ...conceptArgs, start_date: "2012-01-01", end_date: "2012-12-31" });
  expect(early.record.quarterly).toEqual([expect.objectContaining({ period: "2012-03-31", value: 0 })]);
  expect(early.meta).toMatchObject({ quarterlyTotal: 1, quarterlyShown: 1, truncated: false });
});

it("SEC-04 discloses partial Form 4 reads and rejects an entirely unreadable batch", async () => {
  get.mockResolvedValue({ cik: "1004", filings: { recent: {
    form: ["4", "4"], filingDate: ["2025-12-05", "2025-12-04"],
    accessionNumber: ["002", "001"], primaryDocument: ["form.xml", "form.xml"],
  } } });
  getText.mockImplementation(async (path: string) => {
    if (path.includes("/002/")) throw new Error("HTTP 403");
    return `<ownershipDocument><nonDerivativeTable><nonDerivativeTransaction>
      <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
      <transactionAmounts><transactionShares><value>10</value></transactionShares>
      <transactionPricePerShare><value>2</value></transactionPricePerShare></transactionAmounts>
      </nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>`;
  });
  const result = await execute("sec_insider_transactions", { cik: "1004", filings: 2 });
  expect(result.summary).toMatch(/1 of 2.*1 unavailable/);
  expect(result.meta.summary.openMarketBuys.value).toBe(20);
  expect(result.meta.unavailableFilings).toEqual([{ accessionNumber: "002", reason: "HTTP 403" }]);
  await expect(execute("sec_insider_transactions", { cik: "1004", filings: 1 })).rejects.toThrow(/403/);
});

it("SEC-05 excludes insider filings before applying the default result limit", async () => {
  const form = [...Array(100).fill("4"), "8-K"];
  get.mockResolvedValue({ filings: { recent: {
    form, filingDate: form.map(() => "2025-12-31"), accessionNumber: form.map((_, index) => String(index)),
  } } });
  const result = await execute("sec_recent_filings", { cik: "1005", limit: 1 });
  expect(result.data.items[0]).toMatchObject({ form: "8-K", accessionNumber: "100" });
});
