# Federal Audit Clearinghouse

FAC publishes CSV tables and individual summary workbooks for audits of entities that receive federal awards. Audit search requires Node.js 22.13 or later for SQLite.

| MCP tool | SDK function | What it returns |
| --- | --- | --- |
| `fac_search_audits` | `searchAudits` | Audits matching a literal auditee name substring, primary or additional EIN, state, kind, or audit year. Filters combine with AND. |
| `fac_get_audit` | `getAudit` | An audit by report ID, its primary auditor, and pages of award and structured finding rows. |
| `fac_audit_pdf_link` | `getAuditPdfLink` | The official report PDF URL. The tool does not read or verify the PDF. |

```typescript
import { getAudit, getAuditPdfLink, searchAudits } from "fedpipe/sdk/fac";

const { rows } = await searchAudits({ state: "WA", kind: "single-audit", year: 2024, limit: 10 });
if (rows.length) {
  const { reportId } = rows[0];
  const audit = await getAudit(reportId, { sections: ["federal_awards", "findings"], limit: 25 });
  const pdfLink = getAuditPdfLink(reportId);
}
```

Kind matches either an audit type such as `single-audit` or `program-specific`, or an entity type such as `higher-ed`, `local`, `non-profit`, `state`, or `tribal`. Year is the FAC audit year. Search returns a total and offset-based pages ordered by audit year and FAC acceptance date, most recent first.

Audit detail uses one public summary workbook for the supplied report ID. It returns `federal_awards` and `findings` by default. Set `sections: []` for the audit and primary auditor, or select any combination of these sections.

- `federal_awards`, `findings`, `findings_text`, `corrective_action_plans`, and `notes_to_sefa`
- `passthrough`, `additional_eins`, `additional_ueis`, and `secondary_auditors`

Use `limit` and `offset` for each section's rows. The detail response supplies the total, page offset and whether another page follows for each section. Related data uses the workbook column names and string values, including numeric strings. The workbook URL is included as the source. Legacy records can have fewer fields and some PDFs are restricted.

A first search imports the general CSV, about 275 MB as measured on December 25, 2026, and also loads the additional EIN table for an EIN filter. Search streams these files into local SQLite databases, reused for 24 hours. First use can take several minutes. `clearCache()` removes the module's local databases.

[Source and FAC data documentation](https://www.fac.gov/data/)
