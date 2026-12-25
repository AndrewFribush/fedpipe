/**
 * OFAC Sanctions SDK — typed client for the U.S. Treasury OFAC Specially
 * Designated Nationals (SDN) list.
 *
 * Source: {@link https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV}
 *
 * The SDN list is the register of sanctioned people, companies, vessels, and
 * aircraft. It's a small (~6MB) CSV that redirects to a signed download; this
 * fetches and validates it, parses it, and answers "is this name sanctioned"
 * from an in-memory index. No API key. Works on any Node (no SQLite).
 */

import { bulkDownload, bulkSnapshot, csvRecords } from "../../shared/bulk.js";

const EXPORTS = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports";
const SDN_URL = `${EXPORTS}/SDN.CSV`;
const ALIAS_URL = `${EXPORTS}/ALT.CSV`;
const HOUR_MS = 60 * 60 * 1000;
const SNAPSHOT_TTL_MS = 6 * HOUR_MS;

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
    programs: (clean(r[3]) ?? "").split(/;|\||\]\s*\[/).map(s => s.replace(/^\s*\[|\]\s*$/g, "").trim()).filter(Boolean),
    title: clean(r[4]),
    remarks: clean(r[11]),
  };
}

async function exportRows(url: string, maxBytes: number): Promise<string[][]> {
  const { buffer } = await bulkDownload(url, {}, maxBytes);
  const records: string[][] = [];
  for (const record of csvRecords(buffer.toString("utf8"))) {
    if (record.length === 1 && !record[0].replace(/\x1a/g, "").trim()) continue; // blank line or end-of-file mark
    if (record.length < 4 || !/^\d+$/.test(record[0].trim())) throw new Error("ofac: unexpected row in a sanctions export");
    records.push(record);
  }
  return records;
}

// Both exports are needed: a screening without aliases would miss people.
const snapshot = bulkSnapshot(async () => {
  const [primary, alternate] = await Promise.all([
    exportRows(SDN_URL, 16 * 1024 * 1024),
    exportRows(ALIAS_URL, 16 * 1024 * 1024),
  ]);
  const rows = primary.map(mapRow);
  if (rows.some(row => !row.name)) throw new Error("ofac: an SDN row has no name");
  const ids = new Set(rows.map(row => row.id));
  const aliases = new Map<string, Set<string>>();
  let unlinkedAliases = 0;
  for (const record of alternate) {
    const id = record[0].trim();
    const name = clean(record[3]);
    if (!name) continue;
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
  return { rows, aliases, aliasCount, unlinkedAliases, fetchedAt: Date.now() };
}, SNAPSHOT_TTL_MS);
const entries = snapshot.get;

function nameTokens(name: string): string[] {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Search primary names and aliases by whole tokens in any order. */
export async function searchSdn(query: string, limit = 25): Promise<{
  matches: (SdnEntry & { matchedAliases: string[] })[]; total: number; listSize: number; aliasCount: number; unlinkedAliases: number;
  sourceFailed: boolean; snapshotFetchedAt: string; snapshotAgeHours: number;
}> {
  const tokens = nameTokens(query);
  if (!tokens.length) throw new Error("Provide a name containing letters or numbers for OFAC screening.");
  if (!Number.isInteger(limit) || limit < 1) throw new Error("OFAC match limit must be a positive integer.");
  const { rows, aliases, aliasCount, unlinkedAliases, fetchedAt } = await entries();
  const ageMs = Math.max(0, Date.now() - fetchedAt);
  const matchesName = (name: string) => {
    const words = nameTokens(name);
    return tokens.every(token => words.includes(token));
  };
  const matches = rows.flatMap(entry => {
    const matchedAliases = [...(aliases.get(entry.id) ?? [])].filter(matchesName);
    return matchedAliases.length || matchesName(entry.name) ? [{ ...entry, matchedAliases }] : [];
  });
  return {
    matches: matches.slice(0, limit), total: matches.length, listSize: rows.length, aliasCount, unlinkedAliases,
    sourceFailed: ageMs >= SNAPSHOT_TTL_MS,
    snapshotFetchedAt: new Date(fetchedAt).toISOString(),
    snapshotAgeHours: ageMs / HOUR_MS,
  };
}

export function clearCache(): void {
  snapshot.clear();
}
