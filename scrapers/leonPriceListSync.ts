/**
 * Leon: zvanicni cenovnik (Pravilnik o objavljivanju cenovnika, Sl. glasnik 76/2026)
 * za redovnu cenu i trajanje akcije. Leon API (leonCompleteScraper) daje samo trenutnu
 * cenu po objektu, bez precrtane cene.
 *
 *   - preuzme https://www.leon.co.rs/cenovnik/cene-proizvoda-leon.csv
 *     (isti fajl je i na data.gov.rs, ali tamo kasni)
 *   - uzme samo VAZECI_CENOVNIK sa najnovijim datumom
 *   - nas proizvod -> bar-kod (ProductBarcode, pa po imenu; imena su ista kao na racunu)
 *   - cenu NE menja (ostaje cena iz Leon API-ja, po objektu). Ako akcija iz cenovnika
 *     vazi danas i nasa cena je ispod redovne: priceBeforeDiscount = redovna,
 *     offerEndsOn = kraj akcije. Inace se precrtana cena brise.
 *   - isto za StoreLocationPrice (cene po objektima)
 *   - proizvodima bez bar-koda upise bar-kod iz cenovnika (kad se poklope po imenu)
 *
 * Ako fajl ne stigne, nije ispravan, star je ili se premalo proizvoda poklopi,
 * nista se ne upisuje.
 *
 *   npx ts-node --transpile-only scrapers/leonPriceListSync.ts            (samo izvestaj)
 *   npx ts-node --transpile-only scrapers/leonPriceListSync.ts --write    (upis)
 */
import { Prisma } from "@prisma/client";
import prisma from "../prismaClient";
import { normalizeName } from "../productService";

export const LEON_PRICE_LIST_URL = "https://www.leon.co.rs/cenovnik/cene-proizvoda-leon.csv";

const STORE = "Leon";
const CURRENT_LIST = "VAZECI_CENOVNIK";
const MAX_LIST_AGE_DAYS = 3;
const MIN_MATCHED = 400;
const MAX_REGULAR_RATIO = 3; // redovna > 3x nasa cena -> verovatno druga jedinica, preskoci
const BATCH = 400;

/** Kolone po Pravilniku (poredi se bez dijakritika i velicine slova). */
const COLS = {
  name: "naziv proizvoda",
  barcode: "barkod proizvoda",
  listDate: "datum cenovnika",
  regular: "redovna cena",
  sale: "snizena cena",
  saleFrom: "datum pocetka snizenja",
  saleTo: "datum kraja snizenja",
  kind: "vrsta_cenovnika",
} as const;

type Row = {
  name: string;
  normName: string;
  barcode: string;
  listDate: string;
  regular: number;
  sale: number | null;
  saleFrom: string;
  saleTo: string;
};

type Discount = { pbd: number | null; ends: string | null };

export type LeonPriceListResult = {
  ok: boolean;
  reason?: string;
  listDate?: string;
  products: number;
  matched: number;
  onSale: number;
  changed: number;
  storePricesChanged: number;
  newBarcodes: number;
  written: boolean;
};

const headerKey = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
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

export function parseLeonCsv(text: string): Row[] {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const header = splitLine(lines[0] ?? "").map(headerKey);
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
    const regular = num(f[at.regular] ?? "");
    const name = (f[at.name] ?? "").replace(/\s+/g, " ").trim();
    if (!regular || !name) continue;
    const barcode = (f[at.barcode] ?? "").replace(/\D/g, "");
    rows.push({
      name,
      normName: normalizeName(name),
      barcode: /^\d{8,14}$/.test(barcode) ? barcode : "",
      listDate: isoDate(f[at.listDate] ?? ""),
      regular,
      sale: num(f[at.sale] ?? ""), // 0 = nije na akciji -> null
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
      const res = await fetch(LEON_PRICE_LIST_URL, {
        signal: AbortSignal.timeout(120_000),
        headers: { "User-Agent": "PricelyLeonScraper/1.0" },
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

const priceNum = (p: string | null) => {
  const m = /([\d.]+)/.exec(p ?? "");
  return m ? Number(m[1]) : null;
};

/** Precrtana cena za nasu cenu, po redu iz cenovnika. */
export function discountFor(row: Row | undefined, ourPrice: number | null, today: string): Discount {
  const none: Discount = { pbd: null, ends: null };
  if (!row || ourPrice == null) return none;
  const saleActive =
    row.sale != null &&
    row.sale < row.regular &&
    (!row.saleFrom || row.saleFrom <= today) &&
    (!row.saleTo || row.saleTo >= today);
  if (!saleActive) return none;
  if (ourPrice >= row.regular - 0.005) return none; // kod nas nije snizeno
  if (row.regular > ourPrice * MAX_REGULAR_RATIO) return none;
  return { pbd: row.regular, ends: row.saleTo ? row.saleTo.split("-").reverse().join(".") : null };
}

const sameDiscount = (oldPbd: string | null, oldEnds: string | null, d: Discount) => {
  const o = oldPbd != null ? Number(oldPbd) : null;
  if ((o == null) !== (d.pbd == null)) return false;
  if (o != null && Math.abs(o - d.pbd!) >= 0.005) return false;
  return (oldEnds ?? null) === d.ends;
};

export async function runLeonPriceListSync(opts: { write: boolean }): Promise<LeonPriceListResult> {
  const started = Date.now();
  const empty: LeonPriceListResult = {
    ok: false,
    products: 0,
    matched: 0,
    onSale: 0,
    changed: 0,
    storePricesChanged: 0,
    newBarcodes: 0,
    written: false,
  };
  const fail = (reason: string, extra: Partial<LeonPriceListResult> = {}) => {
    console.error(`[LEON-CSV] Preskoceno, nista nije upisano: ${reason}`);
    return { ...empty, ...extra, reason };
  };

  let all: Row[];
  try {
    all = parseLeonCsv(await download());
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  const today = belgradeToday();
  const listDate = all.reduce((max, r) => (r.listDate > max ? r.listDate : max), "");
  if (!listDate) return fail("u fajlu nema vazeceg cenovnika");
  const age = daysBetween(listDate, today);
  if (age > MAX_LIST_AGE_DAYS) return fail(`cenovnik je star ${age} dana (${listDate})`, { listDate });
  const rows = all.filter((r) => r.listDate === listDate);

  const byBarcode = new Map<string, Row>();
  const byName = new Map<string, Row | null>(); // null = dvosmisleno ime
  for (const r of rows) {
    if (r.barcode) byBarcode.set(r.barcode, r);
    const had = byName.get(r.normName);
    byName.set(r.normName, had === undefined || had.barcode === r.barcode ? r : null);
  }

  const products = await prisma.$queryRaw<
    Array<{
      id: number;
      name: string;
      norm: string | null;
      price: string | null;
      pbd: string | null;
      ends: string | null;
      barcodes: string[] | null;
    }>
  >`
    SELECT p.id, p.name, p."normalizedName" AS norm, p.price, p."priceBeforeDiscount"::text AS pbd,
           p."offerEndsOn" AS ends,
           (SELECT array_agg(b.barcode ORDER BY b.id) FROM "ProductBarcode" b WHERE b."productId" = p.id) AS barcodes
    FROM "Product" p
    WHERE p.store = ${STORE} AND p."isAvailable" = true`;

  const updates: Array<{ id: number } & Discount> = [];
  const newBarcodes: Array<{ id: number; barcode: string }> = [];
  const rowByNorm = new Map<string, Row>(); // za StoreLocationPrice
  let matched = 0;
  let onSale = 0;

  for (const p of products) {
    const norm = p.norm || normalizeName(p.name);
    let row = (p.barcodes ?? []).map((b) => byBarcode.get(b)).find(Boolean);
    if (!row) {
      const byN = byName.get(norm);
      if (byN) {
        row = byN;
        if (byN.barcode && !(p.barcodes ?? []).includes(byN.barcode)) {
          newBarcodes.push({ id: p.id, barcode: byN.barcode });
        }
      }
    }
    if (!row) continue;
    matched++;
    rowByNorm.set(norm, row);

    const d = discountFor(row, priceNum(p.price), today);
    if (d.pbd != null) onSale++;
    if (!sameDiscount(p.pbd, p.ends, d)) updates.push({ id: p.id, ...d });
  }

  const storeRows = await prisma.$queryRaw<
    Array<{ id: number; norm: string; price: string | null; pbd: string | null; ends: string | null }>
  >`
    SELECT s.id, s."normalizedName" AS norm, s.price, s."priceBeforeDiscount"::text AS pbd, s."offerEndsOn" AS ends
    FROM "StoreLocationPrice" s
    WHERE s.store = ${STORE}`;
  const storeUpdates: Array<{ id: number } & Discount> = [];
  for (const s of storeRows) {
    const d = discountFor(rowByNorm.get(s.norm), priceNum(s.price), today);
    if (!sameDiscount(s.pbd, s.ends, d)) storeUpdates.push({ id: s.id, ...d });
  }

  const summary = {
    listDate,
    products: products.length,
    matched,
    onSale,
    changed: updates.length,
    storePricesChanged: storeUpdates.length,
    newBarcodes: newBarcodes.length,
  };
  console.log(
    `[LEON-CSV] Cenovnik ${listDate}: ${rows.length} redova, ${products.length} nasih proizvoda, ` +
      `${matched} spojeno, ${onSale} na akciji, ${updates.length} proizvoda se menja, ` +
      `${storeUpdates.length} cena po objektima se menja, ${newBarcodes.length} novih bar-kodova`,
  );

  if (matched < MIN_MATCHED) return fail(`spojeno samo ${matched} proizvoda (ocekivano ${MIN_MATCHED}+)`, summary);

  if (!opts.write) {
    for (const u of updates.slice(0, 20)) {
      const p = products.find((x) => x.id === u.id)!;
      console.log(
        `  ${p.name}: ${p.price}` +
          (u.pbd != null ? ` -> precrtano ${u.pbd.toFixed(2)}, do ${u.ends ?? "?"}` : " -> bez precrtane cene"),
      );
    }
    console.log("[LEON-CSV] Probni rad, nista nije upisano (dodaj --write).");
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
        "priceBeforeDiscount" = v.pbd,
        "offerEndsOn" = v.ends,
        "updatedAt" = now()
      FROM (VALUES ${Prisma.join(
        chunk.map((u) => Prisma.sql`(${u.id}::int, ${u.pbd}::numeric, ${u.ends}::text)`),
      )}) AS v(id, pbd, ends)
      WHERE p.id = v.id AND p.store = ${STORE}`;
  }

  for (let i = 0; i < storeUpdates.length; i += BATCH) {
    const chunk = storeUpdates.slice(i, i + BATCH);
    await prisma.$executeRaw`
      UPDATE "StoreLocationPrice" s SET
        "priceBeforeDiscount" = v.pbd,
        "offerEndsOn" = v.ends
      FROM (VALUES ${Prisma.join(
        chunk.map((u) => Prisma.sql`(${u.id}::int, ${u.pbd}::numeric, ${u.ends}::text)`),
      )}) AS v(id, pbd, ends)
      WHERE s.id = v.id AND s.store = ${STORE}`;
  }

  console.log(`[LEON-CSV] Upisano za ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return { ok: true, ...summary, written: true };
}

if (require.main === module) {
  runLeonPriceListSync({ write: process.argv.includes("--write") })
    .then((r) => {
      process.exitCode = r.ok ? 0 : 1;
    })
    .catch((err) => {
      console.error("[LEON-CSV] Greska:", err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect().catch(() => undefined));
}
