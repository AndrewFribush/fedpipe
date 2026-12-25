/**
 * usda-fooddata MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import { searchFoods, getFood, listFoods } from "./sdk.js";
import { listResponse, recordResponse, emptyResponse } from "../../shared/response.js";

function formatNutrient(n: { nutrientName?: string; value?: number; amount?: number; unitName?: string; nutrient?: { name?: string; unitName?: string } }) {
  // Search results flatten to nutrientName/value; the detail endpoint nests
  // as nutrient.name/amount.
  const val = n.value ?? n.amount;
  const name = n.nutrientName ?? n.nutrient?.name;
  const unit = n.unitName ?? n.nutrient?.unitName ?? "";
  return val !== undefined && name ? `${name}: ${val} ${unit}`.trim() : null;
}

function servingSize(food: { servingSize?: number; servingSizeUnit?: string }) {
  const amount = food.servingSize;
  if (typeof amount !== "number" || !Number.isFinite(amount)) return {};
  const unit = food.servingSizeUnit?.trim() || undefined;
  return {
    servingSize: unit ? `${amount} ${unit}` : `${amount} (unit not reported)`,
    servingSizeAmount: amount, servingSizeUnit: unit,
  };
}

function publication(food: { publicationDate?: string; publishedDate?: string }) {
  const date = food.publicationDate ?? food.publishedDate;
  return { published: date, publicationDate: date };
}

export const tools: Tool<any, any>[] = [
  {
    name: "fooddata_search",
    description:
      "Search the USDA FoodData Central database for foods by keyword.\n" +
      "Returns matching foods with basic nutrient info. Covers 300K+ foods including branded products.\n\n" +
      "Data types: 'Foundation' (generic whole foods), 'SR Legacy' (historical USDA reference), " +
      "'Branded' (commercial products with UPC), 'Survey' (FNDDS dietary studies).",
    annotations: { title: "USDA FoodData: Search Foods", readOnlyHint: true },
    parameters: z.object({
      query: z.string().describe("Food search term (e.g. 'chicken breast', 'cheddar cheese', 'apple')"),
      dataType: z.array(z.enum(["Foundation", "Branded", "SR Legacy", "Survey (FNDDS)"])).optional().describe("Filter by data type"),
      brandOwner: z.string().optional().describe("Filter by brand owner for branded foods (e.g. 'Kraft', 'General Mills')"),
      pageSize: z.number().int().min(1).max(200).default(25).describe("Results per page (default 25, max 200)"),
      pageNumber: z.number().int().min(1).optional().describe("Page number (1-based)"),
      sortBy: z.enum(["dataType.keyword", "lowercaseDescription.keyword", "fdcId", "publishedDate"]).optional().describe("Sort field"),
      sortOrder: z.enum(["asc", "desc"]).optional().describe("Sort direction"),
    }),
    execute: async (args) => {
      const data = await searchFoods(args);
      const { totalHits, totalPages, currentPage } = data;
      const requestedPage = args.pageNumber ?? currentPage;
      const meta = { totalHits, totalPages, currentPage, requestedPage, pageSize: args.pageSize,
        returned: data.foods.length, nutrientLimit: 15,
        nextPage: currentPage < totalPages ? currentPage + 1 : undefined };
      if (!data.foods.length) {
        const message = totalHits === 0 ? `No foods found for '${args.query}'.`
          : `Requested page ${requestedPage} is empty for '${args.query}'. USDA reports ${totalHits} matches across ${totalPages} page(s).`;
        return emptyResponse(message, meta);
      }
      return listResponse(
        `Found ${data.totalHits} foods matching '${args.query}', showing ${data.foods.length} (page ${data.currentPage} of ${data.totalPages})`,
        {
          total: data.totalHits,
          meta,
          items: data.foods.map(f => ({
            fdcId: f.fdcId,
            description: f.description,
            dataType: f.dataType,
            brandOwner: f.brandOwner,
            brandName: f.brandName,
            ingredients: f.ingredients,
            ...servingSize(f),
            ...publication(f),
            nutrients: f.foodNutrients?.slice(0, 15).map(formatNutrient).filter(Boolean),
          })),
        },
      );
    },
  },

  {
    name: "fooddata_detail",
    description:
      "Get complete nutritional details for a specific food by its FDC ID.\n" +
      "Returns full nutrient breakdown: calories, protein, fat, carbs, vitamins, minerals, amino acids.\n" +
      "Use fooddata_search first to find FDC IDs.",
    annotations: { title: "USDA FoodData: Food Details", readOnlyHint: true },
    parameters: z.object({
      fdcId: z.number().int().describe("FoodData Central ID (get from fooddata_search results)"),
    }),
    execute: async ({ fdcId }) => {
      const food = await getFood(fdcId);
      return recordResponse(
        `${food.description} (FDC ${food.fdcId})`,
        {
          fdcId: food.fdcId,
          description: food.description,
          dataType: food.dataType,
          brandOwner: food.brandOwner,
          brandName: food.brandName,
          ingredients: food.ingredients,
          ...servingSize(food),
          category: food.foodCategory?.description,
          ...publication(food),
          nutrients: food.foodNutrients?.map(formatNutrient).filter(Boolean),
        },
      );
    },
  },

  {
    name: "fooddata_list",
    description:
      "Browse a paged list of foods from the USDA database.\n" +
      "Useful for exploring available foods by data type without a specific search term.",
    annotations: { title: "USDA FoodData: List Foods", readOnlyHint: true },
    parameters: z.object({
      dataType: z.array(z.enum(["Foundation", "Branded", "SR Legacy", "Survey (FNDDS)"])).optional().describe("Filter by data type"),
      pageSize: z.number().int().min(1).max(200).default(25).describe("Results per page (default 25, max 200)"),
      pageNumber: z.number().int().min(1).optional().describe("Page number (1-based)"),
      sortBy: z.enum(["dataType.keyword", "lowercaseDescription.keyword", "fdcId", "publishedDate"]).optional().describe("Sort field"),
      sortOrder: z.enum(["asc", "desc"]).optional().describe("Sort direction"),
    }),
    execute: async (args) => {
      const data = await listFoods(args);
      const page = args.pageNumber ?? 1;
      const meta = { page, pageSize: args.pageSize, returned: data.length, dataType: args.dataType };
      if (!data.length) return emptyResponse(`No foods on page ${page}.`, meta);
      return listResponse(
        `Returned ${data.length} foods on page ${page}${args.dataType ? ` (${args.dataType.join(", ")})` : ""}`,
        {
          meta,
          items: data.map(f => ({
            fdcId: f.fdcId,
            description: f.description,
            dataType: f.dataType,
            ...publication(f),
          })),
        },
      );
    },
  },
];
