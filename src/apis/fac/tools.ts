import { z } from "zod";
import type { Tool } from "fastmcp";
import { emptyResponse, listResponse, recordResponse } from "../../shared/response.js";
import { getAudit, getAuditPdfLink, searchAudits, sections } from "./sdk.js";

const annotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: true };
const reportId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/).describe("FAC report ID from fac_search_audits");
const offset = z.number().int().min(0).optional();
const limit = z.number().int().min(1).max(250).optional();
const pdfNote = "This tool does not read or verify the PDF.";

export const tools: Tool<any, any>[] = [
  {
    name: "fac_search_audits",
    description: "Search public Federal Audit Clearinghouse audits by auditee name, primary or additional EIN, state, kind, or audit year. The first search downloads and streams the general CSV into SQLite.",
    annotations: { title: "FAC: Search Audits", ...annotations },
    parameters: z.object({
      name: z.string().trim().min(1).max(250).optional().describe("Case-insensitive, literal substring of the auditee name"),
      ein: z.string().regex(/^\d{2}-?\d{7}$/).optional().describe("Nine-digit auditee EIN, with an optional dash"),
      state: z.string().regex(/^[A-Za-z]{2}$/).optional().describe("Two-letter postal code"),
      kind: z.string().trim().min(1).max(50).optional().describe("Exact audit type or entity type, such as single-audit, program-specific, non-profit, or tribal"),
      year: z.number().int().min(1900).max(9999).optional().describe("FAC audit year"),
      limit, offset,
    }),
    execute: async (args) => {
      if (![args.name, args.ein, args.state, args.kind, args.year].some(value => value !== undefined)) {
        return emptyResponse("Provide at least one audit filter: name, EIN, state, kind, or year.");
      }
      const { rows, total, sourceUrls } = await searchAudits(args);
      if (!rows.length) return emptyResponse(total
        ? `Found ${total} FAC audits. Use a smaller offset to see matching rows.`
        : "No FAC audits match. Try a shorter name, different filters, or another audit year.");
      return listResponse(`${total} matching FAC audits, showing ${rows.length}`, {
        items: rows, total, meta: { sourceUrls, offset: args.offset ?? 0 },
      });
    },
  },
  {
    name: "fac_get_audit",
    description: `Get one audit and its primary auditor. Returns awards and structured findings by default. Select other CSV sections as needed. First access to awards can import more than 1 GB. ${pdfNote}`,
    annotations: { title: "FAC: Get Audit", ...annotations },
    parameters: z.object({
      reportId,
      sections: z.array(z.enum(sections)).max(sections.length).optional().describe("Sections to retrieve. Defaults to federal_awards and findings. Use an empty array for audit and auditor only."),
      limit: limit.describe("Maximum rows per section, default 50"),
      offset: offset.describe("Offset within each selected section"),
    }),
    execute: async ({ reportId, ...options }) => {
      const result = await getAudit(reportId, options);
      return result
        ? recordResponse(`FAC report ${result.audit.reportId}. ${pdfNote}`, result)
        : emptyResponse(`No FAC record has report ID ${reportId}. Check the ID with fac_search_audits. ${pdfNote}`);
    },
  },
  {
    name: "fac_audit_pdf_link",
    description: `Construct the official FAC audit PDF link from a report ID. ${pdfNote} Some reports are restricted.`,
    annotations: { title: "FAC: Audit PDF Link", readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    parameters: z.object({ reportId }),
    execute: async ({ reportId }) => recordResponse(pdfNote, { reportId: reportId.toUpperCase(), url: getAuditPdfLink(reportId) }),
  },
];
