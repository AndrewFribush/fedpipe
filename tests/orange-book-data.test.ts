import { afterEach, expect, it, vi } from "vitest";
import { clearCache, patentsForApplication, searchProducts } from "../src/apis/orange-book/sdk.js";
import { tools } from "../src/apis/orange-book/tools.js";

vi.mock("../src/shared/bulk.js", async original => ({
  ...await original<typeof import("../src/shared/bulk.js")>(),
  bulkDownload: async () => ({ buffer: Buffer.from("fixture"), lastModified: "" }),
  unzipEntries: () => new Map([
    ["products.txt", Buffer.from("Appl_No~Product_No~Trade_Name~Appl_Type~Ingredient\n123456~001~XY~N~\n012345~001~X~N~\n012345~002~X~N~\n")],
    ["patent.txt", Buffer.from("Appl_No~Product_No~Patent_No~Delist_Flag~Appl_Type\n012345~001~111~~N\n012345~002~111~Y~N\n123456~001~222~~N\n")],
  ]),
}));

afterEach(() => {
  clearCache();
  vi.unstubAllGlobals();
});

it("normalizes unpadded or prefixed application numbers to the six-digit join key", async () => {
  const padded = await patentsForApplication("012345");
  expect(padded).toMatchObject({ product: { applNo: "012345" }, patents: [{ patentNo: "111" }, { patentNo: "111" }] });
  expect(await patentsForApplication("NDA 12345")).toEqual(padded);
  expect(await patentsForApplication("12345")).toEqual(padded);
});

it("ranks an exact product before a partial hit and exposes each patent's product number", async () => {
  expect((await searchProducts("X", 1)).rows[0].tradeName).toBe("X");
  const tool = tools.find(t => t.name === "orange_book_patents")!;
  const result = JSON.parse(await tool.execute(tool.parameters.parse({ application_number: "12345" }), {} as never) as string);
  expect(result.record.products.map((p: { productNo: string }) => p.productNo)).toEqual(["001", "002"]);
  expect(result.record.patents).toEqual([
    expect.objectContaining({ patentNo: "111", productNo: "001" }),
    expect.objectContaining({ patentNo: "111", productNo: "002", delistRequested: true }),
  ]);
});
