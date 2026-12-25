import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
let cache: string;
beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "fedpipe-fix1-"));
  vi.stubEnv("XDG_CACHE_HOME", cache);
  vi.stubEnv("DATA_GOV_API_KEY", undefined);
  vi.stubEnv("COURTLISTENER_API_TOKEN", undefined);
  vi.resetModules();
  vi.stubEnv("AQS_EMAIL", undefined);
  vi.stubEnv("AQS_API_KEY", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});

it("23 annualData reports the full calendar year and labels source measurement units", async () => {
  const { tools } = await import("../src/apis/epa-aqs/tools.js");
  const tool = tools.find(t => t.name === "epa_air_quality")!;
  vi.stubGlobal("fetch", async input => {
    expect(new URL(input).pathname).toContain("/annualData/");
    return Response.json({ Header: [{ status: "Success", rows: 1 }], Data: [{
      year: 2024, first_max_datetime: "2024-09-25 13:00", units_of_measure: "Parts per million",
    }] });
  });
  const result = JSON.parse(await tool.execute(tool.parameters.parse({
    state: "06", param: "44201", bdate: "20240601", edate: "20240607",
  }), {} as never) as string);
  expect(result.meta.effectivePeriod).toEqual({ start: "20240101", end: "20241231", basis: "calendar year" });
  expect(result.meta.measurementUnits).toEqual(["Parts per million"]);
  expect(result.summary).toMatch(/dailyData or sampleData/);
});

it.each([
  ["Body", { Body: [{ site_number: "0023" }] }, "Success", 1, "table"],
  ["Data", { Data: [{ site_number: "0023" }] }, "Success", 1, "table"],
  ["zero rows", { Body: [] }, "No data matched your selection", 0, "empty"],
  ["missing rows", {}, "Success", 1, "error"],
])("24 AQS recognizes documented envelopes (%s)", async (_label, collection, status, rows, outcome) => {
  const { tools } = await import("../src/apis/epa-aqs/tools.js");
  const tool = tools.find(t => t.name === "epa_air_quality")!;
  vi.stubGlobal("fetch", async () => Response.json({ Header: [{ status, rows }], ...collection }));
  const result = tool.execute(tool.parameters.parse({
    service: "sampleData", state: "01", county: "073", param: "88101", bdate: "20170401", edate: "20170401",
  }), {} as never);
  if (outcome === "error") await expect(result).rejects.toThrow(/shape|rows/i);
  else {
    const parsed = JSON.parse(await result as string);
    expect(parsed.dataType).toBe(outcome);
    if (outcome === "table") expect(parsed.data.rows).toEqual([["0023"]]);
  }
});
