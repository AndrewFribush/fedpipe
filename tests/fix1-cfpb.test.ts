import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/cfpb/tools.js";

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
const execute = async (tool: string, args: object) => {
  const registered = tools.find(t => t.name === tool)!;
  return JSON.parse(await registered.execute(registered.parameters.strict().parse(args), {} as never) as string);
};
function result(total: number, complaints: object[], meta: object = {}) {
  return { hits: { total: { value: total, relation: "eq" }, hits: complaints.map(_source => ({ _source })) }, _meta: meta };
}
const search = (args: object) => execute("cfpb_search_complaints", args);

it("20 company resolution retries with the official company filter and keeps narrative results out", async () => {
  const requests: URL[] = [];
  vi.stubGlobal("fetch", async input => {
    const url = new URL(input);
    requests.push(url);
    if (url.pathname.endsWith("/_suggest_company/")) return Response.json(["ORG 101", "ORG 101 PLUS"]);
    if (url.searchParams.get("search_term") === "org 101") return Response.json(result(1, [{ company: "ORG 222" }]));
    if (url.searchParams.get("company") === "ORG 101") return Response.json(result(1, [{ company: "ORG 101" }]));
    return Response.json(result(0, []));
  });
  const reply = await search({ company: "org 101", state: "CA" });
  expect(reply.data.items).toEqual([{ company: "ORG 101" }]);
  expect(requests.at(-1)?.searchParams.get("state")).toBe("CA");
  expect((await search({ company: "org" })).dataType).toBe("empty");
  expect(requests.some(url => url.searchParams.has("search_term"))).toBe(false);
});

it("21 returns all 60 records and replays a continuation with the same filters and sort", async () => {
  vi.stubGlobal("fetch", async input => {
    const q = new URL(input).searchParams;
    expect(q.get("state")).toBe("AZ");
    expect(q.get("sort")).toBe("created_date_asc");
    if (q.get("frm") === "60" && q.get("page") === "2" && q.get("search_after") === "2024-05-01_60") {
      return Response.json(result(61, [{ complaint_id: 61 }]));
    }
    return Response.json(result(61, Array.from({ length: 60 }, (_, i) => ({ complaint_id: i + 1 })), {
      break_points: { 2: ["2024-05-01", 60] },
    }));
  });
  const args = { state: "AZ", size: 60, sort: "created_date_asc" };
  const first = await search(args);
  expect(first.summary).toContain("showing 60");
  expect(first.data.items).toHaveLength(60);
  expect(first.meta.nextPage).toEqual({ frm: 60, page: 2, search_after: "2024-05-01_60" });
  const second = await search({ ...args, ...first.meta.nextPage });
  expect(second.data.items).toEqual([{ complaint_id: 61 }]);
  expect(second.meta.hasMore).toBe(false);
});

it("22 reports upstream facet omissions and count error for nested and flat facets", async () => {
  vi.stubGlobal("fetch", async input => {
    const flat = new URL(input).searchParams.get("state") === "AK";
    const facet = { buckets: [{ key: "Mortgage", doc_count: 2 }], sum_other_doc_count: flat ? 0 : 7, doc_count_error_upper_bound: flat ? 0 : 1 };
    return Response.json({ ...result(flat ? 2 : 9, []), aggregations: { product: flat ? facet : { product: facet } } });
  });
  const partial = await execute("cfpb_complaint_aggregations", { field: "product" });
  expect(partial).toMatchObject({ meta: { facet: { complete: false, sum_other_doc_count: 7, doc_count_error_upper_bound: 1 } } });
  expect(partial.summary).toMatch(/incomplete/i);
  const complete = await execute("cfpb_complaint_aggregations", { field: "product", state: "AK" });
  expect(complete.meta.facet.complete).toBe(true);
});
