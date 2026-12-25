import type { ModuleMeta } from "../../shared/types.js";

export default {
  name: "ofac",
  displayName: "OFAC Sanctions (SDN)",
  category: "Financial",
  description:
    "Search primary names and aliases of people, companies, vessels, and aircraft on the U.S. Treasury OFAC Specially Designated Nationals (SDN) list. Both exports are fetched and cached. Keyless, works on any Node.",
  workflow:
    "ofac_search with a person or company name to screen against the SDN list. Pair with resolve_entity / resolve_person for compliance context.",
  tips:
    "Matches complete words in any order within a primary name or an alias. Verify hits against OFAC's official record and check the separate Consolidated list for non-SDN designations.",
  domains: ["finance", "international"],
  crossRef: [
    { question: "corporate structure/ownership", route: "ofac_search(company) — sanctions screening alongside gleif/resolve_entity" },
    { question: "banking", route: "ofac_search(name) to check OFAC SDN status" },
  ],
  reference: {
    docs: {
      "SDN list": "https://ofac.treasury.gov/specially-designated-nationals-and-blocked-persons-list-sdn-human-readable-lists",
      "Sanctions programs": "https://ofac.treasury.gov/sanctions-programs-and-country-information",
    },
  },
} satisfies ModuleMeta;
