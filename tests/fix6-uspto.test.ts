import { beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/uspto/tools.js";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ post }) }));
beforeEach(() => { post.mockReset(); });

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}
const application = { applicationNumberText: "12345678", eventDataBag: [{ eventCode: "A" }] };
const field = "applicationMetaData.applicationTypeCode";

it("USPTO-01 preserves array-shaped facets with both results and valid empty pages", async () => {
  const facets = [{ applicationTypeCode: [{ value: "UTL", count: 1 }] }];
  post.mockResolvedValueOnce({ count: 1, patentFileWrapperDataBag: [application], facets })
    .mockResolvedValueOnce({ count: 1, patentFileWrapperDataBag: [], facets });
  const result = await execute("uspto_search_applications", { q: "X1", facets: [field] });
  expect(result.data.items[0].applicationNumberText).toBe("12345678");
  expect(result.meta.facets).toEqual(facets);
  expect(post.mock.calls[0][1].facets).toEqual([field]);
  expect((await execute("uspto_search_applications", { offset: 1, facets: [field] })).meta.facets).toEqual(facets);
});

const structuredSearches = tools.filter(tool => tool.parameters?.shape?.range_filters);
it.each(structuredSearches.map(t => t.name))("USPTO-02 rejects malformed structured filters for %s", async toolName => {
  post.mockResolvedValue({ count: 1, patentFileWrapperDataBag: [application] });
  await expect(execute(toolName, { filters: [`${field}:UTL`] })).rejects.toThrow(/filters.*field value/);
  await expect(execute(toolName, { range_filters: ["applicationMetaData.grantDate 2024-01-01:"] })).rejects.toThrow(/range_filters.*field from:to/);
  await expect(execute(toolName, { sort: "applicationMetaData.filingDate backwards" })).rejects.toThrow(/sort.*field order/);
  expect(post).not.toHaveBeenCalled();
});
it("USPTO-02 sends a valid structured filter without broadening it", async () => {
  post.mockResolvedValue({ count: 1, patentFileWrapperDataBag: [application] });
  await execute("uspto_search_applications", { filters: [`${field} UTL`] });
  expect(post.mock.calls[0][1].filters).toEqual([{ name: field, value: ["UTL"] }]);
});

it("USPTO-03 documents the summary and keeps explicitly requested event data", async () => {
  const tool = tools.find(item => item.name === "uspto_search_applications")!;
  post.mockResolvedValue({ count: 1, patentFileWrapperDataBag: [application] });
  const summary = await execute(tool.name, {});
  expect(summary.data.items[0].eventDataBag).toBeUndefined();
  expect(tool.parameters.shape.fields.description).toMatch(/summary.*eventDataBag/);
  expect(summary.summary).toMatch(/summary.*prosecution/i);
  const full = await execute(tool.name, { fields: ["eventDataBag"] });
  expect(full.data.items[0].eventDataBag).toEqual(application.eventDataBag);
});
