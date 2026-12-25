import type { Tool } from "fastmcp";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { getAllTools } from "./helpers.js";
import { registerResolvers } from "../src/server/resolvers.js";

const definitions = new Map(getAllTools().map(([, tool]) => [tool.name, tool as Tool<any, any>]));
const registered = new Map<string, Tool<any, any>>();
const sources = new Map<string, ReturnType<typeof vi.fn>>();

function source(tool: string) {
  if (!sources.has(tool)) sources.set(tool, vi.fn().mockResolvedValue(JSON.stringify({ dataType: "empty", data: null })));
  return sources.get(tool)!;
}

registerResolvers({ addTool: tool => { registered.set(tool.name, tool); } }, name => {
  const definition = definitions.get(name);
  return definition && { ...definition, execute: source(name) };
});

beforeEach(() => {
  for (const execute of sources.values()) execute.mockReset().mockResolvedValue(JSON.stringify({ dataType: "empty", data: null }));
});

const list = (tool: string, items: unknown[]) => source(tool).mockResolvedValue(JSON.stringify({ data: { items } }));
const table = (tool: string, columns: string[], rows: unknown[][]) => source(tool).mockResolvedValue(JSON.stringify({ data: { columns, rows } }));
async function resolve(toolName: string, name: string) {
  const tool = registered.get(toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse({ name }), {} as never) as string);
}

const candidate = { name: "BETA, ALPHA", candidateId: "H1", state: "GA", district: "02", office: "House" };
const correctMember = { name: "Beta, Alpha", bioguideId: "B2", state: "Georgia", district: 2, chamber: "House of Representatives" };

it("resolves the whole name and selects the largest receipts at the latest coverage date", async () => {
  list("fec_search_candidates", [candidate]);
  list("congress_search_members", [{ ...correctMember, name: "Beta, Gamma", bioguideId: "B1" }, correctMember]);
  table("fec_candidate_financials", ["coverageEnd", "receipts"], [["2026-04-01", 600], ["2026-04-01", 5], ["2025-12-31", 900]]);
  const { record } = await resolve("resolve_person", "Alpha Beta");
  expect(record.congressMember.bioguideId).toBe("B2");
  expect(record.latestFundraising).toMatchObject({ receipts: 600, coverageThrough: "2026-04-01" });
});

it("rejects name matches that contradict the selected candidate's chamber or district", async () => {
  list("fec_search_candidates", [candidate]);
  list("congress_search_members", [
    { ...correctMember, chamber: "Senate", district: null },
    { ...correctMember, district: 5 },
    { ...correctMember, name: "Beta, Alphabet" },
  ]);
  expect((await resolve("resolve_person", "Alpha Beta")).record.congressMember).toBeNull();
});

it("does not use surname fallback to select between two members", async () => {
  list("fec_search_candidates", [{ ...candidate, district: null }]);
  list("congress_search_members", [correctMember, { ...correctMember, name: "Beta, Gamma", bioguideId: "B3" }]);
  expect((await resolve("resolve_person", "Beta")).record.congressMember).toBeNull();
});

it("checks contracts and grants across a labeled multi-year period with independent source errors", async () => {
  source("usa_spending_by_award").mockImplementation(async ({ award_type }) => {
    if (award_type === "contracts") throw new Error("contracts unavailable");
    return JSON.stringify({ data: { items: [{ recipientName: "Org 1", awardAmount: 340 }] } });
  });
  const result = await resolve("resolve_entity", "Org 1");
  const { record } = result;
  const fiscalYear = new Date().getUTCFullYear() + Number(new Date().getUTCMonth() >= 9);
  expect(source("usa_spending_by_award").mock.calls.map(([args]) => args)).toEqual(
    ["contracts", "grants"].map(award_type => expect.objectContaining({
      award_type, start_date: `${fiscalYear - 5}-10-01`, end_date: new Date().toISOString().slice(0, 10),
    })),
  );
  expect(record.federalAwards).toEqual([expect.objectContaining({ recipientName: "Org 1", awardTypeGroup: "grants" })]);
  expect(record.federalAwardsSearch).toMatchObject({ byType: { contracts: { error: "contracts unavailable" }, grants: { returned: 1 } } });
  expect(result.summary).toMatch(/USAspending.*contracts.*grants/i);
});

it("uses the latest CMS discovery, reports its year and derives follow-up years from the date", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-15T12:00:00Z"));
  try {
    table("open_payments_search", ["programYear"], [["2025"]]);
    list("lobbying_search", [{ year: 2026 }]);
    list("fec_search_committees", [{ committeeId: "C1", name: "Org 1 PAC", type: "Qualified PAC" }]);
    const { record } = await resolve("resolve_entity", "Org 1");
    expect(source("open_payments_search").mock.calls[0][0]).not.toHaveProperty("year");
    expect(record.pharma.programYear).toBe("2025");
    expect(record.nextSteps.lobbyingDetail).toContain("filing_year=2027");
    expect(record.nextSteps.pacMoney).toContain("cycle=2028");
  } finally {
    vi.useRealTimers();
  }
});

const county = { level: "county", name: "001 County, Pennsylvania", geoid: "42001", fips: { state: "42", county: "001" }, ucgid: "0500000US42001", match: "exact" };

it("uses the newest published ACS 5-year base dataset and a verified annual QCEW year", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-15T12:00:00Z"));
  try {
    list("census_resolve_geography", [county]);
    list("census_datasets", [{ path: "2026/acs/acs5/profile" }, { path: "2024/acs/acs5" }, { path: "2025/acs/acs5" }]);
    table("census_query", ["B01001_001E"], [["1234"]]);
    source("bls_county_wages").mockImplementation(async ({ year }) => JSON.stringify({
      data: year === 2025 ? { columns: ["employment"], rows: [[100]] } : null,
    }));
    const { record } = await resolve("resolve_place", "001 County, PA");
    expect(source("census_query").mock.calls[0][0].dataset).toBe("2025/acs/acs5");
    expect(record.demographics.source).toBe("ACS 2025 5-year");
    expect(record.nextSteps.moreDemographics).toContain("2025/acs/acs5");
    expect(record.nextSteps.wages).toContain("year=2025");
    expect(record.qcewPeriod).toEqual({ year: 2025, quarter: "a" });
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["York, PA", { level: "place", name: "York city, Pennsylvania", geoid: "4287048", fips: { state: "42" }, ucgid: "1600000US4287048", match: "exact" },
    { level: "state", name: "New York", geoid: "36", fips: { state: "36" }, ucgid: "0400000US36", match: "partial" }],
  ["Kansas", { level: "state", name: "Kansas", geoid: "20", fips: { state: "20" }, ucgid: "0400000US20", match: "exact" },
    { level: "state", name: "Arkansas", geoid: "05", fips: { state: "05" }, ucgid: "0400000US05", match: "partial" }],
  ["Indiana, PA", { level: "place", name: "Indiana borough, Pennsylvania", geoid: "4236820", fips: { state: "42" }, ucgid: "1600000US4236820", match: "exact" },
    { level: "state", name: "Indiana", geoid: "18", fips: { state: "18" }, ucgid: "0400000US18", match: "exact" }],
])("prefers the qualified exact geography for %s", async (query, exact, wrong) => {
  list("census_resolve_geography", [exact, wrong]);
  list("census_datasets", [{ path: "2025/acs/acs5" }]);
  source("census_query").mockImplementation(async ({ ucgid }) => JSON.stringify({ data: {
    columns: ["ucgid", "B01001_001E"],
    rows: ucgid.includes(",") ? [[exact.ucgid, 12_000], [wrong.ucgid, 99_000]] : [[ucgid, 12_000]],
  } }));
  expect((await resolve("resolve_place", query)).record.census.geoid).toBe(exact.geoid);
  expect(source("census_query")).toHaveBeenCalledTimes(1);
});

it("reports multiple qualified geography matches and population-ranks only that tier", async () => {
  const place = { ...county, level: "place", name: "001 city, Pennsylvania", geoid: "4200100", ucgid: "1600000US4200100" };
  list("census_resolve_geography", [county, place]);
  list("census_datasets", [{ path: "2025/acs/acs5" }]);
  table("census_query", ["ucgid", "B01001_001E"], [[county.ucgid, 5], [place.ucgid, 10]]);
  const result = await resolve("resolve_place", "001, PA");
  expect(result.record.census.geoid).toBe(place.geoid);
  expect(result.summary).toMatch(/AMBIGUOUS/);
});

it("keeps partial issuer and committee matches out of identity and follow-up fields", async () => {
  list("sec_ticker_lookup", [{ cik: "222", ticker: "ABCD", name: "Org 2", match: "partial" }]);
  list("fec_search_committees", [
    { committeeId: "C2", name: "ABCD PAC", type: "Qualified PAC" },
    { committeeId: "C3", name: "AB Neighbor PAC", type: "Qualified PAC" },
  ]);
  source("lobbying_search").mockRejectedValue(new Error("upstream unavailable"));
  const result = await resolve("resolve_entity", "AB");
  expect(source("usa_spending_by_award").mock.calls[0][0].recipient).toBe("AB");
  expect(result.record.nextSteps.financials).toBeUndefined();
  expect(result.record.fecCommittees).toBeNull();
  expect(result.summary).toMatch(/unavailable.*lobbying/i);
});

it("uses an exact FEC name rather than the first partial candidate and skips a same-surname committee", async () => {
  list("fec_search_candidates", [{ ...candidate, candidateId: "H9", name: "BETA, ALPHABET" }, candidate]);
  list("congress_search_members", [correctMember]);
  list("fec_search_committees", [
    { committeeId: "C9", name: "Gamma Beta for House", type: "House", designation: "Principal campaign committee" },
    { committeeId: "C1", name: "Alpha Beta for House", type: "House", designation: "Principal campaign committee" },
  ]);
  const { record } = await resolve("resolve_person", "Alpha Beta");
  expect(source("fec_candidate_financials").mock.calls[0][0].candidate_id).toBe("H1");
  expect(record.likelyPrincipalCommittee.committeeId).toBe("C1");
});

it("surfaces ambiguous FEC candidates and avoids attaching finances to one of them", async () => {
  list("fec_search_candidates", [candidate, { ...candidate, name: "BETA, GAMMA", candidateId: "H3" }]);
  const result = await resolve("resolve_person", "Beta");
  expect(result.summary).toMatch(/FEC.*ambiguous/i);
  expect(source("fec_candidate_financials")).not.toHaveBeenCalled();
});

it("joins ACS demographics on geography and treats suppressed estimates as missing", async () => {
  list("census_resolve_geography", [county]);
  list("census_datasets", [{ path: "2025/acs/acs5" }]);
  table("census_query", ["ucgid", "B01001_001E", "B19013_001E", "B25077_001E"], [
    ["0500000US42003", "9999", "55000", "50000"],
    [county.ucgid, "0", "-666666666", null],
  ]);
  const result = await resolve("resolve_place", "001 County, PA");
  expect(result.record.demographics).toMatchObject({ population: 0, medianHouseholdIncome: null, medianHomeValue: null });
  expect(result.summary).toMatch(/Population 0/i);
});

it("uses the module's real parameter contracts for internal resolver calls", async () => {
  list("fec_search_candidates", [candidate]);
  list("congress_search_members", [correctMember]);
  await resolve("resolve_person", "Alpha Beta");
  expect(source("congress_search_members")).toHaveBeenCalledWith(expect.objectContaining({ limit: 100, state: "GA" }), expect.anything());
  await resolve("resolve_entity", "Org 1");
  expect(source("usa_spending_by_award")).toHaveBeenCalledTimes(2);
  list("census_datasets", [{ path: "2025/acs/acs5" }]);
  list("census_resolve_geography", [county]);
  await resolve("resolve_place", "001 County, PA");
  expect(source("census_query")).toHaveBeenCalledWith(expect.objectContaining({ dataset: "2025/acs/acs5" }), expect.anything());
  for (const [name, fn] of sources) {
    const definition = definitions.get(name);
    expect(definition, name).toBeDefined();
    for (const [args] of fn.mock.calls) {
      expect(definition!.parameters.strict().safeParse(args).success, name).toBe(true);
    }
  }
});

it("rejects resolver arguments outside the downstream tool's runtime schema", async () => {
  const local = new Map<string, Tool<any, any>>();
  const execute = vi.fn(async () => JSON.stringify({ data: { items: [] } }));
  registerResolvers({ addTool: t => { local.set(t.name, t); } }, name => name === "sec_ticker_lookup"
    ? { name, description: "test", parameters: z.object({ query: z.string() }), execute }
    : undefined);
  const result = JSON.parse(await local.get("resolve_entity")!.execute({ name: "Org 1" }, {} as never) as string);
  expect(execute).not.toHaveBeenCalled();
  expect(result.record.sec.error).toMatch(/limit/);
});

it("checks a surname-only Congress result against the full FEC identity", async () => {
  list("fec_search_candidates", [{ ...candidate, district: null }]);
  list("congress_search_members", [{ ...correctMember, name: "Beta, Gamma", bioguideId: "B3" }]);
  expect((await resolve("resolve_person", "Beta")).record.congressMember).toBeNull();
});
