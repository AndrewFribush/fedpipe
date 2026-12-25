import { beforeEach, expect, it, vi } from "vitest";
import { latestCot } from "../src/apis/cftc/sdk.js";
import { tools } from "../src/apis/cftc/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

const markets = [
  ["001001", "GOLD - ALPHA EXCHANGE", ["2026-12-15", "2026-12-08"]],
  ["001002", "GOLD - BETA EXCHANGE", ["2026-12-08", "2026-12-01"]],
  ["002001", "SILVER - ALPHA EXCHANGE", ["2026-12-15", "2026-12-08", "2026-12-01"]],
  ["002002", "MINI SILVER - ALPHA EXCHANGE", ["2026-12-15", "2026-12-08"]],
] as const;

beforeEach(() => {
  get.mockImplementation(async (_path: string, params: Record<string, string | number>) => {
    const where = String(params.$where ?? "");
    const term = /like (?:upper\()?\'%([^%]+)%\'/i.exec(where)?.[1]?.toUpperCase();
    const ids = [...where.matchAll(/cftc_contract_market_code\s*=\s*'([^']+)'/g)].map(match => match[1]);
    const dates = [...where.matchAll(/report_date_as_yyyy_mm_dd\s*=\s*'([^']+)'/g)].map(match => match[1].slice(0, 10));
    const filtered = markets.filter(([code, name]) => params.$group
      ? (!!term && name.includes(term)) || ids.includes(code)
      : !ids.length || ids.includes(code));
    const rows = filtered.flatMap(([code, name, periods]) => {
      const base = { cftc_contract_market_code: code, market_and_exchange_names: name };
      if (params.$group) return [{ ...base, latest_report_date: `${periods[0]}T00:00:00.000` }];
      return [...periods].filter(period => !dates.length || dates.includes(period)).map(period => ({
        ...base, report_date_as_yyyy_mm_dd: `${period}T00:00:00.000`, open_interest_all: "1",
      }));
    });
    const date = (row: Record<string, string>) => row.report_date_as_yyyy_mm_dd ?? row.latest_report_date;
    rows.sort((a, b) => date(b).localeCompare(date(a)));
    const off = Number(params.$offset ?? 0);
    return rows.slice(off, off + Number(params.$limit ?? 1000));
  });
});

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(input), {} as never) as string);
}

it("33 selects the most recent report per contract market even if the latest dates differ", async () => {
  const result = await call("cftc_cot", { market: "gold", limit: 3 });
  expect(result.data.total).toBe(2);
  expect(result.data.items.map((r: { reportDate: string }) => r.reportDate)).toEqual(["2026-12-15", "2026-12-08"]);
  expect((await latestCot("gold", 3)).map(r => r.market)).toEqual(["GOLD - ALPHA EXCHANGE", "GOLD - BETA EXCHANGE"]);
  const first = await call("cftc_cot", { market: "gold", limit: 1 });
  expect(first.meta).toMatchObject({ nextOffset: 1, returned: 1 });
  expect(first.data.total).toBe(2);
});

it("34 resolves exact names and codes before querying weekly history and surfaces ambiguity", async () => {
  const result = await call("cftc_cot_history", { market: "SILVER - ALPHA EXCHANGE", weeks: 2 });
  expect(result.data.items.map((r: { reportDate: string }) => r.reportDate)).toEqual(["2026-12-15", "2026-12-08"]);
  expect(result.data.items.every((r: { contractMarketCode: string }) => r.contractMarketCode === "002001")).toBe(true);
  const code = await call("cftc_cot_history", { market: "002002", weeks: 2 });
  expect(code.data.items[0].market).toBe("MINI SILVER - ALPHA EXCHANGE");
  const ambiguous = await call("cftc_cot_history", { market: "silver", weeks: 2 });
  expect(ambiguous.record.candidates.map((r: { contractMarketCode: string }) => r.contractMarketCode)).toEqual(["002001", "002002"]);
});
