import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/regulations/tools.js";

let cache: string;
beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "fedpipe-fix1-"));
  vi.stubEnv("XDG_CACHE_HOME", cache);
  vi.stubEnv("DATA_GOV_API_KEY", undefined);
  vi.stubEnv("COURTLISTENER_API_TOKEN", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});
const tool = tools.find(t => t.name === "regulations_search_comments")!;
const execute = async (args: object) => JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);

it("29 exposes the 5,000-comment window and forwards inclusive continuation filters and compound sort", async () => {
  const boundary = "2024-05-01T15:58:52Z";
  const comment = (n: number) => ({ id: String(n), attributes: { lastModifiedDate: boundary, postedDate: "2024-05-01" } });
  vi.stubGlobal("fetch", async input => {
    const q = new URL(input).searchParams;
    expect(q.get("filter[postedDate][ge]")).toBe("2024-05-01");
    expect(q.get("filter[postedDate][le]")).toBe("2024-05-01");
    if (q.get("page[number]") === "20") return Response.json({
      data: [comment(5000)], meta: { totalElements: 5001, pageNumber: 20, pageSize: 250, hasNextPage: false },
    });
    expect(q.get("filter[lastModifiedDate][ge]")).toBe("2024-05-01 11:58:52");
    expect(q.get("filter[lastModifiedDate][le]")).toBe("2024-05-02 00:00:00");
    expect(q.get("sort")).toBe("lastModifiedDate,documentId");
    return Response.json({ data: [comment(5000), comment(5001)], meta: { totalElements: 2, pageNumber: 1, pageSize: 250, hasNextPage: false } });
  });
  const filters = { postedDateGe: "2024-05-01", postedDateLe: "2024-05-01", pageSize: 250 };
  const first = await execute({ ...filters, pageNumber: 20 });
  expect(first.data.items[0]).toMatchObject({ commentId: "5000", lastModifiedDate: boundary });
  expect(first.meta).toMatchObject({ windowLimit: 5000, windowLimited: true });
  expect(first.summary).toContain("5,000");
  const second = await execute({ ...filters, pageNumber: 1, sort: "lastModifiedDate,documentId",
    lastModifiedDateGe: "2024-05-01 11:58:52", lastModifiedDateLe: "2024-05-02 00:00:00" });
  expect(second.data.items.map(item => item.commentId)).toEqual(["5000", "5001"]);
});
