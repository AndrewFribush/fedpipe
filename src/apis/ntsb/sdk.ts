/**
 * NTSB Aviation Accident Database SDK — bulk-ingest client for the NTSB's
 * civil aviation accident/incident record (CAROL "avall" dataset).
 *
 * Bulk-ingest module (see shared/bulk.ts): NTSB publishes the data as a
 * Microsoft Access database inside a ZIP, with no public query API (an official
 * Enterprise API is slated for 2027). This downloads the ~96MB ZIP once,
 * reads the .mdb with the pure-JS `mdb-reader` (no native build), joins the
 * events and aircraft tables, and indexes them into a local SQLite DB.
 * Requires Node >= 22.13. No API key.
 *
 * The `avall` file covers 2008-present; the NTSB's Pre2008/PRE1982 archives
 * (same format) extend it and could be added later.
 *
 * Source: {@link https://data.ntsb.gov/avdata}
 */

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import MDBReader from "mdb-reader";
import { bulkCacheDir, bulkDownload, bulkSourceDate, ensureBulkDb, literalLike, unzipEntries, type BulkStatus, type SqliteDb } from "../../shared/bulk.js";

const URL = "https://data.ntsb.gov/avdata/FileDirectory/DownloadFile?fileID=C%3A%5Cavdata%5Cavall.zip";
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36",
  "Accept": "*/*",
};

const INJURY_LABEL: Record<string, string> = { FATL: "fatal", SERS: "serious", MINR: "minor", NONE: "none" };
const DAMAGE_LABEL: Record<string, string> = { DEST: "destroyed", SUBS: "substantial", MINR: "minor", NONE: "none" };

/** Rebuild after this many days when the source sends no Last-Modified. */
const STALE_DAYS = 21;

/**
 * Normalize an aircraft registration. NTSB includes foreign aircraft, so only
 * U.S. registrations (which start with a digit, or N+digit) get the "N"
 * prefix — a foreign reg like "PP-MFS" or "G-ABCD" keeps its own.
 */
function normReg(raw: unknown): string {
  const r = String(raw ?? "").trim().toUpperCase();
  if (!r) return "";
  return /^N?\d/.test(r) ? "N" + r.replace(/^N/, "") : r;
}

const cacheDir = () => bulkCacheDir("ntsb");
// Older indexes stored missing injury counts as zero. Rebuild from the source
// so recorded zeros remain distinguishable from missing values.
const dbFile = () => join(cacheDir(), "accidents-v2.db");

// ─── Ingest ──────────────────────────────────────────────────────────

async function buildDb(db: SqliteDb) {
  const { buffer, lastModified } = await bulkDownload(URL, { headers: HEADERS });
  const entries = unzipEntries(buffer, name => name.toLowerCase().endsWith(".mdb"));
  let mdb: Buffer | undefined;
  for (const [name, b] of entries) if (name.toLowerCase().endsWith(".mdb")) { mdb = b; break; }
  if (!mdb) throw new Error("ntsb: no .mdb found in the archive");

  const reader = new MDBReader(mdb);
  // events: one per accident/incident. Index by ev_id for the aircraft join.
  const events = new Map<string, Record<string, any>>();
  for (const e of reader.getTable("events").getData()) events.set(String(e.ev_id), e);

  db.exec(`CREATE TABLE accidents(
    ev_id TEXT, ntsb_no TEXT, date TEXT, year TEXT, type TEXT,
    city TEXT, state TEXT, country TEXT, injury_level TEXT,
    fatalities INTEGER, total_aboard INTEGER,
    n_number TEXT, make TEXT, model TEXT, category TEXT, damage TEXT, far_part TEXT
  );`);
  const insert = db.prepare(`INSERT INTO accidents(
    ev_id,ntsb_no,date,year,type,city,state,country,injury_level,fatalities,total_aboard,
    n_number,make,model,category,damage,far_part) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

  const asDate = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d).slice(0, 10) : "");
  const num = (value: unknown) => {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };

  db.exec("BEGIN");
  let count = 0;
  for (const a of reader.getTable("aircraft").getData()) {
    const e = events.get(String(a.ev_id));
    if (!e) continue;
    insert.run(
      String(a.ev_id),
      e.ntsb_no ?? "",
      asDate(e.ev_date),
      e.ev_year != null ? String(e.ev_year) : "",
      e.ev_type === "ACC" ? "accident" : e.ev_type === "INC" ? "incident" : String(e.ev_type ?? ""),
      e.ev_city ?? "",
      e.ev_state ?? "",
      e.ev_country ?? "",
      INJURY_LABEL[String(e.ev_highest_injury ?? "")] ?? String(e.ev_highest_injury ?? ""),
      num(e.inj_tot_f),
      num(e.inj_tot_t),
      normReg(a.regis_no),
      String(a.acft_make ?? "").trim(),
      String(a.acft_model ?? "").trim(),
      String(a.acft_category ?? "").trim(),
      DAMAGE_LABEL[String(a.damage ?? "")] ?? String(a.damage ?? ""),
      String(a.far_part ?? "").trim(),
    );
    count++;
  }
  db.exec("COMMIT");
  db.exec("CREATE INDEX idx_n ON accidents(n_number);");
  db.exec("CREATE INDEX idx_make ON accidents(make);");
  db.exec("CREATE INDEX idx_event ON accidents(ev_id);");
  return { rowCount: count, lastModified };
}

async function ensureDb() {
  return ensureBulkDb({
    path: dbFile(),
    check: () => bulkSourceDate(URL, { headers: { ...HEADERS, Range: "bytes=0-0" } }),
    build: buildDb,
    maxAgeMs: STALE_DAYS * 86_400_000,
  });
}

// ─── Types ───────────────────────────────────────────────────────────

export interface Accident {
  ntsbNo: string;
  eventId: string;
  date: string;
  type: string;
  location: string | null;
  injuryLevel: string;
  fatalities: number | null;
  totalAboard: number | null;
  nNumber: string | null;
  make: string;
  model: string;
  category: string | null;
  damage: string;
  farPart: string | null;
}

export type AccidentAircraft = Pick<Accident, "nNumber" | "make" | "model" | "category" | "damage" | "farPart">;

/** Event with the aircraft that matched the query. Top-level aircraft fields
 * describe the first matched aircraft for compatibility with existing callers.
 */
export interface AccidentEvent extends Accident {
  matchedAircraft: AccidentAircraft[];
}

function toAccident(r: any): Accident {
  return {
    ntsbNo: r.ntsb_no,
    eventId: r.ev_id,
    date: r.date,
    type: r.type,
    location: [r.city, r.state, r.country && r.country !== "USA" ? r.country : ""].filter(Boolean).join(", ") || null,
    injuryLevel: r.injury_level,
    fatalities: r.fatalities,
    totalAboard: r.total_aboard,
    nNumber: r.n_number || null,
    make: r.make,
    model: r.model,
    category: r.category || null,
    damage: r.damage,
    farPart: r.far_part || null,
  };
}

// ─── Queries ─────────────────────────────────────────────────────────

/** All NTSB accidents/incidents for one aircraft by N-number. */
export async function accidentsByNNumber(nNumber: string): Promise<Accident[] & { status: BulkStatus }> {
  const { data, status } = await findAccidentsByNNumber(nNumber);
  return Object.defineProperty(data, "status", { value: status }) as Accident[] & { status: BulkStatus };
}

export async function findAccidentsByNNumber(nNumber: string): Promise<{ data: Accident[]; status: BulkStatus }> {
  const norm = normReg(nNumber);
  const { db, status } = await ensureDb();
  try {
    return { data: db.prepare("SELECT * FROM accidents WHERE n_number = ? ORDER BY date DESC").all(norm).map(toAccident), status };
  } finally {
    db.close();
  }
}

/** Search accidents by make/model, state, year, or minimum severity. */
export async function searchAccidents(params: {
  make?: string;
  model?: string;
  state?: string;
  year?: number;
  fatalOnly?: boolean;
  limit?: number;
  offset?: number;
}): Promise<BulkStatus & { rows: AccidentEvent[]; total: number }> {
  const { db, status } = await ensureDb();
  try {
    const where: string[] = [];
    const args: unknown[] = [];
    if (params.make) { where.push("make LIKE ? ESCAPE '!'"); args.push(`%${literalLike(params.make.toUpperCase())}%`); }
    if (params.model) { where.push("model LIKE ? ESCAPE '!'"); args.push(`%${literalLike(params.model.toUpperCase())}%`); }
    if (params.state) { where.push("state = ?"); args.push(params.state.toUpperCase()); }
    if (params.year) { where.push("year = ?"); args.push(String(params.year)); }
    if (params.fatalOnly) where.push("injury_level = 'fatal'");
    if (!where.length) return { ...status, rows: [], total: 0 };
    const clause = `WHERE ${where.join(" AND ")}`;
    const total = Number(db.prepare(`SELECT COUNT(DISTINCT ev_id) n FROM accidents ${clause}`).get(...args)?.n ?? 0);
    const limit = Math.min(params.limit ?? 20, 100);
    const offset = params.offset ?? 0;
    const matchedRows = db.prepare(`
      WITH matched AS MATERIALIZED (SELECT rowid AS aircraft_row_id, * FROM accidents ${clause}),
      page AS (
        SELECT ev_id, MAX(date) AS event_date FROM matched
        GROUP BY ev_id ORDER BY event_date DESC, ev_id LIMIT ? OFFSET ?
      )
      SELECT matched.* FROM page JOIN matched USING (ev_id)
      ORDER BY page.event_date DESC, page.ev_id, matched.aircraft_row_id
    `).all(...args, limit, offset);
    const events = new Map<string, AccidentEvent>();
    for (const row of matchedRows) {
      const accident = toAccident(row);
      let event = events.get(accident.eventId);
      if (!event) {
        event = { ...accident, matchedAircraft: [] };
        events.set(accident.eventId, event);
      }
      const { nNumber, make, model, category, damage, farPart } = accident;
      event.matchedAircraft.push({ nNumber, make, model, category, damage, farPart });
    }
    const rows = [...events.values()];
    return { ...status, rows, total };
  } finally {
    db.close();
  }
}

/** Dataset status. */
export async function datasetInfo(): Promise<BulkStatus> {
  const { db, status } = await ensureDb();
  db.close();
  return status;
}

/** Delete the local NTSB database, forcing a fresh download next query. */
export function clearCache(): void {
  let dir: string;
  try { dir = cacheDir(); } catch { return; }
  try {
    for (const f of readdirSync(dir)) if (/^accidents(?:-v2)?\.db(\.tmp-\d+)?$/.test(f)) rmSync(join(dir, f), { force: true });
  } catch { /* nothing to clear */ }
}
