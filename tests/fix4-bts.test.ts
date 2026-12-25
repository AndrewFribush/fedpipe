import { expect, it, vi } from "vitest";
import { TRANSPORT_FIELDS } from "../src/apis/bts/sdk.js";
import { tools } from "../src/apis/bts/tools.js";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../src/shared/client.js", () => ({ createClient: () => ({ get }) }));

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(input), {} as never) as string);
}

it("29 identifies urban rail, fixed-route bus and other transit mode series", async () => {
  const row = {
    date: "2024-04-01", system_use_transit_ridership: "101",
    system_use_transit_ridership_1: "202", system_use_transit_ridership_2: "303",
  };
  get.mockResolvedValue([row]);
  const result = await call("bts_transport_stats", {});
  const fields = [
    ["system_use_transit_ridership", /urban rail/i],
    ["system_use_transit_ridership_1", /fixed.route bus/i],
    ["system_use_transit_ridership_2", /other transit modes/i],
  ] as const;
  for (const [field, label] of fields) {
    expect(TRANSPORT_FIELDS[field]).toMatch(label);
    expect(result.meta.columnDescriptions[field]).toMatch(label);
    expect(result.data.rows[0][result.data.columns.indexOf(field)]).toBe(row[field]);
  }
});

it("30 discloses a next border page and uses stable ordering for date ties", async () => {
  const rows = ["El Paso", "Laredo"].map((port_name, i) => ({
    date: "2024-04-01", port_name, port_code: `240${i}`, measure: "Trucks", value: "1",
  }));
  get.mockImplementation(async (_path, params) =>
    rows.slice(Number(params.$offset ?? 0), Number(params.$offset ?? 0) + Number(params.$limit)));
  const input = { state: "Texas", measure: "Trucks", limit: 1 };
  const first = await call("bts_border_crossings", input);
  expect(first.meta).toMatchObject({ offset: 0, returned: 1, nextOffset: 1, hasMore: true });
  expect(first.data.rows[0]).toContain("El Paso");
  const last = await call("bts_border_crossings", { ...input, offset: first.meta.nextOffset });
  expect(last.data.rows[0]).toContain("Laredo");
  expect(last.meta).toMatchObject({ hasMore: false });
  expect(get.mock.lastCall?.[1].$order).toMatch(/date DESC,.+port_code/i);
});
