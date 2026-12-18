/**
 * Leon diskont complete scraper (HTTP JSON API — no Puppeteer).
 * Source: https://www.leon.co.rs/api/cenovnik.php
 *
 * One Product per barcode/name across scraped objects; per-object prices go to
 * StoreLocationPrice (same pattern as Zlatan Trag). Niš first.
 *
 *   npx ts-node --transpile-only scrapers/leonCompleteScraper.ts
 *   npx ts-node --transpile-only scrapers/leonCompleteScraper.ts --dry-run
 */
import axios from "axios";
import prisma from "../prismaClient";
import { ProductData, normalizeName, saveProducts } from "../productService";
import { formatPriceRsd } from "./univerexportPriceUtils";
import {
  LEON_LOCATIONS,
  LEON_SCRAPE_CODES,
  LEON_STORE_NAME,
} from "./leonLocations";
import { leonCategoryFor } from "./leonCategories";

const STORE_NAME = LEON_STORE_NAME;
const API_BASE = "https://www.leon.co.rs/api/cenovnik.php";
const PAGE_SIZE = 500;
const REQUEST_DELAY_MS = 120;
const REQUEST_TIMEOUT_MS = 60_000;

export type LeonRow = {
  code: number;
  barcode: string;
  name: string;
  price: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePrice(raw: unknown): number | null {
  const n = Number(String(raw ?? "").replace(",", ".").replace(/[^\d.-]/g, ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

function normalizeBarcode(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 14) return null;
  return digits;
}

async function resolveCodesToScrape(): Promise<number[]> {
  const fromStores = await prisma.store.findMany({
    where: { name: STORE_NAME, storeCode: { not: null } },
    select: { storeCode: true },
  });
  const skip = new Set(
    LEON_LOCATIONS.filter((l) => l.scrape === false).map((l) => l.code),
  );
  const codes = new Set(LEON_SCRAPE_CODES);
  for (const row of fromStores) {
    const n = Number(row.storeCode);
    if (Number.isInteger(n) && n > 0 && !skip.has(n)) codes.add(n);
  }
  return [...codes].sort((a, b) => a - b);
}

type ApiPayload = {
  success?: boolean;
  rows?: unknown[][];
  total?: number;
  page?: number;
  pages?: number;
  error?: string;
};

async function fetchPage(objects: string, page: number): Promise<ApiPayload> {
  const { data } = await axios.get<ApiPayload>(API_BASE, {
    params: { objects, page, limit: PAGE_SIZE },
    timeout: REQUEST_TIMEOUT_MS,
    headers: {
      Accept: "application/json",
      "User-Agent": "PricelyLeonScraper/1.0",
    },
  });
  return data;
}

async function fetchPageWithRetry(objects: string, page: number): Promise<ApiPayload> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchPage(objects, page);
    } catch (err) {
      if (attempt >= 3) throw err;
      await sleep(1500 * attempt);
    }
  }
}

export async function scrapeLeonObject(code: number): Promise<LeonRow[]> {
  const objects = String(code);
  const first = await fetchPageWithRetry(objects, 1);
  if (!first.success || !Array.isArray(first.rows)) {
    throw new Error(`Leon obj ${code}: ${first.error || "bad response"}`);
  }
  const pages = Math.max(1, Number(first.pages) || 1);
  const out: LeonRow[] = [];

  const ingest = (rows: unknown[][]) => {
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 4) continue;
      const barcode = normalizeBarcode(row[1]);
      const name = String(row[2] ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const price = parsePrice(row[3]);
      if (!barcode || !name || price == null) continue;
      out.push({ code, barcode, name, price });
    }
  };

  ingest(first.rows);
  for (let page = 2; page <= pages; page++) {
    const data = await fetchPageWithRetry(objects, page);
    if (!data.success || !Array.isArray(data.rows)) {
      throw new Error(`Leon obj ${code} page ${page}: bad response`);
    }
    ingest(data.rows);
    await sleep(REQUEST_DELAY_MS);
  }
  return out;
}

function mostCommon<T>(values: T[]): T {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/**
 * One Product per barcode (preferred) / name. Chain-level price = most common
 * among objects (ties → lowest). Per-object prices → StoreLocationPrice.
 */
export function mergeRowsToProducts(rows: LeonRow[]): ProductData[] {
  const byKey = new Map<string, LeonRow[]>();
  for (const row of rows) {
    const key = row.barcode || normalizeName(row.name);
    if (!key) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }

  const products: ProductData[] = [];
  for (const group of byKey.values()) {
    const sorted = [...group].sort((a, b) => a.price - b.price);
    const price = mostCommon(sorted.map((r) => r.price));
    const rep = sorted.find((r) => r.price === price) ?? sorted[0];
    const category = leonCategoryFor(rep.name);
    if (!category) continue;
    products.push({
      name: rep.name,
      price: formatPriceRsd(price),
      priceBeforeDiscount: null,
      availability: "in_stock",
      image: "",
      store: STORE_NAME,
      category,
      barcodes: [rep.barcode],
    });
  }
  return products;
}

async function saveStorePrices(rows: LeonRow[], keptNames: Set<string>): Promise<void> {
  const seenAt = new Date();
  const records = rows
    .filter((r) => keptNames.has(normalizeName(r.name)))
    .map((r) => ({
      store: STORE_NAME,
      storeCode: String(r.code),
      normalizedName: normalizeName(r.name),
      name: r.name,
      price: formatPriceRsd(r.price),
      priceBeforeDiscount: null as number | null,
      isAvailable: true,
      offerEndsOn: null as string | null,
      lastSeenAt: seenAt,
    }));

  const unique = new Map(records.map((r) => [`${r.normalizedName}|${r.storeCode}`, r]));
  const list = [...unique.values()];
  await prisma.$transaction(
    async (tx) => {
      await tx.storeLocationPrice.deleteMany({ where: { store: STORE_NAME } });
      for (let i = 0; i < list.length; i += 1000) {
        await tx.storeLocationPrice.createMany({ data: list.slice(i, i + 1000) });
      }
    },
    { timeout: 120_000 },
  );
  console.log(`[Leon] Store prices saved: ${list.length}`);
}

export async function scrapeLeonCompleteProducts(options?: {
  dryRun?: boolean;
}): Promise<ProductData[]> {
  const codes = await resolveCodesToScrape();
  console.log(`[Leon] Scraping objects: ${codes.join(", ")}`);

  const allRows: LeonRow[] = [];
  for (const code of codes) {
    const rows = await scrapeLeonObject(code);
    console.log(`[Leon] obj ${code}: ${rows.length} rows`);
    allRows.push(...rows);
    await sleep(REQUEST_DELAY_MS);
  }

  const products = mergeRowsToProducts(allRows);
  console.log(`[Leon] Total collected: ${products.length} products from ${allRows.length} rows`);

  if (options?.dryRun) {
    const byBc = new Map<string, Set<number>>();
    for (const r of allRows) {
      byBc.set(r.barcode, (byBc.get(r.barcode) ?? new Set()).add(r.price));
    }
    const differing = [...byBc.values()].filter((s) => s.size > 1).length;
    console.log(
      `[Leon] Distinct barcodes: ${byBc.size}, with different price between objects: ${differing}`,
    );
    return products;
  }

  await saveProducts(products, {
    clearMissingForStore: true,
    clearMissingOnlyForCategories: [
      ...new Set(products.map((p) => p.category)),
    ],
  });
  await saveStorePrices(
    allRows,
    new Set(products.map((p) => normalizeName(p.name))),
  );
  return products;
}

export default {
  scrapeLeonCompleteProducts,
  STORE_NAME,
  LEON_SCRAPE_CODES,
};

function runIfExecutedDirectly(): void {
  const entryBase = (process.argv[1] ?? "").split(/[/\\]/).pop() ?? "";
  if (!entryBase.includes("leonCompleteScraper")) return;

  const dryRun = process.argv.includes("--dry-run");
  console.log(`Leon complete scraper starting${dryRun ? " (dry run)" : ""}…`);
  scrapeLeonCompleteProducts({ dryRun })
    .then((products) => {
      console.log(`Leon complete scraping finished (${products.length} products).`);
      process.exit(0);
    })
    .catch((err) => {
      console.error("Leon complete scraping failed:", err);
      process.exit(1);
    });
}

runIfExecutedDirectly();
