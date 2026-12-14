import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useState } from "react";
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
  if (now === null || prev === null) return null;
  const diff = Math.round((now - prev) * 10) / 10;
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  const tone = diff === 0 ? "neutral" : good ? "success" : "critical";
  const u = unit && Math.abs(diff) === 1 ? unit.replace(/s$/, "") : unit;
  return <s-badge tone={tone}>{diff === 0 ? "–" : `${diff > 0 ? "+" : ""}${diff}${u}`}</s-badge>;
}

const STAGES = [
  { key: "ordered", label: "Ordered", hint: "Not shipped yet", tone: "neutral", icon: "order" },
  { key: "shipped", label: "Shipped", hint: "Label made, waiting for a carrier scan", tone: "info", icon: "package" },
  { key: "inTransit", label: "In transit", hint: "Moving with the carrier", tone: "info", icon: "delivery" },
  { key: "delivered", label: "Delivered", hint: "With the customer", tone: "success", icon: "check-circle" },
] as const;

const money = (v: number | null, currency: string | null) =>
  v === null ? "" : new Intl.NumberFormat(undefined, { style: "currency", currency: currency ?? "USD" }).format(v);
const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export default function Tracking() {
  const { notices, week, prevWeek, progress } = useLoaderData<typeof loader>();
  // The stage whose orders are listed under the stage cards.
  const [stage, setStage] = useState<(typeof STAGES)[number]["key"] | null>(null);
  // Hovered tracker step; the subdued highlight slides to it, then rests on the selected step.
  const [hover, setHover] = useState<number | null>(null);
  // Highlight shows only while hovering (or keyboard-focusing) a step; the selected step is marked by its badge.
  const hlIndex = hover;
  // Last place the highlight sat, so it fades in/out where it is instead of sliding in from the left.
  // Updated only on enter/focus, never reset, so leaving the card fades the highlight out in place.
  const [hlPos, setHlPos] = useState(0);
  // Coming in from outside the card: appear under the cursor instead of sliding from the last spot.
  const [snap, setSnap] = useState(false);
  const enter = (i: number) => {
    setSnap(hover === null);
    setHover(i);
    setHlPos(i);
  };
  const shown = stage ? progress.orders.filter((o) => o.stage === stage) : [];
  const order: Severity[] = ["urgent", "warning", "info", "good"];

  return (
    <s-page heading="Order tracking">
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
                <s-heading fontSize="large-300">{m.now === null ? "–" : String(m.now)}</s-heading>
                <s-text color="subdued">{m.label}</s-text>
                <Delta now={m.now} prev={m.prev} unit={m.unit} lowerIsBetter={m.lower} />
              </s-stack>
            </s-box>
          ))}
        </s-grid>
      </s-section>

      <s-section heading={`Orders from the last 7 days (${progress.total})`}>
        {progress.total ? (
          <>
            {/* Layout-only CSS for the tracker rail; colour, type and states stay Polaris. */}
            <style>{`
              .trk { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); position: relative; }
              .trk > [role="listitem"] { position: relative; z-index: 1; }
              .trk-hl { position: absolute; inset-block: 0; inset-inline-start: 0; inline-size: 25%;
                pointer-events: none; opacity: 0;
                transition: transform .34s cubic-bezier(.22,1,.36,1), opacity .18s ease; }
              .trk-hl.is-on { opacity: 1; }
              .trk-hl.is-snap { transition: opacity .18s ease; }
              .trk-step { all: unset; box-sizing: border-box; display: block; inline-size: 100%;
                padding-block: 1rem; border-radius: .75rem; cursor: pointer; }
              .trk-step:focus-visible { outline: 2px solid; outline-offset: -2px; }
              .trk-pill-black { display: inline-flex; align-items: center; padding: 2px 8px;
                border-radius: 8px; background: #1a1a1a; color: #fff; font-size: 12px;
                font-weight: 550; line-height: 16px; }
              .trk-hl > s-box { display: block; block-size: 100%; inline-size: 100%; }
              .trk-rail { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; inline-size: 100%; }
              .trk-rail > .trk-gap { visibility: hidden; }
              /* Overlap neighbouring segments so the rounded bar ends meet with no gap. */
              .trk-rail > :first-child { margin-inline-start: -8px; position: relative; }
              .trk-rail > :last-child { margin-inline-end: -8px; }
            `}</style>
            <div
              className="trk"
              role="list"
              aria-label="Where this week's orders are now"
              onMouseLeave={() => setHover(null)}
            >
              <div
                className={`trk-hl${hlIndex !== null ? " is-on" : ""}${snap ? " is-snap" : ""}`}
                aria-hidden="true"
                style={{ transform: `translateX(${hlPos * 100}%)` }}
              >
                <s-box background="subdued" borderRadius="base" blockSize="100%" inlineSize="100%" />
              </div>
              {STAGES.map((st, idx) => {
                const n = progress.counts[st.key];
                const on = stage === st.key;
                const line = (show: boolean) => (
                  <div className={show ? undefined : "trk-gap"}>
                    <s-progress value={1} max={1} tone={st.tone} accessibilityLabel="" />
                  </div>
                );
                return (
                  <div role="listitem" key={st.key} onMouseEnter={() => enter(idx)}>
                    <button
                      type="button"
                      className="trk-step"
                      aria-pressed={on}
                      aria-label={`${on ? "Hide" : "Show"} ${n} ${st.label.toLowerCase()} orders`}
                      onFocus={() => enter(idx)}
                      onBlur={() => setHover(null)}
                      onClick={() => setStage(on ? null : st.key)}
                    >
                      <s-stack gap="small-200" alignItems="center">
                        <s-heading fontSize="large-300">{String(n)}</s-heading>
                        <div className="trk-rail">
                          {line(idx > 0)}
                          <s-box paddingInline="small-200">
                            <s-icon type={st.icon} tone={st.tone === "neutral" ? "neutral" : st.tone} />
                          </s-box>
                          {line(idx < STAGES.length - 1)}
                        </div>
                        {on ? (
                          st.key === "ordered" ? (
                            // Polaris badges have no black tone; this one pill is custom by request.
                            <span className="trk-pill-black">{st.label}</span>
                          ) : (
                            <s-badge tone={st.tone} color="strong">{st.label}</s-badge>
                          )
                        ) : (
                          <s-text type="strong">{st.label}</s-text>
                        )}
                        <s-text color="subdued">{st.hint}</s-text>
                      </s-stack>
                    </button>
                  </div>
                );
              })}
            </div>
            {stage && (
              <s-stack gap="small-200" paddingBlockStart="base">
                <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
                  <s-heading>{`${STAGES.find((x) => x.key === stage)!.label} · ${shown.length} order${shown.length === 1 ? "" : "s"}`}</s-heading>
                  <s-button variant="tertiary" icon="x" accessibilityLabel="Close order list" onClick={() => setStage(null)} />
                </s-stack>
                {shown.length ? (
                  <s-table>
                    <s-table-header-row>
                      <s-table-header listSlot="primary">Order</s-table-header>
                      <s-table-header listSlot="secondary">Customer</s-table-header>
                      <s-table-header>Ordered</s-table-header>
                      <s-table-header format="numeric">Items</s-table-header>
                      <s-table-header>Carrier</s-table-header>
                      <s-table-header format="currency">Total</s-table-header>
                    </s-table-header-row>
                    <s-table-body>
                      {shown.map((o) => (
                        <s-table-row key={o.id} clickDelegate={`tr-order-${o.id}`}>
                          <s-table-cell>
                            <s-link id={`tr-order-${o.id}`} href={o.adminUrl} target="_top">{o.name}</s-link>
                          </s-table-cell>
                          <s-table-cell>{o.customerName ?? "No customer"}</s-table-cell>
                          <s-table-cell>{shortDate(o.createdAt)}</s-table-cell>
                          <s-table-cell>{o.itemCount ?? ""}</s-table-cell>
                          <s-table-cell>{o.carrier ?? ""}</s-table-cell>
                          <s-table-cell>{money(o.total, o.currency)}</s-table-cell>
                        </s-table-row>
                      ))}
                    </s-table-body>
                  </s-table>
                ) : (
                  <s-paragraph color="subdued">No orders at this stage.</s-paragraph>
                )}
              </s-stack>
            )}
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
