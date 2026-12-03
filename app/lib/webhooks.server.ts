import { Prisma } from "@prisma/client";
import db from "../db.server";

/** ORDERS_PARTIALLY_FULFILLED -> orders/partially_fulfilled */
const RESOURCES = ["fulfillment_events", "fulfillments", "checkouts", "refunds", "orders", "app"];
export function normaliseTopic(topic: string) {
  const t = topic.toLowerCase();
  if (t.includes("/")) return t;
  for (const r of RESOURCES) if (t.startsWith(`${r}_`)) return `${r}/${t.slice(r.length + 1)}`;
  return t;
}

const id = (v: unknown) => (v === null || v === undefined || v === "" ? undefined : String(v).split("/").pop());
const date = (v: unknown) => {
  if (!v) return undefined;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? undefined : d;
};
const dec = (v: unknown) => {
  const n = Number(v);
  return v === null || v === undefined || v === "" || !Number.isFinite(n) ? undefined : new Prisma.Decimal(n.toFixed(2));
};
const fullName = (c: any) => [c?.first_name, c?.last_name].filter(Boolean).join(" ") || undefined;

export async function logWebhook(shop: string, topic: string, webhookId: string | undefined, payload: any) {
  const key = webhookId || `${topic}:${payload?.id ?? ""}:${payload?.updated_at ?? Date.now()}`;
  try {
    await db.webhookEvent.create({
      data: { id: `${shop}:${key}`, shop, topic, resourceId: id(payload?.id), payload: payload ?? {} },
    });
    return true;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return false; // duplicate delivery
    throw error;
  }
}

export async function handleStoreWebhook(shop: string, topic: string, payload: any) {
  if (topic.startsWith("orders/")) return upsertOrder(shop, payload);
  if (topic.startsWith("fulfillments/")) return upsertFulfillment(shop, payload);
  if (topic === "fulfillment_events/create") return upsertFulfillmentEvent(shop, payload);
  if (topic === "fulfillment_events/delete") {
    const eventId = id(payload?.id);
    if (eventId) await db.fulfillmentEvent.deleteMany({ where: { id: eventId, shop } });
    return;
  }
  if (topic === "checkouts/create" || topic === "checkouts/update") return upsertCheckout(shop, payload);
  if (topic === "checkouts/delete") {
    const token = payload?.token ? String(payload.token) : undefined;
    if (token) await db.checkout.deleteMany({ where: { token, shop } });
    return;
  }
  // refunds/create etc: raw log only for now
}

export async function upsertOrder(shop: string, o: any) {
  const orderId = id(o?.id);
  if (!orderId) return;
  const customer = o.customer ?? {};
  const data = {
    shop,
    name: String(o.name ?? `#${o.order_number ?? orderId}`),
    createdAt: date(o.created_at) ?? new Date(),
    updatedAt: date(o.updated_at) ?? new Date(),
    processedAt: date(o.processed_at) ?? null,
    cancelledAt: date(o.cancelled_at) ?? null,
    closedAt: date(o.closed_at) ?? null,
    financialStatus: o.financial_status ?? null,
    fulfillmentStatus: o.fulfillment_status ?? null,
    totalPrice: dec(o.total_price) ?? null,
    currency: o.currency ?? null,
    customerId: id(customer.id) ?? null,
    customerName: fullName(customer) ?? fullName(o.shipping_address) ?? null,
    email: o.email || o.contact_email || null,
    sourceName: o.source_name ?? null,
    landingSite: o.landing_site ?? null,
    referringSite: o.referring_site ?? null,
    checkoutToken: o.checkout_token ?? null,
    cartToken: o.cart_token ?? null,
    itemCount: Array.isArray(o.line_items) ? o.line_items.reduce((n: number, li: any) => n + (li?.quantity || 0), 0) : null,
    shippingCountry: o.shipping_address?.country_code ?? null,
    raw: o,
  };
  await db.order.upsert({ where: { id: orderId }, create: { id: orderId, ...data }, update: data });

  if (Array.isArray(o.fulfillments)) {
    for (const f of o.fulfillments) await upsertFulfillment(shop, { ...f, order_id: f.order_id ?? o.id }, String(o.name ?? ""));
  }
}

export async function upsertFulfillment(shop: string, f: any, orderName?: string) {
  const fulfillmentId = id(f?.id);
  const orderId = id(f?.order_id);
  if (!fulfillmentId || !orderId) return;
  const shipmentStatus = f.shipment_status ?? null;
  const data = {
    shop,
    orderId,
    orderName: orderName || (typeof f.name === "string" ? f.name.split(".")[0] : null),
    status: f.status ?? null,
    shipmentStatus,
    trackingCompany: f.tracking_company ?? null,
    trackingNumber: f.tracking_number ?? (Array.isArray(f.tracking_numbers) ? f.tracking_numbers[0] : null) ?? null,
    trackingUrl: f.tracking_url ?? (Array.isArray(f.tracking_urls) ? f.tracking_urls[0] : null) ?? null,
    createdAt: date(f.created_at) ?? new Date(),
    updatedAt: date(f.updated_at) ?? new Date(),
  };
  const existing = await db.fulfillment.findUnique({ where: { id: fulfillmentId }, select: { deliveredAt: true, inTransitAt: true } });
  const now = new Date();
  await db.fulfillment.upsert({
    where: { id: fulfillmentId },
    create: {
      id: fulfillmentId,
      ...data,
      deliveredAt: shipmentStatus === "delivered" ? data.updatedAt : null,
      inTransitAt: shipmentStatus === "in_transit" ? data.updatedAt : null,
    },
    update: {
      ...data,
      deliveredAt: existing?.deliveredAt ?? (shipmentStatus === "delivered" ? data.updatedAt ?? now : null),
      inTransitAt: existing?.inTransitAt ?? (shipmentStatus === "in_transit" ? data.updatedAt ?? now : null),
    },
  });
}

export async function upsertFulfillmentEvent(shop: string, e: any) {
  const eventId = id(e?.id);
  const fulfillmentId = id(e?.fulfillment_id);
  if (!eventId || !fulfillmentId) return;
  const happenedAt = date(e.happened_at) ?? date(e.created_at) ?? new Date();
  const status = String(e.status ?? "unknown");

  // The event can arrive before the fulfillment webhook — make sure a row exists.
  await db.fulfillment.upsert({
    where: { id: fulfillmentId },
    create: { id: fulfillmentId, shop, orderId: id(e.order_id) ?? "", createdAt: happenedAt, updatedAt: happenedAt },
    update: {},
  });

  const data = {
    shop,
    fulfillmentId,
    orderId: id(e.order_id) ?? null,
    status,
    message: e.message ?? null,
    happenedAt,
    city: e.city ?? null,
    province: e.province ?? null,
    country: e.country ?? null,
    estimatedDeliveryAt: date(e.estimated_delivery_at) ?? null,
  };
  await db.fulfillmentEvent.upsert({ where: { id: eventId }, create: { id: eventId, ...data }, update: data });
  await refreshFulfillmentFromEvents(fulfillmentId);
}

/** Recompute a fulfillment's latest status from its event history. */
export async function refreshFulfillmentFromEvents(fulfillmentId: string) {
  const events = await db.fulfillmentEvent.findMany({ where: { fulfillmentId }, orderBy: { happenedAt: "asc" } });
  if (!events.length) return;
  const last = events[events.length - 1];
  const firstTransit = events.find((e) => e.status !== "label_printed" && e.status !== "label_purchased" && e.status !== "confirmed");
  const delivered = events.find((e) => e.status === "delivered");
  const eta = [...events].reverse().find((e) => e.estimatedDeliveryAt)?.estimatedDeliveryAt ?? null;
  await db.fulfillment.update({
    where: { id: fulfillmentId },
    data: {
      shipmentStatus: last.status,
      lastEventStatus: last.status,
      lastEventAt: last.happenedAt,
      lastEventMessage: last.message,
      inTransitAt: firstTransit?.happenedAt ?? undefined,
      deliveredAt: delivered?.happenedAt ?? undefined,
      estimatedDeliveryAt: eta ?? undefined,
    },
  });
}

export async function upsertCheckout(shop: string, c: any) {
  const token = c?.token ? String(c.token) : undefined;
  if (!token) return;
  const data = {
    shop,
    checkoutId: id(c.id) ?? null,
    cartToken: c.cart_token ?? null,
    createdAt: date(c.created_at) ?? new Date(),
    updatedAt: date(c.updated_at) ?? new Date(),
    completedAt: date(c.completed_at) ?? null,
    email: c.email || null,
    customerId: id(c.customer?.id) ?? null,
    customerName: fullName(c.customer) ?? fullName(c.shipping_address) ?? fullName(c.billing_address) ?? null,
    totalPrice: dec(c.total_price) ?? null,
    currency: c.presentment_currency ?? c.currency ?? null,
    itemCount: Array.isArray(c.line_items) ? c.line_items.reduce((n: number, li: any) => n + (li?.quantity || 0), 0) : null,
    abandonedCheckoutUrl: c.abandoned_checkout_url ?? null,
    raw: c,
  };
  await db.checkout.upsert({ where: { token }, create: { token, ...data }, update: data });
}

// ---- privacy compliance -------------------------------------------------

export async function redactCustomer(shop: string, payload: any) {
  const customerId = id(payload?.customer?.id);
  const email = payload?.customer?.email as string | undefined;
  const orderIds: string[] = (payload?.orders_to_redact ?? []).map((o: unknown) => String(o));

  if (customerId) await db.pixelEvent.deleteMany({ where: { shop, customerId } });
  if (orderIds.length) await db.webhookEvent.deleteMany({ where: { shop, resourceId: { in: orderIds } } });
  const orderWhere: Prisma.OrderWhereInput = {
    shop,
    OR: [
      ...(orderIds.length ? [{ id: { in: orderIds } }] : []),
      ...(customerId ? [{ customerId }] : []),
      ...(email ? [{ email }] : []),
    ],
  };
  if ((orderWhere.OR as unknown[]).length) {
    await db.order.updateMany({ where: orderWhere, data: { email: null, customerName: null, customerId: null, raw: Prisma.JsonNull } });
  }
  if (customerId || email) {
    await db.checkout.updateMany({
      where: { shop, OR: [...(customerId ? [{ customerId }] : []), ...(email ? [{ email }] : [])] },
      data: { email: null, customerName: null, customerId: null, raw: Prisma.JsonNull },
    });
  }
}

export async function redactShop(shop: string) {
  await db.$transaction([
    db.pixelEvent.deleteMany({ where: { shop } }),
    db.webhookEvent.deleteMany({ where: { shop } }),
    db.fulfillmentEvent.deleteMany({ where: { shop } }),
    db.fulfillment.deleteMany({ where: { shop } }),
    db.order.deleteMany({ where: { shop } }),
    db.checkout.deleteMany({ where: { shop } }),
    db.digest.deleteMany({ where: { shop } }),
    db.session.deleteMany({ where: { shop } }),
    db.shop.deleteMany({ where: { domain: shop } }),
  ]);
}
