import { isBuiltin } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { accidentsByNNumber } from "../src/apis/ntsb/sdk.js";
import { tools } from "../src/apis/ntsb/tools.js";

const sqliteAvailable = isBuiltin("node:sqlite");

vi.mock("mdb-reader", () => ({
  default: class {
    getTable(table: string) {
      const events = [
        { ev_id: "E1", ntsb_no: "EXA24LA001", ev_date: "2024-06-01", ev_year: 2024, ev_state: "TX", ev_type: "ACC", ev_highest_injury: "FATL", inj_tot_f: 2, inj_tot_t: null },
        { ev_id: "E2", ntsb_no: "EXA23LA002", ev_date: "2023-06-01", ev_year: 2023, ev_state: "TX", ev_type: "ACC", inj_tot_f: 0, inj_tot_t: 6 },
      ];
      const aircraft = [
        { ev_id: "E1", regis_no: "303AB", acft_make: "TYPE A" },
        { ev_id: "E1", regis_no: "404AB", acft_make: "TYPE B" },
        { ev_id: "E2", regis_no: "303AB", acft_make: "TYPE A" },
      ];
      return { getData: () => table === "events" ? events : aircraft };
    }
  },
}));

vi.mock("../src/shared/bulk.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/shared/bulk.js")>();
  return {
    ...actual,
    bulkCacheDir: () => "/tmp",
    bulkDownload: async () => ({ buffer: Buffer.alloc(0), lastModified: "" }),
    unzipEntries: () => [["fixture.mdb", Buffer.alloc(0)]],
    ensureBulkDb: async ({ build }: { build: (db: DatabaseSync) => Promise<{ rowCount: number }> }) => {
      const sqlite = await import("node:sqlite");
      const db = new sqlite.DatabaseSync(":memory:");
      const { rowCount } = await build(db);
      return { db, status: { rowCount } };
    },
  };
});

async function search(args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === "ntsb_search")!;
  return JSON.parse(await tool.execute(tool.parameters.strict().parse(args), {} as never) as string);
}

it.skipIf(!sqliteAvailable)("30 groups a multi-aircraft accident before applying the event page limit", async () => {
  const query = { state: "TX", year: 2024, fatal_only: true, limit: 1 };
  const all = await search(query);
  expect(all.data.total).toBe(1);
  expect(all.data.items).toMatchObject([{ ntsbNo: "EXA24LA001", fatalities: 2, matchedAircraft: [{ make: "TYPE A" }, { make: "TYPE B" }] }]);
  const filtered = await search({ ...query, make: "TYPE B" });
  expect(filtered.data.items).toMatchObject([{ fatalities: 2, matchedAircraft: [{ make: "TYPE B" }] }]);
  const older = await search({ state: "TX", limit: 1, offset: 1 });
  expect(older.data.items).toMatchObject([{ ntsbNo: "EXA23LA002" }]);
  const empty = await search({ state: "TX", limit: 1, offset: 2 });
  expect(empty).toMatchObject({ dataType: "empty", meta: { total: 2, offset: 2, returnedCount: 0 } });
});

it.skipIf(!sqliteAvailable)("31 preserves unknown total aboard and known numeric values through ingest", async () => {
  const rows = await accidentsByNNumber("303AB");
  expect(rows.map(row => [row.totalAboard, row.fatalities])).toEqual([[null, 2], [6, 0]]);
});
