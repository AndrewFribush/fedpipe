import { crc32 } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCache, patentsForApplication } from "../src/apis/orange-book/sdk.js";
import { tools } from "../src/apis/orange-book/tools.js";

const archiveFiles = {
  "products.txt": "Appl_Type~Appl_No~Product_No~Trade_Name~Ingredient~Strength\nN~123456~001~TEST-001~RX-001~10 mg\nN~123456~002~TEST-001~RX-001~20 mg\nA~123456~002~TEST-002~RX-001~20 mg\n",
  "patent.txt": "Appl_Type~Appl_No~Product_No~Patent_No~Delist_Flag~Drug_Product_Flag~Patent_Expire_Date_Text\nN~123456~001~111~~Y~Jan 01, 2030\nN~123456~002~222~Y~Y~Jan 01, 2031\n",
  "exclusivity.txt": "Appl_Type~Appl_No~Product_No~Exclusivity_Code~Exclusivity_Date\nN~123456~002~NCE~Jan 01, 2032\nA~123456~002~PC~Jan 01, 2033\n",
};

// Uncompressed ZIP with real central-directory entries and checksums.
function zip(files: Record<string, string>): Buffer {
  const localEntries: Buffer[] = [];
  const centralEntries: Buffer[] = [];
  let offset = 0;
  for (const [file, text] of Object.entries(files)) {
    const name = Buffer.from(file);
    const bytes = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    localEntries.push(local, name, bytes);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(crc32(bytes), 16);
    central.writeUInt32LE(bytes.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralEntries.push(central, name);
    offset += local.length + name.length + bytes.length;
  }
  const directory = Buffer.concat(centralEntries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centralEntries.length / 2, 8);
  end.writeUInt16LE(centralEntries.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localEntries, directory, end]);
}

function mockArchive(files: Record<string, string>) {
  const body = Uint8Array.from(zip(files));
  vi.stubGlobal("fetch", async () => new Response(body, { headers: { "last-modified": "Fri, 25 Dec 2026 00:00:00 GMT" } }));
}
beforeEach(() => { mockArchive(archiveFiles); });
afterEach(() => { clearCache(); vi.unstubAllGlobals(); });

async function execute(toolName: string, args: Record<string, unknown>) {
  const tool = tools.find(item => item.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(args), {} as never) as string);
}
const args = { application_number: "NDA 123456" };

it("ORANGE-01 links each listed patent to its product and strength", async () => {
  const { record } = await execute("orange_book_patents", args);
  expect(record.patents.map((p: any) => [p.patentNo, p.productNo])).toEqual([["111", "001"], ["222", "002"]]);
  expect(record.products.map((p: any) => [p.productNo, p.strength])).toEqual([["001", "10 mg"], ["002", "20 mg"]]);
});

it("ORANGE-02 joins FDA exclusivities by application type, application number and product number", async () => {
  const { record } = await execute("orange_book_patents", args);
  const expected = { applType: "N", applNo: "123456", productNo: "002", code: "NCE", expires: "Jan 01, 2032" };
  expect(record.exclusivities).toEqual([expected]);
  const search = await execute("orange_book_search", { query: "RX-001" });
  expect(search.data.items.map((p: any) => p.exclusivities.map((e: any) => e.code))).toEqual([[], ["NCE"], ["PC"]]);
});

it("ORANGE-02 discloses an archive without the exclusivity file", async () => {
  const { "exclusivity.txt": omitted, ...incomplete } = archiveFiles;
  mockArchive(incomplete);
  const result = await execute("orange_book_patents", args);
  expect(result.meta.exclusivityAvailable).toBe(false);
  expect(result.summary).toMatch(/exclusivity.*unavailable/i);
});

it("ORANGE-03 preserves the sponsor delisting-request flag on still-listed patents", async () => {
  const result = await patentsForApplication("NDA 123456");
  expect(result.patents.map(p => p.delistRequested)).toEqual([false, true]);
  const { record } = await execute("orange_book_patents", args);
  expect(record.patents.map((p: any) => p.delistRequested)).toEqual([false, true]);
});
