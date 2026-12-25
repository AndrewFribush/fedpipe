import { afterEach, expect, it, vi } from "vitest";
import { clearCache } from "../src/apis/opm/sdk.js";
import { tools } from "../src/apis/opm/tools.js";
import { makeZip } from "./helpers/bulk-zip.js";

afterEach(() => {
  clearCache();
  vi.unstubAllGlobals();
});

async function call(toolName: string, input: Record<string, unknown>) {
  const tool = tools.find(t => t.name === toolName)!;
  return JSON.parse(await tool.execute(tool.parameters.parse(input), {} as never) as string);
}

it("35 matches mixed-case padded agency and occupation queries on parsed FedScope tables", async () => {
  const zip = makeZip([
    { name: "Status Employment by Agency and Duty Location_202503_and_202409.txt",
      data: Buffer.from("DATECODE\tAGYT\tEMPCOUNT\tAVGSAL\n202503\tDepartment of the Treasury\t10\t90000\n202503\tDepartment of the Treasury\t5\t\n") },
    { name: "Status Employment by Occupation_202503_and_202409.txt",
      data: Buffer.from("DATECODE\tOCCT\tEMPCOUNT\tAVGSAL\tAVGLOS\n202503\tEconomist\t5\t95000\t10\n") },
  ]);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(zip))));
  const agency = await call("opm_agency_workforce", { agency: " tReasury " });
  expect(agency.data.items[0]).toMatchObject({ employees: "15", avgSalary: "$90,000", employeesWithSalary: 10 });
  const occupation = await call("opm_occupation_workforce", { occupation: " Economist " });
  expect(occupation.data.items[0].employees).toBe("5");
});
