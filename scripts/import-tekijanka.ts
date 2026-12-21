/**
 * Import Tekijanka partner API → TekijankaProduct (orgJed = 50 only).
 *
 * Store label: "Tekijanka" — set in TEKIJANKA_STORE_NAME below / constant STORE_NAME.
 * Change that constant later when object 50 has a more specific Pricely store name.
 *
 * Run: npm run import:tekijanka
 * Requires: TEKIJANKA_API_KEY in .env
 */
import "dotenv/config";
import { Prisma, PrismaClient } from "@prisma/client";
import axios from "axios";
import { normalizeName } from "../productService";

const API_URL = "https://tekos.azurewebsites.net/api/partner/v1/artikli-cene";
const TARGET_ORG_JED = 50;
/** Compatible with existing Pricely store naming; change here for object 50 later. */
const STORE_NAME = "Tekijanka";
const BATCH_SIZE = 50;

const prisma = new PrismaClient();

interface TekijankaApiArtikal {
  orgJed?: unknown;
  artikalSifra?: unknown;
  nazivArtikla?: unknown;
  kategorija?: unknown;
  redovnaCena?: unknown;
  akcijskaCena?: unknown;
  akcijaDatumDo?: unknown;
  loyalty?: unknown;
  dostupnost?: unknown;
  linkSlike?: unknown;
}

type MappedRow = {
  externalId: number;
  orgJed: number;
  name: string;
  normalizedName: string;
  price: string | null;
  priceBeforeDiscount: Prisma.Decimal | null;
  store: string;
  category: string;
  image: string;
  isAvailable: boolean;
  requiresLoyaltyCard: boolean;
  offerEndsOn: string | null;
  lastSeenAt: Date;
};

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim().replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function extractArtikli(payload: unknown): TekijankaApiArtikal[] {
  if (Array.isArray(payload)) return payload as TekijankaApiArtikal[];
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) return obj.data as TekijankaApiArtikal[];
    if (Array.isArray(obj.artikli)) return obj.artikli as TekijankaApiArtikal[];
  }
  throw new Error(
    "Neočekivan format API odgovora (očekivan array, { data: [] } ili { artikli: [] })",
  );
}

/**
 * Safe availability map based on observed API values (orgJed 50).
 * Seen: "Dostupno", "Dostupna manja kolicina", "Proveriti dostupnost"
 */
function mapIsAvailable(
  raw: string | null,
  unknownValues: Set<string>,
): boolean {
  if (!raw) {
    unknownValues.add("<empty>");
    return false;
  }
  const key = raw.trim();
  const lower = key.toLowerCase();
  if (lower === "dostupno") return true;
  if (lower === "dostupna manja kolicina") return true;
  if (lower === "proveriti dostupnost") return false;
  if (
    lower === "nedostupno" ||
    lower === "nije dostupno" ||
    lower === "rasprodato" ||
    lower === "nema na stanju"
  ) {
    return false;
  }
  unknownValues.add(key);
  return false;
}

function mapLoyalty(
  loyalty: unknown,
  nonNullSamples: Array<{ externalId: number; value: unknown }>,
  externalId: number,
): boolean {
  if (loyalty === null || loyalty === undefined) return false;
  nonNullSamples.push({ externalId, value: loyalty });
  // Only map when meaning is unambiguous.
  if (loyalty === true || loyalty === 1 || loyalty === "1") return true;
  if (typeof loyalty === "string") {
    const t = loyalty.trim().toLowerCase();
    if (t === "true" || t === "da" || t === "yes") return true;
    if (t === "false" || t === "ne" || t === "no" || t === "") return false;
  }
  if (loyalty === false || loyalty === 0 || loyalty === "0") return false;
  // Ambiguous object/other — leave false, report sample.
  return false;
}

function mapRow(
  raw: TekijankaApiArtikal,
  now: Date,
  unknownDostupnost: Set<string>,
  loyaltySamples: Array<{ externalId: number; value: unknown }>,
  dostupnostValues: Set<string>,
): MappedRow {
  const orgJed = asNumber(raw.orgJed);
  if (orgJed == null || orgJed !== TARGET_ORG_JED) {
    throw new Error(`orgJed mora biti ${TARGET_ORG_JED}`);
  }

  const externalId = asNumber(raw.artikalSifra);
  if (externalId == null || !Number.isInteger(externalId) || externalId <= 0) {
    throw new Error("artikalSifra mora biti pozitivan ceo broj");
  }

  const name = asNullableString(raw.nazivArtikla);
  if (!name) throw new Error("nazivArtikla je obavezan");

  const category = asNullableString(raw.kategorija) ?? "";
  const image = asNullableString(raw.linkSlike) ?? "";

  const akcijska = asNumber(raw.akcijskaCena);
  const redovna = asNumber(raw.redovnaCena);
  let price: string | null;
  let priceBeforeDiscount: Prisma.Decimal | null;
  if (akcijska != null) {
    price = String(akcijska);
    priceBeforeDiscount = redovna != null ? new Prisma.Decimal(redovna) : null;
  } else {
    price = redovna != null ? String(redovna) : null;
    priceBeforeDiscount = null;
  }

  const dostupnostRaw = asNullableString(raw.dostupnost);
  if (dostupnostRaw) dostupnostValues.add(dostupnostRaw);
  else dostupnostValues.add("<empty/null>");

  return {
    externalId,
    orgJed: TARGET_ORG_JED,
    name,
    normalizedName: normalizeName(name),
    price,
    priceBeforeDiscount,
    store: STORE_NAME,
    category,
    image,
    isAvailable: mapIsAvailable(dostupnostRaw, unknownDostupnost),
    requiresLoyaltyCard: mapLoyalty(raw.loyalty, loyaltySamples, externalId),
    offerEndsOn: asNullableString(raw.akcijaDatumDo),
    lastSeenAt: now,
  };
}

async function fetchArtikli(apiKey: string): Promise<TekijankaApiArtikal[]> {
  console.log("Preuzimam Tekijanka artikle...");

  const response = await axios.get(API_URL, {
    headers: {
      "X-API-Key": apiKey,
      Accept: "application/json",
    },
    timeout: 300_000,
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    validateStatus: () => true,
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(
      `Tekijanka API vratio HTTP ${response.status}: ${
        typeof response.data === "string"
          ? response.data.slice(0, 200)
          : JSON.stringify(response.data).slice(0, 200)
      }`,
    );
  }

  return extractArtikli(response.data);
}

async function main() {
  const apiKey = process.env.TEKIJANKA_API_KEY?.trim();
  if (!apiKey) {
    console.error(
      "TEKIJANKA_API_KEY nije postavljen u .env — dodaj ključ pa ponovo pokreni import.",
    );
    process.exit(1);
  }

  const allProducts = await fetchArtikli(apiKey);
  const apiTotal = allProducts.length;

  const filteredProducts = allProducts.filter(
    (product) => Number(product.orgJed) === TARGET_ORG_JED,
  );

  console.log(`API ukupno vratio: ${apiTotal}`);
  console.log(`orgJed filter: ${TARGET_ORG_JED}`);
  console.log(`Proizvoda za orgJed ${TARGET_ORG_JED}: ${filteredProducts.length}`);
  console.log(`store (hardcoded): "${STORE_NAME}"`);

  const existingIds = new Set(
    (
      await prisma.tekijankaProduct.findMany({
        where: { orgJed: TARGET_ORG_JED },
        select: { externalId: true },
      })
    ).map((row) => row.externalId),
  );

  const now = new Date();
  const unknownDostupnost = new Set<string>();
  const dostupnostValues = new Set<string>();
  const loyaltySamples: Array<{ externalId: number; value: unknown }> = [];

  let created = 0;
  let updated = 0;
  let failed = 0;
  const failures: { externalId: string; reason: string }[] = [];

  const mapped: MappedRow[] = [];
  const seenExternal = new Set<number>();
  let duplicateExternalSkipped = 0;
  for (const raw of filteredProducts) {
    try {
      const row = mapRow(
        raw,
        now,
        unknownDostupnost,
        loyaltySamples,
        dostupnostValues,
      );
      if (seenExternal.has(row.externalId)) {
        duplicateExternalSkipped++;
        continue;
      }
      seenExternal.add(row.externalId);
      mapped.push(row);
    } catch (error) {
      failed++;
      failures.push({
        externalId: String(raw.artikalSifra ?? "?"),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (duplicateExternalSkipped > 0) {
    console.log(
      `Preskočeno duplikata artikalSifra u feed-u: ${duplicateExternalSkipped}`,
    );
  }

  for (let i = 0; i < mapped.length; i += BATCH_SIZE) {
    const batch = mapped.slice(i, i + BATCH_SIZE);

    await prisma.$transaction(
      batch.map((item) =>
        prisma.tekijankaProduct.upsert({
          where: { externalId: item.externalId },
          create: {
            externalId: item.externalId,
            orgJed: item.orgJed,
            name: item.name,
            normalizedName: item.normalizedName,
            price: item.price,
            priceBeforeDiscount: item.priceBeforeDiscount,
            store: item.store,
            category: item.category,
            image: item.image,
            isAvailable: item.isAvailable,
            requiresLoyaltyCard: item.requiresLoyaltyCard,
            offerEndsOn: item.offerEndsOn,
            lastSeenAt: item.lastSeenAt,
          },
          update: {
            name: item.name,
            normalizedName: item.normalizedName,
            price: item.price,
            priceBeforeDiscount: item.priceBeforeDiscount,
            category: item.category,
            image: item.image,
            isAvailable: item.isAvailable,
            requiresLoyaltyCard: item.requiresLoyaltyCard,
            offerEndsOn: item.offerEndsOn,
            lastSeenAt: item.lastSeenAt,
            store: item.store,
            orgJed: item.orgJed,
          },
        }),
      ),
    );

    for (const item of batch) {
      if (existingIds.has(item.externalId)) {
        updated++;
      } else {
        created++;
        existingIds.add(item.externalId);
      }
    }

    const processed = Math.min(i + batch.length, mapped.length);
    if (processed % 500 === 0 || processed === mapped.length) {
      console.log(`Upsert: ${processed}/${mapped.length}`);
    }
  }

  // Safety check: no non-50 rows in table from this import path
  const wrongOrg = await prisma.tekijankaProduct.count({
    where: { NOT: { orgJed: TARGET_ORG_JED } },
  });

  console.log("");
  console.log(`API ukupno vratio: ${apiTotal}`);
  console.log(`orgJed filter: ${TARGET_ORG_JED}`);
  console.log(`Proizvoda za orgJed ${TARGET_ORG_JED}: ${filteredProducts.length}`);
  console.log("");
  console.log(`Created: ${created}`);
  console.log(`Updated: ${updated}`);
  console.log(`Failed: ${failed}`);
  console.log(`TekijankaProduct rows with orgJed≠${TARGET_ORG_JED}: ${wrongOrg}`);

  console.log("");
  console.log("dostupnost (unique values seen for orgJed 50):");
  for (const v of [...dostupnostValues].sort()) {
    console.log(`  - ${JSON.stringify(v)}`);
  }
  if (unknownDostupnost.size > 0) {
    console.log("dostupnost mapped as unavailable (unknown/non-Dostupno):");
    for (const v of [...unknownDostupnost].sort()) {
      console.log(`  - ${JSON.stringify(v)}`);
    }
  }

  console.log("");
  if (loyaltySamples.length === 0) {
    console.log("loyalty: all null/undefined for orgJed 50 → requiresLoyaltyCard=false");
  } else {
    console.log(`loyalty: ${loyaltySamples.length} non-null sample(s):`);
    for (const sample of loyaltySamples.slice(0, 20)) {
      console.log(
        `  externalId=${sample.externalId}: ${JSON.stringify(sample.value)}`,
      );
    }
    if (loyaltySamples.length > 20) {
      console.log(`  ... i još ${loyaltySamples.length - 20}`);
    }
  }

  if (failures.length > 0) {
    console.log("");
    console.log("Neuspešni zapisi:");
    for (const failure of failures.slice(0, 20)) {
      console.log(`  externalId=${failure.externalId}: ${failure.reason}`);
    }
    if (failures.length > 20) {
      console.log(`  ... i još ${failures.length - 20} grešaka`);
    }
  }

  console.log("");
  console.log(
    "Preporuka: razmotriti dodavanje eanKod na TekijankaProduct kasnije (matching sa StandardizedProduct).",
  );
}

main()
  .catch((error) => {
    console.error(
      "Import nije uspeo:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
