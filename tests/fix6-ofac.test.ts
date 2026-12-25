import { afterEach, expect, it, vi } from "vitest";
import { clearCache, searchSdn } from "../src/apis/ofac/sdk.js";
import { tools } from "../src/apis/ofac/tools.js";

const tool = tools.find(t => t.name === "ofac_search")!;
const primary = "001,TEST-001,-0-,[VENEZUELA] [IRAN-CON-ARMS-EO],-0-,-0-,-0-,-0-,-0-,-0-,-0-,-0-";
const alternate = "001,100,aka,TEST-002,-0-";
function mockExport(body: string, status = 200) {
  vi.stubGlobal("fetch", async (url: string) => String(url).endsWith("/ALT.CSV")
    ? new Response(alternate)
    : new Response(body, { status }));
}
async function execute() {
  return JSON.parse(await tool.execute(tool.parameters.parse({ name: "TEST-001" }), {} as never) as string);
}
afterEach(() => { clearCache(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each([["", 200], ["<html>unavailable</html>", 200], ["\n\x1a", 200], ["denied", 403]])(
  "OFAC-01 rejects unusable primary export %j (%i) and retries", async (body, status) => {
    mockExport(body, status);
    await expect(execute()).rejects.toThrow(/download|SDN\.CSV/i);
    mockExport(primary);
    expect((await execute()).data.total).toBe(1);
    expect(await searchSdn("TEST-003")).toMatchObject({ total: 0, listSize: 1 });
  },
);

it("OFAC-01 discloses a failed refresh and the age of the validated snapshot", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  mockExport(primary);
  await execute();
  vi.setSystemTime(new Date("2026-01-01T07:00:00Z"));
  mockExport("");
  expect((await execute()).meta).toMatchObject({
    sourceFailed: true, snapshotFetchedAt: "2026-01-01T00:00:00.000Z", snapshotAgeHours: 7,
  });
});

it("OFAC-02 rejects a zero match limit in MCP and SDK", async () => {
  mockExport(primary);
  expect(tool.parameters.safeParse({ name: "TEST-001", limit: 0 }).success).toBe(false);
  await expect(searchSdn("TEST-001", 0)).rejects.toThrow(/positive integer/);
  expect((await execute()).data.total).toBe(1);
});

it("OFAC-03 separates bracket-delimited programs in the SDK and MCP", async () => {
  mockExport(primary);
  expect((await searchSdn("TEST-001")).matches[0].programs).toEqual(["VENEZUELA", "IRAN-CON-ARMS-EO"]);
  expect((await execute()).data.items[0].programs).toBe("VENEZUELA, IRAN-CON-ARMS-EO");
});
