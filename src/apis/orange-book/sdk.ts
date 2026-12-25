/**
 * FDA Orange Book SDK — Approved Drug Products with Therapeutic Equivalence
 * Evaluations, plus their patent and exclusivity data.
 *
 * Source: {@link https://www.fda.gov/drugs/drug-approvals-and-databases/orange-book-data-files}
 *
 * The Orange Book is published only as a ~1MB ZIP of tilde-delimited text
 * files (no query API). It's small, so this fetches and parses it into memory
 * (no SQLite, works on any Node) and answers drug/patent lookups locally.
 * No API key.
 */

import { bulkDownload, bulkSnapshot, requireColumns, unzipEntries } from "../../shared/bulk.js";

const URL = "https://www.fda.gov/media/76860/download?attachment";
const MEMO_TTL = 24 * 60 * 60 * 1000;

export interface OrangeBookProduct {
  ingredient: string;
  tradeName: string;
  applicant: string;
  strength: string;
  dosageRoute: string;
  applType: string;      // N (NDA / brand) or A (ANDA / generic)
  applNo: string;
  productNo: string;
  teCode: string | null; // therapeutic-equivalence code
  approvalDate: string | null;
  marketingStatus: string; // RX / OTC / DISCN
  referenceListedDrug: boolean;
  exclusivities: OrangeBookExclusivity[] | null;
}

export interface OrangeBookPatent {
  applType: string;
  delistRequested: boolean;
  applNo: string;
  productNo: string;
  patentNo: string;
  expires: string | null;
  drugSubstance: boolean;
  drugProduct: boolean;
  useCode: string | null;
}

export interface OrangeBookExclusivity {
  applType: string;
  applNo: string;
  productNo: string;
  code: string;
  expires: string | null;
}

interface Loaded {
  products: OrangeBookProduct[];
  patents: OrangeBookPatent[];
  exclusivities: OrangeBookExclusivity[] | null;
  sourceLastModified: string;
  fetchedAt: number;
}

function productKey(row: { applType: string; applNo: string; productNo: string }): string {
  return `${row.applType}/${row.applNo}/${row.productNo}`;
}

/** Parse a tilde-delimited file into rows keyed by header name. */
function parseTilde(text: string, fields: string[]): Record<string, string>[] {
  const lines = text.split(/\r?\n/);
  const header = (lines.shift() ?? "").split("~").map(h => h.trim());
  requireColumns(header, fields);
  const out: Record<string, string>[] = [];
  for (const line of lines) {
    if (!line) continue;
    const cells = line.split("~");
    const row: Record<string, string> = {};
    header.forEach((h, i) => { row[h] = (cells[i] ?? "").trim(); });
    out.push(row);
  }
  return out;
}

const snapshot = bulkSnapshot(async (): Promise<Loaded> => {
  const { buffer, lastModified } = await bulkDownload(URL, {}, 32 * 1024 * 1024);
  const filenames = new Set(["products.txt", "patent.txt", "exclusivity.txt"]);
  const entries = new Map([...unzipEntries(buffer, name => filenames.has(name.toLowerCase()))]
    .map(([name, contents]) => [name.toLowerCase(), contents]));
  const prodRaw = entries.get("products.txt");
  const patRaw = entries.get("patent.txt");
  if (!prodRaw || !patRaw) throw new Error("orange-book: expected products.txt and patent.txt in the archive");
  const exclRaw = entries.get("exclusivity.txt");
  const exclusivities = exclRaw ? parseTilde(exclRaw.toString("utf8"),
    ["Appl_Type", "Appl_No", "Product_No", "Exclusivity_Code", "Exclusivity_Date"]).map(r => ({
    applType: r.Appl_Type, applNo: r.Appl_No, productNo: r.Product_No,
    code: r.Exclusivity_Code, expires: r.Exclusivity_Date || null,
  })) : null;
  const byProduct = new Map<string, OrangeBookExclusivity[]>();
  for (const entry of exclusivities ?? []) {
    const key = productKey(entry);
    const records = byProduct.get(key) ?? [];
    records.push(entry);
    byProduct.set(key, records);
  }

  const products: OrangeBookProduct[] = parseTilde(prodRaw.toString("utf8"), ["Appl_No", "Ingredient", "Trade_Name"]).map(r => ({
    ingredient: r.Ingredient ?? "",
    tradeName: r.Trade_Name ?? "",
    applicant: r.Applicant_Full_Name || r.Applicant || "",
    strength: r.Strength ?? "",
    dosageRoute: r["DF;Route"] ?? "",
    applType: r.Appl_Type ?? "",
    applNo: r.Appl_No ?? "",
    productNo: r.Product_No ?? "",
    teCode: r.TE_Code || null,
    approvalDate: r.Approval_Date || null,
    marketingStatus: r.Type ?? "",
    referenceListedDrug: (r.RLD ?? "").toLowerCase() === "yes",
    exclusivities: exclusivities ? byProduct.get(productKey({
      applType: r.Appl_Type, applNo: r.Appl_No, productNo: r.Product_No,
    })) ?? [] : null,
  }));
  const patents: OrangeBookPatent[] = parseTilde(patRaw.toString("utf8"), ["Appl_No", "Patent_No"]).map(r => ({
    applType: r.Appl_Type ?? "",
    delistRequested: r.Delist_Flag?.toUpperCase() === "Y",
    applNo: r.Appl_No ?? "",
    productNo: r.Product_No ?? "",
    patentNo: r.Patent_No ?? "",
    expires: r.Patent_Expire_Date_Text || null,
    drugSubstance: (r.Drug_Substance_Flag ?? "").toUpperCase() === "Y",
    drugProduct: (r.Drug_Product_Flag ?? "").toUpperCase() === "Y",
    useCode: r.Patent_Use_Code || null,
  }));

  if (!products.length || !patents.length) throw new Error("orange-book: empty dataset");
  return { products, patents, exclusivities, sourceLastModified: lastModified, fetchedAt: Date.now() };
}, MEMO_TTL);

function archiveCoverage(data: Loaded) {
  return {
    exclusivityAvailable: data.exclusivities !== null,
    sourceLastModified: data.sourceLastModified || undefined,
    snapshotFetchedAt: new Date(data.fetchedAt).toISOString(),
    sourceFailed: Date.now() - data.fetchedAt >= MEMO_TTL,
  };
}

/** Search approved products by trade name or active ingredient (substring). */
export async function searchProducts(query: string, limit = 25) {
  const q = query.trim().toUpperCase();
  if (!q) throw new Error("Provide a trade name or active ingredient.");
  const data = await snapshot.get();
  const exact: OrangeBookProduct[] = [];
  const partial: OrangeBookProduct[] = [];
  for (const product of data.products) {
    const trade = product.tradeName.toUpperCase();
    const ingredient = product.ingredient.toUpperCase();
    if (trade === q || ingredient === q || ingredient.split(";").some(chem => chem.trim() === q)) exact.push(product);
    else if (trade.includes(q) || ingredient.includes(q)) partial.push(product);
  }
  const rows = [...exact, ...partial];
  return { rows: rows.slice(0, limit), total: rows.length, ...archiveCoverage(data) };
}

/** Patents (and expiry) listed for an application number. */
export async function patentsForApplication(applNo: string) {
  const input = /^(?:(ANDA|NDA)\s*[-#]?\s*)?(\d{1,6})$/i.exec(applNo.trim());
  if (!input) throw new Error("Provide a one- to six-digit Orange Book application number, optionally prefixed with NDA or ANDA.");
  const no = input[2].padStart(6, "0");
  const type = input[1]?.toUpperCase()[0];
  const data = await snapshot.get();
  const matchesApplication = (row: { applNo: string; applType: string }) => row.applNo === no && (!type || row.applType === type);
  const products = data.products.filter(matchesApplication);
  return {
    product: products[0] ?? null, products, patents: data.patents.filter(matchesApplication),
    exclusivities: data.exclusivities?.filter(matchesApplication) ?? null,
    ...archiveCoverage(data),
  };
}

export function clearCache(): void {
  snapshot.clear();
}
