import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/nih/sdk.js";
import { tools } from "../src/apis/nih/tools.js";

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fedpipe-fix3-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function fixture(handler: (body: { criteria: { agencies?: string[]; spending_categories?: { values: number[] } }; offset?: number; limit: number }) => unknown) {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => Response.json(handler(JSON.parse(String(init.body)))));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function call(tool: string, args: object) {
  const entry = tools.find(t => t.name === tool)!;
  return JSON.parse(await entry.execute(entry.parameters.parse(args), {}));
}

it("keeps disease-tagged totals scoped when an institute has more projects", async () => {
  const fetch = fixture(body => body.criteria.spending_categories
    ? { meta: { total: 1 }, results: [{ award_amount: 10 }] }
    : { meta: { total: 2 }, results: [{ award_amount: 990 }, { award_amount: 10 }] });
  const result = await call("nih_spending_by_category", { category_id: 7, fiscal_years: [2024] });
  expect(result.record.years.FY2024).toMatchObject({ projects: 1, totalFunding: 10, method: "RCDC category tag" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not present a first-page subtotal as complete RCDC funding", async () => {
  fixture(body => ({ meta: { total: 51 }, results: Array.from({ length: body.offset ? 1 : 50 }, () => ({ award_amount: 50 })) }));
  const result = await sdk.getSpendingByCategory(2, [2024]);
  expect(result.years[2024]).toMatchObject({ projects: 51, totalFunding: 2550, sampledProjectCount: 51, complete: true });
});

it("ranks the full supported agency set before returning the top 25", async () => {
  // Give this test a separate client so advancing its rate limiter does not
  // change the clock state of the client used by the fiscal-year tests.
  vi.resetModules();
  vi.useFakeTimers();
  try {
    const { tools: rankingTools } = await import("../src/apis/nih/tools.js");
    const fetch = fixture(body => ({
      meta: { total: body.criteria.agencies?.[0] === "NHGRI" ? 500 : 1 },
      results: [{}],
    }));
    const ranking = rankingTools.find(tool => tool.name === "nih_projects_by_agency")!;
    const result = ranking.execute({ fiscal_year: 2024 }, {});
    await vi.advanceTimersByTimeAsync(40_000);
    const table = JSON.parse(await result);
    expect(table.data.rows[0][table.data.columns.indexOf("agency")]).toBe("NHGRI");
    expect(fetch).toHaveBeenCalledTimes(Object.keys(sdk.NIH_AGENCIES).length);
    expect(table.data.rows).toHaveLength(25);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the sampled funding separate when some award amounts are missing", async () => {
  fixture(() => ({ meta: { total: 3 }, results: [{ award_amount: 10 }, {}, { award_amount: 0 }] }));
  const result = await call("nih_spending_by_category", { category_id: 2, fiscal_years: [2024] });
  expect(result.record.years.FY2024).toMatchObject({
    projects: 3, sampledProjectCount: 3, sampledFunding: 10, missingAwardCount: 1, totalFunding: null, complete: false,
  });
});
