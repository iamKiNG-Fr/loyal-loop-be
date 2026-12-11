import { rentalTermsKey, quoteRental, rentalUnit, rentalPeriod, rentalAvailability } from "../../common/rental";
import { validateGiftRecipient } from "../../common/gift-recipient";
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createOpaqueToken, createReference } from "../../common/crypto.util";
import { noChargeForRequest, quoteDeliveryFee, assessDeliveryCoverage, customerFulfillmentMethods } from "../../common/delivery-eligibility";
import type { CustomerAuthContext } from "../../common/request-context";
import { Prisma } from "../../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { PromotionsService } from "../promotions/promotions.service";
import { MessagingService } from "../messaging/messaging.service";
import {
  AddCartItemDto,
  SubmitCartDto,
  UpdateCartGroupDto,
  UpdateCartItemDto,
} from "./dto/cart.dto";

const cartInclude = {
  groups: {
    include: {
      business: { select: { id: true, name: true, slug: true, platformStatus: true, preferences: true } },
      customerAddress: true,
      sourceShowcase: { include: { hotspots: { select: { productId: true } } } },
    },
    orderBy: { createdAt: "asc" as const },
  },
  items: {
    include: {
      business: { select: { id: true, name: true, slug: true, storeStatus: true, platformStatus: true, preferences: true } },
      product: {
        include: {
          images: { include: { asset: true }, orderBy: { sortOrder: "asc" as const }, take: 1 },
          promotions: { where: { status: "ACTIVE" as const }, orderBy: { createdAt: "desc" as const } },
        },
      },
      variant: true,
    },
    orderBy: { createdAt: "asc" as const },
  },
};

type CartWithItems = Prisma.CustomerCartGetPayload<{ include: typeof cartInclude }>;

@Injectable()
export class CartsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly promotions: PromotionsService,
    private readonly messaging: MessagingService,
  ) {}

  async deviceCart(deviceKey: string) {
    return this.read(await this.getOrCreateDeviceCart(this.validDeviceKey(deviceKey)));
  }

  async accountCart(auth: CustomerAuthContext) {
    return this.read(await this.getOrCreateAccountCart(auth.customerAccountId));
  }

  async addDeviceItem(deviceKey: string, dto: AddCartItemDto) {
    const cart = await this.getOrCreateDeviceCart(this.validDeviceKey(deviceKey));
    await this.addItem(cart.id, dto);
    return this.deviceCart(deviceKey);
  }

  async addAccountItem(auth: CustomerAuthContext, dto: AddCartItemDto) {
    const cart = await this.getOrCreateAccountCart(auth.customerAccountId);
    await this.addItem(cart.id, dto);
    return this.accountCart(auth);
  }

  async addDeviceBundle(deviceKey: string, showcaseId: string) {
    const cart = await this.getOrCreateDeviceCart(this.validDeviceKey(deviceKey));
    await this.addBundle(cart.id, showcaseId);
    return this.deviceCart(deviceKey);
  }

  async addAccountBundle(auth: CustomerAuthContext, showcaseId: string) {
    const cart = await this.getOrCreateAccountCart(auth.customerAccountId);
    await this.addBundle(cart.id, showcaseId);
    return this.accountCart(auth);
  }

  async updateItem(cartId: string, itemId: string, quantity: number, dates?: UpdateCartItemDto) {
    const item = await this.prisma.customerCartItem.findFirst({
      where: { id: itemId, cartId },
      include: { product: true, business: { select: { preferences: true } } },
    });
    if (!item) throw new NotFoundException("Cart item not found");
    const bundleGroup = await this.prisma.customerCartGroup.findUnique({
      where: { cartId_businessId: { cartId, businessId: item.businessId } },
      include: { sourceShowcase: { include: { hotspots: { select: { productId: true } } } } },
    });
    if (quantity !== 1 && bundleGroup?.sourceShowcase?.hotspots.some((hotspot) => hotspot.productId === item.productId)) {
      throw new BadRequestException("Products inside a set stay at quantity one. Remove the set before changing them");
    }
    let rentalDates: { rentalStartAt?: Date; rentalEndAt?: Date; priceSnapshot?: string } = {};
    if (dates?.rentalStartAt !== undefined || dates?.rentalEndAt !== undefined) {
      const unit = rentalUnit(item.product.attributes);
      if (!unit) throw new BadRequestException("Only rentals need a start and return time");
      const terms = quoteRental(unit, item.product.price, dates.rentalStartAt ?? item.rentalStartAt, dates.rentalEndAt ?? item.rentalEndAt, item.business.preferences ?? {});
      if (new Date(terms.startAt) <= new Date()) throw new BadRequestException("Choose a rental start time in the future");
      rentalDates = { rentalStartAt: new Date(terms.startAt), rentalEndAt: new Date(terms.endAt), priceSnapshot: terms.unitPrice };
    }
    const changed = await this.prisma.customerCartItem.updateMany({
      where: { id: itemId, cartId },
      data: { quantity, ...rentalDates },
    });
    if (!changed.count) throw new NotFoundException("Cart item not found");
  }

  async removeItem(cartId: string, itemId: string) {
    await this.prisma.$transaction(async (tx) => {
      const item = await tx.customerCartItem.findFirst({
        where: { id: itemId, cartId },
        select: { businessId: true, productId: true },
      });
      if (!item) throw new NotFoundException("Cart item not found");
      const group = await tx.customerCartGroup.findUnique({
        where: { cartId_businessId: { cartId, businessId: item.businessId } },
        include: { sourceShowcase: { include: { hotspots: { select: { productId: true } } } } },
      });
      await tx.customerCartItem.delete({ where: { id: itemId } });
      const remaining = await tx.customerCartItem.count({
        where: { cartId, businessId: item.businessId },
      });
      if (!remaining) {
        await tx.customerCartGroup.deleteMany({
          where: { cartId, businessId: item.businessId },
        });
      }
      else if (group?.sourceShowcase?.hotspots.some((hotspot) => hotspot.productId === item.productId)) {
        await tx.customerCartGroup.update({
          where: { cartId_businessId: { cartId, businessId: item.businessId } },
          data: { sourceShowcaseId: null },
        });
      }
    });
  }

  async updateAccountItem(auth: CustomerAuthContext, itemId: string, quantity: number, dates?: UpdateCartItemDto) {
    const cart = await this.getOrCreateAccountCart(auth.customerAccountId);
    await this.updateItem(cart.id, itemId, quantity, dates);
    return this.accountCart(auth);
  }

  async removeAccountItem(auth: CustomerAuthContext, itemId: string) {
    const cart = await this.getOrCreateAccountCart(auth.customerAccountId);
    await this.removeItem(cart.id, itemId);
    return this.accountCart(auth);
  }

  async updateDeviceItem(deviceKey: string, itemId: string, quantity: number, dates?: UpdateCartItemDto) {
    const cart = await this.getOrCreateDeviceCart(this.validDeviceKey(deviceKey));
    await this.updateItem(cart.id, itemId, quantity, dates);
    return this.deviceCart(deviceKey);
  }

  async removeDeviceItem(deviceKey: string, itemId: string) {
    const cart = await this.getOrCreateDeviceCart(this.validDeviceKey(deviceKey));
    await this.removeItem(cart.id, itemId);
    return this.deviceCart(deviceKey);
  }

  async updateGroup(auth: CustomerAuthContext, businessId: string, dto: UpdateCartGroupDto) {
    const cart = await this.getOrCreateAccountCart(auth.customerAccountId);
    const hasItems = await this.prisma.customerCartItem.count({ where: { cartId: cart.id, businessId } });
    if (!hasItems) throw new NotFoundException("Shop cart group not found");
    if (dto.customerAddressId) {
      const address = await this.prisma.customerAddress.findFirst({
        where: { id: dto.customerAddressId, customerAccountId: auth.customerAccountId },
      });
      if (!address) throw new BadRequestException("Saved address is not available");
    }
    const preferences = await this.prisma.businessPreferences.findUnique({ where: { businessId } });
    if (dto.paymentPreference && preferences && !preferences.allowedPaymentMethods.includes(dto.paymentPreference)) {
      throw new BadRequestException("That payment method is not accepted by this shop");
    }
    if (dto.fulfillment && preferences && !customerFulfillmentMethods(preferences.allowedFulfillmentMethods).includes(dto.fulfillment)) {
      throw new BadRequestException("That collection method is not offered by this shop");
    }
    if (dto.pickupMethod === "SHOP_DELIVERY") {
      throw new BadRequestException("Choose personal pickup or your own rider for a pickup order");
    }
    if (dto.pickupMethod && dto.fulfillment && dto.fulfillment !== "PICKUP") {
      throw new BadRequestException("A pickup collector can only be selected for pickup");
    }
    const pickupMethod = dto.fulfillment
      ? dto.fulfillment === "PICKUP"
        ? dto.pickupMethod ?? "CUSTOMER_PICKUP"
        : null
      : dto.pickupMethod;
    await this.prisma.customerCartGroup.upsert({
      where: { cartId_businessId: { cartId: cart.id, businessId } },
      create: { cartId: cart.id, businessId, ...dto, pickupMethod, note: dto.note?.trim() },
      update: { ...dto, pickupMethod, note: dto.note?.trim() },
    });
    return this.accountCart(auth);
  }

  async merge(auth: CustomerAuthContext, deviceKey: string) {
    const key = this.validDeviceKey(deviceKey);
    const accountCart = await this.getOrCreateAccountCart(auth.customerAccountId);
    const deviceCart = await this.prisma.customerCart.findUnique({
      where: { deviceKey_status: { deviceKey: key, status: "ACTIVE" } },
      include: { items: true, groups: true },
    });
    if (!deviceCart || deviceCart.id === accountCart.id) return this.accountCart(auth);
    await this.prisma.$transaction(async (tx) => {
      for (const item of deviceCart.items) {
        const existing = await tx.customerCartItem.findUnique({
          where: { cartId_productId_variantKey: { cartId: accountCart.id, productId: item.productId, variantKey: item.variantKey } },
        });
        if (existing && (item.rentalStartAt?.getTime() !== existing.rentalStartAt?.getTime() || item.rentalEndAt?.getTime() !== existing.rentalEndAt?.getTime())) {
          throw new BadRequestException("This rental has different dates in your saved bag. Review the saved bag before merging");
        }
        await tx.customerCartItem.upsert({
          where: {
            cartId_productId_variantKey: {
              cartId: accountCart.id,
              productId: item.productId,
              variantKey: item.variantKey,
            },
          },
          create: {
            cartId: accountCart.id,
            businessId: item.businessId,
            productId: item.productId,
            variantId: item.variantId,
            variantKey: item.variantKey,
            quantity: Math.min(item.quantity, 100),
            rentalStartAt: item.rentalStartAt,
            rentalEndAt: item.rentalEndAt,
            priceSnapshot: item.priceSnapshot,
            stockSnapshot: item.stockSnapshot,
          },
          update: { quantity: Math.min((existing?.quantity ?? 0) + item.quantity, 100) },
        });
      }
      for (const group of deviceCart.groups) {
        await tx.customerCartGroup.upsert({
          where: { cartId_businessId: { cartId: accountCart.id, businessId: group.businessId } },
          create: {
            cartId: accountCart.id,
            businessId: group.businessId,
            fulfillment: group.fulfillment,
            pickupMethod: group.pickupMethod,
            note: group.note,
            paymentPreference: group.paymentPreference,
            giftOccasion: group.giftOccasion,
            isGift: group.isGift,
            recipientName: group.recipientName,
            recipientPhone: group.recipientPhone,
            whatsappUpdatesConsent: group.whatsappUpdatesConsent,
            sourceShowcaseId: group.sourceShowcaseId,
          },
          update: {},
        });
      }
      await tx.customerCart.update({ where: { id: deviceCart.id }, data: { status: "ABANDONED" } });
    });
    return this.accountCart(auth);
  }

  async submit(auth: CustomerAuthContext, dto: SubmitCartDto) {
    const cart = await this.getOrCreateAccountCart(auth.customerAccountId);
    const account = await this.prisma.customerAccount.findUniqueOrThrow({ where: { id: auth.customerAccountId } });
    const hydrated = await this.read(cart);
    const requestedIds = dto.businessIds?.length ? dto.businessIds : hydrated.groups.map((group) => group.business.id);
    const selected = new Set(requestedIds);
    const results: Array<Record<string, unknown>> = [];

    for (const businessId of requestedIds.filter((id) => !hydrated.groups.some((group) => group.business.id === id))) {
      const existing = await this.prisma.orderRequest.findFirst({
        where: { customerAccountId: auth.customerAccountId, clientIdempotencyKey: `${dto.idempotencyKey}:${businessId}` },
        include: { items: true },
      });
      if (existing) results.push({ businessId, ok: true, request: existing, replayed: true });
    }

    const reviewedPrices = new Map(dto.reviewedItemPrices?.map(line => [line.itemId, line.price]));
    for (const group of hydrated.groups.filter((entry) => selected.has(entry.business.id))) {
      const groupItems = hydrated.items.filter((item) => item.business.id === group.business.id);
      const groupKey = `${dto.idempotencyKey}:${group.business.id}`;
      try {
        if (!groupItems.length) continue;
        const unavailable = groupItems.filter((item) => !item.available);
        if (unavailable.length) {
          const details = unavailable.map((item) => {
            const label = `${item.product.name}${item.variant?.name ? ` (${item.variant.name})` : ""}`;
            if (item.rentalError) return `${label}: ${item.rentalError}`;
            if (item.currentStock === 0) return `${label} is out of stock`;
            if (item.currentStock !== null && item.currentStock < item.quantity) return `${label} has only ${item.currentStock} available`;
            return `${label} is no longer available`;
          });
          throw new BadRequestException(`${details.join("; ")}. Remove or adjust the item before sending`);
        }
        if (!dto.confirmedChanges && groupItems.some((item) => item.priceChanged || item.stockChanged)) {
          throw new BadRequestException("Confirm the latest price and availability before sending");
        }
        if (!customerFulfillmentMethods(group.business.preferences?.allowedFulfillmentMethods).includes(group.fulfillment)) {
          throw new BadRequestException("Choose a collection method currently offered by this shop");
        }
        const existing = await this.prisma.orderRequest.findFirst({
          where: { customerAccountId: auth.customerAccountId, clientIdempotencyKey: groupKey },
          include: { items: true },
        });
        if (existing) {
          results.push({ businessId: group.business.id, ok: true, request: existing, replayed: true });
          continue;
        }
        const address = group.customerAddressId
          ? await this.prisma.customerAddress.findFirst({ where: { id: group.customerAddressId, customerAccountId: auth.customerAccountId } })
          : null;
        if (group.fulfillment === "DELIVERY" && !address) throw new BadRequestException("Choose a saved delivery address");
        const coverage = group.fulfillment === "DELIVERY" && address
          ? assessDeliveryCoverage({
              address: address.address,
              administrativeArea1: address.administrativeArea1,
              countryCode: address.countryCode,
              deliveryAreas: group.business.preferences?.deliveryAreas,
              deliveryCountries: group.business.preferences?.deliveryCountries,
              deliveryStates: group.business.preferences?.deliveryStates,
            })
          : { administrativeArea1: undefined, status: "NOT_APPLICABLE" as const };
        if (coverage.status === "OUTSIDE_AREA") {
          const areas = group.business.preferences?.deliveryStates.length
            ? group.business.preferences.deliveryStates
            : group.business.preferences?.deliveryAreas ?? [];
          throw new BadRequestException(`${group.business.name} currently delivers to ${areas.join(", ")}`);
        }
        const quotedDeliveryFee = quoteDeliveryFee(group.fulfillment, group.business.preferences, address);
        const reviewed = dto.reviewedDeliveryFees?.find(entry => entry.businessId === group.businessId);
        if (dto.reviewedDeliveryFees && reviewed?.fee !== quotedDeliveryFee) {
          throw new BadRequestException(`${group.business.name} updated delivery pricing. Check the latest total and send again.`);
        }
        if (group.isGift && (group.fulfillment !== "DELIVERY" || !group.recipientName?.trim() || !group.recipientPhone?.trim())) {
          throw new BadRequestException("Gift delivery needs the recipient name and phone");
        }
        validateGiftRecipient(group);
        if (group.whatsappUpdatesConsent) {
          await Promise.all([
            this.messaging.grantPhoneConsent(account.phone, "DELIVERY", "order-request", auth.customerAccountId),
            this.messaging.grantPhoneConsent(account.phone, "RECEIPT", "order-request", auth.customerAccountId),
          ]);
        }
        const token = createOpaqueToken();
        const request = await this.prisma.$transaction(async (tx) => {
          const customerKey = `account:${auth.customerAccountId}`;
          const quotedItems = [];
          for (const item of groupItems) {
            const unit = rentalUnit(item.product.attributes);
            const rental = unit ? quoteRental(unit, item.product.price, item.rentalStartAt, item.rentalEndAt, group.business.preferences ?? {}) : undefined;
            if (rental && !dto.acceptedRentalTerms?.includes(rentalTermsKey(item.productId, item.quantity, rental))) {
              throw new BadRequestException("Review and agree to the current rental policy before sending.");
            }
            const quote = rental
              ? { unitPrice: new Prisma.Decimal(rental.unitPrice), originalUnitPrice: new Prisma.Decimal(rental.unitPrice), promotionId: undefined, promotionSnapshot: undefined }
              : await this.promotions.quote(tx, { businessId: group.business.id, customerKey, productId: item.productId, quantity: item.quantity, variantId: item.variantId });
            quotedItems.push({ item, quote, rental });
          }
          const bundleProductIds = new Set(group.sourceShowcase?.commerceMode === "BUNDLE"
            ? group.sourceShowcase.hotspots.map((hotspot) => hotspot.productId)
            : []);
          if (bundleProductIds.size) {
            const bundleItems = quotedItems.filter(({ item }) => bundleProductIds.has(item.productId));
            if (bundleItems.length !== bundleProductIds.size || bundleItems.some(({ item }) => item.quantity !== 1)) {
              throw new BadRequestException("This set changed in your bag. Remove it and add the current set again");
            }
          }
          const bundlePrices = group.sourceShowcase?.bundlePrice && bundleProductIds.size
            ? allocateBundlePrices(group.sourceShowcase.bundlePrice, quotedItems.filter(({ item }) => bundleProductIds.has(item.productId)))
            : new Map<string, Prisma.Decimal>();
          for (const { item, quote } of quotedItems) {
            if (bundlePrices.has(item.productId)) continue;
            const reviewed = reviewedPrices.get(item.id);
            if ((dto.reviewedItemPrices && reviewed === undefined) || !quote.unitPrice.equals(reviewed ?? item.currentPrice)) {
              throw new BadRequestException("The item price or offer changed. Review your updated bag before sending.");
            }
          }
          const itemsAreFree = quotedItems.every(({ item, quote }) => (bundlePrices.get(item.productId) ?? quote.unitPrice).isZero());
          const noCharge = noChargeForRequest(group.fulfillment, quotedDeliveryFee, itemsAreFree);
          if (!noCharge && !group.paymentPreference) throw new BadRequestException("Choose how you want to pay before sending this request");
          if (!noCharge && group.paymentPreference && group.business.preferences && !group.business.preferences.allowedPaymentMethods.includes(group.paymentPreference)) {
            throw new BadRequestException("The selected payment method is no longer accepted");
          }
          const created = await tx.orderRequest.create({
            data: {
              businessId: group.business.id,
              customerAccountId: auth.customerAccountId,
              clientIdempotencyKey: groupKey,
              referenceCode: createReference("REQ"),
              tokenHash: token.tokenHash,
              customerName: account.name?.trim() || "Loyal Loop customer",
              customerPhone: account.phone,
              sourceShowcaseId: group.sourceShowcase?.id,
              channel: "OTHER",
              fulfillment: group.fulfillment,
              pickupMethod: group.fulfillment === "PICKUP"
                ? group.pickupMethod ?? "CUSTOMER_PICKUP"
                : undefined,
              customerAddressId: address?.id,
              quotedDeliveryFee,
              deliveryAddress: address?.address,
              deliveryPlaceId: address?.googlePlaceId,
              deliveryLatitude: address?.latitude,
               deliveryLongitude: address?.longitude,
               deliveryCountryCode: address?.countryCode,
               deliveryAdministrativeArea1: coverage.administrativeArea1 ?? address?.administrativeArea1,
               deliveryLocality: address?.locality,
               deliveryEligibility: coverage.status === "OUTSIDE_AREA" ? "NEEDS_REVIEW" : coverage.status,
              deliveryNotes: address?.deliveryNotes,
              note: group.note,
              requestedPaymentMethod: noCharge ? null : group.paymentPreference,
              giftOccasion: group.isGift ? group.giftOccasion?.trim() : undefined,
              isGift: group.isGift,
              recipientName: group.isGift ? group.recipientName?.trim() : undefined,
              recipientPhone: group.isGift ? group.recipientPhone?.trim() : undefined,
              items: {
                create: quotedItems.map(({ item, quote, rental }) => {
                  const bundleUnitPrice = bundlePrices.get(item.productId);
                  const unitPrice = bundleUnitPrice ?? quote.unitPrice;
                  return ({
                  rental: rental ? { ...rental, acceptedAt: new Date().toISOString() } : undefined,
                  productId: item.productId,
                  variantId: item.variantId,
                  variantName: item.variant?.name,
                  variantSnapshot: item.variant
                    ? { name: item.variant.name, optionValues: item.variant.optionValues, sku: item.variant.sku }
                    : undefined,
                  name: item.product.name,
                  imageUrl: item.product.images[0]?.asset.secureUrl,
                  quantity: item.quantity,
                  originalUnitPrice: bundleUnitPrice ? quote.originalUnitPrice : quote.promotionId ? quote.originalUnitPrice : undefined,
                  promotionId: bundleUnitPrice ? undefined : quote.promotionId,
                  promotionSnapshot: bundleUnitPrice ? { type: "SHOWCASE_SET", showcaseId: group.sourceShowcase?.id, title: group.sourceShowcase?.title } : quote.promotionSnapshot,
                  unitPrice,
                  total: unitPrice.mul(item.quantity),
                })}),
              },
              events: { create: { businessId: group.business.id, customerAccountId: auth.customerAccountId, type: "REQUEST_SUBMITTED" } },
            },
            include: { items: true },
          });
          for (const { item, quote } of quotedItems) {
            if (bundleProductIds.has(item.productId)) continue;
            await this.promotions.reserve(tx, { customerAccountId: auth.customerAccountId, customerKey, orderRequestId: created.id, quantity: item.quantity, quote });
          }
          await tx.customerCartItem.deleteMany({ where: { cartId: cart.id, businessId: group.business.id } });
          await tx.customerCartGroup.deleteMany({ where: { cartId: cart.id, businessId: group.business.id } });
          return created;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        await this.messaging.enqueueOrderRequestStatus(request.id, token.token).catch(() => undefined);
        results.push({ businessId: group.business.id, ok: true, request, token: token.token });
      } catch (error) {
        results.push({ businessId: group.business.id, ok: false, error: error instanceof Error ? error.message : "Request failed" });
      }
    }
    return { results, cart: await this.accountCart(auth) };
  }

  private async addItem(cartId: string, dto: AddCartItemDto) {
    const product = await this.prisma.product.findFirst({
      where: {
        id: dto.productId,
        status: "ACTIVE",
        visibility: "PUBLIC",
        business: { storeStatus: "OPEN", platformStatus: "ACTIVE" },
      },
      include: {
        business: { select: { preferences: true } },
        variants: { where: { active: true } },
        promotions: { where: { status: "ACTIVE" }, orderBy: { createdAt: "desc" } },
      },
    });
    if (!product) throw new NotFoundException("Product is unavailable");
    if (product.launchAt && product.launchAt.getTime() > Date.now()) {
      throw new BadRequestException(`${product.name} has not launched yet`);
    }
    const variant = dto.variantId
      ? product.variants.find((entry) => entry.id === dto.variantId)
      : product.variants.length === 1 ? product.variants[0] : undefined;
    if (dto.variantId && !variant) throw new BadRequestException("Product variant is unavailable");
    if (!dto.variantId && product.variants.length > 1) throw new BadRequestException("Choose a product variant");
    const price = rentalUnit(product.attributes) ? product.price : displayPromotionPrice(product, variant?.id, variant?.priceOverride ?? product.price).price;
    const stock = variant?.stockCount ?? product.stockCount;
    if (stock !== null && stock < dto.quantity) throw new BadRequestException("Requested quantity is not in stock");
    const variantKey = variant?.id ?? "default";
    const group = await this.prisma.customerCartGroup.findUnique({
      where: { cartId_businessId: { cartId, businessId: product.businessId } },
      include: { sourceShowcase: { include: { hotspots: { select: { productId: true } } } } },
    });
    if (group?.sourceShowcase?.hotspots.some((hotspot) => hotspot.productId === product.id)) {
      throw new BadRequestException("This product is already part of a set in your bag");
    }
    const existing = await this.prisma.customerCartItem.findUnique({
      where: { cartId_productId_variantKey: { cartId, productId: product.id, variantKey } },
    });
    const quantity = (existing?.quantity ?? 0) + dto.quantity;
    if (quantity > 100) throw new BadRequestException("Cart quantity cannot exceed 100");
    if (stock !== null && stock < quantity) throw new BadRequestException("Requested quantity is not in stock");
    await this.prisma.$transaction([
      this.prisma.customerCartItem.upsert({
        where: { cartId_productId_variantKey: { cartId, productId: product.id, variantKey } },
        create: {
          cartId,
          businessId: product.businessId,
          productId: product.id,
          variantId: variant?.id,
          variantKey,
          quantity: dto.quantity,
          priceSnapshot: price,
          stockSnapshot: stock,
        },
        update: { quantity },
      }),
      this.prisma.customerCartGroup.upsert({
        where: { cartId_businessId: { cartId, businessId: product.businessId } },
        create: {
          cartId,
          businessId: product.businessId,
          fulfillment: customerFulfillmentMethods(product.business.preferences?.allowedFulfillmentMethods)[0],
          pickupMethod: customerFulfillmentMethods(product.business.preferences?.allowedFulfillmentMethods)[0] === "PICKUP"
            ? "CUSTOMER_PICKUP"
            : undefined,
          paymentPreference: product.business.preferences?.defaultPaymentMethod
            ?? (product.business.preferences?.allowedPaymentMethods.length === 1
              ? product.business.preferences.allowedPaymentMethods[0]
              : undefined),
        },
        update: {},
      }),
    ]);
  }

  private async addBundle(cartId: string, showcaseId: string) {
    const showcase = await this.prisma.showcase.findFirst({
      where: {
        id: showcaseId,
        commerceMode: "BUNDLE",
        status: "PUBLISHED",
        business: { storeStatus: "OPEN", platformStatus: "ACTIVE" },
      },
      include: {
        business: { select: { preferences: true } },
        hotspots: {
          include: {
            product: {
              include: {
                promotions: { where: { status: "ACTIVE" }, orderBy: { createdAt: "desc" } },
                variants: { where: { active: true } },
              },
            },
          },
          orderBy: { sortOrder: "asc" },
        },
      },
    });
    if (showcase?.hotspots.some(({ product }) => rentalUnit(product.attributes))) throw new BadRequestException("Add rentals separately so you can choose their dates");
    if (!showcase?.bundlePrice || showcase.hotspots.length < 2) throw new NotFoundException("This set is unavailable");
    if (showcase.hotspots.some(({ product }) => product.status !== "ACTIVE" || product.visibility !== "PUBLIC" || product.stockCount === 0 || product.variants.length > 1 || product.variants[0]?.stockCount === 0)) {
      throw new BadRequestException("One or more products in this set are currently unavailable");
    }
    await this.prisma.$transaction(async (tx) => {
      const currentGroup = await tx.customerCartGroup.findUnique({
        where: { cartId_businessId: { cartId, businessId: showcase.businessId } },
      });
      if (currentGroup?.sourceShowcaseId && currentGroup.sourceShowcaseId !== showcase.id) {
        throw new BadRequestException("Your bag already contains another set from this shop");
      }
      for (const { product } of showcase.hotspots) {
        const variant = product.variants[0];
        const variantKey = variant?.id ?? "default";
        const existing = await tx.customerCartItem.findUnique({
          where: { cartId_productId_variantKey: { cartId, productId: product.id, variantKey } },
        });
        if (existing && existing.quantity !== 1) throw new BadRequestException(`${product.name} already has a different quantity in your bag`);
        const price = displayPromotionPrice(product, variant?.id, variant?.priceOverride ?? product.price).price;
        await tx.customerCartItem.upsert({
          where: { cartId_productId_variantKey: { cartId, productId: product.id, variantKey } },
          create: {
            businessId: showcase.businessId,
            cartId,
            priceSnapshot: price,
            productId: product.id,
            quantity: 1,
            stockSnapshot: variant?.stockCount ?? product.stockCount,
            variantId: variant?.id,
            variantKey,
          },
          update: {},
        });
      }
      const fulfillment = customerFulfillmentMethods(showcase.business.preferences?.allowedFulfillmentMethods)[0];
      await tx.customerCartGroup.upsert({
        where: { cartId_businessId: { cartId, businessId: showcase.businessId } },
        create: {
          businessId: showcase.businessId,
          cartId,
          fulfillment,
          paymentPreference: showcase.business.preferences?.defaultPaymentMethod
            ?? (showcase.business.preferences?.allowedPaymentMethods.length === 1 ? showcase.business.preferences.allowedPaymentMethods[0] : undefined),
          pickupMethod: fulfillment === "PICKUP" ? "CUSTOMER_PICKUP" : undefined,
          sourceShowcaseId: showcase.id,
        },
        update: { sourceShowcaseId: showcase.id },
      });
    });
  }

  private async read(cart: { id: string }) {
    const full = await this.prisma.customerCart.findUniqueOrThrow({ where: { id: cart.id }, include: cartInclude });
    return cartPayload(full, this.prisma, this.promotions);
  }

  private getOrCreateAccountCart(customerAccountId: string) {
    return this.prisma.customerCart.upsert({
      where: { customerAccountId_status: { customerAccountId, status: "ACTIVE" } },
      create: { customerAccountId },
      update: {},
    });
  }

  private getOrCreateDeviceCart(deviceKey: string) {
    return this.prisma.customerCart.upsert({
      where: { deviceKey_status: { deviceKey, status: "ACTIVE" } },
      create: { deviceKey },
      update: {},
    });
  }

  private validDeviceKey(value: string) {
    const key = value?.trim();
    if (!key || key.length < 16 || key.length > 120 || !/^[a-zA-Z0-9_-]+$/.test(key)) {
      throw new BadRequestException("A valid cart device key is required");
    }
    return key;
  }
}

async function cartPayload(cart: CartWithItems, db: Prisma.TransactionClient, promotions: PromotionsService) {
  const items = await Promise.all(cart.items.map(async (item) => {
    let priced = displayPromotionPrice(item.product, item.variantId, item.variant?.priceOverride ?? item.product.price);
    const offer = priced.promotion;
    if (offer && !await promotions.canClaim(db, offer, item.quantity, cart.customerAccountId ? `account:${cart.customerAccountId}` : undefined)) {
      priced = { originalPrice: priced.originalPrice, price: priced.originalPrice, promotion: null };
    }
    const unit = rentalUnit(item.product.attributes);
    let rental: ReturnType<typeof quoteRental> | undefined;
    let rentalError: string | null = null;
    let currentStock = unit ? item.product.stockCount : item.variant?.stockCount ?? item.product.stockCount;
    if (unit) {
      try {
        rental = quoteRental(unit, item.product.price, item.rentalStartAt, item.rentalEndAt, item.business.preferences ?? {});
        const period = rentalPeriod(rental.startAt, rental.endAt);
        if (period.startAt <= new Date()) rentalError = "Choose a start time in the future";
        currentStock = await rentalAvailability(db, item.productId, currentStock ?? 0, period.startAt, period.endAt);
        if (currentStock < item.quantity) rentalError = `Only ${currentStock} available for these dates`;
      } catch (error) { rentalError = error instanceof BadRequestException ? error.message : "Rental availability could not be checked. Please try again."; }
    }
    const currentPrice = rental?.unitPrice ?? (unit ? item.product.price.toString() : priced.price.toString());
    const available = item.product.status === "ACTIVE"
      && !rentalError
      && item.product.visibility === "PUBLIC"
      && item.business.storeStatus === "OPEN"
      && item.business.platformStatus === "ACTIVE"
      && (!item.product.launchAt || item.product.launchAt.getTime() <= Date.now())
      && (currentStock === null || currentStock >= item.quantity);
    return {
      ...item,
      available,
      rental,
      rentalTermsKey: rental ? rentalTermsKey(item.productId, item.quantity, rental) : undefined,
      rentalUnit: unit,
      rentalRate: unit ? item.product.price.toString() : null,
      rentalError,
      currentPrice,
      originalPrice: !unit && priced.promotion ? priced.originalPrice.toString() : null,
      promotion: unit ? null : priced.promotion,
      currentStock,
      priceChanged: !new Prisma.Decimal(currentPrice).equals(item.priceSnapshot),
      stockChanged: currentStock !== item.stockSnapshot,
    };
  }));
  const groups = cart.groups
    .map((group) => ({
      ...group,
      quotedDeliveryFee: quoteDeliveryFee(group.fulfillment, group.business.preferences, group.customerAddress),
      items: items.filter((item) => item.businessId === group.businessId),
    }))
    .filter((group) => group.items.length > 0);
  return { id: cart.id, items, groups, status: cart.status, updatedAt: cart.updatedAt };
}

function displayPromotionPrice(
  product: { promotions: Array<{ endsAt: Date | null; id: string; name: string; claimLimit: number | null; perCustomerLimit: number; percentage: number | null; promotionalPrice: Prisma.Decimal | null; startsAt: Date | null; type: string; variantId: string | null }> },
  variantId: string | null | undefined,
  originalPrice: Prisma.Decimal,
) {
  const now = new Date();
  const promotion = (product.promotions || []).find((item) => (!item.variantId || item.variantId === variantId) && (!item.startsAt || item.startsAt <= now) && (!item.endsAt || item.endsAt > now));
  const price = !promotion ? originalPrice : promotion.type === "PERCENTAGE"
    ? originalPrice.mul(100 - (promotion.percentage ?? 0)).div(100).toDecimalPlaces(2)
    : promotion.promotionalPrice!;
  return { originalPrice, price, promotion: promotion ? { claimLimit: promotion.claimLimit, perCustomerLimit: promotion.perCustomerLimit, endsAt: promotion.endsAt, id: promotion.id, name: promotion.name, percentage: promotion.percentage, type: promotion.type } : null };
}

function allocateBundlePrices(
  bundlePrice: Prisma.Decimal,
  entries: Array<{ item: { productId: string }; quote: { unitPrice: Prisma.Decimal } }>,
) {
  const prices = new Map<string, Prisma.Decimal>();
  if (!entries.length) return prices;
  const totalCents = Math.max(1, Math.round(Number(bundlePrice) * 100));
  const weights = entries.map(({ quote }) => Math.max(0, Number(quote.unitPrice)));
  const weightTotal = weights.reduce((total, value) => total + value, 0);
  let allocated = 0;
  entries.forEach(({ item }, index) => {
    const cents = index === entries.length - 1
      ? totalCents - allocated
      : Math.max(0, Math.round(totalCents * (weightTotal ? weights[index]! / weightTotal : 1 / entries.length)));
    allocated += cents;
    prices.set(item.productId, new Prisma.Decimal(cents).div(100));
  });
  return prices;
}
