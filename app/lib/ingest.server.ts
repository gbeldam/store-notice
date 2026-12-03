import { Prisma } from "@prisma/client";
import db from "../db.server";

const MAX_EVENTS_PER_REQUEST = 200;
const NAME_RE = /^[a-z0-9_:\-.]{1,80}$/i;

/** Shops we accept events for (cached briefly so the ingest endpoint doesn't hit the DB per request). */
const shopCache = new Map<string, { ok: boolean; at: number }>();
async function isKnownShop(shop: string) {
  const hit = shopCache.get(shop);
  // Remember a known shop for 5 min, an unknown one only 30s (so a fresh install is picked up quickly).
  if (hit && Date.now() - hit.at < (hit.ok ? 5 * 60_000 : 30_000)) return hit.ok;
  const row = await db.shop.findUnique({ where: { domain: shop }, select: { uninstalledAt: true } });
  const ok = Boolean(row && !row.uninstalledAt);
  shopCache.set(shop, { ok, at: Date.now() });
  return ok;
}

const str = (v: unknown, max = 2000) => (typeof v === "string" && v ? v.slice(0, max) : undefined);
const gidTail = (v: unknown) => {
  const s = typeof v === "string" || typeof v === "number" ? String(v) : undefined;
  return s ? s.split("/").pop() : undefined;
};
const money = (v: any) => {
  const n = Number(v?.amount ?? v);
  return Number.isFinite(n) ? new Prisma.Decimal(n.toFixed(2)) : undefined;
};

/** Pull the commerce fields out of a standard event's data. */
function commerceFields(name: string, data: any) {
  const out: {
    checkoutToken?: string; orderId?: string; productId?: string; variantId?: string;
    quantity?: number; value?: Prisma.Decimal; currency?: string;
  } = {};
  if (!data || typeof data !== "object") return out;

  if (data.productVariant) {
    const v = data.productVariant;
    out.variantId = gidTail(v.id);
    out.productId = gidTail(v.product?.id);
    out.value = money(v.price);
    out.currency = str(v.price?.currencyCode, 3);
  }
  if (data.cartLine) {
    const l = data.cartLine;
    out.variantId = gidTail(l.merchandise?.id);
    out.productId = gidTail(l.merchandise?.product?.id);
    out.quantity = typeof l.quantity === "number" ? l.quantity : undefined;
    out.value = money(l.cost?.totalAmount);
    out.currency = str(l.cost?.totalAmount?.currencyCode, 3);
  }
  if (data.cart && !data.cartLine) {
    out.value = money(data.cart.cost?.totalAmount);
    out.currency = str(data.cart.cost?.totalAmount?.currencyCode, 3);
  }
  if (data.checkout) {
    const c = data.checkout;
    out.checkoutToken = str(c.token, 200);
    out.orderId = gidTail(c.order?.id);
    out.value = money(c.totalPrice);
    out.currency = str(c.totalPrice?.currencyCode ?? c.currencyCode, 3);
    if (Array.isArray(c.lineItems)) out.quantity = c.lineItems.reduce((n: number, li: any) => n + (li?.quantity || 0), 0);
  }
  return out;
}

function pathOf(url?: string) {
  try {
    return url ? new URL(url).pathname.slice(0, 500) : undefined;
  } catch {
    return undefined;
  }
}

export type IngestResult = { accepted: number; skipped: number } | { error: string; status: number };

export async function ingestPixelPayload(body: string): Promise<IngestResult> {
  let payload: any;
  try {
    payload = JSON.parse(body);
  } catch {
    return { error: "bad json", status: 400 };
  }

  const shop = str(payload?.shop, 255);
  if (!shop || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(shop)) return { error: "bad shop", status: 400 };
  if (!(await isKnownShop(shop))) return { error: "unknown shop", status: 404 };

  const events: any[] = Array.isArray(payload?.events) ? payload.events.slice(0, MAX_EVENTS_PER_REQUEST) : [];
  const rows: Prisma.PixelEventCreateManyInput[] = [];

  for (const e of events) {
    const id = str(e?.id, 200);
    const name = str(e?.name, 80);
    if (!id || !name || !NAME_RE.test(name)) continue;
    const occurredAt = new Date(e.timestamp);
    if (Number.isNaN(occurredAt.getTime())) continue;

    const s = e.session ?? {};
    const utm = s.utm ?? {};
    const clickIds = s.clickIds && Object.keys(s.clickIds).length ? s.clickIds : undefined;

    rows.push({
      id: `${shop}:${id}`,
      shop,
      name,
      occurredAt,
      clientId: str(e.clientId, 200),
      sessionId: str(e.sessionId, 100),
      customerId: gidTail(e.customerId),
      url: str(e.url),
      path: pathOf(e.url),
      pageTitle: str(e.title, 300),
      referrer: str(e.referrer),
      landingUrl: str(s.landingUrl),
      landingReferrer: str(s.referrer),
      utmSource: str(utm.utm_source, 200),
      utmMedium: str(utm.utm_medium, 200),
      utmCampaign: str(utm.utm_campaign, 200),
      utmContent: str(utm.utm_content, 200),
      utmTerm: str(utm.utm_term, 200),
      clickIds: clickIds ?? Prisma.JsonNull,
      ...commerceFields(name, e.data),
      data: e.data ?? Prisma.JsonNull,
      context: e.context || e.firstTouch ? { ...(e.context ?? {}), firstTouch: e.firstTouch } : Prisma.JsonNull,
    });
  }

  if (!rows.length) return { accepted: 0, skipped: events.length };
  const res = await db.pixelEvent.createMany({ data: rows, skipDuplicates: true });
  return { accepted: res.count, skipped: events.length - res.count };
}
