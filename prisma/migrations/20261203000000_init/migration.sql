-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "scope" TEXT,
    "expires" TIMESTAMP(3),
    "accessToken" TEXT NOT NULL,
    "userId" BIGINT,
    "firstName" TEXT,
    "lastName" TEXT,
    "email" TEXT,
    "accountOwner" BOOLEAN NOT NULL DEFAULT false,
    "locale" TEXT,
    "collaborator" BOOLEAN DEFAULT false,
    "emailVerified" BOOLEAN DEFAULT false,
    "refreshToken" TEXT,
    "refreshTokenExpires" TIMESTAMP(3),

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Shop" (
    "domain" TEXT NOT NULL,
    "name" TEXT,
    "currency" TEXT,
    "timezone" TEXT,
    "pixelId" TEXT,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "uninstalledAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3),
    "digestEmail" TEXT,
    "digestEnabled" BOOLEAN NOT NULL DEFAULT true,
    "rules" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Shop_pkey" PRIMARY KEY ("domain")
);

-- CreateTable
CREATE TABLE "PixelEvent" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clientId" TEXT,
    "sessionId" TEXT,
    "customerId" TEXT,
    "url" TEXT,
    "path" TEXT,
    "pageTitle" TEXT,
    "referrer" TEXT,
    "landingUrl" TEXT,
    "landingReferrer" TEXT,
    "utmSource" TEXT,
    "utmMedium" TEXT,
    "utmCampaign" TEXT,
    "utmContent" TEXT,
    "utmTerm" TEXT,
    "clickIds" JSONB,
    "checkoutToken" TEXT,
    "orderId" TEXT,
    "productId" TEXT,
    "variantId" TEXT,
    "quantity" INTEGER,
    "value" DECIMAL(12,2),
    "currency" TEXT,
    "data" JSONB,
    "context" JSONB,

    CONSTRAINT "PixelEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookEvent" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "resourceId" TEXT,
    "payload" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "processedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "financialStatus" TEXT,
    "fulfillmentStatus" TEXT,
    "totalPrice" DECIMAL(12,2),
    "currency" TEXT,
    "customerId" TEXT,
    "customerName" TEXT,
    "email" TEXT,
    "sourceName" TEXT,
    "landingSite" TEXT,
    "referringSite" TEXT,
    "checkoutToken" TEXT,
    "cartToken" TEXT,
    "itemCount" INTEGER,
    "shippingCountry" TEXT,
    "raw" JSONB,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Fulfillment" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderName" TEXT,
    "status" TEXT,
    "shipmentStatus" TEXT,
    "displayStatus" TEXT,
    "trackingCompany" TEXT,
    "trackingNumber" TEXT,
    "trackingUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "inTransitAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "estimatedDeliveryAt" TIMESTAMP(3),
    "lastEventStatus" TEXT,
    "lastEventAt" TIMESTAMP(3),
    "lastEventMessage" TEXT,

    CONSTRAINT "Fulfillment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FulfillmentEvent" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "fulfillmentId" TEXT NOT NULL,
    "orderId" TEXT,
    "status" TEXT NOT NULL,
    "message" TEXT,
    "happenedAt" TIMESTAMP(3) NOT NULL,
    "city" TEXT,
    "province" TEXT,
    "country" TEXT,
    "estimatedDeliveryAt" TIMESTAMP(3),

    CONSTRAINT "FulfillmentEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Checkout" (
    "token" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "checkoutId" TEXT,
    "cartToken" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "email" TEXT,
    "customerId" TEXT,
    "customerName" TEXT,
    "totalPrice" DECIMAL(12,2),
    "currency" TEXT,
    "itemCount" INTEGER,
    "abandonedCheckoutUrl" TEXT,
    "raw" JSONB,

    CONSTRAINT "Checkout_pkey" PRIMARY KEY ("token")
);

-- CreateTable
CREATE TABLE "Digest" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "summary" TEXT,
    "items" JSONB NOT NULL,
    "sentAt" TIMESTAMP(3),
    "sentTo" TEXT,
    "sendError" TEXT,

    CONSTRAINT "Digest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PixelEvent_shop_occurredAt_idx" ON "PixelEvent"("shop", "occurredAt");

-- CreateIndex
CREATE INDEX "PixelEvent_shop_name_occurredAt_idx" ON "PixelEvent"("shop", "name", "occurredAt");

-- CreateIndex
CREATE INDEX "PixelEvent_shop_sessionId_idx" ON "PixelEvent"("shop", "sessionId");

-- CreateIndex
CREATE INDEX "PixelEvent_shop_clientId_idx" ON "PixelEvent"("shop", "clientId");

-- CreateIndex
CREATE INDEX "PixelEvent_shop_checkoutToken_idx" ON "PixelEvent"("shop", "checkoutToken");

-- CreateIndex
CREATE INDEX "PixelEvent_shop_utmSource_occurredAt_idx" ON "PixelEvent"("shop", "utmSource", "occurredAt");

-- CreateIndex
CREATE INDEX "WebhookEvent_shop_topic_receivedAt_idx" ON "WebhookEvent"("shop", "topic", "receivedAt");

-- CreateIndex
CREATE INDEX "Order_shop_createdAt_idx" ON "Order"("shop", "createdAt");

-- CreateIndex
CREATE INDEX "Order_shop_fulfillmentStatus_idx" ON "Order"("shop", "fulfillmentStatus");

-- CreateIndex
CREATE INDEX "Order_shop_checkoutToken_idx" ON "Order"("shop", "checkoutToken");

-- CreateIndex
CREATE INDEX "Fulfillment_shop_shipmentStatus_idx" ON "Fulfillment"("shop", "shipmentStatus");

-- CreateIndex
CREATE INDEX "Fulfillment_shop_orderId_idx" ON "Fulfillment"("shop", "orderId");

-- CreateIndex
CREATE INDEX "FulfillmentEvent_shop_fulfillmentId_happenedAt_idx" ON "FulfillmentEvent"("shop", "fulfillmentId", "happenedAt");

-- CreateIndex
CREATE INDEX "Checkout_shop_updatedAt_idx" ON "Checkout"("shop", "updatedAt");

-- CreateIndex
CREATE INDEX "Digest_shop_generatedAt_idx" ON "Digest"("shop", "generatedAt");

-- AddForeignKey
ALTER TABLE "FulfillmentEvent" ADD CONSTRAINT "FulfillmentEvent_fulfillmentId_fkey" FOREIGN KEY ("fulfillmentId") REFERENCES "Fulfillment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

