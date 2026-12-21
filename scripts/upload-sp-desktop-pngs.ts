/**
 * Upload Desktop/1.png → StandardizedProduct 17816
 *         Desktop/2.png → StandardizedProduct 17817
 * via Cloudflare Images.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";

import axios from "axios";
import FormData from "form-data";
import slugify from "slugify";

import prisma from "../prismaClient";

const DESKTOP = path.join(process.env.USERPROFILE || "C:\\Users\\Dusan", "Desktop");

const JOBS = [
  { file: "1.png", productId: 17816 },
  { file: "2.png", productId: 17817 },
] as const;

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

function extractCfImageIdFromDeliveryUrl(image: string | null | undefined): string | null {
  if (!image) return null;
  const m = image.match(/imagedelivery\.net\/[^/]+\/([^/]+)\//i);
  return m?.[1] ?? null;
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

async function main() {
  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv("CLOUDFLARE_IMAGES_TOKEN");
  let deliveryUrl = requireEnv("CLOUDFLARE_IMAGE_DELIVERY_URL");
  if (!deliveryUrl.startsWith("http")) {
    deliveryUrl = `https://imagedelivery.net/${deliveryUrl}`;
  }
  deliveryUrl = deliveryUrl.replace(/\/$/, "");

  for (const job of JOBS) {
    const filePath = path.join(DESKTOP, job.file);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing file: ${filePath}`);
    }

    const product = await prisma.standardizedProduct.findUnique({
      where: { id: job.productId },
      select: { id: true, name: true, brand: true, image: true },
    });
    if (!product) {
      throw new Error(`StandardizedProduct ${job.productId} not found`);
    }

    const nameSlug = slugify(product.name, {
      lower: true,
      strict: true,
      trim: true,
    });
    const cfImageId = `product-${product.id}-${nameSlug || "image"}`;
    const existingId = extractCfImageIdFromDeliveryUrl(product.image);

    for (const imageId of new Set(
      [existingId, cfImageId].filter((id): id is string => Boolean(id)),
    )) {
      await deleteCfImageIfExists(accountId, token, imageId);
    }

    const buffer = fs.readFileSync(filePath);
    const form = new FormData();
    form.append("file", buffer, {
      filename: job.file,
      contentType: "image/png",
    });
    form.append("id", cfImageId);
    form.append(
      "metadata",
      JSON.stringify({
        standardizedProductId: product.id,
        source: "desktop-1-2-png",
        file: job.file,
      }),
    );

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
      throw new Error(`Upload failed for SP#${product.id}: ${msg}`);
    }

    const cfId = upload.data.result?.id || cfImageId;
    const newUrl = `${deliveryUrl}/${cfId}/public`;
    await prisma.standardizedProduct.update({
      where: { id: product.id },
      data: { image: newUrl },
    });
    console.log(
      `[ok] ${job.file} → SP#${product.id} "${product.name}" (${product.brand}) → ${newUrl}`,
    );
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
