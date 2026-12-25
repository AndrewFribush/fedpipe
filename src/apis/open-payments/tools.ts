/**
 * open-payments MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchPayments,
  searchPaymentsAdvanced,
  getTopDoctorTotals,
  searchResearchPayments,
  searchOwnershipPayments,
  getPaymentsByCompany,
  getPaymentsByPhysician,
  getPaymentsByTeachingHospital,
  getPaymentsBySpecialty,
  getProviderProfiles,
  getNationalTotals,
  getStateTotals,
  listAvailableDatasets,
  PAYMENT_TYPES,
  type PaymentQueryResult,
  clearCache as sdkClearCache,
} from "./sdk.js";
import { tableResponse, listResponse, emptyResponse } from "../../shared/response.js";

/**
 * The general-payment endpoint returns ~40 raw Socrata columns per row. Project
 * to the fields that answer "who got paid how much by whom, for what" so the
 * table is readable. Callers who need the full record can use the CMS record_id.
 */
function briefPayment(r: Record<string, any>): Record<string, unknown> {
  const name = [r.covered_recipient_first_name, r.covered_recipient_last_name].filter(Boolean).join(" ");
  const product = [r.name_of_drug_or_biological_or_device_or_medical_supply_1, r.name_of_drug_or_biological_or_device_or_medical_supply_2].filter(Boolean).join("; ");
  return {
    recipient: name || r.teaching_hospital_name || undefined,
    specialty: r.covered_recipient_specialty_1 || undefined,
    location: [r.recipient_city, r.recipient_state].filter(Boolean).join(", ") || undefined,
    company: r.applicable_manufacturer_or_applicable_gpo_making_payment_name || undefined,
    amount: r.total_amount_of_payment_usdollars != null ? `$${Number(r.total_amount_of_payment_usdollars).toLocaleString()}` : undefined,
    date: r.date_of_payment || undefined,
    nature: r.nature_of_payment_or_transfer_of_value || undefined,
    product: product || undefined,
    programYear: r.program_year || undefined,
    recordId: r.record_id || undefined,
  };
}

function paymentScope(data: PaymentQueryResult) {
  return {
    ...data.dataset,
    unit: "USD",
    sourceFailed: false,
    returnedCount: data.results.length,
    moreAvailable: data.count === undefined ? undefined : data.results.length < data.count,
  };
}

function paymentTable(
  summary: string,
  data: PaymentQueryResult,
  rows: Record<string, unknown>[],
  meta: Record<string, unknown>,
) {
  const result = JSON.parse(tableResponse(summary, { rows, total: data.count, meta }));
  if (data.count === undefined) result.data.total = null;
  if (typeof data.count === "number" && data.count > rows.length) result.data.truncated = true;
  return JSON.stringify(result);
}

export const tools: Tool<any, any>[] = [
  {
    name: "open_payments_search",
    description:
      "Search CMS Open Payments (Sunshine Act) data — payments from pharma/device companies to doctors.\n" +
      "15M+ records per year. Shows exact dollar amounts, payment type, doctor name/specialty, and which drugs/devices are involved.\n" +
      "Cross-reference with FDA (drug safety), lobbying (company influence), and clinical trials.",
    annotations: { title: "Open Payments: Search", readOnlyHint: true },
    parameters: z.object({
      company: z.string().optional().describe("Company name (partial match): 'Pfizer', 'Novo Nordisk', 'Johnson & Johnson'"),
      doctor: z.string().optional().describe("Doctor last name: 'Smith', 'Jones' (case-insensitive)"),
      state: z.string().optional().describe("Two-letter state: 'CA', 'TX', 'NY'"),
      specialty: z.string().optional().describe("Medical specialty (partial match): 'Cardiology', 'Orthopedic', 'Psychiatry'"),
      product: z.string().optional().describe("Drug/device brand name (partial match): 'Ozempic', 'Humira', 'Stelara'. Matches either associated-product column, so it isolates one drug from a company's whole portfolio."),
      year: z.string().optional().describe("Payment year. Omit for the latest general payment dataset listed by CMS."),
      limit: z.number().int().min(1).max(100).default(20).describe("Max results (default 20)"),
    }),
    execute: async (args) => {
      const data = await searchPayments(args);
      const meta = paymentScope(data);
      const period = meta.programYear ?? "unreported year";
      if (!data.results.length) return emptyResponse(`No matching open payments for program year ${period}.`, meta);
      return paymentTable(
        `Open Payments (program year ${period}, USD): showing ${data.results.length} of ${data.count ?? "an unknown number of"} matching records`,
        data, data.results.map(briefPayment), meta,
      );
    },
  },

  {
    name: "open_payments_top",
    description:
      "Find the HIGHEST pharma payments to doctors — sorted by amount descending.\\n" +
      "Use this to find the biggest consulting fees, royalties, and speaking fees in a state or specialty.\\n" +
      "Supports sorting by payment amount — unlike the basic search which returns results in default order.",
    annotations: { title: "Open Payments: Top Payments", readOnlyHint: true },
    parameters: z.object({
      company: z.string().optional().describe("Company name: 'Pfizer', 'Stryker', 'Medtronic'"),
      doctor: z.string().optional().describe("Doctor last name"),
      state: z.string().optional().describe("Two-letter state: 'WA', 'CA', 'TX'"),
      specialty: z.string().optional().describe("Specialty: 'Orthopaedic', 'Cardio', 'Neurology'"),
      product: z.string().optional().describe("Drug/device brand name (partial match): 'Ozempic', 'Humira'. Isolates one product — combine with a company/state/specialty filter (a product alone matches too many rows to sort in time)."),
      year: z.string().optional().describe("Year (auto-discovers latest)"),
      limit: z.number().int().min(1).max(100).default(20).describe("Number of top results (default 20)"),
    }),
    execute: async (args) => {
      // Unfiltered sorts/group-bys scan the whole ~14M-row annual dataset and time out upstream
      // (3+ minutes); a state/company/specialty/doctor filter narrows the sort enough to return
      // in ~2s. `product` narrows the row set but a common drug still matches ~100k+ rows, so it
      // does NOT count toward the guard — it must accompany one of the selective filters.
      if (!args.state && !args.company && !args.specialty && !args.doctor) {
        throw new Error("open_payments_top: provide at least one of state, company, specialty, or doctor (product alone is not selective enough) — an unfiltered sort times out on the CMS API.");
      }
      const data = await searchPaymentsAdvanced({
        ...args,
        sortBy: "total_amount_of_payment_usdollars",
        sortOrder: "desc",
      });
      const meta = paymentScope(data);
      const period = meta.programYear ?? "unreported year";
      if (!data.results.length) return emptyResponse(`No matching top payments for program year ${period}.`, meta);
      return paymentTable(
        `Top payments (program year ${period}, USD): showing ${data.results.length} of ${data.count ?? "an unknown number of"} matching records`,
        data, data.results.map(briefPayment), meta,
      );
    },
  },

  {
    name: "open_payments_top_doctors",
    description:
      "Rank CMS covered-recipient profiles by matching general payments in US dollars for a program year. " +
      "Excludes payments without a CMS profile ID. Display fields show representative values from matching payments.",
    annotations: { title: "Open Payments: Top Doctors", readOnlyHint: true },
    parameters: z.object({
      state: z.string().optional().describe("Two-letter state: 'WA', 'CA', 'TX'"),
      specialty: z.string().optional().describe("Specialty: 'Orthopaedic', 'Cardio', 'Neurology'"),
      company: z.string().optional().describe("Company name: 'Pfizer', 'Stryker'"),
      product: z.string().optional().describe("Drug/device brand name (partial match): 'Ozempic', 'Humira'. Finds the doctors paid most for one product — combine with a company/state/specialty filter (a product alone matches too many rows to group in time)."),
      year: z.string().optional().describe("Year (auto-discovers latest)"),
      limit: z.number().int().min(1).max(100).default(20).describe("Number of top doctors (default 20)"),
    }),
    execute: async (args) => {
      // Unfiltered sorts/group-bys scan the whole ~14M-row annual dataset and time out upstream
      // (3+ minutes); a state/company/specialty filter narrows the group-by enough to return in
      // ~2s. `product` narrows rows but a common drug still matches ~100k+ (a product-only group-by
      // was observed to abort), so it does NOT count toward the guard — it must accompany one.
      if (!args.state && !args.company && !args.specialty) {
        throw new Error("open_payments_top_doctors: provide at least one of state, company, or specialty (product alone is not selective enough) — an unfiltered group-by times out on the CMS API.");
      }
      const data = await getTopDoctorTotals(args);
      const coverage = "Excludes payments without a CMS profile ID.";
      const meta = { ...paymentScope(data), excludesUnidentifiedRecipients: true };
      if (!data.results?.length) return emptyResponse(`No grouped payment data found for program year ${meta.programYear}. ${coverage}`, meta);
      return paymentTable(
        `Top CMS covered-recipient profiles by matching general payments in USD (program year ${meta.programYear}): showing ${data.results.length} of ${data.count ?? "an unknown number of"} profiles. ${coverage}`,
        data, data.results, meta,
      );
    },
  },

  {
    name: "open_payments_by_company",
    description:
      "Get payment summary data grouped by pharmaceutical/device company (all years combined).\n" +
      "Shows total amounts and number of payments per company.",
    annotations: { title: "Open Payments: By Company", readOnlyHint: true },
    parameters: z.object({
      limit: z.number().int().max(50).default(20).describe("Number of companies to return (default 20)"),
    }),
    execute: async (args) => {
      const data = await getPaymentsByCompany({ limit: args.limit });
      if (!data.results?.length) return emptyResponse("No company data found.");
      return tableResponse(
        `Open Payments by company (${data.count?.toLocaleString() ?? "?"} total)`,
        { rows: data.results as Record<string, unknown>[], total: data.count },
      );
    },
  },

  {
    name: "open_payments_summary",
    description:
      "Get national-level Open Payment totals and averages across all years.\n" +
      "Shows how much money flows from pharma to doctors nationally.",
    annotations: { title: "Open Payments: National Summary", readOnlyHint: true },
    parameters: z.object({
      limit: z.number().int().min(1).max(100).default(20).describe("Number of summary rows per page"),
      offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 100).default(0).describe("Row offset. Use nextOffset from the previous response."),
    }),
    execute: async ({ limit, offset }) => {
      const { results, count, coveragePeriod } = await getNationalTotals({ limit, offset });
      if (!Array.isArray(results) || !Number.isSafeInteger(count) || count < 0 ||
          (results.length > 0 && count < offset + results.length) ||
          (!results.length && offset < count)) {
        throw new Error("CMS returned invalid national Open Payments summary pagination.");
      }
      const moreAvailable = offset + results.length < count;
      const nextOffset = moreAvailable ? offset + results.length : undefined;
      const meta = {
        period: coveragePeriod ?? "All program years in the CMS national summary", unit: "USD for monetary fields",
        sourceFailed: false, count, limit, offset, nextOffset, moreAvailable, returnedCount: results.length,
      };
      if (!results.length) return emptyResponse(`No national summary rows at offset ${offset} (${count} matching rows, ${meta.period}).`, meta);
      const summary = `Open Payments National Summary (${meta.period}): showing ${results.length} of ${count} rows at offset ${offset}`;
      const output = JSON.parse(listResponse(summary, { items: results, total: count, meta }));
      output.data.truncated = moreAvailable || offset > 0;
      return JSON.stringify(output);
    },
  },

  {
    name: "open_payments_research",
    description:
      "Search Open Payments RESEARCH payment data — grants, clinical research funding from pharma to doctors.\n" +
      "Separate from general payments. Shows research funding amounts, sponsors, and principal investigators.",
    annotations: { title: "Open Payments: Research", readOnlyHint: true },
    parameters: z.object({
      company: z.string().optional().describe("Company name: 'Pfizer', 'Novo Nordisk'"),
      doctor: z.string().optional().describe("Doctor last name: 'Smith'"),
      state: z.string().optional().describe("Two-letter state: 'CA', 'WA'"),
      year: z.string().optional().describe("Year (auto-discovers latest if omitted)"),
      limit: z.number().int().min(1).max(100).default(20).describe("Max results (default 20)"),
    }),
    execute: async (args) => {
      const data = await searchResearchPayments(args);
      const meta = paymentScope(data);
      const period = meta.programYear ?? "unreported year";
      if (!data.results.length) return emptyResponse(`No matching research payments for program year ${period}.`, meta);
      return paymentTable(
        `Research Payments (program year ${period}, USD): showing ${data.results.length} of ${data.count ?? "an unknown number of"} matching records`,
        data, data.results, meta,
      );
    },
  },

  {
    name: "open_payments_ownership",
    description:
      "Search Open Payments OWNERSHIP data — doctors with ownership or investment stakes in pharma/device companies.\n" +
      "The deepest form of conflict of interest. Shows which doctors have financial interests in the companies whose products they prescribe.",
    annotations: { title: "Open Payments: Ownership", readOnlyHint: true },
    parameters: z.object({
      company: z.string().optional().describe("Company name: 'Pfizer', 'Johnson & Johnson'"),
      doctor: z.string().optional().describe("Doctor last name"),
      state: z.string().optional().describe("Two-letter state: 'CA', 'WA'"),
      year: z.string().optional().describe("Year (auto-discovers latest if omitted)"),
      limit: z.number().int().min(1).max(100).default(20).describe("Max results (default 20)"),
    }),
    execute: async (args) => {
      const data = await searchOwnershipPayments(args);
      const meta = paymentScope(data);
      const period = meta.programYear ?? "unreported year";
      if (!data.results.length) return emptyResponse(`No matching ownership payments for program year ${period}.`, meta);
      return paymentTable(
        `Ownership Payments (program year ${period}, USD): showing ${data.results.length} of ${data.count ?? "an unknown number of"} matching records`,
        data, data.results, meta,
      );
    },
  },

  {
    name: "open_payments_by_physician",
    description:
      "Get payments grouped by individual physician across all years.\n" +
      "Pre-aggregated totals — shows how much each doctor received from pharma overall.",
    annotations: { title: "Open Payments: By Physician", readOnlyHint: true },
    parameters: z.object({
      limit: z.number().int().max(100).default(20).describe("Number of physicians (default 20)"),
    }),
    execute: async (args) => {
      const data = await getPaymentsByPhysician({ limit: args.limit });
      if (!data.results?.length) return emptyResponse("No physician data found.");
      return tableResponse(
        `Payments by physician (${data.count?.toLocaleString() ?? "?"} total)`,
        { rows: data.results as Record<string, unknown>[], total: data.count },
      );
    },
  },

  {
    name: "open_payments_by_hospital",
    description:
      "Get payments grouped by teaching hospital.\n" +
      "Shows total pharma payments to teaching hospitals — useful for identifying institutional conflicts of interest.",
    annotations: { title: "Open Payments: By Hospital", readOnlyHint: true },
    parameters: z.object({
      limit: z.number().int().max(100).default(20).describe("Number of hospitals (default 20)"),
    }),
    execute: async (args) => {
      const data = await getPaymentsByTeachingHospital({ limit: args.limit });
      if (!data.results?.length) return emptyResponse("No teaching hospital data found.");
      return tableResponse(
        `Payments by teaching hospital (${data.count?.toLocaleString() ?? "?"} total)`,
        { rows: data.results as Record<string, unknown>[], total: data.count },
      );
    },
  },

  {
    name: "open_payments_by_specialty",
    description:
      "Get national payment totals and averages by medical specialty.\n" +
      "Shows which specialties receive the most pharma money — cardiologists, orthopedic surgeons, psychiatrists, etc.",
    annotations: { title: "Open Payments: By Specialty", readOnlyHint: true },
    parameters: z.object({
      limit: z.number().int().max(100).default(30).describe("Number of specialties (default 30)"),
    }),
    execute: async (args) => {
      const data = await getPaymentsBySpecialty({ limit: args.limit });
      if (!data.results?.length) return emptyResponse("No specialty data found.");
      return tableResponse(
        `Payments by specialty (${data.count?.toLocaleString() ?? "?"} total)`,
        { rows: data.results as Record<string, unknown>[], total: data.count },
      );
    },
  },
];
