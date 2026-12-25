import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/usda-fooddata/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(input), {} as never) as string);
}

it("26 exposes the USDA publication date for detail and list with the published alias", async () => {
  const food = { fdcId: 710001, publicationDate: "4/1/2019" };
  get.mockResolvedValueOnce(food).mockResolvedValueOnce([food]);
  const detail = await call("fooddata_detail", { fdcId: 710001 });
  const list = await call("fooddata_list", { dataType: ["Branded"] });
  const dates = { published: "4/1/2019", publicationDate: "4/1/2019" };
  expect(detail.record).toMatchObject(dates);
  expect(list.data.items[0]).toMatchObject(dates);
});

it("27 reports an empty page as distinct from a search with no matches", async () => {
  get.mockResolvedValueOnce({ totalHits: 1, currentPage: 2, totalPages: 1, foods: [] });
  const page = await call("fooddata_search", { query: "fixture berries", pageNumber: 2 });
  expect(page.summary).toMatch(/page 2.*empty/i);
  expect(page.meta).toMatchObject({ totalHits: 1, currentPage: 2, totalPages: 1 });
  get.mockResolvedValueOnce({ totalHits: 0, currentPage: 1, totalPages: 0, foods: [] });
  expect((await call("fooddata_search", { query: "fixture berries" })).summary).toMatch(/no foods found/i);
});

it("28 formats serving size without inferring grams and preserves explicit units and zero", async () => {
  const food = { fdcId: 710003, servingSize: 240 };
  const zero = { fdcId: 710004, servingSize: 0, servingSizeUnit: "ml" };
  get.mockResolvedValueOnce({ totalHits: 2, currentPage: 1, totalPages: 1, foods: [food, zero] }).mockResolvedValueOnce(food);
  const search = await call("fooddata_search", { query: "fixture beverage" });
  const detail = await call("fooddata_detail", { fdcId: 710003 });
  expect(search.data.items[0]).toMatchObject({ servingSize: "240 (unit not reported)", servingSizeAmount: 240 });
  expect(search.data.items[1]).toMatchObject({ servingSize: "0 ml", servingSizeUnit: "ml" });
  expect(detail.record).toMatchObject({ servingSize: "240 (unit not reported)", servingSizeAmount: 240 });
});
