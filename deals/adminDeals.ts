/**
 * Admin: "Kupci i navike" (admin.pricely.rs/admin/shoppers).
 * Reads what the daily cron (deals/runDeals.ts) wrote: UserShoppingProfile, UserTrait, UserDealsSnapshot.
 * All routes are under /api/admin, so requireAdmin already protects them.
 *
 *   GET /api/admin/shoppers/meta                      counts per city, data level and habit
 *   GET /api/admin/shoppers?city=&trait=&value=&dataLevel=&mainStore=&minConfidence=&q=&limit=&offset=&format=csv
 *   GET /api/admin/shoppers/:userId                   profile, habits, today's list
 */
import type { Express, Request, Response } from "express";

type Row = Record<string, unknown>;
/** The part of PrismaClient used here (keeps this file independent of the generated client). */
type Db = { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): PromiseLike<T> };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

function csvCell(v: unknown): string {
  const s = v == null ? "" : Array.isArray(v) ? v.join("; ") : String(v);
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function fail(res: Response, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  if (/does not exist/i.test(msg)) {
    res.status(503).json({ message: "Tabele za Moje akcije jos ne postoje (migracija nije pokrenuta)." });
    return;
  }
  console.error("[ADMIN shoppers]", msg);
  res.status(500).json({ message: msg });
}

export function registerDealsAdminRoutes(app: Express, prisma: Db): void {
  app.get("/api/admin/shoppers/meta", async (_req: Request, res: Response) => {
    try {
      const levels = await prisma.$queryRawUnsafe<Row[]>(
        `select city, "dataLevel", count(*)::int as n from "UserShoppingProfile" group by 1, 2 order by 1, 2`,
      );
      const traits = await prisma.$queryRawUnsafe<Row[]>(
        `select city, trait, label, count(*)::int as n,
                count(*) filter (where confidence >= 0.7)::int as strong
           from "UserTrait" group by 1, 2, 3 order by 1, n desc`,
      );
      const values = await prisma.$queryRawUnsafe<Row[]>(
        `select city, trait, value, count(*)::int as n from "UserTrait"
          where value is not null group by 1, 2, 3 order by 1, 2, n desc`,
      );
      const last = await prisma.$queryRawUnsafe<Row[]>(
        `select max(day)::text as day, max("createdAt") as at from "UserDealsSnapshot"`,
      );
      res.json({ levels, traits, values, lastDay: last[0]?.day ?? null, lastAt: last[0]?.at ?? null });
    } catch (err) {
      fail(res, err);
    }
  });

  app.get("/api/admin/shoppers", async (req: Request, res: Response) => {
    try {
      const where: string[] = [];
      const params: unknown[] = [];
      const p = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      const city = str(req.query.city);
      const trait = str(req.query.trait);
      const value = str(req.query.value);
      const level = str(req.query.dataLevel);
      const mainStore = str(req.query.mainStore);
      const q = str(req.query.q);
      const minConf = Number(req.query.minConfidence ?? 0) || 0;
      if (city) where.push(`sp.city = ${p(city)}`);
      if (level) where.push(`sp."dataLevel" = ${p(level)}`);
      if (mainStore) where.push(`sp."mainStore" = ${p(mainStore)}`);
      if (q) where.push(`(uc."userEmail" ilike ${p(`%${q}%`)} or sp."userId" = ${p(q)})`);
      if (trait) {
        where.push(
          `exists (select 1 from "UserTrait" t where t."userId" = sp."userId" and t.trait = ${p(trait)}
                   and t.confidence >= ${p(minConf)}${value ? ` and t.value = ${p(value)}` : ""})`,
        );
      }
      const whereSql = where.length ? `where ${where.join(" and ")}` : "";
      const csv = req.query.format === "csv";
      const limit = csv ? 10000 : Math.min(500, Math.max(1, Number(req.query.limit) || 100));
      const offset = csv ? 0 : Math.max(0, Number(req.query.offset) || 0);

      const total = await prisma.$queryRawUnsafe<Row[]>(
        `select count(*)::int as n from "UserShoppingProfile" sp left join "UserCity" uc on uc."userId" = sp."userId" ${whereSql}`,
        ...params,
      );
      const rows = await prisma.$queryRawUnsafe<Row[]>(
        `select sp."userId", uc."userEmail" as email, sp.city, sp."dataLevel", sp."mainStore", sp.receipts,
                sp."avgReceiptRsd"::float8 as "avgReceiptRsd", sp."itemCount", sp."topCategories",
                sp."lastPurchaseAt", sp."updatedAt",
                coalesce((select json_agg(json_build_object('trait', t.trait, 'label', t.label, 'value', t.value,
                                  'confidence', t.confidence, 'evidence', t.evidence) order by t.confidence desc)
                            from "UserTrait" t where t."userId" = sp."userId" and t.trait <> 'main_store'), '[]') as traits
           from "UserShoppingProfile" sp left join "UserCity" uc on uc."userId" = sp."userId"
           ${whereSql}
          order by case sp."dataLevel" when 'receipt' then 0 when 'list' then 1 when 'weak' then 2 else 3 end,
                   sp.receipts desc, sp."itemCount" desc
          limit ${limit} offset ${offset}`,
        ...params,
      );

      if (csv) {
        const head = ["userId", "email", "city", "dataLevel", "mainStore", "receipts", "avgReceiptRsd", "itemCount", "navike"];
        const lines = rows.map((r) =>
          [
            r.userId,
            r.email,
            r.city,
            r.dataLevel,
            r.mainStore,
            r.receipts,
            r.avgReceiptRsd,
            r.itemCount,
            ((r.traits as Array<{ label: string; value: string | null }>) ?? []).map((t) => (t.value ? `${t.label}: ${t.value}` : t.label)),
          ]
            .map(csvCell)
            .join(","),
        );
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.send([head.join(","), ...lines].join("\n"));
        return;
      }
      res.json({ total: total[0]?.n ?? 0, rows });
    } catch (err) {
      fail(res, err);
    }
  });

  app.get("/api/admin/shoppers/:userId", async (req: Request, res: Response) => {
    try {
      const userId = String(req.params.userId);
      const profile = await prisma.$queryRawUnsafe<Row[]>(
        `select sp.*, sp."avgReceiptRsd"::float8 as "avgReceiptRsd", uc."userEmail" as email
           from "UserShoppingProfile" sp left join "UserCity" uc on uc."userId" = sp."userId"
          where sp."userId" = $1`,
        userId,
      );
      if (!profile.length) {
        res.status(404).json({ message: "Nema profila za ovog korisnika." });
        return;
      }
      const traits = await prisma.$queryRawUnsafe<Row[]>(
        `select trait, label, value, confidence, evidence, "firstSeenAt", "lastSeenAt"
           from "UserTrait" where "userId" = $1 order by confidence desc`,
        userId,
      );
      const snapshot = await prisma.$queryRawUnsafe<Row[]>(
        `select day::text as day, source, items from "UserDealsSnapshot" where "userId" = $1 order by day desc limit 1`,
        userId,
      );
      const city = String(profile[0].city ?? "");
      const cityList = snapshot.length
        ? []
        : await prisma.$queryRawUnsafe<Row[]>(
            `select day::text as day, items from "CityDealsSnapshot" where city = $1 order by day desc limit 1`,
            city,
          );
      res.json({
        profile: profile[0],
        traits,
        deals: snapshot[0] ?? (cityList[0] ? { ...cityList[0], source: "city" } : null),
      });
    } catch (err) {
      fail(res, err);
    }
  });
}
