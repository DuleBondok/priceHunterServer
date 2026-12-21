/**
 * One-shot: delete Product rows where
 *   category = "Sweets and Snacks"
 *   isAvailable = false
 *   standardizedProductId = null
 *
 *   npx ts-node --transpile-only scripts/delete-unavailable-unlinked-sweets.ts
 */
import "dotenv/config";

import prisma from "../prismaClient";

const where = {
  category: "Sweets and Snacks",
  isAvailable: false,
  standardizedProductId: null,
} as const;

async function main() {
  const before = await prisma.product.count({ where });
  const sample = await prisma.product.findMany({
    where,
    take: 5,
    select: {
      id: true,
      name: true,
      store: true,
      isAvailable: true,
      standardizedProductId: true,
    },
  });
  console.log("[pre] count=", before);
  console.log("[pre] sample=", sample);

  const del = await prisma.product.deleteMany({ where });
  console.log("[deleted]", del.count);

  const left = await prisma.product.count({ where });
  const sweetsTotal = await prisma.product.count({
    where: { category: "Sweets and Snacks" },
  });
  const sweetsUnavailable = await prisma.product.count({
    where: { category: "Sweets and Snacks", isAvailable: false },
  });
  console.log("[post]", { matchingLeft: left, sweetsTotal, sweetsUnavailable });
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
