/**
 * IRS Exempt Organizations Business Master File (EO BMF) SDK — bulk-ingest
 * client for the IRS registry of every U.S. tax-exempt organization.
 *
 * Bulk-ingest module (see shared/bulk.ts): the IRS publishes the EO BMF as
 * plain CSV files (one per region), refreshed monthly, with no query API. This
 * downloads the files once, indexes them into a local SQLite DB, and serves
 * fast local queries. Requires Node >= 22.13. No API key.
 *
 * This is the *registry* — all ~1.8M recognized exempt orgs, whether or not
 * they file a Form 990 — complementing the `nonprofits` module (ProPublica's
 * detailed 990 financials for the filers).
 *
 * Source: {@link https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf}
 */

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bulkCacheDir, bulkDownload, bulkSourceDate, ensureBulkDb, literalLike, csvRecords, requireColumns, normalizeEin, type BulkStatus, type SqliteDb } from "../../shared/bulk.js";

// The six regional CSV extracts (headers identical across all of them).
const FILES = ["eo1", "eo2", "eo3", "eo4", "eo_pr", "eo_xx"];
const fileUrl = (f: string) => `https://www.irs.gov/pub/irs-soi/${f}.csv`;

/** Slim columns kept from the ~28-column extract, mapped by header name. */
const COLUMNS: Record<string, string> = {
  ein: "EIN",
  name: "NAME",
  street: "STREET",
  city: "CITY",
  state: "STATE",
  zip: "ZIP",
  subsection: "SUBSECTION",
  classification: "CLASSIFICATION",
  ruling: "RULING",
  foundation: "FOUNDATION",
  status: "STATUS",
  tax_period: "TAX_PERIOD",
  asset_amt: "ASSET_AMT",
  income_amt: "INCOME_AMT",
  revenue_amt: "REVENUE_AMT",
  ntee_cd: "NTEE_CD",
};

/** IRS subsection codes → 501(c)(x) description (the common ones). */
export const SUBSECTION: Record<string, string> = {
  "03": "501(c)(3) charitable/religious/educational",
  "04": "501(c)(4) social welfare",
  "05": "501(c)(5) labor/agricultural",
  "06": "501(c)(6) business league/trade",
  "07": "501(c)(7) social/recreational club",
  "08": "501(c)(8) fraternal beneficiary",
  "10": "501(c)(10) fraternal",
  "19": "501(c)(19) veterans org",
  "92": "401(a) / other",
};

const subsectionLabel = (code: string) => SUBSECTION[code?.padStart(2, "0")] ?? (code ? `501(c)(${Number(code)})` : "unknown");

const cacheDir = () => bulkCacheDir("exempt-orgs");
const dbFile = () => join(cacheDir(), "eo_bmf.db");
const failedSources = new Map<string, string>();

export interface ExemptOrgDatasetStatus extends BulkStatus {
  failedSource?: string;
}

// ─── Ingest ──────────────────────────────────────────────────────────

async function buildDb(db: SqliteDb, path: string) {
  const cols = Object.keys(COLUMNS);
  db.exec(`CREATE TABLE orgs(${cols.map(c => `${c} TEXT`).join(", ")});`);
  const insert = db.prepare(`INSERT INTO orgs(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`);

  let count = 0;
  let lastModified = "";
  db.exec("BEGIN");
  for (const file of FILES) {
    try {
      const download = await bulkDownload(fileUrl(file));
      if (file === FILES[0]) lastModified = download.lastModified;
      const records = csvRecords(download.buffer.toString("utf8"));
      const header = records.next().value as string[] | undefined;
      requireColumns(header?.map(name => name.trim()), ["EIN", "NAME", "STATE"]);
      const indices = Object.fromEntries(header!.map((name, i) => [name.trim(), i]));
      const picks = Object.values(COLUMNS).map(column => indices[column] ?? -1);
      const before = count;
      for (const row of records) {
        if (row.length !== header!.length || !/^\d{9}$/.test(row[indices.EIN].trim())) {
          throw new Error("Unexpected IRS CSV row");
        }
        insert.run(...picks.map(i => i < 0 ? "" : row[i].trim()));
        count++;
      }
      if (count === before) throw new Error("IRS CSV contains no organization records");
    } catch (cause) {
      const source = `${file}.csv`;
      failedSources.set(path, source);
      throw new Error(`IRS EO BMF failed to load ${source}.`, { cause });
    }
  }
  db.exec("COMMIT");
  db.exec("CREATE INDEX idx_ein ON orgs(ein);");
  db.exec("CREATE INDEX idx_name ON orgs(name);");
  return { rowCount: count, lastModified };
}

async function ensureDb() {
  const path = dbFile();
  const { db, status } = await ensureBulkDb({
    path,
    check: async () => {
      try {
        return await bulkSourceDate(fileUrl(FILES[0]));
      } catch (cause) {
        failedSources.set(path, `${FILES[0]}.csv`);
        throw new Error(`IRS EO BMF failed to check ${FILES[0]}.csv.`, { cause });
      }
    },
    build: db => buildDb(db, path),
  });
  if (!status.stale) failedSources.delete(path);
  const failedSource = status.stale ? failedSources.get(path) : undefined;
  return { db, status: { ...status, ...(failedSource ? { failedSource } : {}) } };
}

// ─── Types ───────────────────────────────────────────────────────────

export interface ExemptOrg {
  ein: string;
  name: string;
  location: string | null;
  subsection: string;
  rulingYear: string | null;
  status: string;
  nteeCode: string | null;
  assets: number | null;
  income: number | null;
  revenue: number | null;
  taxPeriod: string | null;
}

function toOrg(r: any): ExemptOrg {
  const num = (v: unknown) => {
    const n = Number(v);
    return v != null && Number.isFinite(n) && String(v).trim() !== "" ? n : null;
  };
  const taxPeriod = /^(\d{4})(0[1-9]|1[0-2])$/.exec(r.tax_period ?? "");
  return {
    ein: r.ein,
    name: r.name,
    location: [r.city, r.state].filter(Boolean).join(", ") || null,
    subsection: subsectionLabel(r.subsection),
    rulingYear: r.ruling ? String(r.ruling).slice(0, 4) : null,
    status: r.status,
    nteeCode: r.ntee_cd || null,
    assets: num(r.asset_amt),
    income: num(r.income_amt),
    revenue: num(r.revenue_amt),
    taxPeriod: taxPeriod ? `${taxPeriod[1]}-${taxPeriod[2]}` : null,
  };
}

// ─── Queries ─────────────────────────────────────────────────────────

/** Search exempt orgs by name, with optional state / subsection / NTEE prefix. */
export async function searchOrgs(params: {
  name?: string;
  state?: string;
  subsection?: string;
  nteePrefix?: string;
  ein?: string;
  limit?: number;
}): Promise<ExemptOrgDatasetStatus & { rows: ExemptOrg[]; total: number }> {
  const { db, status } = await ensureDb();
  try {
    const where: string[] = [];
    const args: unknown[] = [];
    if (params.ein) { where.push("ein = ?"); args.push(normalizeEin(params.ein)); }
    if (params.name) { where.push("name LIKE ? ESCAPE '!'"); args.push(`%${literalLike(params.name.toUpperCase())}%`); }
    if (params.state) { where.push("state = ?"); args.push(params.state.toUpperCase()); }
    if (params.subsection) { where.push("subsection = ?"); args.push(params.subsection.padStart(2, "0")); }
    if (params.nteePrefix) { where.push("ntee_cd LIKE ? ESCAPE '!'"); args.push(`${literalLike(params.nteePrefix.toUpperCase())}%`); }
    if (!where.length) return { ...status, rows: [], total: 0 };
    const clause = `WHERE ${where.join(" AND ")}`;
    const total = Number(db.prepare(`SELECT COUNT(*) n FROM orgs ${clause}`).get(...args)?.n ?? 0);
    const limit = Math.min(params.limit ?? 20, 100);
    const rows = db.prepare(`SELECT * FROM orgs ${clause} ORDER BY CAST(revenue_amt AS INTEGER) DESC LIMIT ?`).all(...args, limit).map(toOrg);
    return { ...status, rows, total };
  } finally {
    db.close();
  }
}

/** Look up one organization by EIN. */
export async function getOrg(ein: string): Promise<(ExemptOrg & ExemptOrgDatasetStatus) | null> {
  const { data, status } = await findOrg(ein);
  return data ? { ...data, ...status } : null;
}

export async function findOrg(ein: string): Promise<{ data: ExemptOrg | null; status: ExemptOrgDatasetStatus }> {
  const { db, status } = await ensureDb();
  try {
    const row = db.prepare("SELECT * FROM orgs WHERE ein = ?").get(normalizeEin(ein));
    return { data: row ? toOrg(row) : null, status };
  } finally {
    db.close();
  }
}

/** Dataset status. */
export async function datasetInfo(): Promise<ExemptOrgDatasetStatus> {
  const { db, status } = await ensureDb();
  db.close();
  return status;
}

/** Delete the local EO BMF database, forcing a fresh download next query. */
export function clearCache(): void {
  let dir: string;
  try { dir = cacheDir(); } catch { return; }
  failedSources.delete(join(dir, "eo_bmf.db"));
  try {
    for (const f of readdirSync(dir)) if (/^eo_bmf\.db(\.tmp-\d+)?$/.test(f)) rmSync(join(dir, f), { force: true });
  } catch { /* nothing to clear */ }
}
