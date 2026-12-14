import type { Fulfillment, Order } from "@prisma/client";
import db from "../db.server";
import type { NoticeItem, Severity } from "./notices";

export type { NoticeItem, Severity } from "./notices";

/**
 * Order-tracking notices. Each rule looks at the reconciled Order/Fulfillment tables and produces
 * NoticeItems with a plain-English title and a concrete next action.
 */

export type TrackingRules = {
  /** Business days a paid order can wait before it's flagged as not shipped */
  unshippedBusinessDays: number;
  /** Business days after a label is created with no carrier scan */
  noScanBusinessDays: number;
  /** Days in transit with no new tracking event */
  stalledDays: number;
  /** Days past the carrier's estimated delivery date */
  lateDays: number;
  /** Days a parcel can sit at a pickup point before it's urgent (carriers return them) */
  pickupUrgentDays: number;
  /** After this many days without movement, a parcel is "stale": weekly digest only, as a check-in */
  staleDays: number;
  /** Only look at fulfillments created within this many days */
  lookbackDays: number;
};

export const DEFAULT_RULES: TrackingRules = {
  unshippedBusinessDays: 2,
  noScanBusinessDays: 3,
  stalledDays: 5,
  lateDays: 1,
  pickupUrgentDays: 5,
  staleDays: 21,
  lookbackDays: 90,
};

export function rulesFor(shopRules: unknown): TrackingRules {
  return { ...DEFAULT_RULES, ...(shopRules && typeof shopRules === "object" ? (shopRules as Partial<TrackingRules>) : {}) };
}

const DAY = 86_400_000;
const PRE_TRANSIT = new Set([
  "", "label_printed", "label_purchased", "confirmed", "fulfilled", "marked_as_fulfilled", "submitted", "success",
]);

const daysSince = (d: Date, now: Date) => Math.floor((now.getTime() - d.getTime()) / DAY);

/** Weekdays elapsed between two dates (weekends don't count against shipping/carrier scans). */
export function businessDaysBetween(from: Date, to: Date) {
  let days = 0;
  const cur = new Date(from);
  cur.setHours(0, 0, 0, 0);
  const end = new Date(to);
  end.setHours(0, 0, 0, 0);
  while (cur < end) {
    cur.setDate(cur.getDate() + 1);
    const dow = cur.getDay();
    if (dow !== 0 && dow !== 6) days++;
  }
  return days;
}

export function adminOrderUrl(shop: string, orderId: string) {
  return `https://admin.shopify.com/store/${shop.replace(/\.myshopify\.com$/, "")}/orders/${orderId}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const carrierName = (f: Fulfillment) => f.trackingCompany || "the carrier";

export async function trackingNotices(
  shop: string,
  {
    now = new Date(),
    since,
    rules = DEFAULT_RULES,
    includeStale = false,
  }: { now?: Date; since: Date; rules?: TrackingRules; includeStale?: boolean },
): Promise<NoticeItem[]> {
  const lookback = new Date(now.getTime() - rules.lookbackDays * DAY);
  const items: NoticeItem[] = [];

  // ---- orders waiting to ship -------------------------------------------------
  const unshipped = await db.order.findMany({
    where: {
      shop,
      cancelledAt: null,
      createdAt: { gte: lookback },
      OR: [{ fulfillmentStatus: null }, { fulfillmentStatus: "partial" }],
      financialStatus: { in: ["paid", "partially_paid", "partially_refunded", "authorized"] },
    },
    orderBy: { createdAt: "asc" },
  });
  for (const o of unshipped) {
    const bd = businessDaysBetween(o.createdAt, now);
    if (bd < rules.unshippedBusinessDays) continue;
    items.push({
      ...base(shop, o),
      kind: "unshipped",
      severity: bd >= rules.unshippedBusinessDays * 2 ? "urgent" : "warning",
      title: `${o.name} hasn't shipped`,
      detail: `Paid ${plural(daysSince(o.createdAt, now), "day")} ago (${plural(bd, "business day")})${o.fulfillmentStatus === "partial" ? ", partly fulfilled" : ""}.`,
      action: "Ship it, or email the customer with an updated ship date.",
      ageDays: daysSince(o.createdAt, now),
      at: o.createdAt.toISOString(),
    });
  }

  // ---- shipments ----------------------------------------------------------------
  const fulfillments = await db.fulfillment.findMany({
    where: {
      shop,
      createdAt: { gte: lookback },
      NOT: { status: { in: ["cancelled", "error", "failure"] } },
    },
    orderBy: { createdAt: "asc" },
  });
  const orders = new Map(
    (await db.order.findMany({ where: { shop, id: { in: [...new Set(fulfillments.map((f) => f.orderId))] } } })).map((o) => [o.id, o]),
  );

  for (const f of fulfillments) {
    const order = orders.get(f.orderId);
    if (order?.cancelledAt) continue;
    const status = (f.lastEventStatus || f.shipmentStatus || "").toLowerCase();
    const b = { ...base(shop, order, f), carrier: f.trackingCompany, trackingNumber: f.trackingNumber, trackingUrl: f.trackingUrl };

    // Delivered — good news if it landed in this period, otherwise done.
    if (f.deliveredAt || status === "delivered") {
      const at = f.deliveredAt ?? f.lastEventAt ?? f.updatedAt;
      if (at >= since) {
        const transit = Math.max(0, daysSince(f.createdAt, at));
        items.push({
          ...b,
          kind: "delivered",
          severity: "good",
          title: `${b.orderName} delivered`,
          detail: `Arrived ${plural(transit, "day")} after shipping${f.trackingCompany ? ` with ${f.trackingCompany}` : ""}.`,
          action: "Good moment to ask for a review.",
          at: at.toISOString(),
        });
      }
      continue;
    }

    if (!f.trackingNumber) {
      // Can't follow it — only mention once it's old enough that you'd expect it to have arrived.
      const age = daysSince(f.createdAt, now);
      if (age >= rules.stalledDays + rules.noScanBusinessDays && age <= rules.stalledDays + rules.noScanBusinessDays + 1) {
        items.push({
          ...b,
          kind: "no_tracking",
          severity: "info",
          title: `${b.orderName} has no tracking`,
          detail: `Marked fulfilled ${plural(age, "day")} ago without a tracking number, so we can't confirm delivery.`,
          action: "Add tracking if you have it.",
          ageDays: age,
        });
      }
      continue;
    }

    const lastMove = f.lastEventAt ?? f.inTransitAt ?? f.createdAt;
    const sinceMove = daysSince(lastMove, now);

    if (status === "failure" || status === "not_delivered") {
      items.push({
        ...b,
        kind: "failed",
        severity: "urgent",
        title: `${b.orderName}: delivery failed`,
        detail: `${carrierName(f)} reported a failed delivery${f.lastEventMessage ? `: “${f.lastEventMessage}”` : ""}.`,
        action: "Contact the customer to confirm their address, and the carrier to redeliver or return.",
        ageDays: sinceMove,
        at: lastMove.toISOString(),
      });
      continue;
    }

    if (status === "attempted_delivery") {
      items.push({
        ...b,
        kind: "attempted",
        severity: "warning",
        title: `${b.orderName}: delivery attempted`,
        detail: `${carrierName(f)} tried to deliver ${sinceMove === 0 ? "today" : `${plural(sinceMove, "day")} ago`} but nobody was home.`,
        action: "Let the customer know so they can collect it or rebook.",
        ageDays: sinceMove,
        at: lastMove.toISOString(),
      });
      continue;
    }

    if (status === "ready_for_pickup") {
      const urgent = sinceMove >= rules.pickupUrgentDays;
      items.push({
        ...b,
        kind: "pickup_waiting",
        severity: urgent ? "urgent" : "warning",
        title: `${b.orderName} waiting for pickup`,
        detail: `At a pickup point for ${plural(sinceMove, "day")}${urgent ? " — carriers usually return unclaimed parcels after 10–15 days" : ""}.`,
        action: "Remind the customer to collect it.",
        ageDays: sinceMove,
        at: lastMove.toISOString(),
      });
      continue;
    }

    if (status === "out_for_delivery") {
      if (sinceMove <= 1) {
        items.push({
          ...b,
          kind: "out_for_delivery",
          severity: "info",
          title: `${b.orderName} out for delivery`,
          detail: `With ${carrierName(f)} for delivery today.`,
          at: lastMove.toISOString(),
        });
        continue;
      }
    }

    // Label made but the carrier never scanned it.
    if (!f.inTransitAt && PRE_TRANSIT.has(status)) {
      const bd = businessDaysBetween(f.createdAt, now);
      if (bd >= rules.noScanBusinessDays) {
        items.push({
          ...b,
          kind: "no_scan",
          severity: bd >= rules.noScanBusinessDays * 2 ? "urgent" : "warning",
          title: `${b.orderName} never scanned by ${carrierName(f)}`,
          detail: `Label created ${plural(daysSince(f.createdAt, now), "day")} ago (${plural(bd, "business day")}) with no carrier scan.`,
          action: "Check it was dropped off. If it was, open a trace with the carrier using the receipt.",
          ageDays: daysSince(f.createdAt, now),
          at: f.createdAt.toISOString(),
        });
      }
      continue;
    }

    // Long silence: probably delivered without a final scan, or lost. Don't nag daily.
    if (sinceMove >= rules.staleDays && f.inTransitAt) {
      if (includeStale) {
        items.push({
          ...b,
          kind: "stalled",
          severity: "info",
          title: `${b.orderName}: no tracking update in ${plural(sinceMove, "day")}`,
          detail: `Last update from ${carrierName(f)}: ${f.lastEventMessage || status.replace(/_/g, " ")}. It may have arrived without a final scan.`,
          action: "Check with the customer that it arrived.",
          ageDays: sinceMove,
          at: lastMove.toISOString(),
        });
      }
      continue;
    }

    // Past the carrier's estimate.
    if (f.estimatedDeliveryAt && daysSince(f.estimatedDeliveryAt, now) >= rules.lateDays) {
      const late = daysSince(f.estimatedDeliveryAt, now);
      items.push({
        ...b,
        kind: "late",
        severity: late >= rules.stalledDays ? "urgent" : "warning",
        title: `${b.orderName} is ${plural(late, "day")} late`,
        detail: `${carrierName(f)} expected it ${f.estimatedDeliveryAt.toDateString()}. Last update ${sinceMove === 0 ? "today" : `${plural(sinceMove, "day")} ago`}.`,
        action: "Give the customer a heads-up before they ask.",
        ageDays: late,
        at: f.estimatedDeliveryAt.toISOString(),
      });
      continue;
    }

    // In transit but tracking has gone quiet.
    if (sinceMove >= rules.stalledDays) {
      items.push({
        ...b,
        kind: "stalled",
        severity: sinceMove >= rules.stalledDays * 2 ? "urgent" : "warning",
        title: `${b.orderName} hasn't moved in ${plural(sinceMove, "day")}`,
        detail: `Last tracking update from ${carrierName(f)}: ${f.lastEventMessage || status.replace(/_/g, " ") || "in transit"}.`,
        action: "Open a trace with the carrier, and let the customer know you're on it.",
        ageDays: sinceMove,
        at: lastMove.toISOString(),
      });
    }
  }

  const rank: Record<Severity, number> = { urgent: 0, warning: 1, info: 2, good: 3 };
  return items.sort((a, b) => rank[a.severity] - rank[b.severity] || (b.ageDays ?? 0) - (a.ageDays ?? 0));
}

function base(shop: string, order?: Order | null, f?: Fulfillment) {
  const orderId = order?.id ?? f?.orderId ?? "";
  return {
    orderId,
    orderName: order?.name ?? f?.orderName ?? `Order ${orderId}`,
    customerName: order?.customerName,
    adminUrl: adminOrderUrl(shop, orderId),
  };
}

/** Shipping performance for the period — the "how are we doing" line in weekly digests. */
export async function shippingStats(shop: string, since: Date, until: Date) {
  const shipped = await db.fulfillment.findMany({
    where: { shop, createdAt: { gte: since, lt: until }, NOT: { status: { in: ["cancelled", "error", "failure"] } } },
    select: { orderId: true, createdAt: true },
  });
  const delivered = await db.fulfillment.findMany({
    where: { shop, deliveredAt: { gte: since, lt: until } },
    select: { createdAt: true, deliveredAt: true },
  });
  const orders = await db.order.findMany({
    where: { shop, id: { in: shipped.map((s) => s.orderId) } },
    select: { id: true, createdAt: true },
  });
  const created = new Map(orders.map((o) => [o.id, o.createdAt]));
  const shipDays = shipped
    .map((s) => (created.get(s.orderId) ? (s.createdAt.getTime() - created.get(s.orderId)!.getTime()) / DAY : null))
    .filter((n): n is number => n !== null && n >= 0);
  const transitDays = delivered.map((d) => (d.deliveredAt!.getTime() - d.createdAt.getTime()) / DAY).filter((n) => n >= 0);
  const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
  return { shipped: shipped.length, delivered: delivered.length, avgDaysToShip: avg(shipDays), avgDaysInTransit: avg(transitDays) };
}

export type OrderStage = "ordered" | "shipped" | "inTransit" | "delivered";

// Where each order placed in the window is now: not shipped yet, shipped
// (label made, no carrier scan), in transit, or delivered. An order with
// several shipments counts at its least advanced one.
/**
 * Orders for the tracker. Orders placed since `since`, minus orders the merchant hid, minus
 * shipped orders with no tracking number (those surface as a no_tracking notice instead).
 * Delivered orders only count if they were delivered on or after `deliveredSince`.
 */
export async function orderProgress(
  shop: string,
  since: Date,
  until: Date,
  { deliveredSince, hidden = new Set<string>() }: { deliveredSince?: Date; hidden?: Set<string> } = {},
) {
  const all = await db.order.findMany({
    where: { shop, createdAt: { gte: since, lt: until }, cancelledAt: null },
    select: { id: true, name: true, createdAt: true, customerName: true, totalPrice: true, currency: true, itemCount: true },
    orderBy: { createdAt: "desc" },
  });
  const orders = all.filter((o) => !hidden.has(o.id));
  const fulfillments = await db.fulfillment.findMany({
    where: {
      shop,
      orderId: { in: orders.map((o) => o.id) },
      NOT: { status: { in: ["cancelled", "error", "failure"] } },
    },
    select: { orderId: true, createdAt: true, shipmentStatus: true, inTransitAt: true, deliveredAt: true, trackingCompany: true, trackingNumber: true, trackingUrl: true },
  });
  const rank: Record<OrderStage, number> = { ordered: 0, shipped: 1, inTransit: 2, delivered: 3 };
  const stageOf = (f: (typeof fulfillments)[number]): OrderStage =>
    f.deliveredAt || f.shipmentStatus === "delivered"
      ? "delivered"
      : f.inTransitAt || ["in_transit", "out_for_delivery", "attempted_delivery", "ready_for_pickup"].includes(f.shipmentStatus ?? "")
        ? "inTransit"
        : "shipped";
  const byOrder = new Map<string, { stage: OrderStage; f: (typeof fulfillments)[number] }>();
  const tracked = new Set(fulfillments.filter((f) => f.trackingNumber).map((f) => f.orderId));
  for (const f of fulfillments) {
    if (!f.trackingNumber) continue;
    const s = stageOf(f);
    const cur = byOrder.get(f.orderId);
    if (!cur || rank[s] < rank[cur.stage]) byOrder.set(f.orderId, { stage: s, f });
  }
  const counts: Record<OrderStage, number> = { ordered: 0, shipped: 0, inTransit: 0, delivered: 0 };
  const shippedIds = new Set(fulfillments.map((f) => f.orderId));
  const list = orders.flatMap((o) => {
    // Shipped without any tracking number: left out of the tracker.
    if (shippedIds.has(o.id) && !tracked.has(o.id)) return [];
    const hit = byOrder.get(o.id);
    const stage = hit?.stage ?? "ordered";
    if (stage === "delivered" && deliveredSince && (!hit?.f.deliveredAt || hit.f.deliveredAt < deliveredSince)) return [];
    counts[stage] += 1;
    return [{
      id: o.id,
      name: o.name,
      stage,
      createdAt: o.createdAt.toISOString(),
      customerName: o.customerName,
      total: o.totalPrice ? Number(o.totalPrice) : null,
      currency: o.currency,
      itemCount: o.itemCount,
      carrier: hit?.f.trackingCompany ?? null,
      trackingNumber: hit?.f.trackingNumber ?? null,
      trackingUrl: hit?.f.trackingUrl ?? null,
      shippedAt: hit?.f.createdAt.toISOString() ?? null,
      deliveredAt: hit?.f.deliveredAt?.toISOString() ?? null,
      adminUrl: adminOrderUrl(shop, o.id),
    }];
  });
  return { total: list.length, counts, orders: list };
}

/**
 * Daily values for the metric sparklines: one bucket per day from `since`
 * for `days` days. Same definitions as shippingStats, bucketed by the day the
 * shipment was created (shipped / days to ship) or delivered (delivered /
 * days in transit). Days with no data are null for the averages.
 */
export async function shippingDaily(shop: string, since: Date, days: number) {
  const until = new Date(since.getTime() + days * DAY);
  const [shipped, delivered] = await Promise.all([
    db.fulfillment.findMany({
      where: { shop, createdAt: { gte: since, lt: until }, NOT: { status: { in: ["cancelled", "error", "failure"] } } },
      select: { orderId: true, createdAt: true },
    }),
    db.fulfillment.findMany({
      where: { shop, deliveredAt: { gte: since, lt: until } },
      select: { createdAt: true, deliveredAt: true },
    }),
  ]);
  const orders = await db.order.findMany({
    where: { shop, id: { in: shipped.map((s) => s.orderId) } },
    select: { id: true, createdAt: true },
  });
  const created = new Map(orders.map((o) => [o.id, o.createdAt]));
  const bucket = (d: Date) => Math.min(days - 1, Math.max(0, Math.floor((d.getTime() - since.getTime()) / DAY)));
  const shippedN = Array<number>(days).fill(0);
  const deliveredN = Array<number>(days).fill(0);
  const ship: number[][] = Array.from({ length: days }, () => []);
  const transit: number[][] = Array.from({ length: days }, () => []);
  for (const s of shipped) {
    const b = bucket(s.createdAt);
    shippedN[b] += 1;
    const c = created.get(s.orderId);
    if (c) {
      const v = (s.createdAt.getTime() - c.getTime()) / DAY;
      if (v >= 0) ship[b].push(v);
    }
  }
  for (const d of delivered) {
    const b = bucket(d.deliveredAt!);
    deliveredN[b] += 1;
    const v = (d.deliveredAt!.getTime() - d.createdAt.getTime()) / DAY;
    if (v >= 0) transit[b].push(v);
  }
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return {
    shipped: shippedN,
    delivered: deliveredN,
    avgDaysToShip: ship.map(avg),
    avgDaysInTransit: transit.map(avg),
  };
}

/** Stable id for a notice, used to remember dismissals. */
export const noticeKey = (n: { kind: string; orderId: string; trackingNumber?: string | null }) =>
  `${n.kind}:${n.orderId}:${n.trackingNumber ?? ""}`;

/**
 * Alerts for the tracker banners and the Alerts page: every notice from the lookback window
 * (good news left out), minus orders the merchant hid. `dismissed` marks ones they closed.
 */
export async function trackerAlerts(shop: string, { now = new Date(), rules = DEFAULT_RULES }: { now?: Date; rules?: TrackingRules } = {}) {
  const [notices, hidden, dismissed] = await Promise.all([
    trackingNotices(shop, { now, since: new Date(now.getTime() - rules.lookbackDays * DAY), rules }),
    db.hiddenOrder.findMany({ where: { shop }, select: { orderId: true } }),
    db.dismissedNotice.findMany({ where: { shop }, select: { key: true, dismissedAt: true } }),
  ]);
  const hiddenIds = new Set(hidden.map((h) => h.orderId));
  const dismissedAt = new Map(dismissed.map((d) => [d.key, d.dismissedAt]));
  const rank = { urgent: 0, warning: 1, info: 2, good: 3 } as const;
  const alerts = notices
    .filter((n) => n.severity !== "good" && !hiddenIds.has(n.orderId))
    .map((n) => {
      const key = noticeKey(n);
      return { ...n, key, dismissedAt: dismissedAt.get(key)?.toISOString() ?? null };
    })
    .sort((a, b) => rank[a.severity] - rank[b.severity] || (b.ageDays ?? 0) - (a.ageDays ?? 0));
  return { alerts, hiddenIds };
}
