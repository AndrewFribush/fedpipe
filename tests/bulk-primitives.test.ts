import { describe, it, expect } from "vitest";
import { makeZip } from "./helpers/bulk-zip.js";
import { csvRecords, unzipEntries } from "../src/shared/bulk.js";

describe("csvRecords", () => {
  const rows = (s: string) => [...csvRecords(s)];

  it("parses simple rows", () => {
    expect(rows("a,b,c\n1,2,3\n")).toEqual([["a", "b", "c"], ["1", "2", "3"]]);
  });

  it("handles quoted fields with embedded commas", () => {
    expect(rows('name,city\n"G.W. LISK COMPANY, INC.",CLIFTON SPRINGS\n')).toEqual([
      ["name", "city"],
      ["G.W. LISK COMPANY, INC.", "CLIFTON SPRINGS"],
    ]);
  });

  it("handles escaped quotes and embedded newlines", () => {
    expect(rows('a\n"he said ""hi""\nthen left",b\n')).toEqual([
      ["a"],
      ['he said "hi"\nthen left', "b"],
    ]);
  });

  it("preserves trailing empty fields and skips blank lines", () => {
    expect(rows("a,b,\n\n1,2,3")).toEqual([["a", "b", ""], ["1", "2", "3"]]);
  });

  it("handles CRLF and a final row without a trailing newline", () => {
    expect(rows("a,b\r\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("unzipEntries", () => {
  it("extracts a deflated multi-entry archive and can select by name", () => {
    const zip = makeZip([
      { name: "MASTER.txt", data: Buffer.from("N,OWNER\n12345,ACME\n"), deflate: true },
      { name: "ACFTREF.txt", data: Buffer.from("CODE,MFR\n001,BOEING\n"), deflate: true },
      { name: "ardata.pdf", data: Buffer.from("%PDF"), deflate: false },
    ]);
    const all = unzipEntries(zip);
    expect(all.size).toBe(3);
    expect(all.get("MASTER.txt")!.toString()).toContain("ACME");

    const picked = unzipEntries(zip, ["ACFTREF.txt"]);
    expect(picked.size).toBe(1);
    expect(picked.get("ACFTREF.txt")!.toString()).toContain("BOEING");
  });

  it("handles a stored (uncompressed) entry", () => {
    const zip = makeZip([{ name: "x.csv", data: Buffer.from("a,b\n1,2\n"), deflate: false }]);
    expect(unzipEntries(zip).get("x.csv")!.toString()).toBe("a,b\n1,2\n");
  });
});

it("enforces the unzip budget even when a deflated entry understates its size", () => {
  const zip = makeZip([{ name: "fixture", data: Buffer.alloc(1024, 1), deflate: true }]);
  const central = zip.readUInt32LE(zip.length - 6);
  zip.writeUInt32LE(8, central + 24);
  expect(() => unzipEntries(zip, undefined, 32)).toThrow(/size|limit|bytes/i);
});

it("enforces the cumulative unzip budget across stored entries", () => {
  const zip = makeZip([{ name: "one", data: Buffer.alloc(12) }, { name: "two", data: Buffer.alloc(12) }]);
  expect(() => unzipEntries(zip, undefined, 20)).toThrow(/size|limit|bytes/i);
});
