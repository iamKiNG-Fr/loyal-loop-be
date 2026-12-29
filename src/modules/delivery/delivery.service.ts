import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createOpaqueToken, hashToken } from "../../common/crypto.util";
import { customerOrderRequestTokenWhere } from "../../common/customer-order-request-token";
import type { OwnerAuthContext } from "../../common/request-context";
import { cancelSaleAndRestoreInventory } from "../../common/sale-inventory";
import { readRentalTerms, rentalLateFee } from "../../common/rental";
import { RentalPhotoDto, ReturnRentalDto } from "./dto/rental.dto";
import { DeliveryStatus, MediaPurpose, Prisma } from "../../generated/prisma/client";
import { ActivityService } from "../activity/activity.service";
import { MessagingService } from "../messaging/messaging.service";
import { FoundingValueFeedbackService } from "../founding-value-feedback/founding-value-feedback.service";
import { MediaService } from "../media/media.service";
import { customerHandoffCodeAvailable, deliveryStageLabel } from "./delivery-labels";
import { paymentEvidenceSelect } from "../../common/payment-evidence";
import { RECIPIENT_PHONE_PATTERN } from "../../common/gift-recipient";
import { PrismaService } from "../prisma/prisma.service";
import {
  CreateDeliveryIssueDto,
  ConfirmDeliveryHandoffDto,
  SubmitDeliveryFeedbackDto,
  SwitchPickupMethodDto,
  UpdateDeliveryDto,
} from "./dto/delivery.dto";

const transitions: Record<DeliveryStatus, DeliveryStatus[]> = {
  AWAITING_PAYMENT: ["CANCELED"],
  PREPARING: ["READY_FOR_PICKUP", "IN_TRANSIT", "ISSUE", "CANCELED"],
  READY_FOR_PICKUP: ["IN_TRANSIT", "DELIVERED", "ISSUE", "CANCELED"],
  IN_TRANSIT: ["DELIVERED", "ISSUE", "CANCELED"],
  DELIVERED: ["ISSUE"],
  CONFIRMED: [],
  ISSUE: ["PREPARING", "IN_TRANSIT", "DELIVERED", "CANCELED"],
  CANCELED: [],
};

const deliveryInclude = {
  handoffAsset: {
    select: {
      deliveryType: true,
      format: true,
      id: true,
      publicId: true,
      purpose: true,
      resourceType: true,
      secureUrl: true,
      status: true,
    },
  },
  pickupLocation: true,
  customer: { include: { contacts: true } },
  sale: {
    include: {
      sourceRequest: { select: { referenceCode: true } },
      receipt: true,
      items: true,
      payments: true,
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
  events: { orderBy: { createdAt: "asc" as const } },
  feedback: true,
  issues: {
    include: { supportRequest: true },
    orderBy: { openedAt: "desc" as const },
  },
};

@Injectable()
export class DeliveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: ActivityService,
    private readonly messaging: MessagingService,
    private readonly config: ConfigService,
    private readonly valueFeedback: FoundingValueFeedbackService,
    private readonly media: MediaService,
  ) {}

  onModuleInit() {
    this.messaging.registerReceiptHandler(async (account, token) => {
      await this.confirm(account, token, "WhatsApp");
    });
  }

  async list(auth: OwnerAuthContext) {
    const deliveries = await this.prisma.delivery.findMany({
      where: { businessId: auth.businessId },
      include: deliveryInclude,
      orderBy: { updatedAt: "desc" },
    });
    return deliveries.map((delivery) => this.protectDelivery(delivery));
  }

  async get(auth: OwnerAuthContext, id: string) {
    const delivery = await this.prisma.delivery.findFirstOrThrow({
      where: { id, businessId: auth.businessId },
      include: deliveryInclude,
    });
    return this.protectDelivery(delivery);
  }

  async createShareLink(auth: OwnerAuthContext, id: string) {
    const delivery = await this.assertOwned(auth.businessId, id);
    const generated = createOpaqueToken();
    await this.prisma.deliveryShareToken.create({
      data: {
        deliveryId: delivery.id,
        tokenHash: generated.tokenHash,
      },
    });
    return { token: generated.token };
  }

  async update(
    auth: OwnerAuthContext,
    deliveryId: string,
    dto: UpdateDeliveryDto,
  ) {
    const delivery = await this.assertOwned(auth.businessId, deliveryId);
    if (
      delivery.status === "AWAITING_PAYMENT" &&
      dto.status !== "AWAITING_PAYMENT" &&
      dto.status !== "CANCELED"
    ) {
      throw new BadRequestException(
        "Record or verify a bank-transfer payment before starting delivery",
      );
    }
    if (dto.status !== delivery.status && !transitions[delivery.status].includes(dto.status)) {
      throw new BadRequestException(
        `Delivery cannot move from “${deliveryStageLabel(delivery.status, delivery.journeyMethod)}” to “${deliveryStageLabel(dto.status, delivery.journeyMethod)}”`,
      );
    }
    const courierService = updatedOptionalText(dto.courierService, delivery.courierService);
    const courierName = updatedOptionalText(dto.courierName, delivery.courierName);
    const courierPhone = updatedOptionalText(dto.courierPhone, delivery.courierPhone);
    const method = delivery.journeyMethod;
    const methodTransitions: Record<string, Partial<Record<DeliveryStatus, DeliveryStatus[]>>> = {
      SHOP_DELIVERY: {
        PREPARING: ["READY_FOR_PICKUP"],
        READY_FOR_PICKUP: ["IN_TRANSIT"],
        IN_TRANSIT: ["DELIVERED"],
      },
      CUSTOMER_PICKUP: {
        PREPARING: ["READY_FOR_PICKUP"],
        READY_FOR_PICKUP: [],
      },
      CUSTOMER_RIDER: {
        PREPARING: ["READY_FOR_PICKUP"],
        READY_FOR_PICKUP: ["IN_TRANSIT"],
        IN_TRANSIT: [],
      },
    };
    const journeyTransitions = methodTransitions[method]?.[delivery.status];
    if (
      dto.status !== delivery.status
      && journeyTransitions
      && ![...journeyTransitions, "ISSUE", "CANCELED"].includes(dto.status)
    ) {
      throw new BadRequestException(
        `This ${method.toLowerCase().replaceAll("_", " ")} journey cannot move from “${deliveryStageLabel(delivery.status, method)}” to “${deliveryStageLabel(dto.status, method)}”. Complete the current step first.`,
      );
    }
    if (method === "CUSTOMER_PICKUP" && ["IN_TRANSIT", "DELIVERED"].includes(dto.status)) {
      throw new BadRequestException("Customer pickup moves from ready for pickup to code-confirmed handoff");
    }
    if (method === "CUSTOMER_RIDER" && dto.status === "DELIVERED") {
      throw new BadRequestException("A customer-rider order is confirmed by the customer after merchant handoff");
    }
    if (dto.status === "IN_TRANSIT") {
      const missing = [
        !courierService && "delivery service",
        !courierName && "rider name",
        !courierPhone && "rider phone",
      ].filter(Boolean);
      if (missing.length) {
        throw new BadRequestException(
          `Add the ${missing.join(", ")} before marking this order in transit`,
        );
      }
    }
    if (dto.handoffAssetId) {
      const asset = await this.prisma.mediaAsset.findFirst({
        where: { id: dto.handoffAssetId, businessId: auth.businessId, purpose: "DELIVERY_HANDOFF", status: "ACTIVE" },
        select: { id: true },
      });
      if (!asset) throw new BadRequestException("Handoff photo is invalid");
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.status === "CANCELED") {
        const paymentState = await tx.sale.findUniqueOrThrow({
          where: { id: delivery.saleId },
          select: { amountPaid: true },
        });
        if (paymentState.amountPaid.greaterThan(0)) {
          throw new BadRequestException(
            "Record the full refund before canceling this paid order",
          );
        }
      }
      const updated = await tx.delivery.update({
        where: { id: deliveryId, status: delivery.status },
        data: {
          status: dto.status,
          trackingUrl: optionalText(dto.trackingUrl),
          trackingCode: optionalText(dto.trackingCode),
          courier: optionalText(dto.courier),
          courierService: optionalText(dto.courierService),
          courierName: optionalText(dto.courierName),
          courierPhone: optionalText(dto.courierPhone),
          handoffAssetId: dto.handoffAssetId,
          address: dto.address?.trim(),
          googlePlaceId: dto.googlePlaceId?.trim(),
          latitude: dto.latitude,
          longitude: dto.longitude,
          deliveredAt:
            dto.status === "DELIVERED" && !delivery.deliveredAt
              ? new Date()
              : undefined,
          handoffCodeIssuedAt:
            customerHandoffCodeAvailable(method, dto.status) && !delivery.handoffCodeIssuedAt
              && (method === "CUSTOMER_PICKUP" || (dto.status === "IN_TRANSIT" && dto.offerHandoffCode === true))
              ? new Date()
              : undefined,
          riderDetailsAddedAt:
            method === "CUSTOMER_RIDER" && courierName && courierPhone && !delivery.riderDetailsAddedAt
              ? new Date()
              : undefined,
          handedOffAt:
            method === "CUSTOMER_RIDER" && dto.status === "IN_TRANSIT" && !delivery.handedOffAt
              ? new Date()
              : undefined,
          events: {
            create: {
              actorId: auth.userId,
              status: dto.status,
              note: dto.note?.trim(),
            },
          },
        },
        include: deliveryInclude,
      });
      if (dto.status === "IN_TRANSIT" && updated.sale?.items?.some(item => item.rentalStartAt)) {
        await tx.saleItem.updateMany({ where: { saleId: delivery.saleId, rentalStartAt: { not: null }, rentalDispatchedAt: null }, data: { rentalDispatchedAt: new Date() } });
      }
      if (dto.status === "CANCELED") {
        await cancelSaleAndRestoreInventory(tx, delivery.saleId);
      }
      await this.activity.record(
        {
          businessId: auth.businessId,
          actorId: auth.userId,
          customerId: delivery.customerId,
          saleId: delivery.saleId,
          deliveryId,
          type: "DELIVERY_STATUS_UPDATED",
          title: dto.status === "DELIVERED" ? "Shop reported delivery · awaiting customer confirmation" : `Delivery moved to ${dto.status.toLowerCase().replaceAll("_", " ")}`,
          description: dto.note?.trim(),
          awardTrust: false,
        },
        tx,
      );
      return updated;
    });
    await this.messaging.enqueueDelivery(auth, deliveryId).catch(() => undefined);
    return this.protectDelivery(updated);
  }

  async switchPickupMethod(
    customerAccountId: string,
    token: string,
    dto: SwitchPickupMethodDto,
  ) {
    const delivery = await this.findByToken(customerAccountId, token);
    if (!["CUSTOMER_PICKUP", "CUSTOMER_RIDER"].includes(dto.method)) {
      throw new BadRequestException("Pickup can only switch between personal pickup and customer rider");
    }
    if (!["CUSTOMER_PICKUP", "CUSTOMER_RIDER"].includes(delivery.journeyMethod)) {
      throw new BadRequestException("Only pickup orders can change their collector");
    }
    if (!["AWAITING_PAYMENT", "PREPARING", "READY_FOR_PICKUP"].includes(delivery.status) || delivery.handedOffAt) {
      throw new BadRequestException("Pickup method can no longer be changed after handoff");
    }
    const riderDetails = dto.method === "CUSTOMER_RIDER"
      && Boolean(dto.riderName?.trim() && dto.riderPhone?.trim());
    if (dto.method === "CUSTOMER_RIDER" && (!riderDetails || !RECIPIENT_PHONE_PATTERN.test(dto.riderPhone!.trim()))) {
      throw new BadRequestException("Add the rider’s name and a valid phone number (7–15 digits)");
    }
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.delivery.updateMany({
        where: { id: delivery.id, status: delivery.status, journeyMethod: delivery.journeyMethod, handedOffAt: null },
        data: {
          journeyMethod: dto.method,
          courierService: dto.method === "CUSTOMER_RIDER" ? optionalText(dto.riderService) : null,
          courierName: dto.method === "CUSTOMER_RIDER" ? optionalText(dto.riderName) : null,
          courierPhone: dto.method === "CUSTOMER_RIDER" ? optionalText(dto.riderPhone) : null,
          trackingUrl: dto.method === "CUSTOMER_RIDER" ? optionalText(dto.trackingUrl) : null,
          riderDetailsAddedAt: riderDetails ? new Date() : null,
          handoffCodeIssuedAt: dto.method === "CUSTOMER_PICKUP" && delivery.status === "READY_FOR_PICKUP" ? new Date() : null,
        },
      });
      if (updated.count !== 1) throw new BadRequestException("The order changed. Refresh its journey before changing collection details.");
      await tx.deliveryEvent.create({ data: { deliveryId: delivery.id, status: delivery.status, note: dto.method === "CUSTOMER_RIDER" ? "Customer will send a rider" : "Customer will collect personally" } });
    });
    return this.getPublic(customerAccountId, token);
  }

  async confirmHandoff(auth: OwnerAuthContext, deliveryId: string, dto: ConfirmDeliveryHandoffDto) {
    const delivery = await this.assertOwned(auth.businessId, deliveryId);
    const allowed = delivery.journeyMethod === "CUSTOMER_PICKUP"
      ? delivery.status === "READY_FOR_PICKUP"
      : delivery.journeyMethod === "SHOP_DELIVERY" && customerHandoffCodeAvailable(delivery.journeyMethod, delivery.status);
    if (!allowed || !delivery.handoffCodeIssuedAt) {
      throw new BadRequestException("A handoff code is not expected at this step");
    }
    if (!safeCodeEqual(this.handoffCode(delivery.id), dto.code)) {
      throw new BadRequestException("Handoff code is incorrect");
    }
    const updated = await this.completeDelivery(delivery, auth.userId, "Handoff code confirmed");
    await this.messaging.enqueueCustomerMemoryPrompt(delivery.id).catch(() => undefined);
    await this.valueFeedback.captureIfQualified(this.prisma, delivery.businessId, delivery.saleId).catch(() => undefined);
    return updated;
  }

  async createCustomerReceiptLink(customerAccountId: string, token: string) {
    const delivery = await this.findByToken(customerAccountId, token);
    const receipt = await this.prisma.receipt.findFirst({
      where: { saleId: delivery.saleId, status: { not: "VOID" }, OR: [{ customer: { accountId: customerAccountId } }, { sale: { sourceRequest: { customerAccountId } } }] },
      select: { id: true },
    });
    if (!receipt) throw new NotFoundException("Receipt not available for this account");
    const generated = createOpaqueToken();
    await this.prisma.receiptShareToken.create({ data: { receiptId: receipt.id, tokenHash: generated.tokenHash } });
    return { token: generated.token };
  }

  async getPublic(customerAccountId: string, token: string) {
    const delivery = await this.findByToken(customerAccountId, token);
    const record = await this.prisma.delivery.findUniqueOrThrow({
        where: { id: delivery.id },
        include: {
          ...deliveryInclude,
          sale: { include: { ...deliveryInclude.sale.include, payments: { where: { type: "REFUND" }, include: { evidenceAsset: { select: paymentEvidenceSelect } }, orderBy: { createdAt: "desc" } } } },
          business: {
            include: { logoAsset: true, contacts: true, preferences: true },
          },
        },
      });
    return {
      ...sanitizePublicDelivery(this.protectDelivery(record)),
      directReceipt: record.journeyMethod === "SHOP_DELIVERY",
      rentals: record.sale.items.some(item => item.rentalStartAt) ? await this.rentalItems(record.saleId) : [],
      refunds: (record.sale.payments || []).filter(payment => payment.type === "REFUND").map(payment => ({
        id: payment.id, amount: payment.amount, createdAt: payment.createdAt,
        evidence: payment.evidenceAsset ? { secureUrl: this.media.protectAsset(payment.evidenceAsset).secureUrl } : null,
      })),
      handoffCode: record.sale.paymentStatus !== "REFUNDED" && record.handoffCodeIssuedAt && customerHandoffCodeAvailable(record.journeyMethod, record.status)
        ? this.handoffCode(record.id)
        : null,
    };
  }

  async confirm(customerAccountId: string, token: string, source: "WhatsApp" | "web" = "web") {
    const delivery = await this.findByToken(customerAccountId, token);
    if (delivery.status === "CONFIRMED") {
      const confirmed = await this.prisma.delivery.findUniqueOrThrow({
        where: { id: delivery.id },
        include: deliveryInclude,
      });
      return this.protectDelivery(confirmed);
    }
    const canConfirm = delivery.journeyMethod === "CUSTOMER_RIDER"
      ? delivery.status === "IN_TRANSIT"
      : delivery.journeyMethod === "SHOP_DELIVERY" && customerHandoffCodeAvailable(delivery.journeyMethod, delivery.status);
    if (!canConfirm) {
      throw new BadRequestException("The merchant must complete the handoff step first");
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.assertPaymentSettled(tx, delivery.saleId);
      const updated = await tx.delivery.update({
        where: { id: delivery.id, status: delivery.status, sale: { paymentStatus: "PAID" } },
        data: {
          status: "CONFIRMED",
          ...(delivery.status === "IN_TRANSIT" && delivery.journeyMethod === "SHOP_DELIVERY" ? { deliveredAt: new Date() } : {}),
          confirmedAt: new Date(),
          events: {
            create: {
              status: "CONFIRMED",
              note: source === "WhatsApp" ? "Customer confirmed receipt on WhatsApp" : "Customer confirmed delivery",
            },
          },
        },
        include: deliveryInclude,
      });
      await this.activity.record(
        {
          businessId: delivery.businessId,
          customerId: delivery.customerId,
          saleId: delivery.saleId,
          deliveryId: delivery.id,
          type: "DELIVERY_CONFIRMED",
          title: source === "WhatsApp" ? "Customer confirmed receipt on WhatsApp" : "Customer confirmed delivery",
        },
        tx,
      );
      return updated;
    });
    await this.messaging.enqueueCustomerMemoryPrompt(delivery.id).catch(() => undefined);
    await this.valueFeedback.captureIfQualified(this.prisma, delivery.businessId, delivery.saleId).catch(() => undefined);
    return this.protectDelivery(updated);
  }

  async feedback(customerAccountId: string, token: string, dto: SubmitDeliveryFeedbackDto) {
    const delivery = await this.findByToken(customerAccountId, token);
    if (delivery.status !== "CONFIRMED") {
      throw new BadRequestException("Confirm delivery before leaving feedback");
    }
    const existing = await this.prisma.customerFeedback.findUnique({
      where: { deliveryId: delivery.id },
    });
    if (existing) return existing;
    return this.prisma.$transaction(async (tx) => {
      const feedback = await tx.customerFeedback.create({
        data: {
          businessId: delivery.businessId,
          customerId: delivery.customerId,
          saleId: delivery.saleId,
          deliveryId: delivery.id,
          rating: dto.rating,
          comment: dto.comment?.trim(),
        },
      });
      await this.activity.record(
        {
          businessId: delivery.businessId,
          customerId: delivery.customerId,
          saleId: delivery.saleId,
          deliveryId: delivery.id,
          type: "FEEDBACK_SUBMITTED",
          title: "Customer feedback submitted",
          metadata: { rating: dto.rating },
        },
        tx,
      );
      return feedback;
    });
  }

  async createIssue(customerAccountId: string, token: string, dto: CreateDeliveryIssueDto) {
    const delivery = await this.findByToken(customerAccountId, token);
    return this.prisma.$transaction(async (tx) => {
      const issue = await tx.customerIssue.create({
        data: {
          businessId: delivery.businessId,
          customerId: delivery.customerId,
          saleId: delivery.saleId,
          deliveryId: delivery.id,
          description: dto.description.trim(),
        },
      });
      await this.activity.record(
        {
          businessId: delivery.businessId,
          customerId: delivery.customerId,
          saleId: delivery.saleId,
          deliveryId: delivery.id,
          type: "ISSUE_OPENED",
          title: "Customer opened a delivery issue",
          awardTrust: false,
        },
        tx,
      );
      return issue;
    });
  }

  async resolveIssue(
    auth: OwnerAuthContext,
    deliveryId: string,
    issueId: string,
  ) {
    const delivery = await this.assertOwned(auth.businessId, deliveryId);
    const issue = await this.prisma.customerIssue.findFirst({
      where: {
        id: issueId,
        deliveryId,
        businessId: auth.businessId,
        status: "OPEN",
      },
    });
    if (!issue) throw new NotFoundException("Open issue not found");
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.customerIssue.update({
        where: { id: issue.id },
        data: { status: "RESOLVED", resolvedAt: new Date() },
      });
      await this.activity.record(
        {
          businessId: auth.businessId,
          actorId: auth.userId,
          customerId: delivery.customerId,
          saleId: delivery.saleId,
          deliveryId,
          type: "ISSUE_RESOLVED",
          title: "Delivery issue resolved",
        },
        tx,
      );
      return updated;
    });
  }

  async escalateIssue(
    auth: OwnerAuthContext,
    deliveryId: string,
    issueId: string,
  ) {
    const delivery = await this.assertOwned(auth.businessId, deliveryId);
    const issue = await this.prisma.customerIssue.findFirst({
      where: { id: issueId, deliveryId, businessId: auth.businessId },
      include: { supportRequest: true },
    });
    if (!issue) throw new NotFoundException("Issue not found");
    if (issue.supportRequest) return issue.supportRequest;

    return this.prisma.supportRequest.create({
      data: {
        businessId: auth.businessId,
        customerIssueId: issue.id,
        topic: `Order issue · ${delivery.sale.referenceCode}`,
        message: issue.description,
      },
    });
  }

  private async assertOwned(businessId: string, id: string) {
    const delivery = await this.prisma.delivery.findFirst({
      where: { id, businessId },
      include: { sale: true },
    });
    if (!delivery) throw new NotFoundException("Delivery not found");
    return delivery;
  }

  async getRentalItems(auth: OwnerAuthContext, deliveryId: string) {
    const delivery = await this.prisma.delivery.findFirst({ where: { id: deliveryId, businessId: auth.businessId } });
    if (!delivery) throw new NotFoundException("Order journey not found");
    return this.rentalItems(delivery.saleId);
  }

  private async rentalItems(saleId: string) {
    const items = await this.prisma.saleItem.findMany({ where: { saleId, rentalStartAt: { not: null } },
      include: { rentalReceiveAsset: { select: paymentEvidenceSelect }, rentalReturnAsset: { select: paymentEvidenceSelect } } });
    return items.map(item => {
      const terms = readRentalTerms(item.rental)!;
      return { id: item.id, name: item.name, quantity: item.quantity, terms,
        dispatchedAt: item.rentalDispatchedAt, receivedAt: item.rentalReceivedAt, returnedAt: item.rentalReturnedAt,
        lateFee: item.rentalLateFee,
        calculatedLateFee: rentalLateFee(terms, item.quantity, item.rentalReturnedAt ?? new Date()).amount.toFixed(2),
        receivePhoto: item.rentalReceiveAsset ? this.media.protectAsset(item.rentalReceiveAsset).secureUrl : null,
        returnPhoto: item.rentalReturnAsset ? this.media.protectAsset(item.rentalReturnAsset).secureUrl : null,
      };
    });
  }

  private async rentalForCustomer(customerAccountId: string, token: string, itemId: string) {
    const delivery = await this.findByToken(customerAccountId, token);
    const item = await this.prisma.saleItem.findFirst({ where: { id: itemId, saleId: delivery.saleId, rentalStartAt: { not: null } }, include: { sale: true } });
    if (!item) throw new NotFoundException("Rental not found");
    const ready = delivery.journeyMethod === "CUSTOMER_PICKUP" ? delivery.status === "READY_FOR_PICKUP"
      : delivery.journeyMethod === "CUSTOMER_RIDER" ? delivery.status === "IN_TRANSIT" : delivery.journeyMethod === "SHOP_DELIVERY" && customerHandoffCodeAvailable(delivery.journeyMethod, delivery.status);
    if (!ready || item.sale.status === "CANCELED" || item.sale.paymentStatus !== "PAID") throw new BadRequestException("Complete payment and wait for the rental handoff before adding your receipt photo");
    return { delivery, item };
  }

  async rentalReceiveSignature(customerAccountId: string, token: string, itemId: string) {
    const { delivery, item } = await this.rentalForCustomer(customerAccountId, token, itemId);
    if (item.rentalReceivedAt) throw new BadRequestException("The receipt photo is already recorded");
    return this.media.createRentalUploadSignature(delivery.businessId, itemId, "receive");
  }

  async receiveRental(customerAccountId: string, token: string, itemId: string, dto: RentalPhotoDto) {
    const { delivery, item } = await this.rentalForCustomer(customerAccountId, token, itemId);
    if (item.rentalReceivedAt) return this.rentalItems(item.saleId);
    const asset = await this.media.registerRentalAsset(delivery.businessId, itemId, "receive", dto);
    await this.prisma.$transaction(async tx => {
      const current = await tx.delivery.findUniqueOrThrow({ where: { id: delivery.id }, include: { sale: true } });
      if (current.status !== delivery.status || current.sale.status === "CANCELED" || current.sale.paymentStatus !== "PAID") throw new BadRequestException("This order changed. Refresh before confirming receipt");
      const changed = await tx.saleItem.updateMany({ where: { id: itemId, rentalReceivedAt: null }, data: { rentalReceivedAt: new Date(), rentalReceiveAssetId: asset.id } });
      if (changed.count) await tx.deliveryEvent.create({ data: { deliveryId: delivery.id, status: current.status, note: `Customer photographed receipt of ${item.name}` } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return this.rentalItems(item.saleId);
  }

  private async rentalForOwner(auth: OwnerAuthContext, deliveryId: string, itemId: string) {
    const delivery = await this.prisma.delivery.findFirst({ where: { id: deliveryId, businessId: auth.businessId } });
    if (!delivery) throw new NotFoundException("Order journey not found");
    const item = await this.prisma.saleItem.findFirst({ where: { id: itemId, saleId: delivery.saleId, rentalStartAt: { not: null } } });
    if (!item) throw new NotFoundException("Rental not found");
    if (!item.rentalReceivedAt && !item.rentalDispatchedAt) throw new BadRequestException("This rental has not been handed out yet");
    return { delivery, item };
  }

  async rentalReturnSignature(auth: OwnerAuthContext, deliveryId: string, itemId: string) {
    const { item } = await this.rentalForOwner(auth, deliveryId, itemId);
    if (item.rentalReturnedAt) throw new BadRequestException("This rental is already returned");
    return this.media.createRentalUploadSignature(auth.businessId, itemId, "return");
  }

  async returnRental(auth: OwnerAuthContext, deliveryId: string, itemId: string, dto: ReturnRentalDto) {
    const { delivery, item } = await this.rentalForOwner(auth, deliveryId, itemId);
    if (item.rentalReturnedAt) return this.rentalItems(item.saleId);
    const asset = await this.media.registerRentalAsset(auth.businessId, itemId, "return", dto);
    await this.prisma.$transaction(async tx => {
      const current = await tx.saleItem.findUniqueOrThrow({ where: { id: item.id } });
      if (current.rentalReturnedAt) return;
      const sale = await tx.sale.findUniqueOrThrow({ where: { id: item.saleId } });
      const returnedAt = new Date();
      const calculated = rentalLateFee(readRentalTerms(current.rental)!, current.quantity, returnedAt).amount;
      if (dto.applyLateFee && (sale.status === "CANCELED" || sale.paymentStatus === "REFUNDED")) throw new BadRequestException("Record the return without a late fee for a canceled or refunded order");
      if (dto.applyLateFee && (!dto.expectedLateFee || !calculated.equals(dto.expectedLateFee))) throw new BadRequestException("The late fee changed. Refresh and review the current amount");
      const fee = dto.applyLateFee ? calculated : new Prisma.Decimal(0);
      const total = sale.total.add(fee);
      if (total.greaterThan("9999999999.99")) throw new BadRequestException("The late fee exceeds the supported order total. Record the return without a fee");
      await tx.saleItem.update({ where: { id: item.id }, data: { rentalReturnedAt: returnedAt, rentalReturnAssetId: asset.id, rentalLateFee: fee } });
      if (fee.greaterThan(0)) {
        await tx.sale.update({ where: { id: sale.id }, data: { total, subtotal: sale.subtotal.add(fee), paymentStatus: sale.amountPaid.greaterThan(0) ? "PARTIAL" : "UNPAID" } });
        await tx.saleItem.create({ data: { saleId: sale.id, name: `Late return fee — ${item.name}`, quantity: 1, unitPrice: fee, total: fee, priceAdjustmentReason: "Agreed rental policy; shop confirmed late return" } });
      }
      await tx.deliveryEvent.create({ data: { deliveryId, actorId: auth.userId, status: delivery.status, note: `${item.name} returned${fee.greaterThan(0) ? `; late fee ${sale.currency} ${fee.toFixed(2)} added` : "; no late fee charged"}` } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return this.rentalItems(item.saleId);
  }

  private async findByToken(customerAccountId: string, token: string) {
    const tokenHash = hashToken(token);
    const delivery = await this.prisma.delivery.findFirst({
      where: {
        tokenHash,
        OR: [
          { customer: { accountId: customerAccountId } },
          { sale: { sourceRequest: { customerAccountId } } },
        ],
      },
    });
    if (delivery) return delivery;
    const shared = await this.prisma.deliveryShareToken.findFirst({
      where: {
        tokenHash,
        revokedAt: null,
        delivery: {
          OR: [
            { customer: { accountId: customerAccountId } },
            { sale: { sourceRequest: { customerAccountId } } },
          ],
        },
      },
      include: { delivery: true },
    });
    if (shared) return shared.delivery;

    const convertedRequest = await this.prisma.orderRequest.findFirst({
      where: customerOrderRequestTokenWhere(customerAccountId, tokenHash),
      include: { convertedSale: { include: { delivery: true } } },
    });
    if (convertedRequest?.convertedSale?.delivery) {
      return convertedRequest.convertedSale.delivery;
    }
    throw new NotFoundException("Delivery not found");
  }

  private handoffCode(deliveryId: string) {
    const secret = this.config.get<string>("SESSION_HASH_SECRET", "");
    if (!secret) throw new BadRequestException("Handoff codes are not configured");
    const digest = createHmac("sha256", secret).update(`delivery-handoff:${deliveryId}`).digest();
    return (digest.readUInt32BE(0) % 1_000_000).toString().padStart(6, "0");
  }

  private async completeDelivery(
    delivery: { id: string; businessId: string; customerId: string; saleId: string; status: DeliveryStatus },
    actorId: string | undefined,
    note: string,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.assertPaymentSettled(tx, delivery.saleId);
      const updated = await tx.delivery.update({
        where: { id: delivery.id, status: delivery.status, sale: { paymentStatus: "PAID" } },
        data: {
          status: "CONFIRMED",
          confirmedAt: new Date(),
          ...(delivery.status === "IN_TRANSIT" ? { deliveredAt: new Date() } : {}),
          handedOffAt: new Date(),
          events: { create: { actorId, status: "CONFIRMED", note } },
        },
        include: deliveryInclude,
      });
      await this.activity.record({
        businessId: delivery.businessId,
        actorId,
        customerId: delivery.customerId,
        saleId: delivery.saleId,
        deliveryId: delivery.id,
        type: "DELIVERY_CONFIRMED",
        title: note,
      }, tx);
      return updated;
    });
    return this.protectDelivery(updated);
  }

  private async assertPaymentSettled(tx: Prisma.TransactionClient, saleId: string) {
    const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId }, select: { amountPaid: true, total: true, paymentStatus: true, items: { select: { rentalStartAt: true, rentalReceiveAssetId: true } } } });
    if (sale.items?.some(item => item.rentalStartAt && !item.rentalReceiveAssetId)) throw new BadRequestException("The customer must add a photo of each rental before confirming receipt");
    if (sale.paymentStatus !== "PAID" || sale.amountPaid.lessThan(sale.total)) {
      throw new BadRequestException("Record or verify the remaining payment before confirming this order");
    }
  }

  private protectDelivery<T extends {
    handoffAsset: {
      deliveryType: string;
      format: string;
      publicId: string;
      purpose: MediaPurpose;
      resourceType: string;
      secureUrl: string;
      status: string;
    } | null;
  }>(delivery: T) {
    if (!("handoffAsset" in delivery)) return delivery;
    return {
      ...delivery,
      optionalHandoff: true,
      directReceipt: "journeyMethod" in delivery && delivery.journeyMethod === "SHOP_DELIVERY",
      handoffAsset: delivery.handoffAsset
        ? this.media.protectAsset(delivery.handoffAsset)
        : null,
    };
  }
}

function safeCodeEqual(expected: string, actual: string) {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual.trim());
  return left.length === right.length && timingSafeEqual(left, right);
}

function sanitizePublicDelivery(delivery: Record<string, unknown>) {
  const value = delivery as {
    address: string | null;
    isGift: boolean;
    recipientName: string | null;
    recipientPhone: string | null;
    giftOccasion: string | null;
    business: {
      id: string;
      contacts: Array<{
        isPrimary: boolean;
        label: string | null;
        platform: string;
        value: string;
      }>;
      logoAsset: { secureUrl: string } | null;
      name: string;
    };
    confirmedAt: Date | null;
    journeyMethod: string;
    pickupLabel: string | null;
    pickupAddress: string | null;
    pickupGooglePlaceId: string | null;
    handoffAsset: { id: string; secureUrl: string } | null;
    handedOffAt: Date | null;
    riderDetailsAddedAt: Date | null;
    events: Array<{
      createdAt: Date;
      id: string;
      isPublic: boolean;
      note: string | null;
      status: string;
    }>;
    feedback: Array<{ rating: number }>;
    issues: Array<{
      description: string;
      id: string;
      openedAt: Date;
      resolvedAt: Date | null;
      status: string;
      supportRequest: {
        createdAt: Date;
        id: string;
        status: string;
      } | null;
    }>;
    id: string;
    sale: {
      amountPaid: unknown;
      currency: string;
      subtotal: unknown;
      deliveryFee: unknown;
      id: string;
      sourceRequestId: string | null;
      items: Array<{
        id: string;
        imageUrl: string | null;
        name: string;
        quantity: number;
        total: unknown;
      }>;
      paymentInstruction: {
        accountName: string | null;
        accountNumber: string | null;
        bankName: string | null;
        instructions: string | null;
        method: string;
      } | null;
      paymentProofs: Array<{
        amount: unknown;
        id: string;
        reference: string | null;
        reviewNote: string | null;
        status: string;
        submittedAt: Date;
      }>;
      paymentStatus: string;
      sourceRequest?: { referenceCode: string } | null;
      referenceCode: string;
      total: unknown;
    };
    status: string;
    courier: string | null;
    courierName: string | null;
    courierPhone: string | null;
    courierService: string | null;
    trackingCode: string | null;
    trackingUrl: string | null;
  };

  return {
    address: value.address,
    business: {
      id: value.business.id,
      name: value.business.name,
      contacts: value.business.contacts.map((contact) => ({
        isPrimary: contact.isPrimary,
        label: contact.label,
        platform: contact.platform,
        value: contact.value,
      })),
      logoAsset: value.business.logoAsset
        ? { secureUrl: value.business.logoAsset.secureUrl }
        : null,
    },
    isGift: value.isGift,
    recipientName: value.isGift ? value.recipientName : null,
    recipientPhone: value.isGift ? value.recipientPhone : null,
    giftOccasion: value.isGift ? value.giftOccasion : null,
    confirmedAt: value.confirmedAt,
    journeyMethod: value.journeyMethod,
    pickupLabel: value.pickupLabel,
    pickupAddress: value.pickupAddress,
    pickupGooglePlaceId: value.pickupGooglePlaceId,
    handedOffAt: value.handedOffAt,
    riderDetailsAddedAt: value.riderDetailsAddedAt,
    handoffAsset: value.handoffAsset,
    events: value.events
      .filter((event) => event.isPublic)
      .map((event) => ({
        createdAt: event.createdAt,
        id: event.id,
        note: event.note,
        status: event.status,
      })),
    feedback: value.feedback.map((entry) => ({ rating: entry.rating })),
    issues: value.issues.map((issue) => ({
      description: issue.description,
      id: issue.id,
      openedAt: issue.openedAt,
      resolvedAt: issue.resolvedAt,
      status: issue.status,
      supportRequest: issue.supportRequest
        ? {
            createdAt: issue.supportRequest.createdAt,
            id: issue.supportRequest.id,
            status: issue.supportRequest.status,
          }
        : null,
    })),
    id: value.id,
    sale: {
      amountPaid: value.sale.amountPaid,
      currency: value.sale.currency,
      subtotal: value.sale.subtotal,
      deliveryFee: value.sale.deliveryFee,
      id: value.sale.id,
      sourceRequestId: value.sale.sourceRequestId,
      items: value.sale.items.map((item) => ({
        id: item.id,
        imageUrl: item.imageUrl,
        name: item.name,
        quantity: item.quantity,
        total: item.total,
      })),
      paymentInstruction: value.sale.paymentInstruction
        ? {
            accountName: value.sale.paymentInstruction.accountName,
            accountNumber: value.sale.paymentInstruction.accountNumber,
            bankName: value.sale.paymentInstruction.bankName,
            instructions: value.sale.paymentInstruction.instructions,
            method: value.sale.paymentInstruction.method,
          }
        : null,
      paymentProofs: value.sale.paymentProofs.map((proof) => ({
        amount: proof.amount,
        id: proof.id,
        reference: proof.reference,
        rejectionReason: proof.status === "REJECTED" ? proof.reviewNote : null,
        status: proof.status,
        submittedAt: proof.submittedAt,
      })),
      paymentStatus: value.sale.paymentStatus,
      referenceCode: value.sale.sourceRequest?.referenceCode ?? value.sale.referenceCode,
      total: value.sale.total,
    },
    status: value.status,
    courier: value.courier,
    courierName: value.courierName,
    courierPhone: value.courierPhone,
    courierService: value.courierService,
    trackingCode: value.trackingCode,
    trackingUrl: value.trackingUrl,
  };
}

function optionalText(value: string | undefined) {
  if (value === undefined) return undefined;
  return value.trim() || null;
}

function updatedOptionalText(
  next: string | undefined,
  current: string | null,
) {
  return next === undefined ? current?.trim() || null : next.trim() || null;
}
