/**
 * „Najveći popusti danas” on the app home, one list per city (computed by the daily cron,
 * stored in "HomeShelfSnapshot" next to the other shelves as `topDiscountsByCity`).
 *
 * Rules:
 * - Only the chains of that city (TOP_DISCOUNT_CITY_CHAINS).
 * - The product's cheapest price in the city must be a real akcija: regular price above it, not
 *   past its end date (an expired akcija still at its akcija price is skipped until the scraper
 *   refreshes it). That one akcija is what the card shows: its price, its regular price struck,
 *   its discount. A bigger akcija somewhere else at a higher price does not count.
 * - A "regular" price far above what the other chains ask for the same product (> 30% over
 *   their median regular price) is not believed: the discount is counted against that median.
 * - Akcija only with the loyalty card (💳): kept, but after all the ordinary ones.
 * - Niche categories (babies, pets, alcohol...) out; at least 5% off.
 * - From the biggest discount down, at most 8 per category (so „Vidi sve” is not all detergent).
 * The home's 8 (one per brand, at most 3 per chain, 2 per category, 2 non-food) are picked by the
 * API (server/topDiscounts.ts), after the admin's changes and without what the home already shows.
 */
import { Prisma, type PrismaClient } from "@prisma/client";

/** Which chains count in which city. */
export const TOP_DISCOUNT_CITY_CHAINS: Record<string, string[]> = {
  nis: ["Maxi", "Idea", "Zlatan Trag", "AS"],
  leskovac: ["Univerexport", "Zlatan Trag", "Idea", "Maxi"],
};

/** Candidates kept per city (the API picks the home's 8 and shows the rest in „Vidi sve”). */
const LIST_LIMIT = 120;
const MIN_DISCOUNT_PCT = 5;
/** Regular price more than this much above the other chains' median regular price → not believed. */
const INFLATED_REGULAR_FACTOR = 1.3;
const LIST_MAX_PER_CATEGORY = 8;

/** Same niche lists as the app (data/products.ts isEverydayProduct). */
const NICHE_MAIN = new Set(["kutak za bebe", "kućni ljubimci", "zdrava hrana", "alkoholna pića"]);
const NICHE_MID = new Set([
  "vino", "rakija", "viski", "sajderi", "likeri", "džin", "vodka", "brendi", "rum", "tekila",
  "energetski napici", "kvas",
  "poklon setovi", "sredstva za brijanje", "brijači", "farbe za kosu", "preparati za suncanje",
  "kondomi i lubrikanti", "nega stopala", "nega lica", "čišćenje lica", "nega tela",
  "kućna oprema", "insekticidi", "nega obuće",
  "suhomesnato rinfuz", "čvarci i svinjska mast", "tortilje", "ratluk", "mešavina začina",
  "sveza riba", "smrznuto meso",
]);

export type TopDiscountOfferRow = {
  id: number;
  store: string;
  price: string | null;
  /** Regular price as counted (the median of the other chains when this chain's was inflated). */
  priceBeforeDiscount: number | null;
  image: string;
  requiresLoyaltyCard?: boolean;
  offerEndsOn?: string | null;
};

export type TopDiscountRow = {
  id: number;
  name: string;
  image: string | null;
  mainCategory: string | null;
  midCategory: string | null;
  subCategory: string | null;
  brand: string | null;
  volume: string | null;
  attributes: unknown;
  products: TopDiscountOfferRow[];
  /** The akcija this product is ranked by (for the admin). */
  topDiscount: { store: string; pct: number; card: boolean; regularCorrected: boolean };
};

export type OfferRow = {
  offerId: number;
  spId: number;
  chain: string;
  price: string | null;
  before: number | null;
  offerEndsOn: string | null;
  card: boolean;
  image: string | null;
};

export type SpRow = {
  id: number;
  name: string;
  image: string | null;
  mainCategory: string | null;
  midCategory: string | null;
  subCategory: string | null;
  brand: string | null;
  volume: string | null;
  attributes: unknown;
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const norm = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase();

export function parsePriceValue(raw: unknown): number {
  if (raw == null || raw === "") return 0;
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : 0;
  const m = String(raw).replace(/\s/g, "").replace(",", ".").match(/\d+(\.\d+)?/);
  const n = m ? parseFloat(m[0]) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** "30.11.2026" / "2026-11-30" → "2026-11-30"; else null. */
function isoDay(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  let m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export function todayBelgrade(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Belgrade" }).format(now);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** One chain's offer for a product, as counted. */
export type ChainOffer = {
  row: OfferRow;
  price: number;
  /** Akcija regular price, only when the akcija is live. */
  before: number | null;
  /** Price without akcija: the regular price, or the price when there is no akcija. */
  regular: number;
};

export type Candidate = {
  spId: number;
  chain: string;
  pct: number;
  abs: number;
  card: boolean;
  regularCorrected: boolean;
  correctedBefore: number;
  mainCategory: string;
  midCategory: string;
};

/**
 * Best akcija of each product among the city's chains (pure: no database).
 * `offers` must already be limited to the city's chains.
 */
export function rankCityCandidates(
  offers: OfferRow[],
  sp: Map<number, SpRow>,
  today: string,
  /** keepNiche: a category page (homeCategoryPicks.ts) keeps babies, pets, alcohol... */
  opts: { keepNiche?: boolean } = {},
): { candidates: Candidate[]; byProduct: Map<number, Map<string, ChainOffer>> } {
  const byProduct = new Map<number, Map<string, ChainOffer>>();
  for (const row of offers) {
    const price = parsePriceValue(row.price);
    if (price <= 0) continue;
    const before = row.before != null && row.before > price ? row.before : null;
    const ends = isoDay(row.offerEndsOn);
    // Expired akcija still at its akcija price: not believed until the scraper refreshes it.
    const expired = before != null && ends != null && ends < today;
    if (expired) continue;
    const offer: ChainOffer = { row, price, before, regular: before ?? price };
    let chains = byProduct.get(row.spId);
    if (!chains) byProduct.set(row.spId, (chains = new Map()));
    const key = norm(row.chain);
    const prev = chains.get(key);
    // Per chain: the cheapest; an ordinary price beats a card-only one at the same price.
    if (!prev || price < prev.price || (price === prev.price && prev.row.card && !row.card)) {
      chains.set(key, offer);
    }
  }

  const candidates: Candidate[] = [];
  for (const [spId, chains] of byProduct) {
    const info = sp.get(spId);
    if (!info) continue;
    const main = norm(info.mainCategory);
    const mid = norm(info.midCategory);
    if (!opts.keepNiche && (NICHE_MAIN.has(main) || NICHE_MID.has(mid))) continue;
    // Only the cheapest price in the city counts (an ordinary one before a card-only one at the
    // same price), and it must be an akcija: the card and the product's page then show the same
    // store, price, regular price and discount. A bigger akcija at a higher price does not count.
    const offersList = [...chains.entries()];
    offersList.sort((x, y) => x[1].price - y[1].price || Number(x[1].row.card) - Number(y[1].row.card));
    const [key, offer] = offersList[0];
    if (offer.before == null) continue;
    const others = offersList.filter(([k]) => k !== key).map(([, o]) => o.regular);
    const med = median(others);
    let reference = offer.before;
    let corrected = false;
    if (med != null && offer.before > med * INFLATED_REGULAR_FACTOR) {
      reference = med;
      corrected = true;
    }
    if (!(reference > offer.price)) continue;
    const pct = round2(((reference - offer.price) / reference) * 100);
    if (pct < MIN_DISCOUNT_PCT) continue;
    const best: Candidate = {
      spId,
      chain: offer.row.chain,
      pct,
      abs: round2(reference - offer.price),
      card: offer.row.card,
      regularCorrected: corrected,
      correctedBefore: round2(reference),
      mainCategory: main,
      midCategory: mid,
    };
    if (best) candidates.push(best);
  }

  // Ordinary akcije first, card-only after them; each from the biggest discount down.
  candidates.sort(
    (a, b) =>
      Number(a.card) - Number(b.card) || b.pct - a.pct || b.abs - a.abs || a.spId - b.spId,
  );
  return { candidates, byProduct };
}

/** From the biggest discount down, at most LIST_MAX_PER_CATEGORY per category, LIST_LIMIT in all. */
export function pickWithVariety(candidates: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  const perCat = new Map<string, number>();
  for (const c of candidates) {
    if (out.length >= LIST_LIMIT) break;
    const k = c.midCategory || c.mainCategory;
    if ((perCat.get(k) ?? 0) >= LIST_MAX_PER_CATEGORY) continue;
    out.push(c);
    perCat.set(k, (perCat.get(k) ?? 0) + 1);
  }
  return out;
}

export async function loadOffers(db: PrismaClient, chains: string[]): Promise<OfferRow[]> {
  const wanted = [...new Set(chains.map((c) => c.trim().toLowerCase()))];
  if (wanted.length === 0) return [];
  return db.$queryRaw<OfferRow[]>(Prisma.sql`
    SELECT p.id AS "offerId",
           p."standardizedProductId" AS "spId",
           trim(p.store) AS chain,
           p.price,
           p."priceBeforeDiscount"::float8 AS before,
           p."offerEndsOn",
           coalesce(p."requiresLoyaltyCard", false) AS card,
           p.image
      FROM "Product" p
     WHERE p."standardizedProductId" IS NOT NULL
       AND p."isAvailable" = true
       AND coalesce(p."flaggedForReview", false) = false
       AND lower(trim(p.store)) IN (${Prisma.join(wanted)})
  `);
}

export async function loadSp(db: PrismaClient, ids: number[]): Promise<Map<number, SpRow>> {
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<SpRow[]>(Prisma.sql`
    SELECT id, name, image, "mainCategory", "midCategory", "subCategory", brand, volume, attributes
      FROM "StandardizedProduct"
     WHERE id IN (${Prisma.join(ids)})
  `);
  return new Map(rows.map((r: SpRow) => [r.id, r]));
}

/** Product card for the app: only this city's chains, the akcija's regular price as counted. */
export function toRow(c: Candidate, info: SpRow, chains: Map<string, ChainOffer>): TopDiscountRow {
  const products: TopDiscountOfferRow[] = [...chains.values()]
    .map((o) => {
      const isRanked = norm(o.row.chain) === norm(c.chain);
      return {
        id: o.row.offerId,
        store: o.row.chain,
        price: o.row.price,
        priceBeforeDiscount: isRanked ? c.correctedBefore : o.before,
        image: o.row.image ?? "",
        ...(o.row.card ? { requiresLoyaltyCard: true } : {}),
        offerEndsOn: o.before != null ? o.row.offerEndsOn : null,
      };
    })
    .sort((a, b) => parsePriceValue(a.price) - parsePriceValue(b.price));
  return {
    id: info.id,
    name: info.name,
    image: info.image,
    mainCategory: info.mainCategory,
    midCategory: info.midCategory,
    subCategory: info.subCategory,
    brand: info.brand,
    volume: info.volume,
    attributes: info.attributes,
    products,
    topDiscount: { store: c.chain, pct: c.pct, card: c.card, regularCorrected: c.regularCorrected },
  };
}

/** { nis: [...], leskovac: [...] }, each from the biggest discount down. */
export async function computeTopDiscountsByCity(
  db: PrismaClient,
  now: Date = new Date(),
): Promise<Record<string, TopDiscountRow[]>> {
  const today = todayBelgrade(now);
  const allChains = [...new Set(Object.values(TOP_DISCOUNT_CITY_CHAINS).flat())];
  const offers = await loadOffers(db, allChains);
  // Names and categories only for products that have an akcija somewhere (a few thousand).
  const withAkcija = offers.filter((o) => o.before != null && o.before > parsePriceValue(o.price));
  const sp = await loadSp(db, [...new Set(withAkcija.map((o) => o.spId))]);
  const out: Record<string, TopDiscountRow[]> = {};
  for (const [city, chains] of Object.entries(TOP_DISCOUNT_CITY_CHAINS)) {
    const keys = new Set(chains.map(norm));
    const cityOffers = offers.filter((o) => keys.has(norm(o.chain)));
    const { candidates, byProduct } = rankCityCandidates(cityOffers, sp, today);
    const picked = pickWithVariety(candidates);
    out[city] = picked
      .map((c) => {
        const info = sp.get(c.spId);
        const chainsOf = byProduct.get(c.spId);
        return info && chainsOf ? toRow(c, info, chainsOf) : null;
      })
      .filter((r): r is TopDiscountRow => r != null);
  }
  return out;
}

/* ───────────────────────── „Najveća razlika u ceni” ───────────────────────── */

/**
 * Same product, different price in the city's chains, in dinars (stored as `priceDiffByCity`):
 * - per chain its lowest ordinary price; a card-only akcija and an expired akcija (still at its
 *   akcija price) do not count, and those offers are not on the card either;
 * - at least 2 chains; difference = most expensive − cheapest;
 * - at least 20 rsd and 10% of the higher price; the higher price at most 2.5× the lower one
 *   (more is almost always a wrong match: another size, a multipack);
 * - niche categories out; from the biggest difference down, at most 8 per category.
 * The home's 8 are picked by the API (server/topDiscounts.ts), like „Najveći popusti danas”.
 */
const DIFF_MIN_RSD = 20;
const DIFF_MIN_SHARE = 0.1;
const DIFF_MAX_RATIO = 2.5;

export type PriceDiffRow = Omit<TopDiscountRow, "topDiscount"> & {
  priceDiff: { store: string; min: number; maxStore: string; max: number; diff: number };
};

type DiffCandidate = {
  spId: number;
  store: string;
  min: number;
  maxStore: string;
  max: number;
  diff: number;
  chains: number;
  mainCategory: string;
  midCategory: string;
};

/** Pure: the city's products with their price difference (offers already limited to the city). */
export function rankCityPriceDiffs(
  offers: OfferRow[],
  sp: Map<number, SpRow>,
  today: string,
): { candidates: DiffCandidate[]; byProduct: Map<number, Map<string, ChainOffer>> } {
  const byProduct = new Map<number, Map<string, ChainOffer>>();
  for (const row of offers) {
    if (row.card) continue;
    const price = parsePriceValue(row.price);
    if (price <= 0) continue;
    const before = row.before != null && row.before > price ? row.before : null;
    const ends = isoDay(row.offerEndsOn);
    if (before != null && ends != null && ends < today) continue;
    let chains = byProduct.get(row.spId);
    if (!chains) byProduct.set(row.spId, (chains = new Map()));
    const key = norm(row.chain);
    const prev = chains.get(key);
    if (!prev || price < prev.price) chains.set(key, { row, price, before, regular: before ?? price });
  }
  const candidates: DiffCandidate[] = [];
  for (const [spId, chains] of byProduct) {
    if (chains.size < 2) continue;
    const info = sp.get(spId);
    if (!info) continue;
    const main = norm(info.mainCategory);
    const mid = norm(info.midCategory);
    if (NICHE_MAIN.has(main) || NICHE_MID.has(mid)) continue;
    const list = [...chains.values()].sort((a, b) => a.price - b.price);
    const lo = list[0];
    const hi = list[list.length - 1];
    const diff = round2(hi.price - lo.price);
    if (diff < DIFF_MIN_RSD || diff / hi.price < DIFF_MIN_SHARE) continue;
    if (hi.price / lo.price > DIFF_MAX_RATIO) continue;
    candidates.push({
      spId,
      store: lo.row.chain,
      min: lo.price,
      maxStore: hi.row.chain,
      max: hi.price,
      diff,
      chains: chains.size,
      mainCategory: main,
      midCategory: mid,
    });
  }
  candidates.sort((a, b) => b.diff - a.diff || b.chains - a.chains || a.spId - b.spId);
  return { candidates, byProduct };
}

async function loadSpForDiff(db: PrismaClient, offers: OfferRow[]): Promise<Map<number, SpRow>> {
  // Only products sold by 2+ of the chains can have a difference.
  const chainsOf = new Map<number, Set<string>>();
  for (const o of offers) {
    let s = chainsOf.get(o.spId);
    if (!s) chainsOf.set(o.spId, (s = new Set()));
    s.add(norm(o.chain));
  }
  const ids = [...chainsOf.entries()].filter(([, s]) => s.size >= 2).map(([id]) => id);
  const out = new Map<number, SpRow>();
  for (let i = 0; i < ids.length; i += 5000) {
    const part = await loadSp(db, ids.slice(i, i + 5000));
    for (const [k, v] of part) out.set(k, v);
  }
  return out;
}

/** { nis: [...], leskovac: [...] }, each from the biggest difference down. */
export async function computePriceDiffByCity(
  db: PrismaClient,
  now: Date = new Date(),
): Promise<Record<string, PriceDiffRow[]>> {
  const today = todayBelgrade(now);
  const allChains = [...new Set(Object.values(TOP_DISCOUNT_CITY_CHAINS).flat())];
  const offers = await loadOffers(db, allChains);
  const sp = await loadSpForDiff(db, offers);
  const out: Record<string, PriceDiffRow[]> = {};
  for (const [city, chains] of Object.entries(TOP_DISCOUNT_CITY_CHAINS)) {
    const keys = new Set(chains.map(norm));
    const { candidates, byProduct } = rankCityPriceDiffs(
      offers.filter((o) => keys.has(norm(o.chain))),
      sp,
      today,
    );
    const picked: DiffCandidate[] = [];
    const perCat = new Map<string, number>();
    for (const c of candidates) {
      if (picked.length >= LIST_LIMIT) break;
      const k = c.midCategory || c.mainCategory;
      if ((perCat.get(k) ?? 0) >= LIST_MAX_PER_CATEGORY) continue;
      picked.push(c);
      perCat.set(k, (perCat.get(k) ?? 0) + 1);
    }
    out[city] = picked
      .map((c): PriceDiffRow | null => {
        const info = sp.get(c.spId);
        const chainsOf = byProduct.get(c.spId);
        if (!info || !chainsOf) return null;
        // Only the offers counted: the card and the product page show the same prices.
        const products: TopDiscountOfferRow[] = [...chainsOf.values()]
          .map((o) => ({
            id: o.row.offerId,
            store: o.row.chain,
            price: o.row.price,
            priceBeforeDiscount: o.before,
            image: o.row.image ?? "",
            offerEndsOn: o.before != null ? o.row.offerEndsOn : null,
          }))
          .sort((a, b) => parsePriceValue(a.price) - parsePriceValue(b.price));
        return {
          id: info.id,
          name: info.name,
          image: info.image,
          mainCategory: info.mainCategory,
          midCategory: info.midCategory,
          subCategory: info.subCategory,
          brand: info.brand,
          volume: info.volume,
          attributes: info.attributes,
          products,
          priceDiff: { store: c.store, min: c.min, maxStore: c.maxStore, max: c.max, diff: c.diff },
        };
      })
      .filter((r): r is PriceDiffRow => r != null);
  }
  return out;
}
