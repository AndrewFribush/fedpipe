import { beforeEach, expect, it, vi } from "vitest";
import { clearCache, searchSdn } from "../src/apis/ofac/sdk.js";
import { tools } from "../src/apis/ofac/tools.js";

const getText = vi.hoisted(() => vi.fn());
vi.mock("../src/shared/bulk.js", async original => ({
  ...await original<typeof import("../src/shared/bulk.js")>(),
  bulkDownload: async (url: string) => ({ buffer: Buffer.from(await getText(url)), lastModified: "" }),
}));

beforeEach(() => {
  clearCache();
  getText.mockReset().mockImplementation(async (path: string) => path.endsWith("/ALT.CSV")
    ? '10,1,aka,"DELTA, Épsilon Alpha",-0-\n10,2,aka,"EPSILON, Delta",-0-\n'
    : '10,"ALPHA BETA, Gamma",individual,P1\n20,"ALPHABET, Gamma",individual,P2\n');
});

it("matches whole tokens in any order and joins alternate names by designation ID", async () => {
  expect(await searchSdn("gamma alpha")).toMatchObject({ matches: [{ id: "10" }], total: 1 });
  expect(await searchSdn("epsilon-delta", 1)).toMatchObject({
    matches: [{ id: "10", matchedAliases: ["DELTA, Épsilon Alpha", "EPSILON, Delta"] }], total: 1, aliasCount: 2,
  });
  expect(await searchSdn("beta alpha gamma")).toMatchObject({ total: 1 });
  expect(await searchSdn("gamma alph")).toMatchObject({ total: 0 });
});

it("reports screening scope and refuses to report no match if the alias file failed", async () => {
  const tool = tools[0];
  const run = () => tool.execute(tool.parameters.parse({ name: "ZZZ" }), {} as never);
  expect(JSON.parse(await run() as string).summary).toMatch(/2 primary names and 2 aliases/i);
  clearCache();
  getText.mockImplementation(async (path: string) => {
    if (path.endsWith("/ALT.CSV")) throw new Error("alias file unavailable");
    return '10,"ALPHA BETA, Gamma",individual,P1\n';
  });
  await expect(run()).rejects.toThrow("alias file unavailable");
});

it("labels incomplete screening when alias rows cannot join to the SDN export", async () => {
  getText.mockImplementation(async (path: string) => path.endsWith("/ALT.CSV")
    ? '10,1,aka,"DELTA",\n99,2,aka,"ZZZ",\n'
    : '10,"ALPHA BETA, Gamma",individual,P1\n');
  const tool = tools[0];
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ name: "ZZZ" }), {} as never) as string);
  expect(result.summary).toMatch(/incomplete.*1 alias.*could not be linked/i);
});

it("accepts the end-of-file mark that closes the export, and refuses any other odd row", async () => {
  const rows = '10,"ALPHA BETA, Gamma",individual,P1\n';
  getText.mockImplementation(async (path: string) => path.endsWith("/ALT.CSV") ? '10,1,aka,"DELTA",\n\x1a\n' : rows + "\x1a\n");
  expect(await searchSdn("delta")).toMatchObject({ total: 1, listSize: 1 });
  clearCache();
  getText.mockImplementation(async (path: string) => path.endsWith("/ALT.CSV") ? '10,1,aka,"DELTA",\n' : rows + "service unavailable\n");
  await expect(searchSdn("delta")).rejects.toThrow("unexpected row");
});
