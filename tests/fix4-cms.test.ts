import { expect, it, vi } from "vitest";
import { getDatasetDetails } from "../src/apis/cms/sdk.js";
import { tools } from "../src/apis/cms/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(input), {} as never) as string);
}

it("07 uses the dataset citytown field, keeps the facility ID and rejects an unsupported city", async () => {
  get.mockImplementation(async (_path, params) => {
    if (params["conditions[1][property]"] !== "citytown") throw new Error("cms: HTTP 400");
    return { results: [{ facility_id: "050001" }], count: 1 };
  });
  const first = await call("cms_hospitals", { state: "CA", city: "Los Angeles" });
  expect(first.data.rows[0]).toContain("050001");
  get.mockClear();
  await expect(call("cms_hospitals", { dataset: "hospital_readmissions", city: "Los Angeles" }))
    .rejects.toThrow(/hospital_readmissions.*city/i);
  expect(get).not.toHaveBeenCalled();
});

it("08 reports all catalog matches and exposes the last match via offset", async () => {
  get.mockResolvedValue(Array.from({ length: 26 }, (_, i) => ({
    identifier: `fixture-${i + 1}`, title: "Hospital dataset",
  })));
  const first = await call("cms_search", { keyword: "hospital" });
  expect(first.data).toMatchObject({ total: 26, truncated: true });
  expect(first.meta.nextOffset).toBe(25);
  const next = await call("cms_search", { keyword: "hospital", offset: first.meta.nextOffset });
  expect(next.data.items.map((item: { identifier: string }) => item.identifier)).toEqual(["fixture-26"]);
});

it("09 resolves only confirmed 404 as absent and propagates failed or malformed lookups", async () => {
  get.mockRejectedValueOnce(new Error("cms: HTTP 404"));
  await expect(getDatasetDetails("absent")).resolves.toBeNull();
  get.mockRejectedValueOnce(new Error("cms: HTTP 500"));
  await expect(getDatasetDetails("unavailable")).rejects.toThrow("HTTP 500");
  get.mockResolvedValueOnce({});
  await expect(getDatasetDetails("malformed")).rejects.toThrow(/unexpected.*dataset/i);
  get.mockResolvedValueOnce({ identifier: "dataset" });
  await expect(getDatasetDetails("dataset")).resolves.toMatchObject({ identifier: "dataset" });
});

it.each([
  { filter_value: "" }, {}, { filter_value: " " },
])("10 rejects an incomplete or blank filter pair before querying", async filter => {
  get.mockReset();
  get.mockResolvedValue({ results: [{ hospital_overall_rating_footnote: "" }, { hospital_overall_rating_footnote: "16" }], count: 2 });
  await expect(call("cms_query", {
    dataset_id: "hospital_info", filter_field: "hospital_overall_rating_footnote", ...filter,
  })).rejects.toThrow(/filter/);
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValueOnce({ results: [{ hospital_overall_rating_footnote: "16" }], count: 1 });
  await call("cms_query", { dataset_id: "hospital_info", filter_field: "hospital_overall_rating_footnote", filter_value: "16" });
  expect(get.mock.calls[0][1]["conditions[0][value]"]).toBe("16");
});
