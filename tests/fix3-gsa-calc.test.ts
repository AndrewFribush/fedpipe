import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/gsa-calc/sdk.js";
import { tools } from "../src/apis/gsa-calc/tools.js";

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fedpipe-fix3-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
  vi.stubEnv("DATA_GOV_API_KEY", undefined);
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

const hit = { _source: { labor_category: "X1", current_price: 50 } };

it("preserves a CALC+ lower-bound count in the SDK and MCP", async () => {
  fixture(() => ({ hits: { total: { value: 10000, relation: "gte" }, hits: [hit] },
    aggregations: { wage_stats: { count: 15700, min: 3, max: 80, avg: 50 } } }));
  expect.soft(await sdk.searchCeilingRates({ pageSize: 1 })).toMatchObject({ total: 10000, totalRelation: "gte" });
  const result = await call("calc_search_rates", { page_size: 1 });
  expect.soft(result.summary).toContain("at least 10,000");
  expect(result.meta?.totalRelation).toBe("gte");
});

it("continues contract-specific rates through page two", async () => {
  const fetch = fixture(url => ({ hits: { total: { value: 101, relation: "eq" },
    hits: url.searchParams.get("page") === "2" ? [hit] : Array.from({ length: 100 }, () => hit) } }));
  const first = await call("calc_contract_rates", { contract_number: "GS10F0303V" });
  expect.soft(first.meta?.nextPage).toBe(2);
  const next = await call("calc_contract_rates", { contract_number: "GS10F0303V", page: 2 });
  expect.soft(next.data.items).toHaveLength(1);
  expect(new URL(fetch.mock.calls.at(-1)![0]).searchParams.get("search")).toBe("idv_piid:GS10F0303V");
});
