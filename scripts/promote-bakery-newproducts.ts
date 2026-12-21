/**
 * One-shot: promote all NewProducts with category Bakery → Product, then delete them.
 * Uses promotePendingNewProducts (also deletes blocked/existing duplicates from NewProducts).
 *
 *   npx ts-node --transpile-only scripts/promote-bakery-newproducts.ts
 */
import "dotenv/config";

import prisma from "../prismaClient";
import { promotePendingNewProducts } from "../productService";

async function main() {
  const categoryVariants = await prisma.newProducts.groupBy({
    by: ["category"],
    where: { category: { contains: "Bakery", mode: "insensitive" } },
    _count: { _all: true },
  });
  console.log("[pre] category variants:", categoryVariants);

  const exact = await prisma.newProducts.count({ where: { category: "Bakery" } });
  const unprocessed = await prisma.newProducts.count({
    where: { category: "Bakery", processedAt: null },
  });
  const processed = await prisma.newProducts.count({
    where: { category: "Bakery", processedAt: { not: null } },
  });
  console.log(`[pre] Bakery exact=${exact} unprocessed=${unprocessed} processed=${processed}`);

  // Existing helper only pulls processedAt: null. Also clear any already-processed Bakery rows
  // by promoting unprocessed first, then deleting remaining Bakery NewProducts after ensuring
  // Product rows exist (or already existed).
  const result = await promotePendingNewProducts({ category: "Bakery" });
  console.log("[promotePendingNewProducts]", result);

  const remaining = await prisma.newProducts.findMany({
    where: { category: { equals: "Bakery", mode: "insensitive" } },
    select: {
      id: true,
      name: true,
      normalizedName: true,
      store: true,
      category: true,
      price: true,
      priceBeforeDiscount: true,
      image: true,
      lastSeenAt: true,
      processedAt: true,
    },
  });
  console.log(`[remain] ${remaining.length} Bakery NewProducts after promote`);

  if (remaining.length > 0) {
    let created = 0;
    let updatedExisting = 0;
    for (const row of remaining) {
      const existing = await prisma.product.findUnique({
        where: {
          normalizedName_store: {
            normalizedName: row.normalizedName,
            store: row.store,
          },
        },
      });
      if (existing) {
        await prisma.product.update({
          where: { id: existing.id },
          data: {
            name: row.name,
            price: row.price,
            priceBeforeDiscount: row.priceBeforeDiscount,
            category: row.category,
            image: row.image,
            lastSeenAt: row.lastSeenAt ?? new Date(),
            isAvailable: true,
            consecutiveMissingDays: 0,
          },
        });
        updatedExisting++;
      } else {
        await prisma.product.create({
          data: {
            name: row.name,
            normalizedName: row.normalizedName,
            price: row.price,
            priceBeforeDiscount: row.priceBeforeDiscount,
            store: row.store,
            category: row.category,
            image: row.image,
            lastSeenAt: row.lastSeenAt ?? new Date(),
            isAvailable: true,
            consecutiveMissingDays: 0,
          },
        });
        created++;
      }
    }
    const del = await prisma.newProducts.deleteMany({
      where: { id: { in: remaining.map((r) => r.id) } },
    });
    console.log(
      `[remain-handled] created=${created} updatedExisting=${updatedExisting} deletedNewProducts=${del.count}`,
    );
  }

  const left = await prisma.newProducts.count({
    where: { category: { equals: "Bakery", mode: "insensitive" } },
  });
  const inProduct = await prisma.product.count({
    where: { category: { equals: "Bakery", mode: "insensitive" } },
  });
  console.log(`[post] NewProducts Bakery left=${left}; Product Bakery count=${inProduct}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
