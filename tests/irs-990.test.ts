import { readFileSync } from "node:fs";
import { constants, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getFiling, listFilings } from "../src/apis/irs-990/sdk.js";
import { parseReturn } from "../src/apis/irs-990/return.js";
import { inflateDeflate64 } from "../src/apis/irs-990/deflate64.js";
import { openZip, readMember } from "../src/apis/irs-990/zip.js";

const ein = "000000123";
const objectId = "202611199349301026";
const older = "202611199339300511";
const batchA = "2026_TEOS_XML_11A";
const batchD = "2026_TEOS_XML_11D";
const index = [
  "RETURN_ID,FILING_TYPE,EIN,TAX_PERIOD,SUB_DATE,TAXPAYER_NAME,RETURN_TYPE,DLN,OBJECT_ID,XML_BATCH_ID",
  `1,E,${ein},202408,2026,"REDACTED, INC.",990,1,${objectId},${batchA}`,
  `2,E,${ein},202408,2026,REDACTED,990,2,${older},${batchA}`,
  `3,E,000000124,202408,2026,REDACTED,990,3,202611199349301029,${batchA}`,
].join("\r\n");

function fixture(form: string) {
  return readFileSync(new URL(`./fixtures/irs-990/${form}.xml`, import.meta.url));
}

function makeZip(name: string, file: Buffer, { method = 8, crc, size, comment = "" }:
  { method?: number; crc?: number; size?: number; comment?: string } = {}) {
  // Independent CRC implementation for ZIP fixtures, including negative tests.
  let checksum = 0xffffffff;
  for (const octet of file) {
    checksum ^= octet;
    for (let bit = 0; bit < 8; bit++) checksum = (checksum >>> 1) ^ (checksum & 1 ? 0xedb88320 : 0);
  }
  checksum = crc ?? (checksum ^ 0xffffffff) >>> 0;
  const member = method === 0 ? file : deflateRawSync(file, { level: method === 9 ? 0 : 6 });
  const filename = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(8, 6); // Descriptor flag. Sizes are authoritative in the directory.
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(filename.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(8, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(member.length, 20);
  central.writeUInt32LE(size ?? file.length, 24);
  central.writeUInt16LE(filename.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + filename.length, 12);
  eocd.writeUInt32LE(local.length + filename.length + member.length, 16);
  eocd.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([local, filename, member, central, filename, eocd, Buffer.from(comment)]);
}

function mockSource(batches: Record<string, Buffer>, csv = index) {
  const calls: { file: string; range: string | null }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const file = new URL(input).pathname.split("/").at(-1)!;
    const range = new Headers(init?.headers).get("range");
    calls.push({ file, range });
    if (file.endsWith(".csv")) return new Response(csv);
    const zip = batches[file.replace(/\.zip$/, "")];
    if (!zip) return new Response(null, { status: 404 });
    if (!range) throw new Error("A ZIP request must use Range");
    const [first, last] = range.slice(6).split("-");
    const start = first ? Number(first) : Math.max(0, zip.length - Number(last));
    const end = first ? Number(last) : zip.length - 1;
    return new Response(new Uint8Array(zip.subarray(start, end + 1)), {
      status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${zip.length}` },
    });
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("IRS index and sibling lookup", () => {
  it("lists every indexed filing for the exact EIN, preserving separate filings for one period", async () => {
    const calls = mockSource({});
    const results = await listFilings({ ein: "00-0000123", indexYear: 2026 });
    expect(results.map(x => x.objectId)).toEqual([objectId, older]);
    expect(results[0]).toMatchObject({ ein, indexYear: 2026, taxPeriod: "202408", indexedBatch: batchA });
    expect(calls).toEqual([{ file: "index_2026.csv", range: null }]);
  });

  it("finds a filing in an unlisted sibling before declaring it missing and identifies the selected return", async () => {
    const payload = Buffer.from(fixture("990").toString().replace(/<EIN>\d+<\/EIN>/, `<EIN>${ein}</EIN>`)
      .replace("<IRS990>", "<IRS990><AmendedReturnInd>true</AmendedReturnInd>"));
    const calls = mockSource({
      [batchA]: makeZip(`${older}_public.xml`, payload),
      [batchD]: makeZip(`nested/${objectId}_public.xml`, payload, { method: 9 }),
    });
    const result = await getFiling({ ein, indexYear: 2026, objectId });
    expect(result).toMatchObject({
      filing: { objectId, indexedBatch: batchA, taxPeriod: "202408" },
      actualBatch: batchD, amended: true, selection: "objectId",
    });
    expect(calls.filter(x => x.file.endsWith(".zip")).every(x => x.range)).toBe(true);
    expect(calls.filter(x => x.file === `${batchA}.zip`)).toHaveLength(2);
  });

  it("rejects a filing whose XML identity disagrees with its index row", async () => {
    mockSource({ [batchA]: makeZip(`${objectId}_public.xml`, fixture("990")) });
    await expect(getFiling({ ein, indexYear: 2026 })).rejects.toThrow(/EIN.*index/i);
  });

  it("orders same-period legacy filing timestamps with a 12-hour clock", async () => {
    const legacy = [
      index.split("\r\n")[0].replace(",XML_BATCH_ID", ""),
      `1,E,${ein},202406,11/19/2024 8:15:22 AM,REDACTED,990,1,${objectId}`,
      `2,E,${ein},202406,11/19/2024 1:00:02 PM,REDACTED,990,2,${older}`,
    ].join("\n");
    mockSource({}, legacy);
    const results = await listFilings({ ein, indexYear: 2024 });
    expect(results.map(item => item.objectId)).toEqual([older, objectId]);
    expect(results[0]).not.toHaveProperty("indexedBatch");
  });

  it("scans the annual legacy archive when the publication index lacks a batch column", async () => {
    const annual = "2022_TEOS_XML_01A";
    const legacy = [
      index.split("\r\n")[0].replace(",XML_BATCH_ID", ""),
      `1,E,941156365,202408,2022,REDACTED,990,1,${objectId}`,
    ].join("\n");
    mockSource({ [annual]: makeZip(`${objectId}_public.xml`, fixture("990")) }, legacy);
    await expect(getFiling({ ein: "941156365", indexYear: 2022 })).resolves.toMatchObject({
      actualBatch: annual,
      selection: "newestIndexed",
    });
  });

  it("does not fetch any archive for an EIN or object ID absent from the index", async () => {
    const calls = mockSource({});
    await expect(getFiling({ ein, indexYear: 2026, objectId: "202611199349301098" })).resolves.toBeUndefined();
    expect(calls.every(x => x.file.endsWith(".csv"))).toBe(true);
  });
});

describe("IRS ZIP ranges and integrity", () => {
  it("locates the directory from the real 05A ZIP64 footer with a zero locator disk count", async () => {
    const footer = Buffer.from(
      "504b06062c000000000000002d002d0000000000000000006a3f0100000000006a3f0100000000000e945d000000000086a2311d00000000" +
      "504b06070000000094368f1d0000000000000000504b050600000000ffffffff0e945d0086a2311d0000", "hex");
    const size = 495924982;
    const url = "https://apps.irs.gov/05A.zip";
    const directoryRange = "bytes=489792134-495924883";
    const fetch = vi.fn(async (_input: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range")!;
      if (range === directoryRange) return new Response(null, { status: 503 });
      const [, first, last] = /^bytes=(\d*)-(\d+)$/.exec(range)!;
      const start = first ? Number(first) : size - Number(last);
      const end = first ? Number(last) : size - 1;
      expect(start).toBeGreaterThanOrEqual(size - footer.length);
      const bytes = footer.subarray(start - size + footer.length, end - size + footer.length + 1);
      return new Response(new Uint8Array(bytes), { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${size}` } });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(openZip(url)).rejects.toThrow(`HTTP 206 byte range for ${directoryRange}; received HTTP 503`);
  });

  it.each([0, 8, 9])("extracts method %i with member-only byte ranges", async (method) => {
    const xml = Buffer.from("<Return>sample</Return>");
    const calls = mockSource({ [batchA]: makeZip(`${objectId}_public.xml`, xml, { method }) });
    const archive = await openZip(`https://apps.irs.gov/${batchA}.zip`);
    expect(await readMember(archive!, objectId)).toEqual(xml);
    expect(calls[0].range).toBe("bytes=-22");
    expect(calls).toHaveLength(4);
  });

  it.each([1, 2])("checks the ZIP64 locator and directory record with %i disk(s)", async (disks) => {
    const xml = Buffer.from("<Return>sample</Return>");
    const classic = makeZip(`${objectId}_public.xml`, xml);
    const tail = Buffer.from(classic.subarray(-22));
    const size = tail.readUInt32LE(12);
    const offset = tail.readUInt32LE(16);
    tail.writeUInt16LE(0xffff, 8);
    tail.writeUInt16LE(0xffff, 10);
    const end = Buffer.alloc(56);
    end.writeUInt32LE(0x06064b50);
    end.writeBigUInt64LE(44n, 4);
    end.writeBigUInt64LE(1n, 24);
    end.writeBigUInt64LE(1n, 32);
    end.writeBigUInt64LE(BigInt(size), 40);
    end.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50);
    locator.writeBigUInt64LE(BigInt(classic.length - 22), 8);
    locator.writeUInt32LE(disks, 16);
    mockSource({ [batchA]: Buffer.concat([classic.subarray(0, -22), end, locator, tail]) });
    const archive = openZip(`https://apps.irs.gov/${batchA}.zip`);
    if (disks === 2) await expect(archive).rejects.toThrow(/multiple disks/);
    else await expect(readMember((await archive)!, objectId)).resolves.toEqual(xml);
  });

  it.each([{ crc: 3 }, { size: 333 }])("rejects ZIP integrity errors %o", async (changes) => {
    mockSource({ [batchA]: makeZip(`${objectId}_public.xml`, Buffer.from("filing"), changes) });
    const archive = await openZip(`https://apps.irs.gov/${batchA}.zip`);
    await expect(readMember(archive!, objectId)).rejects.toThrow(/CRC|length/i);
  });

  it("cancels a full response before consuming its body", async () => {
    const response = new Response("full contents");
    const cancel = vi.spyOn(response.body!, "cancel");
    vi.stubGlobal("fetch", vi.fn(async () => response));
    await expect(openZip("https://apps.irs.gov/ignored.zip")).rejects.toThrow(/206|range/i);
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.bodyUsed).toBe(true);
  });

  it("rejects a range response with an unexpected interval", async () => {
    const response = new Response("short", { status: 206, headers: { "Content-Range": "bytes 0-21/100" } });
    vi.stubGlobal("fetch", vi.fn(async () => response));
    await expect(openZip("https://apps.irs.gov/wrong.zip")).rejects.toThrow(/range/i);
  });

  it("decodes dynamic Huffman tables with an independent raw stream", () => {
    const input = Buffer.from("abcabacababaaaefabcabac ".repeat(100));
    const compressed = deflateRawSync(input, { strategy: constants.Z_HUFFMAN_ONLY });
    expect((compressed[0] >>> 1) & 3).toBe(2);
    expect(inflateDeflate64(compressed, input.length)).toEqual(input);
  });

  it("decodes Deflate64 distance code 31 at the 64 KiB window edge", () => {
    const input = Buffer.concat([
      Buffer.from([0, 255, 255, 0, 0]), Buffer.alloc(65_535, 65),
      // Final fixed block: literal B, length 3, distance 65536, end.
      Buffer.from("7302feff1f00", "hex"),
    ]);
    const result = inflateDeflate64(input, 65_539);
    expect(result.subarray(-5).toString()).toBe("ABAAA");
  });

  it("decodes fixed Deflate64 length code 285 beyond standard Deflate's 258 bytes", () => {
    // Final fixed block: literal A, symbol 285 with 16 extra bits (297 + 3), distance 1, end.
    expect(inflateDeflate64(Buffer.from("731c4d090000", "hex"), 301)).toEqual(Buffer.alloc(301, 65));
  });
});

describe("IRS form facts from redacted public XML", () => {
  it("extracts 990 totals, people, contractors, grants, property and split debt", () => {
    const facts = parseReturn(fixture("990"), "990");
    expect(facts).toMatchObject({
      money: { revenue: expect.any(Number), expenses: expect.any(Number) },
      officers: [expect.objectContaining({ name: "REDACTED", reportableCompensation: expect.any(Number) })],
      contractors: [expect.objectContaining({ name: "REDACTED", compensation: expect.any(Number) })],
      grants: { domesticOrganizations: [expect.objectContaining({ cash: expect.any(Number) })] },
      property: { landBuildingsEquipmentNet: { end: expect.any(Number) } },
      debts: {
        securedMortgagesAndNotes: { start: expect.any(Number), end: expect.any(Number) },
        unsecuredNotesAndLoans: { start: expect.any(Number), end: expect.any(Number) },
        taxExemptBonds: { start: expect.any(Number), end: expect.any(Number) },
      },
    });
  });

  it("exposes 990-EZ total liabilities and preserves zero compensation", () => {
    const facts = parseReturn(fixture("990EZ"), "990EZ");
    expect(facts.money?.liabilities).toEqual({ start: expect.any(Number), end: expect.any(Number) });
    expect(facts.officers?.[0].benefits).toBe(0);
    expect(facts.debts).toBeUndefined();
    expect(facts.limitations.join(" ")).toMatch(/990-EZ does not separate loans/);
  });

  it("exposes PF combined mortgages and other notes and preserves absent categories", () => {
    const facts = parseReturn(fixture("990PF"), "990PF");
    expect(facts.money?.revenue).toBeTypeOf("number");
    expect(facts.money).not.toHaveProperty("contributionsReceived");
    expect(facts.officers?.[0].name).toBe("REDACTED");
    expect(facts.debts?.mortgagesAndOtherNotes).toMatchObject({ end: expect.any(Number) });
    expect(facts.debts).not.toHaveProperty("taxExemptBonds");
    expect(facts.debts?.mortgagesAndOtherNotes).not.toHaveProperty("start");
    expect(facts.limitations.join(" ")).toMatch(/lender.*due date/);
  });

  it("rejects DOCTYPE and a form mismatch", () => {
    expect(() => parseReturn(Buffer.from('<!DOCTYPE Return [<!ENTITY n "test">]><Return/>'), "990")).toThrow(/DOCTYPE/i);
    expect(() => parseReturn(fixture("990EZ"), "990")).toThrow(/990.*form|form.*990/i);
  });
});
