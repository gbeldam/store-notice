-- CreateTable
CREATE TABLE "DismissedNotice" (
    "shop" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DismissedNotice_pkey" PRIMARY KEY ("shop","key")
);

-- CreateTable
CREATE TABLE "HiddenOrder" (
    "shop" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "hiddenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HiddenOrder_pkey" PRIMARY KEY ("shop","orderId")
);
