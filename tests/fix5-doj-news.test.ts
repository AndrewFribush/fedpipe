import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache } from "../src/apis/doj-news/sdk.js";
import meta from "../src/apis/doj-news/meta.js";
import { tools } from "../src/apis/doj-news/tools.js";

beforeEach(() => clearCache());
afterEach(() => vi.unstubAllGlobals());

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(candidate => candidate.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

it.each(["doj_blog_entries", "doj_press_releases"])("31 keeps DOJ's documented string total for %s", async tool => {
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const page = Number(new URL(input).searchParams.get("page"));
    return Response.json({
      metadata: { resultset: { count: page === 3 ? "invalid" : "3215", page, pagesize: "2" } },
      results: [{ uuid: "1" }, { uuid: "2" }],
    });
  }));
  const output = await execute(tool, { page: 2, pagesize: 2 });
  expect(output.data).toMatchObject({ total: 3215, truncated: true });
  expect(output.meta).toMatchObject({ page: 2, pageSize: 2, returnedCount: 2 });
  const unknown = await execute(tool, { page: 3, pagesize: 2 });
  expect(unknown.data.total).toBeNull();
  expect(unknown.meta.countAvailable).toBe(false);
});

it("32 forwards the documented press-release date and corrects discovery", async () => {
  const fetch = vi.fn(async (_input: string) =>
    Response.json({ metadata: { resultset: { count: "1" } }, results: [{ date: "1721995200" }] }));
  vi.stubGlobal("fetch", fetch);
  const output = await execute("doj_press_releases", { date: "1721995200" });
  expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get("parameters[date]")).toBe("1721995200");
  expect(output.meta).toMatchObject({ date: "1721995200" });
  expect(meta.description).not.toMatch(/search by[^.]*component/i);
});
