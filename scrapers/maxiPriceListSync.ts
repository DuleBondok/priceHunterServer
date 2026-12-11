/**
 * Maxi: zvanicni cenovnik (Pravilnik o objavljivanju cenovnika, Sl. glasnik 76/2026)
 * umesto cena sa sajta, za proizvode koji se prodaju u Maxi prodavnicama.
 *
 *   - preuzme https://tsmdelhaizeserbia.delhaize.rs/PublicDoc/cene_proizvoda_Delhaize.csv
 *     (Delhaize ga osvezava svake noci oko 00:30, a cron radi u 03:00 UTC)
 *   - nas proizvod -> bar-kod (ProductBarcode, pa po imenu iz "Maxi Online" cenovnika,
 *     jer scraper cita sajt i imena su "marka + naziv proizvoda")
 *   - bar-kod -> red iz cenovnika formata "Maxi" (prodavnice)
 *   - upis u Product: price, priceBeforeDiscount, offerEndsOn (+ bar-kod u ProductBarcode)
 *   - proizvodi kojih nema u Maxi prodavnicama zadrzavaju cenu sa sajta
 *   - ako je na sajtu jeftinije nego sto cenovnik kaze za online, cenovnik ne zna za tu akciju
 *     (Maxi akciju iz kataloga koja ne vazi u svim objektima ne upisuje za format "Maxi"):
 *     ostaje cena sa sajta. Akcija koju cenovnik ima samo za online (Persil) ne vazi u prodavnici.
 *
 * Ako fajl ne stigne, nije ispravan, star je ili bi previse cena skocilo/palo,
 * nista se ne upisuje i ostaju cene sa sajta.
 *
 *   npx ts-node --transpile-only scrapers/maxiPriceListSync.ts            (samo izvestaj)
 *   npx ts-node --transpile-only scrapers/maxiPriceListSync.ts --write    (upis)
 */
import { Prisma } from "@prisma/client";
import prisma from "../prismaClient";

export const MAXI_PRICE_LIST_URL =
  "https://tsmdelhaizeserbia.delhaize.rs/PublicDoc/cene_proizvoda_Delhaize.csv";

const STORE = "Maxi";
const STORE_FORMAT = "Maxi";
const ONLINE_FORMAT = "Maxi Online";
const CURRENT_LIST = "VAZECI_CENOVNIK";
const MAX_LIST_AGE_DAYS = 2;
const MIN_MATCHED = 1500;
const MAX_BIG_CHANGE_SHARE = 0.1; // vise od 10% proizvoda sa promenom > 50% -> ne upisuj
const BATCH = 400;

const COLS = {
  name: "Naziv proizvoda",
  brand: "Robna marka",
  barcode: "Barkod proizvoda",
  format: "Naziv trgovca - formata",
  listDate: "Datum cenovnika",
  regular: "Redovna cena",
  sale: "Snižena cena",
  saleFrom: "Datum početka sniženja",
  saleTo: "Datum kraja sniženja",
  kind: "VRSTA_CENOVNIKA",
} as const;

type Row = {
  name: string;
  brand: string;
  barcode: string;
  format: string;
  listDate: string;
  regular: number;
  sale: number | null;
  saleFrom: string;
  saleTo: string;
};

type Update = {
  id: number;
  price: string;
  priceBeforeDiscount: number | null;
  offerEndsOn: string | null;
};

export type MaxiPriceListResult = {
  ok: boolean;
  reason?: string;
  listDate?: string;
  products: number;
  matched: number;
  onSale: number;
  changed: number;
  newBarcodes: number;
  written: boolean;
};

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

function belgradeToday(): string {
  // YYYY-MM-DD u Beogradu
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Belgrade",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** "23-12-2026" -> "2026-12-23" (ili "" ako ne valja) */
function isoDate(dmy: string): string {
  const m = /^(\d{2})[-.](\d{2})[-.](\d{4})$/.exec(dmy.trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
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

function parseCsv(text: string): Row[] {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const header = splitLine(lines[0] ?? "").map((h) => h.trim());
  const at: Record<keyof typeof COLS, number> = {} as never;
  for (const [key, col] of Object.entries(COLS) as Array<[keyof typeof COLS, string]>) {
    const i = header.indexOf(col);
    if (i < 0) throw new Error(`nema kolone "${col}" (format fajla se promenio)`);
    at[key] = i;
  }
  const rows: Row[] = [];
  for (let li = 1; li < lines.length; li++) {
    const line = lines[li];
    if (!line) continue;
    const f = splitLine(line);
    if ((f[at.kind] ?? "").trim() !== CURRENT_LIST) continue;
    const format = (f[at.format] ?? "").trim();
    if (format !== STORE_FORMAT && format !== ONLINE_FORMAT) continue;
    const regular = num(f[at.regular] ?? "");
    const barcode = (f[at.barcode] ?? "").trim();
    if (!regular || !/^\d{8,14}$/.test(barcode)) continue;
    rows.push({
      name: (f[at.name] ?? "").trim(),
      brand: (f[at.brand] ?? "").trim(),
      barcode,
      format,
      listDate: isoDate(f[at.listDate] ?? ""),
      regular,
      sale: num(f[at.sale] ?? ""),
      saleFrom: isoDate(f[at.saleFrom] ?? ""),
      saleTo: isoDate(f[at.saleTo] ?? ""),
    });
  }
  return rows;
}

async function download(): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(MAXI_PRICE_LIST_URL, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 5_000 * attempt));
    }
  }
  throw new Error(`preuzimanje nije uspelo: ${lastErr instanceof Error ? lastErr.message : lastErr}`);
}

const money = (n: number) => `${n.toFixed(2)} RSD`;
const priceNum = (p: string | null) => {
  const m = /([\d.]+)/.exec(p ?? "");
  return m ? Number(m[1]) : null;
};

export async function runMaxiPriceListSync(opts: { write: boolean }): Promise<MaxiPriceListResult> {
  const started = Date.now();
  const empty: MaxiPriceListResult = {
    ok: false,
    products: 0,
    matched: 0,
    onSale: 0,
    changed: 0,
    newBarcodes: 0,
    written: false,
  };
  const fail = (reason: string, extra: Partial<MaxiPriceListResult> = {}) => {
    console.error(`[MAXI-CSV] Preskoceno, ostaju cene sa sajta: ${reason}`);
    return { ...empty, ...extra, reason };
  };

  let rows: Row[];
  try {
    rows = parseCsv(await download());
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const today = belgradeToday();
  const listDate = rows.find((r) => r.format === STORE_FORMAT)?.listDate ?? "";
  if (!listDate) return fail("u fajlu nema vazeceg cenovnika za Maxi");
  const age = daysBetween(listDate, today);
  if (age > MAX_LIST_AGE_DAYS) return fail(`cenovnik je star ${age} dana (${listDate})`, { listDate });

  // bar-kod -> red iz prodavnice; ime -> bar-kod (online pa prodavnica; dvosmislena imena se preskacu)
  const storeByBarcode = new Map<string, Row>();
  const onlineByBarcode = new Map<string, Row>();
  const byName = new Map<string, string | null>();
  const addName = (key: string, barcode: string) => {
    if (!key) return;
    const had = byName.get(key);
    if (had === undefined) byName.set(key, barcode);
    else if (had !== barcode) byName.set(key, null);
  };
  for (const r of rows) {
    if (r.format === STORE_FORMAT) storeByBarcode.set(r.barcode, r);
    else if (r.format === ONLINE_FORMAT) onlineByBarcode.set(r.barcode, r);
  }
  const effective = (r: Row) => {
    const on = r.sale != null && r.sale < r.regular && (!r.saleFrom || r.saleFrom <= today) && (!r.saleTo || r.saleTo >= today);
    return on ? r.sale! : r.regular;
  };
  const onlineNames = new Map<string, string | null>();
  for (const r of rows.filter((x) => x.format === ONLINE_FORMAT)) {
    const key = norm(`${r.brand} ${r.name}`);
    const had = onlineNames.get(key);
    onlineNames.set(key, had === undefined || had === r.barcode ? r.barcode : null);
  }
  for (const r of rows.filter((x) => x.format === STORE_FORMAT)) addName(norm(`${r.brand} ${r.name}`), r.barcode);

  const products = await prisma.$queryRaw<
    Array<{ id: number; name: string; price: string | null; pbd: string | null; ends: string | null; barcode: string | null }>
  >`
    SELECT p.id, p.name, p.price, p."priceBeforeDiscount"::text AS pbd, p."offerEndsOn" AS ends,
           (SELECT b.barcode FROM "ProductBarcode" b WHERE b."productId" = p.id ORDER BY b.id LIMIT 1) AS barcode
    FROM "Product" p
    WHERE p.store = ${STORE} AND p."isAvailable" = true`;

  const updates: Update[] = [];
  const newBarcodes: Array<{ id: number; barcode: string }> = [];
  let matched = 0;
  let onSale = 0;
  let bigChanges = 0;
  let keptSite = 0;

  for (const p of products) {
    const key = norm(p.name);
    const barcode = p.barcode ?? onlineNames.get(key) ?? byName.get(key) ?? null;
    if (!barcode) continue;
    if (!p.barcode) newBarcodes.push({ id: p.id, barcode });
    const r = storeByBarcode.get(barcode);
    if (!r) continue; // nema ga u Maxi prodavnicama -> ostaje cena sa sajta
    matched++;

    // Sajt jeftiniji od onoga sto cenovnik kaze za online: cenovnik ne zna za tu akciju -> sajt.
    const sitePrice = priceNum(p.price);
    const online = onlineByBarcode.get(barcode);
    if (sitePrice != null && online && sitePrice < effective(online) - 0.005 && sitePrice <= effective(r) + 0.005) {
      keptSite++;
      continue;
    }

    const saleActive =
      r.sale != null && r.sale < r.regular && (!r.saleFrom || r.saleFrom <= today) && (!r.saleTo || r.saleTo >= today);
    const next: Update = saleActive
      ? {
          id: p.id,
          price: money(r.sale!),
          priceBeforeDiscount: r.regular,
          offerEndsOn: r.saleTo ? r.saleTo.split("-").reverse().join(".") : null,
        }
      : { id: p.id, price: money(r.regular), priceBeforeDiscount: null, offerEndsOn: null };
    if (saleActive) onSale++;

    const oldPrice = priceNum(p.price);
    const newPrice = priceNum(next.price)!;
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

  const summary = {
    listDate,
    products: products.length,
    matched,
    onSale,
    changed: updates.length,
    newBarcodes: newBarcodes.length,
  };
  console.log(
    `[MAXI-CSV] Cenovnik ${listDate}: ${products.length} proizvoda, ${matched} spojeno sa prodavnicom, ` +
      `${onSale} na akciji, ${updates.length} cena se menja, ${newBarcodes.length} novih bar-kodova, ` +
      `${bigChanges} promena >50%, ${keptSite} zadrzano sa sajta (akcija koje nema u cenovniku)`,
  );

  if (matched < MIN_MATCHED) return fail(`spojeno samo ${matched} proizvoda (ocekivano ${MIN_MATCHED}+)`, summary);
  if (bigChanges > matched * MAX_BIG_CHANGE_SHARE)
    return fail(`${bigChanges} proizvoda bi promenilo cenu za vise od 50%`, summary);

  if (!opts.write) {
    for (const u of updates.slice(0, 15)) {
      const p = products.find((x) => x.id === u.id)!;
      console.log(`  ${p.name}: ${p.price}${p.pbd ? ` (bilo ${Number(p.pbd)})` : ""} -> ${u.price}` +
        `${u.priceBeforeDiscount ? ` (bilo ${u.priceBeforeDiscount}, do ${u.offerEndsOn})` : ""}`);
    }
    console.log("[MAXI-CSV] Probni rad, nista nije upisano (dodaj --write).");
    return { ok: true, ...summary, written: false };
  }

  for (let i = 0; i < newBarcodes.length; i += BATCH) {
    const chunk = newBarcodes.slice(i, i + BATCH);
    await prisma.$executeRaw`
      INSERT INTO "ProductBarcode" ("productId", barcode)
      SELECT v.pid, v.bc FROM (VALUES ${Prisma.join(chunk.map((b) => Prisma.sql`(${b.id}::int, ${b.barcode}::text)`))}) AS v(pid, bc)
      WHERE NOT EXISTS (SELECT 1 FROM "ProductBarcode" x WHERE x."productId" = v.pid AND x.barcode = v.bc)`;
  }

  for (let i = 0; i < updates.length; i += BATCH) {
    const chunk = updates.slice(i, i + BATCH);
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

  console.log(`[MAXI-CSV] Upisano za ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return { ok: true, ...summary, written: true };
}

if (require.main === module) {
  runMaxiPriceListSync({ write: process.argv.includes("--write") })
    .then((r) => {
      process.exitCode = r.ok ? 0 : 1;
    })
    .catch((err) => {
      console.error("[MAXI-CSV] Greska:", err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect().catch(() => undefined));
}
