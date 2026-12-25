import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { searchCases } from "../src/apis/courtlistener/sdk.js";
import { tools } from "../src/apis/courtlistener/tools.js";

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

it("25 SDK forwards a provider cursor without dropping original filters", async () => {
  const mock = vi.fn(async input => {
    const url = new URL(input);
    expect(url.pathname).toBe("/api/rest/v4/search/");
    expect(url.searchParams.get("court")).toBe("ca9");
    const next = "https://www.courtlistener.com/api/rest/v4/search/?cursor=opaque%3D";
    return url.searchParams.get("cursor") === "opaque="
      ? Response.json({ count: 21, results: [{ docketNumber: "00021" }], next: null })
      : Response.json({ count: 21, results: Array.from({ length: 20 }, () => ({})), next });
  });
  vi.stubGlobal("fetch", mock);
  const options = { query: "fixture", court: "ca9", type: "d" as const };
  const first = await searchCases(options);
  expect(first).toMatchObject({ total: 21, nextCursor: "opaque=" });
  const second = await searchCases({ ...options, cursor: first.nextCursor! });
  expect(second.hits).toMatchObject([{ docketNumber: "00021" }]);
  expect(second.nextCursor).toBeNull();
  expect(mock).toHaveBeenCalledTimes(2);
});

it("26 empty filed-document searches identify the searched collection", async () => {
  vi.stubGlobal("fetch", async input => {
    expect(new URL(input).searchParams.get("type")).toBe("r");
    return Response.json({ count: 0, results: [], next: null });
  });
  const tool = tools.find(t => t.name === "courts_search")!;
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ type: "r", query: "fixture motion" }), {} as never) as string);
  expect(result.summary).toMatch(/No filed documents match/);
});
