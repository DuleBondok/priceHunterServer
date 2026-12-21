/**
 * Link Leon NewProducts → StandardizedProduct via barcode (same idea as ZT
 * after scrape: reuse barcodes already on other stores' Products).
 *
 * 1) Fetch Leon cenovnik (one object is enough for name↔barcode)
 * 2) Match NewProducts by normalizedName
 * 3) ProductBarcode → Product.standardizedProductId
 * 4) confirmNewProductMatch + syncProductBarcodes
 * 5) Keyword-categorize leftover NewProducts (no SP yet)
 *
 *   npx ts-node --transpile-only scripts/link-leon-by-barcode.ts
 *   npx ts-node --transpile-only scripts/link-leon-by-barcode.ts --dry-run
 *   npx ts-node --transpile-only scripts/link-leon-by-barcode.ts --skip-categorize
 */
import "dotenv/config";
import prisma from "../prismaClient";
import {
  confirmNewProductMatch,
  normalizeName,
  syncProductBarcodes,
} from "../productService";
import { scrapeLeonObject } from "../scrapers/leonCompleteScraper";
import {
  leonCategoryFor,
  productCategoryFromMainCategory,
} from "../scrapers/leonCategories";
import { LEON_SCRAPE_CODES, LEON_STORE_NAME } from "../scrapers/leonLocations";

const STORE = LEON_STORE_NAME;
const dryRun = process.argv.includes("--dry-run");
const skipCategorize = process.argv.includes("--skip-categorize");

async function loadLeonNameBarcodeMap(): Promise<Map<string, string>> {
  const code = LEON_SCRAPE_CODES[0] ?? 12;
  console.log(`[leon-link] Fetching Leon object ${code} for barcodes…`);
  const rows = await scrapeLeonObject(code);
  const byNorm = new Map<string, string>();
  for (const r of rows) {
    const key = normalizeName(r.name);
    if (!key || !r.barcode) continue;
    if (!byNorm.has(key)) byNorm.set(key, r.barcode);
  }
  console.log(`[leon-link] API rows=${rows.length} unique names=${byNorm.size}`);
  return byNorm;
}

async function linkByBarcode(): Promise<{
  linked: number;
  noBarcode: number;
  noSp: number;
  errors: number;
}> {
  const nameToBarcode = await loadLeonNameBarcodeMap();
  const pending = await prisma.newProducts.findMany({
    where: { store: STORE },
    select: {
      id: true,
      name: true,
      normalizedName: true,
      category: true,
    },
  });
  console.log(`[leon-link] NewProducts pending: ${pending.length}`);

  const withBarcode: Array<{
    id: number;
    name: string;
    normalizedName: string;
    barcode: string;
  }> = [];
  let noBarcode = 0;
  for (const p of pending) {
    const barcode =
      nameToBarcode.get(p.normalizedName) ??
      nameToBarcode.get(normalizeName(p.name));
    if (!barcode) {
      noBarcode++;
      continue;
    }
    withBarcode.push({
      id: p.id,
      name: p.name,
      normalizedName: p.normalizedName,
      barcode,
    });
  }
  console.log(
    `[leon-link] With API barcode: ${withBarcode.length}, without: ${noBarcode}`,
  );

  const barcodes = [...new Set(withBarcode.map((r) => r.barcode))];
  const barcodeHits = await prisma.productBarcode.findMany({
    where: { barcode: { in: barcodes } },
    select: {
      barcode: true,
      product: {
        select: {
          standardizedProductId: true,
          standardizedProduct: { select: { id: true, mainCategory: true } },
        },
      },
    },
  });

  /** barcode → first SP with standardizedProductId */
  const barcodeToSp = new Map<
    string,
    { id: number; mainCategory: string | null }
  >();
  for (const hit of barcodeHits) {
    const spId = hit.product.standardizedProductId;
    const sp = hit.product.standardizedProduct;
    if (!spId || !sp) continue;
    if (!barcodeToSp.has(hit.barcode)) {
      barcodeToSp.set(hit.barcode, {
        id: sp.id,
        mainCategory: sp.mainCategory,
      });
    }
  }
  console.log(
    `[leon-link] Barcodes with SP in DB: ${barcodeToSp.size} / ${barcodes.length}`,
  );

  let linked = 0;
  let noSp = 0;
  let errors = 0;

  for (const row of withBarcode) {
    const sp = barcodeToSp.get(row.barcode);
    if (!sp) {
      noSp++;
      continue;
    }

    const category =
      productCategoryFromMainCategory(sp.mainCategory) ??
      leonCategoryFor(row.name) ??
      "Groceries";

    if (dryRun) {
      if (linked < 5) {
        console.log(
          `  [dry] #${row.id} "${row.name.slice(0, 50)}" bc=${row.barcode} → SP ${sp.id} cat=${category}`,
        );
      }
      linked++;
      continue;
    }

    try {
      await prisma.newProducts.update({
        where: { id: row.id },
        data: { category },
      });
      const { product } = await confirmNewProductMatch(row.id, sp.id);
      await syncProductBarcodes(product.id, [row.barcode]);
      linked++;
      if (linked % 50 === 0) {
        console.log(`[leon-link] linked ${linked}…`);
      }
    } catch (err) {
      errors++;
      const msg = err instanceof Error ? err.message : String(err);
      if (errors <= 8) {
        console.warn(`[leon-link] skip #${row.id}: ${msg}`);
      }
    }
  }

  return { linked, noBarcode, noSp, errors };
}

async function categorizeRemaining(): Promise<{ updated: number; skipped: number }> {
  const pending = await prisma.newProducts.findMany({
    where: { store: STORE },
    select: { id: true, name: true, category: true },
  });
  let updated = 0;
  let skipped = 0;
  const ops: Array<{ id: number; category: string }> = [];

  for (const p of pending) {
    const cat = leonCategoryFor(p.name);
    if (!cat) {
      skipped++;
      continue;
    }
    if (cat === p.category) continue;
    ops.push({ id: p.id, category: cat });
  }

  if (dryRun) {
    console.log(
      `[leon-link] categorize dry-run: would update ${ops.length}, skip(null)=${skipped}`,
    );
    return { updated: ops.length, skipped };
  }

  for (let i = 0; i < ops.length; i += 100) {
    const batch = ops.slice(i, i + 100);
    await Promise.all(
      batch.map((o) =>
        prisma.newProducts.update({
          where: { id: o.id },
          data: { category: o.category },
        }),
      ),
    );
    updated += batch.length;
  }
  return { updated, skipped };
}

async function main() {
  console.log(
    `[leon-link] store=${STORE} dryRun=${dryRun} skipCategorize=${skipCategorize}`,
  );
  const link = await linkByBarcode();
  console.log(
    `[leon-link] DONE link: linked=${link.linked} noBarcode=${link.noBarcode} noSp=${link.noSp} errors=${link.errors}`,
  );

  if (!skipCategorize) {
    const cat = await categorizeRemaining();
    console.log(
      `[leon-link] DONE categorize remaining: updated=${cat.updated} skippedNull=${cat.skipped}`,
    );
  }

  const left = await prisma.newProducts.count({ where: { store: STORE } });
  const products = await prisma.product.count({ where: { store: STORE } });
  console.log(`[leon-link] remaining NewProducts=${left}, Products=${products}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
