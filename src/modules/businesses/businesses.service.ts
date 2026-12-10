import { businessCurrency } from "../../common/business-currency";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createOpaqueToken, hashToken } from "../../common/crypto.util";
import { canonicalNigerianState } from "../../common/delivery-eligibility";
import { resolveCapabilities } from "../../common/auth/capabilities";
import type { OwnerAuthContext } from "../../common/request-context";
import { Prisma } from "../../generated/prisma/client";
import { OTP_PROVIDER, type OtpProvider } from "../customer-auth/otp-provider";
import { normalizeE164 } from "../messaging/twilio-whatsapp.provider";
import { PrismaService } from "../prisma/prisma.service";
import {
  AcceptBusinessInvitationDto,
  CreateBusinessInvitationDto,
} from "./dto/business-invitation.dto";
import {
  OpenShopDto,
  ScheduleShopLaunchDto,
} from "./dto/shop-launch.dto";
import {
  OwnerPledgeDto,
  ReplaceBusinessContactsDto,
  UpdateBusinessDto,
  UpdateBusinessPreferencesDto,
} from "./dto/update-business.dto";
import { UpdateMemberPermissionsDto } from "./dto/member-permission.dto";
import { SavePickupLocationDto } from "./dto/pickup-location.dto";
import { ReplaceStorefrontStoriesDto } from "./dto/storefront-story.dto";

@Injectable()
export class BusinessesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(OTP_PROVIDER) private readonly otpProvider: OtpProvider,
  ) {}

  async getCurrent(auth: OwnerAuthContext) {
    await this.reconcileScheduledLaunch(auth.businessId);
    const business = await this.prisma.business.findUniqueOrThrow({
      where: { id: auth.businessId },
      include: {
        coverAsset: true,
        logoAsset: true,
        launchProduct: {
          include: {
            images: {
              include: { asset: true },
              orderBy: { sortOrder: "asc" },
            },
          },
        },
        preferences: true,
        contacts: { orderBy: { sortOrder: "asc" } },
        pickupLocations: { where: { isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] },
        members: {
          include: {
            permissionOverrides: true,
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                avatarAsset: {
                  select: { id: true, secureUrl: true },
                },
              },
            },
          },
          orderBy: { createdAt: "asc" },
        },
        invitations: {
          where: { acceptedAt: null, revokedAt: null },
          orderBy: { createdAt: "desc" },
        },
      },
    });
    return {
      ...business,
      slugNextChangeAt: business.slugChangedAt
        ? new Date(business.slugChangedAt.getTime() + 30 * 24 * 60 * 60 * 1000)
        : null,
      members: business.members.map((member) => ({
        ...member,
        capabilities: resolveCapabilities(member.role, member.permissionOverrides),
      })),
    };
  }

  async resolvePublicCard(cardId: string) {
    const candidate = await this.prisma.business.findUnique({
      where: { publicCardId: cardId.trim().toUpperCase() },
      select: { id: true },
    });
    if (candidate) await this.reconcileScheduledLaunch(candidate.id);
    const business = await this.prisma.business.findUnique({
      where: { publicCardId: cardId.trim().toUpperCase() },
      select: {
        publicCardId: true,
        name: true,
        slug: true,
        storeStatus: true,
        platformStatus: true,
      },
    });
    if (
      !business ||
      business.storeStatus === "CLOSED" ||
      business.platformStatus !== "ACTIVE"
    ) {
      throw new NotFoundException("Trust Card is unavailable");
    }
    return {
      active: business.storeStatus === "OPEN",
      businessName: business.name,
      cardId: business.publicCardId,
      shopSlug: business.slug,
      status: business.storeStatus,
    };
  }

  async update(auth: OwnerAuthContext, dto: UpdateBusinessDto) {
    if (dto.logoAssetId) {
      const asset = await this.prisma.mediaAsset.findFirst({
        where: {
          id: dto.logoAssetId,
          businessId: auth.businessId,
          purpose: "BUSINESS_LOGO",
          status: "ACTIVE",
        },
      });
      if (!asset) throw new BadRequestException("Business logo asset is invalid");
    }
    if (dto.coverAssetId) {
      const asset = await this.prisma.mediaAsset.findFirst({
        where: {
          id: dto.coverAssetId,
          businessId: auth.businessId,
          purpose: "SHOP_COVER",
          status: "ACTIVE",
        },
      });
      if (!asset) throw new BadRequestException("Shop cover asset is invalid");
    }
    try {
      const current = await this.prisma.business.findUniqueOrThrow({
        where: { id: auth.businessId },
        select: { slug: true, slugChangedAt: true },
      });
      const nextSlug = dto.slug?.trim().toLowerCase();
      const slugChanged = Boolean(nextSlug && nextSlug !== current.slug);
      if (slugChanged && current.slugChangedAt) {
        const nextAllowedAt = new Date(current.slugChangedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
        if (nextAllowedAt.getTime() > Date.now()) {
          throw new BadRequestException(
            `This shop link can be changed again after ${nextAllowedAt.toLocaleDateString("en-NG")}`,
          );
        }
      }
      if (slugChanged) {
        const unavailable = await this.prisma.businessSlugHistory.findUnique({
          where: { slug: nextSlug! },
          select: { id: true },
        });
        if (unavailable) throw new ConflictException("Business link is already in use");
      }
      return await this.prisma.$transaction(async (tx) => {
        if (slugChanged) {
          await tx.businessSlugHistory.create({
            data: { businessId: auth.businessId, slug: current.slug, changedByUserId: auth.userId, reason: "Owner changed shop link" },
          });
        }
        return tx.business.update({
          where: { id: auth.businessId },
          data: {
            ...dto,
            slug: nextSlug,
            slugChangedAt: slugChanged ? new Date() : undefined,
            name: dto.name?.trim(),
            description: dto.description?.trim(),
            location: dto.location?.trim(),
          },
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Business link is already in use");
      }
      throw error;
    }
  }

  pickupLocations(auth: OwnerAuthContext) {
    return this.prisma.businessPickupLocation.findMany({
      where: { businessId: auth.businessId, isActive: true },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    });
  }

  async savePickupLocation(auth: OwnerAuthContext, id: string | null, dto: SavePickupLocationDto) {
    const existing = id
      ? await this.prisma.businessPickupLocation.findFirst({ where: { id, businessId: auth.businessId, isActive: true } })
      : null;
    if (id && !existing) throw new NotFoundException("Pickup location not found");
    const shouldDefault = dto.isDefault
      ?? (!existing && await this.prisma.businessPickupLocation.count({ where: { businessId: auth.businessId, isActive: true } }) === 0);
    return this.prisma.$transaction(async (tx) => {
      if (shouldDefault) {
        await tx.businessPickupLocation.updateMany({
          where: { businessId: auth.businessId },
          data: { isDefault: false },
        });
      }
      const data = {
        label: dto.label.trim(),
        address: dto.address.trim(),
        googlePlaceId: dto.googlePlaceId?.trim() || null,
        latitude: dto.latitude,
        longitude: dto.longitude,
        countryCode: dto.countryCode?.trim().toUpperCase() || "NG",
        regionCode: dto.regionCode?.trim() || null,
        isDefault: Boolean(shouldDefault),
      };
      return existing
        ? tx.businessPickupLocation.update({ where: { id: existing.id }, data })
        : tx.businessPickupLocation.create({ data: { businessId: auth.businessId, ...data } });
    });
  }

  async removePickupLocation(auth: OwnerAuthContext, id: string) {
    const location = await this.prisma.businessPickupLocation.findFirst({ where: { id, businessId: auth.businessId, isActive: true } });
    if (!location) throw new NotFoundException("Pickup location not found");
    await this.prisma.businessPickupLocation.update({ where: { id }, data: { isActive: false, isDefault: false } });
    const next = await this.prisma.businessPickupLocation.findFirst({ where: { businessId: auth.businessId, isActive: true }, orderBy: { createdAt: "asc" } });
    if (location.isDefault && next) await this.prisma.businessPickupLocation.update({ where: { id: next.id }, data: { isDefault: true } });
    return { removed: true };
  }

  async resolveShopSlug(slug: string) {
    const current = await this.prisma.business.findUnique({ where: { slug }, select: { id: true, slug: true } });
    if (current) return { ...current, redirectedFrom: null as string | null };
    const historical = await this.prisma.businessSlugHistory.findUnique({
      where: { slug },
      select: { business: { select: { id: true, slug: true } } },
    });
    return historical?.business ? { ...historical.business, redirectedFrom: slug } : null;
  }

  async scheduleLaunch(
    auth: OwnerAuthContext,
    dto: ScheduleShopLaunchDto,
  ) {
    const launchAt = new Date(dto.launchAt);
    if (launchAt.getTime() <= Date.now()) {
      throw new BadRequestException("Launch time must be in the future");
    }
    if (launchAt.getTime() > Date.now() + 366 * 24 * 60 * 60 * 1000) {
      throw new BadRequestException("Launch time must be within one year");
    }
    if (!isValidTimeZone(dto.timezone)) {
      throw new BadRequestException("Launch timezone is invalid");
    }

    const current = await this.prisma.business.findUniqueOrThrow({
      where: { id: auth.businessId },
      select: { storeStatus: true },
    });
    if (!["SETTING_UP", "SCHEDULED"].includes(current.storeStatus)) {
      throw new BadRequestException(
        "Only shops that are setting up can schedule a launch",
      );
    }

    if (dto.productId) {
      const product = await this.prisma.product.findFirst({
        where: {
          id: dto.productId,
          businessId: auth.businessId,
          status: "ACTIVE",
          visibility: "PUBLIC",
        },
        select: { id: true },
      });
      if (!product) {
        throw new BadRequestException("Launch product is invalid");
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const business = await tx.business.update({
        where: { id: auth.businessId },
        data: {
          storeStatus: "SCHEDULED",
          launchAt,
          launchTimezone: dto.timezone,
          launchTemplate: dto.template,
          launchMessage: dto.message?.trim() || null,
          launchProductId: dto.productId || null,
          launchAutoOpen: dto.autoOpen ?? false,
          launchShareVersion: { increment: 1 },
        },
        include: {
          logoAsset: true,
          launchProduct: {
            include: {
              images: {
                include: { asset: true },
                orderBy: { sortOrder: "asc" },
              },
            },
          },
          preferences: true,
          contacts: { orderBy: { sortOrder: "asc" } },
        },
      });
      await tx.activityEvent.create({
        data: {
          businessId: auth.businessId,
          actorId: auth.userId,
          type:
            current.storeStatus === "SCHEDULED"
              ? "SHOP_LAUNCH_UPDATED"
              : "SHOP_LAUNCH_SCHEDULED",
          title:
            current.storeStatus === "SCHEDULED"
              ? "Shop launch updated"
              : "Shop launch scheduled",
          metadata: {
            launchAt: launchAt.toISOString(),
            timezone: dto.timezone,
            template: dto.template,
          },
        },
      });
      return business;
    });
  }

  async cancelLaunch(auth: OwnerAuthContext) {
    const current = await this.prisma.business.findUniqueOrThrow({
      where: { id: auth.businessId },
      select: { storeStatus: true },
    });
    if (current.storeStatus !== "SCHEDULED") {
      throw new BadRequestException("This shop has no scheduled launch");
    }
    return this.prisma.business.update({
      where: { id: auth.businessId },
      data: {
        storeStatus: "SETTING_UP",
        launchAt: null,
        launchTimezone: null,
        launchMessage: null,
        launchProductId: null,
        launchAutoOpen: false,
        launchShareVersion: { increment: 1 },
      },
    });
  }

  async openShop(auth: OwnerAuthContext, dto: OpenShopDto) {
    const current = await this.prisma.business.findUniqueOrThrow({
      where: { id: auth.businessId },
      select: { storeStatus: true, launchedAt: true },
    });
    if (current.storeStatus === "OPEN") {
      return this.getCurrent(auth);
    }
    const ready = await this.hasOrderableProduct(auth.businessId);
    if (!ready && !dto.confirmEmpty) {
      throw new BadRequestException(
        "Confirm that you want to open without an available product",
      );
    }
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.business.update({
        where: { id: auth.businessId },
        data: {
          storeStatus: "OPEN",
          launchedAt: current.launchedAt ?? now,
          launchAutoOpen: false,
          launchShareVersion: { increment: 1 },
        },
      });
      await tx.activityEvent.create({
        data: {
          businessId: auth.businessId,
          actorId: auth.userId,
          type: "SHOP_OPENED",
          title: "Shop opened",
        },
      });
    });
    return this.getCurrent(auth);
  }

  async pauseShop(auth: OwnerAuthContext) {
    const current = await this.prisma.business.findUniqueOrThrow({
      where: { id: auth.businessId },
      select: { storeStatus: true },
    });
    if (current.storeStatus !== "OPEN") {
      throw new BadRequestException("Only an open shop can be paused");
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.business.update({
        where: { id: auth.businessId },
        data: { storeStatus: "PAUSED", launchShareVersion: { increment: 1 } },
      });
      await tx.activityEvent.create({
        data: {
          businessId: auth.businessId,
          actorId: auth.userId,
          type: "SHOP_PAUSED",
          title: "Shop paused",
        },
      });
    });
    return this.getCurrent(auth);
  }

  async lockShop(auth: OwnerAuthContext) {
    const current = await this.prisma.business.findUniqueOrThrow({
      where: { id: auth.businessId },
      select: { storeStatus: true },
    });
    if (!["OPEN", "PAUSED"].includes(current.storeStatus)) {
      throw new BadRequestException("Only an open or paused shop can be locked");
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.business.update({
        where: { id: auth.businessId },
        data: {
          storeStatus: "CLOSED",
          launchAutoOpen: false,
          launchShareVersion: { increment: 1 },
        },
      });
      await tx.activityEvent.create({
        data: {
          businessId: auth.businessId,
          actorId: auth.userId,
          type: "BUSINESS_UPDATED",
          title: "Shop locked",
        },
      });
    });
    return this.getCurrent(auth);
  }

  async reconcileScheduledLaunchBySlug(slug: string) {
    const business = await this.resolveShopSlug(slug);
    if (business) await this.reconcileScheduledLaunch(business.id);
  }

  async reconcileScheduledLaunch(businessId: string) {
    const current = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        storeStatus: true,
        launchAt: true,
        launchAutoOpen: true,
        launchedAt: true,
        platformStatus: true,
      },
    });
    if (
      !current ||
      (current.platformStatus && current.platformStatus !== "ACTIVE") ||
      current.storeStatus !== "SCHEDULED" ||
      !current.launchAutoOpen ||
      !current.launchAt ||
      current.launchAt.getTime() > Date.now()
    ) {
      return false;
    }
    if (!(await this.hasOrderableProduct(businessId))) return false;

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.business.updateMany({
        where: {
          id: businessId,
          storeStatus: "SCHEDULED",
          launchAutoOpen: true,
          launchAt: { lte: now },
          platformStatus: "ACTIVE",
        },
        data: {
          storeStatus: "OPEN",
          launchedAt: current.launchedAt ?? now,
          launchAutoOpen: false,
          launchShareVersion: { increment: 1 },
        },
      });
      if (claimed.count !== 1) return false;
      await tx.activityEvent.create({
        data: {
          businessId,
          type: "SHOP_OPENED",
          title: "Scheduled shop launch opened",
        },
      });
      return true;
    });
  }

  private async hasOrderableProduct(businessId: string) {
    const product = await this.prisma.product.findFirst({
      where: {
        businessId,
        status: "ACTIVE",
        visibility: "PUBLIC",
        OR: [{ stockCount: null }, { stockCount: { gt: 0 } }],
      },
      select: { id: true },
    });
    return Boolean(product);
  }

  async updatePreferences(
    auth: OwnerAuthContext,
    dto: UpdateBusinessPreferencesDto,
  ) {
    if (dto.currency !== undefined) dto.currency = businessCurrency(dto.currency);
    if (dto.timezone !== undefined) {
      try { new Intl.DateTimeFormat("en", { timeZone: dto.timezone }); }
      catch { throw new BadRequestException("Choose a valid time zone"); }
    }
    if (dto.allowedFulfillmentMethods?.some((method) => method === "NOT_REQUIRED")) {
      throw new BadRequestException("Customer collection methods can only be delivery, pickup, or decide with shop");
    }
    if (
      dto.defaultPaymentMethod &&
      dto.allowedPaymentMethods &&
      !dto.allowedPaymentMethods.includes(dto.defaultPaymentMethod)
    ) {
      throw new BadRequestException(
        "The default payment method must be one of the allowed methods",
      );
    }
    const deliveryStates = dto.deliveryStates?.map((state) => canonicalNigerianState(state));
    if (deliveryStates?.some((state) => !state)) {
      throw new BadRequestException("Choose delivery states from the supported Nigerian state list");
    }
    const deliveryCountries = dto.deliveryCountries
      ? [...new Set(dto.deliveryCountries.map((country) => country.trim().toUpperCase()))]
      : undefined;
    const collectionIds = [...new Set([
      ...(dto.featuredCollectionIds ?? []),
      ...(dto.collectionOrder ?? []),
    ].map((item) => item.trim()).filter(Boolean))];
    if (collectionIds.length) {
      const availableCollections = await this.prisma.businessCategory.count({
        where: { businessId: auth.businessId, id: { in: collectionIds } },
      });
      if (availableCollections !== collectionIds.length) {
        throw new BadRequestException("One or more shop collections are unavailable");
      }
    }
    const bioProductIds = dto.bioFeaturedProductIds
      ? [...new Set(dto.bioFeaturedProductIds.map((item) => item.trim()).filter(Boolean))]
      : undefined;
    if (bioProductIds?.length) {
      const available = await this.prisma.product.count({
        where: { businessId: auth.businessId, id: { in: bioProductIds } },
      });
      if (available !== bioProductIds.length) {
        throw new BadRequestException("One or more chosen products are unavailable");
      }
    }
    const data = {
      ...dto,
      bioAnnouncement: dto.bioAnnouncement === undefined
        ? undefined
        : dto.bioAnnouncement.replace(/\s+/g, " ").trim() || null,
      bioFeaturedProductIds: bioProductIds,
      bioHiddenSections: dto.bioHiddenSections ? [...new Set(dto.bioHiddenSections)] : undefined,
      allowedPaymentMethods: dto.allowedPaymentMethods
        ? [...new Set(dto.allowedPaymentMethods)]
        : undefined,
      allowedFulfillmentMethods: dto.allowedFulfillmentMethods
        ? [...new Set(dto.allowedFulfillmentMethods)]
        : undefined,
      deliveryRates: dto.deliveryRates?.map(({ kind, location, fee }) => ({ kind, location: location.trim(), fee })),
      deliveryAreas: dto.deliveryAreas
        ? [...new Set(dto.deliveryAreas.map((item) => item.trim()).filter(Boolean))].slice(0, 20)
        : undefined,
      deliveryStates: deliveryStates
        ? [...new Set(deliveryStates.filter((state): state is NonNullable<typeof state> => Boolean(state)))]
        : undefined,
      deliveryCountries,
      featuredCollectionIds: dto.featuredCollectionIds
        ? [...new Set(dto.featuredCollectionIds.map((item) => item.trim()).filter(Boolean))].slice(0, 8)
        : undefined,
      collectionOrder: dto.collectionOrder
        ? [...new Set(dto.collectionOrder.map((item) => item.trim()).filter(Boolean))].slice(0, 20)
        : undefined,
      tickerItems: dto.tickerItems
        ? [...new Set(dto.tickerItems.map((item) => item.trim()).filter(Boolean))]
        : undefined,
    };
    const write = (tx: Prisma.TransactionClient) => tx.businessPreferences.upsert({
      where: { businessId: auth.businessId },
      create: { businessId: auth.businessId, ...data },
      update: data,
    });
    if (dto.currency === undefined) return write(this.prisma);
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.businessPreferences.findUnique({ where: { businessId: auth.businessId } });
      if (dto.currency !== (current?.currency ?? "NGN")) {
        const where = { businessId: auth.businessId };
        const counts = await Promise.all([
          tx.product.count({ where }), tx.sale.count({ where }),
          tx.orderRequest.count({ where }), tx.businessPaymentAccount.count({ where }),
        ]);
        if (counts.some(count => count > 0)) {
          throw new BadRequestException("Choose your currency before adding products, orders or payment details. Existing amounts cannot be converted by changing this setting.");
        }
      }
      return write(tx);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  storefrontStories(auth: OwnerAuthContext) {
    return this.prisma.storefrontStory.findMany({
      where: { businessId: auth.businessId },
      include: {
        asset: true,
        collection: { include: { _count: { select: { products: true } }, products: { where: { status: "ACTIVE", visibility: "PUBLIC" }, include: { images: { include: { asset: true }, orderBy: { sortOrder: "asc" }, take: 1 } }, orderBy: { createdAt: "desc" }, take: 4 } } },
        product: { include: { images: { include: { asset: true }, orderBy: { sortOrder: "asc" }, take: 1 } } },
        showcase: { include: { asset: true, posterAsset: true, hotspots: { include: { product: true }, orderBy: { sortOrder: "asc" } } } },
      },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    });
  }

  async replaceStorefrontStories(auth: OwnerAuthContext, dto: ReplaceStorefrontStoriesDto) {
    const stories = dto.stories.slice(0, 12);
    const productIds = stories.filter((story) => story.kind === "PRODUCT").map((story) => story.productId).filter(Boolean) as string[];
    const collectionIds = stories.filter((story) => story.kind === "COLLECTION").map((story) => story.collectionId).filter(Boolean) as string[];
    const showcaseIds = stories.filter((story) => story.kind === "SHOWCASE").map((story) => story.showcaseId).filter(Boolean) as string[];
    const assetIds = stories.filter((story) => story.kind === "EVENT").map((story) => story.assetId).filter(Boolean) as string[];

    for (const story of stories) {
      const referenceCount = [story.productId, story.collectionId, story.showcaseId].filter(Boolean).length;
      if (story.kind === "PRODUCT" && (!story.productId || referenceCount !== 1)) throw new BadRequestException("Choose one product for each product story");
      if (story.kind === "COLLECTION" && (!story.collectionId || referenceCount !== 1)) throw new BadRequestException("Choose one collection for each collection story");
      if (story.kind === "SHOWCASE" && (!story.showcaseId || referenceCount !== 1)) throw new BadRequestException("Choose one Showcase for each Showcase story");
      if (story.kind === "EVENT" && (!story.title?.trim() || referenceCount)) throw new BadRequestException("Events need a title and cannot reference catalogue content");
      if (story.startsAt && story.endsAt && new Date(story.endsAt) <= new Date(story.startsAt)) throw new BadRequestException("An event must end after it starts");
    }

    const [products, collections, showcases, assets] = await Promise.all([
      productIds.length ? this.prisma.product.count({ where: { businessId: auth.businessId, id: { in: productIds }, status: "ACTIVE", visibility: "PUBLIC" } }) : 0,
      collectionIds.length ? this.prisma.businessCategory.count({ where: { businessId: auth.businessId, id: { in: collectionIds } } }) : 0,
      showcaseIds.length ? this.prisma.showcase.count({ where: { businessId: auth.businessId, id: { in: showcaseIds }, status: "PUBLISHED" } }) : 0,
      assetIds.length ? this.prisma.mediaAsset.count({ where: { businessId: auth.businessId, id: { in: assetIds }, status: "ACTIVE", qualityStatus: "PASS" } }) : 0,
    ]);
    if (products !== new Set(productIds).size || collections !== new Set(collectionIds).size || showcases !== new Set(showcaseIds).size || assets !== new Set(assetIds).size) {
      throw new BadRequestException("One or more featured story items are unavailable");
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.storefrontStory.deleteMany({ where: { businessId: auth.businessId } });
      for (const [sortOrder, story] of stories.entries()) {
        await tx.storefrontStory.create({
          data: {
            assetId: story.kind === "EVENT" ? story.assetId : undefined,
            businessId: auth.businessId,
            caption: story.caption?.trim() || null,
            collectionId: story.kind === "COLLECTION" ? story.collectionId : undefined,
            endsAt: story.endsAt ? new Date(story.endsAt) : undefined,
            kind: story.kind,
            linkUrl: story.linkUrl?.trim() || null,
            productId: story.kind === "PRODUCT" ? story.productId : undefined,
            showcaseId: story.kind === "SHOWCASE" ? story.showcaseId : undefined,
            sortOrder,
            startsAt: story.startsAt ? new Date(story.startsAt) : undefined,
            title: story.title?.trim() || null,
          },
        });
      }
    });
    return this.storefrontStories(auth);
  }

  async updateMemberPermissions(
    auth: OwnerAuthContext,
    memberId: string,
    dto: UpdateMemberPermissionsDto,
  ) {
    const member = await this.prisma.businessMember.findFirst({
      where: { id: memberId, businessId: auth.businessId, status: "ACTIVE" },
      include: { permissionOverrides: true, user: { select: { id: true, name: true } } },
    });
    if (!member) throw new NotFoundException("Team member not found");
    if (member.role === "OWNER") {
      throw new BadRequestException("Owner permissions cannot be restricted");
    }
    const overrides = [...new Map(
      dto.overrides.map((entry) => [entry.capability, entry]),
    ).values()];
    await this.prisma.$transaction(async (tx) => {
      await tx.memberPermissionOverride.deleteMany({ where: { memberId } });
      if (overrides.length) {
        await tx.memberPermissionOverride.createMany({
          data: overrides.map((entry) => ({
            memberId,
            capability: entry.capability,
            allowed: entry.allowed,
            actorId: auth.userId,
          })),
        });
      }
      await tx.activityEvent.create({
        data: {
          businessId: auth.businessId,
          actorId: auth.userId,
          type: "MEMBER_PERMISSIONS_UPDATED",
          title: `Updated permissions for ${member.user.name}`,
          metadata: {
            memberId,
            overrides: overrides.map((entry) => ({
              capability: entry.capability,
              allowed: entry.allowed,
            })),
          },
        },
      });
    });
    return {
      memberId,
      role: member.role,
      overrides,
      capabilities: resolveCapabilities(member.role, overrides),
    };
  }

  async replaceContacts(
    auth: OwnerAuthContext,
    dto: ReplaceBusinessContactsDto,
  ) {
    const whatsapp = dto.contacts
      .filter((contact) => contact.platform === "WHATSAPP")
      .sort(
        (left, right) =>
          Number(Boolean(right.isPrimary)) - Number(Boolean(left.isPrimary)),
      )[0];
    if (!whatsapp) {
      throw new BadRequestException(
        "Keep a verified WhatsApp number connected to the business",
      );
    }
    const replacementPhone = normalizeE164(whatsapp.value);
    try {
      await this.prisma.$transaction(async (tx) => {
        const business = await tx.business.findUniqueOrThrow({
          where: { id: auth.businessId },
          select: { ownerId: true, owner: { select: { phone: true } } },
        });
        const currentPhone = business.owner.phone
          ? comparablePhone(business.owner.phone)
          : "";
        const phoneChanged = currentPhone !== replacementPhone;
        if (phoneChanged) {
          if (auth.role !== "OWNER" || business.ownerId !== auth.userId) {
            throw new ForbiddenException(
              "Only the business owner can replace the verified WhatsApp number",
            );
          }
          if (!dto.phoneVerificationChallengeId) {
            throw new BadRequestException(
              "Verify the replacement WhatsApp number before saving contacts",
            );
          }
          const claimed = await tx.ownerOtpChallenge.updateMany({
            where: {
              id: dto.phoneVerificationChallengeId,
              userId: auth.userId,
              phone: replacementPhone,
              verifiedAt: { not: null },
              expiresAt: { gt: new Date() },
            },
            data: { expiresAt: new Date() },
          });
          if (claimed.count !== 1) {
            throw new BadRequestException(
              "Verify the replacement WhatsApp number again before saving contacts",
            );
          }
        }
        await tx.businessContact.deleteMany({
          where: { businessId: auth.businessId },
        });
        if (dto.contacts.length) {
          await tx.businessContact.createMany({
            data: dto.contacts.map((contact, index) => ({
              businessId: auth.businessId,
              platform: contact.platform,
              value:
                contact.platform === "WHATSAPP"
                  ? normalizeE164(contact.value)
                  : contact.value.trim(),
              label: contact.label?.trim(),
              isPrimary: contact.isPrimary ?? index === 0,
              sortOrder: index,
            })),
          });
        }
        await tx.user.update({
          where: { id: business.ownerId },
          data: { phone: replacementPhone },
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException(
          "That WhatsApp number is already connected to another owner account",
        );
      }
      throw error;
    }
    return this.prisma.businessContact.findMany({
      where: { businessId: auth.businessId },
      orderBy: { sortOrder: "asc" },
    });
  }

  async startWhatsappChange(auth: OwnerAuthContext, phone: string) {
    this.assertBusinessOwner(auth);
    const normalizedPhone = normalizeE164(phone);
    const started = await this.otpProvider.start(normalizedPhone);
    await this.prisma.ownerOtpChallenge.updateMany({
      where: {
        userId: auth.userId,
        phone: normalizedPhone,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { expiresAt: new Date() },
    });
    const challenge = await this.prisma.ownerOtpChallenge.create({
      data: {
        userId: auth.userId,
        phone: normalizedPhone,
        provider: started.provider,
        providerReference: started.reference,
        expiresAt: started.expiresAt,
      },
    });
    return { challengeId: challenge.id, expiresAt: challenge.expiresAt };
  }

  async verifyWhatsappChange(
    auth: OwnerAuthContext,
    challengeId: string,
    code: string,
  ) {
    this.assertBusinessOwner(auth);
    const challenge = await this.prisma.ownerOtpChallenge.findUnique({
      where: { id: challengeId },
    });
    if (
      !challenge ||
      challenge.userId !== auth.userId ||
      challenge.verifiedAt ||
      challenge.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException("Verification challenge expired");
    }
    if (challenge.attempts >= 5) {
      throw new UnauthorizedException("Too many verification attempts");
    }
    await this.prisma.ownerOtpChallenge.update({
      where: { id: challenge.id },
      data: { attempts: { increment: 1 } },
    });
    const approved = await this.otpProvider.verify(
      challenge.providerReference,
      challenge.phone,
      code,
    );
    if (!approved) throw new UnauthorizedException("Invalid verification code");

    const verifiedAt = new Date();
    const expiresAt = new Date(
      verifiedAt.getTime() + this.phoneChangeProofMinutes() * 60_000,
    );
    await this.prisma.ownerOtpChallenge.update({
      where: { id: challenge.id },
      data: { verifiedAt, expiresAt },
    });
    return { challengeId: challenge.id, expiresAt, verifiedAt };
  }

  private assertBusinessOwner(auth: OwnerAuthContext) {
    if (auth.role !== "OWNER") {
      throw new ForbiddenException(
        "Only the business owner can verify a replacement WhatsApp number",
      );
    }
  }

  private phoneChangeProofMinutes() {
    return Math.min(
      Math.max(
        Number(this.config.get("OWNER_PHONE_CHANGE_PROOF_MINUTES") || 30),
        5,
      ),
      60,
    );
  }

  async pledge(auth: OwnerAuthContext, dto: OwnerPledgeDto) {
    return this.prisma.$transaction(async (tx) => {
      const business = await tx.business.update({
        where: { id: auth.businessId },
        data: { pledgeSignature: dto.signature.trim(), pledgedAt: new Date() },
      });
      await tx.activityEvent.create({
        data: {
          businessId: auth.businessId,
          actorId: auth.userId,
          type: "OWNER_PLEDGED",
          title: "Owner pledge completed",
        },
      });
      return business;
    });
  }

  async invite(auth: OwnerAuthContext, dto: CreateBusinessInvitationDto) {
    if (dto.role === "OWNER") {
      throw new BadRequestException("Ownership cannot be assigned by invitation");
    }
    const email = dto.email.trim().toLowerCase();
    const [existingUser, pendingInvitation] = await Promise.all([
      this.prisma.user.findUnique({
        where: { email },
        select: {
          memberships: {
            where: { businessId: auth.businessId },
            select: { id: true, role: true, status: true },
            take: 1,
          },
        },
      }),
      this.prisma.businessInvitation.findFirst({
        where: {
          businessId: auth.businessId,
          email,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true },
      }),
    ]);
    if (existingUser?.memberships.length) {
      throw new ConflictException("This person already has access to this workspace");
    }
    if (pendingInvitation) {
      throw new ConflictException("An active invitation already exists for this email");
    }
    const generated = createOpaqueToken();
    const invitation = await this.prisma.businessInvitation.create({
      data: {
        businessId: auth.businessId,
        invitedById: auth.userId,
        name: dto.name.trim(),
        email,
        role: dto.role,
        tokenHash: generated.tokenHash,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });
    const appUrl = this.config
      .get<string>("APP_URL", "https://www.useloyalloop.com")
      .replace(/\/$/, "");
    return {
      invitation,
      inviteUrl: `${appUrl}/auth/invitation?token=${encodeURIComponent(generated.token)}`,
    };
  }

  async accept(auth: OwnerAuthContext, dto: AcceptBusinessInvitationDto) {
    const invitation = await this.prisma.businessInvitation.findUnique({
      where: { tokenHash: hashToken(dto.token) },
      include: { business: true },
    });
    if (
      !invitation ||
      invitation.acceptedAt ||
      invitation.revokedAt ||
      invitation.expiresAt.getTime() <= Date.now()
    ) {
      throw new NotFoundException("Invitation is invalid or expired");
    }
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: auth.userId },
    });
    if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
      throw new BadRequestException("Invitation belongs to a different email");
    }
    const existingMembership = await this.prisma.businessMember.findUnique({
      where: {
        businessId_userId: {
          businessId: invitation.businessId,
          userId: auth.userId,
        },
      },
      select: { id: true, role: true, status: true },
    });
    if (existingMembership) {
      throw new ConflictException(
        existingMembership.role === "OWNER"
          ? "The workspace owner already has access"
          : "This account already has access to the workspace",
      );
    }
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.businessInvitation.updateMany({
        where: {
          id: invitation.id,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { acceptedAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new NotFoundException("Invitation is invalid or already used");
      }
      await tx.businessMember.create({
        data: {
          businessId: invitation.businessId,
          userId: auth.userId,
          role: invitation.role,
          status: "ACTIVE",
          invitedAt: invitation.createdAt,
          joinedAt: new Date(),
        },
      });
    });
    return invitation.business;
  }
}

function isValidTimeZone(timezone: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

function comparablePhone(value: string) {
  const digits = value.replace(/\D/g, "");
  return digits ? `+${digits}` : "";
}
