import { beforeEach, expect, it, vi } from "vitest";
import { prompts } from "../src/apis/naep/prompts.js";
import { tools } from "../src/apis/naep/tools.js";

const { get, getText } = vi.hoisted(() => ({ get: vi.fn(), getText: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get, getText }) }));
beforeEach(() => { get.mockReset(); getText.mockReset(); });

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}
const args = { subject: "reading", grade: 4 };
const row = (year: string, stattype: string, value: string) => ({ year, stattype, value, variable: "TOTAL", jurisdiction: "NP", se: "1" });
function column(result: any, key: string) {
  return result.data.rows.map((record: unknown[]) => record[result.data.columns.indexOf(key)]);
}

it("NAEP-01 distinguishes application failure, malformed envelopes and successful empty results", async () => {
  get.mockResolvedValueOnce({ status: 400, result: [] }).mockResolvedValueOnce({ status: 200 }).mockResolvedValue({ status: 200, result: [] });
  await expect(execute("naep_scores", args)).rejects.toThrow(/NAEP.*400/);
  await expect(execute("naep_scores", args)).rejects.toThrow(/NAEP.*result/);
  expect((await execute("naep_scores", args)).dataType).toBe("empty");
  getText.mockResolvedValue(JSON.stringify({ status: 400, result: [] }));
  await expect(execute("naep_available_variables", { subject: "reading", cohort: 1, years: "2024" })).rejects.toThrow(/NAEP.*400/);
});

it("NAEP-02 returns mutually exclusive levels using source estimates", async () => {
  const values: Record<string, string> = { "ALC:BB": "30", "ALC:AB": "70", "ALC:AP": "36", "ALC:AD": "10", "ALD:BA": "34", "ALD:PR": "26", "ALD:AD": "10" };
  get.mockImplementation(async (_path, p) => ({ status: 200, result: p.stattype.split(",").map((code: string) => row("2024", code, values[code])) }));
  const result = await execute("naep_achievement_levels", { ...args, year: "2024" });
  expect(column(result, "value")).toEqual(["30", "34", "26", "10"]);
  expect(column(result, "unit")).toEqual(["percent", "percent", "percent", "percent"]);
});

it("NAEP-03 identifies percentages and scale scores using the source statistic", async () => {
  get.mockImplementation(async (_path, p) => ({ status: 200, result: [row("2024", p.stattype, p.stattype === "ALC:AP" ? "34" : "215")] }));
  const pct = await execute("naep_scores", { ...args, stat_type: "ALC:AP" });
  expect(column(pct, "statType")).toEqual(["ALC:AP"]);
  expect(column(pct, "unit")).toEqual(["percent"]);
  expect(column(pct, "statistic")[0]).toMatch(/at or above proficient/i);
  expect(column(await execute("naep_scores", args), "unit")).toEqual(["scale score points"]);
});

it("NAEP-04 uses the current year for the snapshot and keeps dated comparisons", async () => {
  const prompt = String(await prompts[0].load({}));
  const snapshot = prompt.split("\n").find(line => line.includes("naep_scores"))!;
  expect(snapshot).toMatch(/Current/);
  expect(prompt.split("\n").find(line => line.includes("naep_compare_years"))).toMatch(/2022,2019,2017/);
  get.mockImplementation(async (_path, p) => ({ status: 200, result: [row(p.Year === "Current" ? "2024" : p.Year, "MN:MN", "215")] }));
  expect(column(await execute("naep_scores", { ...args, year: snapshot.match(/Current/)![0] }), "year")).toEqual(["2024"]);
});
