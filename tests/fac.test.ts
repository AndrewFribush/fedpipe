import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { csvStream } from "../src/apis/fac/csv.js";
import { getAudit, getAuditPdfLink, searchAudits } from "../src/apis/fac/sdk.js";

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
  it("shares one cold search and applies literal name, state, kind and audit year filters", async () => {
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

  it("finds the same report by primary or additional EIN without loosening exact matching", async () => {
    const requested = mockFiles({
      general: `${header}\n${reportId},REDACTED,000000001,WA,single-audit,local,2016,REDACTED\n`,
      additional_eins: additional + additional.split("\n")[1] + "\n",
    });
    expect((await searchAudits({ ein: "00-0000001" })).total).toBe(1);
    expect((await searchAudits({ ein: "12-3456780" })).rows[0].reportId).toBe(reportId);
    expect((await searchAudits({ ein: "123456781" })).total).toBe(0);
    expect(requested).toEqual(["general", "additional_eins"]);
  });

  it("loads one public report with awards, findings and its primary auditor", async () => {
    const requested = mockFiles({
      general: fixture("general"),
      federal_awards: fixture("federal_awards"),
      findings: fixture("findings"),
    });
    const audit = await getAudit(reportId, { limit: 1 });
    expect(audit?.audit.reportId).toBe(reportId);
    expect(audit?.auditor).toMatchObject({ firmName: "REDACTED" });
    expect(audit?.sections.federal_awards).toMatchObject({
      rows: [expect.objectContaining({ award_reference: expect.any(String) })],
      total: 2,
      truncated: true,
    });
    expect(audit?.sections.findings?.rows[0]).toHaveProperty("reference_number");
    expect(requested.sort()).toEqual(["federal_awards", "findings", "general"]);
    expect(getAuditPdfLink(reportId)).toBe(`https://app.fac.gov/dissemination/report/pdf/${reportId}`);
    expect(requested).toHaveLength(3);
  });

  it("loads optional tables by selection", async () => {
    const requested = mockFiles({
      general: fixture("general"),
      notes_to_sefa: `report_id,content\n${reportId},"line one\nline two"\n`,
    });
    const result = await getAudit(reportId, { sections: ["notes_to_sefa"] });
    expect(result?.sections.notes_to_sefa?.rows).toEqual([{ content: "line one\nline two" }]);
    expect(requested).toEqual(["general", "notes_to_sefa"]);
  });

  it("does not load related data for a missing audit and rejects unsafe paths without fetch", async () => {
    const requested = mockFiles({ general: fixture("general") });
    expect(() => getAuditPdfLink("../general.csv")).toThrow(/report ID/i);
    await expect(getAudit("missing")).resolves.toBeUndefined();
    expect(requested).toEqual(["general"]);
  });

  it("retries failed or schema-drifted ingest without publishing partial data", async () => {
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
