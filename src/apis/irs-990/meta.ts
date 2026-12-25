import type { ModuleMeta } from "../../shared/types.js";

export default {
  name: "irs-990",
  displayName: "IRS E-filed Form 990 Returns",
  category: "Financial",
  description: "Keyless IRS e-file indexes and selected financial facts from Form 990, 990-EZ, and 990-PF XML. Retrieves an individual return using HTTP byte ranges.",
  workflow: "Use irs_990_list_filings for an EIN and publication year, then give the chosen object ID to irs_990_get_filing.",
  tips: "A publication index year can contain earlier tax periods. An EIN and period can have multiple filings. Exact object IDs distinguish them. Reported monetary values are in U.S. dollars.",
  domains: ["finance", "spending"],
  crossRef: [{ question: "nonprofits/charities", route: "irs_990_list_filings and irs_990_get_filing for original IRS e-filed return facts." }],
  reference: { docs: { "Form 990 series downloads": "https://www.irs.gov/charities-non-profits/form-990-series-downloads" } },
} satisfies ModuleMeta;
