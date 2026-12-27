import { rentalTermsKey, quoteRental, rentalUnit, rentalAvailability, rentalPeriod } from "../../common/rental";
import { isProductSoldOut } from "../../common/product-supply";
import { validateGiftRecipient } from "../../common/gift-recipient";
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  createOpaqueToken,
  createReference,
  hashPrivateValue,
  hashToken,
} from "../../common/crypto.util";
import { customerOrderRequestTokenWhere } from "../../common/customer-order-request-token";
import { noChargeForRequest, quoteDeliveryFee, assessDeliveryCoverage, customerFulfillmentMethods } from "../../common/delivery-eligibility";
import type { OwnerAuthContext } from "../../common/request-context";
import {
  Prisma,
  type CustomerChannel,
  type FulfillmentType,
  type PaymentMethod,
} from "../../generated/prisma/client";
import { ActivityService } from "../activity/activity.service";
import { BusinessesService } from "../businesses/businesses.service";
import { PrismaService } from "../prisma/prisma.service";
import { MessagingService } from "../messaging/messaging.service";
import { publicMediaAssetWhere } from "../media/public-media";
import { publicOgThumbnailUrl } from "../media/og-thumbnail";
import { SalesService } from "../sales/sales.service";
import { TrustService } from "../trust/trust.service";
import { PromotionsService } from "../promotions/promotions.service";
import {
  CreateOrderRequestDto,
  ConfirmOrderRequestDto,
  ProductInterestDto,
  RequestOrderTermsChangeDto,
  RespondOrderTermsChangeDto,
  UpdateOrderRequestStatusDto,
} from "./dto/shop.dto";
import type { DiscoveryQuery } from "./discovery-attribution";
import { discoverySource, toDiscoveryAttribution } from "./discovery-attribution";

const publicProductInclude = {
  _count: { select: { commerceEvents: true, interests: true, requestItems: true, saleItems: true, wishlistItems: true } },
  businessCategory: true,
  images: {
    where: { asset: { is: publicMediaAssetWhere } },
    include: { asset: true },
    orderBy: { sortOrder: "asc" as const },
  },
  variants: { where: { active: true }, orderBy: { sortOrder: "asc" as const } },
  promotions: { where: { status: "ACTIVE" as const }, orderBy: { createdAt: "desc" as const } },
} satisfies Prisma.ProductInclude;

const publicShowcaseInclude = {
  asset: true,
  hotspots: {
    include: { product: { include: publicProductInclude } },
    orderBy: { sortOrder: "asc" as const },
  },
} satisfies Prisma.ShowcaseInclude;

const publicStorefrontStoryInclude = {
  asset: true,
  collection: {
    include: {
      products: {
        where: { status: "ACTIVE" as const, visibility: "PUBLIC" as const },
        include: publicProductInclude,
        orderBy: { updatedAt: "desc" as const },
        take: 4,
      },
    },
  },
  product: { include: publicProductInclude },
  showcase: { include: publicShowcaseInclude },
} satisfies Prisma.StorefrontStoryInclude;

const publicProductWhere = {
  status: "ACTIVE" as const,
  visibility: "PUBLIC" as const,
  images: { some: { asset: { is: publicMediaAssetWhere } } },
} satisfies Prisma.ProductWhereInput;

const INITIAL_PUBLIC_PRODUCT_COUNT = 12;

export type PerformanceTimingRecorder = (name: string, durationMs: number) => void;

type TermsResponseRequest = Prisma.OrderRequestGetPayload<{
  include: {
    business: { include: { preferences: true } };
    termChanges: true;
  };
}>;

@Injectable()
export class ShopsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sales: SalesService,
    private readonly activity: ActivityService,
    private readonly trust: TrustService,
    private readonly config: ConfigService,
    private readonly businesses: BusinessesService,
    private readonly promotions: PromotionsService,
    private readonly messaging: MessagingService,
  ) {}

  async getPublicShop(slug: string, timing?: PerformanceTimingRecorder) {
    const resolved = await timed("slug", () => this.businesses.resolveShopSlug(slug), timing);
    if (!resolved) throw new NotFoundException("Shop not found");
    await timed("launch", () => this.businesses.reconcileScheduledLaunch(resolved.id), timing);
    const [business, trustResult] = await Promise.all([
      timed("catalog", () => this.prisma.business.findFirst({
        where: { id: resolved.id, platformStatus: "ACTIVE" },
        include: {
          _count: { select: { products: { where: publicProductWhere } } },
          coverAsset: true,
          logoAsset: true,
          launchProduct: { include: publicProductInclude },
          contacts: { orderBy: { sortOrder: "asc" } },
          preferences: true,
          products: {
            where: publicProductWhere,
            include: publicProductInclude,
            orderBy: [{ placement: "asc" }, { createdAt: "desc" }],
            take: INITIAL_PUBLIC_PRODUCT_COUNT,
          },
          showcases: {
            where: { status: "PUBLISHED", asset: { is: publicMediaAssetWhere } },
            include: publicShowcaseInclude,
            orderBy: [{ featured: "desc" }, { publishedAt: "desc" }],
          },
          storefrontStories: {
            include: publicStorefrontStoryInclude,
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          },
        },
      }), timing),
      timed("trust", () => this.trust.summary(resolved.id, false), timing)
        .then(value => ({ value }), (error: unknown) => ({ error })),
    ]);
    if (!business) throw new NotFoundException("Shop not found");
    const open = business.storeStatus === "OPEN";
    const browseable = ["OPEN", "PAUSED"].includes(business.storeStatus);
    if (browseable && "error" in trustResult) throw trustResult.error;
    const trust = "value" in trustResult ? trustResult.value : null;
    const productTotal = browseable ? business._count.products : 0;
    // Products the owner chose for the link-in-bio page may sit beyond the
    // first catalogue page, so they are loaded by id, in the chosen order.
    const bioIds = browseable ? business.preferences?.bioFeaturedProductIds ?? [] : [];
    const bioFound = bioIds.length
      ? await timed("bio", () => this.prisma.product.findMany({
          where: { ...publicProductWhere, businessId: business.id, id: { in: bioIds } },
          include: publicProductInclude,
        }), timing)
      : [];
    const bioProducts = bioIds.flatMap((id) => bioFound.filter((product) => product.id === id));
    return {
      bioProducts,
      business: sanitizeBusiness(business),
      catalog: {
        page: 1,
        pageSize: INITIAL_PUBLIC_PRODUCT_COUNT,
        total: productTotal,
        totalPages: Math.ceil(productTotal / INITIAL_PUBLIC_PRODUCT_COUNT),
      },
      canonicalSlug: business.slug,
      redirectedFrom: resolved.redirectedFrom,
      canRequest: open,
      products: browseable ? business.products : [],
      showcases: browseable ? business.showcases : [],
      featuredStories: browseable ? publicStorefrontStories(business.storefrontStories) : [],
      trust,
    };
  }

  async getPublicCatalog(
    slug: string,
    page: number,
    pageSize: number,
    search?: string,
    timing?: PerformanceTimingRecorder,
  ) {
    const resolved = await timed("slug", () => this.businesses.resolveShopSlug(slug), timing);
    if (!resolved) throw new NotFoundException("Shop not found");
    await timed("launch", () => this.businesses.reconcileScheduledLaunch(resolved.id), timing);
    const term = search?.trim().slice(0, 100);
    const where: Prisma.ProductWhereInput = {
      ...publicProductWhere,
      businessId: resolved.id,
      business: { storeStatus: { in: ["OPEN", "PAUSED"] }, platformStatus: "ACTIVE" },
      ...(term ? {
        OR: [
          { name: { contains: term, mode: "insensitive" } },
          { description: { contains: term, mode: "insensitive" } },
          { category: { contains: term, mode: "insensitive" } },
          { attributes: { path: ["searchTags"], string_contains: term.toLowerCase() } },
          { businessCategory: { is: { businessId: resolved.id, name: { contains: term, mode: "insensitive" } } } },
        ],
      } : {}),
    };
    const [business, products, total] = await Promise.all([
      timed("shop", () => this.prisma.business.findFirst({
        where: { id: resolved.id, platformStatus: "ACTIVE" },
        select: { id: true, storeStatus: true },
      }), timing),
      timed("catalog", () => this.prisma.product.findMany({
        where,
        include: publicProductInclude,
        orderBy: [{ placement: "asc" }, { createdAt: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }), timing),
      timed("catalog_count", () => this.prisma.product.count({
        where,
      }), timing),
    ]);
    if (!business) throw new NotFoundException("Shop not found");
    return ["OPEN", "PAUSED"].includes(business.storeStatus) ? { products, total } : { products: [], total: 0 };
  }

  async recordPublicShopView(slug: string, visitor?: string, query?: DiscoveryQuery, timing?: PerformanceTimingRecorder) {
    const resolved = await timed("slug", () => this.businesses.resolveShopSlug(slug), timing);
    if (!resolved) throw new NotFoundException("Shop not found");
    await timed(
      "analytics",
      () => this.recordCommerceEvent(resolved.id, "SHOP_VIEWED", visitor, undefined, query),
      timing,
    );
  }

  async getPublicProduct(slug: string, productSlug: string, visitor?: string, query?: DiscoveryQuery) {
    const resolved = await this.businesses.resolveShopSlug(slug);
    if (!resolved) throw new NotFoundException("Product not found");
    await this.businesses.reconcileScheduledLaunch(resolved.id);
    const product = await this.prisma.product.findFirst({
      where: {
        OR: [
          { id: productSlug },
          { slug: productSlug },
          { name: { equals: productSlug, mode: "insensitive" } },
        ],
        status: "ACTIVE",
        visibility: "PUBLIC",
        business: { id: resolved.id, storeStatus: { in: ["OPEN", "PAUSED"] }, platformStatus: "ACTIVE" },
        images: { some: { asset: { is: publicMediaAssetWhere } } },
      },
      include: {
        ...publicProductInclude,
        business: { select: { id: true, name: true, slug: true } },
      },
    });
    if (!product) throw new NotFoundException("Product not found");
    await this.recordCommerceEvent(
      product.businessId,
      "PRODUCT_VIEWED",
      visitor,
      product.id,
      query,
    );
    return product;
  }

  /** Crawler metadata is bounded to one public cover and never records a view. */
  async getPublicProductPreview(slug: string, productSlug: string) {
    const resolved = await this.businesses.resolveShopSlug(slug);
    if (!resolved) throw new NotFoundException("Product not found");
    await this.businesses.reconcileScheduledLaunch(resolved.id);
    const product = await this.prisma.product.findFirst({
      where: {
        ...publicProductWhere,
        OR: [{ id: productSlug }, { slug: productSlug }, { name: { equals: productSlug, mode: "insensitive" } }],
        business: { id: resolved.id, storeStatus: { in: ["OPEN", "PAUSED"] }, platformStatus: "ACTIVE" },
      },
      select: {
        id: true, slug: true, name: true, description: true, category: true, price: true,
        currency: true, launchAt: true, stockCount: true, updatedAt: true,
        business: { select: { name: true, slug: true } },
        images: { where: { asset: { is: publicMediaAssetWhere } }, orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }], take: 1, select: { asset: { select: { secureUrl: true } } } },
      },
    });
    if (!product) throw new NotFoundException("Product not found");
    return { ...product, thumbnailUrl: publicOgThumbnailUrl(product.images[0]?.asset.secureUrl || '') };
  }

  async createRequest(
    slug: string,
    dto: CreateOrderRequestDto,
    customerAccountId: string,
  ) {
    await this.businesses.reconcileScheduledLaunchBySlug(slug);
    const business = await this.prisma.business.findFirst({
      where: { slug, storeStatus: "OPEN", platformStatus: "ACTIVE" },
      select: { id: true, preferences: true },
    });
    if (!business) throw new NotFoundException("Shop is not accepting requests");
    const allowedPaymentMethods = business.preferences?.allowedPaymentMethods ?? ["BANK_TRANSFER", "PAY_ON_DELIVERY", "CASH"];
    const requestedPaymentMethod = dto.requestedPaymentMethod
      ?? business.preferences?.defaultPaymentMethod
      ?? (allowedPaymentMethods.length === 1 ? allowedPaymentMethods[0] : undefined);
    const productIds = [...new Set(dto.items.map((item) => item.productId))];
    const products = await this.prisma.product.findMany({
      where: {
        id: { in: productIds },
        businessId: business.id,
        status: "ACTIVE",
        visibility: "PUBLIC",
      },
      include: {
        images: {
          where: { isPrimary: true },
          include: { asset: true },
          take: 1,
        },
        variants: { where: { active: true } },
      },
    });
    if (products.length !== productIds.length) {
      throw new BadRequestException("One or more requested products are unavailable");
    }
    assertProductsLaunched(products);
    if (dto.sourceShowcaseId) {
      const source = await this.prisma.showcase.findFirst({
        where: {
          id: dto.sourceShowcaseId,
          businessId: business.id,
          status: "PUBLISHED",
          hotspots: { some: { productId: { in: productIds } } },
        },
        select: { id: true },
      });
      if (!source) throw new BadRequestException("Showcase source is invalid");
    }
    const customerAccount = await this.prisma.customerAccount.findUnique({
      where: { id: customerAccountId },
    });
    if (!customerAccount) throw new UnauthorizedException("Customer sign in required");
    const allowedFulfillmentMethods = customerFulfillmentMethods(business.preferences?.allowedFulfillmentMethods);
    const fulfillment: FulfillmentType = dto.fulfillment ?? allowedFulfillmentMethods[0]!;
    if (!allowedFulfillmentMethods.includes(fulfillment)) {
      throw new BadRequestException("That collection method is not offered by this shop");
    }
    const savedAddress = dto.customerAddressId
      ? await this.resolveCustomerAddress(customerAccountId, dto.customerAddressId)
      : undefined;
    const deliveryAddress =
      savedAddress?.address.trim() || dto.deliveryAddress?.trim();
    if (fulfillment === "DELIVERY" && !deliveryAddress) {
      throw new BadRequestException("Delivery address is required for delivery requests");
    }
    const deliveryCountryCode = savedAddress?.countryCode?.trim() || dto.deliveryCountryCode?.trim().toUpperCase();
    const deliveryAdministrativeArea1 = savedAddress?.administrativeArea1?.trim() || dto.deliveryAdministrativeArea1?.trim();
    const deliveryLocality = savedAddress?.locality?.trim() || dto.deliveryLocality?.trim();
    const coverage = fulfillment === "DELIVERY"
      ? assessDeliveryCoverage({
          address: deliveryAddress,
          administrativeArea1: deliveryAdministrativeArea1,
          countryCode: deliveryCountryCode,
          deliveryAreas: business.preferences?.deliveryAreas,
          deliveryCountries: business.preferences?.deliveryCountries,
          deliveryStates: business.preferences?.deliveryStates,
        })
      : { administrativeArea1: undefined, status: "NOT_APPLICABLE" as const };
    if (coverage.status === "OUTSIDE_AREA") {
      const areas = business.preferences?.deliveryStates.length
        ? business.preferences.deliveryStates
        : business.preferences?.deliveryAreas ?? [];
      throw new BadRequestException(`This shop currently delivers to ${areas.join(", ")}`);
    }
    validateGiftRecipient(dto);
    if (
      dto.isGift &&
      (fulfillment !== "DELIVERY" ||
        !dto.recipientName?.trim() ||
        !dto.recipientPhone?.trim())
    ) {
      throw new BadRequestException(
        "Gift delivery requires the recipient name, phone, and delivery address",
      );
    }
    const customerName = customerAccount?.name?.trim() || dto.customerName.trim();
    const customerPhone = customerAccount?.phone || dto.customerPhone.trim();
    if (customerAccount && !customerAccount.name?.trim()) {
      await this.prisma.customerAccount.update({
        where: { id: customerAccount.id },
        data: { name: customerName },
      });
    }
    if (dto.whatsappUpdatesConsent) {
      await Promise.all([
        this.messaging.grantPhoneConsent(customerPhone, "DELIVERY", "order-request", customerAccountId),
        this.messaging.grantPhoneConsent(customerPhone, "RECEIPT", "order-request", customerAccountId),
      ]);
    }
    const generated = createOpaqueToken();
    const customerKey = customerAccountId
      ? `account:${customerAccountId}`
      : hashPrivateValue(customerPhone, this.config.get("SESSION_HASH_SECRET", ""));
    const request = await this.prisma.$transaction(async (tx) => {
      const quotedItems = [];
      for (const item of dto.items) {
        const product = products.find((entry) => entry.id === item.productId)!;
        const variant = item.variantId
          ? product.variants.find((entry) => entry.id === item.variantId)
          : product.variants.length === 1
            ? product.variants[0]
            : undefined;
        if (item.variantId && !variant) {
          throw new BadRequestException("Product variant is unavailable");
        }
        if (!item.variantId && product.variants.length > 1) {
          throw new BadRequestException("Choose a product variant");
        }
        const unit = rentalUnit(product.attributes);
        const rental = unit ? quoteRental(unit, product.price, item.rentalStartAt, item.rentalEndAt, business.preferences ?? {}) : undefined;
        if (rental) {
          if (item.acceptedRentalTerms !== rentalTermsKey(product.id, item.quantity, rental)) {
            throw new BadRequestException("Open your bag to review and agree to the rental policy.");
          }
          const period = rentalPeriod(rental.startAt, rental.endAt);
          if (period.startAt <= new Date()) throw new BadRequestException("Choose a rental start time in the future");
          const available = await rentalAvailability(tx, product.id, product.stockCount ?? 0, period.startAt, period.endAt);
          if (available < item.quantity) throw new BadRequestException("Not enough rental items are available for these dates");
          if (dto.sourceShowcaseId) throw new BadRequestException("Add rental items separately with their dates");
        }
        const quote = rental ? { unitPrice: new Prisma.Decimal(rental.unitPrice), originalUnitPrice: new Prisma.Decimal(rental.unitPrice), promotionId: undefined, promotionSnapshot: undefined } : await this.promotions.quote(tx, {
          businessId: business.id,
          customerKey,
          productId: product.id,
          quantity: item.quantity,
          variantId: variant?.id,
        });
        quotedItems.push({ item, product, quote, variant, rental });
      }
      const quotedDeliveryFee = quoteDeliveryFee(fulfillment, business.preferences, { address: deliveryAddress, administrativeArea1: deliveryAdministrativeArea1, countryCode: deliveryCountryCode, locality: deliveryLocality });
      const noCharge = noChargeForRequest(fulfillment, quotedDeliveryFee, quotedItems.every(({ quote }) => quote.unitPrice.isZero()));
      if (!noCharge) {
        if (!requestedPaymentMethod) {
          throw new BadRequestException("Choose how you want to pay before sending this request");
        }
        if (!allowedPaymentMethods.includes(requestedPaymentMethod)) {
          throw new BadRequestException("That payment method is not accepted by this shop");
        }
      }
      const created = await tx.orderRequest.create({
        data: {
          businessId: business.id,
          customerAccountId,
          referenceCode: createReference("REQ"),
          tokenHash: generated.tokenHash,
          customerName,
          customerPhone,
          channel: dto.channel,
          requestedPaymentMethod: noCharge ? null : requestedPaymentMethod,
          fulfillment,
          quotedDeliveryFee,
          customerAddressId: savedAddress?.id,
          sourceShowcaseId: dto.sourceShowcaseId,
          deliveryAddress,
          deliveryPlaceId: savedAddress?.googlePlaceId?.trim() || dto.deliveryPlaceId?.trim(),
          deliveryLatitude: savedAddress?.latitude ?? dto.deliveryLatitude,
          deliveryLongitude: savedAddress?.longitude ?? dto.deliveryLongitude,
          deliveryCountryCode,
          deliveryAdministrativeArea1: coverage.administrativeArea1 ?? deliveryAdministrativeArea1,
          deliveryLocality,
          deliveryEligibility: coverage.status === "OUTSIDE_AREA" ? "NEEDS_REVIEW" : coverage.status,
          deliveryNotes: savedAddress?.deliveryNotes?.trim() || dto.deliveryNotes?.trim(),
          giftOccasion: dto.isGift ? dto.giftOccasion?.trim() : undefined,
          isGift: dto.isGift ?? false,
          recipientName: dto.isGift ? dto.recipientName?.trim() : undefined,
          recipientPhone: dto.isGift ? dto.recipientPhone?.trim() : undefined,
          note: dto.note?.trim(),
          items: {
            create: quotedItems.map(({ item, product, quote, variant, rental }) => ({
              rental: rental ? { ...rental, acceptedAt: new Date().toISOString() } : undefined,
              productId: product.id,
              variantId: variant?.id,
              variantName: variant?.name,
              variantSnapshot: variant
                ? {
                    name: variant.name,
                    optionValues: variant.optionValues,
                    sku: variant.sku,
                  }
                : undefined,
              name: product.name,
              imageUrl: product.images[0]?.asset.secureUrl,
              quantity: item.quantity,
              originalUnitPrice: quote.promotionId ? quote.originalUnitPrice : undefined,
              promotionId: quote.promotionId,
              promotionSnapshot: quote.promotionSnapshot,
              unitPrice: quote.unitPrice,
              total: quote.unitPrice.mul(item.quantity),
            })),
          },
          events: { create: { businessId: business.id, type: "REQUEST_SUBMITTED" } },
        },
        include: { items: true },
      });
      for (const { item, quote } of quotedItems) {
        await this.promotions.reserve(tx, { customerAccountId, customerKey, orderRequestId: created.id, quantity: item.quantity, quote });
      }
      return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    await this.messaging.enqueueOrderRequestStatus(request.id, generated.token).catch(() => undefined);
    return { request, token: generated.token };
  }

  async getRequestByToken(customerAccountId: string, token: string) {
    const tokenHash = hashToken(token);
    const request = await this.prisma.orderRequest.findFirst({
      where: customerOrderRequestTokenWhere(customerAccountId, tokenHash),
      include: {
        business: {
          select: {
            name: true,
            slug: true,
            contacts: {
              select: { isPrimary: true, platform: true, value: true },
              orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }],
            },
            preferences: {
              select: {
                allowedFulfillmentMethods: true,
                allowedPaymentMethods: true,
              },
            },
          },
        },
        items: true,
        termChanges: { orderBy: { createdAt: "desc" }, take: 10 },
        convertedSale: { include: { receipt: true, delivery: true } },
      },
    });
    if (!request) throw new NotFoundException("Request not found");
    const { tokenHash: _tokenHash, ...safe } = request;
    return safe;
  }

  async cancelRequestByToken(customerAccountId: string, token: string) {
    const tokenHash = hashToken(token);
    const request = await this.prisma.orderRequest.findFirst({
      where: customerOrderRequestTokenWhere(customerAccountId, tokenHash),
      include: {
        business: { select: { name: true, slug: true } },
        items: true,
        termChanges: { orderBy: { createdAt: "desc" }, take: 10 },
        convertedSale: { include: { receipt: true, delivery: true } },
      },
    });
    if (!request) throw new NotFoundException("Request not found");
    if (request.status === "CONVERTED" || request.convertedSale) {
      throw new BadRequestException("Confirmed orders cannot be canceled from the request link");
    }
    if (request.status === "CANCELED") {
      const { tokenHash: _tokenHash, ...safe } = request;
      return safe;
    }
    const canceled = await this.prisma.orderRequest.updateMany({
      where: {
        id: request.id,
        customerAccountId,
        status: { in: ["SENT", "ACCEPTED", "NEEDS_CHANGES"] },
      },
      data: {
        status: "CANCELED",
        cancellationReasonCode: "CUSTOMER_CHANGED_MIND",
        cancellationReason: "Canceled by the customer before confirmation",
        canceledBy: "CUSTOMER",
      },
    });
    if (canceled.count !== 1) {
      throw new BadRequestException("This request can no longer be canceled from the request link");
    }
    await this.promotions.releaseForRequest(this.prisma, request.id);
    const updated = await this.prisma.orderRequest.findUnique({
      where: { id: request.id },
      include: {
        business: { select: { name: true, slug: true } },
        items: true,
        termChanges: { orderBy: { createdAt: "desc" }, take: 10 },
        convertedSale: { include: { receipt: true, delivery: true } },
      },
    });
    if (!updated) throw new NotFoundException("Request not found");
    await this.messaging.enqueueOrderRequestStatus(updated.id).catch(() => undefined);
    const { tokenHash: _tokenHash, ...safe } = updated;
    return safe;
  }

  listRequests(auth: OwnerAuthContext) {
    return this.prisma.orderRequest.findMany({
      where: { businessId: auth.businessId },
      include: {
        items: true,
        convertedSale: {
          include: {
            delivery: { select: { id: true, status: true } },
            receipt: { select: { id: true, receiptCode: true } },
          },
        },
        termChanges: { orderBy: { createdAt: "desc" }, take: 10 },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async markRequestRead(auth: OwnerAuthContext, requestId: string) {
    const result = await this.prisma.orderRequest.updateMany({
      where: {
        id: requestId,
        businessId: auth.businessId,
        ownerReadAt: null,
      },
      data: { ownerReadAt: new Date() },
    });
    if (!result.count) await this.assertRequest(auth.businessId, requestId);
    return { id: requestId, read: true };
  }

  async updateRequest(
    auth: OwnerAuthContext,
    requestId: string,
    dto: UpdateOrderRequestStatusDto,
  ) {
    const request = await this.assertRequest(auth.businessId, requestId);
    if (request.status === "CONVERTED") {
      throw new BadRequestException("Converted requests cannot be changed");
    }
    if (dto.status === "CANCELED" && !dto.cancellationReasonCode) {
      throw new BadRequestException("Choose why this request cannot be completed");
    }
    if (dto.status === "CANCELED" && dto.cancellationReasonCode === "OTHER" && !dto.cancellationReason?.trim()) {
      throw new BadRequestException("Add a short cancellation reason for the customer");
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.orderRequest.update({
        where: { id: requestId },
        data: {
          status: dto.status,
          ownerReadAt: request.ownerReadAt ?? new Date(),
          ...(dto.status === "CANCELED" ? {
            cancellationReasonCode: dto.cancellationReasonCode,
            cancellationReason: dto.cancellationReason?.trim() || cancellationReasonLabel(dto.cancellationReasonCode!),
            canceledBy: "BUSINESS",
          } : {}),
        },
        include: { items: true },
      });
      if (dto.status === "CANCELED") await this.promotions.releaseForRequest(tx, requestId);
      if (request.customerAccountId && request.status !== dto.status) {
        await tx.customerOrderNotice.create({
          data: customerNoticeData({
            customerAccountId: request.customerAccountId,
            newStatus: dto.status,
            orderRequestId: request.id,
            previousStatus: request.status,
            referenceCode: request.referenceCode,
            updatedAt: updated.updatedAt,
          }),
        });
      }
      if (request.status !== dto.status) {
        await tx.activityEvent.create({
          data: {
            businessId: auth.businessId,
            actorId: auth.userId,
            type: "ORDER_REQUEST_REVIEWED",
            title: `Reviewed order request ${request.referenceCode}`,
            metadata: { orderRequestId: request.id, previousStatus: request.status, nextStatus: dto.status },
          },
        });
      }
      return updated;
    });
    await this.messaging.enqueueOrderRequestStatus(updated.id).catch(() => undefined);
    return updated;
  }

  async changeRequestedPaymentMethod(
    customerAccountId: string,
    requestId: string,
    paymentMethod: PaymentMethod,
  ) {
    return this.respondToTermsChange(customerAccountId, requestId, { paymentMethod });
  }

  async requestTermsChange(
    auth: OwnerAuthContext,
    requestId: string,
    dto: RequestOrderTermsChangeDto,
  ) {
    const request = await this.prisma.orderRequest.findFirst({
      where: { id: requestId, businessId: auth.businessId },
      include: { business: { include: { preferences: true } } },
    });
    if (!request) throw new NotFoundException("Request not found");
    if (["CANCELED", "CONVERTED"].includes(request.status)) {
      throw new BadRequestException("This request can no longer be changed");
    }
    const currentFulfillment = request.agreedFulfillment ?? request.fulfillment;
    const currentPaymentMethod = request.agreedPaymentMethod ?? request.requestedPaymentMethod;
    const fulfillmentChanged = Boolean(dto.fulfillment && dto.fulfillment !== currentFulfillment);
    const paymentChanged = Boolean(dto.paymentMethod && dto.paymentMethod !== currentPaymentMethod);
    if (!fulfillmentChanged && !paymentChanged) {
      throw new BadRequestException("Choose a different payment or collection method");
    }
    const preferences = request.business.preferences;
    if (dto.fulfillment && !customerFulfillmentMethods(preferences?.allowedFulfillmentMethods).includes(dto.fulfillment)) {
      throw new BadRequestException("That collection method is not offered by this shop");
    }
    if (dto.fulfillment === "DELIVERY" && !request.deliveryAddress) {
      throw new BadRequestException("The customer needs to add a delivery address before delivery can be proposed");
    }
    if (dto.paymentMethod && !preferences?.allowedPaymentMethods.includes(dto.paymentMethod)) {
      throw new BadRequestException("That payment method is not accepted by this shop");
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.orderRequestTermChange.updateMany({
        where: { orderRequestId: request.id, status: "PENDING" },
        data: { status: "SUPERSEDED", resolvedAt: new Date() },
      });
      const change = await tx.orderRequestTermChange.create({
        data: {
          orderRequestId: request.id,
          requestedByUserId: auth.userId,
          customerAccountId: request.customerAccountId,
          previousFulfillment: currentFulfillment,
          previousPaymentMethod: currentPaymentMethod,
          proposedFulfillment: fulfillmentChanged ? dto.fulfillment : undefined,
          proposedPaymentMethod: paymentChanged ? dto.paymentMethod : undefined,
          reason: dto.reason.trim(),
        },
      });
      const next = await tx.orderRequest.update({
        where: { id: request.id },
        data: { status: "NEEDS_CHANGES" },
        include: { items: true, termChanges: { orderBy: { createdAt: "desc" }, take: 10 } },
      });
      if (request.customerAccountId) {
        await tx.customerOrderNotice.create({
          data: {
            customerAccountId: request.customerAccountId,
            orderRequestId: request.id,
            type: "REQUEST_NEEDS_CHANGES",
            message: `${request.referenceCode} needs your reply before the shop can confirm it.`,
            dedupeKey: `${request.id}:terms:${change.id}`,
            actionRequired: true,
          },
        });
      }
      return next;
    });
    await this.messaging.enqueueOrderRequestStatus(updated.id).catch(() => undefined);
    return updated;
  }

  async respondToTermsChangeByToken(
    customerAccountId: string,
    token: string,
    dto: RespondOrderTermsChangeDto,
  ) {
    const tokenHash = hashToken(token);
    const request = await this.prisma.orderRequest.findFirst({
      where: customerOrderRequestTokenWhere(customerAccountId, tokenHash),
      include: {
        business: { include: { preferences: true } },
        termChanges: { where: { status: "PENDING" }, orderBy: { createdAt: "desc" }, take: 1 },
      },
    });
    if (!request) throw new NotFoundException("Request not found");
    return this.applyTermsResponse(request, dto);
  }

  async respondToTermsChange(
    customerAccountId: string,
    requestId: string,
    dto: RespondOrderTermsChangeDto,
  ) {
    const request = await this.prisma.orderRequest.findFirst({
      where: { id: requestId, customerAccountId },
      include: {
        business: { include: { preferences: true } },
        termChanges: { where: { status: "PENDING" }, orderBy: { createdAt: "desc" }, take: 1 },
      },
    });
    if (!request) throw new NotFoundException("Request not found");
    return this.applyTermsResponse(request, dto);
  }

  private async applyTermsResponse(
    request: TermsResponseRequest,
    dto: RespondOrderTermsChangeDto,
  ) {
    if (request.status !== "NEEDS_CHANGES") {
      throw new BadRequestException("Order choices are locked after submission");
    }
    const change = request.termChanges[0];
    if (!change) throw new BadRequestException("There is no pending order change to review");
    const decision = dto.decision ?? "ACCEPTED";
    const currentFulfillment = request.agreedFulfillment ?? request.fulfillment;
    const currentPaymentMethod = request.agreedPaymentMethod ?? request.requestedPaymentMethod;
    const fulfillment = decision === "ACCEPTED"
      ? dto.fulfillment ?? change.proposedFulfillment ?? currentFulfillment
      : currentFulfillment;
    const paymentMethod = decision === "ACCEPTED"
      ? dto.paymentMethod ?? change.proposedPaymentMethod ?? currentPaymentMethod
      : currentPaymentMethod;
    const preferences = request.business.preferences;
    if (decision === "ACCEPTED" && !customerFulfillmentMethods(preferences?.allowedFulfillmentMethods).includes(fulfillment)) {
      throw new BadRequestException("That collection method is no longer offered by this shop");
    }
    if (decision === "ACCEPTED" && fulfillment === "DELIVERY" && !request.deliveryAddress) {
      throw new BadRequestException("Add a delivery address before choosing delivery");
    }
    if (decision === "ACCEPTED" && (!paymentMethod || !preferences?.allowedPaymentMethods.includes(paymentMethod))) {
      throw new BadRequestException("Choose a payment method accepted by this shop");
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const resolved = await tx.orderRequestTermChange.updateMany({
        where: { id: change.id, status: "PENDING" },
        data: {
          resolvedFulfillment: fulfillment,
          resolvedPaymentMethod: paymentMethod,
          status: decision,
          resolvedAt: new Date(),
        },
      });
      if (resolved.count !== 1) {
        throw new BadRequestException("This order change has already been answered");
      }
      if (decision === "ACCEPTED" && paymentMethod !== currentPaymentMethod) {
        await tx.orderRequestPaymentChange.create({
          data: {
            orderRequestId: request.id,
            customerAccountId: request.customerAccountId,
            previousMethod: currentPaymentMethod,
            nextMethod: paymentMethod!,
          },
        });
      }
      const next = await tx.orderRequest.update({
        where: { id: request.id },
        data: decision === "ACCEPTED"
          ? {
              agreedFulfillment: fulfillment,
              agreedPaymentMethod: paymentMethod!,
              ownerReadAt: null,
              status: "SENT",
            }
          : { ownerReadAt: null, status: "SENT" },
        include: { items: true, termChanges: { orderBy: { createdAt: "desc" }, take: 10 } },
      });
      await tx.customerOrderNotice.updateMany({
        where: { orderRequestId: request.id, actionRequired: true, actionResolvedAt: null },
        data: { actionResolvedAt: new Date() },
      });
      await tx.activityEvent.create({
        data: {
          businessId: request.businessId,
          type: "REQUEST_PAYMENT_UPDATED",
          title: decision === "ACCEPTED"
            ? `Customer approved updated choices for ${request.referenceCode}`
            : `Customer kept original choices for ${request.referenceCode}`,
          metadata: { decision, orderRequestId: request.id, fulfillment, paymentMethod },
        },
      });
      return next;
    });
    return updated;
  }

  async convertRequest(
    auth: OwnerAuthContext,
    requestId: string,
    dto: ConfirmOrderRequestDto,
    idempotencyKey?: string,
  ) {
    try {
      const converted = await this.prisma.$transaction(
        async (tx) => {
          const request = await tx.orderRequest.findFirst({
            where: { id: requestId, businessId: auth.businessId },
            include: {
              items: true,
              convertedSale: {
                include: { receipt: true, delivery: true },
              },
            },
          });
          if (!request) throw new NotFoundException("Request not found");
          if (request.convertedSale) return { sale: request.convertedSale };
          if (request.status === "CANCELED") {
            throw new BadRequestException("Canceled requests cannot be converted");
          }
          if (request.status === "NEEDS_CHANGES") {
            throw new BadRequestException("Wait for the customer to approve the requested order change");
          }
          const confirmedFulfillment = request.agreedFulfillment ?? request.fulfillment;
          const confirmedPaymentMethod = request.agreedPaymentMethod ?? request.requestedPaymentMethod;
          if (dto.fulfillment && dto.fulfillment !== confirmedFulfillment) {
            throw new BadRequestException("Request a customer-approved collection change before confirming this order");
          }
          if (dto.paymentMethod && dto.paymentMethod !== confirmedPaymentMethod) {
            throw new BadRequestException("Request a customer-approved payment change before confirming this order");
          }
          const deliveryFee = confirmedFulfillment === "DELIVERY" ? dto.deliveryFee ?? request.quotedDeliveryFee?.toString() : undefined;
          const noCharge = noChargeForRequest(confirmedFulfillment, deliveryFee, request.items.every(item => Number(item.unitPrice) === 0));
          if (!confirmedPaymentMethod && !noCharge) {
            throw new BadRequestException("Ask the customer to choose a payment method before confirming this order");
          }

          let customer = await tx.customer.findFirst({
            where: {
              businessId: auth.businessId,
              OR: [
                { phone: request.customerPhone },
                ...(request.customerAccountId
                  ? [{ accountId: request.customerAccountId }]
                  : []),
              ],
            },
          });
          if (!customer) {
            const publicAccess = createOpaqueToken();
            customer = await tx.customer.create({
              data: {
                businessId: auth.businessId,
                accountId: request.customerAccountId,
                name: request.customerName,
                phone: request.customerPhone,
                channel: channelToCustomerChannel(request.channel),
                publicTokenHash: publicAccess.tokenHash,
              },
            });
            await this.activity.record(
              {
                businessId: auth.businessId,
                actorId: auth.userId,
                customerId: customer.id,
                type: "CUSTOMER_ADDED",
                title: `Added ${customer.name} from request`,
              },
              tx,
            );
          }

          const converted = await this.sales.create(
            auth,
            {
              customerId: customer.id,
              sourceRequestId: request.id,
              amountPaid: dto.amountPaid,
              channel: "WEBSITE",
              deliveryFee,
              fulfillment: confirmedFulfillment,
              pickupLocationId: confirmedFulfillment === "PICKUP" ? dto.pickupLocationId : undefined,
              deliveryAddress: request.deliveryAddress ?? undefined,
              deliveryPlaceId: request.deliveryPlaceId ?? undefined,
              deliveryLatitude: request.deliveryLatitude ?? undefined,
              deliveryLongitude: request.deliveryLongitude ?? undefined,
              deliveryNotes: request.deliveryNotes ?? undefined,
              giftOccasion: request.giftOccasion ?? undefined,
              isGift: request.isGift,
              recipientName: request.recipientName ?? undefined,
              recipientPhone: request.recipientPhone ?? undefined,
              notes: dto.notes ?? request.note ?? undefined,
              paymentAccountId: dto.paymentAccountId,
              paymentAccountName: dto.paymentAccountName,
              paymentAccountNumber: dto.paymentAccountNumber,
              paymentBankName: dto.paymentBankName,
              paymentInstructions: dto.paymentInstructions,
              paymentMethod: confirmedPaymentMethod ?? undefined,
              items: request.items.map((item) => ({
                productId: item.productId ?? undefined,
                variantId: item.variantId ?? undefined,
                name: item.name,
                imageUrl: item.imageUrl ?? undefined,
                quantity: item.quantity,
                unitPrice: item.unitPrice.toString(),
              })),
            },
            idempotencyKey ?? `request:${request.id}`,
            tx,
          );
          await this.promotions.redeemForRequest(tx, request.id);
          if (request.customerAccountId) {
            await tx.customerOrderNotice.create({
              data: {
                customerAccountId: request.customerAccountId,
                orderRequestId: request.id,
                type: "ORDER_CONFIRMED",
                message: `${request.referenceCode} is confirmed. You can follow payment and delivery from Orders.`,
                dedupeKey: `${request.id}:confirmed:${converted.sale.id}`,
              },
            });
          }
          return converted;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 30_000,
        },
      );
      if (converted.sale.delivery?.id) {
        await this.messaging
          .enqueueDelivery(auth, converted.sale.delivery.id)
          .catch(() => undefined);
      }
      return converted;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        ["P2002", "P2034"].includes(error.code)
      ) {
        const request = await this.prisma.orderRequest.findFirst({
          where: { id: requestId, businessId: auth.businessId },
          include: {
            convertedSale: {
              include: { receipt: true, delivery: true },
            },
          },
        });
        if (request?.convertedSale) {
          if (request.convertedSale.delivery?.id) {
            await this.messaging
              .enqueueDelivery(auth, request.convertedSale.delivery.id)
              .catch(() => undefined);
          }
          return { sale: request.convertedSale };
        }
      }
      throw error;
    }
  }

  async wishlist(customerAccountId: string, businessSlug: string) {
    return this.prisma.wishlistItem.findMany({
      where: {
        customerAccountId,
        business: { slug: businessSlug },
      },
      include: { product: { include: publicProductInclude } },
      orderBy: { createdAt: "desc" },
    });
  }

  async addWishlist(
    customerAccountId: string,
    businessSlug: string,
    productId: string,
  ) {
    const product = await this.publicProduct(businessSlug, productId);
    const data = { customerAccountId, businessId: product.businessId, productId };
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.wishlistItem.createMany({ data, skipDuplicates: true });
      if (count) {
        await tx.commerceEvent.create({ data: {
          ...data,
          type: "PRODUCT_WISHLISTED",
          metadata: { restockInterest: isProductSoldOut(product) },
        } });
      }
      return tx.wishlistItem.findUniqueOrThrow({
        where: { customerAccountId_productId: { customerAccountId, productId } },
      });
    });
  }

  async removeWishlist(
    customerAccountId: string,
    businessSlug: string,
    productId: string,
  ) {
    await this.publicProduct(businessSlug, productId);
    await this.prisma.wishlistItem.deleteMany({
      where: { customerAccountId, productId },
    });
  }

  async interest(
    customerAccountId: string,
    businessSlug: string,
    dto: ProductInterestDto,
  ) {
    const product = await this.publicProduct(businessSlug, dto.productId);
    const interest = await this.prisma.productInterest.upsert({
      where: {
        customerAccountId_productId_type: {
          customerAccountId,
          productId: dto.productId,
          type: dto.type,
        },
      },
      create: {
        customerAccountId,
        businessId: product.businessId,
        productId: dto.productId,
        type: dto.type,
      },
      update: {},
    });
    await this.prisma.commerceEvent.create({
      data: {
        businessId: product.businessId,
        customerAccountId,
        productId: dto.productId,
        type:
          dto.type === "RESTOCK"
            ? "RESTOCK_INTERESTED"
            : "PRODUCT_WISHLISTED",
      },
    });
    return interest;
  }

  visitorHash(value: string) {
    return hashPrivateValue(
      `${new Date().toISOString().slice(0, 10)}:${value}`,
      this.config.get("SESSION_HASH_SECRET", ""),
    );
  }

  private async publicProduct(businessSlug: string, productId: string) {
    await this.businesses.reconcileScheduledLaunchBySlug(businessSlug);
    const product = await this.prisma.product.findFirst({
      where: {
        id: productId,
        business: { slug: businessSlug, storeStatus: { in: ["OPEN", "PAUSED"] }, platformStatus: "ACTIVE" },
        status: "ACTIVE",
        visibility: "PUBLIC",
      },
      include: { variants: { select: { active: true, stockCount: true } } },
    });
    if (!product) throw new NotFoundException("Product not found");
    return product;
  }

  private async assertRequest(businessId: string, requestId: string) {
    const request = await this.prisma.orderRequest.findFirst({
      where: { id: requestId, businessId },
    });
    if (!request) throw new NotFoundException("Request not found");
    return request;
  }

  private async resolveCustomerAddress(
    customerAccountId: string | undefined,
    addressId: string,
  ) {
    if (!customerAccountId) {
      throw new BadRequestException("Sign in before using a saved address");
    }
    const address = await this.prisma.customerAddress.findFirst({
      where: { id: addressId, customerAccountId },
    });
    if (!address) throw new BadRequestException("Saved address is not available");
    return address;
  }

  private async recordCommerceEvent(
    businessId: string,
    type: "SHOP_VIEWED" | "PRODUCT_VIEWED",
    visitor?: string,
    productId?: string,
    query?: DiscoveryQuery,
  ) {
    const attribution = toDiscoveryAttribution(query);
    if (visitor) {
      const recent = await this.prisma.commerceEvent.findFirst({
        where: {
          businessId,
          type,
          visitorHash: visitor,
          productId,
          createdAt: { gte: new Date(Date.now() - 30 * 60 * 1000) },
        },
      });
      if (recent) {
        if (attribution && !discoverySource(recent.metadata)) {
          await this.prisma.commerceEvent.update({
            where: { id: recent.id },
            data: { metadata: { attribution } },
          });
        }
        return;
      }
    }
    await this.prisma.commerceEvent.create({
      data: {
        businessId,
        type,
        visitorHash: visitor,
        productId,
        metadata: attribution ? { attribution } : undefined,
      },
    });
  }
}

export function assertProductsLaunched(
  products: Array<{ launchAt?: Date | null; name: string }>,
  now = new Date(),
) {
  const upcoming = products.find(
    (product) => product.launchAt && product.launchAt.getTime() > now.getTime(),
  );
  if (!upcoming?.launchAt) return;
  throw new BadRequestException(`${upcoming.name} has not launched yet`);
}

async function timed<T>(
  name: string,
  work: () => Promise<T>,
  timing?: PerformanceTimingRecorder,
) {
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    timing?.(name, performance.now() - startedAt);
  }
}

function sanitizeBusiness(business: Record<string, unknown>) {
  const source = business as {
    id: string;
    name: string;
    slug: string;
    publicCardId: string;
    category?: string | null;
    description?: string | null;
    location?: string | null;
    storeStatus: string;
    launchAt?: Date | null;
    launchTimezone?: string | null;
    launchTemplate?: string;
    launchMessage?: string | null;
    launchShareVersion?: number;
    launchedAt?: Date | null;
    logoAsset?: { secureUrl?: string } | null;
    coverAsset?: { secureUrl?: string } | null;
    contacts?: Array<{
      platform: string;
      value: string;
      label?: string | null;
      isPrimary: boolean;
      sortOrder: number;
    }>;
    preferences?: {
      theme?: string;
      shelfMode?: string;
      showRecommended?: boolean;
      showLatest?: boolean;
      featuredCollectionIds?: string[];
      tickerItems?: string[];
      bioAnnouncement?: string | null;
      bioFeaturedProductIds?: string[];
      bioHiddenSections?: string[];
      bioPreviewImage?: string;
      feedbackResponseTime?: string;
      allowedPaymentMethods?: string[];
      defaultPaymentMethod?: string | null;
      allowedFulfillmentMethods?: string[];
      deliveryAreas?: string[];
      deliveryStates?: string[];
      deliveryCountries?: string[];
      collectionOrder?: string[];
    } | null;
    launchProduct?: {
      id: string;
      slug: string;
      name: string;
      description?: string | null;
      price: unknown;
      currency: string;
      category?: string | null;
      status: string;
      visibility: string;
      stockCount?: number | null;
      images?: unknown[];
    } | null;
  };
  const teaser =
    source.launchProduct?.status === "ACTIVE" &&
    source.launchProduct.visibility === "PUBLIC"
      ? {
          id: source.launchProduct.id,
          slug: source.launchProduct.slug,
          name: source.launchProduct.name,
          description: source.launchProduct.description,
          price: source.launchProduct.price,
          currency: source.launchProduct.currency,
          category: source.launchProduct.category,
          stockCount: source.launchProduct.stockCount,
          images: source.launchProduct.images,
        }
      : null;
  return {
    id: source.id,
    name: source.name,
    slug: source.slug,
    publicCardId: source.publicCardId,
    category: source.category,
    description: source.description,
    location: source.location,
    storeStatus: source.storeStatus,
    logoAsset: source.logoAsset?.secureUrl
      ? { secureUrl: source.logoAsset.secureUrl }
      : null,
    coverAsset: source.coverAsset?.secureUrl
      ? { secureUrl: source.coverAsset.secureUrl }
      : null,
    contacts: source.contacts ?? [],
    preferences: source.preferences
      ? {
          theme: source.preferences.theme,
          shelfMode: source.preferences.shelfMode,
          showRecommended: source.preferences.showRecommended,
          showLatest: source.preferences.showLatest,
          featuredCollectionIds: source.preferences.featuredCollectionIds,
          tickerItems: source.preferences.tickerItems,
          bioAnnouncement: source.preferences.bioAnnouncement ?? null,
          bioFeaturedProductIds: source.preferences.bioFeaturedProductIds ?? [],
          bioHiddenSections: source.preferences.bioHiddenSections ?? [],
          bioPreviewImage: source.preferences.bioPreviewImage ?? "COVER",
          feedbackResponseTime: source.preferences.feedbackResponseTime,
          allowedPaymentMethods: source.preferences.allowedPaymentMethods,
          defaultPaymentMethod: source.preferences.defaultPaymentMethod,
          allowedFulfillmentMethods: source.preferences.allowedFulfillmentMethods,
          deliveryAreas: source.preferences.deliveryAreas,
          deliveryStates: source.preferences.deliveryStates,
          deliveryCountries: source.preferences.deliveryCountries,
          collectionOrder: source.preferences.collectionOrder,
        }
      : null,
    launchAt: source.launchAt,
    launchTimezone: source.launchTimezone,
    launchTemplate: source.launchTemplate,
    launchMessage: source.launchMessage,
    launchShareVersion: source.launchShareVersion,
    launchedAt: source.launchedAt,
    launchDue:
      source.storeStatus === "SCHEDULED" &&
      Boolean(source.launchAt && source.launchAt.getTime() <= Date.now()),
    launchProduct: teaser,
  };
}

function channelToCustomerChannel(channel: string) {
  const mapping: Record<string, CustomerChannel> = {
    WHATSAPP: "WHATSAPP",
    INSTAGRAM: "INSTAGRAM",
    FACEBOOK: "FACEBOOK",
    TIKTOK: "TIKTOK",
    SNAPCHAT: "SNAPCHAT",
    WALK_IN: "WALK_IN",
    REFERRAL: "REFERRAL",
    WEBSITE: "WEBSITE",
    OTHER: "OTHER",
  };
  return mapping[channel] ?? "OTHER";
}

function publicStorefrontStories(
  stories?: Array<Prisma.StorefrontStoryGetPayload<{ include: typeof publicStorefrontStoryInclude }>>,
) {
  return (stories ?? []).reduce<Array<Record<string, unknown>>>((result, story) => {
    const visible = (story.kind === "PRODUCT" && Boolean(story.product?.images.length))
      || (story.kind === "COLLECTION" && Boolean(story.collection?.products.length))
      || (story.kind === "SHOWCASE" && Boolean(story.showcase?.asset))
      || (story.kind === "EVENT" && (!story.asset || publicAsset(story.asset)));
    if (!visible) return result;
    result.push({
      asset: story.asset ? { height: story.asset.height, id: story.asset.id, secureUrl: story.asset.secureUrl, width: story.asset.width } : null,
      caption: story.caption,
      collection: story.kind === "COLLECTION" ? story.collection : null,
      endsAt: story.endsAt,
      id: story.id,
      kind: story.kind,
      linkUrl: story.linkUrl,
      product: story.kind === "PRODUCT" ? story.product : null,
      showcase: story.kind === "SHOWCASE" ? story.showcase : null,
      sortOrder: story.sortOrder,
      startsAt: story.startsAt,
      title: story.title,
    });
    return result;
  }, []);
}

function publicAsset(asset: { contentRating: string; moderationStatus: string; qualityStatus: string; status: string }) {
  return asset.status === "ACTIVE"
    && asset.qualityStatus !== "FAIL"
    && ["AUTO_APPROVED", "MANUALLY_APPROVED"].includes(asset.moderationStatus)
    && asset.contentRating === "GENERAL";
}


function customerNoticeData(input: {
  customerAccountId: string;
  newStatus: "SENT" | "ACCEPTED" | "NEEDS_CHANGES" | "CONVERTED" | "CANCELED";
  orderRequestId: string;
  previousStatus: string;
  referenceCode: string;
  updatedAt: Date;
}) {
  const details = input.newStatus === "ACCEPTED"
    ? { type: "REQUEST_ACCEPTED" as const, message: `${input.referenceCode} was accepted by the shop.`, actionRequired: false }
    : input.newStatus === "NEEDS_CHANGES"
      ? { type: "REQUEST_NEEDS_CHANGES" as const, message: `${input.referenceCode} needs your attention before the shop can continue.`, actionRequired: true }
      : input.newStatus === "CANCELED"
        ? { type: "REQUEST_CANCELED" as const, message: `${input.referenceCode} was canceled. Open the order for details.`, actionRequired: false }
        : { type: "ORDER_CONFIRMED" as const, message: `${input.referenceCode} was updated.`, actionRequired: false };
  return {
    customerAccountId: input.customerAccountId,
    orderRequestId: input.orderRequestId,
    ...details,
    dedupeKey: `${input.orderRequestId}:${input.previousStatus}:${input.newStatus}:${input.updatedAt.toISOString()}`,
  };
}

function cancellationReasonLabel(code: string) {
  return {
    CANNOT_FULFILL: "The shop cannot complete this request right now",
    NO_STOCK: "One or more requested items are out of stock",
    OUTSIDE_DELIVERY_AREA: "The delivery address is outside the shop's current delivery area",
    STORE_CLOSED: "The shop is temporarily unable to accept this order",
  }[code] || "The shop could not complete this request";
}
