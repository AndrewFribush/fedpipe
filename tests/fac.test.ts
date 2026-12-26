import { isBuiltin } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { csvStream } from "../src/apis/fac/csv.js";
import { getAudit, getAuditPdfLink, searchAudits } from "../src/apis/fac/sdk.js";

const sqliteAvailable = isBuiltin("node:sqlite");

const reportId = "2016-06-CENSUS-0000136792";
const header = "report_id,auditee_name,auditee_ein,auditee_state,audit_type,entity_type,audit_year,auditor_firm_name";
const additional = "report_id,additional_ein\n" + reportId + ",123456780\n";

function stream(text: string, chunkSize = 5): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      offset = Math.min(bytes.length, offset + chunkSize);
    },
  });
}

function fixture(name: string) {
  return readFileSync(new URL(`./fixtures/fac/${name}.csv`, import.meta.url), "utf8");
}

function mockWorkbook(status = 200) {
  const sourceUrl = `https://app.fac.gov/dissemination/summary-report/xlsx/${reportId}`;
  const workbook = readFileSync(new URL("./fixtures/fac/report-redacted.xlsx", import.meta.url));
  const fetch = vi.fn(async (input: string) => {
    expect(input).toBe(sourceUrl);
    return new Response(status === 200 ? new Uint8Array(workbook) : null, {
      status, headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
    });
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, sourceUrl };
}

function mockFiles(files: Record<string, string>) {
  const requested: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const name = new URL(input).pathname.split("/").at(-1)!.replace(/\.csv$/, "");
    requested.push(name);
    if (!(name in files)) throw new Error(`Unexpected FAC request: ${name}`);
    return new Response(stream(files[name]));
  }));
  return requested;
}

let cache: string;
beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "fedpipe-fac-test-"));
  vi.stubEnv("XDG_CACHE_HOME", cache);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});

describe("FAC streaming CSV", () => {
  it("preserves split UTF-8, escaped quotes, commas, and embedded line endings", async () => {
    const rows = [];
    for await (const row of csvStream(stream('\ufeffa,b,c\r\n1,"é, ""ok""\r\nnext",\r\n\r\n2,plain,last', 1), "test CSV")) {
      rows.push(row);
    }
    expect(rows).toEqual([["a", "b", "c"], ["1", 'é, "ok"\r\nnext', ""], ["2", "plain", "last"]]);
  });

  it.each(['a,"unfinished', 'a,"closed"junk', 'a,un"quoted'])( "rejects broken quoting %s", async (csv) => {
    const rows = csvStream(stream(csv), "test CSV");
    await expect(rows.next()).rejects.toThrow(/CSV/i);
  });
});

describe("FAC query pipeline", () => {
  it("looks up a cold audit using only its public workbook", async () => {
    const { fetch, sourceUrl } = mockWorkbook();
    const result = await getAudit(reportId, { limit: 1 });
    expect(result).toMatchObject({
      audit: { reportId, auditYear: 2016, fiscalYearStart: "2015-07-01", fiscalYearEnd: "2016-06-30", publicReport: true },
      auditor: { firmName: "REDACTED" },
      sections: {
        federal_awards: { total: 2, truncated: true, rows: [expect.objectContaining({ award_reference: expect.any(String) })] },
        findings: { total: 1, truncated: false, rows: [expect.objectContaining({ reference_number: expect.any(String) })] },
      },
      sourceUrl,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.skipIf(!sqliteAvailable)("shares one cold search and applies literal name, state, kind and audit year filters", async () => {
    const requested = mockFiles({
      general: `${header}\n${reportId},"OFFICE %_""A""\nNORTH",000000001,WA,single-audit,non-profit,2016,REDACTED\n2024-01-GSAFAC-00000001,OFFICE ZZA SOUTH,000000002,WA,program-specific,local,2024,REDACTED\n`,
    });
    const [match, lookalike] = await Promise.all([
      searchAudits({ name: '%_"a"', state: "wa", kind: "non-profit", year: 2016 }),
      searchAudits({ name: '%_"a"', state: "WA", kind: "program-specific", year: 2024 }),
    ]);
    expect(match.rows).toMatchObject([{ reportId, auditeeName: 'OFFICE %_"A"\nNORTH', auditYear: 2016 }]);
    expect(lookalike.total).toBe(0);
    expect(requested).toEqual(["general"]);
  });

  it.skipIf(!sqliteAvailable)("finds the same report by primary or additional EIN without loosening exact matching", async () => {
    const requested = mockFiles({
      general: `${header}\n${reportId},REDACTED,000000001,WA,single-audit,local,2016,REDACTED\n`,
      additional_eins: additional + additional.split("\n")[1] + "\n",
    });
    expect((await searchAudits({ ein: "00-0000001" })).total).toBe(1);
    expect((await searchAudits({ ein: "12-3456780" })).rows[0].reportId).toBe(reportId);
    expect((await searchAudits({ ein: "123456781" })).total).toBe(0);
    expect(requested).toEqual(["general", "additional_eins"]);
  });

  it("paginates each workbook sheet independently and keeps the official PDF link", async () => {
    const { fetch } = mockWorkbook();
    const audit = await getAudit(reportId, { offset: 1, limit: 1 });
    expect(audit?.sections.federal_awards).toMatchObject({
      rows: [expect.objectContaining({ award_reference: expect.any(String) })],
      total: 2,
      offset: 1,
      truncated: false,
    });
    expect(audit?.sections.findings).toMatchObject({ rows: [], total: 1, offset: 1, truncated: false });
    expect(getAuditPdfLink(reportId)).toBe(`https://app.fac.gov/dissemination/report/pdf/${reportId}`);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("loads optional tables by selection", async () => {
    const { fetch } = mockWorkbook();
    const result = await getAudit(reportId, { sections: ["notes_to_sefa"] });
    expect(result?.sections.notes_to_sefa?.rows).toEqual([{ content: "REDACTED" }]);
    expect(Object.keys(result!.sections)).toEqual(["notes_to_sefa"]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("reports a missing workbook and rejects unsafe paths without fetching them", async () => {
    const { fetch } = mockWorkbook(404);
    expect(() => getAuditPdfLink("../general.csv")).toThrow(/report ID/i);
    await expect(getAudit("../general.csv")).rejects.toThrow(/report ID/i);
    await expect(getAudit(reportId)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("rejects service failures and a workbook that identifies a different audit", async () => {
    mockWorkbook(503);
    await expect(getAudit(reportId)).rejects.toThrow(/HTTP 503/);
    const workbook = readFileSync(new URL("./fixtures/fac/report-redacted.xlsx", import.meta.url));
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array(workbook), {
      headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
    }));
    await expect(getAudit("2016-06-CENSUS-9999999999")).rejects.toThrow(/different report ID/);
  });

  it.skipIf(!sqliteAvailable)("retries failed or schema-drifted ingest without publishing partial data", async () => {
    const files = { general: `${header}\n${reportId},REDACTED,000000001,WA,single-audit,local,2016,REDACTED\nunfinished` };
    const requested = mockFiles(files);
    await expect(searchAudits({ year: 2016 })).rejects.toThrow(/general.*row/i);
    files.general = "report_id,auditee_name\nmissing,REDACTED\n";
    await expect(searchAudits({ year: 2016 })).rejects.toThrow(/general.*header/i);
    files.general = fixture("general");
    await expect(searchAudits({ year: 2016 })).resolves.toMatchObject({ rows: [expect.objectContaining({ reportId })] });
    expect(requested).toEqual(["general", "general", "general"]);
  });
});
