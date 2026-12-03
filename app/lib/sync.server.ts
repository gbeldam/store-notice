import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { Prisma } from "@prisma/client";
import db from "../db.server";
import { refreshFulfillmentFromEvents, upsertOrder } from "./webhooks.server";

/**
 * Pull recent orders (with fulfillments + carrier tracking events) and abandoned checkouts from the
 * Admin API. Runs on install (backfill) and before each digest, so anything a webhook missed is
 * reconciled. Shopify only exposes the last 60 days of orders without read_all_orders.
 */

const ORDERS_QUERY = `#graphql
  query StorePulseOrders($cursor: String, $query: String) {
    orders(first: 50, after: $cursor, query: $query, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes {
        legacyResourceId
        name
        createdAt
        updatedAt
        processedAt
        cancelledAt
        closedAt
        displayFinancialStatus
        displayFulfillmentStatus
        totalPriceSet { shopMoney { amount currencyCode } }
        email
        sourceName
        customer { legacyResourceId firstName lastName }
        shippingAddress { countryCodeV2 firstName lastName }
        currentSubtotalLineItemsQuantity
        customerJourneySummary {
          daysToConversion
          momentsCount { count }
          firstVisit { landingPage referrerUrl source sourceType utmParameters { source medium campaign content term } }
          lastVisit { landingPage referrerUrl source sourceType utmParameters { source medium campaign content term } }
        }
        fulfillments(first: 10) {
          legacyResourceId
          name
          status
          displayStatus
          createdAt
          updatedAt
          inTransitAt
          deliveredAt
          estimatedDeliveryAt
          trackingInfo(first: 1) { company number url }
          events(first: 50, sortKey: HAPPENED_AT) {
            nodes { id status message happenedAt city province country estimatedDeliveryAt }
          }
        }
      }
    }
  }`;

const ABANDONED_QUERY = `#graphql
  query StorePulseAbandoned($cursor: String) {
    abandonedCheckouts(first: 50, after: $cursor, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        name
        createdAt
        updatedAt
        completedAt
        abandonedCheckoutUrl
        totalPriceSet { shopMoney { amount currencyCode } }
        customer { legacyResourceId firstName lastName defaultEmailAddress { emailAddress } }
        lineItems(first: 20) { nodes { title quantity } }
      }
    }
  }`;

const SHOP_QUERY = `#graphql
  query StorePulseShop { shop { name currencyCode ianaTimezone email myshopifyDomain } }`;

const FULFILLMENT_STATUS: Record<string, string | null> = {
  UNFULFILLED: null,
  FULFILLED: "fulfilled",
  PARTIALLY_FULFILLED: "partial",
  RESTOCKED: "restocked",
  SCHEDULED: null,
  ON_HOLD: null,
  IN_PROGRESS: null,
  PENDING_FULFILLMENT: null,
  OPEN: null,
  REQUEST_DECLINED: null,
};

async function gql(admin: AdminApiContext, query: string, variables?: Record<string, unknown>) {
  const res = await admin.graphql(query, { variables });
  const json: any = await res.json();
  if (json.errors?.length) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

export async function syncShopInfo(admin: AdminApiContext, shop: string) {
  const data = await gql(admin, SHOP_QUERY);
  const s = data?.shop;
  await db.shop.upsert({
    where: { domain: shop },
    create: { domain: shop, name: s?.name, currency: s?.currencyCode, timezone: s?.ianaTimezone, digestEmail: s?.email },
    update: { name: s?.name, currency: s?.currencyCode, timezone: s?.ianaTimezone, uninstalledAt: null },
  });
}

export async function syncOrders(admin: AdminApiContext, shop: string, { days = 60 }: { days?: number } = {}) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  let cursor: string | null = null;
  let count = 0;

  do {
    const data: any = await gql(admin, ORDERS_QUERY, { cursor, query: `updated_at:>='${since}'` });
    const page = data?.orders;
    for (const o of page?.nodes ?? []) {
      await saveOrder(shop, o);
      count++;
    }
    cursor = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);

  return count;
}

async function saveOrder(shop: string, o: any) {
  const journey = o.customerJourneySummary;
  // Reuse the webhook normaliser by shaping the GraphQL order like the REST payload.
  await upsertOrder(shop, {
    id: o.legacyResourceId,
    name: o.name,
    created_at: o.createdAt,
    updated_at: o.updatedAt,
    processed_at: o.processedAt,
    cancelled_at: o.cancelledAt,
    closed_at: o.closedAt,
    financial_status: o.displayFinancialStatus?.toLowerCase(),
    fulfillment_status: FULFILLMENT_STATUS[o.displayFulfillmentStatus] ?? null,
    total_price: o.totalPriceSet?.shopMoney?.amount,
    currency: o.totalPriceSet?.shopMoney?.currencyCode,
    email: o.email,
    source_name: o.sourceName,
    landing_site: journey?.firstVisit?.landingPage ?? null,
    referring_site: journey?.firstVisit?.referrerUrl ?? null,
    customer: o.customer ? { id: o.customer.legacyResourceId, first_name: o.customer.firstName, last_name: o.customer.lastName } : null,
    shipping_address: o.shippingAddress
      ? { country_code: o.shippingAddress.countryCodeV2, first_name: o.shippingAddress.firstName, last_name: o.shippingAddress.lastName }
      : null,
    line_items: [{ quantity: o.currentSubtotalLineItemsQuantity ?? 0 }],
    customer_journey: journey,
  });

  for (const f of o.fulfillments ?? []) {
    const fulfillmentId = String(f.legacyResourceId);
    const tracking = f.trackingInfo?.[0];
    const data = {
      shop,
      orderId: String(o.legacyResourceId),
      orderName: o.name,
      status: f.status?.toLowerCase() ?? null,
      displayStatus: f.displayStatus ?? null,
      trackingCompany: tracking?.company ?? null,
      trackingNumber: tracking?.number ?? null,
      trackingUrl: tracking?.url ?? null,
      createdAt: new Date(f.createdAt),
      updatedAt: new Date(f.updatedAt),
      inTransitAt: f.inTransitAt ? new Date(f.inTransitAt) : null,
      deliveredAt: f.deliveredAt ? new Date(f.deliveredAt) : null,
      estimatedDeliveryAt: f.estimatedDeliveryAt ? new Date(f.estimatedDeliveryAt) : null,
      shipmentStatus: f.displayStatus?.toLowerCase() ?? null,
    };
    await db.fulfillment.upsert({ where: { id: fulfillmentId }, create: { id: fulfillmentId, ...data }, update: data });

    const events = f.events?.nodes ?? [];
    for (const e of events) {
      const eventId = String(e.id).split("/").pop()!;
      const row = {
        shop,
        fulfillmentId,
        orderId: String(o.legacyResourceId),
        status: String(e.status).toLowerCase(),
        message: e.message ?? null,
        happenedAt: new Date(e.happenedAt),
        city: e.city ?? null,
        province: e.province ?? null,
        country: e.country ?? null,
        estimatedDeliveryAt: e.estimatedDeliveryAt ? new Date(e.estimatedDeliveryAt) : null,
      };
      await db.fulfillmentEvent.upsert({ where: { id: eventId }, create: { id: eventId, ...row }, update: row });
    }
    if (events.length) await refreshFulfillmentFromEvents(fulfillmentId);
  }
}

export async function syncAbandonedCheckouts(admin: AdminApiContext, shop: string, { days = 30 }: { days?: number } = {}) {
  const cutoff = Date.now() - days * 86_400_000;
  let cursor: string | null = null;
  let count = 0;

  outer: do {
    const data: any = await gql(admin, ABANDONED_QUERY, { cursor });
    const page = data?.abandonedCheckouts;
    for (const c of page?.nodes ?? []) {
      if (new Date(c.createdAt).getTime() < cutoff) break outer;
      const checkoutId = String(c.id).split("/").pop()!;
      const existing = await db.checkout.findFirst({ where: { shop, checkoutId }, select: { token: true } });
      const row = {
        shop,
        checkoutId,
        createdAt: new Date(c.createdAt),
        updatedAt: new Date(c.updatedAt),
        completedAt: c.completedAt ? new Date(c.completedAt) : null,
        email: c.customer?.defaultEmailAddress?.emailAddress ?? undefined,
        customerId: c.customer?.legacyResourceId ? String(c.customer.legacyResourceId) : undefined,
        customerName: [c.customer?.firstName, c.customer?.lastName].filter(Boolean).join(" ") || undefined,
        totalPrice: c.totalPriceSet?.shopMoney?.amount ? new Prisma.Decimal(c.totalPriceSet.shopMoney.amount) : undefined,
        currency: c.totalPriceSet?.shopMoney?.currencyCode ?? undefined,
        itemCount: (c.lineItems?.nodes ?? []).reduce((n: number, li: any) => n + (li.quantity || 0), 0),
        abandonedCheckoutUrl: c.abandonedCheckoutUrl ?? undefined,
      };
      if (existing) await db.checkout.update({ where: { token: existing.token }, data: row });
      else await db.checkout.create({ data: { token: `ac-${checkoutId}`, ...row, raw: c } });
      count++;
    }
    cursor = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);

  return count;
}

/** Everything a digest needs, freshly reconciled. */
export async function syncAll(admin: AdminApiContext, shop: string, opts: { days?: number } = {}) {
  await syncShopInfo(admin, shop);
  const orders = await syncOrders(admin, shop, opts);
  let checkouts = 0;
  try {
    checkouts = await syncAbandonedCheckouts(admin, shop);
  } catch (error) {
    console.error(`[sync] abandoned checkouts for ${shop} failed`, error);
  }
  await db.shop.update({ where: { domain: shop }, data: { lastSyncedAt: new Date() } });
  return { orders, checkouts };
}
