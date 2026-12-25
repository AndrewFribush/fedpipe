import { XMLParser, XMLValidator } from "fast-xml-parser";

export type Form = "990" | "990EZ" | "990PF";

type Node = Record<string, unknown>;
type Balances = { start?: number; end?: number };
type Officer = {
  name?: string; title?: string; hoursPerWeek?: number; officer?: boolean; directorOrTrustee?: boolean;
  keyEmployee?: boolean; former?: boolean; compensation?: number; reportableCompensation?: number;
  relatedOrganizationCompensation?: number; otherCompensation?: number; benefits?: number; expenseAllowance?: number;
};
type Contractor = { name?: string; services?: string; compensation?: number };
type Grant = { recipient?: string; region?: string; purpose?: string; cash?: number; noncash?: number; amount?: number; recipients?: number };

export interface ReturnFacts {
  ein: string;
  form: Form;
  taxPeriodStart?: string;
  taxPeriodEnd?: string;
  amended?: boolean;
  money?: {
    revenue?: number; expenses?: number; contributionsReceived?: number; governmentGrantsReceived?: number;
    grossReceipts?: number; assets?: Balances; liabilities?: Balances; netAssets?: Balances;
  };
  officers?: Officer[];
  contractors?: Contractor[];
  grants?: {
    totalPaid?: number; domesticOrganizationsPaid?: number; domesticIndividualsPaid?: number; foreignPaid?: number;
    domesticOrganizations?: Grant[]; domesticIndividuals?: Grant[]; foreignOrganizations?: Grant[];
    foreignIndividuals?: Grant[]; foundationGrantsPaid?: Grant[]; foundationGrantsApproved?: Grant[];
    approvedForFuturePayment?: number;
  };
  property?: { landBuildingsEquipmentNet?: Balances; cost?: number; accumulatedDepreciation?: number;
    landBuildingsHeldForInvestment?: Balances; investmentPropertyFairMarketValueEnd?: number };
  debts?: { securedMortgagesAndNotes?: Balances; unsecuredNotesAndLoans?: Balances;
    taxExemptBonds?: Balances; mortgagesAndOtherNotes?: Balances };
  limitations: string[];
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

function node(value: unknown): Node | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Node : undefined;
}

function child(parent: Node | undefined, tag: string): Node | undefined {
  return node(parent?.[tag]);
}

function groups(parent: Node | undefined, ...tags: string[]): Node[] {
  return tags.flatMap(tag => {
    const value = parent?.[tag];
    return (Array.isArray(value) ? value : [value]).flatMap(item => {
      const record = node(item);
      return record ? [record] : [];
    });
  });
}

function text(parent: Node | undefined, ...tags: string[]): string | undefined {
  for (const tag of tags) {
    const value = parent?.[tag];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function amount(parent: Node | undefined, ...tags: string[]): number | undefined {
  const value = text(parent, ...tags);
  if (!value || !/^-?\d+(\.\d+)?$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= Number.MAX_SAFE_INTEGER ? number : undefined;
}

function flag(parent: Node | undefined, ...tags: string[]): boolean | undefined {
  const value = text(parent, ...tags)?.toLowerCase();
  if (value === "true" || value === "1" || value === "x") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

function reported<T extends object>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return entries.length ? Object.fromEntries(entries) as T : undefined;
}

function reportedRows<Output>(rows: Node[], map: (row: Node) => Output | undefined): Output[] | undefined {
  const values = rows.map(map).filter(item => item !== undefined);
  return values.length ? values : undefined;
}

function balance(parent: Node | undefined, group: string, prefix?: string): Balances | undefined {
  const row = child(parent, group);
  return reported({
    start: amount(row, "BOYAmt") ?? (prefix ? amount(parent, `${prefix}BOYAmt`) : undefined),
    end: amount(row, "EOYAmt") ?? (prefix ? amount(parent, `${prefix}EOYAmt`) : undefined),
  });
}

function name(parent: Node | undefined, ...tags: string[]): string | undefined {
  const individual = text(parent, "PersonNm", "PersonName", ...tags);
  if (individual) return individual;
  for (const tag of tags) {
    const business = child(parent, tag);
    const lines = [text(business, "BusinessNameLine1Txt"), text(business, "BusinessNameLine2Txt")].filter(Boolean);
    if (lines.length) return lines.join(" ");
  }
  return undefined;
}

function officer(row: Node): Officer | undefined {
  return reported({
    name: name(row, "BusinessName"),
    title: text(row, "TitleTxt"),
    hoursPerWeek: amount(row, "AverageHoursPerWeekRt", "AverageHrsPerWkDevotedToPosRt"),
    officer: flag(row, "OfficerInd"),
    directorOrTrustee: flag(row, "IndividualTrusteeOrDirectorInd", "InstitutionalTrusteeInd"),
    keyEmployee: flag(row, "KeyEmployeeInd"),
    former: flag(row, "FormerOfcrDirectorTrusteeInd"),
    compensation: amount(row, "CompensationAmt"),
    reportableCompensation: amount(row, "ReportableCompFromOrgAmt"),
    relatedOrganizationCompensation: amount(row, "ReportableCompFromRltdOrgAmt"),
    otherCompensation: amount(row, "OtherCompensationAmt"),
    benefits: amount(row, "EmployeeBenefitProgramAmt"),
    expenseAllowance: amount(row, "ExpenseAccountOtherAllwncAmt"),
  });
}

function contractor(row: Node): Contractor | undefined {
  const party = child(row, "ContractorName") ?? row;
  return reported({
    name: name(party, "BusinessName", "ContractorBusinessName") ?? text(row, "ContractorName"),
    services: text(row, "ServicesDesc", "ServiceTypeTxt"),
    compensation: amount(row, "CompensationAmt"),
  });
}

function grant(row: Node): Grant | undefined {
  return reported({
    recipient: name(row, "RecipientBusinessName", "RecipientName", "RecipientNm", "BusinessName"),
    region: text(row, "RegionTxt"),
    purpose: text(row, "PurposeOfGrantTxt", "GrantOrContributionPurposeTxt", "GrantOrContributionPurpose"),
    cash: amount(row, "CashGrantAmt"),
    noncash: amount(row, "NonCashAssistanceAmt"),
    amount: amount(row, "GrantOrContributionAmt", "AmountAmt"),
    recipients: amount(row, "RecipientCnt", "TotalRecipientCnt"),
  });
}

function standard(main: Node, data: Node): Partial<ReturnFacts> {
  const domestic = child(data, "IRS990ScheduleI");
  const foreign = child(data, "IRS990ScheduleF");
  return {
    money: reported({
      revenue: amount(main, "CYTotalRevenueAmt") ?? amount(child(main, "TotalRevenueGrp"), "TotalRevenueColumnAmt"),
      expenses: amount(main, "CYTotalExpensesAmt") ?? amount(child(main, "TotalFunctionalExpensesGrp"), "TotalAmt"),
      contributionsReceived: amount(main, "CYContributionsGrantsAmt", "TotalContributionsAmt"),
      governmentGrantsReceived: amount(main, "GovernmentGrantsAmt"),
      grossReceipts: amount(main, "GrossReceiptsAmt"),
      assets: balance(main, "TotalAssetsGrp", "TotalAssets"),
      liabilities: balance(main, "TotalLiabilitiesGrp", "TotalLiabilities"),
      netAssets: balance(main, "TotalNetAssetsFundBalanceGrp", "NetAssetsOrFundBalances"),
    }),
    officers: reportedRows(groups(main, "Form990PartVIISectionAGrp"), officer),
    contractors: reportedRows(groups(main, "ContractorCompensationGrp"), contractor),
    grants: reported({
      totalPaid: amount(main, "CYGrantsAndSimilarPaidAmt"),
      domesticOrganizationsPaid: amount(child(main, "GrantsToDomesticOrgsGrp"), "TotalAmt"),
      domesticIndividualsPaid: amount(child(main, "GrantsToDomesticIndividualsGrp"), "TotalAmt"),
      foreignPaid: amount(child(main, "ForeignGrantsGrp"), "TotalAmt"),
      domesticOrganizations: reportedRows(groups(domestic, "RecipientTable"), grant),
      domesticIndividuals: reportedRows(groups(domestic, "GrantsOtherAsstToIndivInUSGrp"), grant),
      foreignOrganizations: reportedRows(groups(foreign, "GrantsToOrgOutsideUSGrp"), grant),
      foreignIndividuals: reportedRows(groups(foreign, "ForeignIndividualsGrantsGrp"), grant),
    }),
    property: reported({
      landBuildingsEquipmentNet: balance(main, "LandBldgEquipBasisNetGrp"),
      cost: amount(main, "LandBldgEquipCostOrOtherBssAmt"),
      accumulatedDepreciation: amount(main, "LandBldgEquipAccumDeprecAmt"),
    }),
    debts: reported({
      securedMortgagesAndNotes: balance(main, "MortgNotesPyblScrdInvstPropGrp"),
      unsecuredNotesAndLoans: balance(main, "UnsecuredNotesLoansPayableGrp"),
      taxExemptBonds: balance(main, "TaxExemptBondLiabilitiesGrp"),
    }),
  };
}

function shortForm(main: Node): Partial<ReturnFacts> {
  return {
    money: reported({
      revenue: amount(main, "TotalRevenueAmt"),
      expenses: amount(main, "TotalExpensesAmt"),
      contributionsReceived: amount(main, "ContributionsGiftsGrantsEtcAmt"),
      grossReceipts: amount(main, "GrossReceiptsAmt"),
      assets: balance(main, "Form990TotalAssetsGrp"),
      liabilities: balance(main, "SumOfTotalLiabilitiesGrp"),
      netAssets: balance(main, "NetAssetsOrFundBalancesGrp", "NetAssetsOrFundBalances"),
    }),
    officers: reportedRows(groups(main, "OfficerDirectorTrusteeEmplGrp", "HighestPaidEmployeeGrp"), officer),
    contractors: reportedRows(groups(main, "ContractorCompensationGrp", "CompensationOfHghstPdCntrctGrp", "HighestPaidContractorGrp"), contractor),
    grants: reported({ totalPaid: amount(main, "GrantsAndSimilarAmountsPaidAmt", "GrantsAndSimilarAmountsAmt", "GrantsAndAllocationsAmt") }),
    property: reported({ landBuildingsEquipmentNet: balance(main, "LandAndBuildingsGrp") }),
  };
}

function foundation(main: Node): Partial<ReturnFacts> {
  const analysis = child(main, "AnalysisOfRevenueAndExpenses");
  const balanceSheet = child(main, "Form990PFBalanceSheetsGrp");
  const people = child(main, "OfficerDirTrstKeyEmplInfoGrp");
  const grantInfo = child(main, "SupplementaryInformationGrp");
  return {
    money: reported({
      revenue: amount(analysis, "TotalRevAndExpnssAmt", "TotalRevenueAndExpensesAmt", "TotalRevenueAmt"),
      expenses: amount(analysis, "TotExpensesRevAndExpnssAmt", "TotalExpensesAndDisbursAmt", "TotalExpensesAmt"),
      contributionsReceived: amount(analysis, "ContriRcvdRevAndExpnssAmt", "ContributionsGiftsGrantsAmt"),
      assets: balance(balanceSheet, "TotalAssetsGrp", "TotalAssets"),
      liabilities: balance(balanceSheet, "TotalLiabilitiesGrp", "TotalLiabilities"),
      netAssets: balance(balanceSheet, "TotalNetAssetsGrp", "TotNetAstOrFundBalances"),
    }),
    officers: reportedRows(groups(people, "OfficerDirTrstKeyEmplGrp"), officer),
    contractors: reportedRows(groups(people, "CompensationOfHghstPdCntrctGrp"), contractor),
    grants: reported({
      totalPaid: amount(grantInfo, "TotalGrantOrContriPdDurYrAmt") ?? amount(analysis, "ContriPaidRevAndExpnssAmt"),
      foundationGrantsPaid: reportedRows(groups(grantInfo, "GrantOrContributionPdDurYrGrp", "GrantOrContributionPaidDurYrGrp"), grant),
      foundationGrantsApproved: reportedRows(groups(grantInfo, "GrantOrContriApprvForFutGrp", "GrantOrContributionApprvFutGrp"), grant),
      approvedForFuturePayment: amount(grantInfo, "TotalGrantOrContriApprvFutAmt"),
    }),
    property: reported({
      landBuildingsEquipmentNet: balance(balanceSheet, "LandBldgEquipGrp", "LandBldgEquip"),
      landBuildingsHeldForInvestment: balance(balanceSheet, "LandBldgInvestmentsGrp", "LandBldgInvestments"),
      investmentPropertyFairMarketValueEnd: amount(balanceSheet, "LandBldgInvestmentsEOYFMVAmt"),
      cost: amount(balanceSheet, "LandBldgEquipCostOrOtherBssAmt"),
      accumulatedDepreciation: amount(balanceSheet, "LandBldgEquipAccumDeprecAmt"),
    }),
    debts: reported({ mortgagesAndOtherNotes: balance(balanceSheet, "MortgagesAndNotesPayableGrp", "MortgagesAndNotesPayable") }),
  };
}

export function formLabel(form: Form): string {
  return form === "990" ? "990" : form.replace("990", "990-");
}

export function parseReturn(bytes: Buffer, form: Form): ReturnFacts {
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (/<!DOCTYPE/i.test(xml)) throw new Error("IRS filing XML must not contain a DOCTYPE");
  if (XMLValidator.validate(xml) !== true) throw new Error("Invalid IRS filing XML");
  const document = node(parser.parse(xml));
  const root = child(document, "Return");
  const header = child(root, "ReturnHeader");
  const data = child(root, "ReturnData");
  const main = child(data, `IRS${form}`);
  if (!header || !data || !main || (text(header, "ReturnTypeCd") ?? form) !== form) {
    throw new Error(`IRS filing does not contain the expected Form ${formLabel(form)}`);
  }
  const ein = text(child(header, "Filer"), "EIN");
  if (!ein || !/^\d{9}$/.test(ein)) throw new Error("IRS filing XML has no valid filer EIN");
  const limitations = ["The return names neither the lender nor the due date for these debt balances."];
  if (form === "990EZ") limitations.push("Form 990-EZ does not separate loans. It reports total liabilities.");
  if (form === "990PF") limitations.push("Form 990-PF reports mortgages and other notes payable together.");
  const facts = form === "990" ? standard(main, data) : form === "990EZ" ? shortForm(main) : foundation(main);
  return reported({
    ...facts,
    ein, form, limitations,
    taxPeriodStart: text(header, "TaxPeriodBeginDt"),
    taxPeriodEnd: text(header, "TaxPeriodEndDt"),
    amended: flag(main, "AmendedReturnInd") ?? flag(header, "AmendedReturnInd"),
  })!;
}
