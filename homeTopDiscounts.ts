/**
 * „Najveći popusti danas” on the app home, one list per city (computed by the daily cron,
 * stored in "HomeShelfSnapshot" next to the other shelves as `topDiscountsByCity`).
 *
 * Rules:
 * - Only the chains of that city (TOP_DISCOUNT_CITY_CHAINS).
 * - Only a real akcija: regular price above the price, not past its end date (an expired
 *   akcija whose price is still the akcija price is skipped until the scraper refreshes it).
 * - A "regular" price far above what the other chains ask for the same product (> 30% over
 *   their median regular price) is not believed: the discount is counted against that median.
 * - Akcija only with the loyalty card (💳): kept, but after all the ordinary ones.
 * - Niche categories (babies, pets, alcohol...) out; at least 5% off.
 * - The first 8 (the home): at most 3 from one chain, 2 from one category and 2 non-food
 *   (kućna hemija, lična higijena). The rest (up to 80, „Vidi sve”): at most 8 per category.
 * - Every part is ordered from the biggest discount down.
 */
import { Prisma, type PrismaClient } from "@prisma/client";

/** Which chains count in which city. */
export const TOP_DISCOUNT_CITY_CHAINS: Record<string, string[]> = {
  nis: ["Maxi", "Idea", "Zlatan Trag", "AS"],
  leskovac: ["Univerexport", "Zlatan Trag", "Idea", "Maxi"],
};

/** Cards on the home; the list itself goes up to LIST_LIMIT for „Vidi sve”. */
export const TOP_DISCOUNT_HOME_COUNT = 8;
const LIST_LIMIT = 80;
const MIN_DISCOUNT_PCT = 5;
/** Regular price more than this much above the other chains' median regular price → not believed. */
const INFLATED_REGULAR_FACTOR = 1.3;
const HOME_MAX_PER_CHAIN = 3;
const HOME_MAX_PER_CATEGORY = 2;
const HOME_MAX_NON_FOOD = 2;
const LIST_MAX_PER_CATEGORY = 8;

const NON_FOOD_MAIN = new Set(["kućna hemija", "lična higijena"]);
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

type OfferRow = {
  offerId: number;
  spId: number;
  chain: string;
  price: string | null;
  before: number | null;
  offerEndsOn: string | null;
  card: boolean;
  image: string | null;
};

type SpRow = {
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

function todayBelgrade(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Belgrade" }).format(now);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** One chain's offer for a product, as counted. */
type ChainOffer = {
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
    if (NICHE_MAIN.has(main) || NICHE_MID.has(mid)) continue;
    let best: Candidate | null = null;
    for (const [key, offer] of chains) {
      if (offer.before == null) continue;
      const others = [...chains.entries()].filter(([k]) => k !== key).map(([, o]) => o.regular);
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
      const cand: Candidate = {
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
      // Within a product: an ordinary akcija before a card-only one, then the bigger discount.
      if (
        !best ||
        (best.card && !cand.card) ||
        (best.card === cand.card && (cand.pct > best.pct || (cand.pct === best.pct && cand.abs > best.abs)))
      ) {
        best = cand;
      }
    }
    if (best) candidates.push(best);
  }

  // Ordinary akcije first, card-only after them; each from the biggest discount down.
  candidates.sort(
    (a, b) =>
      Number(a.card) - Number(b.card) || b.pct - a.pct || b.abs - a.abs || a.spId - b.spId,
  );
  return { candidates, byProduct };
}

/** First 8 with the variety limits, then the rest up to the list size. */
export function pickWithVariety(candidates: Candidate[]): Candidate[] {
  const home: Candidate[] = [];
  const perChain = new Map<string, number>();
  const perCat = new Map<string, number>();
  let nonFood = 0;
  const used = new Set<number>();
  for (const c of candidates) {
    if (home.length >= TOP_DISCOUNT_HOME_COUNT) break;
    if (c.card) continue; // the home shows ordinary akcije
    const chainKey = norm(c.chain);
    const catKey = c.midCategory || c.mainCategory;
    const isNonFood = NON_FOOD_MAIN.has(c.mainCategory);
    if ((perChain.get(chainKey) ?? 0) >= HOME_MAX_PER_CHAIN) continue;
    if ((perCat.get(catKey) ?? 0) >= HOME_MAX_PER_CATEGORY) continue;
    if (isNonFood && nonFood >= HOME_MAX_NON_FOOD) continue;
    home.push(c);
    used.add(c.spId);
    perChain.set(chainKey, (perChain.get(chainKey) ?? 0) + 1);
    perCat.set(catKey, (perCat.get(catKey) ?? 0) + 1);
    if (isNonFood) nonFood += 1;
  }
  // Too few ordinary ones passed the limits: fill the home from the rest in order.
  for (const c of candidates) {
    if (home.length >= TOP_DISCOUNT_HOME_COUNT) break;
    if (used.has(c.spId)) continue;
    home.push(c);
    used.add(c.spId);
  }

  const rest: Candidate[] = [];
  const listPerCat = new Map<string, number>();
  for (const c of home) {
    const k = c.midCategory || c.mainCategory;
    listPerCat.set(k, (listPerCat.get(k) ?? 0) + 1);
  }
  for (const c of candidates) {
    if (home.length + rest.length >= LIST_LIMIT) break;
    if (used.has(c.spId)) continue;
    const k = c.midCategory || c.mainCategory;
    if ((listPerCat.get(k) ?? 0) >= LIST_MAX_PER_CATEGORY) continue;
    rest.push(c);
    used.add(c.spId);
    listPerCat.set(k, (listPerCat.get(k) ?? 0) + 1);
  }
  return [...home, ...rest];
}

async function loadOffers(db: PrismaClient, chains: string[]): Promise<OfferRow[]> {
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

async function loadSp(db: PrismaClient, ids: number[]): Promise<Map<number, SpRow>> {
  if (ids.length === 0) return new Map();
  const rows = await db.$queryRaw<SpRow[]>(Prisma.sql`
    SELECT id, name, image, "mainCategory", "midCategory", "subCategory", brand, volume, attributes
      FROM "StandardizedProduct"
     WHERE id IN (${Prisma.join(ids)})
  `);
  return new Map(rows.map((r: SpRow) => [r.id, r]));
}

/** Product card for the app: only this city's chains, the akcija's regular price as counted. */
function toRow(c: Candidate, info: SpRow, chains: Map<string, ChainOffer>): TopDiscountRow {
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

/** { nis: [...], leskovac: [...] } — the first 8 of each are the home. */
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
