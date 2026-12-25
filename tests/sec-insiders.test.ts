import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/sec/tools.js";

const { get, getText } = vi.hoisted(() => ({ get: vi.fn(), getText: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get, getText }) }));

function sale(shares: number, date = "2025-12-02") {
  return `<nonDerivativeTransaction>
    <securityTitle><value>Common</value></securityTitle><transactionDate><value>${date}</value></transactionDate>
    <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
    <transactionAmounts><transactionShares><value>${shares}</value></transactionShares>
    <transactionPricePerShare><value>10</value></transactionPricePerShare>
    <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode></transactionAmounts>
    <ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
  </nonDerivativeTransaction>`;
}

function filing(rows: string, original?: string) {
  return `<ownershipDocument><periodOfReport>2025-12-02</periodOfReport>
    ${original ? `<dateOfOriginalSubmission>${original}</dateOfOriginalSubmission>` : ""}
    <reportingOwner><reportingOwnerId><rptOwnerCik>00101</rptOwnerCik></reportingOwnerId></reportingOwner>
    <nonDerivativeTable>${rows}</nonDerivativeTable></ownershipDocument>`;
}

it("folds restated lines against the original filing while preserving other filings and added lines", async () => {
  get.mockResolvedValue({ cik: "123", filings: { recent: {
    form: ["4/A", "4", "4"], filingDate: ["2025-12-10", "2025-12-04", "2025-12-03"],
    accessionNumber: ["003", "002", "001"], reportDate: ["2025-12-02", "2025-12-02", "2025-12-02"],
    primaryDocument: ["xslF345X06/form.xml", "form.xml", "form.xml"],
  } } });
  const docs: Record<string, string> = {
    "003": filing(sale(12) + sale(3, "2025-12-01"), "2025-12-03"),
    "002": filing(sale(10)),
    "001": filing(sale(10)),
  };
  getText.mockImplementation(async (path: string) => docs[path.split("/").at(-2)!]);
  const tool = tools.find(t => t.name === "sec_insider_transactions")!;
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ cik: "123" }), {} as never) as string);
  expect(result.meta.summary.openMarketSells).toEqual({ count: 3, shares: 25, value: 250 });
  expect(result.meta.summary.byOwner[0].netShares).toBe(-25);
  expect(result.summary).toMatch(/1 amendment.*folded/i);
});

it("reports failed XML reads separately from successful filings and never totals a completely failed pull", async () => {
  get.mockResolvedValue({ cik: "123", filings: { recent: {
    form: ["4", "4"], filingDate: ["2025-12-05", "2025-12-04"],
    accessionNumber: ["002", "001"], primaryDocument: ["form.xml", "form.xml"],
  } } });
  getText.mockRejectedValue(new Error("archive unavailable")).mockResolvedValueOnce(filing(sale(7)));
  const tool = tools.find(t => t.name === "sec_insider_transactions")!;
  const args = tool.parameters.parse({ cik: "123" });
  const result = JSON.parse(await tool.execute(args, {} as never) as string);
  expect(result.summary).toMatch(/1 of 2.*parsed.*1 unavailable/i);
  expect(result.meta.summary.openMarketSells.shares).toBe(7);
  await expect(tool.execute(args, {} as never)).rejects.toThrow(/2.*unavailable.*archive unavailable/i);
});

it("keeps identically spelled reporting owners separate and labels trades without prices", async () => {
  get.mockResolvedValue({ cik: "123", filings: { recent: {
    form: ["4", "4"], filingDate: ["2025-12-05", "2025-12-04"],
    accessionNumber: ["002", "001"], primaryDocument: ["form.xml", "form.xml"],
  } } });
  getText.mockReset()
    .mockResolvedValueOnce(filing(sale(3).replace("<value>10</value>", "<value/>")))
    .mockResolvedValueOnce(filing(sale(7)).replace("00101", "00102"));
  const tool = tools.find(t => t.name === "sec_insider_transactions")!;
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ cik: "123" }), {} as never) as string);
  expect(result.meta.summary.byOwner.map((owner: { netShares: number }) => owner.netShares)).toEqual([-7, -3]);
  expect(result.meta.summary.unpricedOpenMarketTransactions).toBe(1);
  expect(result.summary).toMatch(/1.*without a reported value/i);
});
