import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "../src/apis/gleif/sdk.js";
import { tools } from "../src/apis/gleif/tools.js";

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

const lei = "00000000000000000001";
const noParent = { errors: [{ status: "404", title: "Resource not found", detail: "Related resource not found" }] };
const missingLei = "549300G4GEDCU2LBWA48";
const missingRecord = { errors: [{ status: "404", title: "Not Found", detail: `Resource lei-records with id ${missingLei} does not exist.` }] };

it("distinguishes denied child requests from a successful empty relationship list", async () => {
  let denied = true;
  vi.stubGlobal("fetch", async (url: string) => {
    if (!new URL(url).pathname.endsWith("/direct-children")) return Response.json(noParent, { status: 404 });
    return denied ? new Response(null, { status: 403 }) : Response.json({ data: [], meta: { pagination: { total: 0 } } });
  });
  await expect(call("gleif_ownership", { lei })).rejects.toThrow(/direct.children.*403/i);
  denied = false;
  expect((await call("gleif_ownership", { lei })).record.childrenTotal).toBe(0);
});

it("recognizes the live absent-parent error without hiding other 404s", async () => {
  let parentError: unknown = noParent;
  vi.stubGlobal("fetch", async (input: string) => {
    const path = new URL(input).pathname;
    if (path.includes(missingLei)) return Response.json(missingRecord, { status: 404 });
    if (path.endsWith("/direct-children")) return Response.json({ data: [], meta: { pagination: { total: 0 } } });
    return Response.json(parentError, { status: 404 });
  });
  const result = await call("gleif_ownership", { lei });
  expect(result.record).not.toHaveProperty("directParent");
  expect(result.record).not.toHaveProperty("ultimateParent");
  expect(result.summary).toMatch(/no direct parent LEI reported/);
  expect(result.summary).toMatch(/no ultimate parent LEI reported/);
  parentError = { errors: [{ status: "404", title: "Not Found" }] };
  await expect(sdk.getOwnership("00000000000000000002")).rejects.toThrow(/HTTP 404/);
  await expect(sdk.getOwnership(missingLei)).rejects.toThrow(/HTTP 404/);
});

it("preserves the source legal and headquarters street lines and ZIP codes", async () => {
  const legalAddress = { city: "X1", addressLines: ["001"], postalCode: "01234", country: "US" };
  const headquartersAddress = { city: "X2", addressLines: ["002"], postalCode: "05678", country: "US" };
  fixture(() => ({ data: { id: lei, attributes: { entity: { legalAddress, headquartersAddress } } } }));
  const result = await call("gleif_record", { lei });
  expect(result.record).toMatchObject({ city: "X1", headquartersCity: "X2", legalAddress, headquartersAddress });
});
