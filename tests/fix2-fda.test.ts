import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/fda/tools.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function execute(name: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === name)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

const pageableTools = tools.filter(tool => "skip" in tool.parameters.shape).map(tool => tool.name);

it.each(pageableTools)("17 covers every record across two pages of %s", async name => {
  get.mockImplementation(async (_path, { limit, skip = 0 }) => ({
    meta: { results: { total: 26, limit, skip } },
    results: Array.from({ length: Math.max(0, Math.min(limit, 26 - skip)) }, () => ({})),
  }));
  const first = await execute(name, { limit: 25 });
  expect(first.data.items).toHaveLength(25);
  expect(first.meta).toMatchObject({ nextSkip: 25, returnedCount: 25, hasMore: true });
  const second = await execute(name, { limit: 25, skip: first.meta.nextSkip });
  expect(second.data.items).toHaveLength(1);
  expect(second.meta).toMatchObject({ skip: 25, returnedCount: 1, hasMore: false });
  expect(get.mock.lastCall?.[1].skip).toBe(25);
});

it.each([["fda_count", 101, { endpoint: "drug/event" }], ["fda_drug_counts", 51, {}]])("18 emits all returned count categories for %s", async (name, limit, extra) => {
  get.mockImplementation(async (_path, params) => ({
    results: Array.from({ length: params.limit }, (_, i) => ({ term: String(i), count: 1 })),
  }));
  const result = await execute(name, { ...extra, count_field: "patient.reaction.reactionmeddrapt.exact", limit });
  expect(result.data.rows).toHaveLength(limit);
  expect(result.data.total).toBe(limit);
});

it("19 includes dosage and administration and declares the excerpt limit", async () => {
  get.mockResolvedValue({ meta: { results: { total: 1 } }, results: [{ warnings: ["Warning"], dosage_and_administration: ["Instructions ".repeat(80)] }] });
  const answer = await execute("fda_drug_labels", { search: "id:fixture-label" });
  expect(answer.data.items[0].dosageAndAdministration).toMatch(/^Instructions .*…$/);
  expect(answer.meta.excerptMaxCharacters).toBe(500);
});

it("20 selects the latest dated submission independent of source order", async () => {
  const submissions = ["20240305", "20260109", "20200101"].map(submission_status_date => ({ submission_status_date, submission_status: "AP" }));
  get.mockResolvedValue({ meta: { results: { total: 2 } }, results: [{ submissions }, { submissions: [...submissions].reverse() }] });
  const answer = await execute("fda_approved_drugs", { search: "application_number:fixture" });
  expect(answer.data.items.map((item: { latestSubmission: { date: string } }) => item.latestSubmission.date)).toEqual(["20260109", "20260109"]);
  expect(tools.find(tool => tool.name === "fda_approved_drugs")?.description).toMatch(/latest dated submission/i);
});
