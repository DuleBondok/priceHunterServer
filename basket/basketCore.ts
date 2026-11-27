/**
 * Nedeljna korpa - cista logika racunanja (bez baze).
 * Pravila: specifikacija "Nedeljna korpa" (jedna prodavnica, istekle akcije se ne racunaju,
 * lanac bez neke stavke se ne rangira, usteda u odnosu na poznate brendove).
 */

export type BasketSlot = {
  key: string;
  label: string;
  qty: number;
  /** StandardizedProduct id poznatog brenda, ili "avgCandidates" (prosek svih kandidata). */
  reference: number | "avgCandidates";
  candidates: number[];
};

export type BasketConfig = {
  slug: string;
  name: string;
  nearTieThresholdRsd?: number;
  badgeMinDiscountPct?: number;
  cities: Record<string, { label: string; dbCity: string }>;
  excludePrices?: Array<{ productId: number; chain: string; reason?: string }>;
  slots: BasketSlot[];
};

export type PriceRow = {
  productId: number;
  chain: string | null;
  price: string | null;
  priceBeforeDiscount: number | null;
  offerEndsOn: string | null;
  isAvailable: boolean | null;
  flaggedForReview: boolean | null;
  requiresLoyaltyCard: boolean | null;
};

type PriceEntry = { price: number; before: number | null; offerEndsOn: string | null; discountPct: number };
export type PriceIndex = Map<number, Map<string, PriceEntry>>;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** "416.99 RSD" -> 416.99 ; prazno/nevazece -> 0 */
export function parsePrice(raw: string | null | undefined): number {
  if (raw == null || raw === "") return 0;
  const m = String(raw).replace(",", ".").match(/\d+(\.\d+)?/);
  const n = m ? parseFloat(m[0]) : 0;
  return Number.isFinite(n) ? n : 0;
}

/** "30.11.2026" ili "2026-11-30" -> "2026-11-30" ; ostalo -> null */
export function parseOfferDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  let m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

/** Danasnji datum u Beogradu kao "YYYY-MM-DD". */
export function todayBelgrade(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Belgrade" }).format(now);
}

export function buildPriceIndex(rows: PriceRow[], config: BasketConfig, today: string) {
  const excluded = new Set((config.excludePrices ?? []).map((e) => `${e.productId}|${e.chain}`));
  const index: PriceIndex = new Map();
  const warnings: Array<{ type: "istekla-akcija"; productId: number; chain: string; price: number; offerEndsOn: string }> = [];
  for (const r of rows) {
    const chain = String(r.chain ?? "").trim();
    if (!chain) continue;
    if (!r.isAvailable || r.flaggedForReview || r.requiresLoyaltyCard) continue;
    const price = parsePrice(r.price);
    if (price <= 0) continue;
    if (excluded.has(`${r.productId}|${chain}`)) continue;
    const before = r.priceBeforeDiscount == null ? null : Number(r.priceBeforeDiscount);
    const offerEndsOn = parseOfferDate(r.offerEndsOn);
    // Istekla akcija, a cena je jos akcijska: preskoci dok scraper ne povuce novu cenu.
    if (offerEndsOn && offerEndsOn < today && before != null && before > price) {
      warnings.push({ type: "istekla-akcija", productId: r.productId, chain, price, offerEndsOn });
      continue;
    }
    const discountPct = before != null && before > price ? round2(((before - price) / before) * 100) : 0;
    let byChain = index.get(r.productId);
    if (!byChain) index.set(r.productId, (byChain = new Map()));
    const prev = byChain.get(chain);
    if (!prev || price < prev.price) {
      byChain.set(chain, {
        price,
        before,
        offerEndsOn: offerEndsOn && offerEndsOn >= today ? offerEndsOn : null,
        discountPct,
      });
    }
  }
  return { index, warnings };
}

export type BasketItem = {
  slot: string;
  label: string;
  productId: number;
  name: string | null;
  image: string | null;
  qty: number;
  price: number;
  lineTotal: number;
  offerEndsOn: string | null;
  showBadge: boolean;
};

export type ChainBasket = {
  chain: string;
  complete: boolean;
  missing: string[];
  total: number | null;
  items: BasketItem[];
};

export function computeCityBasket(
  config: BasketConfig,
  index: PriceIndex,
  chains: string[],
  names: Map<number, string> = new Map(),
  images: Map<number, string | null> = new Map(),
) {
  const badgeMin = config.badgeMinDiscountPct ?? 5;
  const priceOf = (id: number, chain: string) => index.get(id)?.get(chain) ?? null;
  const warnings: Array<Record<string, unknown>> = [];

  const results: ChainBasket[] = chains.map((chain) => {
    const items: BasketItem[] = [];
    const missing: string[] = [];
    for (const slot of config.slots) {
      let best: { id: number; p: PriceEntry } | null = null;
      for (const id of slot.candidates) {
        const p = priceOf(id, chain);
        if (p && (!best || p.price < best.p.price)) best = { id, p };
      }
      if (!best) {
        missing.push(slot.label);
        continue;
      }
      items.push({
        slot: slot.key,
        label: slot.label,
        productId: best.id,
        name: names.get(best.id) ?? null,
        image: images.get(best.id) ?? null,
        qty: slot.qty,
        price: best.p.price,
        lineTotal: round2(best.p.price * slot.qty),
        offerEndsOn: best.p.offerEndsOn,
        showBadge: best.p.discountPct >= badgeMin && best.p.offerEndsOn != null,
      });
    }
    const complete = missing.length === 0;
    const total = complete ? round2(items.reduce((s, i) => s + i.lineTotal, 0)) : null;
    return { chain, complete, missing, total, items };
  });

  for (const r of results) {
    if (!r.complete) warnings.push({ type: "nekompletna-korpa", chain: r.chain, missing: r.missing });
  }

  // Referentna korpa: poznati brendovi po prosecnoj ceni u gradu.
  const reference = config.slots.map((slot) => {
    const ids = slot.reference === "avgCandidates" ? slot.candidates : [slot.reference];
    const prices: number[] = [];
    for (const id of ids) for (const c of chains) {
      const p = priceOf(id, c);
      if (p) prices.push(p.price);
    }
    const avg = prices.length ? prices.reduce((s, v) => s + v, 0) / prices.length : null;
    if (avg == null) warnings.push({ type: "nema-reference", slot: slot.label });
    return {
      slot: slot.key,
      label: slot.label,
      avgPrice: avg == null ? null : round2(avg),
      lineTotal: avg == null ? null : round2(avg * slot.qty),
    };
  });
  const referenceTotal = reference.every((r) => r.lineTotal != null)
    ? round2(reference.reduce((s, r) => s + (r.lineTotal ?? 0), 0))
    : null;

  const ranked = results.filter((r) => r.complete).sort((a, b) => (a.total ?? 0) - (b.total ?? 0));
  const winner = ranked[0] ?? null;
  const others = winner
    ? ranked.slice(1).map((r) => ({ chain: r.chain, total: r.total as number, diff: round2((r.total as number) - (winner.total as number)) }))
    : [];
  const nearTie = others.length > 0 && others[0].diff < (config.nearTieThresholdRsd ?? 50);

  let savings: { amount: number; percent: number; monthly: number } | null = null;
  if (winner && referenceTotal != null) {
    const amount = round2(referenceTotal - (winner.total as number));
    savings = {
      amount,
      percent: round2((amount / referenceTotal) * 100),
      monthly: Math.round((amount * 4) / 100) * 100,
    };
  }

  return {
    winner,
    others,
    nearTie,
    maxOtherTotal: others.length ? others[others.length - 1].total : null,
    reference: { total: referenceTotal, items: reference },
    savings,
    chains: results,
    warnings,
  };
}
