import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { tools } from "../../src/apis/irs-990/tools.js";

const args = { ein: "042103580", indexYear: 2025 };
const objectId = "202531349349307548";
const indexedBatch = "2025_TEOS_XML_05A";
const actualBatch = "2025_TEOS_XML_05B";

async function run(name: string, inputs: Record<string, unknown>) {
  const tool = tools.find(item => item.name === name)!;
  const start = performance.now();
  const output = await tool.execute!(tool.parameters.parse(inputs), {} as never);
  console.log(`${name}: ${((performance.now() - start) / 1000).toFixed(1)} s`);
  return JSON.parse(output as string);
}

describe("irs-990 live tools", () => {
  it("irs_990_list_filings includes an indexed return for a public EIN", async () => {
    const result = await run("irs_990_list_filings", args);
    expect(result.dataType).toBe("list");
    expect(result.data.items).toContainEqual(expect.objectContaining({ objectId, indexedBatch, form: "990" }));
  }, 150_000);

  it("irs_990_get_filing resolves the real Deflate64 filing from 05B by range", async () => {
    const nativeFetch = globalThis.fetch;
    let zipBytes = 0;
    let calls = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const zip = String(input).endsWith(".zip");
      if (zip) {
        calls++;
        expect(new Headers(init?.headers).get("Range")).toMatch(/^bytes=/);
      }
      const response = await nativeFetch(input, init);
      if (zip && response.status === 206) {
        const interval = /^bytes (\d+)-(\d+)\//.exec(response.headers.get("content-range") ?? "")!;
        zipBytes += Number(interval[2]) - Number(interval[1]) + 1;
      }
      return response;
    });
    try {
      const result = await run("irs_990_get_filing", { ...args, objectId });
      expect(result.dataType).toBe("record");
      expect(result.record).toMatchObject({
        filing: { objectId, indexedBatch },
        actualBatch,
        form: "990",
        money: { revenue: expect.any(Number) },
        debts: { taxExemptBonds: { end: expect.any(Number) } },
      });
      expect(result.summary).toMatch(/neither the lender nor the due date/);
      expect(zipBytes).toBeGreaterThan(0);
      expect(zipBytes).toBeLessThan(32 * 1024 * 1024);
      console.log(`IRS ZIP range transfer: ${zipBytes.toLocaleString("en-US")} bytes across ${calls} requests`);
    } finally {
      fetch.mockRestore();
    }
  }, 240_000);
});
