import db from "../db.server";
import { rulesFor, shippingStats, trackingNotices } from "./tracking-rules.server";
import { SECTION_LABELS, type NoticeItem, type Severity } from "./notices";

export type DigestKind = "daily" | "weekly";

const DAY = 86_400_000;

export { SECTION_LABELS } from "./notices";

export async function buildDigest(shop: string, kind: DigestKind, now = new Date()) {
  const shopRow = await db.shop.findUnique({ where: { domain: shop } });
  const periodEnd = now;
  const periodStart = new Date(now.getTime() - (kind === "weekly" ? 7 : 1) * DAY);

  const items = await trackingNotices(shop, {
    now,
    since: periodStart,
    rules: rulesFor(shopRow?.rules),
    includeStale: kind === "weekly",
  });
  const stats = await shippingStats(shop, periodStart, periodEnd);
  const summary = summarise(items, stats, kind);

  return db.digest.create({
    data: { shop, kind, periodStart, periodEnd, summary, items: { notices: items, stats } as any },
  });
}

export function summarise(items: NoticeItem[], stats: Awaited<ReturnType<typeof shippingStats>>, kind: DigestKind) {
  const n = (s: Severity) => items.filter((i) => i.severity === s).length;
  const parts: string[] = [];
  const needs = n("urgent");
  const watch = n("warning");
  if (needs) parts.push(`${needs} order${needs === 1 ? " needs" : "s need"} attention`);
  if (watch) parts.push(`${watch} to keep an eye on`);
  if (stats.delivered) parts.push(`${stats.delivered} delivered`);
  if (!parts.length) parts.push(kind === "weekly" ? "A quiet week — nothing needs you" : "All quiet — nothing needs you today");
  return parts.join(" · ");
}

// ---- email ----------------------------------------------------------------

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const COLORS: Record<Severity, string> = { urgent: "#c4320a", warning: "#b58100", info: "#4a5f7a", good: "#1f7a3f" };

export function renderDigestEmail(opts: {
  shopName: string;
  kind: DigestKind;
  summary: string;
  notices: NoticeItem[];
  stats: Awaited<ReturnType<typeof shippingStats>>;
  appUrl?: string;
}) {
  const { shopName, kind, summary, notices, stats } = opts;
  const order: Severity[] = ["urgent", "warning", "info", "good"];

  const sections = order
    .map((sev) => {
      const list = notices.filter((i) => i.severity === sev);
      if (!list.length) return "";
      // Keep good news short — it's reassurance, not a to-do list.
      const shown = sev === "good" ? list.slice(0, 8) : list;
      const more = list.length - shown.length;
      return `
        <tr><td style="padding:24px 0 8px;font:600 13px/1.2 -apple-system,Segoe UI,sans-serif;letter-spacing:.04em;text-transform:uppercase;color:${COLORS[sev]}">
          ${esc(SECTION_LABELS[sev])} (${list.length})
        </td></tr>
        ${shown
          .map(
            (i) => `
        <tr><td style="padding:12px 14px;border:1px solid #e6e2da;border-left:3px solid ${COLORS[sev]};border-radius:8px;background:#fff">
          <div style="font:600 15px/1.35 -apple-system,Segoe UI,sans-serif;color:#1f1c1c">
            <a href="${esc(i.adminUrl)}" style="color:#1f1c1c;text-decoration:none">${esc(i.title)}</a>
            ${i.customerName ? `<span style="font-weight:400;color:#6b645c"> · ${esc(i.customerName)}</span>` : ""}
          </div>
          <div style="font:14px/1.45 -apple-system,Segoe UI,sans-serif;color:#4a443e;margin-top:4px">${esc(i.detail)}</div>
          ${i.action ? `<div style="font:14px/1.45 -apple-system,Segoe UI,sans-serif;color:#1f1c1c;margin-top:6px">→ ${esc(i.action)}</div>` : ""}
          ${
            i.trackingUrl
              ? `<div style="margin-top:8px"><a href="${esc(i.trackingUrl)}" style="font:13px -apple-system,Segoe UI,sans-serif;color:#4a5f7a">Track ${esc(i.trackingNumber ?? "")}</a></div>`
              : ""
          }
        </td></tr>
        <tr><td style="height:8px"></td></tr>`,
          )
          .join("")}
        ${more > 0 ? `<tr><td style="font:13px -apple-system,Segoe UI,sans-serif;color:#6b645c">+ ${more} more delivered</td></tr>` : ""}`;
    })
    .join("");

  const statLine = [
    `${stats.shipped} shipped`,
    `${stats.delivered} delivered`,
    stats.avgDaysToShip !== null ? `${stats.avgDaysToShip}d avg to ship` : null,
    stats.avgDaysInTransit !== null ? `${stats.avgDaysInTransit}d avg in transit` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const title = `${shopName} — ${kind === "weekly" ? "weekly" : "daily"} order tracking`;
  const html = `<!doctype html><html><body style="margin:0;background:#f6f3ee">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f3ee"><tr><td align="center" style="padding:28px 16px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">
      <tr><td style="font:13px -apple-system,Segoe UI,sans-serif;color:#6b645c">${esc(title)}</td></tr>
      <tr><td style="padding-top:6px;font:700 22px/1.3 -apple-system,Segoe UI,sans-serif;color:#1f1c1c">${esc(summary)}</td></tr>
      <tr><td style="padding-top:6px;font:13px -apple-system,Segoe UI,sans-serif;color:#6b645c">${esc(statLine)}</td></tr>
      ${sections || `<tr><td style="padding:24px 0;font:15px -apple-system,Segoe UI,sans-serif;color:#4a443e">Nothing to flag.</td></tr>`}
      <tr><td style="padding-top:28px;font:12px -apple-system,Segoe UI,sans-serif;color:#9a928a">Sent by Store Notice${opts.appUrl ? ` · <a href="${esc(opts.appUrl)}" style="color:#9a928a">Settings</a>` : ""}</td></tr>
    </table>
  </td></tr></table></body></html>`;

  const text = [
    title,
    summary,
    statLine,
    ...order.flatMap((sev) => {
      const list = notices.filter((i) => i.severity === sev);
      return list.length
        ? ["", `${SECTION_LABELS[sev].toUpperCase()} (${list.length})`, ...list.map((i) => `- ${i.title}: ${i.detail}${i.action ? ` → ${i.action}` : ""}`)]
        : [];
    }),
  ].join("\n");

  return { subject: `${summary} — ${shopName}`, html, text };
}

/** Send via Resend (https://resend.com). Needs RESEND_API_KEY and DIGEST_FROM ("Store Notice <digest@yourdomain>"). */
export async function sendDigest(digestId: string, to?: string) {
  const digest = await db.digest.findUniqueOrThrow({ where: { id: digestId } });
  const shop = await db.shop.findUnique({ where: { domain: digest.shop } });
  const recipient = to || shop?.digestEmail;
  if (!recipient) return { ok: false, error: "No digest email set" };
  if (!process.env.RESEND_API_KEY || !process.env.DIGEST_FROM) return { ok: false, error: "Email isn't configured (RESEND_API_KEY / DIGEST_FROM)" };

  const payload = digest.items as any;
  const email = renderDigestEmail({
    shopName: shop?.name || digest.shop,
    kind: digest.kind as DigestKind,
    summary: digest.summary || "",
    notices: payload?.notices ?? [],
    stats: payload?.stats ?? { shipped: 0, delivered: 0, avgDaysToShip: null, avgDaysInTransit: null },
    appUrl: `https://admin.shopify.com/store/${digest.shop.replace(/\.myshopify\.com$/, "")}/apps`,
  });

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.DIGEST_FROM, to: [recipient], subject: email.subject, html: email.html, text: email.text }),
  });

  if (!res.ok) {
    const error = `${res.status} ${await res.text()}`.slice(0, 500);
    await db.digest.update({ where: { id: digestId }, data: { sendError: error } });
    return { ok: false, error };
  }
  await db.digest.update({ where: { id: digestId }, data: { sentAt: new Date(), sentTo: recipient, sendError: null } });
  return { ok: true };
}
