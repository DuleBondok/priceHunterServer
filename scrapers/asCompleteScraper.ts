/**
 * AS Trgovina complete scraper (HTTP JSON API — no Puppeteer).
 * Walks leaf subcategories from asCategories.ts via /api/category-products/{id}.
 * API: https://api.astrgovina.rs/api/
 */
import axios from "axios";
import { ProductData, saveProducts } from "../productService";
import { formatPriceRsd } from "./univerexportPriceUtils";
import {
  AS_COMPLETE_CATEGORIES,
  AsCategoryEntry,
} from "./asCategories";

const STORE_NAME = "AS";
const API_BASE = "https://api.astrgovina.rs/api";
const REQUEST_TIMEOUT_MS = 45000;
const REQUEST_DELAY_MS = 80;

type AsApiProduct = {
  id: number;
  barcode?: string | null;
  name?: string | null;
  slug?: string | null;
  price?: number | string | null;
  web_price?: number | string | null;
  image?: string | null;
  category?: string | null;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseMoney(raw: number | string | null | undefined): number | null {
  if (raw == null || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).replace(",", "."));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

function mapProduct(row: AsApiProduct, category: string): ProductData | null {
  const name = String(row.name || "").trim();
  if (!name) return null;

  const sale = parseMoney(row.price);
  const old = parseMoney(row.web_price);

  return {
    name,
    price: sale != null ? formatPriceRsd(sale) : null,
    priceBeforeDiscount:
      old != null && sale != null && old > sale ? old : null,
    availability: sale != null ? "in_stock" : "out_of_stock",
    image: row.image ? String(row.image).trim() : "",
    store: STORE_NAME,
    category,
  };
}

function unwrapProductList(payload: unknown): AsApiProduct[] {
  if (Array.isArray(payload)) return payload as AsApiProduct[];
  if (payload && typeof payload === "object") {
    const data = (payload as { data?: unknown }).data;
    if (Array.isArray(data)) return data as AsApiProduct[];
  }
  return [];
}

async function fetchCategoryProducts(categoryId: number): Promise<AsApiProduct[]> {
  const { data } = await axios.get(`${API_BASE}/category-products/${categoryId}`, {
    timeout: REQUEST_TIMEOUT_MS,
    headers: {
      Accept: "application/json",
      "User-Agent": "PricelyASScraper/1.0",
    },
  });
  return unwrapProductList(data);
}

async function scrapeAsCategory(entry: AsCategoryEntry): Promise<ProductData[]> {
  const rows = await fetchCategoryProducts(entry.id);
  const unique = new Map<string, ProductData>();

  for (const row of rows) {
    const product = mapProduct(row, entry.category);
    if (!product) continue;

    const key = String(row.id || product.name).trim().toLowerCase();
    const existing = unique.get(key);
    if (!existing) {
      unique.set(key, product);
      continue;
    }
    if (!existing.price && product.price) {
      unique.set(key, product);
    }
  }

  return Array.from(unique.values());
}

export async function scrapeAsCompleteProducts(): Promise<ProductData[]> {
  const allCategories = AS_COMPLETE_CATEGORIES;
  const limitRaw = process.env.AS_CATEGORY_LIMIT;
  const limit =
    limitRaw != null && String(limitRaw).trim() !== ""
      ? Math.max(1, Number.parseInt(String(limitRaw), 10) || allCategories.length)
      : allCategories.length;
  const categories = allCategories.slice(0, limit);

  console.log(`[AS] Starting scrape of ${categories.length} leaf subcategories…`);

  const globalUnique = new Map<string, ProductData>();

  for (let i = 0; i < categories.length; i++) {
    const entry = categories[i];
    console.log(
      `[AS] (${i + 1}/${categories.length}) ${entry.id} — ${entry.label} → ${entry.category}`,
    );

    try {
      const products = await scrapeAsCategory(entry);
      for (const product of products) {
        const key = product.name.toLowerCase();
        if (!globalUnique.has(key)) {
          globalUnique.set(key, product);
        }
      }
      console.log(`[AS] ${entry.label}: ${products.length} products`);
    } catch (err) {
      console.error(`[AS] ${entry.id} (${entry.label}) failed:`, err);
    }

    await sleep(REQUEST_DELAY_MS);
  }

  const allProducts = Array.from(globalUnique.values());
  console.log(`[AS] Total collected: ${allProducts.length}`);

  await saveProducts(allProducts, {
    clearMissingForStore: true,
    clearMissingOnlyForCategories: [
      ...new Set(categories.map((c) => c.category)),
    ],
  });

  return allProducts;
}

export default {
  scrapeAsCompleteProducts,
  AS_COMPLETE_CATEGORIES,
  STORE_NAME,
};

function runIfExecutedDirectly(): void {
  const entryBase = (process.argv[1] ?? "").split(/[/\\]/).pop() ?? "";
  if (!entryBase.includes("asCompleteScraper")) {
    return;
  }

  console.log("AS complete scraper starting…");

  scrapeAsCompleteProducts()
    .then((products) => {
      console.log(`AS complete scraping finished (${products.length} products).`);
      process.exit(0);
    })
    .catch((err) => {
      console.error("AS complete scraping failed:", err);
      process.exit(1);
    });
}

runIfExecutedDirectly();
