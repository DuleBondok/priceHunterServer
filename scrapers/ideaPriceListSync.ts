/**
 * Idea: zvanicni cenovnik (Pravilnik o objavljivanju cenovnika, Sl. glasnik 76/2026)
 * UMESTO scrapera sajta. Od 18.12.2026 online.idea.rs odbija zahteve sa servera
 * ("Request Rejected"), pa Chromium scraper vise ne dobija proizvode.
 *
 *   - preuzme https://ideacenovnici.blob.core.windows.net/cenovnici/drzavni/cene_proizvoda_ideamarketi.csv
 *     (isti fajl je na data.gov.rs, IDEA MARKETI doo; otvorena licenca, navesti izvor)
 *   - uzme VAZECI_CENOVNIK sa najnovijim datumom, format "IDEA"
 *     (fajl ima i MERCATOR i RODA; kad se cena razlikuje po objektima, u fajlu je najvisa)
 *   - nas proizvod -> bar-kod (ProductBarcode, pa po imenu)
 *   - upis u Product: price (snizena ako akcija vazi danas, inace redovna), priceBeforeDiscount,
 *     offerEndsOn, lastSeenAt, isAvailable = true, consecutiveMissingDays = 0
 *   - Idea proizvodi kojih nema u cenovniku 3+ dana se sakrivaju (cenovnik je potpun: nema ga = ne prodaje se)
 *   - Proizvod kojeg nema u cenovniku, a akcija mu je istekla: vraca se redovna cena (bez stare akcije)
 *   - NOVI Idea proizvodi (svake noci): samo oni koje vec poredimo u drugom lancu. Bar-kod iz
 *     cenovnika postoji kod proizvoda drugog lanca i vodi na tacno jedan StandardizedProduct ->
 *     novi Idea red u Product, odmah povezan sa njim (bez admina). Retki proizvodi se ne dodaju.
 *
 * Ako fajl ne stigne, nije ispravan, star je, premalo se poklopi ili bi previse cena
 * skocilo/palo, nista se ne upisuje.
 *
 *   npx ts-node --transpile-only scrapers/ideaPriceListSync.ts            (samo izvestaj)
 *   npx ts-node --transpile-only scrapers/ideaPriceListSync.ts --write    (upis)
 */
import { Prisma } from "@prisma/client";
import prisma from "../prismaClient";
import { normalizeName } from "../productService";

export const IDEA_PRICE_LIST_URL =
  "https://ideacenovnici.blob.core.windows.net/cenovnici/drzavni/cene_proizvoda_ideamarketi.csv";

const STORE = "Idea";
const STORE_FORMAT = "IDEA";
const CURRENT_LIST = "VAZECI_CENOVNIK";
const MAX_LIST_AGE_DAYS = 2;
const MIN_MATCHED = 3000;
const MAX_BIG_CHANGE_SHARE = 0.1; // vise od 10% spojenih sa promenom > 50% -> ne upisuj nista
const MAX_ITEM_RATIO = 3; // pojedinacna cena 3x veca/manja -> verovatno druga jedinica, preskoci
const HIDE_AFTER_DAYS = 3;
const MAX_NEW_PER_RUN = 2000; // prvi put ~1.100, posle samo novi
const BATCH = 400;

/** Kolone po Pravilniku (poredi se bez dijakritika i velicine slova). */
const COLS = {
  name: "naziv proizvoda",
  barcode: "barkod proizvoda",
  format: "naziv trgovca - formata",
  listDate: "datum cenovnika",
  regular: "redovna cena",
  sale: "snizena cena",
  saleFrom: "datum pocetka snizenja",
  saleTo: "datum kraja snizenja",
  kind: "vrsta_cenovnika",
} as const;

export type IdeaRow = {
  name: string;
  normName: string;
  barcode: string;
  listDate: string;
  regular: number;
  sale: number | null;
  saleFrom: string;
  saleTo: string;
};

export type IdeaProduct = {
  id: number;
  sp?: number | null;
  name: string;
  norm: string | null;
  price: string | null;
  pbd: string | null;
  ends: string | null;
  available: boolean;
  barcodes: string[] | null;
};

export type IdeaUpdate = {
  id: number;
  price: string;
  priceBeforeDiscount: number | null;
  offerEndsOn: string | null;
};

export type IdeaPriceListResult = {
  ok: boolean;
  reason?: string;
  listDate?: string;
  rows: number;
  products: number;
  matched: number;
  onSale: number;
  changed: number;
  restored: number;
  hidden: number;
  expiredOffers: number;
  newBarcodes: number;
  added: number;
  written: boolean;
};

/** Proizvod drugog lanca sa istim bar-kodom (za nove Idea proizvode). */
export type SisterProduct = {
  barcode: string;
  sp: number;
  category: string;
  image: string | null;
  spImage: string | null;
  price: string | null;
};

export type NewIdeaProduct = {
  barcode: string;
  sp: number;
  name: string;
  normName: string;
  category: string;
  image: string;
} & Omit<IdeaUpdate, "id">;

const headerKey = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "dj")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

function belgradeToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Belgrade",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** "23-12-2026" -> "2026-12-23" (ili "" ako ne valja) */
function isoDate(dmy: string): string {
  const m = /^(\d{1,2})[-.](\d{1,2})[-.](\d{4})\.?$/.exec(dmy.trim());
  return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : "";
}

function daysBetween(aIso: string, bIso: string): number {
  return Math.round((Date.parse(bIso) - Date.parse(aIso)) / 86_400_000);
}

function num(s: string): number | null {
  const t = s.trim().replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function splitLine(line: string): string[] {
  if (!line.includes('"')) return line.split(";");
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ";") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

const cleanBarcode = (s: string) => s.replace(/\D/g, "").replace(/^0+(?=\d{8,})/, "");

export function parseIdeaCsv(text: string): IdeaRow[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const header = splitLine(lines[0] ?? "").map(headerKey);
  const at: Record<keyof typeof COLS, number> = {} as never;
  for (const [key, col] of Object.entries(COLS) as Array<[keyof typeof COLS, string]>) {
    const i = header.indexOf(col);
    if (i < 0) throw new Error(`nema kolone "${col}" (format fajla se promenio)`);
    at[key] = i;
  }
  const rows: IdeaRow[] = [];
  for (let li = 1; li < lines.length; li++) {
    const line = lines[li];
    if (!line) continue;
    const f = splitLine(line);
    if ((f[at.kind] ?? "").trim() !== CURRENT_LIST) continue;
    if ((f[at.format] ?? "").trim().toUpperCase() !== STORE_FORMAT) continue;
    const regular = num(f[at.regular] ?? "");
    const name = (f[at.name] ?? "").replace(/\s+/g, " ").trim();
    if (!regular || !name) continue;
    const barcode = cleanBarcode(f[at.barcode] ?? "");
    rows.push({
      name,
      normName: normalizeName(name),
      barcode: /^\d{8,14}$/.test(barcode) ? barcode : "",
      listDate: isoDate(f[at.listDate] ?? ""),
      regular,
      sale: num(f[at.sale] ?? ""),
      saleFrom: isoDate(f[at.saleFrom] ?? ""),
      saleTo: isoDate(f[at.saleTo] ?? ""),
    });
  }
  return rows;
}

const money = (n: number) => `${n.toFixed(2)} RSD`;
const priceNum = (p: string | null) => {
  const m = /([\d.]+)/.exec(p ?? "");
  return m ? Number(m[1]) : null;
};

/** Sta upisati za svaki nas proizvod (bez baze, da se moze testirati). */
export function planIdeaUpdates(rows: IdeaRow[], products: IdeaProduct[], today: string) {
  const byBarcode = new Map<string, IdeaRow>();
  const byName = new Map<string, IdeaRow | null>(); // null = dvosmisleno ime
  for (const r of rows) {
    if (r.barcode) byBarcode.set(r.barcode, r);
    const had = byName.get(r.normName);
    byName.set(r.normName, had === undefined || had.barcode === r.barcode ? r : null);
  }

  const updates: IdeaUpdate[] = [];
  const seen: number[] = [];
  const restored: number[] = [];
  const newBarcodes: Array<{ id: number; barcode: string }> = [];
  let onSale = 0;
  let bigChanges = 0;
  let unitSkipped = 0;

  for (const p of products) {
    const own = (p.barcodes ?? []).map(cleanBarcode);
    let row = own.map((b) => byBarcode.get(b)).find(Boolean);
    if (!row) {
      const byN = byName.get(p.norm || normalizeName(p.name));
      if (byN) {
        row = byN;
        if (byN.barcode && !own.includes(byN.barcode)) newBarcodes.push({ id: p.id, barcode: byN.barcode });
      }
    }
    if (!row) continue;

    const saleActive = saleActiveToday(row, today);
    const next: IdeaUpdate = saleActive
      ? {
          id: p.id,
          price: money(row.sale!),
          priceBeforeDiscount: row.regular,
          offerEndsOn: row.saleTo ? row.saleTo.split("-").reverse().join(".") : null,
        }
      : { id: p.id, price: money(row.regular), priceBeforeDiscount: null, offerEndsOn: null };

    const oldPrice = priceNum(p.price);
    const newPrice = priceNum(next.price)!;
    if (oldPrice && (newPrice > oldPrice * MAX_ITEM_RATIO || newPrice * MAX_ITEM_RATIO < oldPrice)) {
      unitSkipped++; // npr. cena po kg naspram cene pakovanja: ne diramo
      continue;
    }
    seen.push(p.id);
    if (!p.available) restored.push(p.id);
    if (saleActive) onSale++;
    if (oldPrice && Math.abs(newPrice - oldPrice) / oldPrice > 0.5) bigChanges++;

    const oldPbd = p.pbd != null ? Number(p.pbd) : null;
    const same =
      oldPrice != null &&
      Math.abs(oldPrice - newPrice) < 0.005 &&
      (oldPbd == null) === (next.priceBeforeDiscount == null) &&
      (oldPbd == null || Math.abs(oldPbd - next.priceBeforeDiscount!) < 0.005) &&
      (p.ends ?? null) === next.offerEndsOn;
    if (!same) updates.push(next);
  }

  return { updates, seen, restored, newBarcodes, onSale, bigChanges, unitSkipped };
}

const saleActiveToday = (row: IdeaRow, today: string) =>
  row.sale != null &&
  row.sale < row.regular &&
  (!row.saleFrom || row.saleFrom <= today) &&
  (!row.saleTo || row.saleTo >= today);

/**
 * Novi Idea proizvodi: red iz cenovnika ciji bar-kod nema nijedan nas Idea proizvod, a ima ga
 * proizvod drugog lanca povezan sa tacno jednim StandardizedProduct-om koji jos nema Idea cenu.
 * Cena mora biti razumna prema drugim lancima (najvise 3x razlike od srednje).
 */
export function planNewIdeaProducts(
  rows: IdeaRow[],
  ideaProducts: IdeaProduct[],
  sisters: SisterProduct[],
  today: string,
): NewIdeaProduct[] {
  const ideaBarcodes = new Set<string>();
  const ideaSps = new Set<number>();
  const ideaNames = new Set<string>();
  for (const p of ideaProducts) {
    for (const b of p.barcodes ?? []) ideaBarcodes.add(cleanBarcode(b));
    if (p.sp != null) ideaSps.add(p.sp);
    ideaNames.add(p.norm || normalizeName(p.name));
  }
  const byBarcode = new Map<string, SisterProduct[]>();
  for (const s of sisters) {
    const key = cleanBarcode(s.barcode);
    const list = byBarcode.get(key) ?? [];
    list.push(s);
    byBarcode.set(key, list);
  }

  const out: NewIdeaProduct[] = [];
  const takenSps = new Set<number>();
  for (const row of rows) {
    if (!row.barcode || ideaBarcodes.has(row.barcode) || ideaNames.has(row.normName)) continue;
    const list = byBarcode.get(row.barcode);
    if (!list?.length) continue; // retko / ne poredimo -> ne dodajemo
    const sps = new Set(list.map((s) => s.sp));
    if (sps.size !== 1) continue; // bar-kod vodi na vise nasih proizvoda: preskoci
    const sp = list[0].sp;
    if (ideaSps.has(sp) || takenSps.has(sp)) continue; // Idea cena za njega vec postoji

    const sale = saleActiveToday(row, today);
    const price = sale ? row.sale! : row.regular;
    const others = list
      .map((s) => priceNum(s.price))
      .filter((n): n is number => n != null && n > 0)
      .sort((a, b) => a - b);
    if (others.length > 0) {
      const mid = others[Math.floor(others.length / 2)];
      if (price > mid * MAX_ITEM_RATIO || price * MAX_ITEM_RATIO < mid) continue; // druga jedinica
    }
    const counts = new Map<string, number>();
    for (const s of list) counts.set(s.category, (counts.get(s.category) ?? 0) + 1);
    const category = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const image = list[0].spImage || list.find((s) => s.image)?.image || "";

    takenSps.add(sp);
    out.push({
      barcode: row.barcode,
      sp,
      name: row.name,
      normName: row.normName,
      category,
      image,
      price: money(price),
      priceBeforeDiscount: sale ? row.regular : null,
      offerEndsOn: sale && row.saleTo ? row.saleTo.split("-").reverse().join(".") : null,
    });
  }
  return out;
}

async function download(): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(IDEA_PRICE_LIST_URL, {
        signal: AbortSignal.timeout(180_000),
        headers: { "User-Agent": "PricelyPriceListSync/1.0 (+https://pricely.rs)" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 5_000 * attempt));
    }
  }
  throw new Error(`preuzimanje nije uspelo: ${lastErr instanceof Error ? lastErr.message : lastErr}`);
}

export async function runIdeaPriceListSync(opts: { write: boolean }): Promise<IdeaPriceListResult> {
  const started = Date.now();
  const empty: IdeaPriceListResult = {
    ok: false,
    rows: 0,
    products: 0,
    matched: 0,
    onSale: 0,
    changed: 0,
    restored: 0,
    hidden: 0,
    expiredOffers: 0,
    newBarcodes: 0,
    added: 0,
    written: false,
  };
  const fail = (reason: string, extra: Partial<IdeaPriceListResult> = {}) => {
    console.error(`[IDEA-CSV] Preskoceno, nista nije upisano: ${reason}`);
    return { ...empty, ...extra, reason };
  };

  let all: IdeaRow[];
  try {
    all = parseIdeaCsv(await download());
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const today = belgradeToday();
  const listDate = all.reduce((max, r) => (r.listDate > max ? r.listDate : max), "");
  if (!listDate) return fail("u fajlu nema vazeceg cenovnika za IDEA");
  const age = daysBetween(listDate, today);
  if (age > MAX_LIST_AGE_DAYS) return fail(`cenovnik je star ${age} dana (${listDate})`, { listDate });
  const rows = all.filter((r) => r.listDate === listDate);

  const products = await prisma.$queryRaw<IdeaProduct[]>`
    SELECT p.id, p."standardizedProductId" AS sp, p.name, p."normalizedName" AS norm, p.price,
           p."priceBeforeDiscount"::text AS pbd,
           p."offerEndsOn" AS ends, p."isAvailable" AS available,
           (SELECT array_agg(b.barcode ORDER BY b.id) FROM "ProductBarcode" b WHERE b."productId" = p.id) AS barcodes
    FROM "Product" p
    WHERE p.store = ${STORE} AND p."flaggedForReview" = false`;

  const plan = planIdeaUpdates(rows, products, today);
  const matched = plan.seen.length;
  const seenSet = new Set(plan.seen);
  const cutoff = new Date(Date.now() - HIDE_AFTER_DAYS * 86_400_000);
  const [{ count: toHide }] = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*)::bigint AS count FROM "Product" p
    WHERE p.store = ${STORE} AND p."isAvailable" = true AND p."lastSeenAt" < ${cutoff}
      AND NOT (p.id = ANY(${plan.seen}::int[]))`;
  // Nema ga u cenovniku, a akcija je istekla: ostala bi stara akcijska cena (Idea izgleda jeftinije).
  const [{ count: expiredOffers }] = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*)::bigint AS count FROM "Product" p
    WHERE p.store = ${STORE} AND p."isAvailable" = true AND p."priceBeforeDiscount" IS NOT NULL
      AND p."offerEndsOn" ~ '^[0-9]{2}[.][0-9]{2}[.][0-9]{4}$'
      AND to_date(p."offerEndsOn", 'DD.MM.YYYY') < ${today}::date
      AND NOT (p.id = ANY(${plan.seen}::int[]))
      AND NOT EXISTS (SELECT 1 FROM "ManualPromoApplied" m WHERE m."productId" = p.id)`;

  // Novi: bar-kodovi iz cenovnika kojih nema kod Idea proizvoda, a ima ih kod drugog lanca.
  const ideaBarcodes = new Set(products.flatMap((p) => (p.barcodes ?? []).map(cleanBarcode)));
  const candidateBarcodes = [...new Set(rows.map((r) => r.barcode).filter((b) => b && !ideaBarcodes.has(b)))];
  const sisters = candidateBarcodes.length
    ? await prisma.$queryRaw<SisterProduct[]>`
        SELECT b.barcode, p."standardizedProductId" AS sp, p.category, p.image, s.image AS "spImage", p.price
        FROM "ProductBarcode" b
        JOIN "Product" p ON p.id = b."productId"
        JOIN "StandardizedProduct" s ON s.id = p."standardizedProductId"
        WHERE p.store <> ${STORE} AND p."standardizedProductId" IS NOT NULL
          AND (b.barcode = ANY(${candidateBarcodes}::text[])
               OR ltrim(b.barcode, '0') = ANY(${candidateBarcodes}::text[]))`
    : [];
  const added = planNewIdeaProducts(rows, products, sisters, today);

  const summary = {
    listDate,
    rows: rows.length,
    products: products.length,
    matched,
    onSale: plan.onSale,
    changed: plan.updates.length,
    restored: plan.restored.length,
    hidden: Number(toHide),
    expiredOffers: Number(expiredOffers),
    newBarcodes: plan.newBarcodes.length,
    added: added.length,
  };
  console.log(
    `[IDEA-CSV] Cenovnik ${listDate}: ${rows.length} redova, ${products.length} nasih proizvoda, ` +
      `${matched} spojeno, ${plan.onSale} na akciji, ${plan.updates.length} cena se menja, ` +
      `${plan.restored.length} ponovo vidljivo, ${summary.hidden} za sakrivanje (${HIDE_AFTER_DAYS}+ dana nema), ` +
      `${summary.expiredOffers} isteklih akcija van cenovnika, ` +
      `${plan.newBarcodes.length} novih bar-kodova, ${plan.bigChanges} promena >50%, ${plan.unitSkipped} preskoceno (jedinica), ` +
      `${added.length} novih Idea proizvoda (vec ih poredimo u drugom lancu)`,
  );

  if (matched < MIN_MATCHED) return fail(`spojeno samo ${matched} proizvoda (ocekivano ${MIN_MATCHED}+)`, summary);
  if (plan.bigChanges > matched * MAX_BIG_CHANGE_SHARE)
    return fail(`${plan.bigChanges} proizvoda bi promenilo cenu za vise od 50%`, summary);
  if (added.length > MAX_NEW_PER_RUN)
    return fail(`${added.length} novih proizvoda odjednom (najvise ${MAX_NEW_PER_RUN})`, summary);

  if (!opts.write) {
    for (const u of plan.updates.slice(0, 20)) {
      const p = products.find((x) => x.id === u.id)!;
      console.log(
        `  ${p.name}: ${p.price}${p.pbd ? ` (bilo ${Number(p.pbd)})` : ""} -> ${u.price}` +
          `${u.priceBeforeDiscount ? ` (redovna ${u.priceBeforeDiscount}, do ${u.offerEndsOn})` : ""}`,
      );
    }
    for (const a of added.slice(0, 15)) {
      console.log(`  + ${a.name} (${a.barcode}) -> StandardizedProduct ${a.sp}, ${a.price}` +
        `${a.priceBeforeDiscount ? ` (redovna ${a.priceBeforeDiscount}, do ${a.offerEndsOn})` : ""}`);
    }
    console.log("[IDEA-CSV] Probni rad, nista nije upisano (dodaj --write).");
    return { ok: true, ...summary, written: false };
  }

  for (let i = 0; i < plan.newBarcodes.length; i += BATCH) {
    const chunk = plan.newBarcodes.slice(i, i + BATCH);
    await prisma.$executeRaw`
      INSERT INTO "ProductBarcode" ("productId", barcode)
      SELECT v.pid, v.bc FROM (VALUES ${Prisma.join(chunk.map((b) => Prisma.sql`(${b.id}::int, ${b.barcode}::text)`))}) AS v(pid, bc)
      WHERE NOT EXISTS (SELECT 1 FROM "ProductBarcode" x WHERE x."productId" = v.pid AND x.barcode = v.bc)`;
  }

  for (let i = 0; i < plan.updates.length; i += BATCH) {
    const chunk = plan.updates.slice(i, i + BATCH);
    await prisma.$executeRaw`
      UPDATE "Product" p SET
        price = v.price,
        "priceBeforeDiscount" = v.pbd,
        "offerEndsOn" = v.ends,
        "updatedAt" = now()
      FROM (VALUES ${Prisma.join(
        chunk.map(
          (u) => Prisma.sql`(${u.id}::int, ${u.price}::text, ${u.priceBeforeDiscount}::numeric, ${u.offerEndsOn}::text)`,
        ),
      )}) AS v(id, price, pbd, ends)
      WHERE p.id = v.id AND p.store = ${STORE}`;
  }

  // Sve sto je u cenovniku: vidljivo i "vidjeno danas".
  for (let i = 0; i < plan.seen.length; i += BATCH * 5) {
    const ids = plan.seen.slice(i, i + BATCH * 5);
    await prisma.$executeRaw`
      UPDATE "Product" SET "lastSeenAt" = now(), "isAvailable" = true, "consecutiveMissingDays" = 0
      WHERE store = ${STORE} AND id = ANY(${ids}::int[])`;
  }

  // Van cenovnika sa isteklom akcijom: redovna cena umesto stare akcijske.
  await prisma.$executeRaw`
    UPDATE "Product" p SET
      price = to_char(p."priceBeforeDiscount", 'FM999999990.00') || ' RSD',
      "priceBeforeDiscount" = NULL,
      "offerEndsOn" = NULL,
      "updatedAt" = now()
    WHERE p.store = ${STORE} AND p."isAvailable" = true AND p."priceBeforeDiscount" IS NOT NULL
      AND p."offerEndsOn" ~ '^[0-9]{2}[.][0-9]{2}[.][0-9]{4}$'
      AND to_date(p."offerEndsOn", 'DD.MM.YYYY') < ${today}::date
      AND NOT (p.id = ANY(${[...seenSet]}::int[]))
      AND NOT EXISTS (SELECT 1 FROM "ManualPromoApplied" m WHERE m."productId" = p.id)`;

  // Nema ga u cenovniku 3+ dana: sakrij.
  await prisma.$executeRaw`
    UPDATE "Product" SET "isAvailable" = false
    WHERE store = ${STORE} AND "isAvailable" = true AND "lastSeenAt" < ${cutoff}
      AND NOT (id = ANY(${[...seenSet]}::int[]))`;

  // Novi Idea proizvodi, povezani odmah. Ime/normalizedName su jedinstveni po prodavnici.
  let inserted = 0;
  for (let i = 0; i < added.length; i += BATCH) {
    const chunk = added.slice(i, i + BATCH);
    const created = await prisma.$queryRaw<Array<{ id: number; norm: string }>>`
      INSERT INTO "Product" (name, "normalizedName", store, category, image, price, "priceBeforeDiscount",
                             "offerEndsOn", "standardizedProductId", "lastSeenAt", "isAvailable",
                             "consecutiveMissingDays", "updatedAt")
      SELECT v.name, v.norm, ${STORE}, v.category, v.image, v.price, v.pbd, v.ends, v.sp, now(), true, 0, now()
      FROM (VALUES ${Prisma.join(
        chunk.map(
          (a) =>
            Prisma.sql`(${a.name}::text, ${a.normName}::text, ${a.category}::text, ${a.image}::text, ${a.price}::text, ${a.priceBeforeDiscount}::numeric, ${a.offerEndsOn}::text, ${a.sp}::int)`,
        ),
      )}) AS v(name, norm, category, image, price, pbd, ends, sp)
      ON CONFLICT DO NOTHING
      RETURNING id, "normalizedName" AS norm`;
    inserted += created.length;
    const barcodeByNorm = new Map(chunk.map((a) => [a.normName, a.barcode]));
    const links = created
      .map((c) => ({ id: c.id, barcode: barcodeByNorm.get(c.norm) }))
      .filter((l): l is { id: number; barcode: string } => !!l.barcode);
    if (links.length) {
      await prisma.$executeRaw`
        INSERT INTO "ProductBarcode" ("productId", barcode)
        SELECT v.pid, v.bc FROM (VALUES ${Prisma.join(links.map((l) => Prisma.sql`(${l.id}::int, ${l.barcode}::text)`))}) AS v(pid, bc)
        ON CONFLICT DO NOTHING`;
    }
  }
  if (added.length) console.log(`[IDEA-CSV] Dodato ${inserted} novih Idea proizvoda`);

  console.log(`[IDEA-CSV] Upisano za ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return { ok: true, ...summary, added: inserted, written: true };
}

if (require.main === module) {
  runIdeaPriceListSync({ write: process.argv.includes("--write") })
    .then((r) => {
      process.exitCode = r.ok ? 0 : 1;
    })
    .catch((err) => {
      console.error("[IDEA-CSV] Greska:", err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect().catch(() => undefined));
}
