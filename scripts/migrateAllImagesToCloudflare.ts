/**
 * Migrate StandardizedProduct images that are not on Cloudflare Images.
 *
 * Usage (from backend folder):
 *   npx ts-node --transpile-only scripts/migrateAllImagesToCloudflare.ts --dry-run
 *   npx ts-node --transpile-only scripts/migrateAllImagesToCloudflare.ts --limit=5
 *   npx ts-node --transpile-only scripts/migrateAllImagesToCloudflare.ts --host=maxi.rs
 *   npx ts-node --transpile-only scripts/migrateAllImagesToCloudflare.ts
 */
import axios from "axios";
import FormData from "form-data";
import { writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import sharp from "sharp";
import slugify from "slugify";
import prisma from "../prismaClient";

const PRODUCT_DELAY_MS = 400;
const FAILED_PATH = resolve(__dirname, "migration_failed.json");
const IDEA_IMAGE_BASE = "https://online.idea.rs/";

/** CF Images hosted upload accepts these; AVIF input needs Enterprise. */
const CF_UPLOADABLE = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

type CliOptions = {
  dryRun: boolean;
  limit: number | null;
  hostFilter: string | null;
};

function parseArgs(argv: string[]): CliOptions {
  let dryRun = false;
  let limit: number | null = null;
  let hostFilter: string | null = null;

  for (const arg of argv) {
    if (arg === "--dry-run") dryRun = true;
    else if (arg.startsWith("--limit=")) {
      const n = Number(arg.slice("--limit=".length));
      if (Number.isFinite(n) && n > 0) limit = Math.floor(n);
    } else if (arg.startsWith("--host=")) {
      hostFilter = arg.slice("--host=".length).trim().toLowerCase() || null;
    }
  }

  return { dryRun, limit, hostFilter };
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function isAlreadyOnCloudflare(imageValue: string | null | undefined): boolean {
  return String(imageValue ?? "")
    .toLowerCase()
    .includes("imagedelivery.net");
}

function isPlaceholderImage(imageValue: string | null | undefined): boolean {
  const raw = String(imageValue ?? "").toLowerCase();
  return (
    !raw.trim() ||
    raw.includes("no-image") ||
    raw.includes("no_image") ||
    raw.includes("/images/no-image")
  );
}

/** Decode Next.js / CDN image proxies that wrap the real URL in ?url=. */
function decodeProxiedImageUrl(imageValue: string | null | undefined): string {
  const raw = String(imageValue ?? "").trim();
  if (!raw) return "";

  try {
    const parsed = new URL(raw);
    const encoded = parsed.searchParams.get("url");
    if (encoded) return decodeURIComponent(encoded);
  } catch {
    /* ignore */
  }

  return raw;
}

function resolveAbsoluteImageUrl(imageValue: string | null | undefined): string {
  const decoded = decodeProxiedImageUrl(imageValue);
  if (!decoded) return "";

  if (/^https?:\/\//i.test(decoded)) return decoded;
  if (decoded.startsWith("//")) return `https:${decoded}`;

  // Relative Idea paths like "images/foo_1m.jpg"
  const normalized = decoded.replace(/^\/+/, "");
  return `${IDEA_IMAGE_BASE}${normalized}`;
}

function preferLargerVariant(url: string): string {
  return url
    .replace(/product_small/g, "product_large")
    .replace(/product_medium/g, "product_large")
    .replace(/_1m\./gi, "_1l.");
}

function filenameFromUrl(url: string, fallbackBase: string): string {
  try {
    const base = basename(new URL(url).pathname);
    if (base && base !== "/") return base;
  } catch {
    /* ignore */
  }
  return `${fallbackBase}.jpg`;
}

function cloudflareImageId(product: { id: number; name: string }): string {
  return `product-${product.id}-${
    slugify(product.name, {
      lower: true,
      strict: true,
      trim: true,
    }) || "image"
  }`;
}

function detectImageKind(buffer: Buffer): {
  kind: "avif" | "webp" | "jpeg" | "png" | "gif" | "svg" | "unknown";
  mime: string;
} {
  if (buffer.length >= 12) {
    const brand = buffer.subarray(4, 8).toString("ascii");
    const ftyp = buffer.subarray(8, 12).toString("ascii");
    if (brand === "ftyp" && (ftyp.startsWith("avif") || ftyp.startsWith("avis"))) {
      return { kind: "avif", mime: "image/avif" };
    }
  }
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { kind: "webp", mime: "image/webp" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { kind: "jpeg", mime: "image/jpeg" };
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { kind: "png", mime: "image/png" };
  }
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46
  ) {
    return { kind: "gif", mime: "image/gif" };
  }
  const head = buffer.subarray(0, Math.min(256, buffer.length)).toString("utf8").trimStart();
  if (head.startsWith("<svg") || head.startsWith("<?xml")) {
    return { kind: "svg", mime: "image/svg+xml" };
  }
  return { kind: "unknown", mime: "application/octet-stream" };
}

async function ensureCloudflareUploadable(
  buffer: Buffer,
  contentType: string,
  filename: string,
): Promise<{ buffer: Buffer; contentType: string; filename: string }> {
  const detected = detectImageKind(buffer);
  const mime = (contentType.split(";")[0] || "").trim().toLowerCase() || detected.mime;

  if (detected.kind === "avif" || mime === "image/avif") {
    const jpeg = await sharp(buffer).jpeg({ quality: 90 }).toBuffer();
    return {
      buffer: jpeg,
      contentType: "image/jpeg",
      filename: filename.replace(/\.[^.]+$/, "") + ".jpg",
    };
  }

  if (CF_UPLOADABLE.has(mime) || CF_UPLOADABLE.has(detected.mime)) {
    const finalMime =
      CF_UPLOADABLE.has(detected.mime) && detected.mime !== "application/octet-stream"
        ? detected.mime
        : mime;
    return { buffer, contentType: finalMime, filename };
  }

  // Unknown / exotic: try decode via sharp → JPEG
  try {
    const jpeg = await sharp(buffer).jpeg({ quality: 90 }).toBuffer();
    return {
      buffer: jpeg,
      contentType: "image/jpeg",
      filename: filename.replace(/\.[^.]+$/, "") + ".jpg",
    };
  } catch {
    throw new Error(
      `Unsupported image type for Cloudflare upload (${mime || detected.kind})`,
    );
  }
}

async function downloadImage(url: string): Promise<{
  buffer: Buffer;
  contentType: string;
}> {
  // Prefer JPEG/PNG/WebP so stores that negotiate AVIF (Maxi) return a CF-uploadable format.
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      Accept: "image/jpeg,image/png,image/webp,image/gif,*/*;q=0.8",
      "User-Agent":
        "Mozilla/5.0 (compatible; PricelyImageMigrator/1.0; +https://pricely.rs)",
    },
  });
  if (!res.ok) {
    throw new Error(`Image download failed: ${res.status} ${res.statusText}`);
  }
  const contentType = res.headers.get("content-type") || "application/octet-stream";
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length) throw new Error("Downloaded image is empty");
  return { buffer, contentType };
}

async function deleteCfImageIfExists(
  accountId: string,
  token: string,
  imageId: string,
): Promise<void> {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/images/v1/${encodeURIComponent(imageId)}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (!res.ok && res.status !== 404) {
    console.warn(`CF delete warning for ${imageId}: HTTP ${res.status}`);
  }
}

async function uploadToCloudflareImages(args: {
  accountId: string;
  token: string;
  buffer: Buffer;
  contentType: string;
  filename: string;
  imageId: string;
  metadata: Record<string, unknown>;
}): Promise<string> {
  const { accountId, token, buffer, contentType, filename, imageId, metadata } =
    args;

  await deleteCfImageIfExists(accountId, token, imageId);

  const form = new FormData();
  form.append("file", buffer, { filename, contentType });
  form.append("id", imageId);
  form.append("metadata", JSON.stringify(metadata));

  const upload = await axios.post<{
    success?: boolean;
    result?: { id?: string };
    errors?: { message?: string }[];
  }>(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/images/v1`,
    form,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        ...form.getHeaders(),
      },
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      validateStatus: () => true,
    },
  );

  if (upload.status < 200 || upload.status >= 300 || !upload.data.success) {
    const msg =
      upload.data.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
      `HTTP ${upload.status}`;
    throw new Error(msg);
  }

  return upload.data.result?.id || imageId;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "(invalid)";
  }
}

async function processProduct(
  product: { id: number; name: string; image: string | null },
  ctx: { accountId: string; token: string; deliveryUrl: string },
): Promise<string> {
  if (isPlaceholderImage(product.image)) {
    throw new Error("Placeholder / empty image — skipped");
  }

  const absolute = resolveAbsoluteImageUrl(product.image);
  if (!absolute) throw new Error("Could not resolve image URL");

  const sourceUrl = preferLargerVariant(absolute);
  const filename = filenameFromUrl(sourceUrl, `product-${product.id}`);
  const downloaded = await downloadImage(sourceUrl);
  const prepared = await ensureCloudflareUploadable(
    downloaded.buffer,
    downloaded.contentType,
    filename,
  );

  const imageId = cloudflareImageId(product);
  const cfImageId = await uploadToCloudflareImages({
    accountId: ctx.accountId,
    token: ctx.token,
    buffer: prepared.buffer,
    contentType: prepared.contentType,
    filename: prepared.filename,
    imageId,
    metadata: {
      productId: product.id,
      productName: product.name,
      previousImage: product.image,
      sourceUrl,
    },
  });

  const newUrl = `${ctx.deliveryUrl}/${cfImageId}/public`;
  await prisma.standardizedProduct.update({
    where: { id: product.id },
    data: { image: newUrl },
  });

  return newUrl;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv("CLOUDFLARE_IMAGES_TOKEN");
  const deliveryUrl = requireEnv("CLOUDFLARE_IMAGE_DELIVERY_URL").replace(
    /\/$/,
    "",
  );

  const products = await prisma.standardizedProduct.findMany({
    where: {
      AND: [
        { image: { not: null } },
        { NOT: { image: "" } },
        { NOT: { image: { contains: "imagedelivery.net" } } },
      ],
    },
    orderBy: { id: "asc" },
    select: { id: true, name: true, image: true },
  });

  const hostCounts = new Map<string, number>();
  let placeholderCount = 0;
  const eligible: typeof products = [];

  for (const product of products) {
    if (isPlaceholderImage(product.image)) {
      placeholderCount += 1;
      continue;
    }
    if (isAlreadyOnCloudflare(product.image)) continue;

    const absolute = resolveAbsoluteImageUrl(product.image);
    const host = hostOf(absolute || String(product.image));
    if (opts.hostFilter && !host.includes(opts.hostFilter)) continue;

    hostCounts.set(host, (hostCounts.get(host) || 0) + 1);
    eligible.push(product);
  }

  const selected =
    opts.limit != null ? eligible.slice(0, opts.limit) : eligible;
  const total = selected.length;

  console.log("=== Cloudflare image migration ===");
  console.log(`Candidates (non-CF, non-empty): ${products.length}`);
  console.log(`Placeholders skipped: ${placeholderCount}`);
  console.log(`Eligible after filters: ${eligible.length}`);
  console.log(`Will process: ${total}${opts.dryRun ? " (dry-run)" : ""}`);
  if (opts.hostFilter) console.log(`Host filter: ${opts.hostFilter}`);
  console.log("\nBy host:");
  for (const [host, count] of [...hostCounts.entries()].sort(
    (a, b) => b[1] - a[1],
  )) {
    console.log(`  ${host}: ${count}`);
  }
  console.log("");

  if (opts.dryRun || !total) {
    console.log(
      opts.dryRun
        ? "Dry-run complete — no uploads."
        : "No products to migrate.",
    );
    console.log(`Total: ${total}, Success: 0, Failed: 0`);
    return;
  }

  let successCount = 0;
  const failed: {
    id: number;
    name: string;
    image: string | null;
    error: string;
  }[] = [];

  for (let i = 0; i < selected.length; i++) {
    const product = selected[i];
    const current = i + 1;
    try {
      const newUrl = await processProduct(product, {
        accountId,
        token,
        deliveryUrl,
      });
      successCount += 1;
      console.log(`${current}/${total} — #${product.id} ${product.name} — ✓ ${newUrl}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failed.push({
        id: product.id,
        name: product.name,
        image: product.image,
        error: message,
      });
      console.log(
        `${current}/${total} — #${product.id} ${product.name} — ✗ ${message}`,
      );
    }

    if (i < selected.length - 1) {
      await sleep(PRODUCT_DELAY_MS);
    }
  }

  writeFileSync(FAILED_PATH, `${JSON.stringify(failed, null, 2)}\n`, "utf8");

  console.log(
    `\nTotal: ${total}, Success: ${successCount}, Failed: ${failed.length}`,
  );
  if (failed.length) {
    console.log(`Failed IDs saved to ${FAILED_PATH}`);
  }
}

main()
  .catch((err) => {
    console.error("[migrate] Failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
