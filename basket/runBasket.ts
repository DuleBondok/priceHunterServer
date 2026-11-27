/**
 * Nedeljna korpa - izracunaj za Nis i Leskovac i ispisi u log. SAMO CITA bazu.
 *
 *   npx ts-node --transpile-only basket/runBasket.ts
 *   npx ts-node --transpile-only basket/runBasket.ts --city=leskovac --date=2026-12-01
 *
 * Kandidati i kolicine: basket/nedeljna-korpa.json (menjas taj fajl, ne kod).
 * Upis u bazu (tabela BasketResult) dolazi tek posle odobrene migracije.
 */
import prisma from "../prismaClient";
import rawConfig from "./nedeljna-korpa.json";
import {
  buildPriceIndex,
  computeCityBasket,
  todayBelgrade,
  type BasketConfig,
  type PriceRow,
} from "./basketCore";

const config = rawConfig as BasketConfig;
const rsd = (n: number | null | undefined) =>
  n == null ? "-" : n.toLocaleString("sr-RS", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function runBasketReport(options: { date?: string; cities?: string[] } = {}) {
  const today = options.date ?? todayBelgrade();
  const cityKeys = options.cities?.length ? options.cities : Object.keys(config.cities);
  const ids = [
    ...new Set(config.slots.flatMap((s) => [...s.candidates, ...(typeof s.reference === "number" ? [s.reference] : [])])),
  ];

  const rows = await prisma.$queryRawUnsafe<PriceRow[]>(
    `select "standardizedProductId" as "productId", trim(store) as chain, price,
            "priceBeforeDiscount"::float8 as "priceBeforeDiscount", "offerEndsOn",
            "isAvailable", "flaggedForReview", coalesce("requiresLoyaltyCard", false) as "requiresLoyaltyCard"
       from "Product" where "standardizedProductId" = any($1::int[])`,
    ids,
  );
  const stores = await prisma.$queryRawUnsafe<Array<{ chain: string; city: string }>>(
    `select distinct trim(name) as chain, trim(city) as city from "Store" where name is not null and city is not null`,
  );
  const named = await prisma.$queryRawUnsafe<Array<{ id: number; label: string }>>(
    `select id, concat_ws(' ', brand, name) as label from "StandardizedProduct" where id = any($1::int[])`,
    ids,
  );
  const names = new Map(named.map((n) => [n.id, n.label]));

  const { index, warnings: priceWarnings } = buildPriceIndex(rows, config, today);
  const out: Record<string, ReturnType<typeof computeCityBasket>> = {};

  console.log(`[BASKET] ${config.name} - ${today}`);
  for (const key of cityKeys) {
    const city = config.cities[key];
    if (!city) throw new Error(`[BASKET] Nepoznat grad: ${key}`);
    const chains = [
      ...new Set(stores.filter((s) => s.city.toLowerCase() === city.dbCity.toLowerCase()).map((s) => s.chain)),
    ].sort();
    const res = computeCityBasket(config, index, chains, names);
    out[key] = res;

    if (!res.winner) {
      console.log(`[BASKET] ${city.label}: nijedan lanac nema kompletnu korpu`);
    } else {
      console.log(
        `[BASKET] ${city.label}: ${res.winner.chain} ${rsd(res.winner.total)} din` +
          (res.nearTie ? " (skoro isto kao drugi)" : "") +
          (res.savings
            ? ` | poznati brendovi ${rsd(res.reference.total)} | usteda ${rsd(res.savings.amount)} (${res.savings.percent}%)`
            : ""),
      );
      for (const it of res.winner.items) {
        console.log(
          `[BASKET]   ${it.qty} x ${it.label} -> ${it.productId} ${it.name ?? ""} ${rsd(it.lineTotal)}` +
            (it.showBadge ? ` (akcija do ${it.offerEndsOn})` : ""),
        );
      }
      for (const o of res.others) console.log(`[BASKET]   ${o.chain}: ${rsd(o.total)} (+${rsd(o.diff)})`);
    }
    for (const w of res.warnings) console.log(`[BASKET]   ! ${JSON.stringify(w)}`);
  }
  for (const w of priceWarnings) {
    console.log(`[BASKET] preskocena cena (istekla akcija): ${w.productId} ${w.chain} ${w.price} do ${w.offerEndsOn}`);
  }
  return { date: today, cities: out, priceWarnings };
}

if (require.main === module) {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, ...v] = a.replace(/^--/, "").split("=");
      return [k, v.join("=")];
    }),
  );
  runBasketReport({ date: args.date || undefined, cities: args.city ? [args.city] : undefined })
    .catch((e) => {
      console.error("[BASKET] failed:", e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
