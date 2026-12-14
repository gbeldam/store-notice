import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useEffect } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { rulesFor, trackerAlerts } from "../lib/tracking-rules.server";
import { SECTION_LABELS, type Severity } from "../lib/notices";

/** Every tracker alert, active and dismissed, so nothing closed on the tracker is lost. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shopRow = await db.shop.findUnique({ where: { domain: session.shop } });
  const { alerts } = await trackerAlerts(session.shop, { rules: rulesFor(shopRow?.rules) });
  return { alerts };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const key = String(form.get("key") ?? "");
  if (!key) return { ok: false, message: "Missing alert" };
  if (form.get("intent") === "restore") {
    await db.dismissedNotice.deleteMany({ where: { shop, key } });
    return { ok: true, message: "Alert restored to the tracker" };
  }
  await db.dismissedNotice.upsert({ where: { shop_key: { shop, key } }, create: { shop, key }, update: {} });
  return { ok: true, message: "Alert dismissed" };
};

const TONE: Record<Severity, "critical" | "warning" | "info" | "success"> = {
  urgent: "critical",
  warning: "warning",
  info: "info",
  good: "success",
};

export default function Alerts() {
  const { alerts } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  useEffect(() => {
    if (fetcher.data?.message) shopify.toast.show(fetcher.data.message, { isError: !fetcher.data.ok });
  }, [fetcher.data, shopify]);

  const active = alerts.filter((a) => !a.dismissedAt);
  const dismissed = alerts.filter((a) => a.dismissedAt);

  const table = (rows: typeof alerts, mode: "dismiss" | "restore") => (
    <s-table>
      <s-table-header-row>
        <s-table-header listSlot="kicker">Status</s-table-header>
        <s-table-header listSlot="primary">Alert</s-table-header>
        <s-table-header listSlot="secondary">Order</s-table-header>
        <s-table-header>{mode === "restore" ? "Dismissed" : ""}</s-table-header>
        <s-table-header />
      </s-table-header-row>
      <s-table-body>
        {rows.map((a) => (
          <s-table-row key={a.key}>
            <s-table-cell>
              <s-badge tone={TONE[a.severity]}>{SECTION_LABELS[a.severity]}</s-badge>
            </s-table-cell>
            <s-table-cell>
              <s-stack gap="small-500">
                <s-text type="strong">{a.title}</s-text>
                <s-text color="subdued">{a.detail}</s-text>
              </s-stack>
            </s-table-cell>
            <s-table-cell>
              <s-link href={a.adminUrl} target="_top">{a.orderName}</s-link>
            </s-table-cell>
            <s-table-cell>
              {a.dismissedAt ? new Date(a.dismissedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : ""}
            </s-table-cell>
            <s-table-cell>
              <s-button
                variant="tertiary"
                onClick={() => fetcher.submit({ intent: mode, key: a.key }, { method: "post" })}
              >
                {mode === "restore" ? "Restore" : "Dismiss"}
              </s-button>
            </s-table-cell>
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );

  return (
    <s-page heading="Alerts">
      <s-section heading={`Active (${active.length})`}>
        {active.length ? (
          table(active, "dismiss")
        ) : (
          <s-paragraph color="subdued">No active alerts. Shipments that stall, run late or fail will show up here.</s-paragraph>
        )}
      </s-section>
      <s-section heading={`Dismissed (${dismissed.length})`}>
        {dismissed.length ? (
          table(dismissed, "restore")
        ) : (
          <s-paragraph color="subdued">Alerts you dismiss on the tracker land here, so you can bring them back.</s-paragraph>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
