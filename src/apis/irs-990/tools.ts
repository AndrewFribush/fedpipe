import { z } from "zod";
import type { Tool } from "fastmcp";
import { emptyResponse, listResponse, recordResponse } from "../../shared/response.js";
import { formLabel, getFiling, listFilings } from "./sdk.js";

const annotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: true };
const ein = z.string().regex(/^\d{2}-?\d{7}$/).describe("Nine-digit organization EIN, with an optional dash");
const indexYear = z.number().int().min(2017).max(9999).optional()
  .describe("IRS publication index year, not the return's tax year. Defaults to the current UTC year.");

export const tools: Tool<any, any>[] = [
  {
    name: "irs_990_list_filings",
    description: "List the IRS publication year's e-filed Forms 990, 990-EZ, and 990-PF for an EIN. Separate object IDs identify separate returns, including amendments. Amendment status is read from the individual return when available.",
    annotations: { title: "IRS 990: List Filings", ...annotations },
    parameters: z.object({ ein, indexYear }),
    execute: async (args) => {
      const filings = await listFilings(args);
      if (!filings.length) return emptyResponse("No supported e-filed returns for this EIN in the selected index. Try another IRS publication year.");
      return listResponse(`${filings.length} IRS e-filed returns for EIN ${filings[0].ein} in the ${filings[0].indexYear} index`, {
        items: filings.map(filing => ({ ...filing, form: formLabel(filing.form) })),
      });
    },
  },
  {
    name: "irs_990_get_filing",
    description: "Read one IRS e-filed Form 990, 990-EZ or 990-PF using ZIP byte ranges. Get the selected filing's revenue, expenses, officers and pay, contractors, grants, property and reported debt balances. Form 990-EZ does not separate loans. The return names neither the lender nor the due date for these balances.",
    annotations: { title: "IRS 990: Get Filing Facts", ...annotations },
    parameters: z.object({
      ein, indexYear,
      objectId: z.string().regex(/^\d{1,25}$/).optional().describe("Exact filing object ID from irs_990_list_filings. When omitted, selects the newest indexed period, then submission date and object ID."),
      taxPeriod: z.string().regex(/^\d{4}(?:0[1-9]|1[0-2])$/).optional().describe("Tax period end month as YYYYMM"),
    }),
    execute: async (args) => {
      const result = await getFiling(args);
      if (!result) return emptyResponse("No matching IRS filing in the selected index. Check the EIN, tax period and object ID with irs_990_list_filings.");
      const form = formLabel(result.form);
      const amendment = result.amended === true ? " Amended return." : result.amended === false
        ? " Return marked as not amended." : " Amendment status is unreported.";
      return recordResponse(
        `IRS Form ${form}, tax period ${result.filing.taxPeriod}, object ID ${result.filing.objectId}.${amendment} ${result.limitations.join(" ")}`,
        { ...result, form, filing: { ...result.filing, form } },
      );
    },
  },
];
