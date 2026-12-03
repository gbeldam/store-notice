# Store Notice

Notices for what matters in your store: a daily/weekly digest of shipments that need attention,
plus a web pixel that records every storefront event (with traffic-source attribution) from day one.

Built on Shopify's React Router app template. Dogfooding on Lost & Foundry first.

## What's in here

| Piece | Where |
|---|---|
| Web pixel (all standard + DOM events, sessions, UTM / click-id attribution) | `extensions/store-pulse-pixel/src/index.ts` |
| Pixel ingest endpoint (public, `POST /api/pixel`) | `app/routes/api.pixel.tsx`, `app/lib/ingest.server.ts` |
| Pixel install/update on auth | `app/lib/pixel.server.ts`, `afterAuth` in `app/shopify.server.ts` |
| Webhooks: orders, fulfillments, tracking events, checkouts (raw log + normalised) | `app/routes/webhooks.store.tsx`, `app/lib/webhooks.server.ts` |
| Privacy compliance webhooks | `app/routes/webhooks.compliance.tsx` |
| Admin API backfill / reconcile (60 days of orders + tracking, abandoned checkouts) | `app/lib/sync.server.ts` |
| Order-tracking rules (unshipped, never scanned, stalled, late, failed, pickup, delivered) | `app/lib/tracking-rules.server.ts` |
| Digest build + email (Resend) | `app/lib/digest.server.ts` |
| Daily cron (weekly on Mondays) | `app/routes/api.cron.digest.tsx`, `vercel.json` |
| Admin pages: Home, Order tracking, Live events | `app/routes/app._index.tsx`, `app.tracking.tsx`, `app.events.tsx` |
| Data model (Postgres) | `prisma/schema.prisma` |

## Setup (one time)

1. **Database** — create a Postgres database (Neon via the Vercel Marketplace is easiest). Copy `.env.example`
   to `.env` and fill in `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct).
2. **Create the app** — `npm run config:link` and choose "Create a new app" (name: Store Notice). This fills
   `client_id` in `shopify.app.toml`.
3. **Protected customer data** — in the Dev Dashboard → your app → API access → Protected customer data, request
   access and select **name, email, phone and address**. Orders/checkouts webhooks need this, and from
   Jan 1, 2027 Shopify drops `abandoned_checkout_url` for custom apps without all four.
4. **Try it locally** — `npm run dev`, then install on a dev store. The pixel connects on install; open
   "Live events", browse the dev store and watch events arrive.

## Going live on Lost & Foundry (to start collecting data)

The pixel and webhooks need a permanent URL, so the app has to be hosted:

1. Deploy to Vercel (React Router preset is wired up in `react-router.config.ts`). Set the env vars from
   `.env.example`, including `SHOPIFY_APP_URL` = the Vercel URL and a random `CRON_SECRET`.
2. Put that URL in `shopify.app.toml` (`application_url`, auth redirect) and run `npm run deploy`
   (pushes the config, webhooks and pixel extension).
3. In the Dev Dashboard, choose **custom distribution** for `lostandfoundry.myshopify.com` and install with the
   generated link. Install triggers: pixel created → 60-day order/tracking backfill → digests start next morning.
4. Email: create a Resend account, verify a sending domain, set `RESEND_API_KEY` and `DIGEST_FROM`.
   Until then digests are still built and shown on the Order tracking page.

## Notes

- Pixel privacy: declared as **analytics only** (`customer_privacy` in the extension toml), so it respects the
  cookie banner. Typed input values are dropped from DOM events; checkout contact details/addresses are reduced
  to city/province/country (full details come from webhooks).
- Without `read_all_orders`, the Admin API only returns the last 60 days of orders.
- Every webhook payload is kept in `WebhookEvent`, so normalisation bugs can be fixed and replayed.
