import type { FastMCP, Tool } from "fastmcp";
import { z } from "zod";

import { resolveState, STATE_FIPS } from "../apis/census/sdk.js";
import { normalizeArgs, strictParams } from "./hardening.js";

const STATE_BY_FIPS = Object.fromEntries(Object.entries(STATE_FIPS).map(([abbr, state]) => [state.fips, abbr]));

function nameWords(name: string): string[] {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function hasNameWords(value: unknown, tokens: string[]): boolean {
  const words = nameWords(String(value ?? ""));
  return tokens.length > 0 && tokens.every(token => words.includes(token));
}

function matchesPerson(value: unknown, tokens: string[]): boolean {
  const name = String(value ?? "");
  const comma = name.indexOf(",");
  if (tokens.length === 1 && comma >= 0) return nameWords(name.slice(0, comma)).includes(tokens[0]);
  return hasNameWords(name, tokens);
}

function fullPersonName(value: unknown): string[] {
  return nameWords(String(value ?? "")).filter(word => word.length > 1 && !/^(jr|sr|ii|iii|iv)$/.test(word));
}

function companyStem(name: string): string {
  return nameWords(name.replace(/[,.]?\s+(INC|CORP|CO|LLC|LP|PLC|LTD|HOLDINGS?|GROUP|COMPANY)\.?$/i, "")).join(" ");
}

function looksLikeCompanyPac(committeeName: string, search: string): boolean {
  const stem = companyStem(search);
  const name = nameWords(committeeName).join(" ").replace(/^the /, "");
  if (!stem || !name.startsWith(`${stem} `)) return false;
  const suffix = name.slice(stem.length).trim();
  return /^(?:(?:inc|corp|co|llc|ltd|company|employees?|association|political|action|committee|fund|pc|pac|p a c) ?)+$/.test(suffix) &&
    /\b(?:pac|p a c|political action committee)\b/.test(suffix);
}

function acsEstimate(raw: unknown): number | null {
  if (raw == null || String(raw).trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function chamberCode(chamber: unknown): string | undefined {
  const value = String(chamber ?? "").toLowerCase();
  if (value === "h" || value.startsWith("house")) return "H";
  if (value === "s" || value.startsWith("senate")) return "S";
  if (value === "p" || value.startsWith("president")) return "P";
}

function electionCycle(year: number): number {
  return year + year % 2;
}

type SourceCall = (tool: string, args: Record<string, unknown>) => Promise<any>;

async function latestAnnualWages(call: SourceCall, area: string): Promise<{ year: number; quarter: "a" } | { error: string }> {
  const recent = new Date().getUTCFullYear() - 1;
  for (const year of [recent, recent - 1, recent - 2]) {
    const response = await call("bls_county_wages", { area, year, quarter: "a", industry_code: "10", own_code: "0", limit: 1 });
    if (response?._error && !/\b404\b/.test(response._error)) return { error: response._error };
    if (response?.data?.rows?.length) return { year, quarter: "a" };
  }
  return { error: `No annual QCEW area data found for ${recent - 2} to ${recent}.` };
}

export function moduleToolParameters(parameters: Tool<any, any>["parameters"]) {
  // Run the same schema and argument normalization for direct clients and resolver calls.
  return parameters instanceof z.ZodObject
    ? z.preprocess(value => normalizeArgs(parameters.shape, value), strictParams(parameters))
    : parameters;
}

export function registerResolvers(server: Pick<FastMCP, "addTool">, getTool: (name: string) => Tool<any, any> | undefined): void {
  const ctx = { log: { debug() {}, error() {}, info() {}, warn() {} } } as never;
  const call: SourceCall = async (name, args) => {
    const tool = getTool(name);
    if (!tool) return { _error: `Tool ${name} is unavailable.` };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const schema = moduleToolParameters(tool.parameters);
      const validation = schema ? await schema["~standard"].validate(args) : { value: args };
      if (validation.issues) {
        throw new Error(validation.issues.map((issue: { message: string }) => issue.message).join(", "));
      }
      const result = await Promise.race([
        tool.execute(validation.value, ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${name} timed out after 25s`)), 25_000);
          timer.unref();
        }),
      ]);
      const parsed = typeof result === "string" ? JSON.parse(result) : result;
      if (!parsed || typeof parsed !== "object") throw new Error(`Tool ${name} returned an invalid response.`);
      return parsed;
    } catch (error) {
      return { _error: String((error as Error)?.message ?? error).slice(0, 160) };
    } finally {
      clearTimeout(timer);
    }
  };

  server.addTool({
    name: "resolve_entity",
    description:
      "Resolve a company across federal agencies in one call: SEC identity (CIK, tickers, exchange), " +
      "possible corporate PACs (FEC committee IDs), lobbying activity (registrations as client), and federal " +
      "award activity (USAspending). Returns identifiers and source scope as a starting " +
      "point for any follow-the-money question. Sources that find nothing are reported as such.",
    annotations: { title: "Resolve Entity Across Agencies", readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false },
    parameters: z.object({
      name: z.string().trim().min(1).describe("Company name or exact stock ticker"),
    }),
    execute: async ({ name }) => {
      const sec = await call("sec_ticker_lookup", { query: name, limit: 3 });
      const secItems = sec?.data?.items ?? [];
      const secExact = secItems.filter((row: any) => row.match === "ticker" || row.match === "name");
      const secIds = new Set(secExact.map((row: any) => row.cik));
      const secTotal = sec?.data?.total ?? secItems.length;
      const secBest = secIds.size === 1 && (secExact[0]?.match === "ticker" || (secExact.length < secItems.length || secTotal === secItems.length)) ? secExact[0] : null;
      const searchName = secBest?.match === "ticker"
        ? String(secBest.name).replace(/[,.]?\s+(INC|CORP|CO|LLC|LP|PLC|LTD|HOLDINGS?|GROUP|COMPANY)\.?$/i, "").trim()
        : name;

      const now = new Date();
      const fiscalYear = now.getUTCFullYear() + Number(now.getUTCMonth() >= 9);
      const awardPeriod = { start_date: `${fiscalYear - 5}-10-01`, end_date: now.toISOString().slice(0, 10) };
      const awardTypes = ["contracts", "grants"] as const;
      const awardsLimit = 3;
      const [fec, lobbyClient, spending, pharma, fdaEvents] = await Promise.all([
        call("fec_search_committees", { name: searchName, per_page: 25 }),
        call("lobbying_search", { client_name: searchName, page_size: 3 }),
        Promise.all(awardTypes.map(async awardType => ({
          awardType,
          result: await call("usa_spending_by_award", {
            recipient: searchName, award_type: awardType, ...awardPeriod, limit: awardsLimit,
          }),
        }))),
        call("open_payments_search", { company: searchName, limit: 1 }),
        call("fda_drug_counts", { count_field: "patient.reaction.reactionmeddrapt.exact", search: `patient.drug.openfda.manufacturer_name:"${searchName.toUpperCase()}"`, limit: 3 }),
      ]);
      const committeeCandidates = fec?.data?.items ?? [];
      const fecItems = committeeCandidates.filter((c: any) =>
        /^(Q|N)$|\bpac\b/i.test(String(c.type ?? "")) && looksLikeCompanyPac(String(c.name ?? ""), searchName),
      ).map((c: any) => ({
        committeeId: c.committeeId, name: c.name, type: c.type, designation: c.designation, state: c.state,
      }));
      const lobbyTotal = lobbyClient?.data?.total;
      const lobbyItems = (lobbyClient?.data?.items ?? []).map((f: any) => ({
        registrant: f.registrant, year: f.year, type: f.type, issues: f.issuesLobbied,
      }));
      const awards = spending.flatMap(({ awardType, result }) => (result?.data?.items ?? []).map((a: any) => ({
        awardId: a.awardId, recipientName: a.recipientName, awardAmount: a.awardAmount, awardingAgency: a.awardingAgency, awardTypeGroup: awardType,
      })));
      const byType = Object.fromEntries(spending.map(({ awardType, result }) => [
        awardType, result?._error ? { error: result._error } : { returned: result?.data?.items?.length ?? 0, hasNext: result?.meta?.hasNext },
      ]));

      const pharmaHit = (pharma?.data?.items?.length ?? pharma?.data?.rows?.length ?? 0) > 0;
      const pharmaTotal = pharma?.data?.total;
      const programYear = pharma?.data?.rows?.[0]?.[pharma?.data?.columns?.indexOf("programYear") ?? -1] ?? null;
      const fdaTop = (fdaEvents?.data?.rows ?? []).map((r: unknown[]) => ({ reaction: r[0], count: r[1] }));

      const signals = [
        { source: "SEC", result: sec, returned: secItems.length, total: secTotal },
        { source: "FEC", result: fec, returned: fecItems.length, total: fec?.data?.total },
        { source: "lobbying", result: lobbyClient, returned: lobbyItems.length, total: lobbyTotal },
        { source: "Open Payments", result: pharma, returned: pharmaHit ? 1 : 0, total: pharmaTotal },
        { source: "FDA-FAERS", result: fdaEvents, returned: fdaTop.length },
      ];
      const found = signals.filter(signal => signal.returned).map(signal => signal.source);
      if (awards.length) found.push("USAspending");
      const unavailable = signals.filter(signal => signal.result?._error).map(signal => signal.source);

      return JSON.stringify({
        summary: `Entity "${name}": found in ${found.join(", ") || "no sources"}` +
          (unavailable.length ? `. Sources unavailable: ${unavailable.join(", ")}` : "") +
          (secBest ? `. SEC: ${secBest.name} CIK ${secBest.cik}` : secItems.length ? ". SEC returned possible issuers." : "") +
        `. USAspending ${awardPeriod.start_date} to ${awardPeriod.end_date}, recipient text search: ` +
        spending.map(({ awardType, result }) => result?._error
          ? `${awardType} unavailable`
          : `${awardType} returned ${byType[awardType].returned} (up to ${awardsLimit})`).join(", "),
        dataType: "record",
        record: {
          query: name,
          searchedAs: searchName !== name ? searchName : undefined,
          sec: secItems.length ? { matches: secItems, selectedCik: secBest?.cik, total: secTotal } : (sec?._error ? { error: sec._error } : null),
          sources: Object.fromEntries(signals.map(({ source, result, returned, total }) =>
            [source, result?._error ? { error: result._error } : { returned, total }],
          )),
          fecCommittees: fecItems.length ? fecItems : (fec?._error ? { error: fec._error } : null),
          fecCommitteeSearch: { method: "PAC type and committee name pattern", candidatesReviewed: committeeCandidates.length, total: fec?.data?.total },
          lobbying: lobbyItems.length ? { totalFilings: lobbyTotal, recent: lobbyItems } : (lobbyClient?._error ? { error: lobbyClient._error } : null),
          federalAwards: awards.length ? awards : null,
          federalAwardsSearch: { ...awardPeriod, recipient: searchName, limitPerType: awardsLimit, byType },
          pharma: pharmaHit ? { programYear, openPaymentsRecords: pharmaTotal, detail: `open_payments_top(company=${JSON.stringify(searchName)}${programYear ? `, year=${JSON.stringify(programYear)}` : ""})` } : undefined,
          fdaAdverseEvents: fdaTop.length ? { topReactions: fdaTop, detail: `fda_drug_events(search='patient.drug.openfda.manufacturer_name:\"${searchName.toUpperCase()}\"')` } : undefined,
          nextSteps: {
            financials: secBest ? `sec_company_financials(cik='${secBest.cik}')` : undefined,
            insiders: secBest ? `sec_insider_transactions(cik='${secBest.cik}')` : undefined,
            pacMoney: fecItems[0] ? `fec_committee_disbursements(committee_id='${fecItems[0].committeeId}', cycle=${electionCycle(new Date().getUTCFullYear())})` : undefined,
            lobbyingDetail: lobbyItems.length ? `lobbying_search(client_name='${searchName}', filing_year=${now.getUTCFullYear()})` : undefined,
            awardsDetail: awards.length ? Object.fromEntries(awardTypes.map(awardType => [
            awardType, `usa_spending_by_award(recipient='${searchName}', award_type='${awardType}', start_date='${awardPeriod.start_date}', end_date='${awardPeriod.end_date}', limit=25)`,
          ])) : undefined,
          },
        },
      });
    },
  });

  server.addTool({
    name: "resolve_person",
    description:
      "Resolve a federal politician across agencies in one call: FEC candidate identity (candidate ID, " +
      "office, party, latest fundraising) and their congressional identity (BioGuide ID for bills, votes, " +
      "and committee lookups). The follow-the-money starting point for people, as resolve_entity is for companies.",
    annotations: { title: "Resolve Politician Across Agencies", readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false },
    parameters: z.object({
      name: z.string().trim().min(1).describe("Federal candidate or member name"),
    }),
    execute: async ({ name }) => {
      const fec = await call("fec_search_candidates", { name, per_page: 25 });
      const candidates = (fec?.data?.items ?? []).map((c: any) => ({
        candidateId: c.candidateId, name: c.name, office: c.office, party: c.party,
        state: c.state, district: c.district, electionYears: c.electionYears,
        incumbency: c.incumbency, status: c.status,
      }));
      const tokens = nameWords(name);
      const matchingCandidates = candidates.filter((candidate: any) => matchesPerson(candidate.name, tokens));
      const candidateIds = new Set(matchingCandidates.map((candidate: any) => candidate.candidateId).filter(Boolean));
      const best = candidateIds.size === 1 ? matchingCandidates[0] : null;
      const office = chamberCode(best?.office);
      const houseOrSenate = office === "H" || office === "S";
      const states = [...new Set<string>(matchingCandidates.map((candidate: any) => candidate.state)
        .filter((state: unknown): state is string => typeof state === "string" && Boolean(STATE_FIPS[state])))];
      const delegations = await Promise.all(states.map(state =>
        call("congress_search_members", { state, currentMember: true, limit: 100 }),
      ));
      const matches = delegations.flatMap(delegation => (delegation?.data?.items ?? []).filter((m: any) => {
        const chamber = chamberCode(m.chamber);
        if (!m.bioguideId || (houseOrSenate && chamber && office !== chamber)) return false;
        if (office === "H" && best.district != null && m.district != null && Number(best.district) !== Number(m.district)) return false;
        return matchesPerson(m.name, tokens);
      }));
      const distinctMembers = [...new Map(matches.map((m: any) => [m.bioguideId, m])).values()];
      const onlyMember = distinctMembers.length === 1 && !delegations.some(response => response?._error)
        ? distinctMembers[0] : null;
      const member = onlyMember && (tokens.length > 1 || (best && hasNameWords(onlyMember.name, fullPersonName(best.name))))
        ? onlyMember : null;

      let committee: any = null;
      let committeeError: string | undefined;
      if (best?.name) {
        const lastName = String(best.name).split(",")[0].trim();
        const comms = await call("fec_search_committees", { name: lastName, per_page: 25 });
        committeeError = comms?._error;
        const fullName = fullPersonName(best.name);
        const possible = (comms?.data?.items ?? []).filter((c: any) =>
          /^p$|principal campaign/i.test(String(c.designation ?? "")) && chamberCode(c.type) === office &&
          (!c.state || !houseOrSenate || c.state === best.state) && hasNameWords(c.name, fullName),
        );
        if (possible.length === 1) {
          const { committeeId, name: committeeName, type } = possible[0];
          committee = { committeeId, name: committeeName, type };
        }
      }

      // Latest fundraising for the top candidate match.
      let money: any = null;
      if (best?.candidateId) {
        const fin = await call("fec_candidate_financials", { candidate_id: best.candidateId });
        // Table envelope: columns + rows, one row per cycle, newest last.
        const cols: string[] = fin?.data?.columns ?? [];
        const rows: unknown[][] = fin?.data?.rows ?? [];
        if (fin?._error) money = { error: fin._error };
        const endIdx = cols.indexOf("coverageEnd");
        const datedRows = rows.filter(row => Boolean(row[endIdx]));
        if (datedRows.length) {
          const receiptsIdx = cols.indexOf("receipts");
          const [last] = datedRows.sort((a, b) =>
            String(b[endIdx] ?? "").localeCompare(String(a[endIdx] ?? "")) ||
            Number(b[receiptsIdx] ?? 0) - Number(a[receiptsIdx] ?? 0),
          );
          const at = (c: string) => last[cols.indexOf(c)] ?? null;
          money = {
            receipts: at("receipts"),
            disbursements: at("disbursements"),
            cashOnHand: at("cashOnHand"),
            coverageThrough: at("coverageEnd"),
            cycle: at("cycle"),
            sameDateFilings: datedRows.filter(row => row[endIdx] === last[endIdx]).length,
          };
        }
      }

      const delegationErrors = delegations.flatMap((response, index) => response?._error ? [{ state: states[index], error: response._error }] : []);
      return JSON.stringify({
        summary: `Person "${name}". ` +
          (fec?._error ? "FEC unavailable." : best ? `FEC: ${best.name} (${best.state}, ${best.office}).`
            : candidateIds.size > 1 ? `FEC match ambiguous (${candidateIds.size} candidate IDs).` : "No matching FEC candidate in the returned results.") +
          (member ? ` Congress: BioGuide ${member.bioguideId}.`
            : delegationErrors.length ? " Some congressional delegations were unavailable."
            : distinctMembers.length > 1 ? " Current congressional name match is ambiguous."
            : states.length ? " No matching current member in the delegations searched." : " No FEC state available for a delegation lookup."),
        dataType: "record",
        record: {
          query: name,
          fecCandidates: candidates.length ? candidates : (fec?._error ? { error: fec._error } : null),
          candidateSearch: { returned: candidates.length, total: fec?.data?.total, matchingCandidateIds: [...candidateIds] },
          congressSearch: { states, currentMemberOnly: true, delegationErrors },
          congressMember: member ? { bioguideId: member.bioguideId, name: member.name, party: member.party, state: member.state } : null,
          likelyPrincipalCommittee: committee,
          principalCommitteeError: committeeError,
          latestFundraising: money,
          nextSteps: {
            fundraisingDetail: best ? `fec_candidate_financials(candidate_id='${best.candidateId}', cycle=<year>)` : undefined,
            outsideSpending: best ? `fec_outside_spending_by_candidate(candidate_id='${best.candidateId}', cycle=<year>)` : undefined,
            bills: member ? `congress_member_bills(bioguide_id='${member.bioguideId}')` : undefined,
            fullBio: member ? `congress_member_details(bioguide_id='${member.bioguideId}')` : undefined,
            contributions: committee ? `fec_individual_contributions(committee_id='${committee.committeeId}', cycle=${electionCycle(new Date().getUTCFullYear())})` : undefined,
            committeeMoney: committee ? `fec_committee_financials(committee_id='${committee.committeeId}')` : undefined,
          },
        },
      });
    },
  });

  server.addTool({
    name: "resolve_place",
    description:
      "Resolve a U.S. place across agencies in one call: Census identity (FIPS, ucgid, ready-to-use " +
      "census_query params), quick demographics (population, income, home value), the QCEW area code for " +
      "county wage data, and recent FEMA disaster history for its state. Accepts county/city/state names " +
      "or a 5-digit ZIP. The geographic sibling of resolve_entity and resolve_person.",
    annotations: { title: "Resolve Place Across Agencies", readOnlyHint: true, idempotentHint: true, openWorldHint: true, destructiveHint: false },
    parameters: z.object({
      name: z.string().trim().min(1).describe("City, county, state, or five-digit ZIP. Add the state after a comma to qualify a locality."),
    }),
    execute: async ({ name }) => {
      const placeLimit = 50;
      const qualifier = name.includes(",") ? resolveState(name.split(",").at(-1) ?? "") : null;
      const geo = await call("census_resolve_geography", { name, limit: placeLimit });
      if (geo?._error) throw new Error(`Census geography lookup failed: ${geo._error}`);
      const candidates: any[] = geo?.data?.items ?? [];
      const qualified = qualifier ? candidates.filter(candidate =>
        candidate.fips?.state === qualifier.fips && (candidate.level !== "state" || candidate.match === "exact"),
      ) : candidates;
      const exact = qualified.filter(candidate => candidate.match === "exact");
      let matches = exact.length ? exact : qualified;
      if (!matches.length) {
        return JSON.stringify({ summary: `No Census geography matched "${name}". Try 'City, ST', 'X County, ST', a state, or a 5-digit ZIP.`, dataType: "empty", data: null });
      }
      const catalog = await call("census_datasets", { keyword: "acs/acs5", max_results: 200 });
      const dataset = (catalog?.data?.items ?? []).map((entry: any) => String(entry.path))
        .filter((path: string) => /^\d{4}\/acs\/acs5$/.test(path)).sort().at(-1) as string | undefined;
      const datasetError = catalog?._error ?? "No ACS 5-year base dataset was found in the Census catalog.";
      // Rank by population only within the strongest name-match tier.
      if (dataset && matches.length > 1 && matches.every((m: any) => m.ucgid)) {
        const pops = await call("census_query", {
          dataset, variables: "B01001_001E",
          ucgid: matches.map((m: any) => m.ucgid).join(","),
        });
        const pcols: string[] = pops?.data?.columns ?? [];
        const gi = pcols.indexOf("ucgid"), pi = pcols.indexOf("B01001_001E");
        if (gi >= 0 && pi >= 0) {
          const popBy = new Map<unknown, number | null>((pops?.data?.rows ?? []).map((r: unknown[]) => [r[gi], acsEstimate(r[pi])]));
          matches = [...matches].sort((a, b) => (popBy.get(b.ucgid) ?? -1) - (popBy.get(a.ucgid) ?? -1));
        }
      }
      const match = matches[0];

      const qcewArea = match.level === "county" && match.fips?.county ? `${match.fips.state}${match.fips.county}`
        : match.level === "state" ? `${match.fips.state}000` : null;
      const [demo, fema, qcewPeriod] = await Promise.all([
        dataset ? call("census_query", {
          dataset,
          variables: "B01001_001E,B19013_001E,B25077_001E",
          ...(match.ucgid ? { ucgid: match.ucgid } : { for_geo: match.forGeo, ...(match.inGeo ? { in_geo: match.inGeo } : {}) }),
        }) : Promise.resolve({ _error: datasetError }),
        match.fips?.state
          ? call("fema_disaster_declarations", { state: STATE_BY_FIPS[match.fips.state] ?? "", top: 3 })
          : Promise.resolve(null),
        qcewArea ? latestAnnualWages(call, qcewArea) : Promise.resolve(null),
      ]);

      const cols: string[] = demo?.data?.columns ?? [];
      const rows: unknown[][] = demo?.data?.rows ?? [];
      const geoIdCol = cols.findIndex(col => col.toLowerCase() === "ucgid");
      const row = geoIdCol >= 0 && match.ucgid
        ? rows.find(values => values[geoIdCol] === match.ucgid) : rows.length === 1 ? rows[0] : undefined;
      const demographics = row ? {
        population: acsEstimate(row[cols.indexOf("B01001_001E")]),
        medianHouseholdIncome: acsEstimate(row[cols.indexOf("B19013_001E")]),
        medianHomeValue: acsEstimate(row[cols.indexOf("B25077_001E")]),
        source: `ACS ${dataset?.split("/")[0]} 5-year`,
      } : null;
      const estimates = [
        demographics?.population != null ? `Population ${demographics.population.toLocaleString()}` : undefined,
        demographics?.medianHouseholdIncome != null ? `median income $${demographics.medianHouseholdIncome.toLocaleString()}` : undefined,
        demographics?.medianHomeValue != null ? `median home $${demographics.medianHomeValue.toLocaleString()}` : undefined,
      ].filter(Boolean);
      const disasters = (fema?.data?.rows ?? []).map((r: unknown[]) => {
        const fcols = fema?.data?.columns ?? [];
        return { title: r[fcols.indexOf("declarationTitle")], type: r[fcols.indexOf("incidentType")], date: String(r[fcols.indexOf("declarationDate")] ?? "").slice(0, 10) };
      });

      const others = matches.slice(1, 4);
      const ambiguous = matches.length > 1;
      const candidateCap = candidates.length >= placeLimit;

      return JSON.stringify({
        summary: `${match.name}, ${match.level}, GEOID ${match.geoid}` +
          (estimates.length ? `. ${estimates.join(", ")} (${demographics?.source}).` : "") +
          (!exact.length ? ". Partial name match." : "") +
          (ambiguous ? ` AMBIGUOUS: ${matches.length} candidates in this match tier, including ${others.map((m: any) => m.name).join("; ")}. Specify the geography type for a narrower search.` : "") +
          (candidateCap ? ` The Census lookup reached its ${placeLimit}-candidate cap. Refine the search to see a narrower set.` : ""),
        dataType: "record",
        record: {
          query: name,
          census: { match: match.match, level: match.level, name: match.name, geoid: match.geoid, fips: match.fips, forGeo: match.forGeo, inGeo: match.inGeo, ucgid: match.ucgid },
          demographics: demographics ?? (demo?._error ? { error: demo._error } : null),
          qcewArea,
          qcewPeriod,
          recentStateDisasters: disasters.length ? disasters : undefined,
          recentStateDisastersError: fema?._error,
          candidatesInMatchTier: matches.length,
          candidateCapReached: candidateCap,
          otherMatches: others.map((m: any) => ({ level: m.level, name: m.name, geoid: m.geoid })),
          nextSteps: {
            moreDemographics: dataset ? `census_query(dataset='${dataset}', variables='...', ${match.ucgid ? `ucgid='${match.ucgid}'` : `for_geo='${match.forGeo}'${match.inGeo ? `, in_geo='${match.inGeo}'` : ""}`})` : undefined,
            wages: qcewPeriod && "year" in qcewPeriod ? `bls_county_wages(area='${qcewArea}', year=${qcewPeriod.year}, quarter='a')` : undefined,
            disasters: match.fips?.state ? `fema_disaster_declarations(state='${STATE_BY_FIPS[match.fips.state] ?? "??"}', top=20)` : undefined,
            healthIndicators: match.level === "county" ? `cdc_places_health(state='${STATE_BY_FIPS[match.fips.state] ?? "??"}')` : undefined,
          },
        },
      });
    },
  });
}
