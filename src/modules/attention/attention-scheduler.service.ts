import { ForbiddenException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { timingSafeEqual } from "node:crypto";
import type { OwnerAuthContext } from "../../common/request-context";
import { MessagingService } from "../messaging/messaging.service";
import { publicMediaAssetWhere } from "../media/public-media";
import { PrismaService } from "../prisma/prisma.service";
import { AttentionService, businessDay } from "./attention.service";
import { WebPushService } from "./web-push.service";

@Injectable()
export class AttentionSchedulerService {
  private readonly logger = new Logger(AttentionSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly attention: AttentionService,
    private readonly messaging: MessagingService,
    private readonly push: WebPushService,
  ) {}

  assertSecret(candidate: string | undefined) {
    const expected = this.config.get<string>("REMINDER_SCHEDULER_SECRET");
    if (!expected) throw new ServiceUnavailableException("Reminder scheduler is not configured");
    const left = Buffer.from(candidate || "");
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) {
      throw new ForbiddenException("Reminder scheduler secret is invalid");
    }
  }

  async run(now = new Date()) {
    const preferences = await this.prisma.businessPreferences.findMany({
      where: {
        dailyDigestPausedAt: null,
        OR: [
          { dailyDigestWhatsapp: true },
          { pushNotificationsEnabled: true },
        ],
        business: { platformStatus: "ACTIVE" },
      },
      include: {
        business: {
          select: {
            id: true,
            name: true,
            ownerId: true,
            owner: { select: { name: true, phone: true } },
          },
        },
      },
      take: 500,
    });

    const result = {
      checked: preferences.length,
      digestsQueued: 0,
      launchProductsChecked: 0,
      launchRemindersQueued: 0,
      pushSent: 0,
      skippedEmpty: 0,
      urgentPushSent: 0,
      failures: 0,
    };

    for (const preference of preferences) {
      try {
        const auth = {
          businessId: preference.businessId,
          userId: preference.business.ownerId,
        } as Pick<OwnerAuthContext, "businessId" | "userId">;
        const snapshot = await this.attention.get(auth, now);

        if (preference.pushNotificationsEnabled && withinOwnerPushWindow(preference.timezone, now)) {
          const urgent = snapshot.alerts.filter((item) => item.priority === "URGENT" && !item.seen);
          if (urgent.length) {
            const unpushed = await this.unpushed(auth, urgent.map((item) => item.key));
            if (unpushed.length) {
              const unpushedKeys = new Set(unpushed);
              const urgentToPush = urgent.filter((item) => unpushedKeys.has(item.key));
              try {
                const pushed = await this.push.sendToOwner(auth.businessId, auth.userId, {
                  title: urgentToPush.length === 1 ? urgentToPush[0]!.title : `${urgentToPush.length} things need attention`,
                  body: urgentToPush.length === 1 ? urgentToPush[0]!.detail : digestSummary(urgentToPush),
                  url: "/dashboard?today=1",
                  tag: `loyal-loop-urgent-${snapshot.businessDate}`,
                });
                result.urgentPushSent += pushed.sent;
                if (pushed.sent) await this.markPushed(auth, unpushed);
              } catch (error) {
                result.failures += 1;
                const message = error instanceof Error ? error.message : "unknown error";
                this.logger.warn(`Urgent push failed for business ${preference.businessId}: ${message}`);
              }
            }
          }
        }

        if (!digestDue(preference, now)) continue;
        if (!snapshot.tasks.length) {
          result.skippedEmpty += 1;
          await this.markDigestChecked(preference.businessId, now);
          continue;
        }

        const appUrl = this.config.get<string>("APP_URL", "https://www.useloyalloop.com").replace(/\/$/, "");
        const summary = digestSummary(snapshot.tasks);
        if (
          preference.dailyDigestWhatsapp
          && preference.dailyDigestConsentAt
          && preference.dailyDigestPhone
        ) {
          const queued = await this.messaging.enqueueOwnerDigest({
            businessId: preference.businessId,
            userId: preference.business.ownerId,
            phone: preference.dailyDigestPhone,
            ownerName: preference.business.owner.name,
            businessName: preference.business.name,
            summary: `${summary} ${snapshot.careGoal.message}`,
            url: `${appUrl}/dashboard?today=1`,
            businessDate: snapshot.businessDate,
          });
          if (["PENDING", "SENT", "DELIVERED"].includes(queued.status)) result.digestsQueued += 1;
        }
        if (preference.pushNotificationsEnabled) {
          const pushed = await this.push.sendToOwner(preference.businessId, preference.business.ownerId, {
            title: `Today's checklist · ${preference.business.name}`,
            body: summary,
            url: "/dashboard?today=1",
            tag: `loyal-loop-digest-${snapshot.businessDate}`,
          });
          result.pushSent += pushed.sent;
        }
        await this.markDigestChecked(preference.businessId, now);
      } catch (error) {
        result.failures += 1;
        const message = error instanceof Error ? error.message : "unknown error";
        this.logger.warn(`Reminder schedule failed for business ${preference.businessId}: ${message}`);
      }
    }
    try {
      const launches = await this.queueProductLaunchReminders(now);
      result.launchProductsChecked = launches.productsChecked;
      result.launchRemindersQueued = launches.remindersQueued;
      result.failures += launches.failures;
    } catch (error) {
      result.failures += 1;
      const message = error instanceof Error ? error.message : "unknown error";
      this.logger.warn(`Product launch reminders failed: ${message}`);
    }
    try {
      await this.messaging.processReceiptReminders(now);
    } catch {
      result.failures += 1;
      this.logger.warn("Delivery receipt reminder run failed");
    }
    return result;
  }

  async sendPushTest(auth: OwnerAuthContext) {
    return this.push.sendToOwner(auth.businessId, auth.userId, {
      title: "Loyal Loop notifications are ready",
      body: "Orders, customer issues and today's checklist can now reach this device.",
      url: "/dashboard?today=1",
      tag: "loyal-loop-push-test",
    });
  }

  private async queueProductLaunchReminders(now: Date) {
    const launchedSince = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const products = await this.prisma.product.findMany({
      where: {
        launchAt: { gt: launchedSince, lte: now },
        status: "ACTIVE",
        visibility: "PUBLIC",
        business: { platformStatus: "ACTIVE", storeStatus: "OPEN" },
        images: { some: { asset: { is: publicMediaAssetWhere } } },
        wishlistItems: {
          some: {
            customerAccount: {
              messagingConsents: { some: { purpose: "REMINDER", revokedAt: null } },
            },
          },
        },
      },
      select: {
        id: true,
        launchAt: true,
        name: true,
        business: { select: { id: true, name: true, slug: true } },
        images: { where: { asset: { is: publicMediaAssetWhere } }, orderBy: [{ isPrimary: "desc" }, { id: "asc" }], take: 1, select: { asset: { select: { secureUrl: true } } } },
        wishlistItems: {
          where: {
            customerAccount: {
              messagingConsents: { some: { purpose: "REMINDER", revokedAt: null } },
            },
          },
          select: { customerAccount: { select: { id: true, name: true, phone: true } } },
          take: 500,
        },
      },
      orderBy: { launchAt: "asc" },
      take: 100,
    });
    const appUrl = this.config.get<string>("APP_URL", "https://www.useloyalloop.com").replace(/\/$/, "");
    let remindersQueued = 0;
    let failures = 0;
    for (const product of products) {
      if (!product.launchAt) continue;
      for (const item of product.wishlistItems) {
        try {
          const queued = await this.messaging.enqueueProductLaunch({
            businessId: product.business.id,
            businessName: product.business.name,
            customerAccountId: item.customerAccount.id,
            customerName: item.customerAccount.name,
            phone: item.customerAccount.phone,
            productId: product.id,
            productName: product.name,
            imageUrl: product.images?.[0]?.asset.secureUrl,
            launchAt: product.launchAt,
            url: `${appUrl}/shop/${encodeURIComponent(product.business.slug)}?product=${encodeURIComponent(product.id)}`,
          });
          if (["PENDING", "SENT", "DELIVERED"].includes(queued.status)) remindersQueued += 1;
        } catch (error) {
          failures += 1;
          const message = error instanceof Error ? error.message : "unknown error";
          this.logger.warn(`Launch reminder failed for product ${product.id}: ${message}`);
        }
      }
    }
    return { failures, productsChecked: products.length, remindersQueued };
  }

  private async unpushed(
    auth: Pick<OwnerAuthContext, "businessId" | "userId">,
    keys: string[],
  ) {
    const pushed = await this.prisma.ownerAttentionReceipt.findMany({
      where: {
        businessId: auth.businessId,
        userId: auth.userId,
        itemKey: { in: keys },
        pushedAt: { not: null },
      },
      select: { itemKey: true },
    });
    const pushedKeys = new Set(pushed.map((item) => item.itemKey));
    return keys.filter((key) => !pushedKeys.has(key));
  }

  private async markPushed(
    auth: Pick<OwnerAuthContext, "businessId" | "userId">,
    keys: string[],
  ) {
    const now = new Date();
    await this.prisma.$transaction(keys.map((itemKey) => this.prisma.ownerAttentionReceipt.upsert({
      where: { businessId_userId_itemKey: { businessId: auth.businessId, userId: auth.userId, itemKey } },
      create: { businessId: auth.businessId, userId: auth.userId, itemKey, pushedAt: now },
      update: { pushedAt: now },
    })));
  }

  private markDigestChecked(businessId: string, now: Date) {
    return this.prisma.businessPreferences.update({
      where: { businessId },
      data: { lastDailyDigestAt: now },
    });
  }
}

export function digestDue(preference: {
  timezone: string;
  dailyDigestTime: string;
  dailyDigestWeekdays: number[];
  lastDailyDigestAt: Date | null;
}, now: Date) {
  const parts = localParts(now, preference.timezone);
  if (!preference.dailyDigestWeekdays.includes(parts.weekday)) return false;
  if (preference.lastDailyDigestAt && businessDay(preference.lastDailyDigestAt, preference.timezone) === parts.date) {
    return false;
  }
  const [hour, minute] = preference.dailyDigestTime.split(":").map(Number);
  const targetMinutes = (hour || 0) * 60 + (minute || 0);
  const currentMinutes = parts.hour * 60 + parts.minute;
  return currentMinutes >= targetMinutes && currentMinutes < targetMinutes + 180;
}

export function withinOwnerPushWindow(timezone: string, now: Date) {
  const { hour } = localParts(now, timezone);
  return hour >= 7 && hour < 21;
}

function localParts(date: Date, timezone: string) {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => formatted.find((part) => part.type === type)?.value || "";
  const weekday = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[value("weekday")] ?? 1;
  return {
    date: `${value("year")}-${value("month")}-${value("day")}`,
    hour: Number(value("hour")),
    minute: Number(value("minute")),
    weekday,
  };
}

function digestSummary(items: Array<{ kind: string; title: string }>) {
  const actions: Record<string, [string, string]> = {
    ISSUE: ["customer issue to check", "customer issues to check"],
    ORDER: ["order to reply to", "orders to reply to"],
    PAYMENT: ["transfer proof to check", "transfer proofs to check"],
    DELIVERY: ["delivery to update", "deliveries to update"],
    FOLLOW_UP: ["customer to follow up with", "customers to follow up with"],
    LOW_STOCK: ["item running low", "items running low"],
    INVENTORY: ["stock check", "stock checks"],
  };
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.kind, (counts.get(item.kind) || 0) + 1);
  if (!counts.size) return "You're all caught up.";
  const parts = [...counts].map(([kind, count]) => {
    const labels = actions[kind] ?? ["task to review", "tasks to review"];
    return count + " " + labels[count === 1 ? 0 : 1];
  });
  return "You have " + new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(parts) + ".";
}
