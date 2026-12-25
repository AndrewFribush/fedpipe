/**
 * regulations MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchDocuments,
  getDocument,
  searchComments,
  getComment,
  searchDockets,
  getDocket,
  DOCUMENT_TYPES,
} from "./sdk.js";
import { listResponse, recordResponse, emptyResponse } from "../../shared/response.js";
import { keysEnum, describeEnum } from "../../shared/enum-utils.js";

export const tools: Tool<any, any>[] = [
  {
    name: "regulations_search_documents",
    description:
      "Search for federal regulatory documents — proposed rules, final rules, and supporting materials.\n" +
      "Filter by agency, docket, date, or keyword. Complements Federal Register data with rulemaking context.\n\n" +
      "Document types: 'Proposed Rule', 'Rule', 'Supporting & Related Material', 'Other'.\n" +
      "Sort: 'postedDate' (asc) or '-postedDate' (desc, newest first).",
    annotations: { title: "Regulations.gov: Search Documents", readOnlyHint: true },
    parameters: z.object({
      searchTerm: z.string().optional().describe("Full-text search keyword (e.g. 'water quality', 'emissions')"),
      agencyId: z.string().optional().describe("Agency abbreviation: 'EPA', 'FDA', 'DOL', 'HHS', 'DOT', 'OSHA'"),
      docketId: z.string().optional().describe("Docket ID (e.g. 'EPA-HQ-OAR-2003-0129')"),
      documentType: z.enum(keysEnum(DOCUMENT_TYPES)).optional().describe(`Document type: ${describeEnum(DOCUMENT_TYPES)}`),
      postedDate: z.string().optional().describe("Exact date: '2024-01-15'"),
      postedDateGe: z.string().optional().describe("Posted on or after date: '2024-01-01'"),
      postedDateLe: z.string().optional().describe("Posted on or before date: '2024-12-31'"),
      sort: z.enum(["postedDate", "-postedDate", "title", "-title"]).optional().describe("Sort order"),
      pageSize: z.number().int().max(250).optional().describe("Results per page (max 250, default 25)"),
      pageNumber: z.number().int().optional().describe("Page number (1-based)"),
    }),
    execute: async (args) => {
      const data = await searchDocuments(args);
      if (!data.data?.length) return emptyResponse(`No documents found${args.searchTerm ? ` for '${args.searchTerm}'` : ""}.`);
      return listResponse(
        `Found ${data.meta?.totalElements ?? data.data.length} regulatory documents${args.agencyId ? ` from ${args.agencyId}` : ""}${args.searchTerm ? ` matching '${args.searchTerm}'` : ""}, showing ${data.data.length}`,
        {
          total: data.meta?.totalElements,
          items: data.data.map(d => ({
            documentId: d.id,
            title: d.attributes.title,
            agency: d.attributes.agencyId,
            type: d.attributes.documentType,
            docket: d.attributes.docketId,
            posted: d.attributes.postedDate,
            commentEndDate: d.attributes.commentEndDate,
            withdrawn: d.attributes.withdrawn,
          })),
        },
      );
    },
  },

  {
    name: "regulations_document_detail",
    description: "Get detailed information for a specific regulatory document by its document ID (e.g. 'FDA-2009-N-0501-0012').",
    annotations: { title: "Regulations.gov: Document Detail", readOnlyHint: true },
    parameters: z.object({
      documentId: z.string().describe("Document ID (e.g. 'FDA-2009-N-0501-0012', 'EPA-HQ-OAR-2021-0208-0001')"),
    }),
    execute: async ({ documentId }) => {
      const data = await getDocument(documentId);
      return recordResponse(`Regulatory document: ${documentId}`, data.data);
    },
  },

  {
    name: "regulations_search_comments",
    description:
      "Search for public comments on federal regulations.\n" +
      "Filter by keyword, agency, docket, or date. Shows what the public said about proposed rules.\n\n" +
      "Sort by posted date or use 'lastModifiedDate,documentId' to continue past the 20-page, 5,000-comment search window. " +
      "Set lastModifiedDateGe to the last timestamp converted to Eastern time, restart at page 1 and deduplicate by commentId. Keep the original filters.",
    annotations: { title: "Regulations.gov: Search Comments", readOnlyHint: true },
    parameters: z.object({
      searchTerm: z.string().optional().describe("Keyword search in comments"),
      agencyId: z.string().optional().describe("Agency abbreviation: 'EPA', 'FDA', 'DOL'"),
      docketId: z.string().optional().describe("Docket ID to get comments for a specific rulemaking"),
      commentOnId: z.string().optional().describe("Parent document object ID"),
      lastModifiedDateGe: z.string().optional().describe("Modified at or after this Eastern time (YYYY-MM-DD HH:mm:ss), inclusive"),
      lastModifiedDateLe: z.string().optional().describe("Modified at or before this Eastern time (YYYY-MM-DD HH:mm:ss), inclusive"),
      postedDateGe: z.string().optional().describe("Comments posted on or after date: '2024-01-01'"),
      postedDateLe: z.string().optional().describe("Comments posted on or before date: '2024-12-31'"),
      sort: z.enum(["-postedDate", "postedDate", "lastModifiedDate,documentId"]).optional().describe("Sort order"),
      pageSize: z.number().int().min(1).max(250).optional().describe("Results per page (provider range 5 to 250)"),
      pageNumber: z.number().int().min(1).max(20).optional().describe("Page number (1 through 20)"),
    }),
    execute: async (args) => {
      const data = await searchComments(args);
      const total = data.meta?.totalElements;
      const page = data.meta?.pageNumber ?? args.pageNumber;
      const size = data.meta?.pageSize;
      const windowLimited = page !== 20 ? false : data.meta?.hasNextPage === true ? true
        : typeof total === "number" && typeof size === "number" ? total > page * size : undefined;
      const meta = {
        unit: "public comments",
        sourceStatus: "ok",
        period: { basis: "posted date and last-modified filters when supplied", postedFrom: args.postedDateGe, postedThrough: args.postedDateLe,
          modifiedFromEastern: args.lastModifiedDateGe, modifiedThroughEastern: args.lastModifiedDateLe },
        returned: data.data.length, totalScope: total === undefined ? "page" : "matches",
        pageNumber: page, pageSize: size, hasNextPage: data.meta?.hasNextPage,
        windowLimit: 5000, windowLimited,
      };
      if (!data.data.length) {
        if (total && (!page || page === 1)) throw new Error("Regulations.gov: advertised public comments without a first page");
        return emptyResponse("No public comments on this page.", meta);
      }
      const recovery = windowLimited
        ? " Reached the page window (at most 5,000 comments). Use lastModifiedDate,documentId and an inclusive Eastern-time lastModifiedDateGe; restart at page 1 and deduplicate by commentId."
        : "";
      return listResponse(
        `Public comments: ${total === undefined ? "" : `${total} total matches, `}showing ${data.data.length} on this page.${recovery}`,
        {
          total,
          meta,
          items: data.data.map(c => ({
            commentId: c.id,
            title: c.attributes.title,
            agency: c.attributes.agencyId,
            docket: c.attributes.docketId,
            posted: c.attributes.postedDate,
            lastModifiedDate: c.attributes.lastModifiedDate,
            comment: c.attributes.comment,
          })),
        },
      );
    },
  },

  {
    name: "regulations_comment_detail",
    description: "Get detailed information for a specific public comment by its comment ID.",
    annotations: { title: "Regulations.gov: Comment Detail", readOnlyHint: true },
    parameters: z.object({
      commentId: z.string().describe("Comment ID (e.g. 'HHS-OCR-2018-0002-5313')"),
    }),
    execute: async ({ commentId }) => {
      const data = await getComment(commentId);
      return recordResponse(`Public comment: ${commentId}`, data.data);
    },
  },

  {
    name: "regulations_search_dockets",
    description:
      "Search for regulatory dockets — organizational folders containing related rules, comments, and documents.\n" +
      "Each docket represents a rulemaking or non-rulemaking action by a federal agency.\n\n" +
      "Sort: 'title', '-title'.",
    annotations: { title: "Regulations.gov: Search Dockets", readOnlyHint: true },
    parameters: z.object({
      searchTerm: z.string().optional().describe("Keyword search (e.g. 'clean air', 'food safety')"),
      agencyId: z.string().optional().describe("Agency abbreviation: 'EPA', 'FDA', 'DOL', 'HHS'. Comma-separate for multiple: 'EPA,FDA'"),
      docketType: z.enum(["Rulemaking", "Nonrulemaking"]).optional().describe("Docket type"),
      sort: z.enum(["title", "-title"]).optional().describe("Sort order"),
      pageSize: z.number().int().max(250).optional().describe("Results per page (max 250, default 25)"),
      pageNumber: z.number().int().optional().describe("Page number (1-based)"),
    }),
    execute: async (args) => {
      const data = await searchDockets(args);
      if (!data.data?.length) return emptyResponse(`No dockets found${args.searchTerm ? ` for '${args.searchTerm}'` : ""}.`);
      return listResponse(
        `Found ${data.meta?.totalElements ?? data.data.length} dockets${args.agencyId ? ` from ${args.agencyId}` : ""}, showing ${data.data.length}`,
        {
          total: data.meta?.totalElements,
          items: data.data.map(d => ({
            docketId: d.id,
            title: d.attributes.title,
            agency: d.attributes.agencyId,
            type: d.attributes.docketType,
            lastModified: d.attributes.lastModifiedDate,
          })),
        },
      );
    },
  },

  {
    name: "regulations_docket_detail",
    description: "Get detailed information for a specific regulatory docket by its docket ID (e.g. 'EPA-HQ-OAR-2003-0129').",
    annotations: { title: "Regulations.gov: Docket Detail", readOnlyHint: true },
    parameters: z.object({
      docketId: z.string().describe("Docket ID (e.g. 'EPA-HQ-OAR-2003-0129')"),
    }),
    execute: async ({ docketId }) => {
      const data = await getDocket(docketId);
      return recordResponse(`Regulatory docket: ${docketId}`, data.data);
    },
  },
];
