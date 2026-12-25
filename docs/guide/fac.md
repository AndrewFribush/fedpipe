# Federal Audit Clearinghouse

FAC publishes CSV tables for audits of entities that receive federal awards. The tools use public FAC data and require Node.js 22.5 or later for SQLite.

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

Audit detail defaults to the `federal_awards` and `findings` tables. Set `sections: []` for just the audit and primary auditor, or select any combination of these public files.

- `federal_awards`, `findings`, `findings_text`, `corrective_action_plans`, and `notes_to_sefa`
- `passthrough`, `additional_eins`, `additional_ueis`, and `secondary_auditors`

Use `limit` and `offset` for each section's rows. The detail response supplies the total, page offset and whether another page follows for each section. Related data retains FAC's CSV column names and string values, including numeric strings. The source URL is included for each table. Legacy records can have fewer fields and some PDFs are restricted.

The general file is about 275 MB and the award file about 1.35 GB as measured on December 25, 2026. Search imports the general file and loads the additional EIN table only for an EIN filter. Detail loads the audit first and imports only the selected sections for a known report. Each file streams through a CSV parser into a separate local SQLite file, reused for 24 hours. First use can take several minutes. `clearCache()` removes the module's local databases.

[Source and FAC data documentation](https://www.fac.gov/data/)
