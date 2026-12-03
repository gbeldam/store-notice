import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import db from "../db.server";

/** The URL the pixel posts to. Uses the app's public URL, so it follows dev tunnels and production. */
export function ingestUrl() {
  const base = (process.env.SHOPIFY_APP_URL || "").replace(/\/$/, "");
  return `${base}/api/pixel`;
}

/**
 * Create the web pixel on the store, or update its settings if the app URL has changed
 * (e.g. a new dev tunnel or the move to production hosting). Safe to call on every auth.
 */
export async function ensurePixel(admin: AdminApiContext, shop: string) {
  const settings = JSON.stringify({ ingestUrl: ingestUrl(), shop });

  let existing: { id: string; settings: string } | null = null;
  try {
    const res = await admin.graphql(`#graphql
      query StorePulsePixel { webPixel { id settings } }`);
    const json: any = await res.json();
    existing = json?.data?.webPixel ?? null;
  } catch {
    existing = null; // query throws when the app has no pixel yet
  }

  if (existing) {
    const current = typeof existing.settings === "string" ? existing.settings : JSON.stringify(existing.settings);
    if (current !== settings) {
      const res = await admin.graphql(
        `#graphql
        mutation StorePulsePixelUpdate($id: ID!, $webPixel: WebPixelInput!) {
          webPixelUpdate(id: $id, webPixel: $webPixel) {
            userErrors { field message code }
            webPixel { id settings }
          }
        }`,
        { variables: { id: existing.id, webPixel: { settings } } },
      );
      const json: any = await res.json();
      logErrors("webPixelUpdate", json?.data?.webPixelUpdate?.userErrors);
    }
    await db.shop.update({ where: { domain: shop }, data: { pixelId: existing.id } });
    return existing.id;
  }

  const res = await admin.graphql(
    `#graphql
    mutation StorePulsePixelCreate($webPixel: WebPixelInput!) {
      webPixelCreate(webPixel: $webPixel) {
        userErrors { field message code }
        webPixel { id settings }
      }
    }`,
    { variables: { webPixel: { settings } } },
  );
  const json: any = await res.json();
  logErrors("webPixelCreate", json?.data?.webPixelCreate?.userErrors);
  const id = json?.data?.webPixelCreate?.webPixel?.id ?? null;
  if (id) await db.shop.update({ where: { domain: shop }, data: { pixelId: id } });
  return id;
}

function logErrors(op: string, errors: any[] | undefined) {
  if (errors?.length) console.error(`[pixel] ${op} failed`, JSON.stringify(errors));
}
