/**
 * DOL Form 5500 SDK — bulk-ingest client for private employee benefit plan
 * filings (retirement and welfare plans).
 *
 * Unlike every other fedpipe module (live API + cache), there is no query API
 * for Form 5500: DOL publishes annual bulk datasets. This module downloads the
 * ~29MB ZIP once on first use, extracts it with the built-in zlib (no zip
 * dependency), and indexes it into a local SQLite database via Node's built-in
 * `node:sqlite` (no native dependency). Subsequent queries hit the local DB.
 *
 * Source: {@link https://www.dol.gov/agencies/ebsa/researchers/data/form-5500-datasets}
 * Requires Node >= 22.13 (for `node:sqlite`). No API key.
 */

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bulkCacheDir, bulkDownload, bulkSourceDate, ensureBulkDb, literalLike, unzipEntries, csvRecords, requireColumns, normalizeEin, type BulkStatus, type SqliteDb } from "../../shared/bulk.js";

const cacheDir = () => bulkCacheDir("form5500");

// ─── Config ──────────────────────────────────────────────────────────

/** Most recent plan year with a substantially complete dataset. */
export const DEFAULT_YEAR = 2024;

const sourceUrl = (year: number) =>
  `https://www.askebsa.dol.gov/FOIA%20Files/${year}/Latest/F_5500_${year}_Latest.zip`;

/** Slim set of columns we keep — mapped from the CSV header by name so a
 *  column reordering across dataset years can't silently misalign them. */
const COLUMNS: Record<string, string> = {
  ack_id: "ACK_ID",
  tax_period: "FORM_TAX_PRD",
  plan_name: "PLAN_NAME",
  plan_number: "SPONS_DFE_PN",
  sponsor_name: "SPONSOR_DFE_NAME",
  dba_name: "SPONS_DFE_DBA_NAME",
  ein: "SPONS_DFE_EIN",
  state: "SPONS_DFE_MAIL_US_STATE",
  city: "SPONS_DFE_MAIL_US_CITY",
  business_code: "BUSINESS_CODE",
  plan_entity_code: "TYPE_PLAN_ENTITY_CD",
  pension_code: "TYPE_PENSION_BNFT_CODE",
  welfare_code: "TYPE_WELFARE_BNFT_CODE",
  active_participants: "TOT_ACTIVE_PARTCP_CNT",
  total_participants: "TOT_PARTCP_BOY_CNT",
};

// ─── Ingest ──────────────────────────────────────────────────────────

async function buildDb(year: number, db: SqliteDb) {
  const { buffer, lastModified } = await bulkDownload(sourceUrl(year));
  const entries = unzipEntries(buffer, name => name.toLowerCase().endsWith(".csv"));
  let csvBuf: Buffer | undefined;
  for (const [name, b] of entries) if (name.toLowerCase().endsWith(".csv")) { csvBuf = b; break; }
  if (!csvBuf) throw new Error("form5500: no CSV found in the archive");
  const gen = csvRecords(csvBuf.toString("utf8"));

  const header = gen.next();
  if (header.done) throw new Error("form5500: empty dataset");
  requireColumns(header.value.map(name => name.trim()), ["ACK_ID", "PLAN_NAME", "SPONSOR_DFE_NAME", "SPONS_DFE_EIN"]);
  const colIndex: Record<string, number> = {};
  header.value.forEach((name, idx) => { colIndex[name.trim()] = idx; });
  const picks = Object.entries(COLUMNS).map(([col, src]) => ({ col, idx: colIndex[src] ?? -1 }));

  const cols = Object.keys(COLUMNS);
  db.exec(`CREATE TABLE plans(${cols.map(c => `${c} TEXT`).join(", ")});`);
  const insert = db.prepare(`INSERT INTO plans(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`);

  db.exec("BEGIN");
  let count = 0;
  for (const rec of gen) {
    if (rec.length !== header.value.length) throw new Error("form5500: incomplete CSV row");
    const vals = picks.map(p => (p.idx >= 0 ? (rec[p.idx] ?? "") : ""));
    insert.run(...vals);
    count++;
  }
  db.exec("COMMIT");

  db.exec("CREATE INDEX idx_ein ON plans(ein);");
  db.exec("CREATE INDEX idx_sponsor ON plans(sponsor_name);");
  return { rowCount: count, lastModified };
}

async function ensureDb(year: number) {
  if (!Number.isSafeInteger(year) || year < 1900 || year > 9999) throw new Error("form5500: invalid plan year");
  return ensureBulkDb({
    path: join(cacheDir(), `form5500_${year}.db`),
    check: () => bulkSourceDate(sourceUrl(year)),
    build: db => buildDb(year, db),
  });
}

// ─── Public types ────────────────────────────────────────────────────

export interface PlanRow {
  ackId: string;
  planYear: string;
  planName: string;
  planNumber: string;
  sponsor: string;
  dba: string | null;
  ein: string;
  location: string | null;
  businessCode: string | null;
  planType: string;         // "pension" | "welfare" | "DFE/other"
  activeParticipants: number | null;
  totalParticipants: number | null;
}

function toRow(r: any): PlanRow {
  const pension = (r.pension_code ?? "").trim();
  const welfare = (r.welfare_code ?? "").trim();
  const planType = pension && pension !== "0" ? "pension" : welfare && welfare !== "0" ? "welfare" : "DFE/other";
  const count = (value: unknown) => {
    const raw = String(value ?? "").trim();
    const parsed = Number(raw);
    return /^\d+$/.test(raw) && Number.isSafeInteger(parsed) ? parsed : null;
  };
  return {
    ackId: r.ack_id,
    planYear: (r.tax_period ?? "").slice(0, 4),
    planName: r.plan_name,
    planNumber: r.plan_number,
    sponsor: r.sponsor_name,
    dba: r.dba_name || null,
    ein: r.ein,
    location: [r.city, r.state].filter(Boolean).join(", ") || null,
    businessCode: r.business_code || null,
    planType,
    activeParticipants: count(r.active_participants),
    totalParticipants: count(r.total_participants),
  };
}

// ─── Queries ─────────────────────────────────────────────────────────

/** Search plans by sponsor/plan name, sponsor EIN, or state. */
export async function searchPlans(params: {
  name?: string;
  ein?: string;
  state?: string;
  year?: number;
  limit?: number;
}): Promise<BulkStatus & { rows: PlanRow[]; total: number; year: number }> {
  const year = params.year ?? DEFAULT_YEAR;
  const { db, status } = await ensureDb(year);
  try {
    const where: string[] = [];
    const args: unknown[] = [];
    if (params.ein) { where.push("ein = ?"); args.push(normalizeEin(params.ein)); }
    if (params.name) { where.push("(sponsor_name LIKE ? ESCAPE '!' OR plan_name LIKE ? ESCAPE '!')"); const q = `%${literalLike(params.name.toUpperCase())}%`; args.push(q, q); }
    if (params.state) { where.push("state = ?"); args.push(params.state.toUpperCase()); }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = Number(db.prepare(`SELECT COUNT(*) n FROM plans ${clause}`).get(...args)?.n ?? 0);
    const limit = Math.min(params.limit ?? 20, 100);
    const rows = db.prepare(
      `SELECT * FROM plans ${clause} ORDER BY CAST(active_participants AS INTEGER) DESC LIMIT ?`,
    ).all(...args, limit).map(toRow);
    return { ...status, rows, total, year };
  } finally {
    db.close();
  }
}

/** All plans filed by one sponsor EIN. */
export async function getPlansByEin(ein: string, year = DEFAULT_YEAR): Promise<BulkStatus & { rows: PlanRow[]; year: number }> {
  const { db, status } = await ensureDb(year);
  try {
    const rows = db.prepare("SELECT * FROM plans WHERE ein = ? ORDER BY CAST(active_participants AS INTEGER) DESC")
      .all(normalizeEin(ein)).map(toRow);
    return { ...status, rows, year };
  } finally {
    db.close();
  }
}

/** Delete the locally-indexed Form 5500 databases, forcing a fresh download
 *  and re-index on the next query. */
export function clearCache(): void {
  let dir: string;
  try { dir = cacheDir(); } catch { return; }
  try {
    for (const f of readdirSync(dir)) {
      if (/^form5500_.*\.db(\.tmp-\d+)?$/.test(f)) rmSync(join(dir, f), { force: true });
    }
  } catch { /* nothing to clear */ }
}

/** Dataset metadata (row count, source date) for a year, building if needed. */
export async function datasetInfo(year = DEFAULT_YEAR): Promise<BulkStatus & { year: number }> {
  const { db, status } = await ensureDb(year);
  db.close();
  return { ...status, year };
}
