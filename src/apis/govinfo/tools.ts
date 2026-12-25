/**
 * govinfo MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchPublications,
  searchCboReports,
  getBillText,
  GovInfoBillFailure,
  type SearchResult,
  collections,
  billVersions,
} from "./sdk.js";
import { listResponse, recordResponse, emptyResponse } from "../../shared/response.js";

const offsetMarkParam = z.string().min(1).optional().describe("Opaque nextPage cursor from the previous response. Omit on the first request.");

function publicationPage(
  label: string,
  data: SearchResult,
  options: { pageSize: number; offsetMark?: string; congress?: number; collection?: string },
) {
  const meta = {
    ...options, unit: "publication records", period: options.congress ? `Congress ${options.congress}` : "All publication dates matching the query",
    sourceFailed: false, nextPage: data.nextPage, moreAvailable: data.nextPage !== undefined,
    returnedCount: data.results.length,
  };
  if (!data.results.length) return emptyResponse(`${label}: no records returned on this page.`, { ...meta, total: data.total });
  const result = JSON.parse(listResponse(
    `${label}: ${data.total ?? "unknown"} total, showing ${data.results.length}`,
    { items: data.results, total: data.total ?? undefined, meta },
  ));
  result.data.total = data.total;
  result.data.truncated = meta.moreAvailable || (options.offsetMark !== undefined && options.offsetMark !== "*");
  return JSON.stringify(result);
}

export const tools: Tool<any, any>[] = [
  {
    name: "govinfo_search",
    description:
      "Search across all government publications — bills, laws, CBO reports, " +
      "Congressional Record, Federal Register, committee reports, and more.\n\n" +
      "Collections: BILLS, PLAW (public laws), CRPT (committee reports), " +
      "CREC (Congressional Record), BUDGET, FR (Federal Register), CRECB (bound CR)",
    annotations: { title: "GovInfo: Search Publications", readOnlyHint: true },
    parameters: z.object({
      query: z.string().describe("Search query — bill name, topic, or keyword"),
      collection: z.string().optional().describe(
        "Collection: 'BILLS', 'PLAW' (public laws), 'CRPT' (committee reports), " +
        "'CREC' (Congressional Record), 'BUDGET', 'FR' (Federal Register)",
      ),
      congress: z.number().int().optional().describe("Filter by Congress number (e.g., 119)"),
      sort_by: z.enum(["relevance", "date"]).default("relevance").describe("Result ordering: 'relevance' (default) or 'date' (newest published first)"),
      offset_mark: offsetMarkParam,
      page_size: z.number().int().min(1).max(100).default(10).describe("Results per page (default: 10, max: 100)"),
    }),
    execute: async ({ query, collection, congress, sort_by, page_size, offset_mark }) => {
      const data = await searchPublications({ query, collection, congress, sortBy: sort_by, pageSize: page_size, offsetMark: offset_mark });
      return publicationPage(`GovInfo search "${query}"`, data, { pageSize: page_size, offsetMark: offset_mark, congress, collection });
    },
  },

  {
    name: "govinfo_bill_text",
    description:
      "Get the FULL legislative text of a bill from GovInfo — the actual law language with " +
      "section numbers, dollar amounts, legal citations, and provisions.\n\n" +
      "IMPORTANT: Try congress_bill_summaries first for a quick CRS summary (~500-2000 chars). " +
      "Only use this tool when the user needs exact legislative language, specific provisions, " +
      "or dollar amounts from the bill text.\n\n" +
      "Use preview_only=true first to check bill size before loading. " +
      "Bills range from 5k chars (simple resolutions) to 500k+ (omnibus/appropriations). " +
      "Default limit is 100k chars.\n\n" +
      "Version suffixes: enr (enrolled/signed), eh (engrossed House), " +
      "es (engrossed Senate), ih (introduced House), is (introduced Senate)",
    annotations: { title: "GovInfo: Bill/Law Full Text", readOnlyHint: true },
    parameters: z.object({
      congress: z.number().int().describe("Congress number (e.g., 119, 118, 117)"),
      bill_type: z.enum(["hr", "s", "hjres", "sjres"]).describe("Bill type"),
      bill_number: z.number().int().describe("Bill number (e.g., 1, 5376)"),
      version: z.string().optional().describe(
        "Bill version, e.g. 'enr' (enrolled), 'eh' (engrossed House). Omit to try versions from most final to introduced. " +
        "'es' (engrossed Senate), 'ih' (introduced House), 'is' (introduced Senate)",
      ),
      max_length: z.number().int().nonnegative().optional().describe(
        "Maximum characters to return (default: 100000). Most bills fit within 100k. " +
        "Set higher (e.g. 500000) for large omnibus bills, or 0 for no limit.",
      ),
      preview_only: z.boolean().optional().describe(
        "When true, returns only metadata (title, pages, character count, estimated tokens) " +
        "WITHOUT the actual text. Use this to check bill size before loading. Default: false.",
      ),
    }),
    execute: async ({ congress, bill_type, bill_number, version, max_length, preview_only }) => {
      try {
        // If preview_only, fetch with maxLength=1 just to get the metadata + textLength
        const data = await getBillText({
          congress, billType: bill_type, billNumber: bill_number,
          version, maxLength: preview_only ? 1 : max_length,
        });

        const scope = {
          period: data.dateIssued ?? `Congress ${congress}`, unit: "characters", preview: preview_only ?? false,
          sourceFailed: Boolean(data.failedRoutes?.length), failedRoutes: data.failedRoutes,
          textScope: data.textSource === "GovInfo granule" ? "granule" : data.textSource ? "package" : undefined,
        };
        if (!data.text) return emptyResponse(`${data.title}: GovInfo has no available text for ${data.packageId}.`, scope);

        const estimatedTokens = Math.ceil(data.textLength / 4);
        const effectiveMax = max_length === 0 ? data.textLength : (max_length || 100_000);

        if (preview_only) {
          return recordResponse(
            `Preview of ${data.title}: ${data.textLength.toLocaleString()} characters (~${estimatedTokens.toLocaleString()} tokens), text withheld`,
            {
              packageId: data.packageId,
              title: data.title,
              dateIssued: data.dateIssued,
              pages: data.pages,
              textLength: data.textLength,
              estimatedTokens,
              textSource: data.textSource,
              sourceFailed: scope.sourceFailed,
              note: data.textLength > 100_000
                ? `⚠️ This is a large bill (~${estimatedTokens.toLocaleString()} tokens). Loading the full text will use significant context. Consider setting max_length to limit it, or confirm you want the full text by calling again with preview_only=false.`
                : `This bill is ${data.textLength.toLocaleString()} chars (~${estimatedTokens.toLocaleString()} tokens). Call again with preview_only=false to load the text.`,
            },
            scope,
          );
        }

        const returnedChars = data.truncated ? effectiveMax : data.textLength;
        const returnedTokens = Math.ceil(returnedChars / 4);

        return recordResponse(
          `${data.title}: ${data.textLength.toLocaleString()} chars (~${returnedTokens.toLocaleString()} tokens returned)${data.truncated ? ` — truncated to ${effectiveMax.toLocaleString()} chars, set max_length higher for full text` : ""}`,
          {
            packageId: data.packageId,
            title: data.title,
            dateIssued: data.dateIssued,
            pages: data.pages,
            textSource: data.textSource,
            textLength: data.textLength,
            returnedLength: returnedChars,
            estimatedTokens: returnedTokens,
            truncated: data.truncated,
            text: data.text,
            sourceFailed: scope.sourceFailed,
          },
          scope,
        );
      } catch (err) {
        const packageId = err instanceof GovInfoBillFailure ? err.packageId
          : `BILLS-${congress}${bill_type.toLowerCase()}${bill_number}${version ?? ""}`;
        const error = err instanceof Error ? err.message : "GovInfo request failed";
        const temporary = /\bHTTP (429|5\d{2})\b|timed out|network request failed/.test(error);
        return recordResponse(
          `Error fetching bill text for ${packageId}${temporary ? ". Retry the same request later." : ""}`,
          {
            packageId,
            error,
            sourceFailed: true,
            hints: temporary ? ["Retry later with the same bill and version."] : ["Check the Congress, bill number and requested version."],
          },
          { period: `Congress ${congress}`, unit: "characters", sourceFailed: true, temporary },
        );
      }
    },
  },

  {
    name: "govinfo_cbo_reports",
    description:
      "Search for Congressional Budget Office reports published through GovInfo. " +
      "CBO scores tax bills with distributional analysis showing impact by income group.",
    annotations: { title: "GovInfo: CBO Cost Estimates & Reports", readOnlyHint: true },
    parameters: z.object({
      query: z.string().describe("Search query — bill name or topic (e.g., 'Tax Cuts and Jobs Act', 'reconciliation')"),
      offset_mark: offsetMarkParam,
      page_size: z.number().int().min(1).max(100).default(10).describe("Results per page (default: 10)"),
    }),
    execute: async ({ query, page_size, offset_mark }) => {
      const data = await searchCboReports(query, page_size, offset_mark);
      return publicationPage(`CBO/Committee reports for "${query}"`, data, { pageSize: page_size, offsetMark: offset_mark, collection: "CRPT" });
    },
  },
];
