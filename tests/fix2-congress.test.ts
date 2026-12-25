import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/congress/tools.js";

const get = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/client.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/shared/client.js")>();
  return { ...actual, createClient: () => ({ get }) };
});

beforeEach(() => { get.mockReset(); });
afterEach(() => vi.unstubAllGlobals());

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

const bill = { congress: 118, bill_type: "hr", bill_number: 777 };
const senateVoteXml = "<roll_call_vote><vote_number>42</vote_number><vote_result>Passed</vote_result><members><member><party>D</party><vote_cast>Yea</vote_cast></member><member><party>R</party><vote_cast>Not Voting</vote_cast></member></members></roll_call_vote>";

function billActions(failNext = false) {
  get.mockImplementation(async (path, params) => {
    expect(path).toBe("/bill/118/hr/777/actions");
    if (params.offset === 100) {
      if (failNext) throw new Error("HTTP 403");
      return { actions: [{ recordedVotes: [{ chamber: "Senate", rollNumber: 42, sessionNumber: 2 }] }], pagination: { count: 101 } };
    }
    return {
      actions: Array.from({ length: 100 }, () => ({ actionDate: "2024-01-01" })),
      pagination: { count: 101, next: "https://api.congress.gov/v3/bill/118/hr/777/actions?offset=100&limit=100" },
    };
  });
}

it("04 finds a recorded roll call on a later action page", async () => {
  billActions();
  const fetch = vi.fn(async (_url: string) => new Response(senateVoteXml));
  vi.stubGlobal("fetch", fetch);
  const result = await execute("congress_bill_votes", bill);
  expect(result.record.senateVotes).toMatchObject([{ rollNumber: 42, result: "Passed" }]);
  expect(result.meta).toMatchObject({ actionsChecked: 101, actionHistoryStatus: "complete" });
  expect(fetch.mock.calls[0][0]).toContain("vote_118_2_00042.xml");
});

it("04 reports a failed later action page as partial", async () => {
  billActions(true);
  const result = await execute("congress_bill_votes", bill);
  expect(result.meta).toMatchObject({ actionsChecked: 100, actionHistoryStatus: "partial" });
  expect(result.summary).toMatch(/action history.*partial/i);
});

it("01 rejects Congress and state without a district before fetching", async () => {
  await expect(execute("congress_search_members", { congress: 118, state: "CA" })).rejects.toThrow(/district/i);
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValue({ members: [{ state: "California", district: 2 }] });
  await execute("congress_search_members", { congress: 118, state: "CA", district: 2 });
  expect(get.mock.calls[0][0]).toBe("/member/congress/118/CA/2");
});

it.each(["congress_search_bills", "congress_summaries_search"])("02 requires a Congress for a bill type in %s", async tool => {
  get.mockResolvedValue({ bills: [], summaries: [] });
  await expect(execute(tool, { bill_type: "s" })).rejects.toThrow(/requires a Congress/i);
  expect(get).not.toHaveBeenCalled();
});

it("03 scans beyond the first 100 titles and discloses the next source offset", async () => {
  const bills = Array.from({ length: 251 }, (_, i) => ({ number: i + 1, title: i === 100 ? "Orchard" : "Other" }));
  get.mockImplementation(async (_path, { offset, limit }) => ({
    bills: bills.slice(offset, offset + Math.min(100, limit)),
    pagination: { count: bills.length },
  }));
  const result = await execute("congress_search_bills", { congress: 118, bill_type: "hr", query: "Orchard" });
  expect(result.data?.items).toMatchObject([{ title: "Orchard" }]);
  expect(result.meta).toMatchObject({ offset: 0, scannedCount: 250, nextOffset: 250 });
});

it("05 retains the source count when cosponsors fail on details and full profiles", async () => {
  get.mockImplementation(async (path: string) => {
    if (path.endsWith("/cosponsors")) throw new Error("HTTP 403");
    if (path.endsWith("/777")) return { bill: { cosponsors: { count: 4 } } };
    return {};
  });
  for (const tool of ["congress_bill_details", "congress_bill_full_profile"]) {
    const result = await execute(tool, bill);
    expect(result.record.cosponsors).toMatchObject({ total: 4, status: "unavailable" });
    expect(result.record.cosponsors.partyBreakdown).toBeUndefined();
  }
  await expect(execute("congress_bill_cosponsors", bill)).rejects.toThrow(/403/);
});

it("06 tallies every cosponsor for details and labels a bounded standalone page", async () => {
  const cosponsors = [...Array.from({ length: 250 }, () => ({ party: "D" })), { party: "R" }];
  get.mockImplementation(async (path, params) => {
    if (!path.endsWith("/cosponsors")) return { bill: { cosponsors: { count: 251 } } };
    const offset = params.offset ?? 0;
    return { cosponsors: cosponsors.slice(offset, offset + params.limit), pagination: { count: cosponsors.length } };
  });
  const result = await execute("congress_bill_details", bill);
  expect(result.record.cosponsors).toMatchObject({ total: 251, partyBreakdown: { D: 250, R: 1 }, status: "complete" });
  const page = await execute("congress_bill_cosponsors", bill);
  expect(page.data.total).toBe(251);
  expect(page.meta).toMatchObject({ nextOffset: 250, returnedCount: 250, partyBreakdownScope: "returned page" });
  const next = await execute("congress_bill_cosponsors", { ...bill, offset: page.meta.nextOffset });
  expect(next.data.items).toMatchObject([{ party: "R" }]);
});

it("07 applies a House year override to the request and response", async () => {
  get.mockResolvedValue({ houseRollCallVoteMemberVotes: { results: [{ voteParty: "D", voteCast: "Aye" }] } });
  for (const arg of [{ congress: 119, session: 1 }, {}]) {
    const result = await execute("congress_house_votes", { year: 2024, vote_number: 7, ...arg });
    expect(get.mock.lastCall?.[0]).toBe("/house-vote/118/2/7/members");
    expect(result.record).toMatchObject({ congress: 118, session: 2, year: 2024 });
  }
});

it("08 counts voting separately from the member records in both chambers", async () => {
  get.mockResolvedValue({ houseRollCallVoteMemberVotes: { results: [{ voteParty: "D", voteCast: "Aye" }, { voteParty: "R", voteCast: "Not Voting" }] } });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(senateVoteXml)));
  for (const tool of ["congress_house_votes", "congress_senate_votes"]) {
    const result = await execute(tool, { congress: 118, session: 2, vote_number: 42 });
    expect(result.record).toMatchObject({ totalVoting: 1, memberRecordCount: 2, partyBreakdown: { R: { "Not Voting": 1 } } });
  }
});
