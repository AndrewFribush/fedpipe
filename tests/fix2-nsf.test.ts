import { expect, it, vi } from "vitest";
import { tools } from "../src/apis/nsf/tools.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function execute(name: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === name)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

it("21 includes NSF's total and accepts the follow-up offset", async () => {
  get.mockImplementation(async (_path, { offset = 0, rpp }) => ({
    response: { metadata: { totalCount: 2, offset, rpp }, award: offset < 2 ? [{ id: offset ? "0100002" : "0100001" }] : [] },
  }));
  const first = await execute("nsf_search_awards", { keyword: "example", limit: 1 });
  expect(first.data.total).toBe(2);
  expect(first.meta).toMatchObject({ totalCount: 2, returnedCount: 1, offset: 0, rpp: 1, nextOffset: 1 });
  const next = await execute("nsf_search_awards", { keyword: "example", limit: 1, offset: first.meta.nextOffset });
  expect(next.data.items[0].id).toBe("0100002");
  const empty = await execute("nsf_search_awards", { keyword: "example", limit: 1, offset: 2 });
  expect(empty).toMatchObject({ dataType: "empty", meta: { totalCount: 2, offset: 2, returnedCount: 0 } });
});

it("22 surfaces HTTP 200 NSF errors for searches and details but accepts valid empty results", async () => {
  get.mockResolvedValue({ response: { serviceNotification: [{ notificationType: "ERROR", notificationCode: "AwardAPI-002", notificationMessage: "Invalid request" }] } });
  await expect(execute("nsf_search_awards", { keyword: "fixture" })).rejects.toThrow(/AwardAPI-002.*Invalid request/);
  await expect(execute("nsf_award", { award_id: "0100099" })).rejects.toThrow(/AwardAPI-002.*Invalid request/);
  get.mockResolvedValue({ response: { metadata: { totalCount: 0 }, award: [] } });
  await expect(execute("nsf_search_awards", { keyword: "fixture" })).resolves.toMatchObject({ dataType: "empty" });
});

it("23 returns the complete award abstract", async () => {
  const abstractText = "Text. ".repeat(210) + "Final sentence.";
  get.mockResolvedValue({ response: { award: [{ id: "0100003", abstractText }] } });
  const answer = await execute("nsf_award", { award_id: "0100003" });
  expect(answer.record.abstract).toBe(abstractText);
});
