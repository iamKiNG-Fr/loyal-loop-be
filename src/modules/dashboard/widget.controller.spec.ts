import { afterEach, describe, expect, it, vi } from "vitest";
import { WidgetController } from "./widget.controller";

function setup() {
  vi.stubEnv("SESSION_HASH_SECRET", "unit-test-only");
  const session = { userId: "u", revokedAt: null as Date | null, expiresAt: new Date(Date.now() + 86400000) };
  const member = { role: "VIEWER", permissionOverrides: [{ capability: "SALE_READ", allowed: false }],
    business: { platformStatus: "ACTIVE", preferences: { dailyDigestWeekdays: [0,1,2,3,4,5,6] } } };
  const db = {
    ownerSession: { findUnique: vi.fn().mockResolvedValue(session) },
    businessMember: { findFirst: vi.fn().mockResolvedValue(member) },
    orderRequest: { count: vi.fn().mockResolvedValue(3) }, delivery: { count: vi.fn().mockResolvedValue(1) },
    product: { count: vi.fn().mockResolvedValue(0) }, $queryRaw: vi.fn(),
  };
  const trust = { activityRollup: vi.fn().mockResolvedValue({ inventoryCheckedToday: true, careDays: [] }) };
  const controller = new WidgetController(db as never, trust as never);
  const auth = { sessionId: "session", businessId: "shop", memberId: "member" } as never;
  const token = "Bearer " + controller.access(auth).data!.token;
  return { session, member, db, controller, token, trust };
}
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
describe("widget read scope", () => {
  it("rejects missing, altered and expired access before database reads", async () => {
    vi.useFakeTimers();
    const { controller, token, db } = setup();
    for (const key of [undefined, token.replace("shop", "other"), token.slice(0,-2)]) {
      await expect(controller.summary(key)).rejects.toMatchObject({ status: 401 });
    }
    vi.advanceTimersByTime(8 * 86400000);
    await expect(controller.summary(token)).rejects.toMatchObject({ status: 401 });
    expect(db.ownerSession.findUnique).not.toHaveBeenCalled();
  });
  it("respects logout, membership removal, expiration and suspension", async () => {
    const { controller, session, member, token, db } = setup();
    session.revokedAt = new Date();
    await expect(controller.summary(token)).rejects.toMatchObject({ status: 401 });
    session.revokedAt = null;
    db.businessMember.findFirst.mockResolvedValueOnce(null);
    await expect(controller.summary(token)).rejects.toMatchObject({ status: 401 });
    member.business.platformStatus = "SUSPENDED";
    await expect(controller.summary(token)).rejects.toMatchObject({ status: 401 });
    session.expiresAt = new Date(0);
    await expect(controller.summary(token)).rejects.toMatchObject({ status: 401 });
    expect(db.orderRequest.count).not.toHaveBeenCalled();
  });
  it("limits counts to the active shop and omits restricted sales and completed reminders", async () => {
    const { controller, token, db, trust } = setup();
    const result = await controller.summary(token);
    expect(JSON.parse(JSON.stringify(result.data))).toEqual({ orders: 3, deliveries: 1, stock: 0, zone: "Africa/Lagos", timestamp: expect.any(Number) });
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.businessMember.findFirst.mock.calls[0][0].where).toEqual({ businessId: "shop", id: "member", status: "ACTIVE", userId: "u" });
    expect(db.orderRequest.count.mock.calls[0][0].where.businessId).toBe("shop");
    trust.activityRollup.mockResolvedValue({ careDays: [] });
    expect((await controller.summary(token)).data?.streakDue).toBe(0);
  });
});
