import { register } from "@shopify/web-pixels-extension";

/**
 * Store Notice pixel.
 *
 * Captures every customer event Shopify emits (standard + DOM events) and sends it to the app,
 * with session-level attribution (landing page, referrer, UTM tags, ad click ids) attached so
 * orders and abandoned checkouts can be tied back to the source that brought the visitor in.
 *
 * Commerce fields (product, cart, checkout ids/values) are extracted server-side so the pixel
 * stays thin and the parsing can change without redeploying the extension.
 */

const SESSION_KEY = "sp_session";
const FIRST_TOUCH_KEY = "sp_first_touch";
const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_BEACON_BYTES = 60_000;

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;
const CLICK_ID_KEYS = ["fbclid", "gclid", "gbraid", "wbraid", "ttclid", "msclkid", "twclid", "li_fat_id", "epik", "sccid", "irclickid"];

type Touch = {
  landingUrl: string;
  referrer: string;
  utm: Partial<Record<(typeof UTM_KEYS)[number], string>>;
  clickIds: Record<string, string>;
  at: string;
};

type Session = Touch & { id: string; lastActivity: number };

type OutEvent = {
  id: string;
  name: string;
  timestamp: string;
  clientId?: string;
  sessionId?: string;
  url?: string;
  referrer?: string;
  title?: string;
  session?: Touch;
  firstTouch?: Touch;
  customerId?: string;
  data?: unknown;
  context?: unknown;
};

const uid = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;

function parseTouch(href: string | undefined, referrer: string | undefined): Touch {
  const touch: Touch = { landingUrl: href ?? "", referrer: referrer ?? "", utm: {}, clickIds: {}, at: new Date().toISOString() };
  try {
    const url = new URL(href ?? "");
    for (const key of UTM_KEYS) {
      const v = url.searchParams.get(key);
      if (v) touch.utm[key] = v.slice(0, 200);
    }
    for (const key of CLICK_ID_KEYS) {
      const v = url.searchParams.get(key);
      if (v) touch.clickIds[key] = v.slice(0, 300);
    }
  } catch {
    // ignore unparsable URLs
  }
  return touch;
}

function hostOf(href: string | undefined) {
  try {
    return new URL(href ?? "").hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** A touch is "new traffic" if it carries campaign tags/click ids, or arrives from another site. */
function isCampaignTouch(touch: Touch) {
  if (Object.keys(touch.utm).length || Object.keys(touch.clickIds).length) return true;
  const ref = hostOf(touch.referrer);
  return Boolean(ref) && ref !== hostOf(touch.landingUrl) && !ref.endsWith("shopify.com") && !ref.endsWith("shop.app");
}

function sameSource(a: Touch, b: Touch) {
  return (
    JSON.stringify(a.utm) === JSON.stringify(b.utm) &&
    JSON.stringify(a.clickIds) === JSON.stringify(b.clickIds) &&
    hostOf(a.referrer) === hostOf(b.referrer)
  );
}

/** Drop typed values from DOM events (inputs, forms) — we want behaviour, not what people type. */
function scrubElement(el: any): any {
  if (!el || typeof el !== "object") return el;
  const { value, ...rest } = el;
  if (Array.isArray(rest.elements)) rest.elements = rest.elements.map(scrubElement);
  return rest;
}

/** Keep checkout behaviour + geography, drop direct contact details (those arrive via webhooks). */
function scrubCheckout(checkout: any): any {
  if (!checkout || typeof checkout !== "object") return checkout;
  const place = (a: any) => (a ? { city: a.city, province: a.provinceCode ?? a.province, country: a.countryCode ?? a.country, zip: a.zip ? String(a.zip).slice(0, 3) : undefined } : a);
  const { email, phone, smsMarketingPhone, shippingAddress, billingAddress, ...rest } = checkout;
  return {
    ...rest,
    hasEmail: Boolean(email),
    hasPhone: Boolean(phone),
    shippingAddress: place(shippingAddress),
    billingAddress: place(billingAddress),
  };
}

function scrubData(name: string, data: any) {
  if (!data || typeof data !== "object") return data;
  if (data.element) return { ...data, element: scrubElement(data.element) };
  if (data.checkout) return { ...data, checkout: scrubCheckout(data.checkout) };
  return data;
}

register(({ analytics, browser, init, settings }) => {
  const ingestUrl = settings?.ingestUrl as string | undefined;
  const shop = settings?.shop as string | undefined;
  if (!ingestUrl || !shop) return;

  const customerId = (init?.data?.customer as any)?.id as string | undefined;

  let session: Session | null = null;
  let firstTouch: Touch | null = null;

  const loaded = (async () => {
    try {
      const raw = await browser.localStorage.getItem(SESSION_KEY);
      if (raw) session = JSON.parse(raw);
    } catch {
      session = null;
    }
    try {
      const raw = await browser.localStorage.getItem(FIRST_TOUCH_KEY);
      if (raw) firstTouch = JSON.parse(raw);
    } catch {
      firstTouch = null;
    }
  })();

  let lastPersist = 0;
  const persist = (force = false) => {
    if (!session) return;
    const now = Date.now();
    if (!force && now - lastPersist < 15_000) return;
    lastPersist = now;
    browser.localStorage.setItem(SESSION_KEY, JSON.stringify(session)).catch(() => {});
  };

  /** Start a new session when idle > 30 min, none exists, or a different campaign/referrer lands. */
  const touchSession = (href?: string, referrer?: string, isPageView = false) => {
    const now = Date.now();
    const touch = parseTouch(href, referrer);
    const expired = !session || now - session.lastActivity > SESSION_IDLE_MS;
    const newSource = isPageView && session && isCampaignTouch(touch) && !sameSource(session, touch);

    if (expired || newSource) {
      session = { ...touch, id: uid(), lastActivity: now };
      persist(true);
    } else if (session) {
      session.lastActivity = now;
      persist();
    }

    if (!firstTouch && isPageView) {
      firstTouch = touch;
      browser.localStorage.setItem(FIRST_TOUCH_KEY, JSON.stringify(firstTouch)).catch(() => {});
    }
  };

  // ---- sending -----------------------------------------------------------
  let queue: OutEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!queue.length) return;
    const events = queue;
    queue = [];

    // Split into beacon-sized chunks
    let chunk: OutEvent[] = [];
    let size = 0;
    const send = (batch: OutEvent[]) => {
      const body = JSON.stringify({ v: 1, shop, events: batch });
      browser.sendBeacon(ingestUrl, body).catch(() => {
        fetch(ingestUrl, { method: "POST", body, keepalive: true }).catch(() => {});
      });
    };
    for (const ev of events) {
      const len = JSON.stringify(ev).length;
      if (size + len > MAX_BEACON_BYTES && chunk.length) {
        send(chunk);
        chunk = [];
        size = 0;
      }
      chunk.push(ev);
      size += len;
    }
    if (chunk.length) send(chunk);
  };

  /** Standard events (and link clicks/form submits that may navigate away) go out immediately. */
  const isUrgent = (name: string, data: any) =>
    !name.startsWith("input_") && (name !== "clicked" || Boolean(data?.element?.href));

  analytics.subscribe("all_events", async (event: any) => {
    await loaded;

    const ctx = event.context ?? init?.context;
    const loc = ctx?.document?.location;
    const href: string | undefined = loc?.href;
    const referrer: string | undefined = ctx?.document?.referrer;
    const isPageView = event.name === "page_viewed";

    touchSession(href, referrer, isPageView);

    const keepContext = isPageView || event.name === "checkout_completed" || event.name === "checkout_started";
    const attachFirstTouch = event.name === "checkout_completed" || event.name === "checkout_started";

    queue.push({
      id: event.id,
      name: event.name,
      timestamp: event.timestamp,
      clientId: event.clientId,
      sessionId: session?.id,
      url: href,
      referrer,
      title: ctx?.document?.title,
      session: session
        ? { landingUrl: session.landingUrl, referrer: session.referrer, utm: session.utm, clickIds: session.clickIds, at: session.at }
        : undefined,
      firstTouch: attachFirstTouch && firstTouch ? firstTouch : undefined,
      customerId,
      data: scrubData(event.name, event.data),
      context: keepContext
        ? { navigator: ctx?.navigator, window: ctx?.window ? { innerWidth: ctx.window.innerWidth, innerHeight: ctx.window.innerHeight, screen: ctx.window.screen } : undefined }
        : undefined,
    });

    if (isUrgent(event.name, event.data)) {
      flush();
    } else if (!timer) {
      timer = setTimeout(flush, 1500);
    }
  });
});
