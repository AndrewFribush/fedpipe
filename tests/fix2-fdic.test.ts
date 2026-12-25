import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/fdic/tools.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/client.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/shared/client.js")>();
  return { ...actual, createClient: () => ({ get }) };
});

async function execute(name: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === name)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

it.each(tools.map(tool => tool.name))("27 matches the displayed row count for %s", async name => {
  get.mockResolvedValue({ meta: { total: 51 }, data: Array.from({ length: 51 }, (_, i) => ({ data: { CERT: i } })) });
  const answer = await execute(name, { limit: 51 });
  expect(answer.data.rows).toHaveLength(51);
  expect(answer.summary).toMatch(/showing 51/i);
});

it("28 distinguishes an empty page from an empty query across FDIC tools", async () => {
  get.mockImplementation(async (_path, { offset }) => ({
    meta: { total: 2 },
    data: offset === 10 ? [] : [{ data: { CERT: 1 } }, { data: { CERT: 2 } }],
  }));
  for (const { name } of tools) {
    const first = await execute(name, { filters: 'STALP:"VT"', offset: 0 });
    expect(first.data.total).toBe(2);
    const empty = await execute(name, { filters: 'STALP:"VT"', offset: 10 });
    expect(empty.summary).toMatch(/offset 10.*2.*match/i);
    expect(empty.meta).toMatchObject({ offset: 10, total: 2, returnedCount: 0 });
  }
});

it("29 counts branch-year records and identifies survey-year filtering", async () => {
  const branches = [2024, 2025].map(YEAR => ({ data: { YEAR, CERT: 14, BRNUM: 2 } }));
  get.mockImplementation(async (_path, { filters }) => {
    const data = filters.includes("YEAR:2025") ? branches.slice(1) : branches;
    return { meta: { total: data.length }, data };
  });
  const all = await execute("fdic_deposits", { filters: "CERT:14" });
  expect(all.summary).toMatch(/2.*branch-year records/i);
  expect(all.meta).toMatchObject({ yearFilterApplied: false });
  const single = await execute("fdic_deposits", { filters: "CERT:14 AND YEAR:2025" });
  expect(single.meta).toMatchObject({ yearFilterApplied: true, returnedCount: 1 });
});
