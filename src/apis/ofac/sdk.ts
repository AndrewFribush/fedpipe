/**
 * OFAC Sanctions SDK — typed client for the U.S. Treasury OFAC Specially
 * Designated Nationals (SDN) list.
 *
 * Source: {@link https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV}
 *
 * The SDN list is the register of sanctioned people, companies, vessels, and
 * aircraft. It's a small (~6MB) CSV that redirects to a signed download; this
 * fetches it (disk-cached), parses it, and answers "is this name sanctioned"
 * from an in-memory index. No API key. Works on any Node (no SQLite).
 */

import { createClient } from "../../shared/client.js";
import { csvRecords } from "../../shared/bulk.js";

const api = createClient({
  baseUrl: "https://sanctionslistservice.ofac.treas.gov",
  name: "ofac",
  rateLimit: { perSecond: 1, burst: 3 },
  cacheTtlMs: 12 * 60 * 60 * 1000, // OFAC updates as needed; refresh twice daily
  timeoutMs: 45_000,
});

/** One SDN entry. The CSV is headerless; columns are the standard SDN layout. */
export interface SdnEntry {
  id: string;
  name: string;
  type: string;        // individual / entity / vessel / aircraft
  programs: string[];  // sanctions programs, e.g. ["CUBA"], ["IRAN","SDGT"]
  title: string | null;
  remarks: string | null;
}

const clean = (v: string | undefined) => {
  const s = (v ?? "").trim();
  return s === "-0-" || s === "" ? null : s;
};

function mapRow(r: string[]): SdnEntry {
  const typeRaw = clean(r[2]);
  return {
    id: (r[0] ?? "").trim(),
    name: (r[1] ?? "").trim(),
    type: typeRaw ? typeRaw.toLowerCase() : "entity",
    programs: (clean(r[3]) ?? "").split(/;\s*|\s*\|\s*/).map(s => s.trim()).filter(Boolean),
    title: clean(r[4]),
    remarks: clean(r[11]),
  };
}

// Module-level parsed cache so we don't re-parse the ~6MB CSV every call.
let memo: { rows: SdnEntry[]; aliases: Map<string, Set<string>>; aliasCount: number; unlinkedAliases: number; at: number } | null = null;
const MEMO_TTL = 6 * 60 * 60 * 1000;

async function entries() {
  if (memo && Date.now() - memo.at < MEMO_TTL) return memo;
  const [text, alternateNames] = await Promise.all([
    api.getText("/api/PublicationPreview/exports/SDN.CSV"),
    api.getText("/api/PublicationPreview/exports/ALT.CSV"),
  ]);
  const rows: SdnEntry[] = [];
  for (const rec of csvRecords(text)) {
    if (rec.length < 4) continue;
    const e = mapRow(rec);
    if (/^\d+$/.test(e.id) && e.name) rows.push(e);
  }
  const ids = new Set(rows.map(row => row.id));
  const aliases = new Map<string, Set<string>>();
  let unlinkedAliases = 0;
  for (const rec of csvRecords(alternateNames)) {
    const id = rec[0]?.trim();
    const name = clean(rec[3]);
    if (!/^\d+$/.test(id) || !name) continue;
    if (!ids.has(id)) {
      unlinkedAliases++;
      continue;
    }
    const names = aliases.get(id) ?? new Set<string>();
    names.add(name);
    aliases.set(id, names);
  }
  const aliasCount = [...aliases.values()].reduce((count, names) => count + names.size, 0);
  if (!rows.length || !aliasCount) throw new Error("OFAC screening requires usable SDN.CSV and ALT.CSV exports.");
  memo = { rows, aliases, aliasCount, unlinkedAliases, at: Date.now() };
  return memo;
}

function nameTokens(name: string): string[] {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Search primary names and aliases by whole tokens in any order. */
export async function searchSdn(query: string, limit = 25): Promise<{
  matches: (SdnEntry & { matchedAliases: string[] })[]; total: number; listSize: number; aliasCount: number; unlinkedAliases: number;
}> {
  const tokens = nameTokens(query);
  if (!tokens.length) throw new Error("Provide a name containing letters or numbers for OFAC screening.");
  if (!Number.isInteger(limit) || limit < 1) throw new Error("OFAC match limit must be a positive integer.");
  const { rows, aliases, aliasCount, unlinkedAliases } = await entries();
  const matchesName = (name: string) => {
    const words = nameTokens(name);
    return tokens.every(token => words.includes(token));
  };
  const matches = rows.flatMap(entry => {
    const matchedAliases = [...(aliases.get(entry.id) ?? [])].filter(matchesName);
    return matchedAliases.length || matchesName(entry.name) ? [{ ...entry, matchedAliases }] : [];
  });
  return { matches: matches.slice(0, limit), total: matches.length, listSize: rows.length, aliasCount, unlinkedAliases };
}

export function clearCache(): void {
  memo = null;
  api.clearCache();
}
