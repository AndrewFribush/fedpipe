import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/eia/sdk.js";
import { tools } from "../src/apis/eia/tools.js";

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fedpipe-fix3-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
  vi.stubEnv("EIA_API_KEY", undefined);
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

const row = { period: "2010-01", value: "4", units: "USD/Mcf", price: "4", "price-units": "cents/kWh" };

it("reports upstream totals and continuation on all energy routes", async () => {
  fixture(url => ({ response: { total: "501", data: Array.from({ length: url.searchParams.get("offset") === "500" ? 1 : 500 }, () => row) } }));
  for (const name of ["electricity", "natural_gas", "state_energy", "total_energy", "petroleum"]) {
    const first = await call(`eia_${name}`, { length: 500 });
    expect.soft(first.data.total).toBe(501);
    expect.soft(first.meta?.returnedCount).toBe(500);
    expect.soft(first.meta?.nextOffset).toBe(500);
    const next = await call(`eia_${name}`, { length: 500, offset: 500 });
    expect.soft(next.data.rows).toHaveLength(1);
    expect.soft(next.meta?.nextOffset).toBeUndefined();
  }
});

it("advertises PG1 citygate and PRS residential and sends those codes", async () => {
  const fetch = fixture(() => ({ response: { total: "1", data: [row] } }));
  const entry = tools.find(t => t.name === "eia_natural_gas")!;
  for (const help of [entry.description, entry.parameters.shape.process.description]) {
    expect.soft(help).toMatch(/PG1 \(citygate\)/);
    expect.soft(help).toMatch(/PRS \(residential\)/);
  }
  const cases = { citygate: "PG1", electric_power: "PEU", commercial: "PCS", industrial: "PIN", residential: "PRS" };
  for (const process of [...Object.keys(cases), "PRS"]) await call("eia_natural_gas", { process });
  expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get("facets[process][]"))).toEqual(Object.values(cases));
});

it("honors a historical end-only window across every convenience route", async () => {
  const fetch = fixture(url => {
    const start = url.searchParams.get("start");
    const data = start && start > "2010-01" ? [] : [row];
    return { response: { total: String(data.length), data } };
  });
  for (const name of ["petroleum", "electricity", "natural_gas", "state_energy", "total_energy"]) {
    const end = name === "state_energy" ? "2010" : "2010-12";
    const result = await call(`eia_${name}`, { end });
    expect.soft(result.data?.rows).toHaveLength(1);
    expect.soft(result.meta?.end).toBe(end);
  }
  expect(fetch.mock.calls.every(([url]) => !new URL(url).searchParams.has("start"))).toBe(true);
});

it("rejects a misspelled petroleum product before requesting WTI", async () => {
  const fetch = fixture(() => ({ response: { total: "1", data: [row] } }));
  await expect(call("eia_petroleum", { product: "heating oill" })).rejects.toThrow(/unknown petroleum product/i);
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects reversed date bounds and incomplete EIA observations", async () => {
  const fetch = fixture(() => ({ response: { total: "2" } }));
  await expect(call("eia_petroleum", { start: "2011-01", end: "2010-12" })).rejects.toThrow(/start.*before end/i);
  expect(fetch).not.toHaveBeenCalled();
  await expect(call("eia_electricity", {})).rejects.toThrow(/incomplete or invalid observations/i);
});
