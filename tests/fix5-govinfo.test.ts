import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache, getBillText, searchCboReports, searchPublications } from "../src/apis/govinfo/sdk.js";
import { tools } from "../src/apis/govinfo/tools.js";

beforeEach(() => {
  vi.stubEnv("DATA_GOV_API_KEY", undefined);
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

it("33 follows the opaque search continuation through both SDK and MCP operations", async () => {
  const continuation = "/AA%/+=42";
  vi.stubGlobal("fetch", vi.fn(async (_input: string, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string);
    const second = body.offsetMark === continuation;
    return Response.json({
      count: 2,
      results: [{ packageId: second ? "2" : "1" }],
      nextPage: second ? null : continuation,
    });
  }));

  const first = await searchPublications({ query: "water", pageSize: 1 });
  expect(first.nextPage).toBe(continuation);
  expect((await searchPublications({ query: "water", pageSize: 1, offsetMark: first.nextPage })).results[0].packageId).toBe("2");
  expect((await searchCboReports("water", 1, first.nextPage)).results[0].packageId).toBe("2");
  const page = await execute("govinfo_search", { query: "water", page_size: 1 });
  expect(page.meta.nextPage).toBe(continuation);
  const next = await execute("govinfo_search", { query: "water", page_size: 1, offset_mark: page.meta.nextPage });
  expect(next.data.items[0].packageId).toBe("2");
  expect(next.meta.moreAvailable).toBe(false);
  const cbo = await execute("govinfo_cbo_reports", { query: "water", page_size: 1, offset_mark: page.meta.nextPage });
  expect(cbo.data.items[0].packageId).toBe("2");
});

const opts = { congress: 119, billType: "hr", billNumber: 781, version: "ih" };
const args = { congress: 119, bill_type: "hr", bill_number: 781, version: "ih" };
const textLink = "https://api.govinfo.gov/packages/BILLS-119hr781ih/htm";

function mockBill(status: number, fallback = false) {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input).pathname;
    if (path.endsWith("/summary")) return Response.json({ download: { txtLink: textLink } });
    if (path.endsWith("/granules")) return Response.json({ granules: fallback ? [{ txtLink: textLink + "/fallback" }] : [] });
    if (path.endsWith("/fallback") || status === 200) return new Response("<pre>Section 1.</pre>");
    return new Response(null, { status, headers: { "Retry-After": "120" } });
  }));
}

it("34 surfaces a failed bill download for SDK, full text and preview", async () => {
  mockBill(503);
  await expect(getBillText(opts)).rejects.toThrow(/HTTP 503/);
  for (const preview_only of [false, true]) {
    const output = await execute("govinfo_bill_text", { ...args, preview_only });
    expect(output.record.error).toMatch(/HTTP 503/);
    expect(output.record.sourceFailed).toBe(true);
  }
  mockBill(200);
  expect((await execute("govinfo_bill_text", args)).record.text).toBe("Section 1.");
});

it("34 preserves a successful fallback, reports its failed route and distinguishes confirmed missing text", async () => {
  mockBill(503, true);
  const output = await execute("govinfo_bill_text", args);
  expect(output.record).toMatchObject({ text: "Section 1.", textSource: "GovInfo granule", sourceFailed: true });
  clearCache();
  mockBill(404);
  expect((await execute("govinfo_bill_text", { ...args, preview_only: true })).dataType).toBe("empty");
});
