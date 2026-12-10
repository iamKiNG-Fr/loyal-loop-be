ALTER TABLE "business_preferences" ADD COLUMN "deliveryRates" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "order_requests" ADD COLUMN "quotedDeliveryFee" DECIMAL(12,2);
