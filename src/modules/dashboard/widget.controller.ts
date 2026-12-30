import { Controller, Get, Header, Headers, UnauthorizedException, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { createHmac, timingSafeEqual } from "node:crypto";
import { ok } from "../../common/api-response";
import { resolveCapabilities } from "../../common/auth/capabilities";
import { CurrentAuth } from "../../common/auth/current-auth.decorator";
import { OwnerAuthGuard } from "../../common/auth/owner-auth.guard";
import type { OwnerAuthContext } from "../../common/request-context";
import { PrismaService } from "../prisma/prisma.service";
import { businessDay, currentWorkingDayStreak, TrustService } from "../trust/trust.service";

function signature(payload: string) {
  const secret = process.env.SESSION_HASH_SECRET;
  if (!secret) throw new UnauthorizedException();
  return createHmac("sha256", secret).update("ios-widget:read:v1:" + payload).digest("base64url");
}

@Controller("dashboard/widget")
@Throttle({ default: { limit: 20, ttl: 60000 } })
export class WidgetController {
  constructor(private readonly prisma: PrismaService, private readonly trust: TrustService) {}

  @Get("access")
  @UseGuards(OwnerAuthGuard)
  @Header("Cache-Control", "private, no-store")
  access(@CurrentAuth() auth: OwnerAuthContext) {
    const expires = Date.now() + 7 * 86400000;
    const payload = [auth.sessionId, auth.memberId, auth.businessId, expires].join(".");
    return ok({ token: payload + "." + signature(payload), expires });
  }

  @Get()
  @Header("Cache-Control", "private, no-store")
  async summary(@Headers("authorization") authorization?: string) {
    const match = /^Bearer (([a-zA-Z0-9_-]{1,64})\.([a-zA-Z0-9_-]{1,64})\.([a-zA-Z0-9_-]{1,64})\.(\d{13}))\.([\w-]{43})$/.exec(authorization ?? "");
    if (!match || !timingSafeEqual(Buffer.from(signature(match[1])), Buffer.from(match[6])) ||
        Number(match[5]) <= Date.now()) throw new UnauthorizedException();
    const [, , sessionId, memberId, businessId] = match;
    const session = await this.prisma.ownerSession.findUnique({
      where: { id: sessionId }, select: { userId: true, expiresAt: true, revokedAt: true },
    });
    const now = new Date();
    if (!session || session.revokedAt || session.expiresAt <= now) throw new UnauthorizedException();
    const member = await this.prisma.businessMember.findFirst({
      where: { id: memberId, businessId, userId: session.userId, status: "ACTIVE" },
      select: { role: true, permissionOverrides: { select: { capability: true, allowed: true } },
        business: { select: { platformStatus: true, preferences: { select: {
          currency: true, timezone: true, dailyDigestWeekdays: true, lowStockThreshold: true,
        } } } } },
    });
    if (!member || member.business.platformStatus === "SUSPENDED") throw new UnauthorizedException();
    const allowed = resolveCapabilities(member.role, member.permissionOverrides);
    const prefs = member.business.preferences;
    const zone = prefs?.timezone || "Africa/Lagos";
    const today = businessDay(now, zone);
    const days = prefs?.dailyDigestWeekdays?.length ? prefs.dailyDigestWeekdays : [1,2,3,4,5];
    const working = days.includes(new Date(today + "T00:00:00Z").getUTCDay());
    const [orders, stock, deliveries, sales, care] = await Promise.all([
      allowed.includes("ORDER_READ") ? this.prisma.orderRequest.count({ where: { businessId,
        status: { in: ["SENT", "ACCEPTED", "NEEDS_CHANGES"] } } }) : undefined,
      allowed.includes("CATALOG_READ") ? this.prisma.product.count({ where: { businessId,
        status: "ACTIVE", stockCount: { lte: Math.max(1, prefs?.lowStockThreshold || 5), not: null } } }) : undefined,
      allowed.includes("DELIVERY_READ") ? this.prisma.delivery.count({ where: { businessId,
        status: { in: ["PREPARING", "READY_FOR_PICKUP", "IN_TRANSIT", "DELIVERED"] } } }) : undefined,
      allowed.includes("SALE_READ") ? this.prisma.$queryRaw<{ total: string; count: number }[]>`
        SELECT COALESCE(SUM(total),0)::text AS total, COUNT(*)::int AS count
        FROM sales WHERE "businessId" = ${businessId} AND status = 'COMPLETED'
        AND "paymentStatus" <> 'REFUNDED' AND "soldAt" <= ${now}
        AND "soldAt" >= (${today}::date::timestamp AT TIME ZONE ${zone} AT TIME ZONE 'UTC')` : undefined,
      working ? this.trust.activityRollup(businessId) : undefined,
    ]);
    const streakDue = care && !care.inventoryCheckedToday && !care.customerCareCompletedToday
      ? currentWorkingDayStreak(care.careDays, today, days) : undefined;
    return ok({ timestamp: now.getTime(), orders, stock, deliveries, sales: sales?.[0]?.count,
      total: sales?.[0]?.total, currency: sales ? prefs?.currency || "NGN" : undefined, zone, streakDue });
  }
}
