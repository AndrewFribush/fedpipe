import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tools } from "../../src/apis/fac/tools.js";

const reportId = "2016-06-CENSUS-0000136792";
const cache = mkdtempSync(join(tmpdir(), "fedpipe-fac-smoke-"));
beforeAll(() => vi.stubEnv("XDG_CACHE_HOME", cache));
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});

async function run(name: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === name)!;
  const start = performance.now();
  const result = await tool.execute!(tool.parameters.parse(args), {} as never);
  console.log(`${name}: ${((performance.now() - start) / 1000).toFixed(1)} s`);
  return JSON.parse(result as string);
}

describe("fac live tools with a cold cache", () => {
  it("fac_search_audits returns public audits", async () => {
    const result = await run("fac_search_audits", { year: 2016, limit: 1 });
    expect(result.dataType).toBe("list");
    expect(result.data.items[0]).toMatchObject({ reportId: expect.any(String), auditYear: 2016 });
  }, 900_000);

  it("fac_get_audit returns a report with awards, findings and its auditor", async () => {
    const sourceUrl = `https://app.fac.gov/dissemination/summary-report/xlsx/${reportId}`;
    const nativeFetch = globalThis.fetch;
    let workbookBytes = 0;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe(sourceUrl);
      const response = await nativeFetch(input, init);
      workbookBytes = Number(response.headers.get("content-length"));
      return response;
    });
    try {
      const result = await run("fac_get_audit", { reportId, limit: 1 });
      expect(result.dataType).toBe("record");
      expect(result.record.audit.reportId).toBe(reportId);
      expect(typeof result.record.auditor.firmName).toBe("string");
      expect(typeof result.record.sections.federal_awards.rows[0].award_reference).toBe("string");
      expect(typeof result.record.sections.findings.rows[0].reference_number).toBe("string");
      expect(result.record.sourceUrl).toBe(sourceUrl);
      expect(fetch).toHaveBeenCalledOnce();
      expect(workbookBytes).toBeGreaterThan(0);
      expect(workbookBytes).toBeLessThan(1024 * 1024);
      console.log(`FAC workbook transfer: ${workbookBytes.toLocaleString("en-US")} bytes`);
    } finally {
      fetch.mockRestore();
    }
  });

  it("fac_audit_pdf_link returns the official link without requesting the PDF", async () => {
    const result = await run("fac_audit_pdf_link", { reportId });
    expect(result.dataType).toBe("record");
    expect(result.record.url).toBe(`https://app.fac.gov/dissemination/report/pdf/${reportId}`);
    expect(result.summary).toMatch(/does not read or verify the PDF/);
  });
});
