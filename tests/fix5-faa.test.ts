import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { searchByOwner } from "../src/apis/faa/sdk.js";
import { tools } from "../src/apis/faa/tools.js";
import { makeZip } from "./helpers/bulk-zip.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fedpipe-fix5-faa-"));
  vi.stubEnv("XDG_CACHE_HOME", root);
  const zip = makeZip([
    { name: "ACFTREF.txt", data: Buffer.from("CODE,MFR,MODEL\n1,01,02\n") },
    { name: "MASTER.txt", data: Buffer.from("N-NUMBER,MFR MDL CODE,NAME,STATE\n111,1,1_2,TX\n112,1,1X2,TX\n113,1,1%2,TX\n114,1,1!2,TX\n115,1,1_2,VT\n") },
  ]);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(zip), {
    headers: { "Last-Modified": "Tue, 22 Dec 2026 00:00:00 GMT" },
  })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const ownerFleet = tools.find(tool => tool.name === "faa_owner_fleet")!;

it.skipIf(Number(process.versions.node.split(".")[0]) < 22)("29 matches underscores, percent signs and the escape character literally", async () => {
  for (const [query, expected] of [["1_2", "N111"], ["1%2", "N113"], ["1!2", "N114"]]) {
    const result = await searchByOwner({ name: query, state: "tx" });
    expect(result.rows.map(row => row.nNumber)).toEqual([expected]);
  }
});

it.skipIf(Number(process.versions.node.split(".")[0]) < 22)("30 rejects zero before taking an empty page of a known match", async () => {
  const args = { name: "1X2", state: "TX" };
  expect((await searchByOwner({ ...args, limit: 1 })).total).toBe(1);
  await expect(searchByOwner({ ...args, limit: 0 })).rejects.toThrow(/limit.*positive/i);
  expect(ownerFleet.parameters.safeParse({ ...args, limit: 0 }).success).toBe(false);
});
