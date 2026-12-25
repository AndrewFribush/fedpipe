import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/federal-register/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(input), {} as never) as string);
}

it("11 defaults to rules, proposed rules and notices and honors an explicit type", async () => {
  get.mockImplementation(async (_path, params) => {
    const filter = params["conditions[type][]"];
    const results = ["RULE", "PRORULE", "NOTICE", "PRESDOCU"]
      .filter(type => !filter || [filter].flat().includes(type)).map(type => ({ type }));
    return { results, count: results.length, total_pages: 1 };
  });
  const all = await call("fr_search_rules", { keyword: "example" });
  expect(all.data.items.map((r: { type: string }) => r.type)).toEqual(["RULE", "PRORULE", "NOTICE"]);
  const rules = await call("fr_search_rules", { keyword: "example", doc_type: "RULE" });
  expect(rules.data.items.map((r: { type: string }) => r.type)).toEqual(["RULE"]);
});

it.each(["fr_presidential_documents", "fr_search_rules"])("12 %s fetches the requested page", async toolName => {
  get.mockImplementation(async (_path, params) => ({
    results: [{ document_number: params.page === 2 ? "2025-00002" : "2025-00001" }],
    count: 2, total_pages: 2,
  }));
  const first = await call(toolName, { keyword: "paging fixture", per_page: 1 });
  expect(first.meta.totalPages).toBe(2);
  const second = await call(toolName, { keyword: "paging fixture", per_page: 1, page: 2 });
  expect(second.data.items[0].documentNumber).toBe("2025-00002");
  expect(second.meta).toMatchObject({ page: 2, totalPages: 2 });
});

it("13 returns the posted CFR references", async () => {
  get.mockImplementation(async (_path, params) => ({
    document_number: "2025-00002",
    cfr_references: params?.["fields[]"]?.includes("cfr_references") ? [{ title: 40, part: 98 }] : undefined,
  }));
  const result = await call("fr_document_detail", { document_number: "2025-00002" });
  expect(result.record.cfrReferences).toEqual([{ title: 40, part: 98 }]);
});

it("14 includes child agencies, URLs, and agencies beyond the old cap", async () => {
  get.mockResolvedValue([
    ...Array.from({ length: 51 }, (_, i) => ({ id: i + 1, name: `Agency ${i + 1}`, slug: `agency-${i + 1}`, url: `https://example.invalid/${i + 1}` })),
    { id: 52, parent_id: 51, name: "Child agency", slug: "child", url: "https://example.invalid/child" },
  ]);
  const result = await call("fr_agencies", {});
  expect(result.data.items).toHaveLength(52);
  expect(result.data.items.at(-1)).toMatchObject({ id: 52, parentId: 51, slug: "child", url: "https://example.invalid/child" });
});
