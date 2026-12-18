/**
 * „Najbolje akcije” at the top of a main category in the app: per city and per main category,
 * up to 8 products, computed by the daily cron after the home shelves and stored in
 * "HomeShelfSnapshot" under its own id ("category-picks"), so the home payload does not grow.
 * The API (Pricely server/categoryPicks.ts) serves one category at a time.
 *
 * Rules (the same akcija rules as „Najveći popusti danas”, homeTopDiscounts.ts):
 * - Only the city's chains; the city's cheapest price must be a live akcija; an inflated regular
 *   price is counted against the other chains' median.
 * - Niche categories stay in (the user opened that category).
 * - At least 10% off.
 * - Ranked by discount, raised for what our users really buy (scanned receipts, last 120 days):
 *   score = pct × (1 + 0.5 × log2(1 + users)). Akcija only with the loyalty card after the others.
 * - Variety: one per brand, at most 3 per chain, at most 2 per subcategory (midCategory).
 *
 *   npx ts-node --transpile-only homeCategoryPicks.ts            (print only)
 *   npx ts-node --transpile-only homeCategoryPicks.ts --write    (save)
 */
import type { PrismaClient } from "@prisma/client";

import prisma from "./prismaClient";
import {
  TOP_DISCOUNT_CITY_CHAINS,
  loadOffers,
  loadSp,
  parsePriceValue,
  rankCityCandidates,
  todayBelgrade,
  toRow,
  type Candidate,
  type TopDiscountRow,
} from "./homeTopDiscounts";

export const CATEGORY_PICKS_SNAPSHOT_ID = "category-picks";

const PICKS_PER_CATEGORY = 8;
const MIN_PICK_PCT = 10;
const MAX_PER_CHAIN = 3;
const MAX_PER_MID = 2;
const POPULAR_DAYS = 120;

export type CategoryPicksSnapshot = {
  computedAt: string;
  /** city → main category (lowercase, trimmed) → picks, best first. */
  byCity: Record<string, Record<string, TopDiscountRow[]>>;
};

const norm = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase();

/** How many different users bought each product (scanned receipts). */
async function loadBuyers(db: PrismaClient): Promise<Map<number, number>> {
  const rows = (await db.$queryRawUnsafe(
    `select rl."standardizedProductId" as id,
            count(distinct coalesce(nullif(rl."userId", ''), rl."userEmail"))::int as users
       from "ReceiptLine" rl
      where rl."standardizedProductId" is not null
        and coalesce(rl."purchasedAt", rl."createdAt") >= now() - ($1::int * interval '1 day')
      group by rl."standardizedProductId"`,
    POPULAR_DAYS,
  )) as Array<{ id: number; users: number }>;
  return new Map(rows.map((r) => [Number(r.id), Number(r.users)]));
}

export const pickScore = (pct: number, users: number) => pct * (1 + 0.5 * Math.log2(1 + Math.max(0, users)));

/** Pure: from the city's candidates, the picks of every main category. */
export function pickPerCategory(
  candidates: Candidate[],
  buyers: Map<number, number>,
  brandOf: (spId: number) => string,
): Map<string, Candidate[]> {
  const byMain = new Map<string, Candidate[]>();
  for (const c of candidates) {
    if (c.pct < MIN_PICK_PCT || !c.mainCategory) continue;
    let list = byMain.get(c.mainCategory);
    if (!list) byMain.set(c.mainCategory, (list = []));
    list.push(c);
  }
  const out = new Map<string, Candidate[]>();
  for (const [main, list] of byMain) {
    list.sort(
      (a, b) =>
        Number(a.card) - Number(b.card) ||
        pickScore(b.pct, buyers.get(b.spId) ?? 0) - pickScore(a.pct, buyers.get(a.spId) ?? 0) ||
        b.abs - a.abs ||
        a.spId - b.spId,
    );
    const picked: Candidate[] = [];
    const brands = new Set<string>();
    const chains = new Map<string, number>();
    const mids = new Map<string, number>();
    for (const c of list) {
      if (picked.length >= PICKS_PER_CATEGORY) break;
      const brand = brandOf(c.spId);
      const chain = norm(c.chain);
      if (brand && brands.has(brand)) continue;
      if ((chains.get(chain) ?? 0) >= MAX_PER_CHAIN) continue;
      if (c.midCategory && (mids.get(c.midCategory) ?? 0) >= MAX_PER_MID) continue;
      picked.push(c);
      if (brand) brands.add(brand);
      chains.set(chain, (chains.get(chain) ?? 0) + 1);
      if (c.midCategory) mids.set(c.midCategory, (mids.get(c.midCategory) ?? 0) + 1);
    }
    if (picked.length > 0) out.set(main, picked);
  }
  return out;
}

export async function computeCategoryPicks(
  db: PrismaClient,
  now: Date = new Date(),
): Promise<CategoryPicksSnapshot> {
  const today = todayBelgrade(now);
  const allChains = [...new Set(Object.values(TOP_DISCOUNT_CITY_CHAINS).flat())];
  const offers = await loadOffers(db, allChains);
  const withAkcija = offers.filter((o) => o.before != null && o.before > parsePriceValue(o.price));
  const sp = await loadSp(db, [...new Set(withAkcija.map((o) => o.spId))]);
  const buyers = await loadBuyers(db);
  const brandOf = (spId: number) => norm(sp.get(spId)?.brand);

  const byCity: CategoryPicksSnapshot["byCity"] = {};
  for (const [city, chains] of Object.entries(TOP_DISCOUNT_CITY_CHAINS)) {
    const keys = new Set(chains.map(norm));
    const cityOffers = offers.filter((o) => keys.has(norm(o.chain)));
    const { candidates, byProduct } = rankCityCandidates(cityOffers, sp, today, { keepNiche: true });
    const perMain = pickPerCategory(candidates, buyers, brandOf);
    const cats: Record<string, TopDiscountRow[]> = {};
    for (const [main, picks] of perMain) {
      cats[main] = picks
        .map((c) => {
          const info = sp.get(c.spId);
          const chainsOf = byProduct.get(c.spId);
          return info && chainsOf ? toRow(c, info, chainsOf) : null;
        })
        .filter((r): r is TopDiscountRow => r != null);
    }
    byCity[city] = cats;
  }
  return { computedAt: now.toISOString(), byCity };
}

export async function saveCategoryPicks(db: PrismaClient, snap: CategoryPicksSnapshot): Promise<void> {
  // Same table as the home shelves (created there), its own row.
  await db.$executeRawUnsafe(
    `INSERT INTO "HomeShelfSnapshot" (id, "computedAt", payload, "updatedAt")
     VALUES ($1, $2::timestamptz, $3::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE SET
       "computedAt" = EXCLUDED."computedAt",
       payload = EXCLUDED.payload,
       "updatedAt" = NOW()`,
    CATEGORY_PICKS_SNAPSHOT_ID,
    snap.computedAt,
    JSON.stringify(snap),
  );
}

function summary(snap: CategoryPicksSnapshot): string {
  return Object.entries(snap.byCity)
    .map(
      ([city, cats]) =>
        `${city}: ` +
        Object.entries(cats)
          .map(([main, rows]) => `${main}=${rows.length}`)
          .join(", "),
    )
    .join(" | ");
}

/** After the home shelves; never fails the scrape run. */
export async function refreshCategoryPicksAfterScrape(db: PrismaClient = prisma): Promise<void> {
  try {
    const started = Date.now();
    const snap = await computeCategoryPicks(db);
    await saveCategoryPicks(db, snap);
    console.log(`[CATEGORY_PICKS] saved in ${Date.now() - started}ms (${summary(snap)})`);
  } catch (err) {
    console.error("[CATEGORY_PICKS] skipped:", err instanceof Error ? err.message : err);
  }
}

if (require.main === module) {
  (async () => {
    const snap = await computeCategoryPicks(prisma);
    for (const [city, cats] of Object.entries(snap.byCity)) {
      console.log(`\n=== ${city} ===`);
      for (const [main, rows] of Object.entries(cats)) {
        console.log(`\n${main} (${rows.length})`);
        for (const r of rows.slice(0, 5)) {
          const t = r.topDiscount;
          const offer = r.products.find((p) => p.store === t.store);
          console.log(
            `  -${Math.round(t.pct)}%  ${r.name}  ${offer?.price ?? "?"} (bilo ${offer?.priceBeforeDiscount ?? "?"}) ${t.store}${t.card ? " 💳" : ""}`,
          );
        }
      }
    }
    if (process.argv.includes("--write")) {
      await saveCategoryPicks(prisma, snap);
      console.log("\n[CATEGORY_PICKS] saved");
    } else {
      console.log("\n[CATEGORY_PICKS] print only (add --write to save)");
    }
  })()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect().catch(() => undefined));
}
