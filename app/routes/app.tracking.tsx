import { useEffect } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { orderProgress, rulesFor, shippingStats, trackingNotices } from "../lib/tracking-rules.server";
import { buildDigest, sendDigest, type DigestKind } from "../lib/digest.server";
import { SECTION_LABELS, type NoticeItem, type Severity } from "../lib/notices";
import { syncAll } from "../lib/sync.server";

const DAY = 86_400_000;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const now = new Date();
  const shopRow = await db.shop.findUnique({ where: { domain: shop } });

  const weekAgo = new Date(now.getTime() - 7 * DAY);
  const [notices, week, prevWeek, progress] = await Promise.all([
    trackingNotices(shop, { now, since: new Date(now.getTime() - DAY), rules: rulesFor(shopRow?.rules) }),
    shippingStats(shop, weekAgo, now),
    shippingStats(shop, new Date(now.getTime() - 14 * DAY), weekAgo),
    orderProgress(shop, weekAgo, now),
  ]);

  return {
    notices,
    week,
    prevWeek,
    progress,
    digestEmail: shopRow?.digestEmail ?? null,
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

// Change from the previous period. For "days" metrics a drop is the good
// direction, so it shows green.
function Delta({ now, prev, lowerIsBetter = false, unit = "" }: {
  now: number | null;
  prev: number | null;
  lowerIsBetter?: boolean;
  unit?: string;
}) {
  if (now === null || prev === null) {
    return <s-text color="subdued">No data for previous 7 days</s-text>;
  }
  const diff = Math.round((now - prev) * 10) / 10;
  if (diff === 0) return <s-text color="subdued">No change vs previous 7 days</s-text>;
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  return (
    <span className={`tr-delta ${good ? "is-up" : "is-down"}`}>
      {`${diff > 0 ? "+" : ""}${diff}${unit}`}
      <span className="tr-delta-note"> vs previous 7 days</span>
    </span>
  );
}

const STAGES = [
  { key: "ordered", label: "Ordered", hint: "Not shipped yet" },
  { key: "shipped", label: "Shipped", hint: "Label made, waiting for a carrier scan" },
  { key: "inTransit", label: "In transit", hint: "Moving with the carrier" },
  { key: "delivered", label: "Delivered", hint: "With the customer" },
] as const;

export default function Tracking() {
  const { notices, week, prevWeek, progress, digestEmail } = useLoaderData<typeof loader>();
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

      <style>{`
        .tr-metric { font-size: 32px; line-height: 40px; font-weight: 650; letter-spacing: -0.02em; color: #1a1c1f; }
        .tr-delta { font-size: 13px; font-weight: 600; }
        .tr-delta.is-up { color: #0c7a43; }
        .tr-delta.is-down { color: #c4290e; }
        .tr-delta-note { font-weight: 450; color: #6b6e74; }
        .tr-bar { display: flex; height: 12px; border-radius: 999px; overflow: hidden; background: #eceef1; gap: 2px; }
        .tr-bar span { min-width: 6px; transition: flex-grow .5s cubic-bezier(.22,1,.36,1); }
        .tr-stages { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-top: 16px; }
        .tr-stage { display: flex; flex-direction: column; gap: 2px; }
        .tr-stage-head { display: flex; align-items: center; gap: 6px; font-size: 13px; color: #4a4d52; }
        .tr-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; }
        .tr-stage b { font-size: 24px; line-height: 30px; font-weight: 650; color: #1a1c1f; }
        .tr-stage small { font-size: 12px; color: #6b6e74; }
        .tr-s-ordered { background: #b8c0cc; }
        .tr-s-shipped { background: #7fa4e0; }
        .tr-s-inTransit { background: #3d6fd1; }
        .tr-s-delivered { background: #1f9d62; }
      `}</style>

      <s-section heading="Last 7 days">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(170px, 1fr))" gap="base">
          {[
            { label: "Shipped", now: week.shipped, prev: prevWeek.shipped, unit: "" },
            { label: "Delivered", now: week.delivered, prev: prevWeek.delivered, unit: "" },
            { label: "Avg. days to ship", now: week.avgDaysToShip, prev: prevWeek.avgDaysToShip, unit: " days", lower: true },
            { label: "Avg. days in transit", now: week.avgDaysInTransit, prev: prevWeek.avgDaysInTransit, unit: " days", lower: true },
          ].map((m) => (
            <s-box key={m.label} padding="base" borderWidth="base" borderRadius="base">
              <s-stack gap="small-200">
                <s-text color="subdued">{m.label}</s-text>
                <span className="tr-metric">{m.now ?? "–"}</span>
                <Delta now={m.now} prev={m.prev} unit={m.unit} lowerIsBetter={m.lower} />
              </s-stack>
            </s-box>
          ))}
        </s-grid>
      </s-section>

      <s-section heading={`Orders from the last 7 days (${progress.total})`}>
        {progress.total ? (
          <>
            <div className="tr-bar" role="img" aria-label={STAGES.map((st) => `${st.label} ${progress.counts[st.key]}`).join(", ")}>
              {STAGES.map((st) =>
                progress.counts[st.key] ? (
                  <span key={st.key} className={`tr-s-${st.key}`} style={{ flexGrow: progress.counts[st.key] }} />
                ) : null,
              )}
            </div>
            <div className="tr-stages">
              {STAGES.map((st) => (
                <div key={st.key} className="tr-stage">
                  <span className="tr-stage-head">
                    <i className={`tr-dot tr-s-${st.key}`} />
                    {st.label}
                  </span>
                  <b>{progress.counts[st.key]}</b>
                  <small>{st.hint}</small>
                </div>
              ))}
            </div>
          </>
        ) : (
          <s-paragraph color="subdued">No orders in the last 7 days.</s-paragraph>
        )}
      </s-section>

      <s-section heading={`Notices (${notices.length})`}>
        {notices.length ? (
          <s-stack gap="base">
            {order.flatMap((sev) =>
              notices
                .filter((n) => n.severity === sev)
                .map((item) => (
                  <Notice key={`${item.kind}-${item.orderId}-${item.trackingNumber ?? ""}`} item={item} />
                )),
            )}
          </s-stack>
        ) : (
          <s-paragraph>Nothing to flag right now. Shipments that stall, run late, fail or get delivered will show up here.</s-paragraph>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
