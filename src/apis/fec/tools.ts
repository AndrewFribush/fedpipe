/**
 * fec MCP tools.
 */

import { z } from "zod";
import type { Tool } from "fastmcp";
import {
  searchCandidates,
  searchCommittees,
  getCandidateFinancials,
  getCommitteeFinancials,
  getTopCandidates,
  getCommitteeDisbursements,
  getIndividualContributions,
  getIndependentExpenditures,
  getOutsideSpendingTotals,
  CANDIDATE_STATUS,
  contributionCursor,
  disbursementCursor,
  expenditureCursor,
  type FecPagination,
  type FecCandidate,
  type FecCommittee,
  type FecFinancialTotals,
} from "./sdk.js";
import { listResponse, tableResponse, emptyResponse } from "../../shared/response.js";

const STATUS_MAP = CANDIDATE_STATUS as Record<string, string>;

function summarizeCandidate(c: FecCandidate) {
  return {
    candidateId: c.candidate_id,
    name: c.name,
    party: c.party_full ?? c.party ?? null,
    office: c.office_full ?? c.office,
    state: c.state ?? null,
    district: c.district ?? null,
    electionYears: c.election_years ?? [],
    status: STATUS_MAP[c.candidate_status as string] ?? c.candidate_status ?? null,
    incumbency: c.incumbent_challenge_full ?? c.incumbent_challenge ?? null,
    hasRaisedFunds: c.has_raised_funds ?? null,
  };
}

function summarizeCommittee(c: FecCommittee) {
  return {
    committeeId: c.committee_id,
    name: c.name,
    type: c.committee_type_full ?? c.committee_type,
    party: c.party_full ?? c.party ?? null,
    state: c.state ?? null,
    designation: c.designation_full ?? c.designation ?? null,
    filingFrequency: c.filing_frequency ?? null,
  };
}

function summarizeFinancials(t: FecFinancialTotals) {
  return {
    cycle: t.cycle,
    receipts: t.receipts ?? 0,
    disbursements: t.disbursements ?? 0,
    cashOnHand: t.cash_on_hand_end_period ?? t.last_cash_on_hand_end_period ?? 0,
    debtOwed: t.debts_owed_by_committee ?? t.last_debts_owed_by_committee ?? 0,
    individualContributions: t.individual_contributions ?? 0,
    pacContributions: t.other_political_committee_contributions ?? 0,
    partyContributions: t.political_party_committee_contributions ?? 0,
    independentExpenditures: t.independent_expenditures ?? 0,
    coverageStart: t.coverage_start_date ?? null,
    coverageEnd: t.coverage_end_date ?? null,
  };
}

function fmtUsd(n: number): string {
  return `$${n.toLocaleString()}`;
}

function scheduleMeta(pagination: FecPagination, returnedCount: number, cycle?: number) {
  return {
    pagination,
    returnedCount,
    hasCursor: Boolean(pagination.last_indexes && Object.keys(pagination.last_indexes).length),
    cycle,
    period: cycle ? `Two-year cycle ending in ${cycle}` : "All source periods matching the query",
    unit: "USD",
    sourceFailed: false,
  };
}

export const tools: Tool<any, any>[] = [
  {
    name: "fec_search_candidates",
    description:
      "Search for federal election candidates by name, state, party, office, or election year. " +
      "Data from the Federal Election Commission (FEC).",
    annotations: { title: "FEC: Search Candidates", readOnlyHint: true },
    parameters: z.object({
      name: z.string().optional().describe("Candidate name to search for"),
      state: z.string().optional().describe("Two-letter state code, e.g. 'CA', 'TX', 'NY'"),
      party: z.string().optional().describe("Three-letter party code: 'DEM', 'REP', 'LIB', 'GRE', etc."),
      office: z.enum(["H", "S", "P"]).optional().describe("Office: H=House, S=Senate, P=President"),
      election_year: z.number().optional().describe("Election year, e.g. 2024"),
      page: z.number().int().positive().optional().describe("Page number (default: 1)"),
      per_page: z.number().int().positive().max(100).default(20).describe("Results per page (default: 20, max: 100)"),
    }),
    execute: async ({ name: candidateName, state, party, office, election_year, page, per_page }) => {
      const data = await searchCandidates({
        name: candidateName, state, party, office, election_year, page, per_page,
      });
      const results = data.results ?? [];
      const pag = data.pagination ?? { page: 1, pages: 0, count: 0, per_page: 20 };
      if (!results.length) return emptyResponse("No candidates found.");
      return listResponse(
        `Candidate search: page ${pag.page} of ${pag.pages} (${pag.count} total)`,
        { items: results.map(summarizeCandidate), total: pag.count, meta: { pagination: pag } },
      );
    },
  },

  {
    name: "fec_search_committees",
    description:
      "Search for political committees (PACs, campaign committees, party committees) by name, state, or type.\n" +
      "CRITICAL for investigations: Use committee_type='Q' (Qualified PAC) + name='Company Name' to find corporate PAC IDs.\n" +
      "Example: name='Wells Fargo', committee_type='Q' returns C00034595 (Wells Fargo Employee PAC).\n" +
      "Then use fec_committee_disbursements with the committee_id to trace money to specific politicians.",
    annotations: { title: "FEC: Search Committees", readOnlyHint: true },
    parameters: z.object({
      name: z.string().optional().describe("Committee name to search for"),
      state: z.string().optional().describe("Two-letter state code"),
      committee_type: z.string().optional().describe(
        "Committee type: 'P' (Presidential), 'H' (House), 'S' (Senate), " +
        "'N' (PAC - Nonqualified), 'Q' (PAC - Qualified), 'X' (Party - Nonqualified), " +
        "'Y' (Party - Qualified), 'I' (Independent Expenditor), 'O' (Super PAC)"
      ),
      cycle: z.number().optional().describe("Two-year election cycle, e.g. 2024"),
      page: z.number().int().positive().optional().describe("Page number (default: 1)"),
      per_page: z.number().int().positive().max(100).default(20).describe("Results per page (default: 20)"),
    }),
    execute: async ({ name: committeeName, state, committee_type, cycle, page, per_page }) => {
      const data = await searchCommittees({
        name: committeeName, state, committee_type, cycle, page, per_page,
      });
      const results = data.results ?? [];
      const pag = data.pagination ?? { page: 1, pages: 0, count: 0, per_page: 20 };
      if (!results.length) return emptyResponse("No committees found.");
      return listResponse(
        `Committee search: page ${pag.page} of ${pag.pages} (${pag.count} total)`,
        { items: results.map(summarizeCommittee), total: pag.count, meta: { pagination: pag } },
      );
    },
  },

  {
    name: "fec_candidate_financials",
    description:
      "Get financial summary for a candidate — total raised, spent, cash on hand, debt. " +
      "Requires a candidate_id (use fec_search_candidates to find one).",
    annotations: { title: "FEC: Candidate Financials", readOnlyHint: true },
    parameters: z.object({
      candidate_id: z.string().describe("FEC candidate ID, e.g. 'P80001571' (Trump), 'P80000722' (Harris)"),
      cycle: z.number().optional().describe("Two-year election cycle, e.g. 2024"),
    }),
    execute: async ({ candidate_id, cycle }) => {
      const results = await getCandidateFinancials(candidate_id, cycle);
      if (!results.length) return emptyResponse(`No financial data for candidate ${candidate_id}.`);
      const sorted = [...results].sort((a: any, b: any) => String(b.coverage_end_date ?? "").localeCompare(String(a.coverage_end_date ?? "")));
      const latest = sorted[0] ?? results[0];
      // Multiple filing entities (campaign committee, leadership PAC, prior
      // races) can share the newest coverage date — biggest one leads, but say so.
      const peers = sorted.filter((r: any) => r.coverage_end_date === (latest as any).coverage_end_date);
      const lead = peers.sort((a: any, b: any) => (b.receipts ?? 0) - (a.receipts ?? 0))[0] ?? latest;
      return tableResponse(
        `${candidate_id}: ${results.length} cycle(s), latest receipts ${fmtUsd(lead.receipts ?? 0)}` +
          (peers.length > 1 ? ` (largest of ${peers.length} filings covering through ${String((lead as any).coverage_end_date).slice(0, 10)})` : ""),
        { rows: results.map(summarizeFinancials), meta: { candidateId: candidate_id } },
      );
    },
  },

  {
    name: "fec_committee_financials",
    description:
      "Get financial totals for a committee (PAC, campaign, party). " +
      "Requires a committee_id (use fec_search_committees to find one).",
    annotations: { title: "FEC: Committee Financials", readOnlyHint: true },
    parameters: z.object({
      committee_id: z.string().describe("FEC committee ID, e.g. 'C00703975'"),
      cycle: z.number().optional().describe("Two-year election cycle, e.g. 2024"),
    }),
    execute: async ({ committee_id, cycle }) => {
      const results = await getCommitteeFinancials(committee_id, cycle);
      if (!results.length) return emptyResponse(`No financial data for committee ${committee_id}.`);
      const latest = [...results].sort((a: any, b: any) => String(b.coverage_end_date ?? "").localeCompare(String(a.coverage_end_date ?? "")))[0] ?? results[0];
      return tableResponse(
        `${committee_id}: ${results.length} cycle(s), latest receipts ${fmtUsd(latest.receipts ?? 0)}`,
        { rows: results.map(summarizeFinancials), meta: { committeeId: committee_id } },
      );
    },
  },

  {
    name: "fec_top_candidates",
    description:
      "Rank all matching candidates, including inactive candidates, by reported receipts in US dollars for the selected office and election year.",
    annotations: { title: "FEC: Top Candidates by Fundraising", readOnlyHint: true },
    parameters: z.object({
      office: z.enum(["H", "S", "P"]).describe("Office: H=House, S=Senate, P=President"),
      election_year: z.number().describe("Election year, e.g. 2024"),
      state: z.string().optional().describe("Two-letter state code to filter by"),
      per_page: z.number().int().positive().max(50).default(20).describe("Number of results (default: 20)"),
    }),
    execute: async ({ office, election_year, state, per_page }) => {
      const officeNames: Record<string, string> = { H: "House", S: "Senate", P: "President" };
      const data = await getTopCandidates({ office, election_year, state, per_page });
      if (!Array.isArray(data?.results) || !data.pagination) throw new Error("OpenFEC returned an invalid candidate totals response.");
      const results = data.results;
      const meta = { office: officeNames[office] ?? office, electionYear: election_year, activeOnly: false, unit: "USD", sourceFailed: false, pagination: data.pagination };
      if (!results.length) return emptyResponse(`No results found for ${officeNames[office] ?? office} ${election_year}.`, meta);
      return tableResponse(
        `Top ${officeNames[office] ?? office} candidates by fundraising (${election_year}): showing ${results.length} of ${data.pagination.count} matching candidates (USD)${state ? `, state: ${state}` : ""}`,
        {
          rows: results.map(c => ({
            name: c.name ?? null,
            candidateId: c.candidate_id ?? null,
            party: c.party_full ?? c.party ?? null,
            state: c.state ?? null,
            receipts: c.receipts ?? null,
            disbursements: c.disbursements ?? null,
            cashOnHand: c.cash_on_hand_end_period ?? null,
          })),
          total: data.pagination.count,
          meta,
        },
      );
    },
  },

  {
    name: "fec_committee_disbursements",
    description:
      "Get itemized Schedule B disbursements from a PAC or committee. Copy pagination.last_indexes to continue with the same sort and filters.\n" +
      "This is the KEY tool for conflict-of-interest investigations: trace direct money from named industry PACs to named politicians.\n" +
      "Example: fec_committee_disbursements(committee_id='C00004275', cycle=2022, recipient_name='Crapo') shows ABA BankPAC donations to Sen. Crapo (verified live).\n" +
      "WORKFLOW: (1) fec_search_committees(name='Company', committee_type='Q') to find PAC ID, (2) this tool with recipient_name filter.\n" +
      "Try multiple cycles (election year ± 1 cycle) since PACs often give early.\n" +
      "Common PAC IDs: ABA BankPAC=C00004275, Wells Fargo=C00034595, Citigroup=C00008474, Goldman Sachs=C00350744, Pfizer=C00016683, Merck=C00097485.",
    annotations: { title: "FEC: Committee Disbursements", readOnlyHint: true },
    parameters: z.object({
      ...disbursementCursor.shape,
      committee_id: z.string().describe("FEC committee ID (e.g. 'C00016683' for Pfizer PAC). Get from fec_search_committees."),
      cycle: z.number().int().optional().describe("Election cycle year (e.g. 2024, 2026). Must be even year."),
      recipient_name: z.string().optional().describe("Filter to specific recipient: 'Pelosi', 'McConnell', 'NRCC', 'DSCC'"),
      per_page: z.number().int().min(1).max(100).default(20).describe("Results per page (default 20)"),
    }),
    execute: async (args) => {
      const { committee_id, cycle } = args;
      const data = await getCommitteeDisbursements(args);
      let results = data.results ?? [];
      const paging = scheduleMeta(data.pagination, results.length, args.cycle);
      if (!results.length) return emptyResponse(`No disbursements found for committee ${committee_id}.`, paging);
      // Conduit committees (ActBlue/WinRed) report aggregate memo rows with
      // null amounts, and FEC sorts those first regardless — put itemized
      // rows with real amounts on top.
      results = [...results].sort((a, b) => Number(b.disbursement_amount != null) - Number(a.disbursement_amount != null));

      return tableResponse(
        `Disbursements from ${results[0]?.committee?.name ?? committee_id}: ${data.pagination.count} ${data.pagination.is_count_exact === false ? "estimated matches" : "total matches"}, showing ${results.length} on this page (USD, ${paging.period})` +
          (results.some(r => r.disbursement_amount == null) ? " (rows with null amounts are conduit-committee aggregates — use recipient_name to find itemized rows)" : ""),
        {
          rows: results.map(d => ({
            recipient: d.recipient_name,
            recipientCommittee: d.recipient_committee?.name ?? null,
            recipientParty: d.recipient_committee?.party ?? null,
            amount: d.disbursement_amount,
            date: d.disbursement_date,
            description: d.disbursement_description,
            recipientState: d.recipient_state,
            memo: d.memo_text,
          })),
          total: data.pagination.count,
          meta: { ...paging, committeeId: committee_id, committeeName: results[0]?.committee?.name ?? null },
        },
      );
    },
  },

  {
    name: "fec_individual_contributions",
    description:
      "Get individual-only Schedule A receipts with donor, employer, occupation, amount, and date. Copy pagination.last_indexes to continue with the same sort and filters.\n" +
      "This is the KEY tool for donor research: 'who funds this candidate and where do they work?'\n" +
      "The full dataset is ~123M records, so ALWAYS pass a filter — typically committee_id (the recipient committee) and/or contributor_name/employer.\n" +
      "WORKFLOW: (1) fec_search_committees or fec_search_candidates to find the committee_id, (2) this tool filtered by committee_id, optionally narrowing by contributor_employer (e.g. 'Goldman Sachs') or contributor_state.",
    annotations: { title: "FEC: Individual Contributions", readOnlyHint: true },
    parameters: z.object({
      ...contributionCursor.shape,
      committee_id: z.string().optional().describe("Recipient FEC committee ID (e.g. 'C00401224'). Get from fec_search_committees."),
      contributor_name: z.string().optional().describe("Donor name to filter by, e.g. 'Smith'"),
      contributor_employer: z.string().optional().describe("Donor employer, e.g. 'Goldman Sachs'"),
      contributor_occupation: z.string().optional().describe("Donor occupation, e.g. 'Attorney'"),
      contributor_state: z.string().length(2).optional().describe("Two-letter state code of the donor"),
      cycle: z.number().int().optional().describe("Two-year transaction period / election cycle (even year, e.g. 2024)"),
      min_amount: z.number().optional().describe("Minimum contribution amount"),
      max_amount: z.number().optional().describe("Maximum contribution amount"),
      per_page: z.number().int().min(1).max(100).default(20).describe("Results per page (default 20)"),
    }),
    execute: async (args) => {
      if (!args.committee_id && !args.contributor_name && !args.contributor_employer) {
        return emptyResponse("Provide at least one filter (committee_id, contributor_name, or contributor_employer) — the contributions dataset is too large to query unfiltered.");
      }
      const data = await getIndividualContributions(args);
      const results = data.results ?? [];
      const paging = scheduleMeta(data.pagination, results.length, args.cycle);
      if (!results.length) return emptyResponse("No individual contributions found for the given filters.", paging);
      return tableResponse(
        `${data.pagination.count.toLocaleString()} ${data.pagination.is_count_exact === false ? "estimated" : "matching"} individual contributions, showing ${results.length} on this page (USD, ${paging.period})`,
        {
          rows: results.map(c => ({
            contributor: c.contributor_name,
            employer: c.contributor_employer,
            occupation: c.contributor_occupation,
            amount: c.contribution_receipt_amount,
            date: c.contribution_receipt_date,
            state: c.contributor_state,
            recipient: c.committee?.name ?? c.committee_name,
            type: c.receipt_type_full,
          })),
          total: data.pagination.count,
          meta: { ...paging, individualOnly: true, committeeId: args.committee_id ?? null },
        },
      );
    },
  },

  {
    name: "fec_independent_expenditures",
    description:
      "Get itemized Schedule E outside spending supporting or opposing a candidate. Includes current reports and reports with undetermined version. Copy pagination.last_indexes to continue with the same sort and filters.\n" +
      "This is the KEY tool for tracking outside money: 'how much did Super PACs spend against Senator X?'\n" +
      "Filter by candidate_id (most common), committee_id (the spender), and/or support_oppose ('S'=support, 'O'=oppose).\n" +
      "WORKFLOW: (1) fec_search_candidates to find candidate_id, (2) this tool filtered by candidate_id. Use fec_outside_spending_by_candidate for totals instead of line items.",
    annotations: { title: "FEC: Independent Expenditures", readOnlyHint: true },
    parameters: z.object({
      ...expenditureCursor.shape,
      candidate_id: z.string().optional().describe("Target FEC candidate ID (e.g. 'P80000722'). Get from fec_search_candidates."),
      committee_id: z.string().optional().describe("Spending committee ID (the Super PAC making the expenditure)"),
      support_oppose: z.enum(["S", "O"]).optional().describe("'S' = supporting the candidate, 'O' = opposing"),
      cycle: z.number().int().optional().describe("Election cycle year (even year, e.g. 2024)"),
      per_page: z.number().int().min(1).max(100).default(20).describe("Results per page (default 20)"),
    }),
    execute: async (args) => {
      if (!args.candidate_id && !args.committee_id) {
        return emptyResponse("Provide a candidate_id or committee_id to filter independent expenditures.");
      }
      const data = await getIndependentExpenditures(args);
      const results = data.results ?? [];
      const paging = scheduleMeta(data.pagination, results.length, args.cycle);
      if (!results.length) return emptyResponse("No independent expenditures found for the given filters.", paging);
      return tableResponse(
        `${data.pagination.count.toLocaleString()} ${data.pagination.is_count_exact === false ? "estimated" : "matching"} independent expenditures, showing ${results.length} on this page (USD, ${paging.period})`,
        {
          rows: results.map(e => ({
            spender: e.committee?.name ?? e.committee_name,
            supportOppose: e.support_oppose_indicator === "S" ? "support" : e.support_oppose_indicator === "O" ? "oppose" : e.support_oppose_indicator,
            candidate: e.candidate_name,
            amount: e.expenditure_amount,
            date: e.expenditure_date,
            payee: e.payee_name,
            purpose: e.expenditure_description,
            mostRecent: e.most_recent ?? null,
            reportVersion: e.most_recent === true ? "current" : e.most_recent === false ? "superseded" : "unknown",
            amendmentIndicator: e.amendment_indicator,
            amendmentNumber: e.amendment_number,
            transactionId: e.transaction_id,
            backReferenceTransactionId: e.back_reference_transaction_id,
            fileNumber: e.file_number,
            subId: e.sub_id,
          })),
          total: data.pagination.count,
          meta: { ...paging, candidateId: args.candidate_id ?? null },
        },
      );
    },
  },

  {
    name: "fec_outside_spending_by_candidate",
    description:
      "Get TOTAL independent (outside) spending supporting vs. opposing a candidate (Schedule E totals).\n" +
      "Fetches all matching totals in US dollars, grouped by full election period by default or by two-year cycle on request.\n" +
      "For the itemized breakdown of who spent it, use fec_independent_expenditures.",
    annotations: { title: "FEC: Outside Spending Summary", readOnlyHint: true },
    parameters: z.object({
      candidate_id: z.string().describe("Target FEC candidate ID (e.g. 'P80000722'). Get from fec_search_candidates."),
      cycle: z.number().int().optional().describe("Election cycle year (even year, e.g. 2024)"),
      election_full: z.boolean().default(true).describe("Use the full election period (true) or two-year cycles (false)"),
    }),
    execute: async ({ candidate_id, cycle, election_full }) => {
      const rows = await getOutsideSpendingTotals({ candidate_id, cycle, election_full });
      const period = election_full ? "full election period" : "two-year election cycle";
      const scope = cycle ? `${period}, cycle filter ${cycle}` : `${period}, all matching cycles`;
      const meta = { candidateId: candidate_id, cycle, electionFull: election_full, period, unit: "USD", sourceFailed: false };
      if (!rows.length) return emptyResponse(`No independent expenditures found for candidate ${candidate_id} (${scope}).`, meta);
      let support = 0;
      let oppose = 0;
      for (const r of rows) {
        if (r.support_oppose_indicator === "S") support += r.total;
        else if (r.support_oppose_indicator === "O") oppose += r.total;
      }
      return tableResponse(
        `Candidate ${candidate_id}: ${fmtUsd(support)} supporting, ${fmtUsd(oppose)} opposing (outside spending, ${scope}; ${Math.min(rows.length, 10_000)} of ${rows.length} rows shown)`,
        {
          rows: rows.map(r => ({
            supportOppose: r.support_oppose_indicator === "S" ? "support" : r.support_oppose_indicator === "O" ? "oppose" : "unspecified",
            total: r.total,
            cycle: r.cycle,
          })),
          maxRows: 10_000,
          meta: { ...meta, totalSupport: support, totalOppose: oppose },
        },
      );
    },
  },
];
