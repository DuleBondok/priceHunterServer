/**
 * Korpe (nedeljna, slavska) - izracunaj za Nis i Leskovac, ispisi u log i (sa --write) upisi u BasketSnapshot.
 * Aplikacija ih cita preko pricely-api: GET /api/baskets/weekly?city=leskovac, /api/baskets/slavska?city=nis.
 *
 *   npx ts-node --transpile-only basket/runBasket.ts                       (sve korpe, samo log)
 *   npx ts-node --transpile-only basket/runBasket.ts --write               (log + upis u bazu)
 *   npx ts-node --transpile-only basket/runBasket.ts --basket=slavska-korpa --city=leskovac --date=2026-12-01
 *
 * Kandidati i kolicine: basket/<korpa>.json (menjas taj fajl, ne kod).
 * Korpa sa "variants" (npr. broj gostiju) racuna se za svaku varijantu; glavna polja payload-a su
 * podrazumevana varijanta, pa starija aplikacija i dalje radi.
 * Cron (runScheduledJob.ts) uvek upisuje. Grad bez ijedne kompletne korpe zadrzava stari red
 * (bolje jucerasnja korpa nego prazna kartica).
 */
import prisma from "../prismaClient";
import nedeljnaConfig from "./nedeljna-korpa.json";
import slavskaConfig from "./slavska-korpa.json";
import hemijaConfig from "./kucna-hemija.json";
import {
  buildPriceIndex,
  candidateId,
  computeCityBasket,
  configForVariant,
  defaultVariantKey,
  todayBelgrade,
  type BasketConfig,
  type BasketEvent,
  type BasketItem,
  type PriceRow,
} from "./basketCore";

/** Sve korpe koje cron racuna. Nova korpa = novi .json ovde. */
export const BASKET_CONFIGS: BasketConfig[] = [
  nedeljnaConfig as unknown as BasketConfig,
  slavskaConfig as unknown as BasketConfig,
  hemijaConfig as unknown as BasketConfig,
];

const rsd = (n: number | null | undefined) =>
  n == null ? "-" : n.toLocaleString("sr-RS", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type CityResult = ReturnType<typeof computeCityBasket>;

/** Rezultat jedne varijante (broj gostiju) - isti oblik kao glavna polja payload-a. */
export type BasketVariantPayload = {
  key: string;
  label: string;
  shortLabel: string;
  itemCount: number;
  winner: { chain: string; total: number; items: BasketItem[] };
  others: Array<{ chain: string; total: number; diff: number }>;
  nearTie: boolean;
  maxOtherTotal: number | null;
  referenceTotal: number | null;
  savings: { amount: number; percent: number; monthly: number } | null;
};

/** What the app shows (one row per basket and city in "BasketSnapshot"). */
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
  /** Samo za korpe sa varijantama: sve varijante i koja je podrazumevana (glavna polja su ona). */
  variants?: BasketVariantPayload[];
  defaultVariant?: string;
  event?: BasketEvent;
};

function variantPayload(
  key: string,
  label: string,
  shortLabel: string,
  res: CityResult,
): BasketVariantPayload | null {
  if (!res.winner || res.winner.total == null) return null;
  return {
    key,
    label,
    shortLabel,
    itemCount: res.winner.items.length, // different products, not pieces (6 x voda = 1)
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

function logResult(cityLabel: string, title: string, res: CityResult, withItems: boolean): void {
  if (!res.winner) {
    console.log(`[BASKET] ${cityLabel}${title}: nijedan lanac nema kompletnu korpu`);
    return;
  }
  console.log(
    `[BASKET] ${cityLabel}${title}: ${res.winner.chain} ${rsd(res.winner.total)} din` +
      (res.nearTie ? " (skoro isto kao drugi)" : "") +
      (res.savings
        ? ` | poznati brendovi ${rsd(res.reference.total)} | usteda ${rsd(res.savings.amount)} (${res.savings.percent}%)`
        : ""),
  );
  if (!withItems) return;
  for (const it of res.winner.items) {
    console.log(
      `[BASKET]   ${it.qty} x ${it.label} -> ${it.productId} ${it.name ?? ""} ${rsd(it.lineTotal)}` +
        (it.showBadge ? ` (akcija do ${it.offerEndsOn})` : ""),
    );
  }
  for (const o of res.others) console.log(`[BASKET]   ${o.chain}: ${rsd(o.total)} (+${rsd(o.diff)})`);
}

async function runOneBasket(
  config: BasketConfig,
  options: { date?: string; cities?: string[]; write?: boolean },
) {
  const today = options.date ?? todayBelgrade();
  const cityKeys = options.cities?.length ? options.cities : Object.keys(config.cities);
  const ids = [
    ...new Set(
      config.slots.flatMap((s) => [...s.candidates.map(candidateId), ...(typeof s.reference === "number" ? [s.reference] : [])]),
    ),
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
  const defaultKey = defaultVariantKey(config);
  const variants = config.variants ?? [];
  const out: Record<string, CityResult> = {};

  console.log(`[BASKET] ${config.name} - ${today}`);
  for (const key of cityKeys) {
    const city = config.cities[key];
    if (!city) throw new Error(`[BASKET] Nepoznat grad: ${key}`);
    const chains = [
      ...new Set(stores.filter((s) => s.city.toLowerCase() === city.dbCity.toLowerCase()).map((s) => s.chain)),
    ].sort();

    // Glavni rezultat: podrazumevana varijanta (ili cela korpa ako varijanti nema).
    const mainConfig = defaultKey ? configForVariant(config, defaultKey) : config;
    const res = computeCityBasket(mainConfig, index, chains, names, images);
    out[key] = res;

    const variantPayloads: BasketVariantPayload[] = [];
    for (const v of variants) {
      const vRes = v.key === defaultKey ? res : computeCityBasket(configForVariant(config, v.key), index, chains, names, images);
      const vp = variantPayload(v.key, v.label, v.shortLabel ?? v.label, vRes);
      if (vp) variantPayloads.push(vp);
      if (v.key !== defaultKey) logResult(city.label, ` [${v.label}]`, vRes, false);
    }

    logResult(city.label, defaultKey ? ` [${variants.find((v) => v.key === defaultKey)?.label}]` : "", res, true);
    for (const w of res.warnings) console.log(`[BASKET]   ! ${JSON.stringify(w)}`);

    if (options.write) {
      if (!res.winner || res.winner.total == null) {
        console.warn(`[BASKET] ${city.label}: nije upisano (nema kompletne korpe), ostaje prethodna`);
        continue;
      }
      const payload: BasketSnapshotPayload = {
        basketSlug: config.slug,
        basketName: config.name,
        city: key,
        cityLabel: city.label,
        date: today,
        computedAt: computedAt.toISOString(),
        itemCount: res.winner.items.length, // different products, not pieces (6 x voda = 1)
        winner: { chain: res.winner.chain, total: res.winner.total, items: res.winner.items },
        others: res.others,
        nearTie: res.nearTie,
        maxOtherTotal: res.maxOtherTotal,
        referenceTotal: res.reference.total,
        savings: res.savings,
        ...(variantPayloads.length ? { variants: variantPayloads, defaultVariant: defaultKey ?? undefined } : {}),
        ...(config.event ? { event: config.event } : {}),
      };
      try {
        await writeSnapshot(payload, computedAt);
        console.log(`[BASKET] ${city.label}: upisano u BasketSnapshot (${config.slug})`);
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
  for (const w of priceWarnings) {
    console.log(`[BASKET] preskocena cena (istekla akcija): ${w.productId} ${w.chain} ${w.price} do ${w.offerEndsOn}`);
  }
  return { date: today, cities: out, priceWarnings };
}

/**
 * Racuna sve korpe (ili samo jednu, basket: "slavska-korpa"). Jedna korpa koja pukne ne zaustavlja ostale.
 */
export async function runBasketReport(
  options: { date?: string; cities?: string[]; write?: boolean; basket?: string } = {},
) {
  const configs = options.basket ? BASKET_CONFIGS.filter((c) => c.slug === options.basket) : BASKET_CONFIGS;
  if (!configs.length) throw new Error(`[BASKET] Nepoznata korpa: ${options.basket}`);
  const results: Record<string, Awaited<ReturnType<typeof runOneBasket>>> = {};
  for (const config of configs) {
    try {
      results[config.slug] = await runOneBasket(config, options);
    } catch (err) {
      console.error(`[BASKET] ${config.name} nije uspela:`, err instanceof Error ? err.message : err);
    }
  }
  return results;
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
    basket: args.basket || undefined,
    write: "write" in args || Boolean(process.env.npm_config_write),
  })
    .catch((e) => {
      console.error("[BASKET] failed:", e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
