import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLayoutEffect, useRef, useState } from "react";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { orderProgress, rulesFor, shippingDaily, shippingStats, trackingNotices } from "../lib/tracking-rules.server";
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
  const [notices, week, prevWeek, progress, daily] = await Promise.all([
    trackingNotices(shop, { now, since: new Date(now.getTime() - DAY), rules: rulesFor(shopRow?.rules) }),
    shippingStats(shop, weekAgo, now),
    shippingStats(shop, new Date(now.getTime() - 14 * DAY), weekAgo),
    orderProgress(shop, weekAgo, now),
    shippingDaily(shop, weekAgo, 7),
  ]);

  return {
    notices,
    week,
    prevWeek,
    progress,
    daily,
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

// Change from the previous period, coloured by whether it's good (a drop is good for
// "days" metrics), with a 7-day sparkline. The sparkline strokes with currentColor so it
// takes the Polaris text tone it sits in.
function deltaOf(now: number | null, prev: number | null, lowerIsBetter: boolean, unit: string) {
  if (now === null || prev === null) return null;
  const diff = Math.round((now - prev) * 10) / 10;
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  const tone = diff === 0 ? ("neutral" as const) : good ? ("success" as const) : ("critical" as const);
  const u = unit && Math.abs(diff) === 1 ? unit.replace(/s$/, "") : unit;
  return { tone, label: diff === 0 ? "–" : `${diff > 0 ? "+" : ""}${diff}${u}` };
}

function Sparkline({ values }: { values: (number | null)[] }) {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
  if (pts.length < 2) return null;
  const W = 36, H = 18, P = 2;
  const ys = pts.map((p) => p[1]);
  const min = Math.min(...ys), max = Math.max(...ys);
  const x = (i: number) => P + (i / (values.length - 1)) * (W - P * 2);
  const y = (v: number) => (max === min ? H / 2 : P + (1 - (v - min) / (max - min)) * (H - P * 2));
  return (
    <svg className="trk-spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <polyline
        points={pts.map(([i, v]) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ")}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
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
  const { notices, week, prevWeek, progress, daily } = useLoaderData<typeof loader>();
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
  // Slide the active pill from the previous title to the new one (FLIP).
  const trkRef = useRef<HTMLDivElement>(null);
  const lastPill = useRef<DOMRect | null>(null);
  useLayoutEffect(() => {
    const el = trkRef.current?.querySelector<HTMLElement>("[data-pill]");
    const prev = lastPill.current;
    lastPill.current = el ? el.getBoundingClientRect() : null;
    if (!el || !prev || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const now = el.getBoundingClientRect();
    const dx = prev.left + prev.width / 2 - (now.left + now.width / 2);
    const dy = prev.top - now.top;
    if (!dx && !dy) return;
    el.style.transition = "none";
    el.style.transform = `translate(${dx}px, ${dy}px)`;
    void el.offsetWidth;
    el.style.transition = "transform .42s cubic-bezier(.22,1,.36,1)";
    el.style.transform = "";
  }, [stage]);
  // First open of the order list: unfold it top to bottom (height + soft fade). Switching
  // stages while it's open only replays the row stagger.
  const listRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const el = listRef.current;
    const opening = !!stage && !wasOpen.current;
    wasOpen.current = !!stage;
    if (!opening || !el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const h = el.scrollHeight;
    el.animate(
      [
        { height: "0px", opacity: 0 },
        { height: `${h}px`, opacity: 1 },
      ],
      { duration: 320, easing: "cubic-bezier(.22,1,.36,1)" },
    );
  }, [stage]);
  const shown = stage ? progress.orders.filter((o) => o.stage === stage) : [];
  const order: Severity[] = ["urgent", "warning", "info", "good"];

  return (
    <s-page heading="Order tracking">
            {/* Layout and motion CSS only; colour and type stay Polaris. */}
            <style>{`
              .trk { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); position: relative; }
              .trk > [role="listitem"] { position: relative; z-index: 1; }
              .trk-hl { position: absolute; inset-block: 0; inset-inline-start: 0; inline-size: 25%;
                pointer-events: none; opacity: 0;
                transition: transform .34s cubic-bezier(.22,1,.36,1), opacity .18s ease; }
              .trk-hl.is-on { opacity: 1; }
              .trk-pill { display: inline-flex; will-change: transform; }
              .trk-trend { display: inline-flex; align-items: center; gap: .375rem; margin-inline-start: .75rem; }
              .trk-spark { display: block; flex: none; }
              .trk-list { overflow: hidden; }
              .trk-pop { animation: trk-pop .42s cubic-bezier(.34,1.56,.64,1); }
              @keyframes trk-pop { 0% { transform: scale(1); } 40% { transform: scale(1.3); } 100% { transform: scale(1); } }
              .trk-rows s-table-row { animation: trk-row .36s cubic-bezier(.22,1,.36,1) both; }
              .trk-rows s-table-row:nth-child(2) { animation-delay: 35ms; }
              .trk-rows s-table-row:nth-child(3) { animation-delay: 70ms; }
              .trk-rows s-table-row:nth-child(4) { animation-delay: 105ms; }
              .trk-rows s-table-row:nth-child(5) { animation-delay: 140ms; }
              .trk-rows s-table-row:nth-child(6) { animation-delay: 175ms; }
              .trk-rows s-table-row:nth-child(7) { animation-delay: 210ms; }
              .trk-rows s-table-row:nth-child(8) { animation-delay: 245ms; }
              .trk-rows s-table-row:nth-child(9) { animation-delay: 280ms; }
              .trk-rows s-table-row:nth-child(10) { animation-delay: 315ms; }
              .trk-rows s-table-row:nth-child(11) { animation-delay: 350ms; }
              .trk-rows s-table-row:nth-child(12) { animation-delay: 385ms; }
              .trk-rows s-table-row:nth-child(n+13) { animation-delay: 420ms; }
              @keyframes trk-row { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
              @media (prefers-reduced-motion: reduce) {
                .trk-pop, .trk-rows s-table-row { animation: none; }
                .trk-hl, .trk-pill { transition: none !important; }
              }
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
              /* Clip each segment at the step edge so neighbouring colours meet in a straight line,
                 exactly where the hover highlight starts and ends. The rounded bar end is pushed
                 past the clip on the outer side and kept on the icon side. */
              .trk-seg { overflow: hidden; }
              .trk-seg-start > s-progress { display: block; margin-inline-start: -16px; }
              .trk-seg-end > s-progress { display: block; margin-inline-end: -16px; }
            `}</style>

      <s-section heading="Shipments">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))" gap="base">
          {[
            { label: "Shipped", hint: "Packages handed to a carrier", now: week.shipped, prev: prevWeek.shipped, days: daily.shipped, unit: "" },
            { label: "Delivered", hint: "Packages that reached customers", now: week.delivered, prev: prevWeek.delivered, days: daily.delivered, unit: "" },
            { label: "Avg. days to ship", hint: "From order to shipping label", now: week.avgDaysToShip, prev: prevWeek.avgDaysToShip, days: daily.avgDaysToShip, unit: " days", lower: true },
            { label: "Avg. days in transit", hint: "From shipping label to delivery", now: week.avgDaysInTransit, prev: prevWeek.avgDaysInTransit, days: daily.avgDaysInTransit, unit: " days", lower: true },
          ].map((m) => {
            const d = deltaOf(m.now, m.prev, !!m.lower, m.unit);
            return (
              <s-box key={m.label} padding="base" borderWidth="base" borderRadius="base">
                <s-stack gap="small-300">
                  <s-heading fontSize="large-300">
                    {m.now === null ? "–" : String(m.now)}
                    {d && (
                      <s-text tone={d.tone} color={d.tone === "neutral" ? "subdued" : "base"}>
                        <span className="trk-trend">
                          <Sparkline values={m.days} />
                          {d.label}
                        </span>
                      </s-text>
                    )}
                  </s-heading>
                  <s-stack gap="small-500">
                    <s-text type="strong">{m.label}</s-text>
                    <s-text color="subdued">{m.hint}</s-text>
                  </s-stack>
                </s-stack>
              </s-box>
            );
          })}
        </s-grid>
      </s-section>

      <s-section heading="Orders in process">
        <s-badge slot="accessory" tone="neutral">{String(progress.total)}</s-badge>
        {progress.total ? (
          <>
            <div
              ref={trkRef}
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
                const line = (show: boolean, side: "start" | "end") => (
                  <div className={`trk-seg trk-seg-${side}${show ? "" : " trk-gap"}`}>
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
                          {line(idx > 0, "start")}
                          <div key={on ? "on" : "off"} className={on ? "trk-pop" : undefined}>
                            <s-box paddingInline="small-200">
                              <s-icon type={st.icon} tone={st.tone === "neutral" ? "neutral" : st.tone} />
                            </s-box>
                          </div>
                          {line(idx < STAGES.length - 1, "end")}
                        </div>
                        {on ? (
                          <span className="trk-pill" data-pill="">
                          {st.key === "ordered" ? (
                            // Polaris badges have no black tone; this one pill is custom by request.
                            <span className="trk-pill-black">{st.label}</span>
                          ) : (
                            <s-badge tone={st.tone} color="strong">{st.label}</s-badge>
                          )}
                          </span>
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
              <div ref={listRef} className="trk-list">
              <s-stack gap="small-200" paddingBlockStart="base">
                <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
                  <s-heading>{`${STAGES.find((x) => x.key === stage)!.label} · ${shown.length} order${shown.length === 1 ? "" : "s"}`}</s-heading>
                  <s-button variant="tertiary" icon="x" accessibilityLabel="Close order list" onClick={() => setStage(null)} />
                </s-stack>
                {shown.length ? (
                  <div key={stage} className="trk-rows">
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
                  </div>
                ) : (
                  <s-paragraph color="subdued">No orders at this stage.</s-paragraph>
                )}
              </s-stack>
              </div>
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
