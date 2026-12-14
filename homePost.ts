/**
 * „Božićni post” on the app home (seasonal), one list per city, computed by the daily cron and
 * stored in "HomeShelfSnapshot" as `postByCity` (next to `topDiscountsByCity`).
 *
 * - Posno and riba sold in the city's chains (TOP_DISCOUNT_CITY_CHAINS), each at its lowest price
 *   there; also without akcija. An expired akcija (still at its akcija price) does not count.
 * - Riba: riblje konzerve i paštete, smrznuta riba (i plodovi mora).
 * - Posno: biljno mleko, humus, konzervisano povrće (ajvar, masline...), mahunarke, smrznuto
 *   povrće, pirinač, testenine (not rezanci / kore za lazanje: eggs), suncokretovo i maslinovo
 *   ulje, and anything with posno / vegan / tofu / halva / tahini in the name (keks, supa, krem).
 *   Out by name: eggs, milk, cheese, butter, meat... unless the name says posno / vegan / biljno.
 * - Order: akcije first (biggest discount down, card-only after), then without akcija (sold in
 *   more chains first, with a brand); without akcija at most 4 per sub-category.
 * The home's 6 (4 posno + 2 riba, one per brand / sub-category, nothing the home already shows)
 * are picked by the API (server/homePost.ts), after the admin's changes.
 */
import type { PrismaClient } from "@prisma/client";

import { TOP_DISCOUNT_CITY_CHAINS, parsePriceValue } from "./homeTopDiscounts";

const LIST_LIMIT = 150;
const REGULAR_PER_SUB = 4;

const RIBA_MID = ["Riblje konzerve i paštete", "Smrznuta riba"];
const POSNO_MID = ["Konzervisano povrće", "Mahunarke", "Smrznuto povrće", "Pirinač", "Testenine"];
const POSNO_SUB = ["Humus", "Biljno mleko", "Suncokretovo ulje", "Maslinovo ulje"];
const NOT_POSNO_SUB = ["Rezanci", "Kore za lazanje", "Lazanje"];
const POSNO_NAME = "(posn|halva|tahini|tofu|vegan)";
const NOT_POSNO_NAME =
  "(jaj|\\ymlek|mleč|mlec|puter|maslac|\\ysir\\y|pavlak|kajmak|jogurt|pileć|pilec|piletin|svinj|goveđ|govedj|šunk|sunk|slanin|kobasic|mesn|\\ymeso|čvarc|pršut)";
const NON_FOOD_MAIN = ["Kućna hemija", "Lična higijena", "Kucna hemija", "Licna higijena"];

export type PostOfferRow = {
  id: number;
  store: string;
  price: string | null;
  priceBeforeDiscount: number | null;
  image: string;
  requiresLoyaltyCard?: boolean;
  offerEndsOn?: string | null;
};

export type PostRow = {
  id: number;
  name: string;
  image: string | null;
  mainCategory: string | null;
  midCategory: string | null;
  subCategory: string | null;
  brand: string | null;
  volume: string | null;
  attributes: unknown;
  products: PostOfferRow[];
  /** The city's lowest price (its store), the regular price when that is an akcija. */
  post: { group: "posno" | "riba"; store: string; price: number; before: number | null; card: boolean; chains: number };
};

type SpRow = Omit<PostRow, "products" | "post"> & { grp: string };
type OfferRow = {
  id: number;
  spId: number;
  store: string;
  price: string | null;
  before: number | null;
  card: boolean;
  offerEndsOn: string | null;
  image: string | null;
};

const norm = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase();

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

/** Akcije first (card-only after), then without akcija: more chains, with a brand. */
function scoreOf(p: PostRow["post"], brand: string | null): number {
  if (p.before != null && p.before > p.price) {
    const pct = Math.round(((p.before - p.price) / p.before) * 100);
    return (p.card ? 1000 : 2000) + pct;
  }
  return 100 + p.chains * 10 + (brand && brand.trim() ? 3 : 0);
}

/** { nis: [...], leskovac: [...] }, best first. */
export async function computePostByCity(db: PrismaClient, now: Date = new Date()): Promise<Record<string, PostRow[]>> {
  const today = todayBelgrade(now);
  const sp = (await db.$queryRawUnsafe(
    `select sp.id, sp.name, sp.image, sp."mainCategory", sp."midCategory", sp."subCategory", sp.brand, sp.volume,
            sp.attributes,
            case when trim(sp."midCategory") = any($1::text[]) then 'riba' else 'posno' end as grp
       from "StandardizedProduct" sp
      where sp.image is not null and sp.image <> ''
        and (
          trim(sp."midCategory") = any($1::text[])
          or (trim(sp."midCategory") = any($2::text[]) and coalesce(trim(sp."subCategory"), '') <> all($4::text[]))
          or trim(sp."subCategory") = any($3::text[])
          or (sp.name ~* $5 and coalesce(trim(sp."mainCategory"), '') <> all($7::text[]))
        )
        and not (sp.name ~* $6 and sp.name !~* '(posn|vegan|biljn|tofu)'
                 and coalesce(trim(sp."subCategory"), '') <> 'Biljno mleko')`,
    RIBA_MID,
    POSNO_MID,
    POSNO_SUB,
    NOT_POSNO_SUB,
    POSNO_NAME,
    NOT_POSNO_NAME,
    NON_FOOD_MAIN,
  )) as SpRow[];
  if (sp.length === 0) return {};
  const allChains = [...new Set(Object.values(TOP_DISCOUNT_CITY_CHAINS).flat().map(norm))];
  const offers = (await db.$queryRawUnsafe(
    `select p.id, p."standardizedProductId" as "spId", trim(p.store) as store, p.price,
            p."priceBeforeDiscount"::float8 as before, coalesce(p."requiresLoyaltyCard", false) as card,
            p."offerEndsOn", p.image
       from "Product" p
      where p."standardizedProductId" = any($1::int[]) and p."isAvailable" = true
        and coalesce(p."flaggedForReview", false) = false and lower(trim(p.store)) = any($2::text[])`,
    sp.map((r) => r.id),
    allChains,
  )) as OfferRow[];
  const offersBySp = new Map<number, OfferRow[]>();
  for (const o of offers) {
    // An akcija past its end date (still at its akcija price) until the scraper refreshes it: out.
    const ends = isoDay(o.offerEndsOn);
    if (ends && ends < today) continue;
    if (!(parsePriceValue(o.price) > 0)) continue;
    const list = offersBySp.get(o.spId) ?? [];
    list.push(o);
    offersBySp.set(o.spId, list);
  }

  const out: Record<string, PostRow[]> = {};
  for (const [city, chains] of Object.entries(TOP_DISCOUNT_CITY_CHAINS)) {
    const keys = new Set(chains.map(norm));
    const scored: Array<{ row: PostRow; score: number }> = [];
    for (const info of sp) {
      const mine = (offersBySp.get(info.id) ?? [])
        .filter((o) => keys.has(norm(o.store)))
        .sort((a, b) => parsePriceValue(a.price) - parsePriceValue(b.price) || Number(a.card) - Number(b.card));
      if (mine.length === 0) continue;
      const cheapest = mine[0];
      const price = parsePriceValue(cheapest.price);
      const before = cheapest.before != null && cheapest.before > price ? Math.round(cheapest.before * 100) / 100 : null;
      const post: PostRow["post"] = {
        group: info.grp === "riba" ? "riba" : "posno",
        store: cheapest.store,
        price,
        before,
        card: before != null && cheapest.card === true,
        chains: new Set(mine.map((o) => norm(o.store))).size,
      };
      const { grp: _grp, ...rest } = info;
      const row: PostRow = {
        ...rest,
        products: mine.map((o) => ({
          id: o.id,
          store: o.store,
          price: o.price,
          priceBeforeDiscount: o.before,
          image: o.image ?? "",
          ...(o.card ? { requiresLoyaltyCard: true } : {}),
          offerEndsOn: o.before != null ? o.offerEndsOn : null,
        })),
        post,
      };
      scored.push({ row, score: scoreOf(post, info.brand) });
    }
    scored.sort((a, b) => b.score - a.score);
    // Akcije all; without akcija the best few per sub-category (the list stays readable).
    const perSub = new Map<string, number>();
    out[city] = scored
      .filter(({ row }) => {
        if (row.post.before != null) return true;
        const sub = norm(row.subCategory || row.midCategory);
        const n = perSub.get(sub) ?? 0;
        if (n >= REGULAR_PER_SUB) return false;
        perSub.set(sub, n + 1);
        return true;
      })
      .slice(0, LIST_LIMIT)
      .map(({ row }) => row);
  }
  return out;
}
