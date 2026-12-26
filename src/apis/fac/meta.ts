import type { ModuleMeta } from "../../shared/types.js";

export default {
  name: "fac",
  displayName: "Federal Audit Clearinghouse",
  category: "Financial",
  description: "Public Federal Audit Clearinghouse data for single and program-specific audits, federal awards, findings, and auditors. Keyless. Audit search indexes CSVs and requires Node 22.13 or later.",
  workflow: "Use fac_search_audits to find report IDs, fac_get_audit for auditee and award details, and fac_audit_pdf_link for the official link.",
  tips: "A first search imports the roughly 275 MB general CSV. Audit detail requests only the workbook for that report ID and accepts an explicit list of sections.",
  domains: ["spending", "finance"],
  reference: { docs: { "FAC public data": "https://www.fac.gov/data/" } },
} satisfies ModuleMeta;
