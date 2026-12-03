import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useRevalidator } from "react-router";
import { useEffect } from "react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";

/** Raw feed of the latest pixel events — for checking the pixel works and seeing journeys. */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const name = url.searchParams.get("name") || undefined;
  const sessionId = url.searchParams.get("session") || undefined;

  const events = await db.pixelEvent.findMany({
    where: { shop: session.shop, ...(name ? { name } : {}), ...(sessionId ? { sessionId } : {}) },
    orderBy: { occurredAt: "desc" },
    take: 150,
    select: {
      id: true, name: true, occurredAt: true, path: true, sessionId: true, utmSource: true, landingReferrer: true,
      value: true, currency: true, productId: true, checkoutToken: true,
    },
  });

  return {
    filter: { name, sessionId },
    events: events.map((e) => ({
      ...e,
      occurredAt: e.occurredAt.toISOString(),
      value: e.value ? Number(e.value) : null,
      source: e.utmSource || hostOf(e.landingReferrer) || "direct",
    })),
  };
};

function hostOf(url: string | null) {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, "") : "";
  } catch {
    return "";
  }
}

export default function Events() {
  const { events, filter } = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();

  // Refresh every 10s so you can watch your own test visit come through.
  useEffect(() => {
    const t = setInterval(() => revalidator.revalidate(), 10_000);
    return () => clearInterval(t);
  }, [revalidator]);

  return (
    <s-page heading="Live events">
      {(filter.name || filter.sessionId) && (
        <s-button slot="secondary-actions" href="/app/events">
          Clear filter
        </s-button>
      )}
      <s-section>
        <s-paragraph color="subdued">
          The latest {events.length} events from the pixel. Updates every 10 seconds. Select an event name or session to filter.
        </s-paragraph>
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Event</s-table-header>
            <s-table-header>When</s-table-header>
            <s-table-header>Page</s-table-header>
            <s-table-header>Source</s-table-header>
            <s-table-header format="currency">Value</s-table-header>
            <s-table-header>Session</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {events.map((e) => (
              <s-table-row key={e.id}>
                <s-table-cell>
                  <s-link href={`/app/events?name=${encodeURIComponent(e.name)}`}>{e.name.replace(/_/g, " ")}</s-link>
                </s-table-cell>
                <s-table-cell>{new Date(e.occurredAt).toLocaleTimeString()}</s-table-cell>
                <s-table-cell>{e.path ?? ""}</s-table-cell>
                <s-table-cell>{e.source}</s-table-cell>
                <s-table-cell>{e.value !== null ? `${e.value.toFixed(2)} ${e.currency ?? ""}` : ""}</s-table-cell>
                <s-table-cell>
                  {e.sessionId ? (
                    <s-link href={`/app/events?session=${encodeURIComponent(e.sessionId)}`}>{e.sessionId.slice(-6)}</s-link>
                  ) : (
                    ""
                  )}
                </s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
