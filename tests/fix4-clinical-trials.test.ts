import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/clinical-trials/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", async original => ({
  ...await original<typeof import("../src/shared/client.js")>(),
  createClient: () => ({ get }),
}));

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(input), {} as never) as string);
}
const study = (nctId: string) => ({ protocolSection: { identificationModule: { nctId } } });

it("19 retains continuation through empty pages and keeps later totals unknown", async () => {
  get.mockImplementation(async (_path, params) => {
    if (params.pageToken === "p3") return { studies: [study("NCT00000002")] };
    if (params.pageToken === "p2") return { studies: [study("NCT00000001")], nextPageToken: "p3" };
    return { studies: [], totalCount: 2, nextPageToken: "p2" };
  });
  const input = { condition: "asthma", page_size: 1 };
  const first = await call("clinical_trials_search", input);
  expect(first).toMatchObject({ dataType: "list", data: { items: [], total: 2 }, meta: { nextPageToken: "p2" } });
  const second = await call("clinical_trials_search", { ...input, page_token: first.meta.nextPageToken });
  expect(second).toMatchObject({ data: { items: [{ nctId: "NCT00000001" }], total: null }, meta: { nextPageToken: "p3" } });
  const third = await call("clinical_trials_search", { ...input, page_token: second.meta.nextPageToken });
  expect(third.data.items[0].nctId).toBe("NCT00000002");
});

it("20 retains posted outcome measurements, group references, units and baseline data", async () => {
  const classes = [{ categories: [{ measurements: [{ groupId: "OG000", value: "7.5" }] }] }];
  const outcome = { type: "PRIMARY", title: "Score", unitOfMeasure: "points", timeFrame: "Week 12",
    groups: [{ id: "OG000", title: "Intervention group" }], classes };
  const baseline = { groups: [{ id: "BG000", title: "Baseline group" }],
    measures: [{ title: "Age", unitOfMeasure: "years", classes }] };
  get.mockResolvedValue({ ...study("NCT00000003"), hasResults: true, resultsSection: {
    outcomeMeasuresModule: { outcomeMeasures: [outcome] }, baselineCharacteristicsModule: baseline,
  } });
  const result = await call("clinical_trials_results", { nct_id: "NCT00000003" });
  expect(result.record.outcomeMeasures[0]).toMatchObject(outcome);
  expect(result.record.baselineCharacteristics).toEqual(baseline);
});

it("21 preserves reported zero and leaves omitted counts unknown in the same result", async () => {
  get.mockResolvedValue({ ...study("NCT00000004"), hasResults: true, resultsSection: {
    adverseEventsModule: { eventGroups: [
      { id: "EG000", title: "Group A" },
      { id: "EG001", title: "Group B", deathsNumAffected: 0, deathsNumAtRisk: 30 },
    ] },
  } });
  const result = await call("clinical_trials_results", { nct_id: "NCT00000004" });
  expect(result.record.adverseEvents.groups[0]).toMatchObject({ deathsAffected: null, deathsAtRisk: null });
  expect(result.record.adverseEvents.groups[1]).toMatchObject({ deathsAffected: 0, deathsAtRisk: 30 });
});

it("22 requests site fields, uses coordinates to rank matches, and reports unlocated sites", async () => {
  get.mockImplementation(async (_path, params) => {
    const row = study("NCT00000005");
    const fields = String(params.fields);
    const locations = [
      { city: "Seattle", geoPoint: { lat: 47.61, lon: -122.33 } },
      { city: "Cambridge", geoPoint: { lat: 42.37, lon: -71.12 } },
      { city: "Boston", geoPoint: { lat: 42.36, lon: -71.06 } },
      { city: "Unknown" },
    ];
    const hasFields = fields.includes("ContactsLocationsModule") ||
      (fields.includes("LocationCity") && fields.includes("LocationGeoPoint"));
    return { totalCount: 1, studies: [hasFields ? {
      protocolSection: { ...row.protocolSection, contactsLocationsModule: { locations } },
    } : row] };
  });
  const result = await call("clinical_trials_by_location", { latitude: 42.36, longitude: -71.06 });
  const row = result.data.items[0];
  expect(row.nearestLocations.map((loc: { city: string }) => loc.city)).toEqual(["Boston", "Cambridge"]);
  expect(row).toMatchObject({ sitesWithoutCoordinates: 1, matchingLocationCount: 2 });
});
