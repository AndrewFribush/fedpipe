import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { makeZip } from "./helpers/bulk-zip.js";
import { getPlansByEin, searchPlans } from "../src/apis/form5500/sdk.js";
import { bulkDownload } from "../src/shared/bulk.js";
import { searchProducts } from "../src/apis/orange-book/sdk.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { datasetInfo, getOrg, searchOrgs } from "../src/apis/exempt-orgs/sdk.js";
import { searchSdn } from "../src/apis/ofac/sdk.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fedpipe-ingest-test-"));
  vi.stubEnv("XDG_CACHE_HOME", root);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const csv = "EIN,NAME,STATE\n042103580,001,MA\n";
const dates = ["Mon, 21 Dec 2026 00:00:00 GMT", "Tue, 22 Dec 2026 00:00:00 GMT"];

it.skipIf(Number(process.versions.node.split(".")[0]) < 22)("shares a first build, accepts a leading-zero EIN and reuses the freshness check", async () => {
  const fetch = vi.fn(async (_url, init) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return init?.method === "HEAD"
      ? new Response(null, { headers: { "Last-Modified": dates[0] } })
      : new Response(csv, { headers: { "Last-Modified": dates[0] } });
  });
  vi.stubGlobal("fetch", fetch);
  const [first, second] = await Promise.all([searchOrgs({ ein: "042103580" }), searchOrgs({ state: "MA" })]);
  expect(first.total).toBeGreaterThan(0);
  expect(second.total).toBe(first.total);
  expect(await getOrg("42103580")).toMatchObject({ ein: "042103580" });
  expect(fetch.mock.calls.filter(([, init]) => init?.method !== "HEAD")).toHaveLength(6);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "HEAD").length).toBeLessThanOrEqual(1);
});

it.skipIf(Number(process.versions.node.split(".")[0]) < 22)("serves the existing dataset with its date after invalid or incomplete refreshes", async () => {
  let mode = 0;
  const fetch = vi.fn(async (_url, init) => {
    if (init?.method === "HEAD") return new Response(null, { headers: { "Last-Modified": dates[mode ? 1 : 0] } });
    if (mode === 1) return new Response("<html>unavailable</html>");
    if (mode === 2) return new Response(csv, { headers: { "Content-Length": String(csv.length + 10) } });
    return new Response(csv, { headers: { "Last-Modified": dates[0] } });
  });
  vi.stubGlobal("fetch", fetch);
  const initial = await datasetInfo();
  const start = Date.now();
  for (mode = 1; mode <= 2; mode++) {
    vi.spyOn(Date, "now").mockReturnValue(start + mode * 3_600_001);
    const result = await searchOrgs({ state: "MA" });
    expect(result).toMatchObject({ total: initial.rowCount, builtAt: initial.builtAt, stale: true });
    const calls = fetch.mock.calls.length;
    await searchOrgs({ state: "MA" });
    expect(fetch.mock.calls).toHaveLength(calls);
  }
});

it("rejects an OFAC error page instead of reporting zero matches", async () => {
  vi.stubGlobal("fetch", async () => new Response("<html>unavailable</html>"));
  await expect(searchSdn("001")).rejects.toThrow(/download|CSV|shape/i);
});


const sqliteAvailable = Number(process.versions.node.split(".")[0]) >= 22;

it.skipIf(!sqliteAvailable)("serializes one first build across independent Node processes", async () => {
  const log = join(root, "requests");
  const source = `
    import { appendFileSync } from "node:fs";
    const { getOrg } = await import(${JSON.stringify(new URL("../dist/apis/exempt-orgs/sdk.js", import.meta.url).href)});
    globalThis.fetch = async (_url, init) => {
      if (init?.method === "HEAD") return new Response(null);
      appendFileSync(${JSON.stringify(log)}, "get\\n");
      await new Promise(resolve => setTimeout(resolve, 25));
      return new Response(${JSON.stringify(csv)});
    };
    console.log((await getOrg("42103580"))?.ein);
  `;
  const node = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], {
    env: { PATH: process.env.PATH, XDG_CACHE_HOME: root },
    timeout: 5000,
  });
  const results = await Promise.all([node(), node()]);
  expect(results.map(result => result.stdout.trim())).toEqual(["042103580", "042103580"]);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(6);
});

it.skipIf(!sqliteAvailable)("queries a Form 5500 ZIP by a padded EIN and treats LIKE metacharacters as text", async () => {
  const header = "ACK_ID,PLAN_NAME,SPONSOR_DFE_NAME,SPONS_DFE_EIN,SPONS_DFE_MAIL_US_STATE";
  const zip = makeZip([{ name: "fixture.csv", data: Buffer.from(
    `${header}\n1,001,001,042103580,MA\n2,002,002,102103580,MA\n`,
  ), deflate: true }]);
  const fetch = vi.fn(async () => new Response(new Uint8Array(zip)));
  vi.stubGlobal("fetch", fetch);
  expect((await getPlansByEin("42103580")).rows).toHaveLength(1);
  expect((await searchPlans({ ein: "42103580" })).rows[0].ein).toBe("042103580");
  expect((await searchPlans({ name: "%" })).total).toBe(0);
  await expect(searchPlans({ year: "../fixture" as never })).rejects.toThrow(/year/);
  expect(fetch).toHaveBeenCalledOnce();
});

it("aborts bulk downloads whose response never finishes", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ cancel })));
  const result = expect(bulkDownload("https://example.test/")).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(120_000);
  await result;
  expect(cancel).toHaveBeenCalledOnce();
});

it("lets the next Orange Book request proceed after a bad download", async () => {
  const zip = makeZip([
    { name: "products.txt", data: Buffer.from("Appl_No~Ingredient~Trade_Name\n000001~001~001\n") },
    { name: "patent.txt", data: Buffer.from("Appl_No~Patent_No\n000001~002\n") },
  ]);
  const fetch = vi.fn()
    .mockImplementationOnce(async () => new Response("<html>unavailable</html>"))
    .mockImplementation(async () => new Response(new Uint8Array(zip)));
  vi.stubGlobal("fetch", fetch);
  await expect(searchProducts("001")).rejects.toThrow(/download/);
  const replies = await Promise.all([searchProducts("001"), searchProducts("001")]);
  expect(replies.map(reply => reply.total)).toEqual([1, 1]);
  expect(fetch).toHaveBeenCalledTimes(2);
});
