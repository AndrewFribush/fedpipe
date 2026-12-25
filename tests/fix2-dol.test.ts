import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tools } from "../src/apis/dol/tools.js";

vi.mock("../src/shared/cache.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/shared/cache.js")>(),
  DiskCache: class {
    version() { return {}; }
    get() { return undefined; }
    set() {}
  },
}));

beforeEach(() => { vi.stubEnv("DOL_API_KEY", undefined); });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function execute(name: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === name)!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

it("32 rejects blank and error HTTP 200 responses while allowing HTTP 204", async () => {
  const query = { state: "BB" };
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response("", { status: 200 }))
    .mockResolvedValueOnce(Response.json({ error: { message: "Invalid filter" } }))
    .mockResolvedValueOnce(Response.json({ meta: { count: 0 } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  await expect(execute("dol_osha_inspections", query)).rejects.toThrow(/not valid JSON/);
  await expect(execute("dol_osha_inspections", query)).rejects.toThrow(/upstream API reported an error/);
  await expect(execute("dol_osha_inspections", query)).rejects.toThrow(/upstream JSON shape/);
  await expect(execute("dol_osha_inspections", query)).resolves.toMatchObject({ dataType: "empty" });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each(["U", "F"])("33 accepts and forwards OSHA violation type %s", async viol_type => {
  const fetch = vi.fn(async (_url: string) => Response.json({ data: [{ activity_nr: 1, viol_type }] }));
  vi.stubGlobal("fetch", fetch);
  const answer = await execute("dol_osha_violations", { viol_type });
  const url = new URL(fetch.mock.calls[0][0]);
  expect(JSON.parse(url.searchParams.get("filter_object")!)).toMatchObject({ field: "viol_type", value: viol_type });
  expect(answer.data.rows).toHaveLength(1);
});
