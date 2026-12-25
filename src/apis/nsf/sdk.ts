/**
 * NSF Awards SDK — typed client for the National Science Foundation awards API.
 *
 * API: {@link https://api.nsf.gov/} (no key required)
 * Docs: {@link https://www.research.gov/common/webapi/awardapisearch-v1.htm}
 *
 * Research-funding data: who received NSF grants, for what, and how much.
 * Complements the NIH RePORTER coverage in the `nih` module.
 */

import { createClient } from "../../shared/client.js";

const api = createClient({
  baseUrl: "https://api.nsf.gov",
  name: "nsf",
  rateLimit: { perSecond: 3, burst: 10 },
  // NSF can send errors with HTTP 200. Validate them in this module so callers
  // receive the agency's code and message, and avoid caching those envelopes.
  cacheTtlMs: 0,
  timeoutMs: 30_000,
});

export interface NsfAward {
  id: string;
  title: string;
  awardee: string | null;
  awardeeState: string | null;
  principalInvestigator: string | null;
  amount: number | null;
  startDate: string | null;
  agency: string | null;
  abstract: string | null;
}

function mapAward(a: Record<string, any>): NsfAward {
  return {
    id: String(a.id ?? ""),
    title: String(a.title ?? ""),
    awardee: a.awardeeName ?? null,
    awardeeState: a.awardeeStateCode ?? null,
    principalInvestigator: [a.piFirstName, a.piLastName].filter(Boolean).join(" ") || a.pdPIName || null,
    amount: a.fundsObligatedAmt != null ? Number(a.fundsObligatedAmt) : null,
    startDate: a.startDate ?? null,
    agency: a.agency ?? null,
    abstract: a.abstractText ? String(a.abstractText) : null,
  };
}

const FIELDS = "id,title,awardeeName,awardeeStateCode,piFirstName,piLastName,pdPIName,fundsObligatedAmt,startDate,agency,abstractText";

interface AwardMetadata {
  totalCount?: number;
  rpp?: number;
  offset?: number;
}

interface AwardResponse {
  response: {
    award?: Record<string, unknown>[];
    metadata?: AwardMetadata;
    serviceNotification?: { notificationType?: string; notificationCode?: string; notificationMessage?: string }[];
  };
}

async function queryAwards(params: Record<string, string | number>) {
  const data = await api.get<AwardResponse>("/services/v1/awards.json", params);
  const response = data.response;
  const metadata = response?.metadata;
  const failure = response?.serviceNotification?.find(notification =>
    /^(ERROR|FATAL)$/i.test(notification.notificationType ?? ""));
  if (failure) {
    throw new Error(`NSF ${failure.notificationCode ?? "API error"}: ${failure.notificationMessage ?? "Request failed"}`);
  }
  if (!Array.isArray(response?.award) && !(metadata?.totalCount === 0 && response?.award == null)) {
    throw new Error("NSF response is missing its award list");
  }
  return { awards: (response.award ?? []).map(mapAward), metadata };
}

interface AwardSearchOptions {
  keyword?: string;
  awardee?: string;
  piName?: string;
  state?: string;
  offset?: number;
  perPage?: number;
}

/** Search NSF awards by keyword, awardee (institution), or PI name. */
export async function searchAwards(params: AwardSearchOptions): Promise<NsfAward[]> {
  const { awards } = await searchAwardsPage(params);
  return awards;
}

/** Search NSF awards and include the source pagination metadata. */
export async function searchAwardsPage(params: AwardSearchOptions): Promise<AwardMetadata & { awards: NsfAward[] }> {
  const rpp = Math.min(params.perPage ?? 20, 25);
  const q: Record<string, string | number> = { printFields: FIELDS, rpp };
  if (params.keyword) q.keyword = params.keyword;
  if (params.awardee) q.awardeeName = params.awardee;
  if (params.piName) q.pdPIName = params.piName;
  if (params.state) q.awardeeStateCode = params.state.toUpperCase();
  if (params.offset !== undefined) q.offset = params.offset;
  const { awards, metadata } = await queryAwards(q);
  return { awards, rpp: metadata?.rpp ?? rpp, offset: metadata?.offset ?? params.offset ?? 0, totalCount: metadata?.totalCount };
}

/** Fetch one award by its NSF award ID. */
export async function getAward(id: string): Promise<NsfAward | null> {
  const { awards } = await queryAwards({ id: id.replace(/\D/g, ""), printFields: FIELDS });
  return awards[0] ?? null;
}

export function clearCache(): void {
  api.clearCache();
}
