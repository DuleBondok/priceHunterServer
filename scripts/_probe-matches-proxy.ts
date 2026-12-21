import "dotenv/config";

async function probe(label: string, url: string, token?: string) {
  const started = Date.now();
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(50_000) });
    const text = await res.text();
    console.log(
      label,
      res.status,
      Date.now() - started + "ms",
      "len=" + text.length,
      "prefix=" + text.slice(0, 80).replace(/\s+/g, " "),
    );
  } catch (err) {
    console.log(label, "ERR", Date.now() - started + "ms", (err as Error).name, (err as Error).message);
  }
}

async function main() {
  const token = (process.env.ADMIN_API_TOKEN || "").trim();
  await probe("render_no_token", "https://pricehunterserver.onrender.com/matches/meta");
  await probe("render_token", "https://pricehunterserver.onrender.com/matches/meta", token);
  await probe("vercel_no_token", "https://admin.pricely.rs/api/admin/ops/matches/meta");
  await probe("vercel_token", "https://admin.pricely.rs/api/admin/ops/matches/meta", token);
  const cfgRes = await fetch("https://admin.pricely.rs/api/site-config", {
    headers: { Accept: "application/json" },
  });
  const cfg = (await cfgRes.json()) as {
    opsApiBaseUrl?: string;
    adminApiBaseUrl?: string;
    pricingApiBaseUrl?: string;
  };
  console.log("site_config_status", cfgRes.status, {
    opsApiBaseUrl: cfg.opsApiBaseUrl || null,
    adminApiBaseUrl: cfg.adminApiBaseUrl || null,
    pricingApiBaseUrl: cfg.pricingApiBaseUrl || null,
  });
}

main();
