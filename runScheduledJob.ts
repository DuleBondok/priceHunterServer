/**
 * Jednokratni dnevni posao za Render Cron Job (ili rucno):
 *   1. svi complete scraperi, jedan za drugim (isto kao "Run now" u adminu)
 *   2. police na pocetnoj (HomeShelfSnapshot) - radi runAllCompleteScrapers na kraju
 *   3. korpe (nedeljna, slavska) - racuna, ispisuje u log i upisuje u BasketSnapshot (aplikacija ih cita)
 *   4. Moje akcije - profil, navike i preporuke za svakog korisnika (deals/runDeals.ts)
 * Posle toga se proces gasi, pa Render naplacuje samo vreme rada.
 *
 *   npx ts-node --transpile-only runScheduledJob.ts
 *   npx ts-node --transpile-only runScheduledJob.ts --stores=maxi,idea   (samo neki lanci)
 *   npm run cron:daily --stores=as                                       (isto, preko npm-a)
 */
import "./scrapers/puppeteerEnv";
import prisma from "./prismaClient";
import { resolveScrapeStores, runAllCompleteScrapers } from "./scrapeOrchestrator";
import { runBasketReport } from "./basket/runBasket";
import { runDealsReport } from "./deals/runDeals";

async function main(): Promise<number> {
  const startedAt = Date.now();
  // --stores=as  (PowerShell + npm run can swallow it: npm then passes it as npm_config_stores)
  const storesArg =
    process.argv.find((a) => a.startsWith("--stores="))?.slice("--stores=".length) ||
    process.env.npm_config_stores ||
    process.env.SCRAPE_STORES;
  const stores = storesArg ? resolveScrapeStores(storesArg.split(",")) : undefined;
  console.log(`[CRON] Daily job start ${new Date().toISOString()}${stores ? ` stores=${stores.join(",")}` : ""}`);

  const result = await runAllCompleteScrapers("scheduled", stores);
  const run = result.run;
  if (run) {
    for (const step of run.steps) {
      console.log(`[CRON] ${step.store}: ${step.status} in ${(step.durationMs / 60000).toFixed(1)} min`);
    }
    console.log(`[CRON] Scrape run ${run.id}: ${run.status} (${run.summary.failedSteps}/${run.summary.totalSteps} failed)`);
  } else {
    console.error(`[CRON] Scrape run did not start: ${result.reason ?? "unknown"}`);
  }

  try {
    await runBasketReport({ write: true });
  } catch (err) {
    console.error("[CRON] Basket failed:", err instanceof Error ? err.message : err);
  }

  try {
    await runDealsReport({ write: true });
  } catch (err) {
    console.error("[CRON] Moje akcije failed:", err instanceof Error ? err.message : err);
  }

  console.log(`[CRON] Done in ${((Date.now() - startedAt) / 60000).toFixed(1)} min`);
  // Render oznacava pokretanje kao neuspelo samo kad nijedan scraper nije uspeo.
  return !run || run.status === "failed" ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error("[CRON] Unhandled error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
    // Nista ne sme da zadrzi proces (otvoreni handle-ovi): Render naplacuje dok proces radi.
    setTimeout(() => process.exit(process.exitCode ?? 0), 2_000).unref();
  });
