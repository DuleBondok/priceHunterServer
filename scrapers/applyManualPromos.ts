/**
 * Akcijske cene koje je admin upisao rucno (admin.pricely.rs -> Pocetna aplikacije -> "✍️ Akcija",
 * npr. akcija iz Maxi kataloga ili "Moj Maxi"). Server ih upisuje u "Product" cim se sacuvaju;
 * scraper ih svako jutro pregazi cenama sa sajta, pa ih ovaj korak (posle scrapera i Maxi
 * cenovnika) upisuje ponovo, sve dok traju. Isto i oznake "uz karticu" (DealCardFlag).
 *
 *   npx ts-node --transpile-only scrapers/applyManualPromos.ts
 */
import prisma from "../prismaClient";

/** "127.00 RSD" -> 127 */
const PRICE_SQL = `nullif(regexp_replace(split_part(p.price, ' ', 1), '[^0-9.]', '', 'g'), '')::numeric`;
const REGULAR = `(case when p."priceBeforeDiscount" > ${PRICE_SQL} then p."priceBeforeDiscount" else ${PRICE_SQL} end)`;

async function tableExists(name: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(
    `select to_regclass($1) is not null as ok`,
    `public."${name}"`,
  );
  return rows[0]?.ok === true;
}

export async function applyManualPromos(): Promise<{ promos: number; products: number; cards: number }> {
  const out = { promos: 0, products: 0, cards: 0 };

  if (!(await tableExists("HomeCurationRule"))) return out; // (bez pravila nema ni oznaka kartice)
  const cols = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `select count(*)::int as n from information_schema.columns where table_name = 'HomeCurationRule' and column_name = 'promoPrice'`,
  );
  if (!cols[0]?.n) return out;

  const promos = await prisma.$queryRawUnsafe<
    Array<{ productId: number; store: string; price: string; until: Date | string; card: boolean }>
  >(
    `with own as (
       select r."productId", coalesce(r.store, nullif(r.chain, '')) as store, r."promoPrice" as price, r.until
         from "HomeCurationRule" r
        where r.action = 'pin' and r."promoPrice" is not null
          and r.until >= (now() at time zone 'Europe/Belgrade')::date
     ), kids as (
       select v."productId", o.store, o.price, o.until
         from "HomeCurationRule" v join own o on o."productId" = v.parent
        where v.action = 'variant'
     ), x as (select * from own union all select * from kids)
     select distinct on (x."productId", lower(trim(x.store))) x."productId", x.store, x.price::text as price, x.until,
            ${(await tableExists("DealCardFlag")) ? "coalesce(f.card, false)" : "false"} as card
       from x
       ${(await tableExists("DealCardFlag")) ? `left join "DealCardFlag" f on f."productId" = x."productId" and lower(trim(f.store)) = lower(trim(x.store))` : ""}
      where x.store is not null
      order by x."productId", lower(trim(x.store)), x.price`,
  );

  await prisma.$executeRawUnsafe(`create table if not exists "ManualPromoApplied" (
    "productId" integer not null,
    store text not null,
    "updatedAt" timestamptz not null default now(),
    primary key ("productId", store)
  )`);

  for (const pr of promos) {
    const until = pr.until instanceof Date ? pr.until.toISOString().slice(0, 10) : String(pr.until).slice(0, 10);
    const ends = until.split("-").reverse().join(".");
    const n = await prisma.$executeRawUnsafe(
      `update "Product" p set
         "priceBeforeDiscount" = ${REGULAR},
         price = to_char($3::numeric, 'FM999999990.00') || ' RSD',
         "offerEndsOn" = $4, "requiresLoyaltyCard" = $5, "updatedAt" = now()
        where p."standardizedProductId" = $1 and lower(trim(p.store)) = lower(trim($2))
          and coalesce(p."isAvailable", true) and $3::numeric < ${REGULAR}`,
      Number(pr.productId),
      pr.store,
      pr.price,
      ends,
      pr.card === true,
    );
    out.promos += 1;
    out.products += Number(n);
  }

  // Sta je upisano: server po tome vraca redovnu cenu kad admin ukloni akciju.
  await prisma.$executeRawUnsafe(`delete from "ManualPromoApplied"`);
  for (const pr of promos) {
    await prisma.$executeRawUnsafe(
      `insert into "ManualPromoApplied" ("productId", store) values ($1, $2) on conflict do nothing`,
      Number(pr.productId),
      pr.store,
    );
  }

  // Oznake "uz karticu" koje je admin postavio (ili skinuo) vaze i posle scrapera, ali samo dok
  // je proizvod na akciji (redovna cena ne trazi karticu).
  if (await tableExists("DealCardFlag")) {
    out.cards = Number(
      await prisma.$executeRawUnsafe(
        `update "Product" p set "requiresLoyaltyCard" =
             (f.card and p."priceBeforeDiscount" is not null and p."priceBeforeDiscount" > ${PRICE_SQL})
           from "DealCardFlag" f
          where p."standardizedProductId" = f."productId" and lower(trim(p.store)) = lower(trim(f.store))
            and coalesce(p."requiresLoyaltyCard", false) is distinct from
                (f.card and p."priceBeforeDiscount" is not null and p."priceBeforeDiscount" > ${PRICE_SQL})`,
      ),
    );
  }

  console.log(
    `[MANUAL-PROMO] ${out.promos} rucnih akcija -> ${out.products} proizvoda, ${out.cards} oznaka kartice osvezeno`,
  );
  return out;
}

if (require.main === module) {
  applyManualPromos()
    .catch((err) => {
      console.error("[MANUAL-PROMO] Greska:", err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect().catch(() => undefined));
}
