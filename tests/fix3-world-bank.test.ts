import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/world-bank/sdk.js";
import { tools } from "../src/apis/world-bank/tools.js";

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

function fixture(handler: (url: URL) => unknown) {
  const fetch = vi.fn(async (url: string) => Response.json(handler(new URL(url))));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function call(tool: string, args: object) {
  const entry = tools.find(t => t.name === tool)!;
  return JSON.parse(await entry.execute(entry.parameters.parse(args), {}));
}

const countries = [
  ["US", "USA", "United States"], ["GB", "GBR", "United Kingdom"], ["DE", "DEU", "Germany"],
  ["FR", "FRA", "France"], ["JP", "JPN", "Japan"], ["AU", "AUS", "Australia"],
  ["BR", "BRA", "Brazil"], ["IN", "IND", "India"], ["CA", "CAN", "Canada"],
  ["CD", "COD", "Congo, Dem. Rep."], ["CG", "COG", "Congo, Rep."],
].map(([iso2Code, id, name]) => ({ iso2Code, id, name, incomeLevel: { id: "LIC", value: "Low income" } }));

function page<T>(rows: T[], page = 1, pages = 1, total = rows.length) {
  return [{ page, pages, total }, rows];
}

function observation(c: typeof countries[number], year: number, unit = "kg") {
  return { countryiso3code: c.id, country: { id: c.iso2Code, value: c.name }, indicator: { id: "I1", value: "Measure" }, value: 12, date: String(year), unit };
}

it("WB-compare-page reads every requested observation page", async () => {
  const rows = countries.slice(0, 9).flatMap(c => Array.from({ length: 60 }, (_, i) => observation(c, 1965 + i)));
  fixture(url => url.pathname === "/v2/country" ? page(countries) : url.searchParams.get("page") === "2"
    ? page(rows.slice(500), 2, 2, 540) : page(rows.slice(0, 500), 1, 2, 540));
  const result = await call("wb_compare", { countries: countries.slice(0, 9).map(c => c.iso2Code).join(";"), indicator: "I1", date_range: "1965:2024" });
  expect(result.record.countries.CAN).toHaveLength(60);
});

it("WB-browse-page exposes total and continuation for topic and source", async () => {
  fixture(url => {
    const size = Number(url.searchParams.get("per_page"));
    const p = Number(url.searchParams.get("page") ?? 1);
    const first = (p - 1) * size;
    const rows = Array.from({ length: Math.min(size, 2001 - first) }, (_, i) => ({ id: String(first + i + 1) }));
    return page(rows, p, Math.ceil(2001 / size), 2001);
  });
  for (const [tool, args] of [["wb_topics", { topic_id: "8" }], ["wb_sources", { source_id: "6" }]] as const) {
    const entry = tools.find(t => t.name === tool)!;
    const first = await call(tool, args);
    expect.soft(first.data.total).toBe(2001);
    expect.soft(first.meta?.nextPage).toBe(2);
    expect.soft(entry.parameters.safeParse({ ...args, page: 3 }).data).toMatchObject({ page: 3 });
    if (first.meta?.nextPage) expect((await call(tool, { ...args, page: 3 })).data.items).toEqual([{ id: "2001" }]);
  }
});

it("WB-catalog-stops-on-error surfaces failed catalog pages", async () => {
  fixture(url => url.searchParams.get("page") === "1" ? page([{ id: "I1", name: "Travel" }], 1, 3, 3)
    : url.searchParams.get("page") === "2" ? [{ message: [{ value: "Unavailable" }] }]
    : page([{ id: "I3", name: "Housing" }], 3, 3, 3));
  await expect(call("wb_search", { query: "Housing", source: 66 })).rejects.toThrow(/page 2/);
});

it("WB-keyword-missing-term requires each distinct keyword", async () => {
  fixture(() => page([{ id: "I1", name: "Health systems", sourceNote: "Health program" }, { id: "I2", name: "Health and housing" }]));
  expect((await call("wb_search", { query: "health housing", source: 77 })).data.items.map((i: { id: string }) => i.id)).toEqual(["I2"]);
});

it("WB-value-units preserves a supplied observation unit", async () => {
  fixture(url => url.pathname === "/v2/country" ? page(countries) : page([observation(countries[0], 2024)]));
  expect((await call("wb_indicator", { country: "US", indicator: "I1", date_range: "2024" })).meta.unit).toBe("kg");
});

it("WB-country-name-comma preserves an official name in a semicolon list", async () => {
  const fetch = fixture(url => url.pathname === "/v2/country" ? page(countries) : page([observation(countries[9], 2024)]));
  await call("wb_compare", { countries: "Congo, Dem. Rep.;Canada", indicator: "I1", date_range: "2024" });
  expect(new URL(fetch.mock.calls.at(-1)![0]).pathname).toBe("/v2/country/CD;CA/indicator/I1");
});

it("WB-reference-filter-code accepts the advertised income code", async () => {
  fixture(url => url.pathname.endsWith("/incomelevel") ? page([{ id: "LIC", value: "Low income" }]) : page(countries));
  const reference = await call("wb_reference", { type: "income_level" });
  const result = await call("wb_countries", { income_level: reference.data.items[0].id });
  expect(result.data?.rows).toHaveLength(countries.length);
});

it.each([
  { tool: "wb_sources", args: {}, endpoint: "source", total: "71", sample: { id: "1", name: "REDACTED", lastupdated: "2021-08-18" } },
  { tool: "wb_reference", args: { type: "region" }, endpoint: "region", total: "44", sample: { id: "", code: "AFE", name: "REDACTED" } },
])("$tool accepts the decimal-string pagination from $endpoint", async ({ tool, args, endpoint, total, sample }) => {
  // Keep the live metadata and first row's identifiers. Fill out the remaining count locally.
  const rows = Array.from({ length: Number(total) }, (_, i) => i === 0 ? sample : { id: String(i + 1), name: "REDACTED" });
  const meta = { page: "1", pages: "1", per_page: "2000", total };
  const fetch = fixture(() => [meta, rows]);
  const result = await call(tool, args);
  expect(result.data.items).toHaveLength(Number(total));
  expect(new URL(fetch.mock.calls[0][0]).pathname).toBe(`/v2/${endpoint}`);
});

it("WB rejects malformed or incomplete pagination after normalizing strings", async () => {
  fixture(url => [{ page: "1", pages: url.pathname.endsWith("/source") ? "1e0" : "1", total: "2" }, [{ id: "1" }]]);
  await expect(sdk.listSources()).rejects.toThrow(/invalid or unavailable/);
  await expect(sdk.listRegions()).rejects.toThrow(/incomplete/);
});

it("keeps units on individual rows for an indicator with mixed units", async () => {
  fixture(url => url.pathname === "/v2/country" ? page(countries)
    : page([observation(countries[0], 2024), observation(countries[0], 2023, "g")]));
  const result = await call("wb_indicator", { country: "US", indicator: "I1", date_range: "2023:2024" });
  expect(result.data.columns).toEqual(["year", "value", "unit"]);
  expect(result.data.rows.map((r: unknown[]) => r[2])).toEqual(["kg", "g"]);
});
