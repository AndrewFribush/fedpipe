import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/fara/sdk.js";
import { tools } from "../src/apis/fara/tools.js";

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

const row = { Registration_Number: "0042", Name: "X01" };

it("distinguishes a missing FARA envelope from a valid empty or singleton reply", async () => {
  fixture(() => ({}));
  await expect.soft(call("fara_search", { name: "X" })).rejects.toThrow(/shape|registry.*response/i);
  sdk.clearCache();
  fixture(() => ({ meta: { count: 3 } }));
  await expect.soft(call("fara_search", { name: "X" })).rejects.toThrow(/registry.*response/i);
  sdk.clearCache();
  fixture(() => ({ REGISTRANTS_ACTIVE: { ROW: [] } }));
  expect((await call("fara_search", { name: "X" })).dataType).toBe("empty");
  sdk.clearCache();
  fixture(() => ({ REGISTRANTS_ACTIVE: { ROW: row } }));
  expect((await call("fara_search", { name: "X" })).data.items[0].registrationNumber).toBe("0042");
});

it("marks a caller-capped FARA list truncated and states the displayed count", async () => {
  fixture(() => ({ REGISTRANTS_ACTIVE: { ROW: [row, { ...row, Registration_Number: "0043", Name: "X02" }] } }));
  const capped = await call("fara_search", { name: "X", limit: 1 });
  expect.soft(capped.summary).toMatch(/showing 1 of 2/i);
  expect(capped.data).toMatchObject({ total: 2, truncated: true });
  expect((await call("fara_search", { name: "X", limit: 2 })).data.truncated).toBe(false);
});
