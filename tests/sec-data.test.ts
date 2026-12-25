import { beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/sec/tools.js";

const { get, getText } = vi.hoisted(() => ({ get: vi.fn(), getText: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get, getText }) }));
beforeEach(() => { get.mockReset(); getText.mockReset(); });

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it("requires an exact ticker in CIK arguments and labels partial search results", async () => {
  get.mockResolvedValue({ 0: { ticker: "ABCD", cik_str: 4321, title: "Org 1" } });
  const search = await execute("sec_ticker_lookup", { query: "AB" });
  expect(search.data.items[0].match).toBe("partial");
  await expect(execute("sec_company_search", { cik: "AB" })).rejects.toThrow(/exact ticker/i);
  expect(get.mock.calls.every(([path]) => path === "/files/company_tickers.json")).toBe(true);
});

function fact(start: string, end: string, filed: string, val: number, form: string) {
  return { start, end, filed, val, form, accn: "001", fy: 2025, fp: "Q3" };
}

it.each(["sec_company_financials", "sec_company_concept"])("%s returns one latest observation per comparable period", async toolName => {
  const items = [
    fact("2025-01-01", "2025-12-31", "2026-02-15", 130, "10-K/A"),
    fact("2025-01-01", "2025-09-30", "2025-10-01", 80, "10-Q"),
    fact("2025-07-01", "2025-09-30", "2025-10-01", 30, "10-Q"),
    fact("2025-01-01", "2025-12-31", "2026-02-01", 100, "10-K"),
    fact("2024-01-01", "2024-12-31", "2025-02-01", 50, "10-K"),
  ];
  const concept = { units: { USD: items } };
  get.mockResolvedValue(toolName === "sec_company_financials" ? { facts: { "us-gaap": { Revenues: concept } } } : concept);
  const result = await execute(toolName, { cik: "123", ...(toolName === "sec_company_financials" ? { metric: "Revenues" } : { concept: "Revenues" }) });
  expect(result.record.annual.map((row: { value: number }) => row.value)).toEqual([50, 130]);
  expect(result.record.quarterly.map((row: { value: number }) => row.value)).toEqual([30]);
  expect(result.summary).toMatch(/2 annual.*1 quarterly.*showing/i);
});

it("filters routine filings before limiting instead of losing reports behind many ownership filings", async () => {
  const forms = [...Array(110).fill("4"), "10-K"];
  get.mockResolvedValue({ cik: "123", filings: { recent: {
    form: forms,
    filingDate: forms.map(() => "2025-12-31"),
    accessionNumber: forms.map((_, index) => String(index)),
  } } });
  const result = await execute("sec_recent_filings", { cik: "123", limit: 1 });
  expect(result.data.items[0].form).toBe("10-K");
  expect(result.summary).toMatch(/showing 1 of 1.*recent/i);
});

it("sets and labels the actual EDGAR custom date range for one-sided filters", async () => {
  get.mockResolvedValue({ hits: { total: { value: 0 }, hits: [] } });
  const result = await execute("sec_filing_search", { query: "test", end_date: "2025-12-31" });
  expect(get.mock.calls[0][1]).toMatchObject({ dateRange: "custom", startdt: "2001-01-01", enddt: "2025-12-31" });
  expect(result.summary).toMatch(/2001-01-01.*2025-12-31/);
});

it("reports the total matching concept search results before applying its limit", async () => {
  const data = { units: { USD: [fact("2024-01-01", "2024-12-31", "2025-02-01", 10, "10-K")] } };
  get.mockResolvedValue({ facts: { "us-gaap": { RevenueA: data, RevenueB: data } } });
  const result = await execute("sec_concept_search", { cik: "123", keyword: "revenue", limit: 1 });
  expect(result.data.total).toBe(2);
});

it("reports the size of the company filings preview and omits amended insider forms", async () => {
  const forms = ["4/A", ...Array(16).fill("10-Q")];
  get.mockResolvedValue({ cik: "123", filings: { recent: {
    form: forms, filingDate: forms.map(() => "2025-12-31"), accessionNumber: forms.map((_, index) => String(index)),
  } } });
  const result = await execute("sec_company_search", { cik: "123" });
  expect(result.record.recentFilings).toHaveLength(15);
  expect(result.record.recentFilings.every((row: { form: string }) => row.form === "10-Q")).toBe(true);
  expect(result.summary).toMatch(/15 of 16.*recent/i);
});

it("counts reporting peers instead of every issuer in the frame", async () => {
  get.mockResolvedValue({ pts: 90, data: [{ cik: 123, val: 4 }, { cik: 124, val: 1 }] });
  const result = await execute("sec_concept_across_companies", { concept: "Assets", period: "CY2025Q4I", companies: "123,456" });
  expect(result.data.total).toBe(1);
  expect(result.summary).toMatch(/1 of 2.*456/i);
});
