import {
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  createDecipheriv,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { createOpaqueToken, hashPrivateValue } from "../../common/crypto.util";
import { receiptMediaSignature } from "../../common/receipt-media.util";
import type { OwnerAuthContext } from "../../common/request-context";
import { ActivityService } from "../activity/activity.service";
import { PrismaService } from "../prisma/prisma.service";
import { normalizeE164 } from "./twilio-whatsapp.provider";
import {
  WHATSAPP_PROVIDER,
  type WhatsAppProvider,
} from "./whatsapp-provider";

type UtilityPurpose = "RECEIPT" | "DELIVERY" | "REMINDER" | "FOUNDING_ACCESS" | "OWNER_DIGEST" | "CUSTOMER_MEMORY";
type WebhookValues = Record<string, string | undefined>;
type MessageContext = Record<string, string>;

const OPT_OUT_COMMANDS = new Set([
  "STOP",
  "STOPALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
]);
const OPT_IN_COMMANDS = new Set(["START", "UNSTOP"]);

@Injectable()
export class MessagingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(WHATSAPP_PROVIDER)
    private readonly whatsapp: WhatsAppProvider,
    private readonly activity: ActivityService,
  ) {}

  status() {
    return this.whatsapp.status();
  }

  async consentState(customerAccountId: string) {
    const account = await this.prisma.customerAccount.findUniqueOrThrow({
      where: { id: customerAccountId },
      select: { phone: true },
    });
    const phoneHash = this.phoneHash(account.phone);
    const [consents, suppression] = await Promise.all([
      this.prisma.messagingConsent.findMany({
        where: { phoneHash },
        select: { purpose: true, grantedAt: true, revokedAt: true, source: true },
      }),
      this.prisma.messagingSuppression.findUnique({
        where: { phoneHash },
        select: { reason: true, createdAt: true },
      }),
    ]);
    return { consents, suppressed: Boolean(suppression), suppression };
  }

  async grantConsent(customerAccountId: string, purpose: UtilityPurpose) {
    const account = await this.prisma.customerAccount.findUniqueOrThrow({
      where: { id: customerAccountId },
      select: { phone: true },
    });
    await this.grantPhoneConsent(
      account.phone,
      purpose,
      "customer-settings",
      customerAccountId,
    );
    return this.consentState(customerAccountId);
  }

  async grantPhoneConsent(
    phone: string,
    purpose: UtilityPurpose,
    source: string,
    customerAccountId?: string,
    userId?: string,
  ) {
    const normalizedPhone = normalizePhone(phone);
    const phoneHash = this.phoneHash(normalizedPhone);
    await this.prisma.messagingConsent.upsert({
      where: { phoneHash_purpose: { phoneHash, purpose } },
      create: {
        customerAccountId,
        userId,
        phoneHash,
        purpose,
        source,
      },
      update: {
        customerAccountId,
        userId,
        source,
        grantedAt: new Date(),
        revokedAt: null,
      },
    });
  }

  async revokePhoneConsent(phone: string, purpose: UtilityPurpose, source: string) {
    const normalizedPhone = normalizePhone(phone);
    await this.prisma.messagingConsent.updateMany({
      where: {
        phoneHash: this.phoneHash(normalizedPhone),
        purpose,
        revokedAt: null,
      },
      data: { revokedAt: new Date(), source },
    });
  }

  async grantFoundingAccessConsent(phone: string, source: string) {
    await this.grantPhoneConsent(phone, "FOUNDING_ACCESS", source);
  }

  async revokeConsent(customerAccountId: string, purpose: UtilityPurpose) {
    const account = await this.prisma.customerAccount.findUniqueOrThrow({
      where: { id: customerAccountId },
      select: { phone: true },
    });
    await this.prisma.messagingConsent.updateMany({
      where: { phoneHash: this.phoneHash(account.phone), purpose, revokedAt: null },
      data: { revokedAt: new Date(), source: "customer-settings" },
    });
    return this.consentState(customerAccountId);
  }

  private confirmReceipt?: (account: string, token: string) => Promise<void>;

  registerReceiptHandler(handler: (account: string, token: string) => Promise<void>) {
    this.confirmReceipt = handler;
  }

  async enqueueUtility(input: {
    customerAccountId?: string;
    recipientUserId?: string;
    businessId?: string;
    phone: string;
    purpose: UtilityPurpose;
    templateKey: string;
    variables: Record<string, string>;
    context?: MessageContext;
    idempotencyKey: string;
    awaitDelivery?: boolean;
    scheduledAt?: Date;
  }) {
    const phone = normalizePhone(input.phone);
    const phoneHash = this.phoneHash(phone);
    const [consent, suppression] = await Promise.all([
      this.prisma.messagingConsent.findUnique({
        where: { phoneHash_purpose: { phoneHash, purpose: input.purpose } },
      }),
      this.prisma.messagingSuppression.findUnique({ where: { phoneHash } }),
    ]);
    const permitted = consent && !consent.revokedAt && !suppression;
    const record = await this.prisma.messageOutbox.upsert({
      where: { idempotencyKey: input.idempotencyKey },
      create: {
        customerAccountId: input.customerAccountId,
        recipientUserId: input.recipientUserId,
        businessId: input.businessId,
        toAddress: phone,
        purpose: input.purpose,
        templateKey: input.templateKey,
        payload: {
          ...input.variables,
          ...(input.context ? { _context: input.context } : {}),
        },
        idempotencyKey: input.idempotencyKey,
        nextAttemptAt: input.scheduledAt,
        status: permitted ? "PENDING" : "SUPPRESSED",
        lastError: permitted ? null : "Consent missing, revoked, or recipient suppressed",
      },
      update: {},
    });

    // Founding invitations are linked to their outbox record immediately after
    // enqueueing. Do not race that link: the caller explicitly starts delivery
    // once the invitation can supply the one-time encrypted token.
    let status = record.status;
    if (
      record.status === "PENDING" &&
      !input.scheduledAt && input.templateKey !== "founding_access" &&
      this.whatsappEnabled()
    ) {
      if (input.awaitDelivery) status = await this.processOne(record.id);
      else void this.processOne(record.id).catch(() => undefined);
    }
    return { id: record.id, status };
  }

  async enqueueFoundingAccess(input: {
    invitationId: string;
    phone: string;
    recipientName: string;
    businessName: string;
    expiresAt: Date;
  }) {
    return this.enqueueUtility({
      phone: input.phone,
      purpose: "FOUNDING_ACCESS",
      templateKey: "founding_access",
      variables: {
        "1": input.recipientName,
        "2": input.businessName,
        "4": input.expiresAt.toLocaleDateString("en-NG"),
        invitationId: input.invitationId,
      },
      idempotencyKey: `founding-access:${input.invitationId}`,
    });
  }

  startFoundingAccessDelivery(outboxId: string) {
    if (this.whatsappEnabled()) {
      void this.processOne(outboxId).catch(() => undefined);
    }
  }

  async enqueueReceipt(auth: OwnerAuthContext, receiptId: string, options: { awaitDelivery?: boolean } = {}) {
    const receipt = await this.prisma.receipt.findFirst({
      where: { id: receiptId, businessId: auth.businessId, status: { not: "VOID" } },
      include: { business: true, customer: true },
    });
    if (!receipt || !receipt.customer.phone) throw new BadRequestException("Receipt customer needs a WhatsApp phone number");
    const generated = createOpaqueToken();
    await this.prisma.receiptShareToken.create({ data: { receiptId, tokenHash: generated.tokenHash } });
    const appUrl = this.config.get<string>("APP_URL", "https://www.useloyalloop.com").replace(/\/$/, "");
    const mediaSecret = this.config.get<string>("RECEIPT_MEDIA_SIGNING_SECRET") || this.config.get<string>("SESSION_HASH_SECRET");
    if (!mediaSecret) throw new ServiceUnavailableException("Receipt media signing is not configured");
    const mediaExpires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
    const mediaSignature = receiptMediaSignature(mediaSecret, receipt.id, mediaExpires);
    const receiptImageUrl = `${appUrl}/og/receipt-message/${encodeURIComponent(receipt.id)}.png?expires=${mediaExpires}&signature=${mediaSignature}`;
    const delivery = await this.enqueueUtility({
      awaitDelivery: options.awaitDelivery,
      businessId: auth.businessId,
      customerAccountId: receipt.customer.accountId ?? undefined,
      phone: receipt.customer.phone,
      purpose: "RECEIPT",
      templateKey: "receipt",
      variables: { "1": receipt.customer.name, "2": receipt.business.name, "3": receipt.receiptCode, "4": `${appUrl}/receipt/${generated.token}`, "5": receiptImageUrl },
      idempotencyKey: `receipt:${receipt.id}:${receipt.updatedAt.getTime()}`,
    });
    if (["PENDING", "SENT", "DELIVERED"].includes(delivery.status)) {
      await this.prisma.receipt.update({
        where: { id: receiptId },
        data: { status: receipt.status === "CREATED" ? "SENT" : undefined, sentAt: receipt.sentAt ?? new Date() },
      });
    }
    return { ...delivery, imageAttached: true, receiptId: receipt.id };
  }

  async requestReceiptAfterPayment(auth: OwnerAuthContext, saleId: string) {
    return this.queueDeliveryUpdate(auth, { saleId });
  }

  async enqueueDelivery(auth: OwnerAuthContext, deliveryId: string) {
    return this.queueDeliveryUpdate(auth, { id: deliveryId });
  }

  private async queueDeliveryUpdate(auth: OwnerAuthContext, target: { saleId: string } | { id: string }) {
    const afterPayment = "saleId" in target;
    const delivery = await this.prisma.delivery.findFirst({
      where: afterPayment ? {
        businessId: auth.businessId, saleId: target.saleId, sale: { paymentStatus: "PAID" },
        OR: [{ status: "IN_TRANSIT", journeyMethod: { in: ["SHOP_DELIVERY", "CUSTOMER_RIDER"] } },
             { status: "DELIVERED", journeyMethod: "SHOP_DELIVERY" }],
        issues: { none: { status: "OPEN" } },
      } : { id: target.id, businessId: auth.businessId },
      include: { business: true, customer: true, sale: { select: { items: orderItems, referenceCode: true, sourceRequest: { select: { referenceCode: true, customerAccountId: true } }, paymentStatus: true } } },
    });
    if (afterPayment && (!delivery?.customer.phone ||
      !(delivery.sale.sourceRequest?.customerAccountId ?? delivery.customer.accountId))) return;
    if (!delivery || !delivery.customer.phone) throw new BadRequestException("Delivery customer needs a WhatsApp phone number");
    const deliveryId = delivery.id;
    const generated = createOpaqueToken();
    await this.prisma.deliveryShareToken.create({ data: { deliveryId, tokenHash: generated.tokenHash } });
    const appUrl = this.config.get<string>("APP_URL", "https://www.useloyalloop.com").replace(/\/$/, "");
    const account = delivery.sale.sourceRequest?.customerAccountId ?? delivery.customer.accountId ?? undefined;
    const pending = ["IN_TRANSIT", "DELIVERED"].includes(delivery.status);
    const common = {
      businessId: auth.businessId,
      customerAccountId: account,
      phone: delivery.customer.phone,
      purpose: "DELIVERY" as const,
      context: { deliveryId, stage: delivery.status },
    };
    const variables = {
      "1": delivery.customer.name,
      "2": delivery.business.name,
      "3": delivery.sale.sourceRequest?.referenceCode ?? delivery.sale.referenceCode,
      "6": orderSummary(delivery.sale.items),
      ...deliveryHeadline(delivery, afterPayment),
      "9": compactItems(delivery.sale.items),
      "4": afterPayment ? "Payment received. Please confirm only once you have your items." : deliveryStatusMessage(delivery),
      "5": `${appUrl}/delivery/${generated.token}`,
    };
    const quick = pending && !!account && delivery.sale.paymentStatus === "PAID"
      && this.whatsapp.status().whatsappMode === "production"
      && await this.whatsapp.supportsReceiptRequest?.();
    const templateKey = quick ? "receipt_confirmation" : "delivery";
    const sent = await this.enqueueUtility({
      ...common, templateKey, variables,
      // A payment doesn't change delivery.updatedAt. Share the paid key with a concurrent stage update.
      idempotencyKey: `delivery:${delivery.id}:${delivery.updatedAt.getTime()}${pending && delivery.sale.paymentStatus === "PAID" ? ":paid" : ""}`,
    });
    if (pending && account && delivery.sale.paymentStatus === "PAID" && sent.status !== "SUPPRESSED") {
      const reported = delivery.status === "DELIVERED";
      await this.enqueueUtility({
        ...common, templateKey,
        context: { ...common.context, reminder: "yes" },
        variables: { ...variables, "7": "Have your items arrived?", "8": reported ? "The shop marked this order as delivered." : "Your order was dispatched.", "4": reported
          ? "The shop reported delivery. Have you received your parcel?"
          : "Your parcel was dispatched. Have you received it yet?" },
        idempotencyKey: `receipt-reminder:${delivery.id}:${delivery.status}`,
        scheduledAt: new Date(Date.now() + (reported ? 2 : 24) * 3600000),
      });
    }
    return sent;
  }

  async enqueueOrderRequestStatus(orderRequestId: string, existingToken?: string) {
    const request = await this.prisma.orderRequest.findUnique({
      where: { id: orderRequestId },
      include: { business: true, items: orderItems },
    });
    if (!request) throw new BadRequestException("Order request is not available");
    const generated = existingToken ? null : createOpaqueToken();
    if (generated) {
      await this.prisma.orderRequestShareToken.create({
        data: { orderRequestId: request.id, tokenHash: generated.tokenHash },
      });
    }
    const token = existingToken || generated!.token;
    const appUrl = this.config.get<string>("APP_URL", "https://www.useloyalloop.com").replace(/\/$/, "");
    return this.enqueueUtility({
      businessId: request.businessId,
      customerAccountId: request.customerAccountId ?? undefined,
      phone: request.customerPhone,
      purpose: "DELIVERY",
      templateKey: "order_request",
      variables: {
        "1": request.customerName,
        "2": request.business.name,
        "3": request.referenceCode,
        "6": orderSummary(request.items),
        "7": ({ SENT: "Request received", NEEDS_CHANGES: "Changes to review", ACCEPTED: "Request accepted", CONVERTED: "Order confirmed", CANCELED: "Request canceled" })[request.status],
        "9": compactItems(request.items),
        "4": orderRequestMessage(request.status, request.cancellationReason),
        "5": `${appUrl}/request/${token}`,
      },
      idempotencyKey: `order-request:${request.id}:${request.updatedAt.getTime()}`,
    });
  }

  async enqueuePaymentProofRejected(
    orderRequestId: string,
    paymentProofId: string,
    rejectionReason: string,
  ) {
    const request = await this.prisma.orderRequest.findUnique({
      where: { id: orderRequestId },
      include: { business: true, items: orderItems },
    });
    if (!request) throw new BadRequestException("Order request is not available");
    const generated = createOpaqueToken();
    await this.prisma.orderRequestShareToken.create({
      data: { orderRequestId: request.id, tokenHash: generated.tokenHash },
    });
    const appUrl = this.config
      .get<string>("APP_URL", "https://www.useloyalloop.com")
      .replace(/\/$/, "");
    return this.enqueueUtility({
      businessId: request.businessId,
      customerAccountId: request.customerAccountId ?? undefined,
      phone: request.customerPhone,
      purpose: "DELIVERY",
      templateKey: "order_request",
      variables: {
        "1": request.customerName,
        "2": request.business.name,
        "3": request.referenceCode,
        "6": orderSummary(request.items),
        "7": "Transfer needs review",
        "8": asSentence(rejectionReason) + " Please check your proof of payment.",
        "9": compactItems(request.items),
        "4": `${asSentence(`The shop couldn’t verify your transfer: ${rejectionReason}`)} Open your order to check the details and submit corrected proof.`,
        "5": `${appUrl}/request/${generated.token}`,
      },
      idempotencyKey: `payment-proof-rejected:${paymentProofId}`,
    });
  }

  async enqueueReminder(auth: OwnerAuthContext, suggestionId: string) {
    const suggestion = await this.prisma.followUpSuggestion.findFirst({
      where: { id: suggestionId, businessId: auth.businessId },
      include: { business: true, customer: true, template: true },
    });
    if (!suggestion || !suggestion.customer.phone) {
      throw new BadRequestException(
        "Approved reminder needs a customer WhatsApp phone number",
      );
    }
    if (suggestion.status !== "APPROVED") {
      throw new BadRequestException(
        "Approve this follow-up before sending its WhatsApp reminder",
      );
    }
    const reminder = (suggestion.template?.body || suggestion.reason)
      .trim()
      .slice(0, 1000);
    return this.enqueueUtility({
      businessId: auth.businessId,
      customerAccountId: suggestion.customer.accountId ?? undefined,
      phone: suggestion.customer.phone,
      purpose: "REMINDER",
      templateKey: "reminder",
      variables: {
        "1": suggestion.customer.name,
        "2": suggestion.business.name,
        "3": reminder,
      },
      idempotencyKey: `reminder:${suggestion.id}:${suggestion.updatedAt.getTime()}`,
    });
  }

  async enqueueProductLaunch(input: {
    businessId: string;
    businessName: string;
    customerAccountId: string;
    customerName?: string | null;
    phone: string;
    productId: string;
    productName: string;
    imageUrl?: string;
    launchAt: Date;
    url: string;
  }) {
    return this.enqueueUtility({
      businessId: input.businessId,
      customerAccountId: input.customerAccountId,
      phone: input.phone,
      purpose: "REMINDER",
      templateKey: "product_launch",
      variables: {
        "1": input.customerName?.trim() || "there",
        "2": input.businessName,
        "3": `${input.productName} just dropped 🎉 You saved it before launch. See the current price and availability: ${input.url}`,
        ...(input.imageUrl ? { "4": input.imageUrl } : {}),
      },
      idempotencyKey: `product-launch:${input.productId}:${input.launchAt.getTime()}:${input.customerAccountId}`,
    });
  }

  async enqueueOwnerDigest(input: {
    businessId: string;
    userId: string;
    phone: string;
    ownerName: string;
    businessName: string;
    summary: string;
    url: string;
    businessDate: string;
  }) {
    return this.enqueueUtility({
      businessId: input.businessId,
      recipientUserId: input.userId,
      phone: input.phone,
      purpose: "OWNER_DIGEST",
      templateKey: "owner_digest",
      variables: {
        "1": input.ownerName,
        "2": input.businessName,
        "3": input.summary,
        "4": input.url,
      },
      idempotencyKey: `owner-digest:${input.businessId}:${input.userId}:${input.businessDate}`,
    });
  }

  async enqueueCustomerMemoryPrompt(deliveryId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      select: {
        id: true,
        status: true,
        businessId: true,
        customerId: true,
        customer: { select: { name: true } },
        sale: { select: { items: orderItems } },
        business: {
          select: {
            ownerId: true,
            owner: { select: { name: true } },
            preferences: {
              select: {
                customerMemoryWhatsapp: true,
                customerMemoryPhone: true,
              },
            },
          },
        },
      },
    });
    if (!delivery || delivery.status !== "CONFIRMED") return null;
    const preferences = delivery.business.preferences;
    if (!preferences?.customerMemoryWhatsapp || !preferences.customerMemoryPhone) return null;

    return this.enqueueUtility({
      businessId: delivery.businessId,
      recipientUserId: delivery.business.ownerId,
      phone: preferences.customerMemoryPhone,
      purpose: "CUSTOMER_MEMORY",
      templateKey: "customer_memory",
      variables: {
        "1": delivery.business.owner.name.trim().split(/\s+/)[0] || "there",
        "2": delivery.customer.name,
        "3": compactItems(delivery.sale?.items),
      },
      context: {
        customerId: delivery.customerId,
        deliveryId: delivery.id,
      },
      idempotencyKey: `customer-memory:${delivery.id}`,
    });
  }

  async processReceiptReminders(now: Date) {
    if (!this.whatsappEnabled()) return;
    const rows = await this.prisma.messageOutbox.findMany({
      where: { idempotencyKey: { startsWith: "receipt-reminder:" }, status: { in: ["PENDING", "FAILED"] }, nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: "asc" }, take: 25, select: { id: true },
    });
    for (const row of rows) await this.processOne(row.id);
  }

  async processDue(limit = 25) {
    this.assertWorkerEnabled();
    const due = await this.prisma.messageOutbox.findMany({
      where: {
        status: { in: ["PENDING", "FAILED"] },
        nextAttemptAt: { lte: new Date() },
      },
      orderBy: { createdAt: "asc" },
      take: Math.min(Math.max(limit, 1), 100),
      select: { id: true },
    });
    const results = [];
    for (const item of due) results.push(await this.processOne(item.id));
    return {
      processed: results.length,
      sent: results.filter((item) => item === "SENT").length,
      failed: results.filter((item) => item === "FAILED" || item === "DEAD_LETTER").length,
      suppressed: results.filter((item) => item === "SUPPRESSED").length,
    };
  }

  async processOne(id: string) {
    this.assertWorkerEnabled();
    const outbox = await this.prisma.messageOutbox.findUniqueOrThrow({ where: { id } });
    if (!["PENDING", "FAILED"].includes(outbox.status)) return outbox.status;
    if (outbox.nextAttemptAt > new Date()) return outbox.status;
    const context = messageContext(outbox.payload);
    if (context?.deliveryId && (context.reminder || outbox.templateKey === "receipt_confirmation")) {
      const current = await this.prisma.delivery.findFirst({
        where: { id: context.deliveryId, businessId: outbox.businessId ?? undefined,
          status: { in: ["IN_TRANSIT", "DELIVERED"] }, sale: { paymentStatus: "PAID" },
          issues: { none: { status: "OPEN" } } },
        select: { status: true, customer: { select: { phone: true } } },
      });
      const recipient = outbox.customerAccountId && await this.prisma.customerAccount.findUnique({
        where: { id: outbox.customerAccountId }, select: { phone: true },
      });
      if (!recipient || !recipient.phone || this.phoneHash(recipient.phone) !== this.phoneHash(outbox.toAddress) ||
          !current?.customer.phone || current.status !== context.stage ||
          this.phoneHash(current.customer.phone) !== this.phoneHash(outbox.toAddress)) {
        await this.prisma.messageOutbox.update({ where: { id }, data: { status: "SUPPRESSED", lastError: "Receipt request no longer applicable" } });
        return "SUPPRESSED";
      }
    }
    const eligibility = this.whatsapp.recipientEligibility(outbox.toAddress);
    if (!eligibility.allowed) {
      await this.prisma.$transaction([
        this.prisma.messageOutbox.update({
          where: { id },
          data: {
            status: "SUPPRESSED",
            lastError: eligibility.reason || "WhatsApp recipient is not eligible",
          },
        }),
        ...(outbox.templateKey === "founding_access"
          ? [this.prisma.onboardingInvitation.updateMany({
              where: { messageOutboxId: outbox.id },
              data: { encryptedToken: null },
            })]
          : []),
      ]);
      return "SUPPRESSED";
    }
    const phoneHash = this.phoneHash(outbox.toAddress);
    const [consent, suppression] = await Promise.all([
      this.prisma.messagingConsent.findUnique({
        where: { phoneHash_purpose: { phoneHash, purpose: outbox.purpose } },
      }),
      this.prisma.messagingSuppression.findUnique({ where: { phoneHash } }),
    ]);
    if (!consent || consent.revokedAt || suppression) {
      await this.prisma.$transaction([
        this.prisma.messageOutbox.update({
          where: { id },
          data: { status: "SUPPRESSED", lastError: "Consent missing, revoked, or recipient suppressed" },
        }),
        ...(outbox.templateKey === "founding_access"
          ? [this.prisma.onboardingInvitation.updateMany({
              where: { messageOutboxId: outbox.id },
              data: { encryptedToken: null },
            })]
          : []),
      ]);
      return "SUPPRESSED";
    }
    await this.assertDailyCap();
    const claimed = await this.prisma.messageOutbox.updateMany({
      where: { id, status: outbox.status, nextAttemptAt: { lte: new Date() } },
      data: { status: "PROCESSING" },
    });
    if (!claimed.count) return "PROCESSING";

    try {
      const variables = await this.messageVariables(outbox);
      const result = await this.sendWithProvider(
        outbox.toAddress,
        outbox.templateKey,
        variables,
      );
      await this.prisma.$transaction([
        this.prisma.messageOutbox.update({
          where: { id },
          data: {
            status: "SENT",
            providerReference: result.sid,
            sentAt: new Date(),
            attemptCount: { increment: 1 },
            lastError: null,
          },
        }),
        this.prisma.messageAttempt.create({
          data: {
            outboxId: id,
            provider: result.provider,
            providerReference: result.sid,
            status: "SENT",
            metadata: {
              twilioStatus: result.status,
              whatsappMode: this.whatsapp.status().whatsappMode,
            },
          },
        }),
        ...(outbox.templateKey === "founding_access"
          ? [
              this.prisma.onboardingInvitation.updateMany({
                where: { messageOutboxId: outbox.id },
                data: { encryptedToken: null },
              }),
            ]
          : []),
      ]);
      return "SENT";
    } catch (error) {
      const attempts = outbox.attemptCount + 1;
      const terminal = attempts >= this.maxAttempts();
      const message = error instanceof Error ? error.message : "Twilio send failed";
      await this.prisma.$transaction([
        this.prisma.messageOutbox.update({
          where: { id },
          data: {
            status: terminal ? "DEAD_LETTER" : "FAILED",
            attemptCount: attempts,
            lastError: message.slice(0, 500),
            nextAttemptAt: new Date(Date.now() + Math.min(2 ** attempts, 60) * 60_000),
          },
        }),
        this.prisma.messageAttempt.create({
          data: {
            outboxId: id,
            provider: `twilio-whatsapp-${this.whatsapp.status().whatsappMode}`,
            status: terminal ? "DEAD_LETTER" : "FAILED",
            error: message.slice(0, 500),
          },
        }),
        ...(terminal && outbox.templateKey === "founding_access"
          ? [
              this.prisma.onboardingInvitation.updateMany({
                where: { messageOutboxId: outbox.id },
                data: { encryptedToken: null },
              }),
            ]
          : []),
      ]);
      return terminal ? "DEAD_LETTER" : "FAILED";
    }
  }

  assertWorkerSecret(value: string | undefined) {
    const expected = this.config.get<string>("MESSAGING_WORKER_SECRET");
    if (!expected || !value || !safeEqual(expected, value)) {
      throw new ForbiddenException("Invalid messaging worker credentials");
    }
  }

  async handleTwilioWebhook(signature: string | undefined, values: WebhookValues) {
    const webhookUrl = this.config.get<string>("TWILIO_WHATSAPP_WEBHOOK_URL");
    const authToken = this.config.get<string>("TWILIO_AUTH_TOKEN");
    if (!webhookUrl || !authToken || !signature || !verifyTwilioSignature(authToken, webhookUrl, values, signature)) {
      throw new ForbiddenException("Invalid Twilio webhook signature");
    }

    const sid = values.MessageSid || values.SmsSid;
    const inboundCommand = twilioConsentCommand(values);
    const providerEventId = `${sid || values.From || "unknown"}:${values.MessageStatus || inboundCommand || "event"}:${values.ErrorCode || "ok"}`;
    const event = await this.prisma.messagingWebhookEvent.upsert({
      where: { providerEventId },
      create: { providerEventId, eventType: values.MessageStatus || "inbound", payload: cleanValues(values) },
      update: {},
    });
    if (event.processedAt) return { accepted: true, duplicate: true };

    const claimedAt = new Date();
    const claim = await this.prisma.messagingWebhookEvent.updateMany({
      where: { id: event.id, processedAt: null },
      data: { processedAt: claimedAt },
    });
    if (!claim.count) return { accepted: true, duplicate: true };

    try {
      if (values.From && OPT_OUT_COMMANDS.has(inboundCommand)) {
        const phoneHash = this.phoneHash(values.From);
        await this.prisma.messagingWebhookEvent.deleteMany({where:{providerEventId:"note-session:"+phoneHash}});
        await this.prisma.messagingSuppression.upsert({
          where: { phoneHash },
          create: { phoneHash, reason: "Recipient opt-out", source: "twilio-inbound" },
          update: { reason: "Recipient opt-out", source: "twilio-inbound" },
        });
      } else if (values.From && OPT_IN_COMMANDS.has(inboundCommand)) {
        await this.prisma.messagingSuppression.deleteMany({
          where: { phoneHash: this.phoneHash(values.From) },
        });
      } else {
        if (values.ButtonPayload === "ll_received" || values.ButtonPayload === "ll_view_order") {
          await this.captureReceiptReply(values);
        } else await this.captureCustomerMemoryReply(values);
      }

      if (sid && values.MessageStatus) {
        const mapped = mapTwilioStatus(values.MessageStatus);
        if (mapped) {
          await this.prisma.messageOutbox.updateMany({
            where: { providerReference: sid },
            data: {
              status: mapped,
              deliveredAt: mapped === "DELIVERED" ? new Date() : undefined,
              lastError: webhookErrorMessage(values),
            },
          });
        }
      }
      return { accepted: true, duplicate: false };
    } catch (error) {
      await this.prisma.messagingWebhookEvent.updateMany({
        where: { id: event.id, processedAt: claimedAt },
        data: { processedAt: null },
      });
      throw error;
    }
  }

  private async captureReceiptReply(values: WebhookValues) {
    const from = values.From?.trim();
    if (!from?.startsWith("whatsapp:") || !values.MessageSid) return;
    if (!values.OriginalRepliedMessageSid) {
      await this.sendInboundAcknowledgement(from, "We could not match this reply to an order. Please open your order page.");
      return;
    }
    const original = await this.prisma.messageOutbox.findFirst({
      where: { providerReference: values.OriginalRepliedMessageSid, templateKey: "receipt_confirmation", purpose: "DELIVERY" },
      include: { customerAccount: { select: { phone: true } } },
    });
    if (!original?.customerAccountId || !original.customerAccount?.phone ||
        this.phoneHash(original.toAddress) !== this.phoneHash(from) ||
        this.phoneHash(original.customerAccount.phone) !== this.phoneHash(from)) return;
    const link = messageVariables(original.payload)["5"];
    const token = link?.split("/delivery/")[1];
    if (!token || !this.confirmReceipt) return;
    if (values.ButtonPayload === "ll_view_order") {
      await this.sendInboundAcknowledgement(from, "View your order: " + link);
      return;
    }
    try {
      await this.confirmReceipt(original.customerAccountId, token);
      await this.sendInboundAcknowledgement(from, "Thanks! Your receipt of the parcel is confirmed.");
    } catch (error) {
      if (!(error instanceof BadRequestException || error instanceof NotFoundException)) throw error;
      await this.sendInboundAcknowledgement(from, "We could not confirm this delivery. Check your order and any outstanding payment or rental photos: " + link);
    }
  }

  private async captureCustomerMemoryReply(values: WebhookValues) {
    const parent = values.OriginalRepliedMessageSid?.trim();
    const from = values.From?.trim();
    const content = values.Body?.trim() || "";
    const button = values.ButtonPayload;
    if (!from || (!content && !button) || values.MessageStatus || (button && !["ll_note_add","ll_note_skip"].includes(button))) return;
    if (button && !parent) return;
    if (!button && parent && content.toLowerCase() === "add note") return;
    const key = "note-session:" + this.phoneHash(from);
    const store = this.prisma.messagingWebhookEvent;
    const session = !parent ? await store.findUnique({ where: { providerEventId: key } }) : null;
    const pending = messageContext({ _context: session?.payload });
    if (!parent && (!session || !pending?.parent || !pending.expires || values.NumMedia && values.NumMedia !== "0")) return;
    if (session && pending && Number(pending.expires) <= Date.now()) {
      await store.deleteMany({where:{id:session.id, payload:{equals:pending}}});
      await this.sendInboundAcknowledgement(from, "Note expired. Tap Add note again before sending your text.");
      return;
    }
    const originalMessageSid = parent || pending?.parent;
    if (!originalMessageSid) return;

    const prompt = await this.prisma.messageOutbox.findFirst({
      where: {
        providerReference: originalMessageSid,
        templateKey: "customer_memory",
      },
      select: {
        businessId: true,
        recipientUserId: true,
        toAddress: true,
        payload: true,
      },
    });
    if (
      !prompt?.businessId ||
      !prompt.recipientUserId ||
      this.phoneHash(prompt.toAddress) !== this.phoneHash(from)
    ) {
      return;
    }
    const businessId = prompt.businessId;
    const recipientUserId = prompt.recipientUserId;

    const context = messageContext(prompt.payload);
    if (!context?.customerId) return;
    const customer = await this.prisma.customer.findFirst({
      where: {
        id: context.customerId,
        businessId: prompt.businessId,
      },
      select: { id: true, name: true },
    });
    if (!customer) return;

    if (button || session) {
      const shop = await this.prisma.business.findFirst({
        where: { id: businessId, ownerId: recipientUserId },
        select: { preferences: {select: {customerMemoryWhatsapp:true, customerMemoryPhone:true}} },
      });
      const phone = shop?.preferences?.customerMemoryPhone;
      if (!shop?.preferences?.customerMemoryWhatsapp || !phone || this.phoneHash(phone) !== this.phoneHash(from) ||
          await this.prisma.messagingSuppression.findUnique({where:{phoneHash:this.phoneHash(from)}})) return;
    }
    if (button === "ll_note_add") {
      const payload = {parent: originalMessageSid, expires: String(Date.now()+300000), key:values.MessageSid || values.SmsSid || String(Date.now())};
      const now = new Date();
      await store.upsert({
        where:{providerEventId:key},
        create:{providerEventId:key,eventType:"pending_customer_note",payload,processedAt:now},
        update:{payload,processedAt:now,createdAt:now},
      });
      try {
        await this.whatsapp.sendMessage(from, `Type a note for ${customer.name} within 5 minutes. Your next message will be saved. Send SKIP to cancel.`);
      } catch (error) {
        await store.deleteMany({where:{providerEventId:key,payload:{equals:payload}}});
        throw error;
      }
      return;
    }
    if (button === "ll_note_skip" || content.toUpperCase() === "SKIP") {
      await store.deleteMany({where:{providerEventId:key,payload:{path:["parent"],equals:originalMessageSid}}});
      await this.sendInboundAcknowledgement(
        from,
        `Okay — no note was saved for ${customer.name}.`,
      );
      return;
    }
    if (content.length > 1000) {
      await this.sendInboundAcknowledgement(
        from,
        session ? "Please shorten the note to 1,000 characters and send again." :
          "That note is over 1,000 characters. Please shorten it, then reply to the original customer-note prompt again.",
      );
      return;
    }

    const saved = await this.prisma.$transaction(async (tx) => {
      if (session && pending) {
        const claimed = await tx.messagingWebhookEvent.deleteMany({where:{id:session.id,payload:{equals:pending}}});
        if (!claimed.count) return false;
      }
      await tx.customerNote.create({
        data: {
          customerId: customer.id,
          authorId: recipientUserId,
          content,
        },
      });
      await this.activity.record(
        {
          businessId,
          actorId: recipientUserId,
          customerId: customer.id,
          deliveryId: context.deliveryId,
          type: "CUSTOMER_NOTE_ADDED",
          title: `Added a note for ${customer.name} from WhatsApp`,
          metadata: { source: "whatsapp-reply" },
          awardTrust: false,
        },
        tx,
      );
      return true;
    });
    if (saved === false) return;
    await this.sendInboundAcknowledgement(
      from,
      `Saved to ${customer.name}'s customer memory.`,
    );
  }

  private async sendInboundAcknowledgement(phone: string, body: string) {
    try {
      await this.whatsapp.sendMessage(phone, body);
    } catch {
      // The note or opt-out has already been handled. An acknowledgement
      // outage must not make Twilio replay that mutation.
    }
  }

  private sendWithProvider(
    to: string,
    templateKey: string,
    variables: Record<string, string>,
  ) {
    if (templateKey === "receipt") {
      return this.whatsapp.sendReceipt(to, variables);
    }
    if (templateKey === "receipt_confirmation" && this.whatsapp.sendReceiptRequest) {
      return this.whatsapp.sendReceiptRequest(to, variables);
    }
    if (templateKey === "delivery") {
      return this.whatsapp.sendDeliveryUpdate(to, variables);
    }
    if (templateKey === "order_request") {
      return this.whatsapp.sendOrderUpdate(to, variables);
    }
    if (templateKey === "reminder" || templateKey === "product_launch") {
      return this.whatsapp.sendReminder(to, variables);
    }
    if (templateKey === "founding_access") {
      return this.whatsapp.sendFoundingAccess(to, variables);
    }
    if (templateKey === "owner_digest") {
      return this.whatsapp.sendOwnerDigest(to, variables);
    }
    if (templateKey === "customer_memory") {
      return this.whatsapp.sendCustomerMemoryPrompt(to, variables);
    }
    throw new ServiceUnavailableException(
      `Unsupported WhatsApp message template: ${templateKey}`,
    );
  }

  private async messageVariables(outbox: {
    id: string;
    templateKey: string;
    payload: unknown;
  }) {
    const variables = messageVariables(outbox.payload);
    if (outbox.templateKey !== "founding_access") return variables;
    const invitation = await this.prisma.onboardingInvitation.findFirst({
      where: { messageOutboxId: outbox.id },
      select: { encryptedToken: true },
    });
    if (!invitation?.encryptedToken) {
      throw new ServiceUnavailableException("Founding invitation delivery token is unavailable");
    }
    const code = this.decryptFoundingToken(invitation.encryptedToken);
    const appUrl = this.config
      .get<string>("APP_URL", "https://www.useloyalloop.com")
      .replace(/\/$/, "");
    variables["3"] = `${appUrl}/join#invite=${encodeURIComponent(code)}`;
    return variables;
  }

  private decryptFoundingToken(value: string) {
    const parts = value.split(".");
    if (parts.length !== 3) throw new ServiceUnavailableException("Invitation token is invalid");
    const [iv, tag, encrypted] = parts.map((part) => Buffer.from(part, "base64url"));
    const secret =
      this.config.get<string>("FOUNDING_INVITATION_ENCRYPTION_KEY") ||
      this.config.get<string>("FOUNDING_GRANT_SECRET") ||
      this.config.get<string>("SESSION_HASH_SECRET");
    if (!secret) throw new ServiceUnavailableException("Invitation encryption is not configured");
    const key = createHash("sha256").update(secret).digest();
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  }

  private assertWorkerEnabled() {
    if (!this.whatsappEnabled()) throw new ServiceUnavailableException("WhatsApp messaging is disabled");
    if (this.config.get("TWILIO_WHATSAPP_KILL_SWITCH") !== "false") {
      throw new ServiceUnavailableException("WhatsApp kill switch is active");
    }
    if (
      this.whatsapp.status().whatsappMode === "production" &&
      this.config.get("NODE_ENV") === "production" &&
      this.config.get("TWILIO_WHATSAPP_PRODUCTION_READY") !== "true"
    ) {
      throw new ServiceUnavailableException("WhatsApp production readiness has not been approved");
    }
  }

  private whatsappEnabled() {
    return this.config.get("TWILIO_WHATSAPP_ENABLED") === "true";
  }

  private async assertDailyCap() {
    const cap = Math.max(Number(this.config.get("TWILIO_WHATSAPP_DAILY_SEND_CAP") || 25), 1);
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    const sent = await this.prisma.messageOutbox.count({
      where: { sentAt: { gte: start }, status: { in: ["SENT", "DELIVERED"] } },
    });
    if (sent >= cap) throw new ServiceUnavailableException("WhatsApp daily send cap reached");
  }

  private maxAttempts() {
    return Math.min(Math.max(Number(this.config.get("TWILIO_WHATSAPP_MAX_ATTEMPTS") || 4), 1), 10);
  }

  private phoneHash(phone: string) {
    return hashPrivateValue(normalizePhone(phone), this.config.get<string>("SESSION_HASH_SECRET", ""));
  }
}

export function normalizePhone(value: string) {
  return normalizeE164(value);
}

function twilioConsentCommand(values: WebhookValues) {
  const raw = values.OptOutType || values.Body || "";
  return raw
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’.,!?]+$/g, "")
    .toUpperCase();
}

function messageVariables(payload: unknown) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(payload)
      .filter(
        ([key, value]) => /^\d+$/.test(key) && typeof value === "string",
      )
      .map(([key, value]) => [key, value as string]),
  );
}

function messageContext(payload: unknown): MessageContext | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const context = (payload as Record<string, unknown>)._context;
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(context)
      .filter(([, value]) => typeof value === "string")
      .map(([key, value]) => [key, value as string]),
  );
}

export function verifyTwilioSignature(authToken: string, url: string, values: WebhookValues, signature: string) {
  const data = Object.keys(values).sort().reduce((result, key) => `${result}${key}${values[key] ?? ""}`, url);
  const expected = createHmac("sha1", authToken).update(data).digest("base64");
  return safeEqual(expected, signature);
}

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cleanValues(values: WebhookValues) {
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function mapTwilioStatus(status: string) {
  if (["delivered", "read"].includes(status)) return "DELIVERED" as const;
  if (["sent", "queued", "accepted", "scheduled"].includes(status)) return "SENT" as const;
  if (["failed", "undelivered", "canceled"].includes(status)) return "FAILED" as const;
  return null;
}

const orderItems = {
  select: { name: true, variantName: true, quantity: true },
  orderBy: { id: "asc" as const },
};

type OrderLine = { name: string; variantName?: string | null; quantity: number };
export function compactItems(items: OrderLine[] = []) {
  if (!items.length) return "";
  const [first, ...rest] = items;
  const title = orderSummary([{ ...first, quantity: 1, variantName: rest.length ? null : first.variantName }]);
  const chars = Array.from(title);
  const name = chars.length > 28 ? chars.slice(0, 27).join("").trimEnd() + "…" : title;
  const more = rest.reduce((count, row) => count + row.quantity, 0);
  return (first.quantity > 1 ? first.quantity + " × " : "") + name + (more ? " + " + more + " more" : "");
}

function deliveryHeadline(d: Parameters<typeof deliveryStatusMessage>[0], settled: boolean) {
  const paid = d.sale?.paymentStatus === "PAID";
  const transit = d.status === "IN_TRANSIT";
  const self = d.journeyMethod === "CUSTOMER_RIDER";
  const rider = [d.courierName, d.courierPhone].filter(Boolean).join(" · ");
  const ready = d.journeyMethod === "SHOP_DELIVERY" ? "Ready for dispatch" : self ? "Ready for your rider" : "Ready for pickup";
  const stages: Record<string, [string, string]> = {
    PREPARING: ["Preparing your order", "We’ll let you know when it’s ready."],
    READY_FOR_PICKUP: [ready, d.journeyMethod === "SHOP_DELIVERY" ? "We’ll share the rider details when your order leaves." : self ? "Add your rider’s details to arrange collection." : "Check the collection address before leaving."],
    IN_TRANSIT: [self ? "Handed to your rider" : "In transit", [d.courierService, rider].filter(Boolean).join(" · ") || "Your parcel has left the shop."],
    DELIVERED: ["Shop reported delivery", paid ? "Has your order arrived?" : "You can confirm receipt once payment is recorded."],
    CONFIRMED: ["Receipt confirmed", "Thanks for confirming your delivery."],
    AWAITING_PAYMENT: ["Awaiting payment", "Check the transfer details or upload your proof of payment."],
    ISSUE: ["Delivery issue", "Open your order to see what happened."],
    CANCELED: ["Order canceled", "Your payment history is available on the order page."],
  };
  const [title, detail] = stages[d.status] || ["Order update", deliveryStatusMessage(d)];
  if (settled) return { "7": "Payment received", "8": transit ? "Your order is in transit." : "The shop reported delivery." };
  const extra = transit && !paid ? " You can confirm receipt after payment." : transit && d.handoffCodeIssuedAt ? " Keep your code private until handoff." : "";
  return { "7": title, "8": detail + extra };
}

export function orderSummary(items: OrderLine[] = []) {
  const clean = (s: string) => s.replace(/[\x00-\x1f\x7f*_~\x60{}]+/g, " ").replace(/\s+/g, " ").trim();
  const labels = items.slice(0, 2).map(item => {
    const title = clean(item.name) || "Item";
    const variant = clean(item.variantName ?? "");
    const text = Array.from(variant ? title + " · " + variant : title);
    return (item.quantity > 1 ? item.quantity + " × " : "") + text.slice(0, 42).join("") + (text.length > 42 ? "…" : "");
  });
  const remaining = items.slice(2).reduce((n, item) => n + item.quantity, 0);
  return labels.join(", ") + (remaining ? " + " + remaining + " more" : "");
}

function orderRequestMessage(status: string, cancellationReason: string | null) {
  if (status === "CANCELED") return asSentence(cancellationReason || "This request could not go ahead this time");
  if (status === "NEEDS_CHANGES") return "Please review the proposed changes to your order.";
  if (status === "ACCEPTED") return "The shop has accepted your request and is checking the final details.";
  if (status === "CONVERTED") return "Order confirmed. Your total is ready to review.";
  return "Request received. We’re checking availability and your total.";
}

function deliveryStatusMessage(delivery: {
  sale?: { paymentStatus?: string };
  handoffCodeIssuedAt?: Date | null;
  journeyMethod?: string;
  courierName: string | null;
  courierPhone: string | null;
  courierService: string | null;
  status: string;
}) {
  const unpaid = delivery.sale?.paymentStatus === "UNPAID" || delivery.sale?.paymentStatus === "PARTIAL";
  if (delivery.status === "IN_TRANSIT") {
    const service = delivery.courierService || "the shop's delivery team";
    const rider = [delivery.courierName, delivery.courierPhone]
      .filter(Boolean)
      .join(", ");
    if (unpaid) {
      const transit = delivery.journeyMethod === "CUSTOMER_RIDER" ? "Handed to your rider" : "In transit with " + service;
      return transit + (rider ? ". Rider: " + rider : "") + ". You can confirm receipt once payment is recorded.";
    }
    return delivery.journeyMethod === "CUSTOMER_RIDER"
      ? `Handed to your rider${rider ? `: ${rider}` : ""}. Confirm only after it reaches you.`
      : `In transit with ${service}${rider ? `. Rider: ${rider}` : ""}. ${delivery.handoffCodeIssuedAt ? "Share your private code only after receiving your parcel." : "Confirm receipt only after your parcel reaches you."}`;
  }
  if (delivery.status === "DELIVERED") {
    if (unpaid) return "The shop reported delivery. You can confirm receipt once payment is recorded.";
    return "The shop reported delivery. Please confirm only if you have received your parcel.";
  }
  if (delivery.status === "CONFIRMED") return "Thanks for confirming your order arrived. Enjoy it!";
  if (delivery.status === "READY_FOR_PICKUP") return delivery.journeyMethod === "SHOP_DELIVERY"
    ? "Packed and ready for dispatch."
    : delivery.journeyMethod === "CUSTOMER_RIDER" ? "Ready for your rider. Add their details on your order page."
      : "Ready for pickup. Check the collection address before leaving.";
  if (delivery.status === "PREPARING") return "We’re preparing your order.";
  if (delivery.status === "AWAITING_PAYMENT") return "Your items are in stock. The transfer details are on your order page. Already sent your proof? The shop will check it.";
  if (delivery.status === "ISSUE") return "The shop needs a moment to sort something out. Open your order to see the update or get in touch.";
  if (delivery.status === "CANCELED") return "This order was canceled. Open the order record for its payment history and contact the shop if you have questions.";
  return asSentence(delivery.status.replace(/_/g, " ").toLowerCase());
}

function asSentence(value: string) {
  const clean = value.trim();
  return /[.!?…]$/.test(clean) ? clean : `${clean}.`;
}

function webhookErrorMessage(values: WebhookValues) {
  if (values.ErrorCode === "63015") {
    return "Development WhatsApp Sandbox recipient has not joined this Sandbox";
  }
  if (values.ErrorCode === "63016") {
    return "WhatsApp Sandbox conversation window is closed; the test phone must message or rejoin the Sandbox";
  }
  return values.ErrorMessage || values.ErrorCode || undefined;
}
