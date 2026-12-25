import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/census/sdk.js";
import { tools } from "../src/apis/census/tools.js";

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fedpipe-fix3-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
  vi.stubEnv("CENSUS_API_KEY", undefined);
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

const args = { dataset: "2023/acs/acs5", variables: "NAME,B01001_001E,B19013_001E", for_geo: "county subdivision:*", in_geo: "state:01 county:001" };

function queryFixture() {
  fixture(url => url.pathname.endsWith("/variables.json") ? { variables: {
    B01001_001E: { predicateType: "int", label: "Estimate!!Total" },
    B19013_001E: { predicateType: "int", label: "Estimate!!Income" },
  } } : [
    ["NAME", "B01001_001E", "B19013_001E", "B01002_001E", "state", "county", "county subdivision"],
    ["X1", "10", null, "24.5", "01", "001", "00135"],
    ["X2", "5", "0", "22", "01", "001", "00136"],
  ]);
}

it("preserves all county subdivision digits", async () => {
  queryFixture();
  const result = await call("census_query", args);
  expect(result.data.rows[0].slice(-3)).toEqual(["01", "001", "00135"]);
});

it("distinguishes missing income from zero in generic queries and population", async () => {
  queryFixture();
  for (const [tool, params, field] of [["census_query", args, "B19013_001E"], ["census_population", { year: 2023, state: "AL" }, "medianIncome"]] as const) {
    const result = await call(tool, params);
    const index = result.data.columns.indexOf(field);
    expect.soft(result.data.rows.map((row: unknown[]) => row[index])).toEqual([null, 0]);
  }
});

it("lists default decennial count variables", async () => {
  fixture(() => ({ variables: { P1_001N: { predicateType: "int" }, P1_002N: { predicateType: "int" }, GEO_ID: {}, NAME: {} } }));
  const result = await call("census_search_tables", { dataset: "2020/dec/pl", table_id: "P1" });
  expect(result.data.items.map((i: { id: string }) => i.id)).toEqual(["GEO_ID", "NAME", "P1_001N", "P1_002N"]);
});

it("ranks the full catalog for partial matches before applying the requested limit", async () => {
  fixture(() => ({ variables: {
    ...Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`X${i}`, { label: "Travel" }])),
    B08303_001E: { label: "Travel time" },
  } }));
  expect((await call("census_search_variables", { dataset: args.dataset, keyword: "travel time bicycle", max_results: 1 })).data.items[0].id).toBe("B08303_001E");
});
