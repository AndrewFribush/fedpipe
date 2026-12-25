import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache, getGreenhouseGasEmissions } from "../src/apis/epa/sdk.js";
import { tools } from "../src/apis/epa/tools.js";

beforeEach(() => clearCache());
afterEach(() => vi.unstubAllGlobals());

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(candidate => candidate.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it("26 distinguishes ECHO backend errors, confirmed missing IDs and successful results", async () => {
  const fixture = [
    { Error: "Report backend temporarily unavailable" },
    { Error: "Facility not found" },
    { RegistryID: "000000000002" },
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const id = Number(new URL(input).searchParams.get("p_id"));
    return Response.json({ Results: fixture[id] });
  }));

  const detail = (id: string) => execute("epa_facility_detail", { registry_id: id });
  await expect(detail("000000000000")).rejects.toThrow(/Report backend temporarily unavailable/);
  expect((await detail("000000000001")).dataType).toBe("empty");
  expect((await detail("000000000002")).record.RegistryID).toBe("000000000002");
});

it.each(["toxic_releases", "greenhouse_gas", "drinking_water", "superfund"])("27 exposes and follows the next Envirofacts window for %s", async suffix => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const [, first, last] = new URL(input).pathname.match(/\/(\d+):(\d+)\/JSON$/)!;
    return Response.json([1, 2, 3].slice(Number(first) - 1, Number(last)).map(i => ({ i })));
  }));
  const args = { state: "VT", rows: 2 };
  const first = await execute(`epa_${suffix}`, args);
  expect(first.data).toMatchObject({ rows: [[1], [2]], total: null, truncated: true });
  expect(first.meta).toMatchObject({ moreAvailable: true, nextOffset: 2 });
  const next = await execute(`epa_${suffix}`, { ...args, offset: first.meta.nextOffset });
  expect(next.data).toMatchObject({ rows: [[3]], total: null, truncated: false });
  expect(next.meta).toMatchObject({ moreAvailable: false });
});

it("28 keeps lowercase Greenhouse Gas fields and populates SDK aliases", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([{ facility_id: 123, facility_name: "01", state: "VT", year: 2024, co2e_emission: 30000 }])));
  const [row] = await getGreenhouseGasEmissions({ state: "VT" });
  expect(row).toMatchObject({ co2e_emission: 30000, facility_name: "01", CO2E_EMISSION: 30000, FACILITY_NAME: "01" });
});
