import prisma from "../prismaClient";
import { blockedProductKey, loadBlockedKeysForStores } from "../blockedProduct";
import { promotePendingNewProducts } from "../productService";

const CATEGORY = process.argv[2]?.trim() || "Milk and egg products";
const dryRun = process.argv.includes("--dry-run");

async function inspect(category: string) {
  const pending = await prisma.newProducts.findMany({
    where: { category, processedAt: null },
    select: {
      id: true,
      name: true,
      normalizedName: true,
      store: true,
      image: true,
      price: true,
    },
    orderBy: { id: "asc" },
  });

  const stores = [...new Set(pending.map((row) => row.store))];
  const existing = stores.length
    ? await prisma.product.findMany({
        where: { store: { in: stores } },
        select: { normalizedName: true, store: true },
      })
    : [];
  const existingKeys = new Set(
    existing
      .filter((row) => Boolean(row.normalizedName))
      .map((row) => blockedProductKey(row.normalizedName as string, row.store)),
  );
  const blockedKeys = await loadBlockedKeysForStores(stores);

  const byStore = new Map<string, number>();
  let emptyImage = 0;
  let alreadyInProduct = 0;
  let blocked = 0;
  for (const row of pending) {
    byStore.set(row.store, (byStore.get(row.store) ?? 0) + 1);
    if (!row.image?.trim()) emptyImage++;
    const key = blockedProductKey(row.normalizedName, row.store);
    if (blockedKeys.has(key)) blocked++;
    else if (existingKeys.has(key)) alreadyInProduct++;
  }

  console.log(`Category: ${category}`);
  console.log(`NewProducts pending: ${pending.length}`);
  console.log(`Already in Product: ${alreadyInProduct}`);
  console.log(`Blocked: ${blocked}`);
  console.log(`Empty image: ${emptyImage}`);
  console.log("By store:");
  for (const [store, count] of [...byStore.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${store}: ${count}`);
  }
  console.log("Sample:");
  for (const row of pending.slice(0, 20)) {
    console.log(
      `  [${row.store}] ${row.name} | ${row.price ?? "no price"} | image=${row.image ? "yes" : "no"}`,
    );
  }
  return pending.length;
}

async function main() {
  const count = await inspect(CATEGORY);
  if (dryRun) {
    console.log("Dry run — nothing promoted.");
    return;
  }
  if (count === 0) {
    console.log("Nothing to promote.");
    return;
  }
  const result = await promotePendingNewProducts({ category: CATEGORY });
  console.log(
    `Promoted: ${result.promoted}, skipped existing: ${result.skippedExisting}, skipped blocked: ${result.skippedBlocked}, NewProducts deleted: ${result.pending}`,
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
