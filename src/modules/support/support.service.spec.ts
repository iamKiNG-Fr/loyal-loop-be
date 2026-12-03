import { describe, expect, it, vi } from "vitest";
import { SupportService } from "./support.service";

const auth = { businessId: "shop", userId: "owner" } as never;

function harness() {
  const tx = {
    supportRequest: { findFirst: vi.fn(), create: vi.fn(async ({ data }) => ({ id: "req", ...data })) },
    mediaAsset: { updateMany: vi.fn() },
  };
  const prisma = { ...tx, $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) };
  return { prisma, service: new SupportService(prisma as never) };
}

describe("SupportService", () => {
  it("keeps existing support messages as SUPPORT when no kind is sent", async () => {
    const { prisma, service } = harness();
    await service.create(auth, { topic: " Delivery ", message: " Rider is late " });
    expect(prisma.supportRequest.create).toHaveBeenCalledWith({
      data: { businessId: "shop", topic: "Delivery", message: "Rider is late", kind: "SUPPORT" },
    });
  });

  it("only claims unused private feedback images uploaded by this sender for this business", async () => {
    const { prisma, service } = harness();
    prisma.mediaAsset.updateMany.mockResolvedValue({ count: 1 });
    await service.create(auth, { topic: "An idea", message: "See my screen", kind: "FEEDBACK", imageAssetIds: ["shot"] });
    expect(prisma.mediaAsset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["shot"] }, businessId: "shop", uploadedById: "owner", purpose: "FEEDBACK_IMAGE",
        resourceType: "image", deliveryType: "authenticated", status: "ACTIVE", supportRequestId: null },
      data: { supportRequestId: "req" },
    });
    prisma.mediaAsset.updateMany.mockResolvedValue({ count: 1 });
    await expect(service.create(auth, { topic: "Bug", message: "Two screenshots", kind: "FEEDBACK", imageAssetIds: ["valid", "unavailable"] }))
      .rejects.toThrow("An image is unavailable");
  });

  it("recognizes a retry after an attachment-bearing submission was saved", async () => {
    const { prisma, service } = harness();
    prisma.supportRequest.findFirst.mockResolvedValue({ id: "original", _count: { images: 1 } });
    expect(await service.create(auth, { topic: "Bug", message: "See my screen", kind: "FEEDBACK", imageAssetIds: ["shot"] }))
      .toMatchObject({ id: "original" });
    expect(prisma.supportRequest.create).not.toHaveBeenCalled();
  });

  it("stores owner feedback as FEEDBACK for the business that sent it", async () => {
    const { prisma, service } = harness();
    await service.create(auth, { topic: "An idea", message: "Let me schedule posts", kind: "FEEDBACK" as never });
    expect(prisma.supportRequest.create.mock.calls[0][0].data).toMatchObject({ businessId: "shop", kind: "FEEDBACK" });
  });
});
