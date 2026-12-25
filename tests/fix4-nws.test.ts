import { expect, it, vi } from "vitest";
import meta from "../src/apis/nws/meta.js";
import { tools } from "../src/apis/nws/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(input), {} as never) as string);
}

it("23 follows station continuation to collect the requested stations and discloses a partial page", async () => {
  const next = "https://api.weather.gov/gridpoints/LWX/97,71/stations?cursor=page2";
  const station = (stationIdentifier: string) => ({ properties: { stationIdentifier }, geometry: { coordinates: [-77, 38] } });
  get.mockImplementation(async (path: string) => path.includes("cursor=page2")
    ? { features: [station("KIAD")] }
    : { features: [station("KDCA")], pagination: { next } });
  const input = { lat: 38.89, lon: -77.04 };
  const both = await call("nws_stations_near", { ...input, limit: 2 });
  expect(both.data.items.map((row: { stationIdentifier: string }) => row.stationIdentifier)).toEqual(["KDCA", "KIAD"]);
  expect(both.meta).toMatchObject({ pagesFetched: 2, partial: false });
  const first = await call("nws_stations_near", { ...input, limit: 1 });
  expect(first.meta).toMatchObject({ pagesFetched: 1, partial: true });
});

it("24 reports wind in km/h in both the module tips and observation tool", async () => {
  get.mockResolvedValue({ properties: { windSpeed: { unitCode: "wmoUnit:km_h-1", value: 36 } } });
  const result = await call("nws_observation_latest", { station_id: "KDCA" });
  expect(result.record.windSpeedKmh).toBe(36);
  expect(tools.find(t => t.name === "nws_observation_latest")?.description).toContain("km/h");
  expect(meta.tips).toContain("km/h");
});

it("25 rejects malformed active alerts and preserves true empties and transport errors", async () => {
  const input = { area: "CA" };
  get.mockResolvedValueOnce({ type: "FeatureCollection" });
  await expect(call("nws_alerts_active", input)).rejects.toThrow(/features/i);
  get.mockResolvedValueOnce({ type: "FeatureCollection", features: [] });
  expect((await call("nws_alerts_active", input)).dataType).toBe("empty");
  get.mockResolvedValueOnce({ features: [{ id: "urn:fixture", properties: { event: "Flood Warning" } }] });
  expect((await call("nws_alerts_active", input)).data.items[0].event).toBe("Flood Warning");
  get.mockRejectedValueOnce(new Error("nws: HTTP 400"));
  await expect(call("nws_alerts_active", input)).rejects.toThrow("HTTP 400");
});

it("23 surfaces a later station page failure and lets the same query succeed on retry", async () => {
  const first = { features: [{ properties: { stationIdentifier: "KDCA" } }],
    pagination: { next: "?cursor=page2" } };
  get.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("nws: HTTP 502"));
  const input = { lat: 38.89, lon: -77.04, limit: 2 };
  await expect(call("nws_stations_near", input)).rejects.toThrow("HTTP 502");
  get.mockResolvedValueOnce(first).mockResolvedValueOnce({ features: [{ properties: { stationIdentifier: "KIAD" } }] });
  const result = await call("nws_stations_near", input);
  expect(result.data.items).toHaveLength(2);
  expect(result.data.items[0]).not.toHaveProperty("latitude");
  expect(result.meta.partial).toBe(false);
});
