import { z } from "zod";
import type { Tool } from "fastmcp";
import { searchSdn } from "./sdk.js";
import { listResponse, emptyResponse } from "../../shared/response.js";

export const tools: Tool<any, any>[] = [
  {
    name: "ofac_search",
    description:
      "Screen a person or company name against primary names and aliases on the U.S. Treasury OFAC Specially Designated Nationals (SDN) list. Returns matching designations, programs and aliases. Keyless.",
    annotations: { title: "OFAC: SDN Sanctions Search", readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    parameters: z.object({
      name: z.string().describe("Person or company name. All complete words must occur in a single name or alias, in any order."),
      limit: z.number().int().min(1).max(100).default(25).describe("Max matches (default 25)"),
    }),
    execute: async (args) => {
      const { matches, total, listSize, aliasCount, unlinkedAliases, sourceFailed, snapshotFetchedAt, snapshotAgeHours } = await searchSdn(args.name, args.limit);
      const meta = { sourceFailed, snapshotFetchedAt, snapshotAgeHours, listSize, aliasCount, unlinkedAliases };
      const scope = `Searched ${listSize.toLocaleString()} primary names and ${aliasCount.toLocaleString()} aliases from OFAC SDN.CSV and ALT.CSV fetched at ${snapshotFetchedAt}, using whole words in any order.` +
        (sourceFailed ? ` The refresh failed. This validated snapshot is ${snapshotAgeHours.toFixed(1)} hours old.` : "") +
        (unlinkedAliases ? ` Screening incomplete: ${unlinkedAliases} alias row(s) could not be linked to an SDN designation.` : "");
      if (total === 0) {
        return emptyResponse(`No match among searchable SDN records for "${args.name}". ${scope} Verify identities and check the separate Consolidated list at ofac.treasury.gov before relying on this result.`, meta);
      }
      return listResponse(
        `${total} OFAC SDN designation(s) match "${args.name}", showing ${matches.length}. ${scope}`,
        {
          items: matches.map(m => ({
            name: m.name,
            type: m.type,
            programs: m.programs.length ? m.programs.join(", ") : undefined,
            title: m.title ?? undefined,
            remarks: m.remarks ?? undefined,
            sdnId: m.id,
            matchedAliases: m.matchedAliases.length ? m.matchedAliases : undefined,
          })),
          total,
          meta,
        },
      );
    },
  },
];
