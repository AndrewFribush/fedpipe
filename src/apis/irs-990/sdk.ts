import { csvStream } from "../fac/csv.js";
import { parseReturn, type Form, type ReturnFacts } from "./return.js";
import { openZip, readMember } from "./zip.js";

export { formLabel } from "./return.js";
export type { Form, ReturnFacts };

const base = "https://apps.irs.gov/pub/epostcard/990/xml";
const supportedForms = new Set<string>(["990", "990EZ", "990PF"]);
const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export interface FilingQuery {
  ein: string;
  /** IRS publication index year, which can differ from the tax year. */
  indexYear?: number;
}

export interface Filing extends Required<FilingQuery> {
  objectId: string;
  form: Form;
  taxPeriod: string;
  submissionDate?: string;
  filingType?: string;
  indexedBatch?: string;
  sourceUrl: string;
}

export interface FilingDetailsQuery extends FilingQuery {
  taxPeriod?: string;
  objectId?: string;
}

export interface FilingDetails extends ReturnFacts {
  filing: Filing;
  selection: "objectId" | "newestIndexed";
  matchingFilings: number;
  actualBatch: string;
  archiveUrl: string;
}

function parameters({ ein, indexYear = new Date().getUTCFullYear() }: FilingQuery) {
  ein = ein.trim();
  if (!/^\d{2}-?\d{7}$/.test(ein)) throw new Error("IRS EIN must be nine digits with an optional dash after the first two");
  if (!Number.isInteger(indexYear) || indexYear < 2017 || indexYear > 9999) {
    throw new Error("IRS e-file publication index year must be 2017 or later");
  }
  return { ein: ein.replace("-", ""), indexYear };
}

function dateOrder(date = "") {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{1,2}):(\d{2}):(\d{2}) ([AP]M))?$/i.exec(date);
  if (!match) return date;
  const [, month, day, year, hour, minutes, seconds, meridian] = match;
  const isoDay = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  if (!hour) return isoDay;
  const hour24 = Number(hour) % 12 + (meridian.toUpperCase() === "PM" ? 12 : 0);
  return `${isoDay}T${String(hour24).padStart(2, "0")}:${minutes}:${seconds}`;
}

async function readIndex({ ein, indexYear }: Required<FilingQuery>) {
  const sourceUrl = `${base}/${indexYear}/index_${indexYear}.csv`;
  const response = await fetch(sourceUrl, { signal: AbortSignal.timeout(120_000) });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error(`IRS ${indexYear} filing index returned HTTP ${response.status}`);
  }
  const batches = new Set<string>();
  const filings = new Map<string, Filing>();
  const batchFormat = new RegExp(`^${indexYear}_TEOS_XML_(?:0[1-9]|1[0-2])[A-Z]$`);
  const required = ["EIN", "OBJECT_ID", "RETURN_TYPE", "TAX_PERIOD", "SUB_DATE", "FILING_TYPE"];
  let columns: string[] | undefined;
  let einIndex = -1, idIndex = -1, formIndex = -1, periodIndex = -1, submittedIndex = -1;
  let filingTypeIndex = -1, batchIndex = -1;
  for await (const fields of csvStream(response.body, `IRS ${indexYear} index`)) {
    if (!columns) {
      columns = fields.map(field => field.trim().toUpperCase());
      if (new Set(columns).size !== columns.length || required.some(field => !columns!.includes(field))) {
        throw new Error(`IRS ${indexYear} index CSV header is missing required or unique columns`);
      }
      [einIndex, idIndex, formIndex, periodIndex, submittedIndex, filingTypeIndex, batchIndex] =
        [...required, "XML_BATCH_ID"].map(field => columns!.indexOf(field));
      continue;
    }
    if (fields.length !== columns.length) throw new Error(`IRS ${indexYear} index CSV row does not match its header`);
    const batch = fields[batchIndex]?.trim().toUpperCase();
    if (batch && batchFormat.test(batch)) batches.add(batch);
    if (fields[einIndex].trim() !== ein) continue;

    const form = fields[formIndex].trim().toUpperCase().replace(/-/g, "");
    if (!supportedForms.has(form)) continue;
    const objectId = fields[idIndex].trim();
    const taxPeriod = fields[periodIndex].trim();
    if (!/^\d{1,25}$/.test(objectId) || !/^\d{4}(?:0[1-9]|1[0-2])$/.test(taxPeriod)) {
      throw new Error(`IRS ${indexYear} index has an invalid object ID or tax period for this EIN`);
    }
    const filing: Filing = { objectId, ein, indexYear, taxPeriod, form: form as Form, sourceUrl };
    const submitted = fields[submittedIndex].trim();
    const filingType = fields[filingTypeIndex].trim();
    if (submitted) filing.submissionDate = submitted;
    if (filingType) filing.filingType = filingType;
    if (batch && batchFormat.test(batch)) filing.indexedBatch = batch;
    const duplicate = filings.get(objectId);
    if (duplicate && (duplicate.taxPeriod !== taxPeriod || duplicate.form !== form)) {
      throw new Error(`IRS ${indexYear} index has conflicting records for object ID ${objectId}`);
    }
    if (!duplicate || (!duplicate.indexedBatch && filing.indexedBatch)) filings.set(objectId, filing);
  }
  if (!columns) throw new Error(`IRS ${indexYear} index CSV contains no header`);
  const ordered = [...filings.values()].sort((a, b) => b.taxPeriod.localeCompare(a.taxPeriod)
    || dateOrder(b.submissionDate).localeCompare(dateOrder(a.submissionDate)) || b.objectId.localeCompare(a.objectId));
  return { filings: ordered, batches };
}

/** List the selected IRS publication index's e-filed 990, 990-EZ and 990-PF returns for an EIN. */
export async function listFilings(query: FilingQuery): Promise<Filing[]> {
  return (await readIndex(parameters(query))).filings;
}

function archiveCandidates(filing: Filing, listed: Set<string>): string[] {
  if (filing.indexedBatch) {
    const stem = filing.indexedBatch.slice(0, -1);
    return [...new Set([
      filing.indexedBatch,
      ...[...listed].filter(batch => batch.startsWith(stem)).sort(),
      ...[...letters].map(letter => stem + letter),
    ])];
  }
  // Earlier indexes omit the batch column. Start with published annual or monthly
  // batch naming and use the filing identifier's processing day as a month hint.
  const year = filing.indexYear;
  if (year < 2021) {
    throw new Error(`IRS ${year} index does not identify a range-addressable ZIP batch for this filing`);
  }
  if (year <= 2022) return [..."ABCDEF"].map(letter => `${year}_TEOS_XML_01${letter}`);
  const julianDay = Number(filing.objectId.slice(4, 7));
  const date = new Date(Date.UTC(year, 0, julianDay));
  const first = Math.min(date.getUTCMonth() + 2, 12);
  const months = [...new Set([first, date.getUTCMonth() + 1, ...Array.from({ length: 12 }, (_, i) => i + 1)])];
  return [...new Set([
    ...[...listed].sort(),
    ...months.flatMap(month => [..."ABCDEF"].map(letter => `${year}_TEOS_XML_${String(month).padStart(2, "0")}${letter}`)),
  ])];
}

/**
 * Select the requested object ID or the first filing in index order after applying
 * an optional tax period. Resolve the archive and extract just the matching XML.
 */
export async function getFiling(query: FilingDetailsQuery): Promise<FilingDetails | undefined> {
  const { taxPeriod, objectId } = query;
  if (taxPeriod !== undefined && !/^\d{4}(?:0[1-9]|1[0-2])$/.test(taxPeriod)) {
    throw new Error("IRS tax period must be YYYYMM");
  }
  if (objectId !== undefined && !/^\d{1,25}$/.test(objectId)) throw new Error("IRS object ID must contain only digits");
  const { filings, batches } = await readIndex(parameters(query));
  const matches = filings.filter(filing => taxPeriod === undefined || filing.taxPeriod === taxPeriod);
  const filing = objectId === undefined ? matches[0] : matches.find(row => row.objectId === objectId);
  if (!filing) return undefined;
  const candidates = archiveCandidates(filing, batches);
  let firstArchiveError: unknown;
  for (const batch of candidates) {
    const archiveUrl = `${base}/${filing.indexYear}/${batch}.zip`;
    let archive;
    try {
      archive = await openZip(archiveUrl);
    } catch (error) {
      firstArchiveError ??= error;
      continue;
    }
    if (!archive) continue;
    const xml = await readMember(archive, filing.objectId);
    if (!xml) continue;
    const facts = parseReturn(xml, filing.form);
    if (facts.ein !== filing.ein) throw new Error("IRS filing XML EIN disagrees with the index");
    if (facts.taxPeriodEnd && facts.taxPeriodEnd.slice(0, 7).replace("-", "") !== filing.taxPeriod) {
      throw new Error("IRS filing XML tax period disagrees with the index");
    }
    return {
      ...facts,
      filing,
      selection: objectId === undefined ? "newestIndexed" : "objectId",
      matchingFilings: matches.length,
      actualBatch: batch,
      archiveUrl,
    };
  }
  if (firstArchiveError) {
    throw new Error(`IRS filing ${filing.objectId} could not be located because a candidate archive could not be checked`, {
      cause: firstArchiveError,
    });
  }
  throw new Error(`IRS index lists filing ${filing.objectId}, but its XML was missing from all ${candidates.length} candidate ZIP batches`);
}

/** This SDK streams each index and retains no persistent cache. */
export function clearCache(): void {}
