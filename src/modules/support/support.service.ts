import { BadRequestException, Injectable } from "@nestjs/common";
import type { OwnerAuthContext } from "../../common/request-context";
import { PrismaService } from "../prisma/prisma.service";
import { CreateSupportRequestDto } from "./dto/support.dto";

@Injectable()
export class SupportService {
  constructor(private readonly prisma: PrismaService) {}

  async create(auth: OwnerAuthContext, dto: CreateSupportRequestDto) {
    const data = {
      businessId: auth.businessId,
      topic: dto.topic.trim(),
      message: dto.message.trim(),
      kind: dto.kind ?? "SUPPORT" as const,
    };
    const ids = dto.imageAssetIds ?? [];
    if (!ids.length) return this.prisma.supportRequest.create({ data });
    if (data.kind !== "FEEDBACK") throw new BadRequestException("Images can only be attached to feedback.");
    // If the response was lost, the already-claimed images identify this submission.
    const prior = await this.prisma.supportRequest.findFirst({
      where: { ...data, images: {
        some: { id: ids[0] },
        every: { id: { in: ids }, uploadedById: auth.userId },
      } },
      include: { _count: { select: { images: true } } },
    });
    if (prior?._count.images === ids.length) return prior;
    return this.prisma.$transaction(async (tx) => {
      const request = await tx.supportRequest.create({ data });
      const claimed = await tx.mediaAsset.updateMany({
        where: {
          id: { in: ids }, businessId: auth.businessId, uploadedById: auth.userId,
          purpose: "FEEDBACK_IMAGE", resourceType: "image", deliveryType: "authenticated",
          status: "ACTIVE", supportRequestId: null,
        },
        data: { supportRequestId: request.id },
      });
      if (claimed.count !== ids.length) throw new BadRequestException("An image is unavailable. Remove it and choose it again.");
      return request;
    });
  }

  list(auth: OwnerAuthContext) {
    return this.prisma.supportRequest.findMany({
      where: { businessId: auth.businessId },
      orderBy: { createdAt: "desc" },
    });
  }
}
