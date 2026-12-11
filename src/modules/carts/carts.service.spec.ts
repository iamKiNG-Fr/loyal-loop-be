import { BadRequestException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import type { PrismaService } from "../prisma/prisma.service";
import { Prisma } from "../../generated/prisma/client";
import { CartsService } from "./carts.service";

const auth = { customerAccountId: "account-1", sessionId: "session-1" };

describe("CartsService", () => {
  it("does not expose database errors when checking rental availability", async () => {
    const prisma = basePrisma();
    prisma.saleItem = { findMany: vi.fn().mockRejectedValue(new Error("Database relation internal_name is missing")) };
    prisma.customerCart.findUniqueOrThrow.mockResolvedValue({ id: "cart-1", groups: [], items: [{
      id: "rental-item", productId: "chairs", quantity: 1, priceSnapshot: "100", stockSnapshot: 2,
      rentalStartAt: new Date("2099-01-01T10:00:00Z"), rentalEndAt: new Date("2099-01-02T10:00:00Z"),
      product: { attributes: { rentalUnit: "DAY" }, price: "100", stockCount: 2, status: "ACTIVE", visibility: "PUBLIC", promotions: [] },
      business: { preferences: {}, storeStatus: "OPEN", platformStatus: "ACTIVE" },
    }] });
    const service = new CartsService(prisma as unknown as PrismaService, promotions() as never, {} as never);
    const result = await service.accountCart(auth);
    expect(result.items[0].available).toBe(false);
    expect(result.items[0].rentalError).toBe("Rental availability could not be checked. Please try again.");
    expect(JSON.stringify(result)).not.toContain("internal_name");
  });
  it("requires the same rental policy and dates the shopper reviewed before creating a request", async () => {
    const prisma = basePrisma();
    const business = { id: "shop", name: "Rental Shop", storeStatus: "OPEN", platformStatus: "ACTIVE",
      preferences: { allowedPaymentMethods: ["CASH"], allowedFulfillmentMethods: ["PICKUP"], rentalPolicy: "Return to our shop." } };
    const item = { id: "line", productId: "chair", businessId: "shop", business, quantity: 1, priceSnapshot: "100", stockSnapshot: 2,
      rentalStartAt: new Date("2099-01-01T10:00:00Z"), rentalEndAt: new Date("2099-01-02T10:00:00Z"),
      product: { id: "chair", attributes: { rentalUnit: "DAY" }, price: "100", images: [], stockCount: 2, status: "ACTIVE", visibility: "PUBLIC" } };
    prisma.customerCart.findUniqueOrThrow.mockResolvedValue({ id: "cart", groups: [{ business, businessId: "shop", fulfillment: "PICKUP", paymentPreference: "CASH" }], items: [item] });
    prisma.saleItem = { findMany: vi.fn().mockResolvedValue([]) };
    const create = vi.fn().mockResolvedValue({ id: "order" });
    const tx = { orderRequest: { create }, customerCartItem: { deleteMany: vi.fn() }, customerCartGroup: { deleteMany: vi.fn() } };
    prisma.$transaction.mockImplementation((callback: (client: typeof tx) => unknown) => callback(tx));
    const service = new CartsService(prisma as never, promotions() as never, { enqueueOrderRequestStatus: vi.fn().mockResolvedValue(null) } as never);
    const submit = (acceptedRentalTerms?: string[]) => service.submit(auth, { idempotencyKey: "sample-request", confirmedChanges: true, acceptedRentalTerms });
    const key = async () => (await service.accountCart(auth)).items[0]!.rentalTermsKey!;
    const original = await key();
    expect((await submit()).results[0]).toMatchObject({ ok: false, error: expect.stringContaining("rental policy") });
    business.preferences.rentalPolicy = "Bring the item to our new address.";
    expect((await submit([original])).results[0]).toMatchObject({ ok: false });
    expect(create).not.toHaveBeenCalled();
    expect((await submit([await key()])).results[0]).toMatchObject({ ok: true });
    expect(create.mock.calls[0]![0].data.items.create[0].rental).toMatchObject({ policy: business.preferences.rentalPolicy, acceptedAt: expect.any(String) });
  });

  it("skips the method for free pickup and rejects a price change before writing an order", async () => {
    const prisma = basePrisma();
    const business = { id: "shop", name: "Shop", storeStatus: "OPEN", platformStatus: "ACTIVE",
      preferences: { allowedPaymentMethods: ["BANK_TRANSFER"], allowedFulfillmentMethods: ["PICKUP"] } };
    const item = { id: "line", productId: "shirt", businessId: "shop", business, quantity: 1, priceSnapshot: "0", stockSnapshot: 2,
      product: { id: "shirt", price: "0", images: [], stockCount: 2, status: "ACTIVE", visibility: "PUBLIC" } };
    const group = { business, businessId: "shop", fulfillment: "PICKUP", paymentPreference: null };
    prisma.customerCart.findUniqueOrThrow.mockResolvedValue({ id: "cart", items: [item], groups: [group] });
    const create = vi.fn().mockResolvedValue({ id: "order" });
    const tx = { orderRequest: { create }, customerCartItem: { deleteMany: vi.fn() }, customerCartGroup: { deleteMany: vi.fn() } };
    prisma.$transaction.mockImplementation((run: (client: typeof tx) => unknown) => run(tx));
    const offers = promotions();
    offers.quote.mockResolvedValueOnce({ unitPrice: new Prisma.Decimal(100) }).mockResolvedValue({ unitPrice: new Prisma.Decimal(0) });
    const service = new CartsService(prisma as never, offers as never, { enqueueOrderRequestStatus: vi.fn().mockResolvedValue(null) } as never);
    const submit = () => service.submit(auth, { idempotencyKey: "free-pickup-test", confirmedChanges: true, reviewedItemPrices: [{ itemId: "line", price: "0" }] });
    expect((await submit()).results[0]).toMatchObject({ ok: false, error: expect.stringContaining("price or offer changed") });
    expect(create).not.toHaveBeenCalled();
    expect((await submit()).results[0]).toMatchObject({ ok: true });
    expect(create.mock.calls[0]![0].data.requestedPaymentMethod).toBeNull();
  });

  it("refreshes a changed delivery quote before sending and saves the reviewed fee", async () => {
    const prisma = basePrisma();
    const rate = { kind: "state", location: "Lagos", fee: "1500.00" };
    const address = { id: "home", administrativeArea1: "Lagos", address: "Lagos" };
    const business = { id: "shop", name: "Shop", storeStatus: "OPEN", platformStatus: "ACTIVE",
      preferences: { deliveryRates: [rate], deliveryStates: ["Lagos"], allowedPaymentMethods: ["CASH"], allowedFulfillmentMethods: ["DELIVERY"] } };
    const item = { id: "line", productId: "shirt", businessId: "shop", business, quantity: 1, priceSnapshot: "100", stockSnapshot: 2,
      product: { id: "shirt", price: "100", images: [], stockCount: 2, status: "ACTIVE", visibility: "PUBLIC" } };
    prisma.customerCart.findUniqueOrThrow.mockResolvedValue({ id: "cart", items: [item], groups: [{
      business, businessId: "shop", fulfillment: "DELIVERY", paymentPreference: "CASH", customerAddress: address, customerAddressId: address.id,
    }] });
    prisma.customerAddress = { findFirst: vi.fn().mockResolvedValue(address) };
    const create = vi.fn().mockResolvedValue({ id: "order" });
    const tx = { orderRequest: { create }, customerCartItem: { deleteMany: vi.fn() }, customerCartGroup: { deleteMany: vi.fn() } };
    prisma.$transaction.mockImplementation((callback: (client: typeof tx) => unknown) => callback(tx));
    const offers = promotions();
    offers.quote.mockResolvedValue({ unitPrice: new Prisma.Decimal(100) });
    const service = new CartsService(prisma as never, offers as never, { enqueueOrderRequestStatus: vi.fn().mockResolvedValue(null) } as never);
    const submit = (fee: string) => service.submit(auth, { idempotencyKey: "delivery-test", confirmedChanges: true, reviewedDeliveryFees: [{ businessId: "shop", fee }] });
    expect((await service.accountCart(auth)).groups[0]!.quotedDeliveryFee).toBe("1500.00");
    rate.fee = "1800.00";
    const changed = await submit("1500.00");
    expect(changed.results[0]).toMatchObject({ ok: false, error: expect.stringContaining("delivery pricing") });
    expect(create).not.toHaveBeenCalled();
    expect((await submit(changed.cart.groups[0]!.quotedDeliveryFee!)).results[0]).toMatchObject({ ok: true });
    expect(create.mock.calls[0]![0].data.quotedDeliveryFee).toBe("1800.00");
  });

  it("accepts made-to-order quantities while retaining the normal per-item cap", async () => {
    const prisma = basePrisma();
    prisma.product.findFirst.mockResolvedValue({
      businessId: "business-1", business: { preferences: null }, id: "meal", name: "Lunch bowl", price: "4000", stockCount: null,
      attributes: { madeToOrder: true }, variants: [{ id: "portion", stockCount: null }], promotions: [],
    });
    prisma.customerCart.findUniqueOrThrow.mockResolvedValue({ groups: [], items: [], id: "cart-1", status: "ACTIVE", updatedAt: new Date() });
    const service = new CartsService(prisma as unknown as PrismaService, promotions() as never);
    await service.addAccountItem(auth, { productId: "meal", quantity: 10 });
    expect(prisma.customerCartItem.upsert.mock.calls[0][0].create).toMatchObject({ quantity: 10, stockSnapshot: null, productId: "meal" });
    prisma.customerCartItem.findUnique.mockResolvedValue({ quantity: 100 });
    await expect(service.addAccountItem(auth, { productId: "meal", quantity: 1 })).rejects.toThrow("Cart quantity cannot exceed 100");
  });

  it("does not add a product before its launch time", async () => {
    const prisma = basePrisma();
    prisma.product.findFirst.mockResolvedValue({
      businessId: "business-1", id: "product-1", launchAt: new Date(Date.now() + 60_000), name: "Tomorrow's drop", price: "1000", stockCount: 10,
      variants: [],
    });
    const service = new CartsService(prisma as unknown as PrismaService, promotions() as never, {} as never);
    await expect(service.addAccountItem(auth, { productId: "product-1", quantity: 1 }))
      .rejects.toThrow("Tomorrow's drop has not launched yet");
  });

  it("requires a variant when a product has multiple active choices", async () => {
    const prisma = basePrisma();
    prisma.product.findFirst.mockResolvedValue({
      businessId: "business-1", id: "product-1", price: "1000", stockCount: 10,
      variants: [{ id: "v1" }, { id: "v2" }],
    });
    const service = new CartsService(prisma as unknown as PrismaService, promotions() as never);
    await expect(service.addAccountItem(auth, { productId: "product-1", quantity: 1 }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it("rejects an increment that exceeds current variant stock", async () => {
    const prisma = basePrisma();
    prisma.product.findFirst.mockResolvedValue({
      businessId: "business-1", id: "product-1", price: "1000", stockCount: null,
      variants: [{ id: "v1", priceOverride: null, stockCount: 2 }],
    });
    prisma.customerCartItem.findUnique.mockResolvedValue({ quantity: 2 });
    const service = new CartsService(prisma as unknown as PrismaService, promotions() as never);
    await expect(service.addAccountItem(auth, { productId: "product-1", quantity: 1, variantId: "v1" }))
      .rejects.toThrow("Requested quantity is not in stock");
  });

  it("replays a successful per-shop submission even after that group left the cart", async () => {
    const prisma = basePrisma();
    const cart = { groups: [], id: "cart-1", items: [], status: "ACTIVE", updatedAt: new Date() };
    prisma.customerCart.findUniqueOrThrow.mockResolvedValue(cart);
    prisma.orderRequest.findFirst.mockResolvedValue({ id: "request-1", items: [] });
    const service = new CartsService(prisma as unknown as PrismaService, promotions() as never);
    const result = await service.submit(auth, {
      businessIds: ["business-1"], confirmedChanges: true, idempotencyKey: "stable-request-key",
    });
    expect(result.results).toEqual([
      expect.objectContaining({ businessId: "business-1", ok: true, replayed: true }),
    ]);
  });

  it("removes the empty shop group when its final item leaves the cart", async () => {
    const prisma = basePrisma();
    const tx = {
      customerCartGroup: {
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUnique: vi.fn().mockResolvedValue(null),
        update: vi.fn(),
      },
      customerCartItem: {
        count: vi.fn().mockResolvedValue(0),
        delete: vi.fn().mockResolvedValue({ id: "item-1" }),
        findFirst: vi.fn().mockResolvedValue({ businessId: "business-1", productId: "product-1" }),
      },
    };
    prisma.$transaction.mockImplementation((callback: (client: typeof tx) => unknown) => callback(tx));
    prisma.customerCart.findUniqueOrThrow.mockResolvedValue({
      groups: [], id: "cart-1", items: [], status: "ACTIVE", updatedAt: new Date(),
    });
    const service = new CartsService(prisma as unknown as PrismaService, promotions() as never, {} as never);

    await expect(service.removeAccountItem(auth, "item-1")).resolves.toEqual(
      expect.objectContaining({ groups: [], items: [] }),
    );
    expect(tx.customerCartGroup.deleteMany).toHaveBeenCalledWith({
      where: { businessId: "business-1", cartId: "cart-1" },
    });
  });

  it("never serializes a stale shop group without cart items", async () => {
    const prisma = basePrisma();
    prisma.customerCart.findUniqueOrThrow.mockResolvedValue({
      groups: [{
        business: { id: "business-1", name: "Empty shop", preferences: null, slug: "empty-shop" },
        businessId: "business-1",
        cartId: "cart-1",
        createdAt: new Date(),
        fulfillment: "PICKUP",
        id: "group-1",
        updatedAt: new Date(),
      }],
      id: "cart-1",
      items: [],
      status: "ACTIVE",
      updatedAt: new Date(),
    });
    const service = new CartsService(prisma as unknown as PrismaService, promotions() as never, {} as never);

    await expect(service.accountCart(auth)).resolves.toEqual(
      expect.objectContaining({ groups: [], items: [] }),
    );
  });
});

function basePrisma() {
  return {
    customerAccount: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "account-1", phone: "+2348012345678" }) },
    customerCart: {
      findUniqueOrThrow: vi.fn(),
      upsert: vi.fn().mockResolvedValue({ id: "cart-1" }),
    },
    customerCartItem: { findUnique: vi.fn(), upsert: vi.fn() },
    customerCartGroup: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn() },
    orderRequest: { findFirst: vi.fn() },
    product: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  } as Record<string, any>;
}

function promotions() {
  return { quote: vi.fn(), reserve: vi.fn() };
}
