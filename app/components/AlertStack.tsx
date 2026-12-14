import { useEffect, useRef, useState } from "react";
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

  if (!list.length) return null;

  const unfold = (e: React.MouseEvent) => {
    if (!stacked) return;
    const hitControl = e.nativeEvent
      .composedPath()
      .some((n) => n instanceof HTMLElement && /^(BUTTON|A|S-BUTTON|S-LINK)$/.test(n.tagName));
    if (!hitControl) setOpen(true);
  };

  return (
    <div className="als">
      <style>{`
        .als-deck { display: grid; position: relative; }
        .als-card { grid-area: 1 / 1; transform-origin: 50% 0;
          transition: transform .38s cubic-bezier(.22,1,.36,1), opacity .25s ease; }
        .als-deck.is-stacked { cursor: pointer; padding-block-end: calc(min(var(--n), 2) * 8px); }
        .als-deck.is-stacked .als-card:not(:first-child) { overflow: hidden; block-size: var(--h);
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
        /* Hover hint under the stack, centred; "Show less" sits in the same spot when open. */
        .als-tip { position: absolute; inset-block-start: calc(100% + 6px); inset-inline-start: 50%; z-index: 5;
          transform: translate(-50%, -4px); opacity: 0; pointer-events: none; white-space: nowrap;
          padding: .25rem .5rem; border-radius: .5rem; background: #303030; color: #fff;
          font-size: .75rem; line-height: 1rem; font-weight: 550; box-shadow: 0 4px 12px rgba(26,26,26,.18);
          transition: opacity .16s ease, transform .2s cubic-bezier(.22,1,.36,1); transition-delay: 0s; }
        .als-deck.is-stacked:hover + .als-tip { opacity: 1; transform: translate(-50%, 0); transition-delay: .35s; }
        .als-foot { display: flex; justify-content: center; padding-block-start: .25rem; }
        @media (prefers-reduced-motion: reduce) { .als-card { transition: none; animation: none !important; } }
      `}</style>
      <div
        className={`als-deck ${stacked ? "is-stacked" : "is-open"}`}
        style={{ "--n": list.length - 1, "--h": topH ? `${topH}px` : "auto" } as React.CSSProperties}
        onClick={unfold}
        role={stacked ? "button" : undefined}
        tabIndex={stacked ? 0 : undefined}
        aria-label={stacked ? `Show all ${list.length} alerts` : undefined}
        onKeyDown={(e) => {
          if (stacked && (e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {list.map((a, k) => (
          <div
            key={a.key}
            ref={k === 0 ? topRef : undefined}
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
      {stacked && (
        <div className="als-tip" role="tooltip">
          {`Show all ${list.length} alerts`}
        </div>
      )}
      {open && list.length > 1 && (
        <div className="als-foot">
          <s-button variant="tertiary" icon="chevron-up" onClick={() => setOpen(false)}>
            Show less
          </s-button>
        </div>
      )}
    </div>
  );
}
