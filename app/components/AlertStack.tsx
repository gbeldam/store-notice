import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Severity } from "../lib/notices";

export type TrackerAlert = {
  key: string;
  severity: Severity;
  title: string;
  detail: string;
  action?: string;
  adminUrl: string;
  trackingUrl?: string | null;
};

const TONE: Record<Severity, "critical" | "warning" | "info" | "success"> = {
  urgent: "critical",
  warning: "warning",
  info: "info",
  good: "success",
};

/**
 * Polaris banners, stacked. Collapsed, only the top banner shows, with the next two peeking
 * out underneath like a deck; clicking the stack (anywhere but a button or link) unfolds
 * it into the full list. Stacking and motion are custom; each card is a real s-banner.
 */
export function AlertStack({ alerts, onDismiss }: { alerts: TrackerAlert[]; onDismiss: (a: TrackerAlert) => void }) {
  const [open, setOpen] = useState(false);
  // After "Show less", the pill stays hidden until the cursor leaves the stack, so it doesn't
  // reappear as "Show all" under the cursor.
  const [pillOff, setPillOff] = useState(false);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const topRef = useRef<HTMLDivElement>(null);
  const [topH, setTopH] = useState<number | null>(null);
  const list = alerts.filter((a) => !gone.has(a.key));
  const stacked = !open && list.length > 1;
  const topKey = list[0]?.key;

  // Peeking cards are cut to the top card's height, so a taller card behind never shows more
  // than its edge.
  useEffect(() => {
    const el = topRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setTopH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [topKey]);

  // FLIP the pill: remember where it was, then glide it from there to its new spot.
  const pillRef = useRef<HTMLDivElement>(null);
  const pillFrom = useRef<number | null>(null);
  const deckRef = useRef<HTMLDivElement>(null);
  const cardsFrom = useRef<Map<string, number> | null>(null);
  const toggle = (next: boolean) => {
    pillFrom.current = next ? (pillRef.current?.getBoundingClientRect().top ?? null) : null;
    setPillOff(!next);
    // Closing: remember where each card sits in the open list, so it can slide back into the deck.
    if (!next && deckRef.current) {
      cardsFrom.current = new Map(
        [...deckRef.current.querySelectorAll<HTMLElement>("[data-key]")].map((el) => [el.dataset.key!, el.getBoundingClientRect().top]),
      );
    }
    setOpen(next);
  };
  useLayoutEffect(() => {
    const el = pillRef.current;
    const from = pillFrom.current;
    pillFrom.current = null;
    if (!el || from === null || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const dy = from - el.getBoundingClientRect().top;
    if (dy) el.animate([{ transform: `translate(-50%, ${dy}px)` }, { transform: "translate(-50%, 0)" }], { duration: 420, easing: "cubic-bezier(.22,1,.36,1)" });
  }, [open]);

  // Mirror of the open animation: each card glides up from its row in the list to its place
  // in the deck, the lowest ones a beat later.
  useLayoutEffect(() => {
    const from = cardsFrom.current;
    cardsFrom.current = null;
    if (open || !from || !deckRef.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    deckRef.current.querySelectorAll<HTMLElement>("[data-key]").forEach((el, k) => {
      const top = from.get(el.dataset.key!);
      if (top === undefined) return;
      const dy = top - el.getBoundingClientRect().top;
      if (!dy) return;
      const end = getComputedStyle(el).transform;
      const base = end === "none" ? "" : end;
      el.animate(
        [
          { transform: `translateY(${dy}px) ${base}` },
          { transform: base || "none" },
        ],
        { duration: 420, delay: Math.min(k, 6) * 25, easing: "cubic-bezier(.22,1,.36,1)", fill: "backwards" },
      );
    });
  }, [open]);

  if (!list.length) return null;

  const unfold = (e: React.MouseEvent) => {
    if (!stacked) return;
    const hitControl = e.nativeEvent
      .composedPath()
      .some((n) => n instanceof HTMLElement && /^(BUTTON|A|S-BUTTON|S-LINK)$/.test(n.tagName));
    if (!hitControl) toggle(true);
  };

  return (
    <div
      className={`als${open && list.length > 1 ? " is-open" : ""}${stacked ? " is-stacked" : ""}${pillOff ? " pill-off" : ""}`}
      onMouseLeave={() => setPillOff(false)}
    >
      <style>{`
        .als-deck { display: grid; position: relative; }
        .als-card { grid-area: 1 / 1; transform-origin: 50% 0;
          transition: transform .38s cubic-bezier(.22,1,.36,1), opacity .25s ease; }
        .als-deck.is-stacked { cursor: pointer; padding-block-end: calc(min(var(--n), 2) * 8px); }
        /* Cards behind shrink from their bottom edge, so the full offset shows as a visible lip
           under the top banner (scaling from the top used to eat most of it). */
        .als-deck.is-stacked .als-card:not(:first-child) { overflow: hidden; block-size: var(--h);
          transform-origin: 50% 100%; border-radius: .75rem;
          transform: translateY(calc(var(--k) * 8px)) scale(calc(1 - var(--k) * .035)); pointer-events: none; }
        .als-deck.is-stacked .als-card:nth-child(n+4) { opacity: 0; }
        /* Each card further down the deck is a touch darker, so the layers read as a stack. */
        .als-deck.is-stacked .als-card:not(:first-child) { filter: brightness(calc(1 - var(--k) * .07)); }
        .als-deck.is-stacked:hover .als-card:not(:first-child) {
          transform: translateY(calc(var(--k) * 11px)) scale(calc(1 - var(--k) * .035)); }
        .als-deck.is-open { display: flex; flex-direction: column; gap: .5rem; }
        .als-deck.is-open .als-card:not(:first-child) { animation: als-in .42s cubic-bezier(.22,1,.36,1) both;
          animation-delay: calc(min(var(--k), 6) * 45ms); }
        @keyframes als-in { from { opacity: 0; transform: translateY(-12px) scale(.98); } to { opacity: 1; transform: none; } }
        .als { position: relative; }
        /* One pill under the stack, centred. Stacked: a hover hint ("Show all N alerts").
           Open: the "Show less" control. It glides down with the stack as it unfolds. */
        .als.is-open { padding-block-end: 2.25rem; }
        /* The pill's row (with the 6px gap above it) is part of the stack's hover area, so the
           cursor can move straight down onto the pill without it disappearing. */
        .als-pillrow { position: absolute; inset-inline-start: 50%; transform: translateX(-50%);
          inset-block-start: 100%; padding-block-start: 6px; z-index: 5; }
        .als.is-open .als-pillrow { inset-block-start: auto; inset-block-end: 0; }
        .als-pill { all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: .25rem;
          white-space: nowrap; padding: .25rem .5rem; border-radius: .5rem; background: #303030; color: #fff;
          font-size: .75rem; line-height: 1rem; font-weight: 550; box-shadow: 0 4px 12px rgba(26,26,26,.18);
          opacity: 0; transform: translateY(-4px); cursor: pointer;
          /* Short delay before hiding, so the cursor can cross from the stack onto the pill. */
          transition: opacity .16s ease .15s, transform .2s cubic-bezier(.22,1,.36,1) .15s, background-color .15s ease; }
        .als.is-stacked:hover .als-pill { opacity: 1; transform: none; transition-delay: .35s, .35s, 0s; }
        .als-pill:hover, .als-pill:focus-visible { opacity: 1; transform: none; transition-delay: 0s; background: #1a1a1a; }
        .als.is-open .als-pill { opacity: 1; transform: none; }
        .als.is-open .als-pill:hover { background: #1a1a1a; }
        .als-pill:focus-visible { outline: 2px solid #303030; outline-offset: 2px; }
        .als.pill-off .als-pill { opacity: 0 !important; transition: none !important; pointer-events: none; }
        .als-pill s-icon { display: block; filter: brightness(0) invert(1); }
        @media (prefers-reduced-motion: reduce) { .als-card { transition: none; animation: none !important; } }
      `}</style>
      {/* Clicking the deck is a mouse shortcut; keyboard users get the pill button below. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
      <div
        ref={deckRef}
        className={`als-deck ${stacked ? "is-stacked" : "is-open"}`}
        style={{ "--n": list.length - 1, "--h": topH ? `${topH}px` : "auto" } as React.CSSProperties}
        onClick={unfold}
      >
        {list.map((a, k) => (
          <div
            key={a.key}
            ref={k === 0 ? topRef : undefined}
            data-key={a.key}
            className="als-card"
            style={{ "--k": k, zIndex: list.length - k } as React.CSSProperties}
            aria-hidden={stacked && k > 0 ? true : undefined}
          >
            <s-banner
              tone={TONE[a.severity]}
              heading={a.title}
              dismissible
              onDismiss={() => onDismiss(a)}
              onAfterHide={() => setGone((g) => new Set(g).add(a.key))}
            >
              {a.detail}
              {a.action ? ` ${a.action}` : ""}
              <s-button slot="secondary-actions" href={a.adminUrl} target="_top">
                View order
              </s-button>
              {a.trackingUrl && (
                <s-button slot="secondary-actions" href={a.trackingUrl} target="_blank">
                  Track package
                </s-button>
              )}
            </s-banner>
          </div>
        ))}
      </div>
      {list.length > 1 && (
        <div className="als-pillrow" ref={pillRef}>
          {open ? (
            <button type="button" className="als-pill" onClick={() => toggle(false)}>
              <s-icon type="arrow-up" size="small" />
              Show less
            </button>
          ) : (
            <button type="button" className="als-pill" onClick={() => toggle(true)}>
              {`Show all ${list.length} alerts`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
