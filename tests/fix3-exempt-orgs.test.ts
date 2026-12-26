import { isBuiltin } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "../src/apis/exempt-orgs/sdk.js";
import { tools } from "../src/apis/exempt-orgs/tools.js";

const sqliteAvailable = isBuiltin("node:sqlite");

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fedpipe-fix3-eo-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(cacheDir, { recursive: true, force: true });
});

const date1 = "Mon, 21 Dec 2026 00:00:00 GMT";
const date2 = "Tue, 22 Dec 2026 00:00:00 GMT";
const csv = "EIN,NAME,STATE,TAX_PERIOD,REVENUE_AMT,NTEE_CD\n"
  + "000000001,100% X01,MA,202306,42000,A_%\n"
  + "000000002,100 X02,MA,202212,12000,A12\n";

async function call(tool: string, args: object) {
  const entry = tools.find(t => t.name === tool)!;
  return JSON.parse(await entry.execute(entry.parameters.parse(args), {}));
}

it.skipIf(!sqliteAvailable)("EO-01 retains the verified database and flags an HTML region refresh as stale", async () => {
  let refreshing = false;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const headers = { "Last-Modified": refreshing ? date2 : date1 };
    if (init.method === "HEAD") return new Response(null, { headers });
    if (refreshing && url.endsWith("/eo2.csv")) return new Response("<html>unavailable</html>", { headers });
    return new Response(csv, { headers });
  });
  const before = await sdk.datasetInfo();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_001);
  refreshing = true;
  const result = await call("eo_organization", { ein: "000000001" });
  expect(result.record.ein).toBe("000000001");
  expect(result.meta).toMatchObject({ stale: true, failedSource: "eo2.csv", sourceLastModified: before.sourceLastModified, builtAt: before.builtAt });
});

it.skipIf(!sqliteAvailable)("EO-02 exposes the fiscal period wherever registry amounts are reported", async () => {
  vi.stubGlobal("fetch", async () => new Response(csv));
  const detail = await call("eo_organization", { ein: "000000001" });
  expect.soft(detail.record).toMatchObject({ taxPeriod: "2023-06", revenue: "$42,000" });
  const list = await call("eo_search", { name: "100%" });
  expect(list.data.items[0]).toMatchObject({ taxPeriod: "2023-06", revenue: "$42,000" });
});

it.skipIf(!sqliteAvailable)("EO-03 treats percent and underscore literally in name and NTEE queries", async () => {
  vi.stubGlobal("fetch", async () => new Response(csv));
  for (const args of [{ name: "100%" }, { ntee: "A_" }]) {
    const result = await call("eo_search", args);
    expect(result.data.items.every((r: { ein: string }) => r.ein === "000000001")).toBe(true);
    expect(result.data.items).not.toHaveLength(0);
  }
});
