import { existsSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { bulkCacheDir, openSqlite } from "../../shared/bulk.js";
import { csvStream } from "./csv.js";

export const sections = [
  "federal_awards", "findings", "findings_text", "corrective_action_plans", "notes_to_sefa",
  "passthrough", "additional_eins", "additional_ueis", "secondary_auditors",
] as const;
export type AuditSection = typeof sections[number];
export type Dataset = "general" | AuditSection;
export type CsvRow = Record<string, string>;

export const required: Record<Dataset, string[]> = {
  general: ["auditee_name", "auditee_ein", "auditee_state", "audit_year", "audit_type", "entity_type", "auditor_firm_name"],
  federal_awards: ["award_reference", "amount_expended", "federal_program_name"],
  findings: ["reference_number", "award_reference"],
  findings_text: ["finding_ref_number", "finding_text"],
  corrective_action_plans: ["finding_ref_number", "planned_action"],
  notes_to_sefa: ["content"],
  passthrough: ["award_reference", "passthrough_name"],
  additional_eins: ["additional_ein"],
  additional_ueis: ["additional_uei"],
  secondary_auditors: ["auditor_name", "auditor_ein"],
};
export const excluded = new Set(["report_id", "auditee_uei", "audit_year", "fac_accepted_date",
  "contact_name", "contact_email", "contact_phone", "contact_title", "address_street",
  "address_zipcode"]);
export const generalFields = [
  ...required.general, "auditee_uei", "auditee_city", "fy_start_date", "fy_end_date",
  "fac_accepted_date", "total_amount_expended", "is_public", "data_source",
  "auditor_ein", "auditor_city", "auditor_state", "auditor_country", "gaap_results",
  "is_low_risk_auditee", "resubmission_version", "resubmission_status",
];

const base = "https://app.fac.gov/dissemination/public-data/gsa/full";
export const sourceUrl = (name: Dataset) => `${base}/${name}.csv`;
const maxAgeMs = 24 * 60 * 60 * 1000;
const imports = new Map<string, Promise<void>>();
const invalidated = new Set<string>();

function datasetPath(name: Dataset) {
  return join(bulkCacheDir("fac"), `v1-${name}.sqlite`);
}

export function normalizeEin(value: string | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw || !/^(?:\d{9}|\d{2}-\d{7})$/.test(raw)) return undefined;
  return raw.replace("-", "");
}

async function build(name: Dataset, path: string): Promise<void> {
  const folder = mkdtempSync(join(dirname(path), ".import-"));
  const file = join(folder, "data.sqlite");
  try {
    const db = await openSqlite(file);
    try {
      const url = sourceUrl(name);
      const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(900_000) });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error(`FAC ${name} CSV returned HTTP ${response.status}`);
      }
      const general = name === "general";
      const extraColumns = general ? ", name TEXT, state TEXT, kind TEXT, entity TEXT, year INTEGER, accepted TEXT" : "";
      db.exec(`
        PRAGMA journal_mode = OFF;
        PRAGMA synchronous = OFF;
        CREATE TABLE records (report_id TEXT NOT NULL, ein TEXT, data TEXT NOT NULL${extraColumns});
        BEGIN;
      `);
      const placeholders = general ? "?, ?, ?, ?, ?, ?, ?, ?, ?" : "?, ?, ?";
      const insert = db.prepare(`INSERT INTO records VALUES (${placeholders})`);
      let columns: string[] | undefined;
      let selected: [string, number][] = [];
      let count = 0;
      for await (const values of csvStream(response.body, `FAC ${name}`)) {
        if (!columns) {
          columns = values;
          const expected = ["report_id", ...required[name]];
          if (new Set(columns).size !== columns.length || expected.some(field => !columns!.includes(field))) {
            throw new Error(`FAC ${name} CSV header is missing required or unique columns`);
          }
          selected = columns.flatMap((field, index) => (
            (general ? generalFields.includes(field) : !excluded.has(field)) ? [[field, index] as [string, number]] : []
          ));
          continue;
        }
        count++;
        const reportId = values[columns.indexOf("report_id")];
        if (values.length !== columns.length || !reportId || !isReportId(reportId)) {
          throw new Error(`FAC ${name} CSV row ${count + 1} has invalid columns or report ID`);
        }
        const data: CsvRow = Object.create(null);
        for (const [field, index] of selected) {
          if (values[index] !== "") data[field] = values[index];
        }
        const ein = normalizeEin(general ? data.auditee_ein : data.additional_ein) ?? null;
        const valuesToInsert: (string | number | null)[] = [reportId, ein, JSON.stringify(data)];
        if (general) {
          valuesToInsert.push(data.auditee_name?.toLowerCase() ?? null, data.auditee_state ?? null, data.audit_type ?? null,
            data.entity_type ?? null, /^\d{4}$/.test(data.audit_year) ? Number(data.audit_year) : null,
            data.fac_accepted_date ?? null);
        }
        insert.run(...valuesToInsert);
      }
      if (!columns || (general && !count)) throw new Error(`FAC ${name} CSV contains no ${columns ? "audit rows" : "header"}`);
      db.exec(general
        ? `CREATE UNIQUE INDEX by_report ON records (report_id);
           CREATE INDEX by_ein ON records (ein);
           CREATE INDEX by_year ON records (year DESC, accepted DESC, report_id);
           CREATE INDEX by_state ON records (state, year DESC, accepted DESC, report_id);`
        : `CREATE INDEX by_report ON records (report_id);
           ${name === "additional_eins" ? "CREATE INDEX by_ein ON records (ein, report_id);" : ""}`);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    if (invalidated.has(path)) throw new Error(`FAC ${name} cache was cleared during import; retry the request`);
    renameSync(file, path);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export function isReportId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value);
}

export async function ensureDataset(name: Dataset): Promise<string> {
  const path = datasetPath(name);
  if (existsSync(path) && Date.now() - statSync(path).mtimeMs < maxAgeMs) return path;
  let pending = imports.get(path);
  if (!pending) {
    pending = build(name, path).finally(() => {
      imports.delete(path);
      invalidated.delete(path);
    });
    imports.set(path, pending);
  }
  await pending;
  return path;
}

export function clearCache(): void {
  for (const name of ["general", ...sections] as const) {
    const path = datasetPath(name);
    if (imports.has(path)) invalidated.add(path);
    rmSync(path, { force: true });
  }
}
