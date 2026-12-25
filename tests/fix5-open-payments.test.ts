import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache } from "../src/apis/open-payments/sdk.js";
import { tools } from "../src/apis/open-payments/tools.js";

let cache: string;
beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "fedpipe-fix5-cms-"));
  vi.stubEnv("XDG_CACHE_HOME", cache);
  clearCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(candidate => candidate.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}

function tableRows(output: { data: { columns: string[]; rows: unknown[][] } }) {
  return output.data.rows.map(row => Object.fromEntries(output.data.columns.map((column, i) => [column, row[i]])));
}

it("16 ranks stable CMS profiles separately and excludes unidentified recipients", async () => {
  const profile = "covered_recipient_profile_id";
  const payments: Record<string, string | number | null>[] = [
    { [profile]: "00001", recipient_city: "1", recipient_state: "VT", amount: 100 },
    { [profile]: "00002", recipient_city: "1", recipient_state: "VT", amount: 200 },
    { [profile]: "00002", recipient_city: "2", recipient_state: "VT", amount: 50 },
    { [profile]: null, recipient_city: "1", recipient_state: "VT", amount: 500 },
    { [profile]: "", recipient_city: "2", recipient_state: "VT", amount: 600 },
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    if (new URL(input).pathname.includes("/metastore/")) {
      return Response.json([{ identifier: "general-fixture", title: "2025 General Payment Data" }]);
    }
    const body = JSON.parse(init?.body as string);
    const groups = new Map<string, Record<string, number | string | null>>();
    for (const payment of payments) {
      if (body.conditions.some((condition: { property: string; operator: string; value: string }) =>
        condition.property === profile && condition.operator === "<>" &&
        (payment[profile] === null || payment[profile] === condition.value))) continue;
      const key = JSON.stringify(body.groupings.map((field: string) => payment[field]));
      const previous = groups.get(key);
      groups.set(key, {
        ...Object.fromEntries(body.groupings.map((field: string) => [field, payment[field]])),
        total_payments: Number(previous?.total_payments ?? 0) + Number(payment.amount),
        payment_count: Number(previous?.payment_count ?? 0) + 1,
      });
    }
    const results = [...groups.values()].sort((a, b) => Number(b.total_payments) - Number(a.total_payments));
    return Response.json({ results, count: results.length });
  }));

  const output = await execute("open_payments_top_doctors", { state: "VT", year: "2025" });
  expect(tableRows(output)).toMatchObject([
    { [profile]: "00002", total_payments: 250, payment_count: 2 },
    { [profile]: "00001", total_payments: 100, payment_count: 1 },
  ]);
  expect(output.summary).toMatch(/without a CMS profile ID/i);
});

function mockCatalog(titles: string[], query: (url: URL, init?: RequestInit) => Response) {
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.includes("/metastore/")) {
      return Response.json(titles.map((title, i) => ({ title, identifier: String(i) })));
    }
    return query(url, init);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it.each(["search", "research", "ownership"])("15 rejects an absent year/type before querying %s payments", async tool => {
  const fetch = mockCatalog(["2024 General Payment Data", "2025 General Payment Data", "2023 Research Payment Data"], () =>
    Response.json({ results: [{ record_id: "wrong-dataset" }], count: 1 }));
  await expect(execute(`open_payments_${tool}`, { year: "2018" })).rejects.toThrow(/2018/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("15 reports the latest program year for the specific requested type", async () => {
  mockCatalog(["2025 General Payment Data", "2023 Research Payment Data"], url => {
    expect(url.pathname).toMatch(/\/1$/);
    return Response.json({ results: [{ record_id: "fixture" }], count: 1 });
  });
  const output = await execute("open_payments_research", {});
  expect(output.meta).toMatchObject({ programYear: "2023", paymentType: "research" });
});

it("17 reports the national summary count and allows the last row to be retrieved", async () => {
  mockCatalog(["National Level Payment Totals"], url => {
    const limit = Number(url.searchParams.get("limit"));
    const offset = Number(url.searchParams.get("offset"));
    const results = Array.from({ length: 21 }, (_, i) => ({ program_year: 2005 + i })).slice(offset, offset + limit);
    return Response.json({ results, count: 21 });
  });
  const output = await execute("open_payments_summary", {});
  expect(output.data).toMatchObject({ total: 21, truncated: true });
  expect(output.meta).toMatchObject({ nextOffset: 20, limit: 20 });
  const next = await execute("open_payments_summary", { offset: output.meta.nextOffset });
  expect(next.data.items).toEqual([{ program_year: 2025 }]);
});

it.each(["search", "top", "top_doctors"])("18 treats wildcards literally in every %s filter", async tool => {
  mockCatalog(["2025 General Payment Data"], (url, init) => {
    type Condition = { property: string; value: string; operator: string };
    const post = init?.body ? JSON.parse(init.body as string).conditions : undefined;
    function getCondition(prefix: string): Condition {
      return {
        property: url.searchParams.get(`${prefix}[property]`)!,
        value: url.searchParams.get(`${prefix}[value]`)!,
        operator: url.searchParams.get(`${prefix}[operator]`)!,
      };
    }
    const company: Condition = post?.[0] ?? getCondition("conditions[0]");
    const specialty: Condition = post?.[1] ?? getCondition("conditions[1]");
    const products: Condition[] = post?.[2].conditions ??
      [0, 1].map(i => getCondition(`conditions[2][conditions][${i}]`));
    const groupOperator = post?.[2].groupOperator ?? url.searchParams.get("conditions[2][groupOperator]");
    expect(groupOperator).toBe("or");
    expect([company, specialty, ...products].map(condition => condition.property)).toEqual([
      "submitting_applicable_manufacturer_or_applicable_gpo_name",
      "covered_recipient_specialty_1",
      "name_of_drug_or_biological_or_device_or_medical_supply_1",
      "name_of_drug_or_biological_or_device_or_medical_supply_2",
    ]);
    function matches(text: string, condition: Condition) {
      if (condition.operator.toLowerCase() === "contains") return text.includes(condition.value);
      const wildcard = condition.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("%", ".*").replaceAll("_", ".");
      return new RegExp(`^${wildcard}$`).test(text);
    }
    const results = [
      { record_id: "1", covered_recipient_profile_id: "01", terms: ["100%_", "100%_", "", "100%_"] },
      { record_id: "2", covered_recipient_profile_id: "02", terms: ["1000X", "100%_", "", "100%_"] },
      { record_id: "3", covered_recipient_profile_id: "03", terms: ["100%_", "1000X", "", "100%_"] },
      { record_id: "4", covered_recipient_profile_id: "04", terms: ["100%_", "100%_", "1000X", ""] },
    ].filter(({ terms }) => matches(terms[0], company) && matches(terms[1], specialty) &&
      products.some((condition, i) => matches(terms[i + 2], condition)));
    return Response.json({ results, count: results.length });
  });
  const output = await execute(`open_payments_${tool}`, { company: "100%_", specialty: "100%_", product: "100%_" });
  expect(output.data.rows).toHaveLength(1);
  expect(output.data.total).toBe(1);
});
