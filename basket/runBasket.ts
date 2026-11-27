/**
 * Nedeljna korpa - izracunaj za Nis i Leskovac, ispisi u log i (sa --write) upisi u BasketSnapshot.
 * Aplikacija je cita preko pricely-api: GET /api/baskets/weekly?city=leskovac.
 *
 *   npx ts-node --transpile-only basket/runBasket.ts                 (samo log, nista ne upisuje)
 *   npx ts-node --transpile-only basket/runBasket.ts --write         (log + upis u bazu)
 *   npx ts-node --transpile-only basket/runBasket.ts --city=leskovac --date=2026-12-01
 *
 * Kandidati i kolicine: basket/nedeljna-korpa.json (menjas taj fajl, ne kod).
 * Cron (runScheduledJob.ts) uvek upisuje. Grad bez ijedne kompletne korpe zadrzava stari red
 * (bolje jucerasnja korpa nego prazna kartica).
 */
import prisma from "../prismaClient";
import rawConfig from "./nedeljna-korpa.json";
import {
  buildPriceIndex,
  computeCityBasket,
  todayBelgrade,
  type BasketConfig,
  type BasketItem,
  type PriceRow,
} from "./basketCore";

const config = rawConfig as BasketConfig;
const rsd = (n: number | null | undefined) =>
  n == null ? "-" : n.toLocaleString("sr-RS", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** What the app shows (one row per city in "BasketSnapshot"). */
export type BasketSnapshotPayload = {
  basketSlug: string;
  basketName: string;
  city: string;
  cityLabel: string;
  /** Belgrade date the prices are from, "YYYY-MM-DD". */
  date: string;
  computedAt: string;
  itemCount: number;
  winner: { chain: string; total: number; items: BasketItem[] };
  others: Array<{ chain: string; total: number; diff: number }>;
  nearTie: boolean;
  maxOtherTotal: number | null;
  referenceTotal: number | null;
  savings: { amount: number; percent: number; monthly: number } | null;
};

function toSnapshotPayload(
  cityKey: string,
  cityLabel: string,
  date: string,
  computedAt: Date,
  res: ReturnType<typeof computeCityBasket>,
): BasketSnapshotPayload | null {
  if (!res.winner || res.winner.total == null) return null;
  return {
    basketSlug: config.slug,
    basketName: config.name,
    city: cityKey,
    cityLabel,
    date,
    computedAt: computedAt.toISOString(),
    itemCount: res.winner.items.reduce((s, i) => s + i.qty, 0),
    winner: { chain: res.winner.chain, total: res.winner.total, items: res.winner.items },
    others: res.others,
    nearTie: res.nearTie,
    maxOtherTotal: res.maxOtherTotal,
    referenceTotal: res.reference.total,
    savings: res.savings,
  };
}

async function writeSnapshot(payload: BasketSnapshotPayload, computedAt: Date): Promise<void> {
  const id = `${payload.basketSlug}:${payload.city}`;
  await prisma.$executeRawUnsafe(
    `insert into "BasketSnapshot" ("id", "basketSlug", "city", "computedAt", "payload", "updatedAt")
     values ($1, $2, $3, $4, $5::jsonb, now())
     on conflict ("id") do update set
       "computedAt" = excluded."computedAt", "payload" = excluded."payload", "updatedAt" = now()`,
    id,
    payload.basketSlug,
    payload.city,
    computedAt,
    JSON.stringify(payload),
  );
}

export async function runBasketReport(options: { date?: string; cities?: string[]; write?: boolean } = {}) {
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
  const named = await prisma.$queryRawUnsafe<Array<{ id: number; label: string; image: string | null }>>(
    `select id, concat_ws(' ', brand, name) as label, image from "StandardizedProduct" where id = any($1::int[])`,
    ids,
  );
  const names = new Map(named.map((n) => [n.id, n.label]));
  const images = new Map(named.map((n) => [n.id, n.image]));
  const computedAt = new Date();

  const { index, warnings: priceWarnings } = buildPriceIndex(rows, config, today);
  const out: Record<string, ReturnType<typeof computeCityBasket>> = {};

  console.log(`[BASKET] ${config.name} - ${today}`);
  for (const key of cityKeys) {
    const city = config.cities[key];
    if (!city) throw new Error(`[BASKET] Nepoznat grad: ${key}`);
    const chains = [
      ...new Set(stores.filter((s) => s.city.toLowerCase() === city.dbCity.toLowerCase()).map((s) => s.chain)),
    ].sort();
    const res = computeCityBasket(config, index, chains, names, images);
    out[key] = res;

    if (options.write) {
      const payload = toSnapshotPayload(key, city.label, today, computedAt, res);
      if (!payload) {
        console.warn(`[BASKET] ${city.label}: nije upisano (nema kompletne korpe), ostaje prethodna`);
      } else {
        try {
          await writeSnapshot(payload, computedAt);
          console.log(`[BASKET] ${city.label}: upisano u BasketSnapshot`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            msg.includes("BasketSnapshot") && msg.includes("does not exist")
              ? "[BASKET] Tabela BasketSnapshot jos ne postoji (migracija nije pokrenuta) - preskacem upis"
              : `[BASKET] ${city.label}: upis nije uspeo: ${msg}`,
          );
        }
      }
    }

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
  runBasketReport({
    date: args.date || undefined,
    cities: args.city ? [args.city] : undefined,
    write: "write" in args || Boolean(process.env.npm_config_write),
  })
    .catch((e) => {
      console.error("[BASKET] failed:", e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
