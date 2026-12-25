/**
 * doj-news MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchPressReleases,
  getPressRelease,
  searchBlogEntries,
  getBlogEntry,
  summarizePressRelease,
  COMPONENTS,
  TOPICS,
  clearCache as sdkClearCache,
  type DojPressRelease,
  type DojBlogEntry,
  type DojApiResponse,
} from "./sdk.js";
import { listResponse, recordResponse, emptyResponse, cleanHtml } from "../../shared/response.js";

function parseUnixDate(unixStr: string | undefined): string {
  if (!unixStr) return "?";
  try {
    const ts = parseInt(unixStr, 10);
    if (isNaN(ts)) return unixStr;
    return new Date(ts * 1000).toISOString().slice(0, 10);
  } catch {
    return unixStr;
  }
}

function summarizeBlog(blog: DojBlogEntry): string {
  const parts: string[] = [];
  parts.push(blog.title ?? "Untitled");
  const date = parseUnixDate(blog.date);
  if (date !== "?") parts.push(`Date: ${date}`);
  const components = blog.component?.map(c => c.name).join(", ");
  if (components) parts.push(`Component: ${components}`);
  if (blog.topic) {
    const cleanTopic = cleanHtml(blog.topic);
    if (cleanTopic) parts.push(`Topic: ${cleanTopic}`);
  }
  if (blog.url) parts.push(`URL: ${blog.url}`);
  if (blog.teaser) {
    const cleanTeaser = cleanHtml(blog.teaser).slice(0, 300);
    if (cleanTeaser) parts.push(`Summary: ${cleanTeaser}`);
  }
  return parts.join("\n");
}

function newsPage<T extends Record<string, unknown>>(
  label: string,
  data: DojApiResponse<T>,
  args: { page?: number; pagesize?: number; date?: string },
  project: (entry: T) => Record<string, unknown>,
) {
  if (!Array.isArray(data?.results)) throw new Error("DOJ News returned an invalid list response.");
  const { results } = data;
  const resultset = data.metadata?.resultset;
  const page = args.page ?? 0;
  const pageSize = args.pagesize ?? 20;
  const rawCount = resultset?.count;
  const parsed = typeof rawCount === "string" && /^\d+$/.test(rawCount) ? Number(rawCount) : rawCount;
  const total = typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= results.length ? parsed : null;
  if (total !== null && (results.length > 0 && total < page * pageSize + results.length ||
      !results.length && page * pageSize < total)) {
    throw new Error("DOJ News reported inconsistent list pagination.");
  }
  const period = args.date ? parseUnixDate(args.date) : "All source publication dates matching the query";
  const moreAvailable = total !== null ? (page * pageSize + results.length) < total : results.length < pageSize ? false : undefined;
  const meta = {
    page, pageSize, date: args.date, period, unit: "publications", countAvailable: total !== null,
    returnedCount: results.length, moreAvailable, sourceFailed: false,
    nextPage: moreAvailable ? page + 1 : undefined,
  };
  if (!results.length) return emptyResponse(`No ${label} returned on page ${page} (${period}).`, { ...meta, total });
  const output = JSON.parse(listResponse(
    `${label}: ${total ?? "unknown"} total, showing ${results.length} (page ${page}, ${period})`,
    { total: total ?? undefined, items: results.map(project), meta },
  ));
  output.data.total = total;
  output.data.truncated = page > 0 || moreAvailable === true;
  return JSON.stringify(output);
}

export const tools: Tool<any, any>[] = [
  {
    name: "doj_press_releases",
    description:
      "Search DOJ press releases (262K+ records covering all DOJ divisions).\n" +
      "Includes enforcement actions, indictments, settlements, and policy announcements.\n" +
      "Filter by title keyword or publication date and sort by date.\n" +
      "Components: FBI, DEA, ATF, Civil Rights Division, Antitrust, USAO, and more.\n" +
      "Topics: Drug Trafficking, Cybercrime, National Security, Civil Rights, Financial Fraud, etc.",
    annotations: { title: "DOJ: Press Releases", readOnlyHint: true },
    parameters: z.object({
      date: z.string().regex(/^\d+$/).optional().describe("Publication date as a Unix timestamp in seconds"),
      title: z.string().optional().describe("Filter by title keyword: 'cybercrime', 'antitrust', 'fentanyl', 'civil rights'"),
      sort: z.enum(["date", "created"]).optional().describe("Sort by: 'date' (press release date), 'created' (when added)"),
      direction: z.enum(["ASC", "DESC"]).optional().describe("Sort direction: 'DESC' (newest first, default), 'ASC' (oldest first)"),
      pagesize: z.number().int().min(1).max(50).optional().describe("Results per page (default 20, max 50)"),
      page: z.number().int().nonnegative().max(Math.floor(Number.MAX_SAFE_INTEGER / 50) - 1).optional().describe("Page number (zero-indexed). Use with pagesize for pagination."),
    }),
    execute: async (args) => {
      const data = await searchPressReleases({
        title: args.title,
        date: args.date,
        sort: args.sort ?? "date",
        direction: args.direction ?? "DESC",
        pagesize: args.pagesize ?? 20,
        page: args.page,
      });
      return newsPage("DOJ Press Releases", data, args, pr => ({
        uuid: pr.uuid,
        title: pr.title,
        date: parseUnixDate(pr.date),
        components: pr.component?.map(c => c.name),
        url: pr.url,
      }));
    },
  },

  {
    name: "doj_press_release_detail",
    description:
      "Get the full text of a specific DOJ press release by UUID.\n" +
      "Returns the complete body, component, topic, date, and URL.",
    annotations: { title: "DOJ: Press Release Detail", readOnlyHint: true },
    parameters: z.object({
      uuid: z.string().describe("UUID of the press release (from search results)"),
    }),
    execute: async ({ uuid }) => {
      const data = await getPressRelease(uuid);
      const results = data.results ?? [];
      if (!results.length) return emptyResponse(`No press release found with UUID: ${uuid}`);
      const pr = results[0];
      const cleanBody = pr.body
        ? cleanHtml(pr.body)
        : null;
      return recordResponse(
        pr.title ?? "Untitled",
        {
          title: pr.title,
          date: parseUnixDate(pr.date),
          components: pr.component?.map(c => c.name),
          topics: Array.isArray(pr.topic) ? pr.topic.map(t => t.name) : typeof pr.topic === "string" ? [pr.topic] : undefined,
          url: pr.url,
          body: cleanBody,
        },
      );
    },
  },

  {
    name: "doj_blog_entries",
    description:
      "Search DOJ Office of Public Affairs blog entries (3,200+ records).\n" +
      "Blog entries often provide more context and analysis than press releases.\n" +
      "Covers policy discussions, division activities, and enforcement context.",
    annotations: { title: "DOJ: Blog Entries", readOnlyHint: true },
    parameters: z.object({
      sort: z.enum(["date", "created"]).optional().describe("Sort by"),
      direction: z.enum(["ASC", "DESC"]).optional().describe("Sort direction: 'DESC' (newest first), 'ASC'"),
      pagesize: z.number().int().min(1).max(50).optional().describe("Results per page (default 20, max 50)"),
      page: z.number().int().nonnegative().max(Math.floor(Number.MAX_SAFE_INTEGER / 50) - 1).optional().describe("Page number (zero-indexed)"),
    }),
    execute: async (args) => {
      const data = await searchBlogEntries({
        sort: args.sort ?? "date",
        direction: args.direction ?? "DESC",
        pagesize: args.pagesize ?? 20,
        page: args.page,
      });
      return newsPage("DOJ Blog Entries", data, args, blog => ({
        uuid: blog.uuid,
        title: blog.title,
        date: parseUnixDate(blog.date),
        components: blog.component?.map(c => c.name),
        topic: blog.topic ? cleanHtml(blog.topic) : undefined,
        url: blog.url,
        teaser: blog.teaser ? cleanHtml(blog.teaser).slice(0, 300) : undefined,
      }));
    },
  },

  {
    name: "doj_blog_detail",
    description:
      "Get the full text of a specific DOJ blog entry by UUID.\n" +
      "Returns the complete body, component, topic, date, and URL.",
    annotations: { title: "DOJ: Blog Entry Detail", readOnlyHint: true },
    parameters: z.object({
      uuid: z.string().describe("UUID of the blog entry (from search results)"),
    }),
    execute: async ({ uuid }) => {
      const data = await getBlogEntry(uuid);
      const results = data.results ?? [];
      if (!results.length) return emptyResponse(`No blog entry found with UUID: ${uuid}`);
      const blog = results[0];
      const cleanBody = blog.body
        ? cleanHtml(blog.body)
        : null;
      return recordResponse(
        blog.title ?? "Untitled",
        {
          title: blog.title,
          date: parseUnixDate(blog.date),
          components: blog.component?.map(c => c.name),
          topic: blog.topic ? cleanHtml(blog.topic) : undefined,
          url: blog.url,
          body: cleanBody,
        },
      );
    },
  },
];
