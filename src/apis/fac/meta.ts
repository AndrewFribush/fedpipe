import type { ModuleMeta } from "../../shared/types.js";

export default {
  name: "fac",
  displayName: "Federal Audit Clearinghouse",
  category: "Financial",
  description: "Public Federal Audit Clearinghouse CSV data for single and program-specific audits, federal awards, findings, and auditors. Keyless. CSV indexing requires Node 22.5 or later.",
  workflow: "Use fac_search_audits to find report IDs, fac_get_audit for auditee and award details, and fac_audit_pdf_link for the official link.",
  tips: "First use streams each requested CSV into local SQLite. The general table is roughly 275 MB and awards exceed 1 GB. Audit detail accepts an explicit list of sections. The tools never read PDFs.",
  domains: ["spending", "finance"],
  reference: { docs: { "FAC public data": "https://www.fac.gov/data/" } },
} satisfies ModuleMeta;
