import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { handleStoreWebhook, logWebhook, normaliseTopic } from "../lib/webhooks.server";

/** Orders, fulfillments, tracking events and checkouts. Raw payload is always logged first. */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId } = await authenticate.webhook(request);
  const t = normaliseTopic(String(topic));

  const isNew = await logWebhook(shop, t, webhookId, payload);
  if (!isNew) return new Response();

  try {
    await handleStoreWebhook(shop, t, payload);
  } catch (error) {
    // Raw payload is saved, so this can be reprocessed — don't make Shopify retry forever.
    console.error(`[webhook] ${t} for ${shop} failed`, error);
  }
  return new Response();
};
