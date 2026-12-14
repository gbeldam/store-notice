import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Suspense, useLayoutEffect, useRef, useState } from "react";
import { Await, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { AlertStack } from "../components/AlertStack";
import { CarrierMark } from "../components/CarrierMark";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { businessDaysBetween, orderProgress, rulesFor, shippingStats, trackerAlerts } from "../lib/tracking-rules.server";

const DAY = 86_400_000;

const RANGES = [
  { key: "today", label: "Today" },
  { key: "7d", label: "Last 7 days" },
  { key: "month", label: "This month" },
] as const;
type RangeKey = (typeof RANGES)[number]["key"];

// Midnight on the given wall-clock date in the shop's timezone, as a UTC instant.
function zonedMidnight(y: number, m: number, d: number, tz: string) {
  const guess = Date.UTC(y, m - 1, d);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asIfUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return new Date(guess - (asIfUtc - guess));
}

/** Current period and the matching previous one, for the metric comparisons. */
function periodFor(range: RangeKey, now: Date, tz: string) {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(now)
    .split("-")
    .map(Number);
  if (range === "today") {
    const start = zonedMidnight(y, m, d, tz);
    return { start, prevStart: new Date(start.getTime() - DAY), prevEnd: new Date(now.getTime() - DAY) };
  }
  if (range === "month") {
    // Month to date vs the same span of last month.
    const start = zonedMidnight(y, m, 1, tz);
    const prevStart = zonedMidnight(m === 1 ? y - 1 : y, m === 1 ? 12 : m - 1, 1, tz);
    return { start, prevStart, prevEnd: new Date(prevStart.getTime() + (now.getTime() - start.getTime())) };
  }
  const start = new Date(now.getTime() - 7 * DAY);
  return { start, prevStart: new Date(now.getTime() - 14 * DAY), prevEnd: start };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const param = new URL(request.url).searchParams.get("range");
  const range: RangeKey = RANGES.some((r) => r.key === param) ? (param as RangeKey) : "7d";
  const shop = session.shop;
  const now = new Date();
  const shopRow = await db.shop.findUnique({ where: { domain: shop } });
  const rules = rulesFor(shopRow?.rules);

  const weekAgo = new Date(now.getTime() - 7 * DAY);
  const period = periodFor(range, now, shopRow?.timezone ?? "UTC");
  // Metrics stream in after the page renders (skeleton meanwhile), so they never hold up the tracker.
  const metrics = Promise.all([shippingStats(shop, period.start, now), shippingStats(shop, period.prevStart, period.prevEnd)]);
  const { alerts, hiddenIds } = await trackerAlerts(shop, { now, rules });
  // Tracker: every order from the lookback window that's still in play, plus anything
  // delivered in the last 7 days.
  const progress = await orderProgress(shop, new Date(now.getTime() - rules.lookbackDays * DAY), now, {
    deliveredSince: weekAgo,
    hidden: hiddenIds,
  });

  // Flag rows that are running behind, using the same thresholds as the notices.
  const orders = progress.orders.map((o) => {
    let late = false;
    if (o.stage === "ordered") late = businessDaysBetween(new Date(o.createdAt), now) >= rules.unshippedBusinessDays;
    else if (o.stage === "shipped" && o.shippedAt) late = businessDaysBetween(new Date(o.shippedAt), now) >= rules.noScanBusinessDays;
    else if (o.stage === "inTransit" && o.shippedAt) late = (now.getTime() - new Date(o.shippedAt).getTime()) / DAY >= rules.stalledDays;
    // Rows can be removed once they've been in the tracker for two weeks.
    // Rows can be removed once they've been in the tracker for two weeks. Delivered rows
    // leave on their own after 7 days, so they never need it.
    const removable = o.stage !== "delivered" && now.getTime() - new Date(o.createdAt).getTime() >= 14 * DAY;
    return { ...o, late, removable };
  });

  return {
    range,
    alerts: alerts.filter((a) => !a.dismissedAt),
    metrics,
    progress: { ...progress, orders },
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = String(form.get("intent"));
  const key = String(form.get("key") ?? "");
  const orderId = String(form.get("orderId") ?? "");

  if (intent === "dismiss" && key) {
    await db.dismissedNotice.upsert({ where: { shop_key: { shop, key } }, create: { shop, key }, update: {} });
    return { ok: true, intent };
  }
  if (intent === "hide" && orderId) {
    await db.hiddenOrder.upsert({ where: { shop_orderId: { shop, orderId } }, create: { shop, orderId }, update: {} });
    return { ok: true, intent, orderId };
  }
  if (intent === "unhide" && orderId) {
    await db.hiddenOrder.deleteMany({ where: { shop, orderId } });
    return { ok: true, intent, orderId };
  }
  return { ok: false, intent };
};



// Change from the previous period, coloured by whether it's good (a drop is good for
// "days" metrics). Shown as a Polaris badge next to the value.
function deltaOf(now: number | null, prev: number | null, lowerIsBetter: boolean) {
  if (now === null || prev === null) return null;
  const diff = Math.round((now - prev) * 10) / 10;
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  const tone = diff === 0 ? ("neutral" as const) : good ? ("success" as const) : ("critical" as const);
  return { tone, label: diff === 0 ? "–" : `${diff > 0 ? "+" : ""}${diff}` };
}


const STAGES = [
  { key: "ordered", label: "Ordered", hint: "Not shipped yet", tone: "neutral", icon: "order" },
  { key: "shipped", label: "Shipped", hint: "Label made, waiting for a carrier scan", tone: "info", icon: "package" },
  { key: "inTransit", label: "In transit", hint: "Moving with the carrier", tone: "info", icon: "delivery" },
  { key: "delivered", label: "Delivered", hint: "Last 7 days", tone: "success", icon: "check-circle" },
] as const;

// Empty states per stage (Delivered keeps the plain line). Copy by Greg.
const EMPTY: Partial<Record<string, { img: string; text: string }>> = {
  ordered: { img: "/empty/ordered.webp", text: "You're all caught up on orders. Good job!" },
  shipped: { img: "/empty/shipped.webp", text: "Nothing in flight at the moment." },
  inTransit: { img: "/empty/shipped.webp", text: "Nothing in flight at the moment." },
};

const money = (v: number | null, currency: string | null) =>
  v === null ? "" : new Intl.NumberFormat(undefined, { style: "currency", currency: currency ?? "USD" }).format(v);
// Whole days between two dates (to = now when null), as "Today", "1 day", "3 days".
const dayCount = (fromIso: string, toIso: string | null) => {
  const ms = (toIso ? new Date(toIso).getTime() : Date.now()) - new Date(fromIso).getTime();
  const d = Math.max(0, Math.floor(ms / 86_400_000));
  return d === 0 ? "Today" : `${d} day${d === 1 ? "" : "s"}`;
};
const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

const METRIC_LABELS = ["Shipped", "Delivered", "Avg. days to ship", "Avg. days in transit"];

// Placeholder cards while the metrics load: same boxes and rhythm, soft pulsing bars.
function MetricsSkeleton() {
  return (
    <s-grid gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))" gap="base">
      {METRIC_LABELS.map((l) => (
        <s-box key={l} padding="base" borderWidth="base" borderRadius="base" accessibilityLabel={`Loading ${l}`}>
          <s-stack gap="small-300">
            <div className="trk-skel" style={{ inlineSize: "4.5rem", blockSize: "2.25rem" }} />
            <s-stack gap="small-200">
              <div className="trk-skel" style={{ inlineSize: "45%", blockSize: ".875rem" }} />
              <div className="trk-skel" style={{ inlineSize: "75%", blockSize: ".875rem" }} />
            </s-stack>
          </s-stack>
        </s-box>
      ))}
    </s-grid>
  );
}

export default function Tracking() {
  const { range, alerts, metrics, progress } = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const pickRange = (key: RangeKey) => {
    const next = new URLSearchParams(params);
    next.set("range", key);
    setParams(next, { preventScrollReset: true });
  };
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  // Order picked for removal; the confirm modal reads it.
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const dismissAlert = (a: { key: string }) => {
    fetcher.submit({ intent: "dismiss", key: a.key }, { method: "post" });
    shopify.toast.show("Alert dismissed. You can find it in Alerts.");
  };
  const removeOrder = () => {
    if (!removing) return;
    const { id, name } = removing;
    fetcher.submit({ intent: "hide", orderId: id }, { method: "post" });
    shopify.toast.show(`Removed ${name} from the tracker`, {
      action: "Undo",
      onAction: () => fetcher.submit({ intent: "unhide", orderId: id }, { method: "post" }),
    });
    setRemoving(null);
  };
  // The stage whose orders are listed under the stage cards. Opens on Ordered, or if that's
  // empty, the first of Shipped / In transit that has orders.
  const [stage, setStage] = useState<(typeof STAGES)[number]["key"] | null>(() =>
    progress.counts.ordered
      ? "ordered"
      : progress.counts.shipped
        ? "shipped"
        : progress.counts.inTransit
          ? "inTransit"
          : "ordered",
  );
  // Hovered tracker step; the subdued highlight slides to it, then rests on the selected step.
  const [hover, setHover] = useState<number | null>(null);
  const [listAnim, setListAnim] = useState<"open" | "switch">("open");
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
  // Measured at click time (not on mount), so the start point is where the pill really is now,
  // after fonts and web components have settled.
  const notePill = () => {
    lastPill.current = trkRef.current?.querySelector<HTMLElement>("[data-pill]")?.getBoundingClientRect() ?? null;
  };
  useLayoutEffect(() => {
    const el = trkRef.current?.querySelector<HTMLElement>("[data-pill]");
    const prev = lastPill.current;
    lastPill.current = null;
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
  // Shipped / In transit: most recently shipped first. Delivered: fastest order-to-delivery first.
  const ms = (d?: string | null) => (d ? new Date(d).getTime() : 0);
  const shown = stage
    ? progress.orders
        .filter((o) => o.stage === stage)
        .sort((x, y) =>
          stage === "delivered"
            ? ms(x.deliveredAt) - ms(x.createdAt) - (ms(y.deliveredAt) - ms(y.createdAt))
            : stage === "shipped" || stage === "inTransit"
              ? ms(y.shippedAt) - ms(x.shippedAt)
              : 0,
        )
    : [];

  // Each timeline slot is as wide as its widest pill in the list (plus room for the dots), so
  // pills line up row to row with the least spacing possible. Re-measured as badges render.
  const tableRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const t = tableRef.current;
    if (!t) return;
    const measure = () => {
      const max = [0, 0, 0];
      t.querySelectorAll<HTMLElement>("[data-slot]").forEach((el) => {
        const i = Number(el.dataset.slot);
        max[i] = Math.max(max[i], el.getBoundingClientRect().width);
      });
      max.forEach((m, i) => t.style.setProperty(`--trk-s${i}`, `${Math.ceil(m)}px`));
    };
    measure();
    const ro = new ResizeObserver(measure);
    t.querySelectorAll("[data-slot]").forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  }, [stage, progress]);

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
              .trk-metric-row { display: flex; align-items: center; gap: .75rem; white-space: nowrap; }
              /* The Polaris table renders its rows itself, so animate the whole table: a quick
                 top-to-bottom wipe that replays whenever the stage changes. */
              .trk-tr { display: grid; align-items: center; column-gap: .75rem;
                grid-template-columns: 4.25rem minmax(0, 1fr) 20.5rem minmax(0, 1.3fr) 5.5rem 2rem;
                padding: .5rem .75rem; }
              .trk-tr > div { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
              .trk-num { text-align: end; }
              /* A header label that changes between stages fades in; the rest stay still. */
              .trk-hcell { animation: trk-fade .22s ease both; }
              .trk-empty { display: flex; flex-direction: column; align-items: center; gap: .25rem;
                padding-block: .5rem 1.5rem; animation: trk-empty .45s cubic-bezier(.16,1,.3,1) both; }
              .trk-empty img { display: block; inline-size: 240px; block-size: auto; mix-blend-mode: multiply; }
              @keyframes trk-empty { from { opacity: 0; transform: translateY(6px) scale(.98); } to { opacity: 1; transform: none; } }
              .trk-skel { border-radius: .375rem; background: rgba(0,0,0,.07); animation: trk-skel 1.2s ease-in-out infinite; }
              @keyframes trk-skel { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
              /* Row timeline: pills joined by a dotted track. Every pill but the last sits in a
                 fixed-width step, so pills line up down the column; the dots fill the rest. */
              /* Each slot is sized to its widest pill (measured) plus the dots, so pills line up
                 down the column as tightly as possible; the timeline is centred in its cell. */
              .trk-time-cell { display: flex; justify-content: center; }
              .trk-time-cell.is-wide { grid-column: span 2; }
              .trk-time { display: flex; align-items: center; }
              .trk-time-step, .trk-time-end { display: flex; align-items: center; flex: none; }
              .trk-time-step.is-s0 { inline-size: calc(var(--trk-s0, 5.5rem) + 31px); }
              .trk-time-step.is-s1 { inline-size: calc(var(--trk-s1, 5.5rem) + 31px); }
              .trk-time-end { inline-size: var(--trk-s2, 5.5rem); }
              .trk-slot { display: inline-flex; flex: none; }
              .trk-dots { flex: 1; display: flex; justify-content: center; gap: 3px; }
              .trk-dots > i { inline-size: 3px; block-size: 3px; border-radius: 50%; background: rgba(0,0,0,.22); }
              .trk-track { display: inline-flex; align-items: center; gap: .375rem; max-inline-size: 100%; }
              .trk-carrier { display: block; flex: none; inline-size: 16px; block-size: 16px; object-fit: contain; }
              .trk-td { border-block-end: 1px solid rgba(0,0,0,.07); cursor: pointer; border-radius: .5rem;
                transition: background-color .15s ease; }
              .trk-td:last-child { border-block-end: 0; }
              .trk-td:hover { background: rgba(0,0,0,.035); }
              .trk-body.is-open .trk-td { animation: trk-row .4s cubic-bezier(.16,1,.3,1) both; }
              @keyframes trk-row { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
              .trk-rows { animation: trk-wipe .5s cubic-bezier(.16,1,.3,1) both; }
              .trk-body.is-switch { animation: trk-fade .22s ease both; }
              @keyframes trk-wipe {
                from { clip-path: inset(0 0 100% 0); opacity: 0; transform: translateY(-10px); }
                60% { opacity: 1; }
                to { clip-path: inset(0 0 0 0); opacity: 1; transform: none; }
              }
              @keyframes trk-fade { from { opacity: .35; } to { opacity: 1; } }
              .trk-pop { animation: trk-pop .42s cubic-bezier(.34,1.56,.64,1); }
              @keyframes trk-pop { 0% { transform: scale(1); } 40% { transform: scale(1.3); } 100% { transform: scale(1); } }
              @media (prefers-reduced-motion: reduce) {
                .trk-pop, .trk-rows, .trk-body, .trk-hcell, .trk-td, .trk-empty { animation: none !important; }
                .trk-hl, .trk-pill { transition: none !important; }
              }
              .trk-hl.is-snap { transition: opacity .18s ease; }
              .trk-step { all: unset; box-sizing: border-box; display: block; inline-size: 100%;
                padding-block: 1rem; border-radius: .75rem; cursor: pointer; }
              .trk-step:focus-visible { outline: 2px solid; outline-offset: -2px; }
              .trk-pill-c { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 8px;
                font-size: 12px; font-weight: 650; line-height: 16px; white-space: nowrap; }
              .trk-pill-ordered { background: #1a1a1a; color: #fff; }
              .trk-pill-shipped, .trk-pill-inTransit { background: #a8dcf5; color: #00476b; }
              .trk-pill-delivered { background: #9ee37a; color: #0b4a26; }
              .trk-hl > s-box { display: block; block-size: 100%; inline-size: 100%; }
              .trk-rail { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; inline-size: 100%; }
              .trk-rail > .trk-gap { visibility: hidden; }
              /* Clip each segment at the step edge so neighbouring colours meet in a straight line,
                 exactly where the hover highlight starts and ends. The rounded bar end is pushed
                 past the clip on the outer side and kept on the icon side. */
              .trk-seg { overflow: hidden; }
              /* Shipped = label made, not yet scanned: angled dashes cut from the Polaris bar with a
                 mask. The dash tile repeats with "round", so each run is a whole number of dashes and
                 never ends in a sliver; both ends are cut flat so no rounded tip pokes out. */
              .trk-seg-dash { -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 7 8' preserveAspectRatio='none'%3E%3Cpath d='M2.2 0H6.2L4 8H0Z'/%3E%3C/svg%3E") 0 0 / 7px 100% round no-repeat;
                mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 7 8' preserveAspectRatio='none'%3E%3Cpath d='M2.2 0H6.2L4 8H0Z'/%3E%3C/svg%3E") 0 0 / 7px 100% round no-repeat; mask-repeat: round no-repeat; -webkit-mask-repeat: round no-repeat; }
              .trk-seg-dash > s-progress { margin-inline: -16px !important; }
              .trk-seg-start > s-progress { display: block; margin-inline-start: -16px; }
              .trk-seg-end > s-progress { display: block; margin-inline-end: -16px; }
            `}</style>

      <s-section heading="Shipments">
        <s-button slot="accessory" variant="secondary" icon="calendar" commandFor="trk-range-menu" command="--toggle">
          {RANGES.find((r) => r.key === range)!.label}
        </s-button>
        <s-menu id="trk-range-menu" accessibilityLabel="Time period for shipment metrics">
          {RANGES.map((r) => (
            <s-button key={r.key} icon={r.key === range ? "check" : undefined} onClick={() => pickRange(r.key)}>
              {r.label}
            </s-button>
          ))}
        </s-menu>
        <Suspense key={range} fallback={<MetricsSkeleton />}>
          <Await resolve={metrics}>
            {([cur, prev]) => (
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))" gap="base">
          {[
            { label: "Shipped", hint: "Packages handed to a carrier", now: cur.shipped, prev: prev.shipped },
            { label: "Delivered", hint: "Packages that reached customers", now: cur.delivered, prev: prev.delivered },
            { label: "Avg. days to ship", hint: "From order to shipping label", now: cur.avgDaysToShip, prev: prev.avgDaysToShip, lower: true },
            { label: "Avg. days in transit", hint: "From shipping label to delivery", now: cur.avgDaysInTransit, prev: prev.avgDaysInTransit, lower: true },
          ].map((m) => {
            const d = deltaOf(m.now, m.prev, !!m.lower);
            return (
              <s-box key={m.label} padding="base" borderWidth="base" borderRadius="base">
                <s-stack gap="small-300">
                  <div className="trk-metric-row">
                    <s-heading fontSize="large-300">{m.now === null ? "–" : String(m.now)}</s-heading>
                    {d && <s-badge tone={d.tone}>{d.label}</s-badge>}
                  </div>
                  <s-stack gap="small-500">
                    <s-text type="strong" fontWeight="semibold">{m.label}</s-text>
                    <s-text color="subdued">{m.hint}</s-text>
                  </s-stack>
                </s-stack>
              </s-box>
            );
          })}
        </s-grid>
            )}
          </Await>
        </Suspense>
      </s-section>

      {alerts.length > 0 && <AlertStack alerts={alerts} onDismiss={dismissAlert} />}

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
                  <div className={`trk-seg trk-seg-${side}${st.key === "shipped" ? " trk-seg-dash" : ""}${show ? "" : " trk-gap"}`}>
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
                      onClick={() => {
                        // Opening the list from closed gets the full reveal; switching stages just cross-fades.
                        setListAnim(stage === null ? "open" : "switch");
                        if (!on) {
                          notePill();
                          setStage(st.key);
                        }
                      }}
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
                          {/* Custom pill (by request): Polaris badges can't take a bolder weight. */}
                          <span className={`trk-pill-c trk-pill-${st.key}`}>{st.label}</span>
                          </span>
                        ) : (
                          <s-text type="strong" fontWeight="semibold">{st.label}</s-text>
                        )}
                        <s-text color="subdued">{st.hint}</s-text>
                      </s-stack>
                    </button>
                  </div>
                );
              })}
            </div>
            {stage && (
              <div className="trk-list">
              <s-box paddingBlockStart="base">
                {shown.length ? (
                  <div className="trk-rows">
                    {/* Custom table (by request) with one fixed column layout for every stage, so
                        Customer, timeline and Total stay put when you switch. Polaris type and
                        surfaces inside; the grid itself is custom. */}
                    <div ref={tableRef} className="trk-table" role="table" aria-label={`${STAGES.find((x) => x.key === stage)!.label} orders`}>
                      <s-box background="subdued" borderRadius="base">
                        <div className="trk-tr trk-th" role="row">
                          {[
                            "Order",
                            "Customer",
                            "",
                            stage === "ordered" ? "" : "Tracking",
                            "Total",
                            "",
                          ].map((h, c) => (
                            <div role="columnheader" key={`${c}-${h}`} className={`trk-hcell${c === 4 ? " trk-num" : ""}`}>
                              <s-text color="subdued" fontWeight="medium">{h}</s-text>
                            </div>
                          ))}
                        </div>
                      </s-box>
                      {/* Only the rows re-mount on a stage switch; the header stays put. */}
                      <div key={stage} className={`trk-body is-${listAnim}`}>
                      {shown.map((o, r) => {
                        // Ordered → (Shipped) → days so far, or Ordered → days to delivery.
                        const step = (badge: React.ReactNode, k: string, slot: number) => (
                          <span key={k} className={`trk-time-step is-s${slot}`}>
                            <span className="trk-slot" data-slot={slot}>{badge}</span>
                            <span className="trk-dots" aria-hidden="true"><i /><i /><i /></span>
                          </span>
                        );
                        const timeline = [
                          step(<s-badge icon="order">{shortDate(o.createdAt)}</s-badge>, "o", 0),
                          stage !== "ordered" && stage !== "delivered" && o.shippedAt
                            ? step(<s-badge icon="package">{shortDate(o.shippedAt)}</s-badge>, "s", 1)
                            : null,
                          <span key="end" className="trk-time-end">
                            <span className="trk-slot" data-slot={2}>
                            {stage === "delivered" ? (
                              o.deliveredAt && (
                                <s-badge tone="success" icon="check-circle">{dayCount(o.createdAt, o.deliveredAt)}</s-badge>
                              )
                            ) : (
                              <s-badge tone={o.late ? "warning" : "neutral"} icon="clock">
                                {dayCount(stage === "ordered" || !o.shippedAt ? o.createdAt : o.shippedAt, null)}
                              </s-badge>
                            )}
                            </span>
                          </span>,
                        ];
                        return (
                          <div
                            key={o.id}
                            role="row"
                            className="trk-tr trk-td"
                            style={{ animationDelay: `${Math.min(r, 10) * 40}ms` }}
                            tabIndex={-1}
                            onClick={(e) => {
                              // Whole row opens the order; the tracking link keeps its own target.
                              if ((e.target as HTMLElement).closest("a, s-link, s-button")) return;
                              window.open(o.adminUrl, "_top");
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && e.target === e.currentTarget) window.open(o.adminUrl, "_top");
                            }}
                          >
                            <div role="cell">
                              <s-link href={o.adminUrl} target="_top">{o.name}</s-link>
                            </div>
                            <div role="cell"><s-text>{o.customerName ?? "No customer"}</s-text></div>
                            {/* Ordered rows have no tracking, so the timeline centres across both columns. */}
                            <div role="cell" className={`trk-time-cell${stage === "ordered" ? " is-wide" : ""}`}>
                              <div className="trk-time">{timeline}</div>
                            </div>
                            {stage !== "ordered" && (
                            <div role="cell">
                              {(
                                <span className="trk-track">
                                  <CarrierMark carrier={o.carrier} />
                                  {o.trackingUrl && o.trackingNumber ? (
                                    <s-link href={o.trackingUrl} target="_blank" accessibilityLabel={`Track ${o.trackingNumber} on ${o.carrier ?? "the carrier site"}`}>
                                      {o.trackingNumber}
                                    </s-link>
                                  ) : (
                                    <s-text>{o.trackingNumber ?? ""}</s-text>
                                  )}
                                </span>
                              )}
                            </div>
                            )}
                            <div role="cell" className="trk-num"><s-text>{money(o.total, o.currency)}</s-text></div>
                            <div role="cell" className="trk-num">
                              {o.removable && (
                                <s-button
                                  variant="tertiary"
                                  icon="x"
                                  accessibilityLabel={`Remove ${o.name} from the tracker`}
                                  commandFor="trk-remove-modal"
                                  command="--show"
                                  onClick={() => setRemoving({ id: o.id, name: o.name })}
                                />
                              )}
                            </div>
                          </div>
                        );
                      })}
                      </div>
                    </div>
                  </div>
                ) : (
                  EMPTY[stage] ? (
                    // Caught-up state for this stage: illustration and a short line, centred.
                    <div key={stage} className="trk-empty">
                      <img src={EMPTY[stage]!.img} alt="" width={240} height={180} />
                      <s-text color="subdued">{EMPTY[stage]!.text}</s-text>
                    </div>
                  ) : (
                    <s-paragraph color="subdued">No orders at this stage.</s-paragraph>
                  )
                )}
              </s-box>
              </div>
            )}
          </>
        ) : (
          <s-paragraph color="subdued">No orders in process right now.</s-paragraph>
        )}
      </s-section>

      <s-modal id="trk-remove-modal" heading="Remove from tracker?">
        <s-paragraph>
          {`${removing?.name ?? "This order"} and its alerts will be hidden from Store Notice. Nothing changes in Shopify.`}
        </s-paragraph>
        <s-button slot="primary-action" variant="primary" tone="critical" commandFor="trk-remove-modal" command="--hide" onClick={removeOrder}>
          Remove
        </s-button>
        <s-button slot="secondary-actions" commandFor="trk-remove-modal" command="--hide">
          Cancel
        </s-button>
      </s-modal>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
