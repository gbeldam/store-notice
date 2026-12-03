import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { waitUntil } from "@vercel/functions";
import { POLARIS_URL } from "./polaris";
import { ensurePixel } from "./lib/pixel.server";
import { syncAll, syncShopInfo } from "./lib/sync.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October26,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  polarisUrl: POLARIS_URL,
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  hooks: {
    // Runs on install and whenever a merchant re-authenticates (e.g. after new scopes).
    afterAuth: async ({ session, admin }) => {
      const shop = session.shop;
      // Always register the shop, even if the Admin API call below fails.
      await prisma.shop.upsert({ where: { domain: shop }, create: { domain: shop }, update: { uninstalledAt: null } });
      try {
        await syncShopInfo(admin, shop);
        await ensurePixel(admin, shop);
      } catch (error) {
        // A 403 here usually means the app's IP allowlist doesn't cover the hosting network.
        console.error(`[auth] setup for ${shop} failed (check the IP allowlist if this is a 403)`, error);
        return;
      }
      // Backfill the last 60 days of orders/fulfillments/abandoned checkouts in the background.
      waitUntil(
        syncAll(admin, shop, { days: 60 }).catch((error) =>
          console.error(`[sync] backfill for ${shop} failed`, error),
        ),
      );
    },
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
