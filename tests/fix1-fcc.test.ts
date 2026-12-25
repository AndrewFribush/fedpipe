import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { searchFilings } from "../src/apis/fcc/sdk.js";
import { tools } from "../src/apis/fcc/tools.js";

let cache: string;
beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "fedpipe-fix1-"));
  vi.stubEnv("XDG_CACHE_HOME", cache);
  vi.stubEnv("DATA_GOV_API_KEY", undefined);
  vi.stubEnv("COURTLISTENER_API_TOKEN", undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});
const tool = tools.find(t => t.name === "fcc_search_filings")!;

it("27 preserves distinct receipt and dissemination dates and leading-zero IDs", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ filing: [
    { id_submission: "00001", date_disseminated: "2024-06-05" },
    { id_submission: "00002", date_received: "2024-06-01", date_disseminated: "2024-06-06" },
  ] }));
  expect(await searchFilings({ proceeding: "17-108" })).toMatchObject([
    { id: "00001", dateReceived: null, dateDisseminated: "2024-06-05" },
    { id: "00002", dateReceived: "2024-06-01", dateDisseminated: "2024-06-06" },
  ]);
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ proceeding: "17-108" }), {} as never) as string);
  expect(result.data.items[0]).not.toHaveProperty("dateReceived");
  expect(result.data.items[0].dateDisseminated).toBe("2024-06-05");
});

it("28 makes attachment URLs available in addition to the document count", async () => {
  const url = "https://example.test/attachment.pdf";
  vi.stubGlobal("fetch", async () => Response.json({ filings: [{ id_submission: "00003", documents: [{ src: url }] }] }));
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ proceeding: "17-109" }), {} as never) as string);
  expect(result.data.items[0]).toMatchObject({ documents: 1, documentUrls: [url] });
});
