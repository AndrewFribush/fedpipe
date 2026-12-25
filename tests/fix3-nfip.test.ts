import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/nfip/sdk.js";
import { tools } from "../src/apis/nfip/tools.js";

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "fedpipe-fix3-"));
  vi.stubEnv("XDG_CACHE_HOME", cacheDir);
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function fixture(handler: (url: URL) => unknown) {
  const fetch = vi.fn(async (url: string) => Response.json(handler(new URL(url))));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function call(tool: string, args: object) {
  const entry = tools.find(t => t.name === tool)!;
  return JSON.parse(await entry.execute(entry.parameters.parse(args), {}));
}

it("rejects metadata-only and inconsistent first pages while recognizing true empty claims", async () => {
  for (const body of [{ metadata: { count: 3 } }, { metadata: { count: 0 } }, { metadata: { count: 3 }, NfipClaims: [] }]) {
    sdk.clearCache();
    fixture(() => body);
    await expect.soft(call("nfip_claims", { state: "MA", year: 2024 })).rejects.toThrow(/NFIP.*claims.*response/i);
  }
  sdk.clearCache();
  fixture(() => ({ metadata: { count: 0 }, NfipClaims: [] }));
  expect((await call("nfip_claims", { state: "MA", year: 2024 })).dataType).toBe("empty");
  sdk.clearCache();
  fixture(() => ({ metadata: { count: 1 }, NfipClaims: [{ reportedZipCode: "02108", amountPaidOnBuildingClaim: 1000, amountPaidOnContentsClaim: 0 }] }));
  expect((await call("nfip_claims", { state: "MA", year: 2024 })).data.items[0]).toMatchObject({ zip: "02108", buildingPaid: "$1,000" });
});
