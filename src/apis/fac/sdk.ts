import { openSqlite } from "../../shared/bulk.js";
import { clearCache, ensureDataset, isReportId, normalizeEin, sections, sourceUrl } from "./store.js";
import type { AuditSection, CsvRow } from "./store.js";
import { readAuditWorkbook } from "./workbook.js";

export { clearCache, sections };
export type { AuditSection };

export interface AuditSearch {
  name?: string;
  ein?: string;
  state?: string;
  kind?: string;
  year?: number;
  limit?: number;
  offset?: number;
}

export interface Audit {
  reportId: string;
  auditeeName?: string;
  ein?: string;
  uei?: string;
  city?: string;
  state?: string;
  auditYear?: number;
  auditType?: string;
  entityType?: string;
  fiscalYearStart?: string;
  fiscalYearEnd?: string;
  acceptedDate?: string;
  totalFederalExpenditures?: number;
  publicReport?: boolean;
  dataSource?: string;
  gaapResults?: string;
  resubmissionVersion?: string;
  resubmissionStatus?: string;
}

export interface AuditOptions {
  sections?: AuditSection[];
  limit?: number;
  offset?: number;
}

function paging(limit = 25, offset = 0) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 250 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("FAC requires a limit of 1 to 250 and a nonnegative integer offset");
  }
  return { limit, offset };
}

function auditFrom(row: CsvRow, reportId: string): Audit {
  const total = row.total_amount_expended === undefined ? undefined : Number(row.total_amount_expended);
  return {
    reportId,
    auditeeName: row.auditee_name,
    ein: normalizeEin(row.auditee_ein),
    uei: row.auditee_uei,
    city: row.auditee_city,
    state: row.auditee_state,
    auditYear: /^\d{4}$/.test(row.audit_year) ? Number(row.audit_year) : undefined,
    auditType: row.audit_type,
    entityType: row.entity_type,
    fiscalYearStart: row.fy_start_date,
    fiscalYearEnd: row.fy_end_date,
    acceptedDate: row.fac_accepted_date,
    totalFederalExpenditures: Number.isSafeInteger(total) ? total : undefined,
    publicReport: row.is_public === "t" ? true : row.is_public === "f" ? false : undefined,
    dataSource: row.data_source,
    gaapResults: row.gaap_results,
    resubmissionVersion: row.resubmission_version,
    resubmissionStatus: row.resubmission_status,
  };
}

export async function searchAudits(query: AuditSearch) {
  const { limit, offset } = paging(query.limit, query.offset);
  const name = query.name?.trim().toLowerCase();
  const ein = normalizeEin(query.ein);
  const state = query.state?.trim().toUpperCase();
  const kind = query.kind?.trim().toLowerCase();
  if (query.ein !== undefined && !ein) throw new Error("FAC EIN must have nine digits, optionally with a dash after the first two");
  if (state !== undefined && !/^[A-Z]{2}$/.test(state)) throw new Error("FAC state must be a two-letter postal code");
  if (query.year !== undefined && (!Number.isInteger(query.year) || query.year < 1900 || query.year > 9999)) {
    throw new Error("FAC audit year must be a four-digit year");
  }
  if (!name && !ein && !state && !kind && query.year === undefined) throw new Error("Provide at least one FAC search filter");
  if ((name?.length ?? 0) > 250 || (kind?.length ?? 0) > 50) throw new Error("FAC search filter is too long");

  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (name) { clauses.push("instr(name, ?) > 0"); params.push(name); }
  if (state) { clauses.push("state = ?"); params.push(state); }
  if (kind) { clauses.push("(kind = ? OR entity = ?)"); params.push(kind, kind); }
  if (query.year !== undefined) { clauses.push("year = ?"); params.push(query.year); }
  if (ein) {
    clauses.push("(ein = ? OR report_id IN (SELECT report_id FROM extra.records WHERE ein = ?))");
    params.push(ein, ein);
  }

  const [path, extra] = await Promise.all([ensureDataset("general"), ein ? ensureDataset("additional_eins") : undefined]);
  const db = await openSqlite(path);
  try {
    if (extra) db.prepare("ATTACH DATABASE ? AS extra").run(extra);
    const where = `WHERE ${clauses.join(" AND ")}`;
    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM records ${where}`).get(...params);
    const hits = db.prepare(`SELECT report_id, data FROM records ${where}
      ORDER BY year DESC, accepted DESC, report_id LIMIT ? OFFSET ?`).all(...params, limit, offset);
    return {
      rows: hits.map(row => auditFrom(JSON.parse(row.data), row.report_id)),
      total: total as number,
      sourceUrls: extra ? [sourceUrl("general"), sourceUrl("additional_eins")] : [sourceUrl("general")],
    };
  } finally {
    db.close();
  }
}

export async function getAudit(reportId: string, options: AuditOptions = {}) {
  if (!isReportId(reportId)) throw new Error("Invalid FAC report ID");
  reportId = reportId.toUpperCase();
  const { limit, offset } = paging(options.limit ?? 50, options.offset);
  const requested = [...new Set(options.sections ?? ["federal_awards", "findings"])] as AuditSection[];
  for (const section of requested) if (!sections.includes(section)) throw new Error("Unknown FAC audit section");
  const workbook = await readAuditWorkbook(reportId, ["general", ...requested]);
  if (!workbook) return undefined;
  const row = workbook.rows.get("general")![0];
  const details: Partial<Record<AuditSection, { total: number; rows: CsvRow[]; offset: number; truncated: boolean; sourceUrl: string }>> = {};
  for (const section of requested) {
    const records = workbook.rows.get(section)!;
    const rows = records.slice(offset, offset + limit);
    details[section] = {
      total: records.length, rows, offset, truncated: offset + rows.length < records.length, sourceUrl: workbook.sourceUrl,
    };
  }
  return {
    audit: auditFrom(row, reportId),
    auditor: { firmName: row.auditor_firm_name, ein: normalizeEin(row.auditor_ein), city: row.auditor_city,
      state: row.auditor_state, country: row.auditor_country },
    sections: details,
    sourceUrl: workbook.sourceUrl,
  };
}

/** Constructs the official link without opening or checking the PDF. */
export function getAuditPdfLink(reportId: string): string {
  if (!isReportId(reportId)) throw new Error("Invalid FAC report ID");
  return `https://app.fac.gov/dissemination/report/pdf/${reportId.toUpperCase()}`;
}
