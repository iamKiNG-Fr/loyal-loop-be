import { quoteRental, rentalUnit, readRentalTerms, reserveRentalCapacity } from "../../common/rental";
import { validateGiftRecipient } from "../../common/gift-recipient";
import { paymentEvidenceSelect, type PaymentEvidenceAsset } from "../../common/payment-evidence";
import { assertSameCurrency } from "../../common/business-currency";
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { paginated } from "../../common/api-response";
import {
  createOpaqueToken,
  createReference,
} from "../../common/crypto.util";
import type { OwnerAuthContext } from "../../common/request-context";
import {
  consumeSaleInventory,
  type InventoryClaim,
} from "../../common/sale-inventory";
import { BusinessCapability, MediaPurpose, Prisma } from "../../generated/prisma/client";
import { ActivityService } from "../activity/activity.service";
import { FoundingValueFeedbackService } from "../founding-value-feedback/founding-value-feedback.service";
import { PrismaService } from "../prisma/prisma.service";
import { MessagingService } from "../messaging/messaging.service";
import { MediaService } from "../media/media.service";
import {
  CreateSaleDto,
  RecordPaymentDto,
  SaleListDto,
} from "./dto/sale.dto";

const saleInclude = {
  customer: true,
  items: true,
  payments: { include: { evidenceAsset: { select: paymentEvidenceSelect } }, orderBy: { createdAt: "asc" as const } },
  paymentInstruction: true,
  paymentProofs: {
    select: {
      amount: true,
      asset: {
        select: {
          secureUrl: true,
          deliveryType: true,
          format: true,
          publicId: true,
          purpose: true,
          resourceType: true,
          status: true,
        },
      },
      id: true,
      reference: true,
      status: true,
      submittedAt: true,
    },
    orderBy: { submittedAt: "desc" as const },
  },
  receipt: true,
  delivery: { include: { events: { orderBy: { createdAt: "asc" as const } } } },
};

// The same shape as saleInclude for a sale that was created a moment ago.
const newSaleInclude = {
  customer: true,
  items: true,
  payments: { orderBy: { createdAt: "asc" as const } },
  paymentInstruction: true,
  receipt: true,
  delivery: { include: { events: { orderBy: { createdAt: "asc" as const } } } },
};

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: ActivityService,
    private readonly messaging: MessagingService,
    private readonly valueFeedback: FoundingValueFeedbackService,
    private readonly media: MediaService,
  ) {}

  async list(auth: OwnerAuthContext, query: SaleListDto) {
    const where: Prisma.SaleWhereInput = {
      businessId: auth.businessId,
      customerId: query.customerId,
      paymentStatus: query.paymentStatus,
      channel: query.channel,
      soldAt:
        query.dateFrom || query.dateTo
          ? {
              gte: query.dateFrom ? new Date(query.dateFrom) : undefined,
              lte: query.dateTo ? new Date(query.dateTo) : undefined,
            }
          : undefined,
      ...(query.query
        ? {
            OR: [
              {
                referenceCode: {
                  contains: query.query,
                  mode: "insensitive" as const,
                },
              },
              {
                customer: {
                  name: {
                    contains: query.query,
                    mode: "insensitive" as const,
                  },
                },
              },
              {
                items: {
                  some: {
                    name: {
                      contains: query.query,
                      mode: "insensitive" as const,
                    },
                  },
                },
              },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.sale.findMany({
        where,
        include: saleInclude,
        orderBy: { soldAt: "desc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.sale.count({ where }),
    ]);
    return paginated(
      items.map((sale) => this.protectSale(sale, this.canViewPaymentProofs(auth))),
      total,
      query.page,
      query.pageSize,
    );
  }

  async get(auth: OwnerAuthContext, id: string) {
    const sale = await this.prisma.sale.findFirstOrThrow({
      where: {
        businessId: auth.businessId,
        OR: [{ id }, { referenceCode: id }],
      },
      include: saleInclude,
    });
    return this.protectSale(sale, this.canViewPaymentProofs(auth));
  }

  async create(
    auth: OwnerAuthContext,
    dto: CreateSaleDto,
    idempotencyKey?: string,
    transaction?: Prisma.TransactionClient,
  ) {
    const db = transaction ?? this.prisma;
    const productIds = dto.items
      .map((item) => item.productId)
      .filter((id): id is string => Boolean(id));
    // These three reads do not depend on each other. Outside a transaction
    // they run on separate connections, so the wait is the slowest one, not
    // the sum. The duplicate check asks for the id only: loading the full
    // sale costs ten more statements even when nothing matches.
    const [duplicate, customer, products] = await Promise.all([
      idempotencyKey
        ? db.sale.findFirst({ where: { businessId: auth.businessId, idempotencyKey }, select: { id: true } })
        : null,
      db.customer.findFirst({
        where: { id: dto.customerId, businessId: auth.businessId },
      }),
      db.product.findMany({
        where: { id: { in: productIds }, businessId: auth.businessId },
        include: {
          images: {
            where: { isPrimary: true },
            include: { asset: true },
            take: 1,
          },
          variants: { where: { active: true } },
        },
      }),
    ]);
    if (duplicate) {
      const existing = await db.sale.findUniqueOrThrow({ where: { id: duplicate.id }, include: saleInclude });
      return { sale: this.protectSale(existing, this.canViewPaymentProofs(auth)) };
    }
    if (!customer) throw new NotFoundException("Customer not found");

    if (products.length !== new Set(productIds).size) {
      throw new BadRequestException("One or more products are invalid");
    }
    const sourceRequest = dto.sourceRequestId
      ? await db.orderRequest.findFirst({
        where: {
          id: dto.sourceRequestId,
          businessId: auth.businessId,
          status: { notIn: ["CONVERTED", "CANCELED"] },
        },
        include: { items: true },
      })
      : null;
    if (dto.sourceRequestId && !sourceRequest) {
      throw new BadRequestException("Order request cannot be converted");
    }

    const rentalPreferences = products.some(product => rentalUnit(product.attributes))
      ? await db.businessPreferences.findUnique({ where: { businessId: auth.businessId } }) : null;
    const matchedRentalItems = new Set<string>();
    const lines = dto.items.map((item) => {
      const product = item.productId
        ? products.find((entry) => entry.id === item.productId)
        : undefined;
      if (item.variantId && !product) {
        throw new BadRequestException("A product variant requires a catalog product");
      }
      const variant = item.variantId
        ? product?.variants.find((entry) => entry.id === item.variantId)
        : product?.variants.length === 1
          ? product.variants[0]
          : undefined;
      if (item.variantId && !variant) {
        throw new BadRequestException("Product variant is unavailable");
      }
      const unit = rentalUnit(product?.attributes);
      const requestItem = sourceRequest?.items.find(entry => entry.productId === product?.id && (entry.variantId ?? undefined) === variant?.id);
      const agreedRental = readRentalTerms(requestItem?.rental);
      if (sourceRequest && (unit || agreedRental)) {
        if (!requestItem || !agreedRental || requestItem.quantity !== item.quantity || matchedRentalItems.has(requestItem.id)) throw new BadRequestException("Rental items must match the customer-approved request");
        matchedRentalItems.add(requestItem.id);
      }
      const rental = agreedRental ?? (unit ? quoteRental(unit, product!.price, item.rentalStartAt, item.rentalEndAt, rentalPreferences ?? {}) : undefined);
      if (!rental && (item.rentalStartAt || item.rentalEndAt)) throw new BadRequestException("Choose a rental listing before adding rental dates");
      const unitPrice = new Prisma.Decimal(rental?.unitPrice ?? item.unitPrice);
      const catalogUnitPrice = variant?.priceOverride ?? product?.price;
      const adjusted = catalogUnitPrice
        ? !unitPrice.equals(catalogUnitPrice)
        : false;
      if (adjusted && !rental && !dto.sourceRequestId && !item.priceAdjustmentReason?.trim()) {
        throw new BadRequestException(
          `A price adjustment reason is required for ${product!.name}`,
        );
      }
      const inventorySource = rental ? undefined : variant?.stockCount !== null && variant?.stockCount !== undefined
        ? "VARIANT" as const
        : product?.stockCount !== null && product?.stockCount !== undefined
          ? "PRODUCT" as const
          : undefined;
      return {
        rental,
        rentalStartAt: rental ? new Date(rental.startAt) : undefined,
        rentalEndAt: rental ? new Date(rental.endAt) : undefined,
        productId: product?.id,
        variantId: variant?.id,
        variantName: variant?.name,
        variantSnapshot: variant
          ? {
              name: variant.name,
              optionValues: variant.optionValues,
              sku: variant.sku,
            }
          : undefined,
        inventorySource,
        name: product?.name ?? (item.name.trim() || "Item"),
        imageUrl: item.imageUrl ?? product?.images[0]?.asset.secureUrl,
        quantity: item.quantity,
        catalogUnitPrice,
        unitPrice,
        priceAdjustmentReason: adjusted
          ? item.priceAdjustmentReason?.trim() || "Customer-approved request pricing"
          : undefined,
        total: unitPrice.mul(item.quantity),
      };
    });
    if (sourceRequest?.items.some(item => readRentalTerms(item.rental) && !matchedRentalItems.has(item.id))) throw new BadRequestException("Include every rental item from the customer-approved request");
    const inventoryClaims = lines.flatMap((line): InventoryClaim[] => {
      if (!line.productId || !line.inventorySource) return [];
      return [{
        label: line.variantName ? `${line.name} (${line.variantName})` : line.name,
        productId: line.productId,
        quantity: line.quantity,
        source: line.inventorySource,
        variantId: line.variantId,
      }];
    });
    const subtotal = lines.reduce(
      (sum, item) => sum.add(item.total),
      new Prisma.Decimal(0),
    );
    const discount = new Prisma.Decimal(dto.discount ?? 0);
    const deliveryFee = new Prisma.Decimal(dto.deliveryFee ?? 0);
    const total = subtotal.sub(discount).add(deliveryFee);
    if (total.isNegative()) throw new BadRequestException("Discount exceeds subtotal");
    const amountPaid = new Prisma.Decimal(dto.amountPaid ?? 0);
    if (amountPaid.greaterThan(total)) {
      throw new BadRequestException("Amount paid exceeds sale total");
    }
    const paymentMethod = total.isZero() ? "ARRANGE_SEPARATELY" : dto.paymentMethod ?? "ARRANGE_SEPARATELY";
    const paymentAccount =
      paymentMethod === "BANK_TRANSFER"
        ? await db.businessPaymentAccount.findFirst({
            where: {
              businessId: auth.businessId,
              isActive: true,
              id: dto.paymentAccountId,
            },
          })
        : null;
    const directBankDetails =
      dto.paymentBankName?.trim() &&
      dto.paymentAccountName?.trim() &&
      dto.paymentAccountNumber?.trim()
        ? {
            accountName: dto.paymentAccountName.trim(),
            accountNumber: dto.paymentAccountNumber.trim(),
            bankCode: undefined,
            bankName: dto.paymentBankName.trim(),
            instructions: dto.paymentInstructions?.trim(),
          }
        : null;
    if (
      paymentMethod === "BANK_TRANSFER" &&
      !paymentAccount &&
      !directBankDetails
    ) {
      throw new BadRequestException(
        "Add active bank details before choosing bank transfer",
      );
    }
    const paymentStatus = statusFromAmounts(amountPaid, total);
    const receiptToken = createOpaqueToken();
    const deliveryToken = createOpaqueToken();
    const referenceCode = createReference("LL");
    const receiptCode = createReference("RCP");
    validateGiftRecipient(dto);
    const fulfillment = dto.fulfillment ?? "NOT_REQUIRED";
    const createsDeliveryJourney = fulfillment === "DELIVERY" || fulfillment === "PICKUP";
    if (lines.some(line => line.rental) && !createsDeliveryJourney) throw new BadRequestException("Choose pickup or delivery to track rental receipt and return");
    const journeyMethod = fulfillment === "DELIVERY"
      ? "SHOP_DELIVERY" as const
      : dto.journeyMethod ?? sourceRequest?.pickupMethod ?? "CUSTOMER_PICKUP" as const;
    if (fulfillment === "PICKUP" && journeyMethod === "SHOP_DELIVERY") {
      throw new BadRequestException("Pickup orders must use customer pickup or customer rider");
    }
    const openingDeliveryStatus =
      paymentMethod === "BANK_TRANSFER" && amountPaid.equals(0)
        ? "AWAITING_PAYMENT"
        : "PREPARING";

    let sale;
    try {
      const createSale = async (tx: Prisma.TransactionClient) => {
      const preferences = await tx.businessPreferences.findUnique({
        where: { businessId: auth.businessId },
      });
      const currency = preferences?.currency ?? "NGN";
      products.forEach(product => assertSameCurrency(currency, product.currency));
      assertSameCurrency(currency, paymentAccount?.currency);
      await reserveRentalCapacity(tx, lines, !sourceRequest);
      await consumeSaleInventory(tx, inventoryClaims);
      const created = await tx.sale.create({
        data: {
          businessId: auth.businessId,
          customerId: customer.id,
          sourceRequestId: dto.sourceRequestId,
          idempotencyKey,
          referenceCode,
          paymentStatus,
          protectedPayment: false,
          channel: dto.channel ?? "OTHER",
          fulfillment,
          currency,
          subtotal,
          discount,
          deliveryFee,
          total,
          amountPaid,
          notes: dto.notes?.trim(),
          items: { create: lines },
        },
        select: { id: true },
      });
      if (!total.isZero()) await tx.salePaymentInstruction.create({
        data: {
          saleId: created.id,
          method: paymentMethod,
          bankName: paymentAccount?.bankName ?? directBankDetails?.bankName,
          bankCode: paymentAccount?.bankCode ?? directBankDetails?.bankCode,
          accountName:
            paymentAccount?.accountName ?? directBankDetails?.accountName,
          accountNumber:
            paymentAccount?.accountNumber ?? directBankDetails?.accountNumber,
          instructions:
            paymentAccount?.instructions ?? directBankDetails?.instructions,
        },
      });
      if (amountPaid.greaterThan(0)) {
        await tx.paymentEntry.create({
          data: {
            saleId: created.id,
            recordedById: auth.userId,
            type: "PAYMENT",
            amount: amountPaid,
            note: "Opening payment",
          },
        });
      }
      const receipt = await tx.receipt.create({
        data: {
          businessId: auth.businessId,
          customerId: customer.id,
          saleId: created.id,
          tokenHash: receiptToken.tokenHash,
          receiptCode,
          note: dto.receiptNote?.trim(),
          footer: preferences?.receiptFooter,
        },
      });
      let delivery:
        | { id: string; status: string }
        | undefined;
      if (createsDeliveryJourney) {
        const pickupLocation = fulfillment === "PICKUP"
          ? await tx.businessPickupLocation.findFirst({
              where: dto.pickupLocationId
                ? { id: dto.pickupLocationId, businessId: auth.businessId, isActive: true }
                : { businessId: auth.businessId, isActive: true },
              orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
            })
          : null;
        if (fulfillment === "PICKUP" && !pickupLocation) {
          throw new BadRequestException("Add a pickup location before starting a pickup journey");
        }
        delivery = await tx.delivery.create({
          data: {
            businessId: auth.businessId,
            customerId: customer.id,
            saleId: created.id,
            tokenHash: deliveryToken.tokenHash,
            status: openingDeliveryStatus,
            journeyMethod,
            pickupLocationId: pickupLocation?.id,
            pickupLabel: pickupLocation?.label,
            pickupAddress: pickupLocation?.address,
            pickupGooglePlaceId: pickupLocation?.googlePlaceId,
            pickupLatitude: pickupLocation?.latitude,
            pickupLongitude: pickupLocation?.longitude,
            address: dto.deliveryAddress?.trim(),
            googlePlaceId: dto.deliveryPlaceId?.trim(),
            latitude: dto.deliveryLatitude,
            longitude: dto.deliveryLongitude,
            giftOccasion: dto.isGift ? dto.giftOccasion?.trim() : undefined,
            isGift: dto.isGift ?? false,
            recipientName: dto.isGift ? dto.recipientName?.trim() : undefined,
            recipientPhone: dto.isGift ? dto.recipientPhone?.trim() : undefined,
            events: {
              create: {
                actorId: auth.userId,
                status: openingDeliveryStatus,
                note:
                  dto.deliveryNotes?.trim() ||
                  (openingDeliveryStatus === "AWAITING_PAYMENT"
                    ? "Waiting for the seller to record or verify payment"
                    : "Delivery created with sale"),
              },
            },
          },
          select: { id: true, status: true },
        });
      }
      await tx.customer.update({
        where: { id: customer.id },
        data: { lastPurchasedAt: new Date() },
      });
      if (dto.sourceRequestId) {
        await tx.orderRequest.update({
          where: { id: dto.sourceRequestId },
          data: { status: "CONVERTED", customerId: customer.id },
        });
      }
      if (customer.accountId) {
        const purchasedProducts = [...new Set(lines.flatMap((line) => line.productId ? [line.productId] : []))];
        if (purchasedProducts.length) {
          await tx.commerceEvent.createMany({
            data: purchasedProducts.map((productId) => ({
              businessId: auth.businessId,
              customerAccountId: customer.accountId,
              productId,
              type: "PURCHASE_COMPLETED" as const,
            })),
          });
        }
      }
      await this.activity.record(
        {
          businessId: auth.businessId,
          actorId: auth.userId,
          customerId: customer.id,
          saleId: created.id,
          type: "SALE_LOGGED",
          title: `Logged sale ${referenceCode}`,
        },
        tx,
      );
      await this.activity.record(
        {
          businessId: auth.businessId,
          actorId: auth.userId,
          customerId: customer.id,
          saleId: created.id,
          receiptId: receipt.id,
          type: "RECEIPT_CREATED",
          title: `Created receipt ${receiptCode}`,
          awardTrust: false,
          skipInsightRefresh: true,
        },
        tx,
      );
      // C: a sale only qualifies for value feedback when it is fully paid and
      // needs no delivery; anything else cannot qualify at creation.
      if (paymentStatus === "PAID" && fulfillment === "NOT_REQUIRED") {
        await this.valueFeedback.captureIfQualified(
          tx,
          auth.businessId,
          created.id,
        );
      }
      // E: a new sale has no payment proofs and no payment evidence yet, so
      // those relations are not queried; they are filled in as empty.
      const fresh = await tx.sale.findUniqueOrThrow({
        where: { id: created.id },
        include: newSaleInclude,
      });
      return {
        ...fresh,
        payments: (fresh.payments ?? []).map((payment) => ({ ...payment, evidenceAsset: null })),
        paymentProofs: [],
      };
      };
      sale = transaction
        ? await createSale(transaction)
        : await this.prisma.$transaction(createSale, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002" &&
        (idempotencyKey || dto.sourceRequestId)
      ) {
        if (transaction) throw error;
        const existing = await this.prisma.sale.findFirst({
          where: {
            businessId: auth.businessId,
            OR: [
              ...(idempotencyKey ? [{ idempotencyKey }] : []),
              ...(dto.sourceRequestId
                ? [{ sourceRequestId: dto.sourceRequestId }]
                : []),
            ],
          },
          include: saleInclude,
        });
        if (existing) return { sale: this.protectSale(existing, this.canViewPaymentProofs(auth)) };
      }
      throw error;
    }
    if (!transaction && sale.delivery?.id) {
      // Best effort, as before, but no longer awaited: it is about eleven
      // statements the owner was waiting on after the sale was already saved.
      void this.messaging
        .enqueueDelivery(auth, sale.delivery.id)
        .catch(() => undefined);
    }
    return {
      sale: this.protectSale(sale, this.canViewPaymentProofs(auth)),
      receiptToken: receiptToken.token,
      ...(createsDeliveryJourney
        ? { deliveryToken: deliveryToken.token }
        : {}),
    };
  }

  async recordPayment(
    auth: OwnerAuthContext,
    saleId: string,
    dto: RecordPaymentDto,
  ) {
    const sale = await this.prisma.sale.findFirst({
      where: { id: saleId, businessId: auth.businessId },
    });
    if (!sale) throw new NotFoundException("Sale not found");
    const amount = new Prisma.Decimal(dto.amount);
    if (!amount.isFinite() || !amount.greaterThan(0)) throw new BadRequestException("Enter an amount greater than zero");
    if (dto.type === "REFUND" && !dto.evidenceAssetId) throw new BadRequestException("Attach proof of the refund before recording it");
    if (dto.evidenceAssetId) {
      const evidence = await this.prisma.mediaAsset.findFirst({ where: {
        id: dto.evidenceAssetId, businessId: auth.businessId, purpose: "PAYMENT_PROOF",
        status: "ACTIVE", deliveryType: "authenticated", resourceType: "image",
        paymentProof: null, paymentEvidence: null,
      } });
      if (!evidence) throw new BadRequestException("Choose an unused private payment image uploaded for this business");
    }
    // Money going back to a customer must say why, for the shop's own record
    // and for any later review.
    if (dto.type === "REFUND" && (dto.note?.trim().length ?? 0) < 3) {
      throw new BadRequestException("Add the reason for this refund before recording it");
    }
    const nextPaid =
      dto.type === "REFUND"
        ? sale.amountPaid.sub(amount)
        : sale.amountPaid.add(amount);
    if (nextPaid.isNegative() || nextPaid.greaterThan(sale.total)) {
      throw new BadRequestException("Payment would produce an invalid balance");
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      // A concurrent payment/refund must be reviewed against its new balance.
      const changed = await tx.sale.updateMany({
        where: { id: saleId, businessId: auth.businessId, amountPaid: sale.amountPaid, total: sale.total },
        data: { amountPaid: nextPaid, paymentStatus: dto.type === "REFUND" && nextPaid.equals(0) ? "REFUNDED" : statusFromAmounts(nextPaid, sale.total) },
      });
      if (changed.count !== 1) throw new BadRequestException("This payment record changed. Refresh the sale and check the balance before trying again");
      await tx.paymentEntry.create({
        data: {
          saleId,
          recordedById: auth.userId,
          type: dto.type,
          amount,
          note: dto.note?.trim(),
          reference: dto.reference?.trim(),
          evidenceAssetId: dto.evidenceAssetId,
        },
      });
      if (dto.type === "PAYMENT" && nextPaid.greaterThan(0)) {
        const unlocked = await tx.delivery.updateMany({
          where: { saleId, status: "AWAITING_PAYMENT" },
          data: { status: "PREPARING" },
        });
        if (unlocked.count) {
          const unlockedDelivery = await tx.delivery.findUniqueOrThrow({
            where: { saleId },
            select: { id: true },
          });
          await tx.deliveryEvent.create({
            data: {
            actorId: auth.userId,
            deliveryId: unlockedDelivery.id,
            note: "Payment recorded; fulfilment can begin",
            status: "PREPARING",
            },
          });
        }
      }
      await this.activity.record(
        {
          businessId: auth.businessId,
          actorId: auth.userId,
          customerId: sale.customerId,
          saleId,
          type: "PAYMENT_UPDATED",
          title: `Payment updated for ${sale.referenceCode}`,
          awardTrust: false,
        },
        tx,
      );
      await this.valueFeedback.captureIfQualified(tx, auth.businessId, saleId);
      return tx.sale.findUniqueOrThrow({ where: { id: saleId }, include: saleInclude });
    });
    if (dto.type === "PAYMENT" && updated.paymentStatus === "PAID" && updated.delivery) {
      await this.messaging.requestReceiptAfterPayment(auth, saleId).catch(() => undefined);
    }
    return this.protectSale(updated, this.canViewPaymentProofs(auth));
  }

  private protectSale<T extends {
    payments?: Array<{ evidenceAsset?: PaymentEvidenceAsset | null }>;
    paymentProofs: Array<{
      asset: {
        deliveryType: string;
        format: string;
        publicId: string;
        purpose: MediaPurpose;
        resourceType: string;
        secureUrl: string;
        status: string;
      };
    }>;
  }>(sale: T, canViewPaymentProofs: boolean) {
    return {
      ...sale,
      payments: (sale.payments || []).map(payment => ({ ...payment, evidenceAsset: canViewPaymentProofs && payment.evidenceAsset ? this.media.protectAsset(payment.evidenceAsset) : null })),
      paymentProofs: canViewPaymentProofs
        ? sale.paymentProofs.map((proof) => ({
            ...proof,
            asset: this.media.protectAsset(proof.asset),
          }))
        : [],
    };
  }

  private canViewPaymentProofs(auth: OwnerAuthContext) {
    return auth.capabilities?.includes(BusinessCapability.PAYMENT_REVIEW) === true;
  }
}

export function statusFromAmounts(
  amountPaid: Prisma.Decimal,
  total: Prisma.Decimal,
) {
  if (amountPaid.greaterThanOrEqualTo(total)) return "PAID" as const;
  if (amountPaid.equals(0)) return "UNPAID" as const;
  return "PARTIAL" as const;
}
