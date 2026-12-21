/**
 * Daily new UserPointsAccount counts from launch day 2026-09-11.
 *   npx ts-node --transpile-only scripts/user-points-signups-by-day.ts
 */
import "dotenv/config";

import prisma from "../prismaClient";

async function main() {
  const from = new Date("2026-09-11T00:00:00.000+02:00");

  const rows = await prisma.$queryRaw<
    Array<{ day: Date; users: bigint | number }>
  >`
    SELECT
      (date_trunc('day', "createdAt" AT TIME ZONE 'Europe/Belgrade'))::date AS day,
      COUNT(*)::int AS users
    FROM "UserPointsAccount"
    WHERE "createdAt" >= ${from}
    GROUP BY 1
    ORDER BY 1 ASC
  `;

  const total = rows.reduce((sum, r) => sum + Number(r.users), 0);
  console.log("day\tusers");
  for (const row of rows) {
    const day =
      row.day instanceof Date
        ? row.day.toISOString().slice(0, 10)
        : String(row.day).slice(0, 10);
    console.log(`${day}\t${Number(row.users)}`);
  }
  console.log(`TOTAL\t${total}`);
  console.log(`days\t${rows.length}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
