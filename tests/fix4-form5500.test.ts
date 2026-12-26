import { isBuiltin } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/form5500/tools.js";
import { makeZip } from "./helpers/bulk-zip.js";

let root: string;
const sqliteAvailable = isBuiltin("node:sqlite");
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fedpipe-fix4-form5500-"));
  vi.stubEnv("XDG_CACHE_HOME", root);
  const csv = [
    "ACK_ID,PLAN_NAME,SPONSOR_DFE_NAME,SPONS_DFE_EIN,FORM_TAX_PRD,TOT_ACTIVE_PARTCP_CNT",
    "1,TEST PLAN 1,FIXTURE SPONSOR A,333333333,20241231,",
    "2,TEST PLAN 2,FIXTURE SPONSOR B,012345678,20241231,120",
    "3,TEST PLAN 3,FIXTURE SPONSOR B,012345678,20241231,",
    "4,TEST PLAN 4,FIXTURE SPONSOR D,555555555,20241231,0",
    "5,FIXTURE 401 PLAN,FIXTURE SPONSOR C,444444444,20241231,500",
    "6,FIXTURE_401 PLAN,FIXTURE SPONSOR B,012345678,20241231,5",
  ].join("\n");
  const zip = makeZip([{ name: "fixture.csv", data: Buffer.from(csv), deflate: true }]);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(zip))));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(input), {} as never) as string);
}

it.skipIf(!sqliteAvailable)("31 distinguishes unknown, partial and reported-zero participant totals from ingested filings", async () => {
  const unknown = await call("form5500_sponsor", { ein: "333333333", year: 2024 });
  expect(unknown.record).toMatchObject({ totalActiveParticipants: null, plansWithActiveParticipants: 0, plansMissingActiveParticipants: 1 });
  const partial = await call("form5500_sponsor", { ein: "01-2345678", year: 2024 });
  expect(partial.record).toMatchObject({ totalActiveParticipants: 125, plansWithActiveParticipants: 2, plansMissingActiveParticipants: 1 });
  expect(partial.summary).toMatch(/partial/i);
  const zero = await call("form5500_sponsor", { ein: "555555555", year: 2024 });
  expect(zero.record).toMatchObject({ totalActiveParticipants: 0, plansMissingActiveParticipants: 0 });
});

it.skipIf(!sqliteAvailable)("32 matches a literal underscore before ranking and applies the existing LIKE escaping", async () => {
  const result = await call("form5500_search", { name: "fixture_401", year: 2024, limit: 1 });
  expect(result.data.total).toBe(1);
  expect(result.data.items[0].plan).toBe("FIXTURE_401 PLAN");
});
