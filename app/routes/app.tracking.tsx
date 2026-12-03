import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { rulesFor, shippingStats, trackingNotices } from "../lib/tracking-rules.server";
import { buildDigest, sendDigest, type DigestKind } from "../lib/digest.server";
import { SECTION_LABELS, type NoticeItem, type Severity } from "../lib/notices";
import { syncAll } from "../lib/sync.server";

const DAY = 86_400_000;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const now = new Date();
  const shopRow = await db.shop.findUnique({ where: { domain: shop } });

  const [notices, week, digests] = await Promise.all([
    trackingNotices(shop, { now, since: new Date(now.getTime() - DAY), rules: rulesFor(shopRow?.rules) }),
    shippingStats(shop, new Date(now.getTime() - 7 * DAY), now),
    db.digest.findMany({ where: { shop }, orderBy: { generatedAt: "desc" }, take: 10 }),
  ]);

  return {
    notices,
    week,
    digestEmail: shopRow?.digestEmail ?? null,
    digests: digests.map((d) => ({
      id: d.id,
      kind: d.kind,
      summary: d.summary,
      generatedAt: d.generatedAt.toISOString(),
      sentAt: d.sentAt?.toISOString() ?? null,
      sentTo: d.sentTo,
      sendError: d.sendError,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const kind = (form.get("kind") === "weekly" ? "weekly" : "daily") as DigestKind;

  await syncAll(admin, shop, { days: 60 });
  const digest = await buildDigest(shop, kind);

  if (form.get("intent") === "send") {
    const sent = await sendDigest(digest.id);
    return { ok: sent.ok, message: sent.ok ? "Digest sent" : `Built, but not sent: ${sent.error}` };
  }
  return { ok: true, message: "Digest built" };
};

const TONES: Record<Severity, "critical" | "warning" | "info" | "success"> = {
  urgent: "critical",
  warning: "warning",
  info: "info",
  good: "success",
};

function Notice({ item }: { item: NoticeItem }) {
  return (
    <s-box padding="base" borderWidth="base" borderRadius="base">
      <s-stack gap="small-200">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone={TONES[item.severity]}>{SECTION_LABELS[item.severity]}</s-badge>
          <s-link href={item.adminUrl} target="_top">
            {item.title}
          </s-link>
          {item.customerName && <s-text color="subdued">{item.customerName}</s-text>}
        </s-stack>
        <s-text>{item.detail}</s-text>
        {item.action && <s-text type="strong">→ {item.action}</s-text>}
        {item.trackingUrl && (
          <s-link href={item.trackingUrl} target="_blank">
            Track {item.trackingNumber}
            {item.carrier ? ` (${item.carrier})` : ""}
          </s-link>
        )}
      </s-stack>
    </s-box>
  );
}

export default function Tracking() {
  const { notices, week, digests, digestEmail } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.data?.message) shopify.toast.show(fetcher.data.message, { isError: !fetcher.data.ok });
  }, [fetcher.data, shopify]);

  const order: Severity[] = ["urgent", "warning", "info", "good"];

  return (
    <s-page heading="Order tracking">
      <s-button
        slot="primary-action"
        loading={busy ? true : undefined}
        disabled={!digestEmail ? true : undefined}
        onClick={() => fetcher.submit({ intent: "send", kind: "daily" }, { method: "POST" })}
      >
        Send today's digest
      </s-button>
      <s-button
        slot="secondary-actions"
        onClick={() => fetcher.submit({ intent: "build", kind: "weekly" }, { method: "POST" })}
      >
        Build weekly digest
      </s-button>

      <s-section heading="Last 7 days">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(150px, 1fr))" gap="base">
          {[
            ["Shipped", week.shipped],
            ["Delivered", week.delivered],
            ["Avg. days to ship", week.avgDaysToShip ?? "–"],
            ["Avg. days in transit", week.avgDaysInTransit ?? "–"],
          ].map(([label, value]) => (
            <s-box key={String(label)} padding="base" borderWidth="base" borderRadius="base">
              <s-stack gap="small-200">
                <s-text color="subdued">{label}</s-text>
                <s-heading>{String(value)}</s-heading>
              </s-stack>
            </s-box>
          ))}
        </s-grid>
      </s-section>

      {order.map((sev) => {
        const list = notices.filter((n) => n.severity === sev);
        if (!list.length) return null;
        return (
          <s-section key={sev} heading={`${SECTION_LABELS[sev]} (${list.length})`}>
            <s-stack gap="base">
              {list.map((item) => (
                <Notice key={`${item.kind}-${item.orderId}-${item.trackingNumber ?? ""}`} item={item} />
              ))}
            </s-stack>
          </s-section>
        );
      })}

      {!notices.length && (
        <s-section>
          <s-paragraph>Nothing to flag right now. Shipments that stall, run late, fail or get delivered will show up here.</s-paragraph>
        </s-section>
      )}

      <s-section slot="aside" heading="Recent digests">
        {digests.length ? (
          <s-stack gap="base">
            {digests.map((d) => (
              <s-stack key={d.id} gap="small-100">
                <s-text type="strong">
                  {new Date(d.generatedAt).toLocaleDateString()} · {d.kind}
                </s-text>
                <s-text>{d.summary}</s-text>
                <s-text color="subdued">
                  {d.sentAt ? `Sent to ${d.sentTo}` : d.sendError ? `Not sent: ${d.sendError}` : "Not emailed"}
                </s-text>
              </s-stack>
            ))}
          </s-stack>
        ) : (
          <s-paragraph color="subdued">No digests yet. The first one goes out with tomorrow's daily run.</s-paragraph>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
