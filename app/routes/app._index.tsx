import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { ensurePixel } from "../lib/pixel.server";
import { syncAll, syncShopInfo } from "../lib/sync.server";
import { pixelOverview } from "../lib/stats.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;

  let shopRow = await db.shop.findUnique({ where: { domain: shop } });
  if (!shopRow || !shopRow.pixelId) {
    // Covers installs where setup failed (e.g. IP allowlist) or predates the afterAuth hook.
    try {
      await syncShopInfo(admin, shop);
      await ensurePixel(admin, shop);
    } catch (error) {
      console.error(`[app] setup for ${shop} failed`, error);
    }
    shopRow = await db.shop.findUnique({ where: { domain: shop } });
  }

  // First visit after install: run the 60-day backfill here if the background one didn't finish.
  if (shopRow && !shopRow.lastSyncedAt) {
    try {
      await syncAll(admin, shop, { days: 60 });
      shopRow = await db.shop.findUnique({ where: { domain: shop } });
    } catch (error) {
      console.error(`[sync] first backfill for ${shop} failed`, error);
    }
  }

  const [overview, orderCount, latestDigest] = await Promise.all([
    pixelOverview(shop),
    db.order.count({ where: { shop } }),
    db.digest.findFirst({ where: { shop }, orderBy: { generatedAt: "desc" } }),
  ]);

  return {
    shop: {
      name: shopRow?.name ?? shop,
      pixelId: shopRow?.pixelId ?? null,
      digestEmail: shopRow?.digestEmail ?? "",
      digestEnabled: shopRow?.digestEnabled ?? true,
      lastSyncedAt: shopRow?.lastSyncedAt?.toISOString() ?? null,
      currency: shopRow?.currency ?? "USD",
    },
    overview,
    orderCount,
    latestDigest: latestDigest
      ? { summary: latestDigest.summary, generatedAt: latestDigest.generatedAt.toISOString(), sentAt: latestDigest.sentAt?.toISOString() ?? null }
      : null,
    emailConfigured: Boolean(process.env.RESEND_API_KEY && process.env.DIGEST_FROM),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "settings") {
    const email = String(form.get("digestEmail") || "").trim();
    await db.shop.update({
      where: { domain: shop },
      data: { digestEmail: email || null, digestEnabled: form.get("digestEnabled") === "on" },
    });
    return { ok: true, message: "Settings saved" };
  }

  if (intent === "sync") {
    const result = await syncAll(admin, shop, { days: 60 });
    return { ok: true, message: `Synced ${result.orders} orders, ${result.checkouts} abandoned checkouts` };
  }

  if (intent === "pixel") {
    const id = await ensurePixel(admin, shop);
    return { ok: Boolean(id), message: id ? "Pixel connected" : "Couldn't connect the pixel — check the server log" };
  }

  return { ok: false, message: "Unknown action" };
};

const timeAgo = (iso: string | null) => {
  if (!iso) return "never";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");

export default function Index() {
  const { shop, overview, orderCount, latestDigest, emailConfigured } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.data?.message) shopify.toast.show(fetcher.data.message, { isError: !fetcher.data.ok });
  }, [fetcher.data, shopify]);

  const money = (n: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: shop.currency }).format(n);
  const receiving = overview.lastEventAt && Date.now() - new Date(overview.lastEventAt).getTime() < 6 * 3600_000;
  const visited = overview.funnel[0].sessions;

  return (
    <s-page heading="Store Notice">
      <s-button
        slot="primary-action"
        loading={busy && fetcher.formData?.get("intent") === "sync" ? true : undefined}
        onClick={() => fetcher.submit({ intent: "sync" }, { method: "POST" })}
      >
        Sync orders now
      </s-button>

      {!shop.pixelId && (
        <s-banner tone="warning" heading="The pixel isn't connected yet">
          <s-paragraph>Store Notice can't see store activity until its pixel is connected.</s-paragraph>
          <s-button slot="secondary-actions" onClick={() => fetcher.submit({ intent: "pixel" }, { method: "POST" })}>
            Connect pixel
          </s-button>
        </s-banner>
      )}

      <s-section heading="Tracking status">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(180px, 1fr))" gap="base">
          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-stack gap="small-200">
              <s-text color="subdued">Pixel</s-text>
              {shop.pixelId ? (
                <s-badge tone={receiving ? "success" : "caution"}>{receiving ? "Receiving events" : "Waiting for events"}</s-badge>
              ) : (
                <s-badge tone="critical">Not connected</s-badge>
              )}
              <s-text color="subdued">Last event {timeAgo(overview.lastEventAt)}</s-text>
            </s-stack>
          </s-box>
          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-stack gap="small-200">
              <s-text color="subdued">Events, last 24h</s-text>
              <s-heading>{overview.total24h.toLocaleString()}</s-heading>
              <s-link href="/app/events">See live events</s-link>
            </s-stack>
          </s-box>
          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-stack gap="small-200">
              <s-text color="subdued">Orders tracked</s-text>
              <s-heading>{orderCount.toLocaleString()}</s-heading>
              <s-text color="subdued">Synced {timeAgo(shop.lastSyncedAt)}</s-text>
            </s-stack>
          </s-box>
          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-stack gap="small-200">
              <s-text color="subdued">Latest digest</s-text>
              <s-text>{latestDigest?.summary ?? "None yet"}</s-text>
              <s-link href="/app/tracking">Order tracking</s-link>
            </s-stack>
          </s-box>
        </s-grid>
      </s-section>

      <s-section heading="Last 7 days: how shoppers move through the store">
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Step</s-table-header>
            <s-table-header format="numeric">Sessions</s-table-header>
            <s-table-header format="numeric">Of visitors</s-table-header>
            <s-table-header format="numeric">From previous step</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {overview.funnel.map((row, i) => (
              <s-table-row key={row.step}>
                <s-table-cell>{row.step}</s-table-cell>
                <s-table-cell>{row.sessions.toLocaleString()}</s-table-cell>
                <s-table-cell>{pct(row.sessions, visited)}</s-table-cell>
                <s-table-cell>{i === 0 ? "–" : pct(row.sessions, overview.funnel[i - 1].sessions)}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      </s-section>

      <s-section heading="Last 7 days: where visitors came from">
        {overview.sources.length ? (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Source</s-table-header>
              <s-table-header format="numeric">Sessions</s-table-header>
              <s-table-header format="numeric">Added to cart</s-table-header>
              <s-table-header format="numeric">Orders</s-table-header>
              <s-table-header format="currency">Revenue</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {overview.sources.map((s) => (
                <s-table-row key={s.source}>
                  <s-table-cell>{s.source}</s-table-cell>
                  <s-table-cell>{s.sessions.toLocaleString()}</s-table-cell>
                  <s-table-cell>
                    {s.carts} ({pct(s.carts, s.sessions)})
                  </s-table-cell>
                  <s-table-cell>{s.orders}</s-table-cell>
                  <s-table-cell>{money(s.revenue)}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        ) : (
          <s-paragraph color="subdued">No visits recorded yet. Sources appear here once the pixel starts receiving traffic.</s-paragraph>
        )}
      </s-section>

      <s-section slot="aside" heading="Digest">
        <Form method="post" onSubmit={(e) => { e.preventDefault(); fetcher.submit(e.currentTarget); }}>
          <input type="hidden" name="intent" value="settings" />
          <s-stack gap="base">
            <s-email-field label="Send digests to" name="digestEmail" defaultValue={shop.digestEmail} />
            <s-checkbox label="Email a daily digest (weekly on Mondays)" name="digestEnabled" defaultChecked={shop.digestEnabled} />
            {!emailConfigured && (
              <s-text color="subdued">Email sending isn't set up on the server yet. Digests are still built and shown in the app.</s-text>
            )}
            <s-button type="submit" loading={busy && fetcher.formData?.get("intent") === "settings" ? true : undefined}>
              Save
            </s-button>
          </s-stack>
        </Form>
      </s-section>

      <s-section slot="aside" heading="Events in the last 24h">
        {overview.last24h.length ? (
          <s-stack gap="small-200">
            {overview.last24h.map((r) => (
              <s-stack key={r.name} direction="inline" justifyContent="space-between">
                <s-text>{r.name.replace(/_/g, " ")}</s-text>
                <s-text color="subdued">{r.count.toLocaleString()}</s-text>
              </s-stack>
            ))}
          </s-stack>
        ) : (
          <s-paragraph color="subdued">Nothing yet.</s-paragraph>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
