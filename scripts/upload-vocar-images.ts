/**
 * Upload Desktop/Vocar/*.jpg to Cloudflare Images and set StandardizedProduct.image
 * for brand "Voćar Palanka" when image is missing. Filename (sans ext) = SP.name.
 *
 *   npx ts-node --transpile-only scripts/upload-vocar-images.ts
 *   npx ts-node --transpile-only scripts/upload-vocar-images.ts --dry-run
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";

import axios from "axios";
import FormData from "form-data";
import slugify from "slugify";

import prisma from "../prismaClient";

const IMAGE_DIR = path.join(
  process.env.USERPROFILE || "C:\\Users\\Dusan",
  "Desktop",
  "Vocar",
);
const BRAND = "Voćar Palanka";
const dryRun = process.argv.includes("--dry-run");

function requireEnv(name: string): string {
  const v =
    process.env[name]?.trim() ||
    (name === "CLOUDFLARE_ACCOUNT_ID"
      ? process.env.CF_ACCOUNT_ID?.trim()
      : name === "CLOUDFLARE_IMAGES_TOKEN"
        ? process.env.CF_IMAGES_TOKEN?.trim()
        : name === "CLOUDFLARE_IMAGE_DELIVERY_URL"
          ? process.env.CF_IMAGES_HASH?.trim()
            ? `https://imagedelivery.net/${process.env.CF_IMAGES_HASH!.trim()}`
            : ""
          : "") ||
    "";
  if (!v) throw new Error(`Missing env ${name}`);
  return v;
}

function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’'`"´]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isMissingImage(image: string | null | undefined): boolean {
  if (!image) return true;
  const t = image.trim();
  if (!t) return true;
  if (/placeholder|no[_-]?image|default/i.test(t)) return true;
  return false;
}

function contentTypeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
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

async function uploadToCloudflare(args: {
  accountId: string;
  token: string;
  buffer: Buffer;
  contentType: string;
  filename: string;
  imageId: string;
  metadata: Record<string, unknown>;
}): Promise<string> {
  await deleteCfImageIfExists(args.accountId, args.token, args.imageId);

  const form = new FormData();
  form.append("file", args.buffer, {
    filename: args.filename,
    contentType: args.contentType,
  });
  form.append("id", args.imageId);
  form.append("metadata", JSON.stringify(args.metadata));

  const upload = await axios.post<{
    success?: boolean;
    result?: { id?: string };
    errors?: { message?: string }[];
  }>(
    `https://api.cloudflare.com/client/v4/accounts/${args.accountId}/images/v1`,
    form,
    {
      headers: {
        Authorization: `Bearer ${args.token}`,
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

  return upload.data.result?.id || args.imageId;
}

async function main() {
  if (!fs.existsSync(IMAGE_DIR)) {
    throw new Error(`Image folder not found: ${IMAGE_DIR}`);
  }

  const files = fs
    .readdirSync(IMAGE_DIR)
    .filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  console.log(`[vocar] folder=${IMAGE_DIR} files=${files.length}`);
  for (const f of files) console.log(`  - ${f}`);

  const products = await prisma.standardizedProduct.findMany({
    where: {
      brand: { equals: BRAND, mode: "insensitive" },
    },
    select: { id: true, name: true, brand: true, image: true },
    orderBy: { id: "asc" },
  });
  console.log(`[vocar] SP brand="${BRAND}" count=${products.length}`);

  const missing = products.filter((p) => isMissingImage(p.image));
  console.log(`[vocar] missing image=${missing.length}`);

  // Also show brand variants if exact miss
  if (products.length === 0) {
    const brands = await prisma.standardizedProduct.findMany({
      where: { brand: { contains: "ocar", mode: "insensitive" } },
      distinct: ["brand"],
      select: { brand: true },
    });
    console.log("[vocar] similar brands:", brands.map((b) => b.brand));
  }

  const byNormName = new Map<string, typeof products>();
  for (const p of products) {
    const key = normalizeName(p.name);
    const list = byNormName.get(key) ?? [];
    list.push(p);
    byNormName.set(key, list);
  }

  const accountId = dryRun ? "" : requireEnv("CLOUDFLARE_ACCOUNT_ID");
  const token = dryRun ? "" : requireEnv("CLOUDFLARE_IMAGES_TOKEN");
  let deliveryUrl = dryRun ? "" : requireEnv("CLOUDFLARE_IMAGE_DELIVERY_URL");
  if (deliveryUrl && !deliveryUrl.startsWith("http")) {
    deliveryUrl = `https://imagedelivery.net/${deliveryUrl}`;
  }
  deliveryUrl = deliveryUrl.replace(/\/$/, "");

  let uploaded = 0;
  let skippedHasImage = 0;
  let unmatchedFile = 0;
  let unmatchedMissing = 0;
  let failed = 0;

  const matchedIds = new Set<number>();

  for (const file of files) {
    const base = path.parse(file).name;
    const key = normalizeName(base);
    const candidates = byNormName.get(key) ?? [];
    if (!candidates.length) {
      console.warn(`[skip] no SP for filename "${file}" (name="${base}")`);
      unmatchedFile++;
      continue;
    }

    const targets = candidates.filter((p) => isMissingImage(p.image));
    if (!targets.length) {
      console.log(
        `[skip] "${base}" — ${candidates.length} SP match(es) already have image`,
      );
      skippedHasImage++;
      continue;
    }

    const filePath = path.join(IMAGE_DIR, file);
    const buffer = fs.readFileSync(filePath);
    const contentType = contentTypeForExt(path.extname(file));

    for (const product of targets) {
      matchedIds.add(product.id);
      const nameSlug = slugify(product.name, {
        lower: true,
        strict: true,
        trim: true,
      });
      const cfImageId = `product-${product.id}-${nameSlug || "image"}`;

      if (dryRun) {
        console.log(
          `[dry-run] would upload ${file} → SP#${product.id} "${product.name}" id=${cfImageId}`,
        );
        uploaded++;
        continue;
      }

      try {
        const cfId = await uploadToCloudflare({
          accountId,
          token,
          buffer,
          contentType,
          filename: file,
          imageId: cfImageId,
          metadata: {
            standardizedProductId: product.id,
            brand: product.brand,
            source: "vocar-desktop-upload",
            file,
          },
        });
        const newUrl = `${deliveryUrl}/${cfId}/public`;
        await prisma.standardizedProduct.update({
          where: { id: product.id },
          data: { image: newUrl },
        });
        console.log(`[ok] SP#${product.id} "${product.name}" → ${newUrl}`);
        uploaded++;
      } catch (err) {
        failed++;
        console.error(
          `[fail] SP#${product.id} "${product.name}":`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  for (const p of missing) {
    if (!matchedIds.has(p.id)) {
      unmatchedMissing++;
      console.warn(
        `[missing-no-file] SP#${p.id} "${p.name}" still has no image and no matching file`,
      );
    }
  }

  console.log(
    `[done] uploaded=${uploaded} skippedHasImage=${skippedHasImage} unmatchedFile=${unmatchedFile} missingNoFile=${unmatchedMissing} failed=${failed} dryRun=${dryRun}`,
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
