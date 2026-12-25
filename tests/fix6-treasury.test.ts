import { beforeEach, expect, it, vi } from "vitest";
import { prompts } from "../src/apis/treasury/prompts.js";
import { tools } from "../src/apis/treasury/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));
beforeEach(() => { get.mockReset(); });

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it("TREASURY-01 discovers the current Offset Program route and its state filter", async () => {
  const result = await execute("search_datasets", { query: "Treasury Offset Program" });
  expect(result.data.items).toContainEqual(expect.objectContaining({
    endpoint: "/v1/debt/treasury_offset_program", description: expect.stringMatching(/state_cd/),
  }));
  expect(result.data.items.some((item: { endpoint: string }) => item.endpoint === "/v1/debt/top/top_state")).toBe(false);
});

it("TREASURY-02 queries actual boundary rows beyond a descending preview page", async () => {
  const start = "2024-01-01";
  const rows = [
    { record_date: start, tot_pub_debt_out_amt: "100" },
    ...Array.from({ length: 50 }, (_, i) => ({
      record_date: new Date(Date.UTC(2024, 0, i + 2)).toISOString().slice(0, 10),
      tot_pub_debt_out_amt: String(251 + i),
    })),
  ];
  get.mockImplementation(async (_path, query) => {
    const sorted = query.sort === "-record_date" ? [...rows].reverse() : rows;
    const data = sorted.slice(0, query["page[size]"]);
    return { data, meta: { count: data.length, "total-count": rows.length, "total-pages": Math.ceil(rows.length / query["page[size]"]) } };
  });
  const prompt = String(await prompts.find(item => item.name === "debt_analysis")!.load({ start_date: start }));
  const queries = [...prompt.matchAll(/(\/v2\/accounting\/od\/debt_to_penny) with filter=(\S+?), sort=(\S+?), page_size=(\d+), fields=(\S+)/g)];
  expect(queries.map(([, , filter, sort, size]) => [filter, sort, size])).toEqual([
    ["record_date:gte:2024-01-01", "record_date", "1"],
    ["record_date:gte:2024-01-01", "-record_date", "1"],
  ]);
  const [first, last] = await Promise.all(queries.map(([, endpoint, filter, sort, size, fields]) =>
    execute("query_fiscal_data", { endpoint, filter, sort, page_size: Number(size), fields })));
  expect([first.data.rows[0][0], last.data.rows[0][0]]).toEqual(["2024-01-01", "2024-02-20"]);
  expect(Number(last.data.rows[0][1]) - Number(first.data.rows[0][1])).toBe(200);
});
