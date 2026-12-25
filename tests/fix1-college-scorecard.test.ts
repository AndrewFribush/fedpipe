import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/college-scorecard/tools.js";
import { prompts } from "../src/apis/college-scorecard/prompts.js";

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
const school = (id: number, label: string, state = "CA", ownership = 1) => ({
  id, "school.name": label, "school.state": state, "school.ownership": ownership,
  "latest.earnings.10_yrs_after_entry.median": id * 1000,
  "latest.earnings.6_yrs_after_entry.median": id * 500,
});
const execute = async (tool: string, args: object) => {
  const registered = tools.find(t => t.name === tool)!;
  return JSON.parse(await registered.execute(registered.parameters.parse(args), {} as never) as string);
};
const reply = (rows: object[], perPage: number, page = 0) => Response.json({
  metadata: { total: rows.length, per_page: perPage, page }, results: rows.slice(page * perPage, (page + 1) * perPage),
});

it("14 every ranking sends both filters and returns matching institutions", async () => {
  const rows = [school(1, "101", "NY"), school(2, "102", "CA", 2), school(3, "103")];
  vi.stubGlobal("fetch", async input => {
    const q = new URL(input).searchParams;
    return reply(rows.filter(row => ["school.state", "school.ownership"].every(key =>
      q.get(key) === null || q.get(key) === String(row[key]))), 20);
  });
  for (const ranking of ["earnings", "expensive", "graduation"]) {
    const result = await execute("scorecard_top", { ranking, state: "CA", ownership: 1 });
    expect(result.data.rows.map(row => row[result.data.columns.indexOf("id")])).toEqual([3]);
  }
});

it("15 comparison prefers an exact institution, accepts an ID and surfaces ambiguous partial matches", async () => {
  vi.stubGlobal("fetch", async input => {
    const q = new URL(input).searchParams;
    const rows = [school(1, "Unit 101 East"), school(2, "Unit 101"), school(3, "Unit 202")];
    const id = q.get("id");
    const label = q.get("school.name");
    return reply(rows.filter(row => id ? String(row.id) === id : row["school.name"].includes(label ?? "")),
      Number(q.get("per_page") ?? 20), Number(q.get("page") ?? 0));
  });
  const result = await execute("scorecard_compare", { schools: "Unit 101, 3, Unit 10" });
  const rows = result.data.rows.map(row => Object.fromEntries(result.data.columns.map((key, index) => [key, row[index]])));
  expect(rows[0].id).toBe(2);
  expect(rows[1].id).toBe(3);
  expect(rows[2].error).toMatch(/ambiguous/i);
  expect(rows[2].candidates).toContain("Unit 101 East");
});

it("16 Scorecard states dollars and six or ten years after entry in the output and prompt", async () => {
  vi.stubGlobal("fetch", async input => {
    const q = new URL(input).searchParams;
    expect(q.get("_fields")).toContain("latest.earnings.10_yrs_after_entry.median");
    return reply([school(90, "Unit 303")], 20);
  });
  const result = await execute("scorecard_search", { state: "TX" });
  expect(result.data.columns).toContain("medianEarnings10yr");
  expect(result.meta.earnings).toMatchObject({ unit: "USD", yearsAfterEntry: [6, 10] });
  expect(tools.find(tool => tool.name === "scorecard_search")!.description).toMatch(/after entry/);
  expect(await prompts.find(prompt => prompt.name === "college_roi")!.load({})).toMatch(/after entry/);
});
