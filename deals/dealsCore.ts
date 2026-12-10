/**
 * "Moje akcije" - pure logic (no database): user profile, habits and the ranked list of offers.
 * runDeals.ts loads the data, calls these functions once a day for every user and stores the result.
 * Rules and numbers live in dealsConfig.json.
 */
import { createHash } from "node:crypto";

export type DealsConfig = {
  cities: string[];
  excludeChains: string[];
  maxItems: number;
  /** "Često se kupuje" fills the list only up to this many items. */
  fillUpTo: number;
  homeItems: number;
  snapshotKeepDays: number;
  fatigueDays: number;
  fatiguePenalty: number;
  excludeMidCategories: string[];
  thresholds: {
    ownMinSaveRsd: number;
    categoryMinSaveRsd: number;
    minSavePct: number;
    smallMinSavePct: number;
    ownCheapMinPct: number;
    categoryCheapMinPct: number;
    categoryCheapMinChains: number;
    dealMinPct: number;
    otherStoreMinSaveRsd: number;
    maxSmall: number;
    maxPerMidCategory: number;
    maxOtherStore: number;
    smallNotInTop: number;
    habitSlotWithin: number;
  };
  weights: Record<string, number>;
  signalWeights: { receipt: number; list: number; favourite: number };
  listMinProducts: number;
  listMinWeeks: number;
  favouriteMinCount: number;
  smallSubCategories: string[];
  cycles: Array<[string, number]>;
  defaultCycleDays: number;
  justBoughtFraction: number;
  fillerSubCategories: string[];
  nonFoodKeywords: string[];
  traits: Array<{ key: string; label: string; mids: string[]; identity?: boolean; valueFromSub?: boolean }>;
  /** Habits survey answer key ("kafa") -> midCategories it stands for. */
  surveyBuys?: Record<string, string[]>;
  /** How strongly a ticked answer counts per category (like this many purchases there). */
  surveyCategoryCount?: number;
};

export type StdInfo = {
  id: number;
  name: string;
  brand: string | null;
  image: string | null;
  mid: string | null;
  sub: string | null;
};

export type ChainPrice = { price: number; before: number | null };
/** standardizedProductId -> chain -> lowest valid price today */
export type PriceIndex = Map<number, Map<string, ChainPrice>>;

export type Receipt = { id: number; chain: string | null; at: Date | null; totalRsd: number | null };
export type Purchase = { sid: number; at: Date | null; source: "receipt" | "list" | "favourite" };

export type UserInput = {
  userId: string;
  city: string;
  receipts: Receipt[];
  purchases: Purchase[];
  /** Habits survey (app): stores (chains in his city) and answer keys. Used only without receipts. */
  survey?: { stores: string[]; buys: string[] } | null;
};

export type Offer = {
  sid: number;
  chain: string;
  price: number;
  /** Old price for a deal, average of the other chains for "cheapest in town". */
  ref: number;
  kind: "deal" | "cheap";
};

export type CityContext = {
  city: string;
  chains: Set<string>;
  index: PriceIndex;
  std: Map<number, StdInfo>;
  /** midCategory -> offers worth suggesting in that category (deals and cheapest-in-town). */
  byMid: Map<string, Offer[]>;
  /** standardizedProductId -> number of distinct users who bought it (scanned receipts only). */
  popular: Map<number, number>;
  /** subcategory -> number of distinct users who bought something in it (scanned receipts only). */
  popularSubs?: Map<string, number>;
  /** "subcategory|brand" (lowercase brand) -> distinct users who bought that brand there (receipts). */
  popularBrands?: Map<string, number>;
};

export type UserStats = {
  /** effective purchases per product: a receipt line counts 1, a list/favourite signal 0.5 */
  items: Map<number, number>;
  /** last real purchase (receipts only) per product and per subcategory */
  lastBought: Map<number, Date>;
  lastBoughtSub: Map<string, Date>;
  mids: Map<string, number>;
  subs: Map<string, number>;
  brandsByMid: Map<string, Set<string>>;
  brands: Map<string, number>;
  stores: Map<string, number>;
  mainStore: string | null;
};

export type Profile = {
  dataLevel: "receipt" | "survey" | "list" | "weak" | "none";
  mainStore: string | null;
  stores: Record<string, number>;
  receipts: number;
  avgReceiptRsd: number | null;
  favouriteDay: number | null;
  topCategories: string[];
  topBrands: string[];
  itemCount: number;
  lastPurchaseAt: Date | null;
};

export type Trait = {
  trait: string;
  label: string;
  value: string | null;
  confidence: number;
  evidence: number;
  lastSeenAt: Date | null;
};

export type RankedItem = {
  sid: number;
  name: string;
  brand: string | null;
  image: string | null;
  store: string;
  price: number;
  ref: number;
  kind: "deal" | "cheap";
  /** 0 his product, 1 his brand, 2 his category, 3 bought by many / staple */
  rank: 0 | 1 | 2 | 3;
  reason: string;
  mid: string | null;
  sub: string;
  small: boolean;
  habit?: string;
  score: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const DAY_MS = 86_400_000;

export function normSub(sid: number, std: Map<number, StdInfo>): string {
  const s = std.get(sid);
  return (s?.sub || s?.mid || "").trim().toLowerCase().replace(/voč/g, "voć");
}

export function cycleDays(sub: string, cfg: DealsConfig): number {
  for (const [key, days] of cfg.cycles) if (sub.includes(key)) return days;
  return cfg.defaultCycleDays;
}

/** Repeatable pseudo-random in [0,1) for one user and one day: the list changes daily, not per refresh. */
export function seededRandom(key: string): () => number {
  let seed = parseInt(createHash("md5").update(key).digest("hex").slice(0, 8), 16) >>> 0;
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Offers per midCategory in one city: deals, and products clearly cheapest in one chain. */
export function buildCityOffers(
  index: PriceIndex,
  std: Map<number, StdInfo>,
  chains: Set<string>,
  cfg: DealsConfig,
): Map<string, Offer[]> {
  const t = cfg.thresholds;
  const excluded = new Set(cfg.excludeMidCategories);
  const byMid = new Map<string, Offer[]>();
  const push = (mid: string, o: Offer) => {
    let list = byMid.get(mid);
    if (!list) byMid.set(mid, (list = []));
    list.push(o);
  };
  for (const [sid, perChain] of index) {
    const info = std.get(sid);
    if (!info?.mid || excluded.has(info.mid)) continue;
    const inCity = [...perChain.entries()].filter(([chain]) => chains.has(chain));
    if (inCity.length === 0) continue;
    for (const [chain, p] of inCity) {
      if (p.before != null && p.before > p.price && (p.before - p.price) / p.before >= t.dealMinPct) {
        push(info.mid, { sid, chain, price: p.price, ref: p.before, kind: "deal" });
      }
    }
    if (inCity.length >= t.categoryCheapMinChains) {
      const sorted = [...inCity].sort((a, b) => a[1].price - b[1].price);
      const [bestChain, best] = sorted[0];
      if (sorted[1][1].price > best.price) {
        const others = sorted.slice(1).map(([, p]) => p.price);
        const avg = others.reduce((a, b) => a + b, 0) / others.length;
        if ((avg - best.price) / avg >= t.categoryCheapMinPct) {
          push(info.mid, { sid, chain: bestChain, price: best.price, ref: round2(avg), kind: "cheap" });
        }
      }
    }
  }
  return byMid;
}

/**
 * Which signals count: only scanned receipts (what he really bought). The shopping list and
 * favourites are left out on purpose: people add whatever they see on the home (and in
 * "Moje akcije" itself), so they fed the list back to itself. Without receipts he gets the
 * city's list: what people here buy most and the everyday basket staples.
 */
export function usablePurchases(purchases: Purchase[], _cfg: DealsConfig): Purchase[] {
  return purchases.filter((p) => p.source === "receipt");
}

export function buildStats(user: UserInput, std: Map<number, StdInfo>, cfg: DealsConfig): UserStats {
  const items = new Map<number, number>();
  const lastBought = new Map<number, Date>();
  const lastBoughtSub = new Map<string, Date>();
  const mids = new Map<string, number>();
  const subs = new Map<string, number>();
  const brandsByMid = new Map<string, Set<string>>();
  const brands = new Map<string, number>();
  const stores = new Map<string, number>();
  const add = <K>(m: Map<K, number>, k: K, v: number) => m.set(k, (m.get(k) ?? 0) + v);

  for (const r of user.receipts) if (r.chain) add(stores, r.chain, 1);
  const seenListSid = new Set<number>();
  for (const p of usablePurchases(user.purchases, cfg)) {
    const info = std.get(p.sid);
    if (!info) continue;
    if (p.source !== "receipt") {
      // A product on the list counts once, however often it was added.
      if (seenListSid.has(p.sid)) continue;
      seenListSid.add(p.sid);
    }
    const w = p.source === "receipt" ? 1 : 0.5;
    const sub = normSub(p.sid, std);
    add(items, p.sid, w);
    if (info.mid) {
      add(mids, info.mid, w);
      let set = brandsByMid.get(info.mid);
      if (!set) brandsByMid.set(info.mid, (set = new Set()));
      if (info.brand) set.add(info.brand.toLowerCase());
    }
    if (sub) add(subs, sub, w);
    if (info.brand) add(brands, info.brand, w);
    if (p.source === "receipt" && p.at) {
      const prev = lastBought.get(p.sid);
      if (!prev || p.at > prev) lastBought.set(p.sid, p.at);
      const prevSub = lastBoughtSub.get(sub);
      if (!prevSub || p.at > prevSub) lastBoughtSub.set(sub, p.at);
    }
  }
  let mainStore = [...stores.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  // No receipts: the habits survey stands in. The ticked groups count as categories he buys
  // (enough to get the best offers there), the ticked stores as his stores; one store = main.
  if (usesSurvey(user) && user.survey) {
    const count = cfg.surveyCategoryCount ?? 3;
    for (const key of user.survey.buys) {
      for (const mid of cfg.surveyBuys?.[key] ?? []) add(mids, mid, count);
    }
    for (const chain of user.survey.stores) add(stores, chain, 1);
    mainStore = user.survey.stores.length === 1 ? user.survey.stores[0] : null;
  }
  return { items, lastBought, lastBoughtSub, mids, subs, brandsByMid, brands, stores, mainStore };
}

/** Survey answers count only for someone without receipts (what he really bought comes first). */
export function usesSurvey(user: UserInput): boolean {
  if (!user.survey || (user.survey.buys.length === 0 && user.survey.stores.length === 0)) return false;
  return user.receipts.length === 0 && !user.purchases.some((p) => p.source === "receipt");
}

export function buildProfile(user: UserInput, stats: UserStats, cfg: DealsConfig): Profile {
  const receipts = user.receipts;
  const usable = usablePurchases(user.purchases, cfg);
  const listCount = new Set(usable.filter((p) => p.source !== "receipt").map((p) => p.sid)).size;
  const anyList = new Set(user.purchases.filter((p) => p.source !== "receipt").map((p) => p.sid)).size;
  // Spin receipts do not count as a store, but their recognised lines are real purchases.
  const receiptItems = usable.some((p) => p.source === "receipt");
  const dataLevel: Profile["dataLevel"] =
    receipts.length > 0 || receiptItems
      ? "receipt"
      : usesSurvey(user)
        ? "survey"
        : listCount > 0
          ? "list"
          : anyList >= 2
            ? "weak"
            : "none";
  const totals = receipts.map((r) => r.totalRsd).filter((x): x is number => x != null && x > 0);
  const days = new Map<number, number>();
  for (const r of receipts) if (r.at) days.set((r.at.getDay() + 6) % 7, (days.get((r.at.getDay() + 6) % 7) ?? 0) + 1);
  const dates = receipts.map((r) => r.at).filter((d): d is Date => !!d);
  const top = <K>(m: Map<K, number>, n: number) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  return {
    dataLevel,
    mainStore: stats.mainStore,
    stores: Object.fromEntries(stats.stores),
    receipts: receipts.length,
    avgReceiptRsd: totals.length ? round2(totals.reduce((a, b) => a + b, 0) / totals.length) : null,
    favouriteDay: days.size ? top(days, 1)[0] : null,
    topCategories: top(stats.mids, 5),
    topBrands: top(stats.brands, 4),
    itemCount: stats.items.size,
    lastPurchaseAt: dates.length ? new Date(Math.max(...dates.map((d) => d.getTime()))) : null,
  };
}

/** Habits from what was bought. Keys describe a purchase, never the person (no health, gender, religion...). */
export function computeTraits(stats: UserStats, std: Map<number, StdInfo>, cfg: DealsConfig): Trait[] {
  const out: Trait[] = [];
  for (const def of cfg.traits) {
    const mids = new Set(def.mids);
    let n = 0;
    let last: Date | null = null;
    const subCount = new Map<string, number>();
    for (const [sid, w] of stats.items) {
      const info = std.get(sid);
      if (!info?.mid || !mids.has(info.mid)) continue;
      n += w;
      const sub = normSub(sid, std);
      subCount.set(sub, (subCount.get(sub) ?? 0) + w);
      const d = stats.lastBought.get(sid);
      if (d && (!last || d > last)) last = d;
    }
    if (n <= 0) continue;
    const base = def.identity ? 0.5 : 0.35;
    const value = def.valueFromSub
      ? [...subCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
      : null;
    out.push({
      trait: def.key,
      label: def.label,
      value,
      confidence: round2(Math.min(0.95, base + 0.15 * n)),
      evidence: Math.max(1, Math.round(n)),
      lastSeenAt: last,
    });
  }
  if (stats.mainStore) {
    const total = [...stats.stores.values()].reduce((a, b) => a + b, 0);
    const main = stats.stores.get(stats.mainStore) ?? 0;
    out.push({
      trait: "main_store",
      label: "Glavna prodavnica",
      value: stats.mainStore,
      confidence: round2(Math.min(0.95, 0.4 + 0.5 * (main / Math.max(1, total)) + 0.05 * total)),
      evidence: main,
      lastSeenAt: null,
    });
  }
  return out;
}

const EMPTY_STATS: UserStats = {
  items: new Map(),
  lastBought: new Map(),
  lastBoughtSub: new Map(),
  mids: new Map(),
  subs: new Map(),
  brandsByMid: new Map(),
  brands: new Map(),
  stores: new Map(),
  mainStore: null,
};

/**
 * Ranked "Moje akcije" for one user (or, with stats = null, for a user we know nothing about).
 * @param key   stable id for the daily shuffle (userId, or "city:nis")
 * @param day   "YYYY-MM-DD" (Belgrade)
 * @param shownRecently  products that were in this user's top places on the last few days
 */
export function rankForUser(
  statsOrNull: UserStats | null,
  ctx: CityContext,
  cfg: DealsConfig,
  key: string,
  day: string,
  shownRecently: Map<number, number> = new Map(),
): RankedItem[] {
  const stats = statsOrNull ?? EMPTY_STATS;
  const t = cfg.thresholds;
  const w = cfg.weights;
  const today = new Date(`${day}T12:00:00Z`);
  const excluded = new Set(cfg.excludeMidCategories);
  const small = new Set(cfg.smallSubCategories);
  const fillerSubs = new Set(cfg.fillerSubCategories);
  const main = stats.mainStore;
  const mine = new Set(stats.stores.keys());
  const rnd = seededRandom(`${key}|${day}`);
  const storeBonus = (chain: string) => (chain === main ? w.mainStore : mine.has(chain) ? w.otherOwnStore : 0);

  const cands: RankedItem[] = [];
  const add = (o: Offer, rank: RankedItem["rank"], base: number, reason: string) => {
    const info = ctx.std.get(o.sid);
    if (!info || (info.mid && excluded.has(info.mid))) return;
    const sub = normSub(o.sid, ctx.std);
    const save = o.ref - o.price;
    const pct = save / o.ref;
    const isSmall = small.has(sub);
    if (isSmall) {
      if (pct < t.smallMinSavePct) return;
    } else if (rank === 0) {
      if (save < t.ownMinSaveRsd && pct < t.minSavePct) return;
    } else if (save < t.categoryMinSaveRsd && pct < t.minSavePct) return;

    const cycle = cycleDays(sub, cfg);
    const last = stats.lastBoughtSub.get(sub);
    let due = w.dueUnknown;
    if (last) {
      const days = (today.getTime() - last.getTime()) / DAY_MS;
      if (rank === 0 && days < cfg.justBoughtFraction * cycle) return; // just bought it
      due = Math.min(days / cycle, w.dueCap);
    }
    let score =
      base +
      storeBonus(o.chain) +
      w.valuePct * pct +
      Math.min(w.valueRsdCap, save / w.valueRsdDivisor) +
      w.due * due +
      rnd() * w.jitter;
    if (isSmall) score += w.small;
    score -= cfg.fatiguePenalty * (shownRecently.get(o.sid) ?? 0);
    cands.push({
      sid: o.sid,
      name: info.name,
      brand: info.brand,
      image: info.image,
      store: o.chain,
      price: round2(o.price),
      ref: round2(o.ref),
      kind: o.kind,
      rank,
      reason,
      mid: info.mid,
      sub,
      small: isSmall,
      score: round2(score),
    });
  };

  const offersFor = (sid: number): Offer[] => {
    const perChain = ctx.index.get(sid);
    if (!perChain) return [];
    const inCity = [...perChain.entries()].filter(([c]) => ctx.chains.has(c));
    const out: Offer[] = [];
    for (const [chain, p] of inCity) {
      if (p.before != null && p.before > p.price) out.push({ sid, chain, price: p.price, ref: p.before, kind: "deal" });
    }
    if (inCity.length >= 2) {
      const sorted = [...inCity].sort((a, b) => a[1].price - b[1].price);
      const [chain, best] = sorted[0];
      const others = sorted.slice(1).map(([, p]) => p.price);
      const avg = others.reduce((a, b) => a + b, 0) / others.length;
      if (sorted[1][1].price > best.price && (avg - best.price) / avg >= t.ownCheapMinPct) {
        out.push({ sid, chain, price: best.price, ref: avg, kind: "cheap" });
      }
    }
    return out;
  };

  // A) products he buys
  for (const sid of stats.items.keys()) {
    for (const o of offersFor(sid)) add(o, 0, o.kind === "deal" ? w.ownDeal : w.ownCheap, "Kupuješ ovo");
  }
  // What people really buy inside a subcategory: a deep discount on a brand nobody buys (Orangina
  // at -50%) must not beat the brands people put in the basket (Coca-Cola, Knjaz, Moja Kravica).
  const brandAdj = (o: Offer): number => {
    if (!ctx.popularBrands) return 0;
    const brand = (ctx.std.get(o.sid)?.brand ?? "").toLowerCase();
    const buyers = brand ? ctx.popularBrands.get(`${normSub(o.sid, ctx.std)}|${brand}`) ?? 0 : 0;
    if (buyers === 0 && (ctx.popular.get(o.sid) ?? 0) === 0) return -(w.unknownBrandPenalty ?? 0);
    return (w.popularBrandPerBuyer ?? 0) * Math.min(buyers, w.popularBrandCap ?? 0);
  };

  // B) his brands and subcategories
  for (const [mid, count] of stats.mids) {
    for (const o of ctx.byMid.get(mid) ?? []) {
      if (stats.items.has(o.sid)) continue;
      const sub = normSub(o.sid, ctx.std);
      const boughtSub = (stats.subs.get(sub) ?? 0) > 0;
      if (!boughtSub && count < 3) continue;
      const brand = (ctx.std.get(o.sid)?.brand ?? "").toLowerCase();
      const isBrand = !!brand && (stats.brandsByMid.get(mid)?.has(brand) ?? false);
      const base = (isBrand ? w.brand : w.category) + w.perCategoryPurchase * count + (boughtSub ? w.boughtSubCategory : 0);
      // Not his own brand: the brands people here really buy go first (no -50% on a brand nobody buys).
      add(o, isBrand ? 1 : 2, base + (isBrand ? 0 : brandAdj(o)), isBrand ? "Tvoj brend" : capitalize(sub || mid));
    }
  }
  // C) what many people in the city buy
  for (const [sid, buyers] of ctx.popular) {
    if (buyers < 2 || stats.items.has(sid)) continue;
    for (const o of offersFor(sid)) {
      add(o, 3, (o.kind === "deal" ? w.popularDeal : w.popularCheap) + w.popularPerBuyer * buyers, "Često se kupuje");
    }
  }
  // C2) the best offers in the subcategories many people buy (sok, margarin, kafa, jaja, mleko...),
  // so the list is not limited to the exact products on a handful of receipts.
  if (ctx.popularSubs) {
    for (const offers of ctx.byMid.values()) {
      for (const o of offers) {
        const buyers = ctx.popularSubs.get(normSub(o.sid, ctx.std)) ?? 0;
        if (buyers < 3 || stats.items.has(o.sid)) continue;
        add(
          o,
          3,
          (o.kind === "deal" ? w.popularDeal : w.popularCheap) + (w.popularPerBuyer / 2) * buyers + brandAdj(o),
          "Često se kupuje",
        );
      }
    }
  }
  // D) staples: best offer per everyday subcategory (from his main store when we know it)
  for (const offers of ctx.byMid.values()) {
    for (const o of offers) {
      const sub = normSub(o.sid, ctx.std);
      if (!fillerSubs.has(sub) || stats.items.has(o.sid)) continue;
      if (main && o.chain !== main) continue;
      const food = cfg.nonFoodKeywords.some((k) => sub.includes(k)) ? 0 : w.fillerFood;
      add(o, 3, w.filler + food + brandAdj(o), "Često se kupuje");
    }
  }

  cands.sort((a, b) => Number(a.rank === 3) - Number(b.rank === 3) || b.score - a.score);
  const pick: RankedItem[] = [];
  const usedSid = new Set<number>();
  const usedSub = new Set<string>();
  const perMid = new Map<string, number>();
  let smallCount = 0;
  let otherStore = 0;
  for (const c of cands) {
    if (usedSid.has(c.sid) || usedSub.has(c.sub)) continue;
    if ((perMid.get(c.mid ?? "") ?? 0) >= t.maxPerMidCategory) continue;
    if (c.small && smallCount >= t.maxSmall) continue;
    // "Često se kupuje" only tops the list up to fillUpTo; the rest of "Vidi sve" stays personal.
    if (c.rank === 3 && pick.length >= cfg.fillUpTo) continue;
    if (main && !mine.has(c.store) && c.rank !== 0) {
      if (otherStore >= t.maxOtherStore || c.ref - c.price < t.otherStoreMinSaveRsd) continue;
      otherStore += 1;
    }
    usedSid.add(c.sid);
    usedSub.add(c.sub);
    perMid.set(c.mid ?? "", (perMid.get(c.mid ?? "") ?? 0) + 1);
    if (c.small) smallCount += 1;
    pick.push(c);
    if (pick.length >= cfg.maxItems) break;
  }

  // Every habit he has gets at least one place near the top, if there is a decent offer for it.
  for (const def of cfg.traits) {
    const mids = new Set(def.mids);
    const has = [...stats.mids.keys()].some((m) => mids.has(m));
    if (!has || pick.some((c) => c.mid && mids.has(c.mid))) continue;
    const options = cands.filter((c) => c.mid && mids.has(c.mid) && !usedSid.has(c.sid) && !usedSub.has(c.sub));
    if (!options.length) continue;
    const best = options.reduce((a, b) => (b.score > a.score ? b : a));
    best.habit = def.label;
    if (pick.length >= cfg.maxItems) pick.pop();
    pick.splice(Math.min(t.habitSlotWithin, pick.length), 0, best);
    usedSid.add(best.sid);
    usedSub.add(best.sub);
  }

  // Small things never lead the shelf.
  const head = pick.filter((c) => !c.small).slice(0, t.smallNotInTop);
  const out = [...head, ...pick.filter((c) => !head.includes(c))];
  // Two columns on the "Moje akcije" screen: an even count, so the last row is never half empty.
  if (out.length > 4 && out.length % 2 === 1) out.pop();
  return out;
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}
