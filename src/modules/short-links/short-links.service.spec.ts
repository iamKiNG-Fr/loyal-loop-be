import { NotFoundException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ShortLinksService } from "./short-links.service";

describe("ShortLinksService", () => {
  it("reuses an existing destination/source/campaign mapping", async () => {
    const prisma = fixturePrisma();
    prisma.shortLink.findUnique.mockResolvedValueOnce({ code: "AbCd2345", expiresAt: null, revokedAt: null });
    const service = new ShortLinksService(prisma as never);
    await expect(service.create({ campaign: "shop_share", kind: "SHOP", shopSlug: "demo", source: "copy" })).resolves.toEqual({ code: "AbCd2345" });
    expect(prisma.shortLink.create).not.toHaveBeenCalled();
  });

  it("creates an eight-character mapping for a validated public shop", async () => {
    const prisma = fixturePrisma();
    prisma.shortLink.findUnique.mockResolvedValue(null);
    prisma.shortLink.create.mockImplementation(async ({ data }: { data: { code: string } }) => ({ code: data.code }));
    const service = new ShortLinksService(prisma as never);
    const result = await service.create({ campaign: "shop_share", kind: "SHOP", shopSlug: "demo", source: "whatsapp" });
    expect(result.code).toMatch(/^[A-Za-z2-9]{8}$/);
    expect(prisma.shortLink.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ businessId: "business-1", source: "whatsapp" }) }));
  });

  it("resolves only active internal destinations with stored attribution", async () => {
    const prisma = fixturePrisma();
    prisma.shortLink.findUnique.mockResolvedValue({
      business: { publicCardId: "LL-DEMO22", slug: "demo" },
      campaign: "product_share",
      code: "AbCd2345",
      expiresAt: null,
      kind: "PRODUCT",
      product: { id: "product-1", status: "ACTIVE", visibility: "PUBLIC" },
      receiptId: null,
      revokedAt: null,
      source: "pinterest",
    });
    const service = new ShortLinksService(prisma as never);
    await expect(service.resolve("AbCd2345")).resolves.toEqual({
      attribution: { campaign: "product_share", medium: "social", source: "pinterest" },
      path: "/shop/demo?product=product-1",
    });
    await expect(service.resolve("not-valid")).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    { status: "ARCHIVED", visibility: "PRIVATE" },
    { status: "ACTIVE", visibility: "PRIVATE" },
  ])("stops an existing product link once the listing is no longer public", async (product) => {
    const prisma = fixturePrisma();
    prisma.shortLink.findUnique.mockResolvedValue({
      business: { publicCardId: "LL-DEMO22", slug: "demo" },
      campaign: "product_share",
      code: "AbCd2345",
      expiresAt: null,
      kind: "PRODUCT",
      product: { id: "product-1", ...product },
      receiptId: null,
      revokedAt: null,
      source: "copy",
    });
    const service = new ShortLinksService(prisma as never);

    await expect(service.resolve("AbCd2345")).rejects.toThrow("Short link target not found");
  });
});

function fixturePrisma() {
  return {
    business: { findFirst: vi.fn().mockResolvedValue({ id: "business-1" }) },
    product: { findFirst: vi.fn() },
    showcase: { findFirst: vi.fn() },
    receipt: { findUnique: vi.fn() },
    receiptShareToken: { findUnique: vi.fn() },
    shortLink: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  };
}

describe("Showcase short links", () => {
  const dto = { kind: "SHOWCASE", shopSlug: "demo", source: "copy", campaign: "shop_share", showcaseId: "summer" } as const;
  it("validates the storefront and media, and keeps same-shop showcases distinct", async () => {
    const prisma = fixturePrisma();
    const service = new ShortLinksService(prisma as never);
    await expect(service.create(dto)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.showcase.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "summer", status: "PUBLISHED", asset: expect.any(Object),
        business: { slug: "demo", platformStatus: "ACTIVE", storeStatus: { in: ["OPEN", "PAUSED"] } },
      }),
    }));
    for (const id of ["summer", "winter"]) {
      prisma.showcase.findFirst.mockResolvedValueOnce({ id, businessId: "b1" });
      await service.create({ ...dto, showcaseId: id });
    }
    const [first, second] = prisma.shortLink.create.mock.calls.map(([input]) => input.data);
    expect(first.showcaseId).toBe("summer");
    expect(first.fingerprint).not.toBe(second.fingerprint);
  });

  it("rechecks visibility and ownership when opening a shared Showcase", async () => {
    const prisma = fixturePrisma();
    const service = new ShortLinksService(prisma as never);
    prisma.shortLink.findUnique.mockResolvedValue({ ...dto, businessId: "b1", business: { slug: "demo" } });
    prisma.showcase.findFirst.mockResolvedValueOnce({ id: "summer", businessId: "b1" })
      .mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "summer", businessId: "other" });
    await expect(service.resolve("C7k2P9xQ")).resolves.toEqual({
      path: "/shop/demo?showcase=summer", attribution: { source: "copy", medium: "social", campaign: "shop_share" },
    });
    await expect(service.resolve("C7k2P9xQ")).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.resolve("C7k2P9xQ")).rejects.toBeInstanceOf(NotFoundException);
  });
});
