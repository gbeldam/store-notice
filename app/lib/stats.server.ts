import db from "../db.server";

const DAY = 86_400_000;

/** Pixel health + 7-day funnel + traffic sources for the home page. */
export async function pixelOverview(shop: string, now = new Date()) {
  const since24h = new Date(now.getTime() - DAY);
  const since7d = new Date(now.getTime() - 7 * DAY);

  const [byName, lastEvent, funnelRows, sources] = await Promise.all([
    db.pixelEvent.groupBy({
      by: ["name"],
      where: { shop, occurredAt: { gte: since24h } },
      _count: { _all: true },
      orderBy: { _count: { name: "desc" } },
    }),
    db.pixelEvent.findFirst({ where: { shop }, orderBy: { receivedAt: "desc" }, select: { receivedAt: true, name: true } }),
    db.$queryRaw<{ name: string; sessions: bigint }[]>`
      SELECT name, COUNT(DISTINCT "sessionId") AS sessions
      FROM "PixelEvent"
      WHERE shop = ${shop} AND "occurredAt" >= ${since7d}
        AND name IN ('page_viewed','product_viewed','product_added_to_cart','checkout_started','checkout_completed')
      GROUP BY name`,
    db.$queryRaw<{ source: string; sessions: bigint; carts: bigint; orders: bigint; revenue: number | null }[]>`
      WITH s AS (
        SELECT "sessionId",
          COALESCE(
            NULLIF(MAX("utmSource"), ''),
            NULLIF(substring(MAX("landingReferrer") from '^https?://(?:www[.])?([^/:?#]+)'), ''),
            'direct'
          ) AS source,
          BOOL_OR(name = 'product_added_to_cart') AS carted,
          BOOL_OR(name = 'checkout_completed') AS ordered,
          SUM(CASE WHEN name = 'checkout_completed' THEN value ELSE 0 END) AS revenue
        FROM "PixelEvent"
        WHERE shop = ${shop} AND "occurredAt" >= ${since7d} AND "sessionId" IS NOT NULL
        GROUP BY "sessionId"
      )
      SELECT source, COUNT(*) AS sessions,
        COUNT(*) FILTER (WHERE carted) AS carts,
        COUNT(*) FILTER (WHERE ordered) AS orders,
        SUM(revenue)::float AS revenue
      FROM s GROUP BY source ORDER BY sessions DESC LIMIT 12`,
  ]);

  const funnelMap = new Map(funnelRows.map((r) => [r.name, Number(r.sessions)]));
  const funnel = [
    { step: "Visited", sessions: funnelMap.get("page_viewed") ?? 0 },
    { step: "Viewed a product", sessions: funnelMap.get("product_viewed") ?? 0 },
    { step: "Added to cart", sessions: funnelMap.get("product_added_to_cart") ?? 0 },
    { step: "Started checkout", sessions: funnelMap.get("checkout_started") ?? 0 },
    { step: "Ordered", sessions: funnelMap.get("checkout_completed") ?? 0 },
  ];

  return {
    last24h: byName.map((r) => ({ name: r.name, count: r._count._all })),
    total24h: byName.reduce((n, r) => n + r._count._all, 0),
    lastEventAt: lastEvent?.receivedAt?.toISOString() ?? null,
    funnel,
    sources: sources.map((s) => ({
      source: s.source,
      sessions: Number(s.sessions),
      carts: Number(s.carts),
      orders: Number(s.orders),
      revenue: s.revenue ?? 0,
    })),
  };
}
