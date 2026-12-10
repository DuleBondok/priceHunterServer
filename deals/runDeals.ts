/**
 * "Moje akcije" - dnevni proracun za svakog korisnika (Nis, Leskovac):
 *   profil (UserShoppingProfile), navike (UserTrait) i rangirana lista preporuka (UserDealsSnapshot),
 *   plus lista za korisnike bez podataka po gradu (CityDealsSnapshot).
 * Pokrece ga cron posle scrape-a i korpi (runScheduledJob.ts). Aplikacija i admin samo citaju tabele.
 *
 *   npx ts-node --transpile-only deals/runDeals.ts                      (samo racuna i ispisuje, ne upisuje)
 *   npx ts-node --transpile-only deals/runDeals.ts --write              (upisuje u bazu)
 *   npx ts-node --transpile-only deals/runDeals.ts --city=nis --user=<uuid> --date=2026-12-05
 *
 * Pravila i brojevi: deals/dealsConfig.json.
 * Liste i omiljeni se citaju iz Supabase-a (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY: secret key sb_secret_... ili stari service_role). Bez njih racuna
 * samo iz racuna i to ispise u log.
 */
import prisma from "../prismaClient";
import { buildPriceIndex, todayBelgrade, type PriceRow } from "../basket/basketCore";
import rawConfig from "./dealsConfig.json";
import {
  buildCityOffers,
  buildProfile,
  buildStats,
  computeTraits,
  rankForUser,
  type Offer,
  normSub,
  type CityContext,
  type DealsConfig,
  type PriceIndex,
  type Purchase,
  type RankedItem,
  type Receipt,
  type StdInfo,
  type UserInput,
} from "./dealsCore";

const cfg = rawConfig as unknown as DealsConfig;
const BATCH = 300;

export type DealsRunOptions = { write?: boolean; date?: string; cities?: string[]; userId?: string };

function foldCity(s: string | null | undefined): string {
  return String(s ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "dj");
}

/** Receipt store name -> chain name used in "Product".store. */
function receiptChain(name: string | null): string | null {
  if (!name) return null;
  const n = name.toLowerCase();
  if (n.includes("spin")) return "Spin";
  if (n.includes("lazar")) return "Mlekara Lazar";
  // Prima Nova is the legal name of Zlatan Trag.
  if (n.includes("prima nova") || n.includes("zlatan trag")) return "Zlatan Trag";
  if (n.includes("idea")) return "Idea";
  if (n.includes("delhaize") || n.includes("maxi")) return "Maxi";
  if (n.includes("univerexport")) return "Univerexport";
  if (n.includes("velpro") || n === "as") return "AS";
  if (/\bdis\b/.test(n)) return "DIS";
  // Anything else (a cafe, a kiosk...) is not a grocery chain we compare: it does not count as a store.
  return null;
}

type SupabaseRow = { user_id: string; product_id: string; added_at_ms: number | string | null };

async function fetchSupabase(table: string): Promise<SupabaseRow[] | null> {
  const url = (process.env.SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL || "").trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!url || !key) return null;
  const rows: SupabaseRow[] = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const res = await fetch(
      `${url.replace(/\/$/, "")}/rest/v1/${table}?select=user_id,product_id,added_at_ms&order=user_id.asc,product_id.asc`,
      {
        headers: {
          apikey: key,
          // New Supabase secret keys (sb_secret_...) go only in "apikey"; the legacy service_role JWT also as Bearer.
          ...(key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}),
          Range: `${from}-${from + page - 1}`,
          "Range-Unit": "items",
        },
      },
    );
    if (!res.ok) throw new Error(`Supabase ${table}: HTTP ${res.status}`);
    const chunk = (await res.json()) as SupabaseRow[];
    rows.push(...chunk);
    if (chunk.length < page) break;
  }
  return rows;
}

async function tableExists(name: string): Promise<boolean> {
  const r = await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(`select to_regclass($1) is not null as ok`, `"${name}"`);
  return !!r[0]?.ok;
}

export async function runDealsReport(options: DealsRunOptions = {}) {
  const day = options.date ?? todayBelgrade();
  const cities = (options.cities?.length ? options.cities : cfg.cities).map(foldCity);
  const write = !!options.write;
  const started = Date.now();
  console.log(`[DEALS] Moje akcije - ${day} - ${cities.join(", ")}${write ? "" : " (bez upisa)"}`);

  if (write) {
    for (const t of ["UserShoppingProfile", "UserTrait", "UserDealsSnapshot", "CityDealsSnapshot"]) {
      if (!(await tableExists(t))) {
        console.warn(`[DEALS] Tabela ${t} ne postoji (migracija nije pokrenuta) - preskacem`);
        return null;
      }
    }
  }

  // --- users and their city
  const userRows = await prisma.$queryRawUnsafe<Array<{ userId: string; city: string | null }>>(
    `select "userId", coalesce("verifiedCity", city) as city from "UserCity"`,
  );
  const cityOf = new Map<string, string>();
  for (const u of userRows) {
    const c = foldCity(u.city);
    if (cities.includes(c) && (!options.userId || u.userId === options.userId)) cityOf.set(u.userId, c);
  }

  // --- receipts and receipt lines
  const hasLines = await tableExists("ReceiptLine");
  const receiptRows = await prisma.$queryRawUnsafe<
    Array<{ id: number; userId: string; store: string | null; at: Date | null; total: number | null }>
  >(
    `select r.id, r."userId",
            coalesce(r."fiscalStoreName",
                     ${hasLines ? `(select l.store from "ReceiptLine" l where l."receiptId" = r.id and l.store is not null limit 1)` : "null"}) as store,
            r."purchasedAt" as at,
            ${hasLines ? `(select sum(l."totalRsd")::float8 from "ReceiptLine" l where l."receiptId" = r.id)` : "null::float8"} as total
       from "ReceiptScan" r
      where r.status = 'confirmed' and r."userId" is not null`,
  );
  const lineRows = hasLines
    ? await prisma.$queryRawUnsafe<Array<{ userId: string; sid: number; at: Date | null }>>(
        `select l."userId", l."standardizedProductId" as sid, coalesce(l."purchasedAt", r."purchasedAt") as at
           from "ReceiptLine" l join "ReceiptScan" r on r.id = l."receiptId"
          where r.status = 'confirmed' and l."userId" is not null
            and l."matchType" in ('exact', 'similar') and l."standardizedProductId" is not null`,
      )
    : [];
  if (!hasLines) console.warn("[DEALS] Tabela ReceiptLine ne postoji - racuni se koriste samo za prodavnicu");

  // --- lists and favourites (Supabase)
  let fav: SupabaseRow[] = [];
  let list: SupabaseRow[] = [];
  try {
    const [f, l, r] = await Promise.all([
      fetchSupabase("user_favourites"),
      fetchSupabase("user_shopping_list"),
      fetchSupabase("user_recently_added"),
    ]);
    if (f == null) console.warn("[DEALS] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY nisu podeseni - liste i omiljeni se preskacu");
    fav = f ?? [];
    list = [...(l ?? []), ...(r ?? [])];
  } catch (err) {
    console.warn("[DEALS] Supabase nije dostupan - liste i omiljeni se preskacu:", err instanceof Error ? err.message : err);
  }

  // --- per-user input
  const inputs = new Map<string, UserInput>();
  const inputFor = (userId: string): UserInput | null => {
    const city = cityOf.get(userId);
    if (!city) return null;
    let u = inputs.get(userId);
    if (!u) inputs.set(userId, (u = { userId, city, receipts: [], purchases: [] }));
    return u;
  };
  for (const userId of cityOf.keys()) inputFor(userId);
  for (const r of receiptRows) {
    const u = inputFor(r.userId);
    if (!u) continue;
    const chain = receiptChain(r.store);
    if (chain && cfg.excludeChains.includes(chain)) continue;
    u.receipts.push({ id: r.id, chain, at: r.at, totalRsd: r.total } satisfies Receipt);
  }
  for (const l of lineRows) inputFor(l.userId)?.purchases.push({ sid: Number(l.sid), at: l.at, source: "receipt" });
  const pushRow = (row: SupabaseRow, source: Purchase["source"]) => {
    const sid = Number(row.product_id);
    if (!Number.isInteger(sid) || sid <= 0) return;
    const ms = row.added_at_ms == null ? null : Number(row.added_at_ms);
    inputFor(row.user_id)?.purchases.push({ sid, at: ms ? new Date(ms) : null, source });
  };
  for (const r of list) pushRow(r, "list");
  for (const r of fav) pushRow(r, "favourite");

  // --- habits survey from the app (stores + what he buys); counts only without receipts
  if (await tableExists("UserHabitSurvey")) {
    const rows = await prisma.$queryRawUnsafe<Array<{ userId: string; stores: unknown; buys: unknown }>>(
      `select "userId", stores, buys from "UserHabitSurvey"`,
    );
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    for (const r of rows) {
      const u = inputs.get(r.userId);
      if (u) u.survey = { stores: strings(r.stores), buys: strings(r.buys) };
    }
  }


  // --- catalog, prices, chains per city
  const stdRows = await prisma.$queryRawUnsafe<
    Array<{ id: number; name: string; brand: string | null; image: string | null; mid: string | null; sub: string | null }>
  >(`select id, name, brand, image, "midCategory" as mid, "subCategory" as sub from "StandardizedProduct"`);
  const std = new Map<number, StdInfo>(stdRows.map((s) => [s.id, { ...s }]));
  const priceRows = await prisma.$queryRawUnsafe<PriceRow[]>(
    `select "standardizedProductId" as "productId", trim(store) as chain, price,
            "priceBeforeDiscount"::float8 as "priceBeforeDiscount", "offerEndsOn",
            "isAvailable", "flaggedForReview", coalesce("requiresLoyaltyCard", false) as "requiresLoyaltyCard"
       from "Product" where "standardizedProductId" is not null`,
  );
  const { index: rawIndex } = buildPriceIndex(priceRows, { excludePrices: [] } as never, day);
  const index: PriceIndex = new Map();
  for (const [sid, perChain] of rawIndex) {
    const m = new Map<string, { price: number; before: number | null }>();
    for (const [chain, p] of perChain) m.set(chain, { price: p.price, before: p.before != null && p.before > p.price ? p.before : null });
    index.set(sid, m);
  }
  const storeRows = await prisma.$queryRawUnsafe<Array<{ chain: string; city: string }>>(
    `select distinct trim(name) as chain, trim(city) as city from "Store" where name is not null and city is not null`,
  );

  // --- what was in each user's top places on the last days (to rotate)
  const recent = new Map<string, Map<number, number>>();
  if (await tableExists("UserDealsSnapshot")) {
    const rows = await prisma.$queryRawUnsafe<Array<{ userId: string; items: RankedItem[] }>>(
      `select "userId", items from "UserDealsSnapshot"
        where day >= ($1::date - $2::int) and day < $1::date`,
      day,
      cfg.fatigueDays,
    );
    for (const r of rows) {
      let m = recent.get(r.userId);
      if (!m) recent.set(r.userId, (m = new Map()));
      for (const it of (r.items ?? []).slice(0, cfg.homeItems)) m.set(it.sid, (m.get(it.sid) ?? 0) + 1);
    }
  }

  // "Često se kupuje" (new users, and filler for everyone): only what people really bought, from
  // scanned receipts. Favourites and lists are left out on purpose: in the challenges people added
  // whatever was on the home screen. Both cities together, so Niš (few receipts) is not empty.
  const buyersBySid = new Map<number, Set<string>>();
  const buyersBySub = new Map<string, Set<string>>();
  const buyersByBrand = new Map<string, Set<string>>();
  for (const row of lineRows) {
    const sid = Number(row.sid);
    if (!std.has(sid)) continue;
    const sub = normSub(sid, std);
    if (!buyersBySid.has(sid)) buyersBySid.set(sid, new Set());
    buyersBySid.get(sid)!.add(row.userId);
    if (sub) {
      if (!buyersBySub.has(sub)) buyersBySub.set(sub, new Set());
      buyersBySub.get(sub)!.add(row.userId);
      const brand = (std.get(sid)?.brand ?? "").toLowerCase();
      if (brand) {
        const key = `${sub}|${brand}`;
        if (!buyersByBrand.has(key)) buyersByBrand.set(key, new Set());
        buyersByBrand.get(key)!.add(row.userId);
      }
    }
  }
  const receiptPopular = new Map([...buyersBySid].map(([sid, set]) => [sid, set.size] as [number, number]));
  const receiptPopularSubs = new Map([...buyersBySub].map(([sub, set]) => [sub, set.size] as [string, number]));
  const receiptPopularBrands = new Map([...buyersByBrand].map(([k, set]) => [k, set.size] as [string, number]));

  const summary: Record<string, { users: number; personal: number; levels: Record<string, number> }> = {};
  for (const city of cities) {
    const chains = new Set(
      storeRows.filter((s) => foldCity(s.city) === city && !cfg.excludeChains.includes(s.chain)).map((s) => s.chain),
    );
    const users = [...inputs.values()].filter((u) => u.city === city);
    const ctx: CityContext = {
      city,
      chains,
      index,
      std,
      byMid: buildCityOffers(index, std, chains, cfg),
      popular: receiptPopular,
      popularSubs: receiptPopularSubs,
      popularBrands: receiptPopularBrands,
    };
    const cityList = rankForUser(null, ctx, cfg, `city:${city}`, day);
    console.log(`[DEALS] ${city}: lanci ${[...chains].join(", ")}; ${users.length} korisnika; lista za nove: ${cityList.length}`);
    if (!write) {
      for (const it of cityList) {
        console.log(`   ${String(it.score).padStart(7)}  ${it.name} (${it.brand ?? "-"}) – ${it.store} ${it.price} (${it.kind} ${it.ref})`);
      }
    }

    // "Akcije u tvojoj prodavnici" (home): the best akcije of each chain on its own, picked the same
    // way as the city list (what people buy, popular brands, everyday staples), only real
    // discounts. The app API picks the chain per user (his store, survey, nearest).
    const chainLists: Array<{ chain: string; items: RankedItem[] }> = [];
    for (const chain of chains) {
      const byMid = new Map<string, Offer[]>();
      for (const [mid, offers] of ctx.byMid) {
        const own = offers.filter((o) => o.chain === chain && o.kind === "deal");
        if (own.length) byMid.set(mid, own);
      }
      // Longer than what is shown (16): the app leaves out what the user already has in
      // "Akcije za tebe", and the next ones move up instead of the section getting short.
      const chainCfg = { ...cfg, fillUpTo: 40, maxItems: 40 };
      const items = rankForUser(null, { ...ctx, chains: new Set([chain]), byMid }, chainCfg, `chain:${city}:${chain}`, day).filter(
        (it) => it.kind === "deal" && it.ref > it.price && (it.ref - it.price) / it.ref >= cfg.thresholds.dealMinPct,
      );
      if (items.length % 2 === 1 && items.length > 4) items.pop();
      chainLists.push({ chain, items });
    }
    console.log(`[DEALS] ${city}: akcije po prodavnici ${chainLists.map((c) => `${c.chain} ${c.items.length}`).join(", ")}`);
    if (!write) {
      for (const c of chainLists) {
        console.log(`   -- ${c.chain}: ${c.items.slice(0, 6).map((it) => it.name).join(" | ")}`);
      }
    }

    const levels: Record<string, number> = {};
    const profiles: unknown[] = [];
    const traits: unknown[] = [];
    const snapshots: unknown[] = [];
    for (const u of users) {
      // Survey stores we do not compare here (Lidl...) do not count as his stores.
      if (u.survey) u.survey = { ...u.survey, stores: u.survey.stores.filter((s) => chains.has(s)) };
      const stats = buildStats(u, std, cfg);
      const profile = buildProfile(u, stats, cfg);
      levels[profile.dataLevel] = (levels[profile.dataLevel] ?? 0) + 1;
      profiles.push({ userId: u.userId, city, ...profile });
      for (const t of computeTraits(stats, std, cfg)) traits.push({ userId: u.userId, city, ...t });
      if (profile.dataLevel === "receipt" || profile.dataLevel === "survey" || profile.dataLevel === "list") {
        const items = rankForUser(stats, ctx, cfg, u.userId, day, recent.get(u.userId));
        snapshots.push({ userId: u.userId, city, source: "personal", items });
        if (options.userId) {
          console.log(`[DEALS] ${u.userId}`, JSON.stringify(profile));
          for (const it of items) console.log(`   ${it.rank} ${it.reason.padEnd(22)} ${it.name} – ${it.store} ${it.price} (${it.kind} ${it.ref})`);
        }
      }
    }
    summary[city] = { users: users.length, personal: snapshots.length, levels };
    console.log(`[DEALS] ${city}: profili ${JSON.stringify(levels)}, licne liste ${snapshots.length}, navike ${traits.length}`);

    if (!write) continue;
    await prisma.$executeRawUnsafe(
      `insert into "CityDealsSnapshot" (city, day, items, "createdAt") values ($1, $2::date, $3::jsonb, now())
       on conflict (city, day) do update set items = excluded.items, "createdAt" = now()`,
      city,
      day,
      JSON.stringify(cityList),
    );
    await prisma.$executeRawUnsafe(
      `create table if not exists "ChainDealsSnapshot" (
         city text not null, chain text not null, day date not null, items jsonb not null,
         "createdAt" timestamptz not null default now(), primary key (city, chain, day))`,
    );
    for (const c of chainLists) {
      await prisma.$executeRawUnsafe(
        `insert into "ChainDealsSnapshot" (city, chain, day, items, "createdAt") values ($1, $2, $3::date, $4::jsonb, now())
         on conflict (city, chain, day) do update set items = excluded.items, "createdAt" = now()`,
        city,
        c.chain,
        day,
        JSON.stringify(c.items),
      );
    }
    for (let i = 0; i < profiles.length; i += BATCH) {
      await prisma.$executeRawUnsafe(
        `insert into "UserShoppingProfile" ("userId", city, "dataLevel", "mainStore", stores, receipts, "avgReceiptRsd",
                "favouriteDay", "topCategories", "topBrands", "itemCount", "lastPurchaseAt", "updatedAt")
         select "userId", city, "dataLevel", "mainStore", stores, receipts, "avgReceiptRsd", "favouriteDay",
                "topCategories", "topBrands", "itemCount", "lastPurchaseAt", now()
           from jsonb_to_recordset($1::jsonb) as x("userId" text, city text, "dataLevel" text, "mainStore" text,
                stores jsonb, receipts int, "avgReceiptRsd" numeric, "favouriteDay" int, "topCategories" jsonb,
                "topBrands" jsonb, "itemCount" int, "lastPurchaseAt" timestamptz)
         on conflict ("userId") do update set city = excluded.city, "dataLevel" = excluded."dataLevel",
                "mainStore" = excluded."mainStore", stores = excluded.stores, receipts = excluded.receipts,
                "avgReceiptRsd" = excluded."avgReceiptRsd", "favouriteDay" = excluded."favouriteDay",
                "topCategories" = excluded."topCategories", "topBrands" = excluded."topBrands",
                "itemCount" = excluded."itemCount", "lastPurchaseAt" = excluded."lastPurchaseAt", "updatedAt" = now()`,
        JSON.stringify(profiles.slice(i, i + BATCH)),
      );
    }
    const userIds = users.map((u) => u.userId);
    for (let i = 0; i < userIds.length; i += BATCH) {
      const ids = userIds.slice(i, i + BATCH);
      const batch = traits.filter((t) => ids.includes((t as { userId: string }).userId));
      // Habits that no longer hold are removed; the rest keep their firstSeenAt.
      await prisma.$executeRawUnsafe(
        `delete from "UserTrait" t where t."userId" = any($1::text[])
           and not exists (select 1 from jsonb_to_recordset($2::jsonb) as x("userId" text, trait text)
                            where x."userId" = t."userId" and x.trait = t.trait)`,
        ids,
        JSON.stringify(batch),
      );
      if (batch.length) {
        await prisma.$executeRawUnsafe(
          `insert into "UserTrait" ("userId", city, trait, label, value, confidence, evidence, "lastSeenAt", "firstSeenAt", "updatedAt")
           select "userId", city, trait, label, value, confidence, evidence, "lastSeenAt", now(), now()
             from jsonb_to_recordset($1::jsonb) as x("userId" text, city text, trait text, label text, value text,
                  confidence float8, evidence int, "lastSeenAt" timestamptz)
           on conflict ("userId", trait) do update set city = excluded.city, label = excluded.label,
                  value = excluded.value, confidence = excluded.confidence, evidence = excluded.evidence,
                  "lastSeenAt" = excluded."lastSeenAt", "updatedAt" = now()`,
          JSON.stringify(batch),
        );
      }
    }
    for (let i = 0; i < snapshots.length; i += BATCH) {
      await prisma.$executeRawUnsafe(
        `insert into "UserDealsSnapshot" ("userId", city, day, source, items, "createdAt")
         select "userId", city, $2::date, source, items, now()
           from jsonb_to_recordset($1::jsonb) as x("userId" text, city text, source text, items jsonb)
         on conflict ("userId", day) do update set city = excluded.city, source = excluded.source,
                items = excluded.items, "createdAt" = now()`,
        JSON.stringify(snapshots.slice(i, i + BATCH)),
        day,
      );
    }
    // No personal list any more (no receipts): his older personal lists go too, so the app shows
    // the city's list instead of a stale personal one (it reads his newest row for a few days).
    const personalIds = new Set((snapshots as Array<{ userId: string }>).map((x) => x.userId));
    const cityOnly = userIds.filter((id) => !personalIds.has(id));
    for (let i = 0; i < cityOnly.length; i += BATCH) {
      await prisma.$executeRawUnsafe(
        `delete from "UserDealsSnapshot" where "userId" = any($1::text[])`,
        cityOnly.slice(i, i + BATCH),
      );
    }
  }

  if (write) {
    await prisma.$executeRawUnsafe(`delete from "UserDealsSnapshot" where day < ($1::date - $2::int)`, day, cfg.snapshotKeepDays);
    await prisma.$executeRawUnsafe(`delete from "CityDealsSnapshot" where day < ($1::date - $2::int)`, day, cfg.snapshotKeepDays);
    await prisma.$executeRawUnsafe(`delete from "ChainDealsSnapshot" where day < ($1::date - $2::int)`, day, cfg.snapshotKeepDays);
  }
  console.log(`[DEALS] Gotovo za ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return summary;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const arg = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.split("=")[1];
  runDealsReport({
    write: args.includes("--write"),
    date: arg("date"),
    cities: arg("city")?.split(","),
    userId: arg("user"),
  })
    .catch((err) => {
      console.error("[DEALS] Greska:", err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
