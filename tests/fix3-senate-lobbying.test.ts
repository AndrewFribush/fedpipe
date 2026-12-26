import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/senate-lobbying/sdk.js";
import { tools } from "../src/apis/senate-lobbying/tools.js";

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fedpipe-fix3-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
  vi.stubEnv("SENATE_LDA_API_KEY", undefined);
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function fixture(handler: (url: URL) => unknown) {
  const fetch = vi.fn(async (url: string) => Response.json(handler(new URL(url))));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function call(tool: string, args: object) {
  const entry = tools.find(t => t.name === tool)!;
  return JSON.parse(await entry.execute(entry.parameters.parse(args), {}));
}

const item = { contribution_type: "LIB", contribution_type_display: "Presidential library", amount: "500", date: "2024-01-01" };
function filing(id: string, items = [item], type = "Contribution Report") {
  return { filing_uuid: id, filing_type_display: type, filing_year: 2024, filing_period_display: "Mid-Year", no_contributions: !items.length, contribution_items: items };
}

it("labels LD-203 rows as filing items and preserves original and amendment provenance", async () => {
  fixture(() => ({ count: 2, next: null, results: [filing("001"), filing("002", [item], "Contribution Report Amendment")] }));
  const result = await call("lobbying_contributions", { filing_year: 2024 });
  expect.soft(result.summary).toMatch(/2 filing items/);
  const uuid = result.data.columns.indexOf("filingUuid");
  const type = result.data.columns.indexOf("filingType");
  expect(result.data.rows.map((r: unknown[]) => [r[uuid], r[type]])).toEqual([["001", "Contribution Report"], ["002", "Contribution Report Amendment"]]);
});

it("preserves the next filing page even when page one has no items", async () => {
  const next = "https://lda.gov/api/v1/contributions/?page=2";
  fixture(url => url.searchParams.get("page") === "2"
    ? { count: 2, next: null, results: [filing("002")] }
    : { count: 2, next, results: [filing("001", [])] });
  const args = { filing_year: 2024, page_size: 1 };
  const first = await call("lobbying_contributions", args);
  expect.soft(first.meta).toMatchObject({ matchedFilings: 2, returnedFilings: 1, next, nextPage: 2 });
  expect((await call("lobbying_contributions", { ...args, page: 2 })).data?.rows).toHaveLength(1);
});

it("describes non-campaign LD-203 categories in discovery", async () => {
  fixture(() => ({ count: 1, next: null, results: [filing("001")] }));
  const entry = tools.find(t => t.name === "lobbying_contributions")!;
  expect.soft(entry.description).toMatch(/LD-203.*presidential librar/i);
  const result = await call(entry.name, { filing_year: 2024 });
  expect(result.data.rows[0]).toContain("Presidential library");
});

it("omits explicit pagination for an unfiltered first page and requires a filter to continue", async () => {
  const rejection = { detail: "You must pass at least one query string parameter to filter the results and be able to paginate the results. See https://lda.gov/api/redoc/v1/#section/Implementation-Details/Pagination" };
  const next = "https://lda.gov/api/v1/contributions/?page=2&page_size=20";
  const fetch = vi.fn(async (input: string) => {
    if (new URL(input).searchParams.has("page")) return Response.json(rejection, { status: 400 });
    return Response.json({ count: 677644, next, results: [filing("001", [{
      contribution_type: "feca", contribution_type_display: "FECA", amount: "1000.00", date: "2008-04-09",
    }])] });
  });
  vi.stubGlobal("fetch", fetch);
  const result = await call("lobbying_contributions", {});
  expect(result.data.rows[0]).toContain("FECA");
  expect(result.meta).toMatchObject({ page: 1, matchedFilings: 677644 });
  expect(result.meta.next).toBeUndefined();
  expect(result.meta.nextPage).toBeUndefined();
  await expect(sdk.searchContributions({ page: 2 })).rejects.toThrow(/add.*filter/i);
  expect(fetch).toHaveBeenCalledOnce();
});
