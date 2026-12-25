import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/nhtsa/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", async original => {
  const { createClient } = await original<typeof import("../src/shared/client.js")>();
  return {
    createClient(config: Parameters<typeof createClient>[0]) {
      const client = createClient(config);
      return {
        ...client,
        get: (...params: Parameters<typeof client.get>) =>
          get.getMockImplementation() ? get(...params) : client.get(...params),
      };
    },
  };
});

const vehicle = { make: "Ford", model: "F-150", model_year: 2024 };
async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(input), {} as never) as string);
}
beforeEach(() => { get.mockReset(); });
afterEach(() => { vi.unstubAllGlobals(); });

it.each(["nhtsa_recalls", "nhtsa_complaints"])("15 %s distinguishes a terminal HTTP failure from an empty reply", async toolName => {
  get.mockImplementation(async (path: string) => {
    if (path.includes("ByVehicle")) throw new Error("nhtsa: HTTP 502");
    return { results: [{ model: "F-150" }] };
  });
  await expect(call(toolName, vehicle)).rejects.toThrow("HTTP 502");
  get.mockImplementation(async (path: string) => ({ results: path.includes("ByVehicle") ? [] : [{ make: "FORD", model: "F-150" }] }));
  expect(await call(toolName, vehicle)).toMatchObject({ dataType: "empty" });
});

it.each(["nhtsa_recalls", "nhtsa_complaints"])("16 %s requires a selection for multiple variants and labels a unique resolution", async toolName => {
  const variants = ["F-150 LIGHTNING", "F-150 POLICE RESPONDER"];
  get.mockImplementation(async (path: string, params: { model?: string }) => {
    if (path.includes("ByVehicle")) return { results: params.model === vehicle.model ? [] : [{ NHTSACampaignNumber: "24V001000", odiNumber: 42 }] };
    return { results: variants.map(model => ({ make: "FORD", model })) };
  });
  for (let i = 0; i < 2; i++) {
    await expect(call(toolName, vehicle)).rejects.toThrow(/ambiguous.*LIGHTNING.*POLICE RESPONDER/i);
    variants.reverse();
  }
  variants.splice(1);
  const resolved = await call(toolName, vehicle);
  expect(resolved.meta.resolvedVehicle).toEqual({ make: "FORD", model: variants[0], modelYear: 2024 });
});

it.each([
  ["nhtsa_complaints", vehicle, 30, "odiNumber"],
  ["nhtsa_car_seat_stations", { state: "CA" }, 50, "zip"],
])("17 %s discloses and continues past the page limit", async (toolName, input, limit, marker) => {
  const results = Array.from({ length: limit + 1 }, (_, i) => ({ odiNumber: i, Zip: String(i), crash: i === limit }));
  get.mockImplementation(async (path: string) => ({
    results: path.includes("ByVehicle") || path.includes("CSSIStation") ? results : [{ model: vehicle.model }],
  }));
  const first = await call(toolName, input);
  expect(first.data).toMatchObject({ total: limit + 1, truncated: true });
  expect(first.data.items).toHaveLength(limit);
  expect(first.meta.nextOffset).toBe(limit);
  const last = await call(toolName, { ...input, offset: first.meta.nextOffset });
  expect(last.data.items).toHaveLength(1);
  expect(String(last.data.items[0][marker])).toBe(String(limit));
  expect(last.meta.nextOffset).toBeUndefined();
});

it.each([
  ["nhtsa_recalls", vehicle],
  ["nhtsa_recall_detail", { campaign_number: "24V001000" }],
])("18 %s preserves true, false and missing park-outside directives", async (toolName, input) => {
  get.mockResolvedValue({ results: [
    { parkIt: false, parkOutSide: true }, { parkOutSide: false }, { parkIt: true },
  ] });
  const result = await call(toolName, input);
  expect(result.data.items.map((r: { parkOutSide?: boolean }) => r.parkOutSide)).toEqual([true, false, undefined]);
});

it.each(["nhtsa_recalls", "nhtsa_complaints"])("15 %s propagates HTTP 502 after the real client makes three attempts", async toolName => {
  const fetch = vi.fn(async () => new Response(null, { status: 502, headers: { "Retry-After": "0" } }));
  vi.stubGlobal("fetch", fetch);
  await expect(call(toolName, { ...vehicle, model: "FIXTURE-MODEL" })).rejects.toThrow("nhtsa: HTTP 502");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("16 retries HTTP 400 with a unique registry spelling and reports that variant", async () => {
  get.mockImplementation(async (path: string, params: { model?: string }) => {
    if (!path.includes("ByVehicle")) return { results: [{ model: "F-150 LIGHTNING", make: "FORD" }] };
    if (params.model === "F-150") throw new Error("nhtsa: HTTP 400");
    return { results: [{ NHTSACampaignNumber: "24V001000" }] };
  });
  const result = await call("nhtsa_recalls", vehicle);
  expect(result.meta.resolvedVehicle.model).toBe("F-150 LIGHTNING");
  expect(result.data.items[0].campaignNumber).toBe("24V001000");
});
