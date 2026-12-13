import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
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
  const { notices, week, prevWeek, progress } = useLoaderData<typeof loader>();
  const order: Severity[] = ["urgent", "warning", "info", "good"];

  return (
    <s-page heading="Order tracking">
      <style>{`
        .tr-metric { font-size: 32px; line-height: 40px; font-weight: 650; letter-spacing: -0.02em; color: #1a1c1f; }
        .tr-delta { font-size: 13px; font-weight: 600; }
        .tr-delta.is-up { color: #0c7a43; }
        .tr-delta.is-down { color: #c4290e; }
        .tr-delta-note { font-weight: 450; color: #6b6e74; }
        .tr-line { list-style: none; margin: 0; padding: 0; display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr)); position: relative; }
        .tr-line::before { content: ""; position: absolute; left: 12.5%; right: 12.5%; top: 47px;
          height: 2px; border-radius: 2px;
          background: linear-gradient(90deg, #b8c0cc, #7fa4e0 33%, #3d6fd1 66%, #1f9d62); }
        .tr-step { position: relative; display: flex; flex-direction: column; align-items: center;
          gap: 4px; text-align: center; padding: 0 8px; }
        .tr-step b { font-size: 28px; line-height: 34px; font-weight: 650; letter-spacing: -0.02em; color: #1a1c1f; }
        .tr-step:not(.has) b { color: #a3a7ad; }
        .tr-node { width: 14px; height: 14px; border-radius: 999px; margin: 3px 0 6px;
          box-shadow: 0 0 0 4px #fff, 0 1px 3px rgba(30,50,90,.25); }
        .tr-step:not(.has) .tr-node { opacity: .45; }
        .tr-step-label { font-size: 13px; font-weight: 600; color: #303236; }
        .tr-step small { font-size: 12px; color: #6b6e74; }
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
            <ol className="tr-line" aria-label="Where this week's orders are now">
              {STAGES.map((st) => (
                <li key={st.key} className={`tr-step${progress.counts[st.key] ? " has" : ""}`}>
                  <b>{progress.counts[st.key]}</b>
                  <i className={`tr-node tr-s-${st.key}`} aria-hidden="true" />
                  <span className="tr-step-label">{st.label}</span>
                  <small>{st.hint}</small>
                </li>
              ))}
            </ol>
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
