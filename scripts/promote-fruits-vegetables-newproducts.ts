/**
 * One-shot: promote NewProducts category "Fruits & Vegetables" → Product, then delete.
 *   npx ts-node --transpile-only scripts/promote-fruits-vegetables-newproducts.ts
 */
import "dotenv/config";

import prisma from "../prismaClient";
import { promotePendingNewProducts } from "../productService";

const CATEGORY = "Fruits & Vegetables";

async function main() {
  const variants = await prisma.newProducts.groupBy({
    by: ["category"],
    where: { category: { contains: "Fruit", mode: "insensitive" } },
    _count: { _all: true },
  });
  console.log("[pre] variants:", variants);

  const exact = await prisma.newProducts.count({ where: { category: CATEGORY } });
  const unprocessed = await prisma.newProducts.count({
    where: { category: CATEGORY, processedAt: null },
  });
  console.log(`[pre] exact=${exact} unprocessed=${unprocessed}`);

  const result = await promotePendingNewProducts({ category: CATEGORY });
  console.log("[promotePendingNewProducts]", result);

  const remaining = await prisma.newProducts.findMany({
    where: { category: { equals: CATEGORY, mode: "insensitive" } },
  });
  console.log(`[remain] ${remaining.length}`);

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
      `[remain-handled] created=${created} updatedExisting=${updatedExisting} deleted=${del.count}`,
    );
  }

  const left = await prisma.newProducts.count({
    where: { category: { equals: CATEGORY, mode: "insensitive" } },
  });
  const inProduct = await prisma.product.count({
    where: { category: { equals: CATEGORY, mode: "insensitive" } },
  });
  console.log(`[post] NewProducts left=${left}; Product count=${inProduct}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

