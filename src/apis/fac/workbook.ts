import { XMLParser } from "fast-xml-parser";
import { unzipEntries } from "../../shared/bulk.js";
import { discardBody, fetchPublic, readBody } from "../../shared/http.js";
import { excluded, generalFields, required, type CsvRow, type Dataset } from "./store.js";

const origin = "https://app.fac.gov";
const allowedOrigins = new Set([origin]);
const workbookType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const sheetNames: Record<Dataset, string> = {
  general: "general",
  federal_awards: "federalaward",
  findings: "finding",
  findings_text: "findingtext",
  corrective_action_plans: "captext",
  notes_to_sefa: "note",
  passthrough: "passthrough",
  additional_eins: "additionalein",
  additional_ueis: "additionaluei",
  secondary_auditors: "secondaryauditor",
};
const dateFields = new Set(["fy_start_date", "fy_end_date", "fac_accepted_date"]);
const repeatedTags = new Set(["sheet", "Relationship", "row", "c", "si", "r"]);
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: false,
  isArray: tag => repeatedTags.has(tag),
});

type TextRun = { t?: string | { "#text"?: string } };
type Cell = { "@_r": string; "@_t"?: string; v?: string; is?: TextRun & { r?: TextRun[] }; f?: unknown };
type WorksheetRow = { c?: Cell[] };
type Sheet = { "@_name": string; "@_id": string };
type Relationship = { "@_Id": string; "@_Target": string; "@_Type": string };

function text(run: TextRun): string {
  return typeof run.t === "string" ? run.t : run.t?.["#text"] ?? "";
}

function richText(item: TextRun & { r?: TextRun[] }): string {
  return item.r ? item.r.map(text).join("") : text(item);
}

function column(cell: Cell): string {
  const match = /^([A-Z]{1,3})[1-9][0-9]*$/.exec(cell["@_r"]);
  if (!match) throw new Error("FAC workbook has an invalid cell reference");
  return match[1];
}

function cellText(cell: Cell, strings: string[], field?: string): string {
  const type = cell["@_t"];
  const value = cell.v ?? "";
  if (cell.f !== undefined || type === "e") throw new Error("FAC workbook contains an unexpected formula or cell error");
  if (type === "inlineStr") return cell.is ? richText(cell.is) : "";
  if (type === "s") {
    const index = /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Object.hasOwn(strings, index)) throw new Error("FAC workbook has an invalid shared string reference");
    return strings[index];
  }
  if (type === "b") {
    if (value === "1") return "t";
    if (value === "0") return "f";
    throw new Error("FAC workbook has an invalid boolean");
  }
  if (field && dateFields.has(field) && (type === "n" || !type) && value) {
    const serial = Number(value);
    if (!/^[0-9]+(?:\.[0-9]+)?$/.test(value) || serial <= 60 || serial >= 2_958_466) {
      throw new Error("FAC workbook has an invalid date");
    }
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000).toISOString().slice(0, 10);
  }
  return value;
}

function parseSheet(rows: WorksheetRow[], dataset: Dataset, reportId: string, strings: string[]): CsvRow[] {
  const columns = new Map((rows[0]?.c ?? []).map(cell => [column(cell), cellText(cell, strings)]));
  const fields = new Set(columns.values());
  if (fields.size !== columns.size || columns.size !== rows[0]?.c?.length ||
      ["report_id", ...required[dataset]].some(field => !fields.has(field))) {
    throw new Error(`FAC workbook ${dataset} sheet has missing or duplicate columns`);
  }
  return rows.slice(1).map(row => {
    const record: CsvRow = Object.create(null);
    const seen = new Set<string>();
    for (const cell of row.c ?? []) {
      const ref = column(cell);
      const field = columns.get(ref);
      if (!field || seen.has(ref)) throw new Error(`FAC workbook ${dataset} sheet has an invalid row`);
      seen.add(ref);
      if (field !== "report_id" && (dataset === "general" ? !generalFields.includes(field) : excluded.has(field) || field === "id")) continue;
      const value = cellText(cell, strings, field);
      if (value !== "") record[field] = value;
    }
    if (record.report_id !== reportId) throw new Error(`FAC workbook ${dataset} sheet contains a different report ID`);
    delete record.report_id;
    return record;
  });
}

export async function readAuditWorkbook(reportId: string, datasets: readonly Dataset[]) {
  const sourceUrl = `${origin}/dissemination/summary-report/xlsx/${reportId}`;
  const signal = AbortSignal.timeout(90_000);
  const response = await fetchPublic(sourceUrl, { headers: { Accept: workbookType } }, signal, allowedOrigins);
  if (response.status !== 200) {
    discardBody(response);
    if (response.status === 404) return undefined;
    throw new Error(`FAC summary workbook returned HTTP ${response.status}`);
  }
  if (response.headers.get("content-type")?.split(";")[0] !== workbookType) {
    discardBody(response);
    throw new Error("FAC summary response is not an XLSX workbook");
  }
  const zipped = await readBody(response, 32 * 1024 * 1024, signal);
  const entries = unzipEntries(zipped, name => /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(name), 128 * 1024 * 1024);
  function xml(path: string) {
    const raw = entries.get(path)?.toString("utf8");
    if (!raw || /<!DOCTYPE|<!ENTITY/i.test(raw)) throw new Error("FAC workbook has missing or invalid XML");
    return xmlParser.parse(raw, true);
  }

  const workbook = xml("xl/workbook.xml").workbook;
  if (["1", "true"].includes(workbook?.workbookPr?.["@_date1904"])) {
    throw new Error("FAC workbook switched its date system");
  }
  const sheets: Sheet[] = workbook?.sheets?.sheet ?? [];
  const relationships: Relationship[] = xml("xl/_rels/workbook.xml.rels").Relationships?.Relationship ?? [];
  const strings: string[] = entries.has("xl/sharedStrings.xml")
    ? (xml("xl/sharedStrings.xml").sst?.si ?? []).map(richText)
    : [];
  const rows = new Map<Dataset, CsvRow[]>();
  for (const dataset of datasets) {
    const matches = sheets.filter(sheet => sheet["@_name"] === sheetNames[dataset]);
    const links = relationships.filter(link => link["@_Id"] === matches[0]?.["@_id"] &&
      link["@_Type"]?.endsWith("/worksheet"));
    const target = /^(?:\/xl\/)?(worksheets\/sheet\d+\.xml)$/.exec(links[0]?.["@_Target"] ?? "");
    if (matches.length !== 1 || links.length !== 1 || !target) {
      throw new Error(`FAC workbook lacks a unique ${dataset} sheet`);
    }
    const records = parseSheet(xml(`xl/${target[1]}`).worksheet?.sheetData?.row ?? [], dataset, reportId, strings);
    if (dataset === "general" && records.length !== 1) throw new Error("FAC workbook must contain exactly one audit");
    rows.set(dataset, records);
  }
  return { sourceUrl, rows };
}
