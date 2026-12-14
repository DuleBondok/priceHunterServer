/**
 * „Popularno među kupcima” on the app home: what our users really buy, from the scanned
 * receipts (ReceiptLine matched to a product), stored in "HomeShelfSnapshot" as
 * `popularRanked` (one list for both cities; the API puts each city's prices on it).
 *
 * - Last 120 days; ranked by how many different users bought it, then how many times.
 * - A product bought by only one user does not count (one shopper's habit is not "popular").
 * - Products the scraper no longer has (not available anywhere) out.
 * - Up to 80 (the API shows 8 on the home and 30 under „Vidi sve”, after the admin's changes).
 */
import type { PrismaClient } from "@prisma/client";

const DAYS = 120;
const MIN_USERS = 2;
const LIMIT = 80;

export type PopularRanked = { id: number; users: number; lines: number };

export async function computePopularRanked(db: PrismaClient): Promise<PopularRanked[]> {
  const rows = (await db.$queryRawUnsafe(
    `select rl."standardizedProductId" as id,
            count(distinct coalesce(nullif(rl."userId", ''), rl."userEmail"))::int as users,
            count(*)::int as lines
       from "ReceiptLine" rl
      where rl."standardizedProductId" is not null
        and coalesce(rl."purchasedAt", rl."createdAt") >= now() - ($1::int * interval '1 day')
        and exists (
          select 1 from "Product" p
           where p."standardizedProductId" = rl."standardizedProductId" and p."isAvailable" = true
        )
      group by rl."standardizedProductId"
     having count(distinct coalesce(nullif(rl."userId", ''), rl."userEmail")) >= $2
      order by users desc, lines desc, id
      limit $3`,
    DAYS,
    MIN_USERS,
    LIMIT,
  )) as Array<{ id: number; users: number; lines: number }>;
  return rows.map((r) => ({ id: Number(r.id), users: Number(r.users), lines: Number(r.lines) }));
}
