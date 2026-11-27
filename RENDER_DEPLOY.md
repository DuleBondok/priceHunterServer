# Deploy to Render (ops API + scrapers)

Repo: https://github.com/DuleBondok/priceHunterServer  
Root directory on GitHub = this `backend/` folder (Dockerfile, render.yaml, app.ts).

## 1. Push this repo (after commit)

```bash
cd backend
git add -A
git status   # confirm .env is NOT listed
git commit -m "Add Render Docker deploy for ops API and scrapers"
git push origin master
```

## 2. New Web Service on Render

1. Render Dashboard → **New** → **Web Service**
2. Connect **DuleBondok/priceHunterServer**
3. Runtime: **Docker** (uses `./Dockerfile`)
4. Name: `pricely-ops` (or similar)
5. Instance: **Starter** or higher (**not Free** — scrapers need always-on + RAM; prefer **2 GB** if available)
6. Health check path: `/`

## 3. Environment variables (Dashboard → Environment)

| Key | Value |
|-----|--------|
| `NODE_ENV` | `production` |
| `ADMIN_API_TOKEN` | same token you use for local login |
| `DATABASE_URL` | Neon URL (same DB as Pricely) |
| `DIRECT_DATABASE_URL` | optional direct (non-pooler) Neon URL |
| `CORS_ORIGINS` | `https://admin.pricely.rs,http://localhost:3000` |
| Cloudflare Images (Image Manager) | copy from local `backend/.env` — **required** for upload |
| `CLOUDFLARE_ACCOUNT_ID` | same as local |
| `CLOUDFLARE_IMAGES_TOKEN` | same as local |
| `CLOUDFLARE_IMAGE_DELIVERY_URL` | e.g. `https://imagedelivery.net/<hash>` (same as local) |

Aliases also work: `CF_ACCOUNT_ID`, `CF_IMAGES_TOKEN`, `CF_IMAGES_HASH` (hash only, without the imagedelivery URL prefix).

`.env` is **not** uploaded with Docker — secrets must be set in the Render dashboard.

Do **not** set `ALLOW_CLEAR_DB=true` unless you intentionally need wipe.

## 4. After deploy

- Open `https://pricely-ops.onrender.com/` → should say backend is running
- Local frontend: set `REACT_APP_API_BASE_URL=https://pricely-ops.onrender.com` and login with token
- Later: custom domain `ops.pricely.rs` → CNAME to the Render host; admin UI on `admin.pricely.rs`

## 5. Cron

**Now:** the daily run is a separate Render **Cron Job** (`pricely-daily-scrape` in `render.yaml`):
Docker, Standard (1 CPU / 2 GB), schedule `0 3 * * *` UTC, command
`npx ts-node --transpile-only runScheduledJob.ts` (scrapers -> home shelves -> weekly basket, then exit).
Env: `DATABASE_URL`, `DIRECT_DATABASE_URL`, `NODE_ENV=production`, `TS_NODE_TRANSPILE_ONLY=true`.
Set `SCRAPE_SCHEDULE=off` on pricely-ops and in local `.env` so nothing else scrapes at the same time.
Manual test: `npm run cron:daily -- --stores=as` (one store) or `npm run basket:report`.

**Old setup (when SCRAPE_SCHEDULE is not off):** `node-cron` runs complete scrapers daily at **05:00 Europe/Belgrade** while this service is up. After that run (and after a manual **Run now**), it recomputes catalog-home shelves (`HomeShelfSnapshot` in Neon) so the Pricely app does not fetch the full catalog.

Public (no admin token): **`GET /api/home-shelves`** — serves that Neon snapshot. Locally, run this backend on port **5000** so Expo Metro’s `/pricely-api` proxy reaches it.
