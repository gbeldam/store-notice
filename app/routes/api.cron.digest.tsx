import type { LoaderFunctionArgs } from "react-router";
import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import { syncAll } from "../lib/sync.server";
import { buildDigest, sendDigest } from "../lib/digest.server";

/**
 * Daily job (Vercel Cron, see vercel.json). For each installed shop: reconcile orders/tracking from
 * the Admin API, build the digest, email it. Mondays send the weekly digest instead of the daily one.
 * Protected by CRON_SECRET (Vercel sends it as a Bearer token).
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return new Response("unauthorized", { status: 401 });
  }

  const url = new URL(request.url);
  const forced = url.searchParams.get("kind");
  const kind = forced === "weekly" || forced === "daily" ? forced : new Date().getUTCDay() === 1 ? "weekly" : "daily";

  const shops = await db.shop.findMany({ where: { uninstalledAt: null, digestEnabled: true } });
  const results: Record<string, unknown> = {};

  for (const shop of shops) {
    try {
      const { admin } = await unauthenticated.admin(shop.domain);
      const synced = await syncAll(admin, shop.domain, { days: 60 });
      const digest = await buildDigest(shop.domain, kind);
      const sent = await sendDigest(digest.id);
      results[shop.domain] = { synced, digest: digest.id, summary: digest.summary, sent };
    } catch (error) {
      console.error(`[cron] digest for ${shop.domain} failed`, error);
      results[shop.domain] = { error: String(error) };
    }
  }

  return Response.json({ kind, results });
};
