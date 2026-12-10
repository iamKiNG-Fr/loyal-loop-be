import { ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createOpaqueToken, hashToken } from "../../common/crypto.util";
import { verifyReceiptMediaSignature } from "../../common/receipt-media.util";
import type { OwnerAuthContext } from "../../common/request-context";
import { ActivityService } from "../activity/activity.service";
import { PrismaService } from "../prisma/prisma.service";
import { CreateReceiptIssueDto, UpdateReceiptDto } from "./dto/receipt.dto";

const receiptInclude = {
  business: {
    include: {
      logoAsset: true,
      contacts: { orderBy: { sortOrder: "asc" as const } },
      preferences: true,
    },
  },
  customer: true,
  sale: {
    include: {
      items: true,
      payments: true,
      delivery: true,
      paymentInstruction: true,
      paymentProofs: {
        select: {
          amount: true,
          id: true,
          reference: true,
          reviewNote: true,
          status: true,
          submittedAt: true,
        },
        orderBy: { submittedAt: "desc" as const },
      },
    },
  },
};

@Injectable()
export class ReceiptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: ActivityService,
    private readonly config: ConfigService,
  ) {}

  list(auth: OwnerAuthContext) {
    return this.prisma.receipt.findMany({
      where: { businessId: auth.businessId },
      include: receiptInclude,
      orderBy: { createdAt: "desc" },
    });
  }

  get(auth: OwnerAuthContext, id: string) {
    return this.prisma.receipt.findFirstOrThrow({
      where: { id, businessId: auth.businessId },
      include: receiptInclude,
    });
  }

  async update(auth: OwnerAuthContext, id: string, dto: UpdateReceiptDto) {
    await this.assertOwned(auth.businessId, id);
    return this.prisma.receipt.update({
      where: { id },
      data: { theme: dto.theme, note: dto.note?.trim() },
      include: receiptInclude,
    });
  }

  async markSent(auth: OwnerAuthContext, id: string) {
    const receipt = await this.assertOwned(auth.businessId, id);
    if (receipt.sentAt) return this.get(auth, id);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.receipt.update({
        where: { id },
        data: { status: "SENT", sentAt: new Date() },
        include: receiptInclude,
      });
      await this.activity.record(
        {
          businessId: auth.businessId,
          actorId: auth.userId,
          customerId: receipt.customerId,
          saleId: receipt.saleId,
          receiptId: receipt.id,
          type: "RECEIPT_SENT",
          title: `Shared receipt ${receipt.receiptCode}`,
        },
        tx,
      );
      return updated;
    });
  }

  async createShareLink(auth: OwnerAuthContext, id: string) {
    const receipt = await this.assertOwned(auth.businessId, id);
    const generated = createOpaqueToken();
    await this.prisma.$transaction(async (tx) => {
      await tx.receiptShareToken.create({
        data: {
          receiptId: receipt.id,
          tokenHash: generated.tokenHash,
        },
      });
      await tx.receipt.update({
        where: { id: receipt.id },
        data: {
          status: receipt.status === "CREATED" ? "SENT" : undefined,
          sentAt: receipt.sentAt ?? new Date(),
        },
      });
      if (!receipt.sentAt) {
        await this.activity.record(
          {
            businessId: auth.businessId,
            actorId: auth.userId,
            customerId: receipt.customerId,
            saleId: receipt.saleId,
            receiptId: receipt.id,
            type: "RECEIPT_SENT",
            title: `Shared receipt ${receipt.receiptCode}`,
          },
          tx,
        );
      }
    });
    return { token: generated.token };
  }

  async getPublic(customerAccountId: string, token: string) {
    const receipt = await this.findPublicReceipt(customerAccountId, token);
    if (!receipt || receipt.status === "VOID") {
      throw new NotFoundException("Receipt not found");
    }
    if (!receipt.viewedAt) {
      await this.prisma.$transaction(async (tx) => {
        await tx.receipt.update({
          where: { id: receipt.id },
          data: { viewedAt: new Date(), status: "VIEWED" },
        });
        await this.activity.record(
          {
            businessId: receipt.businessId,
            customerId: receipt.customerId,
            saleId: receipt.saleId,
            receiptId: receipt.id,
            type: "RECEIPT_VIEWED",
            title: `Receipt ${receipt.receiptCode} opened`,
            awardTrust: false,
          },
          tx,
        );
      });
    }
    return sanitizePublicReceipt(receipt);
  }

  async createCustomerOrderLink(customerAccountId: string, token: string) {
    const receipt = await this.findByToken(customerAccountId, token);
    if (!receipt.sale.delivery) throw new NotFoundException("This receipt has no fulfilment journey");
    const generated = createOpaqueToken();
    await this.prisma.deliveryShareToken.create({ data: { deliveryId: receipt.sale.delivery.id, tokenHash: generated.tokenHash } });
    return { token: generated.token };
  }

  async acknowledge(customerAccountId: string, token: string) {
    const receipt = await this.findByToken(customerAccountId, token);
    if (receipt.acknowledgedAt) return { acknowledgedAt: receipt.acknowledgedAt };
    const acknowledgedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.receipt.update({
        where: { id: receipt.id },
        data: { acknowledgedAt },
      });
      await this.activity.record(
        {
          businessId: receipt.businessId,
          customerId: receipt.customerId,
          saleId: receipt.saleId,
          receiptId: receipt.id,
          type: "RECEIPT_ACKNOWLEDGED",
          title: `Receipt ${receipt.receiptCode} acknowledged`,
          awardTrust: false,
        },
        tx,
      );
    });
    return { acknowledgedAt };
  }

  async createIssue(customerAccountId: string, token: string, dto: CreateReceiptIssueDto) {
    const receipt = await this.findByToken(customerAccountId, token);
    return this.prisma.$transaction(async (tx) => {
      const issue = await tx.customerIssue.create({
        data: {
          businessId: receipt.businessId,
          customerId: receipt.customerId,
          saleId: receipt.saleId,
          receiptId: receipt.id,
          description: dto.description.trim(),
        },
      });
      await this.activity.record(
        {
          businessId: receipt.businessId,
          customerId: receipt.customerId,
          saleId: receipt.saleId,
          receiptId: receipt.id,
          type: "ISSUE_OPENED",
          title: `Issue opened for receipt ${receipt.receiptCode}`,
          awardTrust: false,
        },
        tx,
      );
      return issue;
    });
  }

  private async assertOwned(businessId: string, id: string) {
    const receipt = await this.prisma.receipt.findFirst({
      where: { id, businessId },
    });
    if (!receipt) throw new NotFoundException("Receipt not found");
    return receipt;
  }

  private async findByToken(customerAccountId: string, token: string) {
    const receipt = await this.findPublicReceipt(customerAccountId, token);
    if (!receipt || receipt.status === "VOID") {
      throw new NotFoundException("Receipt not found");
    }
    return receipt;
  }

  private async findPublicReceipt(customerAccountId: string, token: string) {
    const tokenHash = hashToken(token);
    const access = { OR: [{ customer: { accountId: customerAccountId } }, { sale: { sourceRequest: { customerAccountId } } }] };
    const receipt = await this.prisma.receipt.findFirst({
      where: { tokenHash, ...access },
      include: receiptInclude,
    });
    if (receipt) return receipt;
    const shared = await this.prisma.receiptShareToken.findFirst({
      where: {
        tokenHash,
        revokedAt: null,
        receipt: access,
      },
      include: {
        receipt: { include: receiptInclude },
      },
    });
    if (shared) return shared.receipt;
    if (/^[A-Za-z2-9]{8}$/.test(token)) {
      const link = await this.prisma.shortLink.findFirst({
        where: {
          code: token,
          kind: "RECEIPT",
          receiptId: { not: null },
          receipt: access,
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        include: { receipt: { include: receiptInclude } },
      });
      return link?.receipt ?? null;
    }
    return null;
  }

  async getMessagePreview(id: string, expires: number, signature: string) {
    const secret = this.config.get<string>("RECEIPT_MEDIA_SIGNING_SECRET") || this.config.get<string>("SESSION_HASH_SECRET");
    if (!secret) throw new ServiceUnavailableException("Receipt media signing is not configured");
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(expires) || expires < now || expires > now + 2 * 24 * 60 * 60 || !verifyReceiptMediaSignature(secret, id, expires, signature)) {
      throw new ForbiddenException("Receipt image link is invalid or expired");
    }
    const receipt = await this.prisma.receipt.findFirst({
      where: { id, status: { not: "VOID" } },
      include: receiptInclude,
    });
    if (!receipt) throw new NotFoundException("Receipt not found");
    return {
      business: { name: receipt.business.name },
      receiptCode: receipt.receiptCode,
      status: receipt.status,
      sale: {
        currency: receipt.sale.currency,
        subtotal: receipt.sale.subtotal,
        deliveryFee: receipt.sale.deliveryFee,
        amountPaid: receipt.sale.amountPaid,
        items: receipt.sale.items.map((item) => ({ name: item.name, quantity: item.quantity, total: item.total })),
        paymentStatus: receipt.sale.paymentStatus,
        total: receipt.sale.total,
      },
    };
  }
}

function sanitizePublicReceipt(receipt: Awaited<ReturnType<ReceiptsService["get"]>>) {
  return {
    acknowledgedAt: receipt.acknowledgedAt,
    receiptCode: receipt.receiptCode,
    business: {
      id: receipt.business.id,
      name: receipt.business.name,
      slug: receipt.business.slug,
      logoAsset: receipt.business.logoAsset
        ? { secureUrl: receipt.business.logoAsset.secureUrl }
        : null,
      preferences: receipt.business.preferences
        ? { theme: receipt.business.preferences.theme }
        : null,
    },
    customer: {
      name: receipt.customer.name,
    },
    sale: {
      amountPaid: receipt.sale.amountPaid,
      channel: receipt.sale.channel,
      currency: receipt.sale.currency,
      id: receipt.sale.id,
      sourceRequestId: receipt.sale.sourceRequestId,
      deliveryFee: receipt.sale.deliveryFee,
      protectedPayment: false,
      subtotal: receipt.sale.subtotal,
      total: receipt.sale.total,
      items: receipt.sale.items.map((item) => ({
        id: item.id,
        imageUrl: item.imageUrl,
        name: item.name,
        quantity: item.quantity,
        total: item.total,
        unitPrice: item.unitPrice,
        rental: item.rental,
      })),
      payments: receipt.sale.payments.map((payment) => ({
        amount: payment.amount,
        createdAt: payment.createdAt,
        id: payment.id,
        note: payment.note,
        reference: payment.reference,
      })),
      paymentInstruction: receipt.sale.paymentInstruction
        ? {
            accountName: receipt.sale.paymentInstruction.accountName,
            accountNumber: receipt.sale.paymentInstruction.accountNumber,
            bankName: receipt.sale.paymentInstruction.bankName,
            instructions: receipt.sale.paymentInstruction.instructions,
            method: receipt.sale.paymentInstruction.method,
          }
        : null,
      paymentProofs: receipt.sale.paymentProofs.map((proof) => ({
        amount: proof.amount,
        id: proof.id,
        reference: proof.reference,
        rejectionReason: proof.status === "REJECTED" ? proof.reviewNote : null,
        status: proof.status,
        submittedAt: proof.submittedAt,
      })),
      delivery: receipt.sale.delivery
        ? {
            address: receipt.sale.delivery.address,
            status: receipt.sale.delivery.status,
            trackingUrl: receipt.sale.delivery.trackingUrl,
          }
        : null,
    },
  };
}
