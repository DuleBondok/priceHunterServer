/**
 * Upsert Store rows for Leon Niš objects (cenovnik object codes).
 *
 *   npx tsx scripts/ensure-leon-nis-stores.ts
 */
import "dotenv/config";
import prisma from "../prismaClient";
import { LEON_NIS_LOCATIONS, LEON_STORE_NAME } from "../scrapers/leonLocations";

async function main() {
  console.log(`[Leon] Ensuring ${LEON_NIS_LOCATIONS.length} Niš Store rows…`);
  for (const loc of LEON_NIS_LOCATIONS) {
    const code = String(loc.code);
    const existing = await prisma.store.findFirst({
      where: { name: LEON_STORE_NAME, storeCode: code },
    });
    if (existing) {
      await prisma.store.update({
        where: { id: existing.id },
        data: {
          city: loc.city,
          address: loc.address,
          latitude: loc.latitude,
          longitude: loc.longitude,
        },
      });
      console.log(`  updated id=${existing.id} code=${code} ${loc.address}`);
      continue;
    }
    const created = await prisma.store.create({
      data: {
        name: LEON_STORE_NAME,
        storeCode: code,
        city: loc.city,
        address: loc.address,
        latitude: loc.latitude,
        longitude: loc.longitude,
      },
    });
    console.log(`  created id=${created.id} code=${code} ${loc.address}`);
  }

  const rows = await prisma.store.findMany({
    where: { name: LEON_STORE_NAME },
    orderBy: { storeCode: "asc" },
    select: { id: true, storeCode: true, city: true, address: true },
  });
  console.log("[Leon] Store rows:", rows);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
