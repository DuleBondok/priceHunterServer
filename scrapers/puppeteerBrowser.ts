import "./puppeteerEnv";
import puppeteer, { Browser, LaunchOptions } from "puppeteer";
import {
  ensurePuppeteerCacheDir,
  PUPPETEER_CACHE_DIR,
  scraperProcessEnv,
} from "./puppeteerEnv";

export { PUPPETEER_CACHE_DIR, scraperProcessEnv, ensurePuppeteerCacheDir };

/** Lean Chromium flags for Docker / Render (limited RAM). */
const DOCKER_CHROME_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-default-apps",
  "--disable-sync",
  "--disable-translate",
  "--mute-audio",
  "--no-first-run",
  "--no-zygote",
  // Lower renderer memory; avoid loading huge tabs in parallel elsewhere.
  // CHROME_JS_HEAP_MB: raise on bigger machines (Render cron 2 GB: 512). Too small a heap on a
  // slow CPU makes heavy pages (Maxi) hang in garbage collection -> "Runtime.callFunctionOn timed out".
  `--js-flags=--max-old-space-size=${Number(process.env.CHROME_JS_HEAP_MB) || 256}`,
];

export async function launchBrowser(
  options: LaunchOptions = {},
): Promise<Browser> {
  ensurePuppeteerCacheDir();
  const { args: extraArgs, ...rest } = options;
  return puppeteer.launch({
    headless: true,
    args: [...DOCKER_CHROME_ARGS, ...(extraArgs ?? [])],
    ...rest,
  });
}
