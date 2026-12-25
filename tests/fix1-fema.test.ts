import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/fema/tools.js";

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
  return JSON.parse(await registered.execute(registered.parameters.parse(args), {} as never) as string);
};

it("17 all four query tools distinguish returned rows from more matches and can fetch the next page", async () => {
  vi.stubGlobal("fetch", async input => {
    const url = new URL(input);
    const limit = Number(url.searchParams.get("$top"));
    const skip = Number(url.searchParams.get("$skip") ?? 0);
    const rows = [{ id: 1 }, { id: 2 }].slice(skip, skip + limit);
    const endpoint = url.pathname.split("/").at(-1)!;
    return Response.json({ metadata: { count: rows.length, skip, top: limit, entityName: endpoint }, [endpoint]: rows });
  });
  for (const [tool, args] of [
    ["fema_disaster_declarations", { year: 2024 }],
    ["fema_housing_assistance", { state: "AL" }],
    ["fema_public_assistance", { disaster_number: 6001 }],
    ["fema_query", { dataset: "disaster_declarations" }],
  ] as const) {
    const first = await execute(tool, { ...args, top: 1 });
    expect(first).toMatchObject({ data: { total: 1, rows: [[1]] }, meta: { returned: 1, hasMore: true, nextSkip: 1 } });
    const second = await execute(tool, { ...args, top: 1, skip: first.meta.nextSkip });
    expect(second).toMatchObject({ data: { total: 1, rows: [[2]] }, meta: { returned: 1, hasMore: false } });
  }
});

it("18 rejects a retired dataset and an unexpected array, but accepts explicit zero rows", async () => {
  vi.stubGlobal("fetch", async input => {
    const endpoint = new URL(input).pathname.split("/").at(-1);
    if (endpoint === "RetiredFixture") return Response.json({ metadata: { deprecation: "Retired on 2024-05-01" } });
    if (endpoint === "MalformedFixture") return Response.json({ metadata: {}, unrelated: [] });
    return Response.json({ [endpoint!]: [] });
  });
  await expect(execute("fema_query", { dataset: "RetiredFixture" })).rejects.toThrow(/deprecat|retired.*2024/i);
  await expect(execute("fema_query", { dataset: "MalformedFixture" })).rejects.toThrow(/shape|missing/i);
  await expect(execute("fema_query", { dataset: "EmptyFixture" })).resolves.toMatchObject({ dataType: "empty" });
});

it("19 selects current OpenFEMA routes for claims, policies and mitigation", async () => {
  const routes = new Map([
    ["/api/open/v3/NfipClaims", "NfipClaims"],
    ["/api/open/v3/NfipPolicies", "NfipPolicies"],
    ["/api/open/v3/HazardMitigationGrantProgramDisasterSummaries", "HazardMitigationGrantProgramDisasterSummaries"],
  ]);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async input => {
    const route = new URL(input).pathname;
    requests.push(route);
    const endpoint = routes.get(route);
    return endpoint ? Response.json({ [endpoint]: new URL(input).searchParams.has("$skip") ? [] : [{ id: 1 }] }) : new Response(null, { status: 404 });
  });
  for (const dataset of ["nfip_claims", "nfip_policies", "hazard_mitigation"]) {
    await expect(execute("fema_query", { dataset })).resolves.toMatchObject({ data: { rows: [[1]] } });
  }
  expect(requests).toEqual([...routes.keys()].flatMap(route => [route, route]));
});
