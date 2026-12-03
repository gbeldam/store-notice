import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { normaliseTopic, redactCustomer, redactShop } from "../lib/webhooks.server";

/** Mandatory privacy webhooks (customers/data_request, customers/redact, shop/redact). */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);
  const t = normaliseTopic(String(topic));

  if (t === "customers/redact") await redactCustomer(shop, payload);
  else if (t === "shop/redact") await redactShop(shop);
  else if (t === "customers/data_request") {
    // We only hold order/checkout/pixel data the merchant already has in Shopify.
    console.log(`[compliance] data request for ${shop}`, JSON.stringify(payload?.customer ?? {}));
  }
  return new Response();
};
