import { z } from "zod";
import type { Tool } from "fastmcp";
import { searchProducts, patentsForApplication } from "./sdk.js";
import type { OrangeBookProduct } from "./sdk.js";
import { listResponse, recordResponse, emptyResponse } from "../../shared/response.js";

function brief(p: OrangeBookProduct): Record<string, unknown> {
  return {
    tradeName: p.tradeName,
    ingredient: p.ingredient,
    strength: p.strength,
    form: p.dosageRoute,
    applicant: p.applicant,
    type: p.applType === "N" ? "brand (NDA)" : p.applType === "A" ? "generic (ANDA)" : p.applType,
    status: p.marketingStatus,
    teCode: p.teCode ?? undefined,
    approvalDate: p.approvalDate ?? undefined,
    applNo: p.applNo,
    productNo: p.productNo,
    exclusivities: p.exclusivities,
  };
}

function coverageText(coverage: { snapshotFetchedAt: string; sourceFailed: boolean; exclusivityAvailable: boolean }): string {
  return ` FDA archive fetched at ${coverage.snapshotFetchedAt}.` +
    (coverage.sourceFailed ? " The latest archive refresh failed." : "") +
    (coverage.exclusivityAvailable ? "" : " Exclusivity data unavailable in this archive.");
}

export const tools: Tool<any, any>[] = [
  {
    name: "orange_book_search",
    description:
      "Search FDA Orange Book approved drug products by trade name or active ingredient. Returns strength/form, approval details, FDA exclusivity codes and expiry dates, and the application number for orange_book_patents. Keyless.",
    annotations: { title: "Orange Book: Search Drugs", readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    parameters: z.object({
      query: z.string().describe("Trade name or active ingredient (substring) — e.g. 'Ozempic', 'semaglutide', 'atorvastatin'"),
      limit: z.number().int().min(1).max(100).default(25).describe("Max results (default 25)"),
    }),
    execute: async (args) => {
      const { rows, total, ...meta } = await searchProducts(args.query, args.limit);
      const coverage = coverageText(meta);
      if (!rows.length) return emptyResponse(`No Orange Book product matches "${args.query}". Try the active ingredient or brand name.${coverage}`, meta);
      const response = JSON.parse(listResponse(`${total} approved product(s) match "${args.query}", showing ${rows.length}.${coverage}`,
        { items: rows.map(brief), total, meta }));
      response.data.truncated = rows.length < total;
      return JSON.stringify(response);
    },
  },
  {
    name: "orange_book_patents",
    description:
      "List Orange Book patents and exclusivities by application and product, with expiration dates and sponsor delisting requests. Flagged patents remain listed in the FDA file.",
    annotations: { title: "Orange Book: Drug Patents", readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    parameters: z.object({
      application_number: z.string().describe("Orange Book application number, with optional NDA or ANDA prefix"),
    }),
    execute: async (args) => {
      const { product, products, patents, exclusivities, ...meta } = await patentsForApplication(args.application_number);
      const coverage = coverageText(meta);
      if (!product && !patents.length && !exclusivities?.length) return emptyResponse(`No Orange Book application ${args.application_number}. Find it via orange_book_search.${coverage}`, meta);
      const label = product ? `${product.tradeName} (${product.ingredient})` : `Application ${args.application_number}`;
      const delistCount = patents.filter(p => p.delistRequested).length;
      return recordResponse(
        `${label}: ${patents.length} patent listings across ${products.length} application products.` +
        (delistCount ? ` ${delistCount} still listed with a sponsor delisting request.` : "") +
        (exclusivities ? ` ${exclusivities.length} exclusivity listings.` : "") + coverage,
        {
          product: product ? { tradeName: product.tradeName, ingredient: product.ingredient, applicant: product.applicant, applNo: product.applNo } : null,
          products: products.map(brief),
          exclusivities,
          patents: patents.map(p => ({
            productNo: p.productNo,
            applicationType: p.applType,
            delistRequested: p.delistRequested,
            patentNo: p.patentNo,
            expires: p.expires ?? undefined,
            protects: [p.drugSubstance ? "substance" : "", p.drugProduct ? "product" : ""].filter(Boolean).join("+") || undefined,
            useCode: p.useCode ?? undefined,
          })),
        },
        meta,
      );
    },
  },
];
