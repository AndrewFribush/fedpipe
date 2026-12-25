import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/fbi/tools.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function execute(name: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === name)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

it("24 advertises the same bias codes the tool sends", async () => {
  const tool = tools.find(tool => tool.name === "fbi_hate_crime")!;
  expect(tool.description).toMatch(/21.*Anti-Jewish/);
  expect(tool.description).toMatch(/24.*Anti-Islamic/);
  get.mockResolvedValue([{ count: 1 }]);
  for (const bias of ["12", "14", "21", "22", "24"]) {
    await execute("fbi_hate_crime", { bias, from_year: 2023, to_year: 2023 });
    expect(get.mock.lastCall?.[0]).toBe(`/hate-crime/national/${bias}`);
  }
});

it("25 discloses the effective NIBRS window for empty and populated results", async () => {
  const year = new Date().getFullYear();
  get.mockImplementation(async (_path, { from }) => from === "01-2000" ? [{ count: 1 }] : []);
  const empty = await execute("fbi_nibrs", { offense: "220" });
  expect(get.mock.lastCall?.[1]).toMatchObject({ from: `01-${year - 5}`, to: `12-${year}` });
  expect(empty.meta).toMatchObject({ from: `01-${year - 5}`, to: `12-${year}` });
  const historical = await execute("fbi_nibrs", { offense: "220", from_year: 2000, to_year: 2000 });
  expect(historical.meta).toMatchObject({ from: "01-2000", to: "12-2000" });
  expect(historical.data.rows).toEqual([[1]]);
});

it("26 retains sorted per-period population and coverage for crime comparisons", async () => {
  get.mockResolvedValue({
    offenses: { rates: { "02-2023": 1, "01-2023": 2 }, actuals: { "02-2023": 2, "01-2023": 1 } },
    populations: { "02-2023": 5000, "01-2023": 10000 },
    tooltips: { coverage: { "02-2023": 50, "01-2023": 95 }, axisLabel: "Count" },
  });
  const answer = await execute("fbi_crime_summarized", { offense: "V", from_year: 2023, to_year: 2023 });
  expect(answer.record.populations).toEqual([{ period: "01-2023", value: 10000 }, { period: "02-2023", value: 5000 }]);
  expect(answer.record.tooltips.coverage).toEqual([{ period: "01-2023", value: 95 }, { period: "02-2023", value: 50 }]);
  expect(answer.record.tooltips.axisLabel).toBeUndefined();
});
