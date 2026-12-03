import { describe, expect, it, vi } from "vitest";
import { hmacPrivateValue } from "../../common/crypto.util";
import { AuthService } from "./auth.service";

function createService() {
  const prisma = {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    business: {
      findFirst: vi.fn(),
    },
    businessMember: {
      findMany: vi.fn(),
    },
    businessSlugHistory: {
      findUnique: vi.fn(),
    },
    ownerOtpChallenge: {
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    onboardingEmailChallenge: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    ownerSession: {
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    passwordRecoveryToken: {
      create: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  };
  const config = {
    get: vi.fn((key: string, fallback: unknown) =>
      key === "SESSION_HASH_SECRET" ? "test-session-secret" : fallback,
    ),
  };
  const mail = {
    sendOnboardingEmailVerification: vi.fn(),
    sendPasswordResetEmail: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (work: unknown) =>
    Array.isArray(work)
      ? Promise.all(work)
      : (work as (tx: typeof prisma) => Promise<unknown>)(prisma),
  );
  const otpProvider = {
    start: vi.fn(),
    verify: vi.fn(),
  };
  const founding = {
    resolveRegistrationGrant: vi.fn().mockReturnValue(null),
    redeemInTransaction: vi.fn(),
  };
  return {
    config,
    founding,
    mail,
    otpProvider,
    prisma,
    service: new AuthService(
      prisma as never,
      config as never,
      mail as never,
      founding as never,
      otpProvider,
    ),
  };
}

describe("AuthService workspaces", () => {
  it("returns every active membership with its business and resolved capabilities", async () => {
    const { prisma, service } = createService();
    prisma.businessMember.findMany.mockResolvedValue([
      {
        id: "member-1",
        role: "OWNER",
        permissionOverrides: [],
        business: { id: "business-1", name: "First shop", slug: "first-shop" },
      },
      {
        id: "member-2",
        role: "SALES",
        permissionOverrides: [],
        business: { id: "business-2", name: "Second shop", slug: "second-shop" },
      },
    ]);

    const result = await service.workspaces({
      businessId: "business-1",
      role: "OWNER",
      sessionId: "session-1",
      userId: "user-1",
    });

    expect(result).toHaveLength(2);
    expect(result[1]).toMatchObject({
      memberId: "member-2",
      role: "SALES",
      business: { id: "business-2" },
    });
    expect(prisma.businessMember.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "ACTIVE", userId: "user-1" },
    }));
  });
});

describe("AuthService password recovery", () => {
  it("retires older links before sending a one-time reset link", async () => {
    const { mail, prisma, service } = createService();
    prisma.user.findUnique.mockResolvedValue({ id: "user-1", email: "owner@example.com", name: "Ada" });
    prisma.passwordRecoveryToken.updateMany.mockResolvedValue({ count: 1 });
    prisma.passwordRecoveryToken.create.mockResolvedValue({ id: "reset-1" });
    mail.sendPasswordResetEmail.mockResolvedValue(undefined);

    await service.requestPasswordReset(" OWNER@example.com ");

    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { email: "owner@example.com" } });
    expect(prisma.passwordRecoveryToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: "user-1", usedAt: null },
    }));
    expect(mail.sendPasswordResetEmail).toHaveBeenCalledWith(expect.objectContaining({
      name: "Ada",
      to: "owner@example.com",
      token: expect.any(String),
    }));
  });

  it("invalidates a generated link when email delivery fails without exposing the account", async () => {
    const { mail, prisma, service } = createService();
    prisma.user.findUnique.mockResolvedValue({ id: "user-1", email: "owner@example.com", name: "Ada" });
    prisma.passwordRecoveryToken.updateMany.mockResolvedValue({ count: 0 });
    prisma.passwordRecoveryToken.create.mockResolvedValue({ id: "reset-1" });
    mail.sendPasswordResetEmail.mockRejectedValue(new Error("provider unavailable"));

    await expect(service.requestPasswordReset("owner@example.com")).resolves.toBeUndefined();
    expect(prisma.passwordRecoveryToken.update).toHaveBeenCalledWith({
      where: { id: "reset-1" },
      data: { usedAt: expect.any(Date) },
    });
  });
});

describe("AuthService onboarding email verification", () => {
  it("sends a six-digit code while persisting only its keyed hash", async () => {
    const { mail, prisma, service } = createService();
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.onboardingEmailChallenge.create.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({ ...data, createdAt: new Date() }),
    );
    mail.sendOnboardingEmailVerification.mockResolvedValue(undefined);

    const result = await service.startOnboardingEmail(" Owner@Example.com ");

    const sent = mail.sendOnboardingEmailVerification.mock.calls[0][0];
    const created = prisma.onboardingEmailChallenge.create.mock.calls[0][0].data;
    expect(sent).toMatchObject({
      code: expect.stringMatching(/^\d{6}$/),
      expiresInMinutes: 10,
      to: "owner@example.com",
    });
    expect(created.email).toBe("owner@example.com");
    expect(created.codeHash).not.toBe(sent.code);
    expect(created.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.challengeId).toBe(created.id);
  });

  it("rejects duplicate starts before either provider sends and returns a measured retry time", async () => {
    const { service, prisma, mail, otpProvider } = createService();
    const recent = [{ createdAt: new Date(Date.now() - 1_000) }];
    prisma.onboardingEmailChallenge.findMany.mockResolvedValue(recent);
    prisma.ownerOtpChallenge.findMany.mockResolvedValue(recent);
    for (const start of [() => service.startOnboardingEmail("early@example.com"), () => service.startOnboardingWhatsapp("+2348012345678")]) {
      await expect(start()).rejects.toMatchObject({ status: 429, response: { retryAfterSeconds: expect.any(Number) } });
    }
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(mail.sendOnboardingEmailVerification).not.toHaveBeenCalled();
    expect(otpProvider.start).not.toHaveBeenCalled();
  });

  it("limits repeat deliveries to one recipient even after the short resend wait", async () => {
    const { service, prisma, mail } = createService();
    const now = Date.now();
    prisma.onboardingEmailChallenge.findMany.mockResolvedValue([1, 2, 3, 4].map(n => ({ createdAt: new Date(now - n * 70_000) })));
    await expect(service.startOnboardingEmail("Early@Example.com")).rejects.toMatchObject({ status: 429 });
    expect(prisma.onboardingEmailChallenge.findMany.mock.calls[0][0].where.email).toBe("early@example.com");
    expect(mail.sendOnboardingEmailVerification).not.toHaveBeenCalled();
  });

  it("returns the next available send time when this email fills the rolling window", async () => {
    const { service, prisma } = createService();
    const now = Date.now();
    prisma.onboardingEmailChallenge.findMany.mockResolvedValue([1, 2, 3].map(n => ({ createdAt: new Date(now - n * 70_000) })));
    prisma.onboardingEmailChallenge.create.mockResolvedValue({ id: "fourth", createdAt: new Date(now) });
    const result = await service.startOnboardingEmail("owner@example.com");
    expect(result.resendAt.getTime()).toBe(now - 210_000 + 600_000);
  });

  it("preserves an earlier code when a replacement email fails to send", async () => {
    const { service, prisma, mail } = createService();
    prisma.onboardingEmailChallenge.create.mockResolvedValue({ id: "new", createdAt: new Date() });
    mail.sendOnboardingEmailVerification.mockRejectedValue(new Error("offline"));
    await expect(service.startOnboardingEmail("owner@example.com")).rejects.toMatchObject({ status: 503 });
    expect(prisma.onboardingEmailChallenge.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.onboardingEmailChallenge.updateMany.mock.calls[0][0].where.id).toBe("new");
  });

  it("verifies the matching email code and extends a short registration proof", async () => {
    const { prisma, service } = createService();
    const challengeId = "email-challenge-1";
    prisma.onboardingEmailChallenge.findUnique.mockResolvedValue({
      id: challengeId,
      email: "owner@example.com",
      codeHash: hmacPrivateValue(
        `onboarding-email:${challengeId}:123456`,
        "test-session-secret",
      ),
      attempts: 0,
      consumedAt: null,
      verifiedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const result = await service.verifyOnboardingEmail(challengeId, "123456");

    expect(result).toMatchObject({
      challengeId,
      expiresAt: expect.any(Date),
      verifiedAt: expect.any(Date),
    });
    expect(prisma.onboardingEmailChallenge.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: challengeId,
        verifiedAt: null,
        consumedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      data: {
        expiresAt: expect.any(Date),
        verifiedAt: expect.any(Date),
      },
    });
  });

  it("counts an incorrect code without marking the challenge verified", async () => {
    const { prisma, service } = createService();
    const challengeId = "email-challenge-2";
    prisma.onboardingEmailChallenge.findUnique.mockResolvedValue({
      id: challengeId,
      email: "owner@example.com",
      codeHash: hmacPrivateValue(
        `onboarding-email:${challengeId}:123456`,
        "test-session-secret",
      ),
      attempts: 0,
      consumedAt: null,
      verifiedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(service.verifyOnboardingEmail(challengeId, "654321"))
      .rejects.toThrow("Invalid verification code");

    expect(prisma.onboardingEmailChallenge.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.onboardingEmailChallenge.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { attempts: { increment: 1 } },
      }),
    );
  });
});

describe("AuthService WhatsApp owner sign-in", () => {
  it("starts a development onboarding challenge without requiring an owner account", async () => {
    const { otpProvider, prisma, service } = createService();
    otpProvider.start.mockResolvedValue({
      provider: "internal-sandbox",
      reference: "sandbox:salt:hashed-code",
      expiresAt: new Date("2026-07-02T12:30:00.000Z"),
    });
    prisma.ownerOtpChallenge.create.mockResolvedValue({ id: "onboarding-otp-1", createdAt: new Date() });
    prisma.ownerOtpChallenge.update.mockResolvedValue({
      id: "onboarding-otp-1",
      expiresAt: new Date("2026-07-02T12:30:00.000Z"),
    });

    const result = await service.startOnboardingWhatsapp("+2348012345678");

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { phone: "+2348012345678" },
      select: { id: true },
    });
    expect(otpProvider.start).toHaveBeenCalledWith("+2348012345678");
    expect(prisma.ownerOtpChallenge.updateMany).toHaveBeenCalledWith({
      where: {
        phone: "+2348012345678",
        purpose: "ONBOARDING",
        verifiedAt: null,
        createdAt: { lt: expect.any(Date) },
        expiresAt: { gt: expect.any(Date) },
      },
      data: { expiresAt: expect.any(Date) },
    });
    expect(result.challengeId).toBe("onboarding-otp-1");
  });

  it("does not send an onboarding code to a phone that already owns a workspace", async () => {
    const { otpProvider, prisma, service } = createService();
    prisma.user.findUnique.mockResolvedValue({ id: "user-1" });

    await expect(service.startOnboardingWhatsapp("+2348012345678"))
      .rejects.toThrow("already belongs to a Loyal Loop business");
    expect(otpProvider.start).not.toHaveBeenCalled();
  });

  it("verifies a pre-account onboarding phone without creating a session", async () => {
    const { otpProvider, prisma, service } = createService();
    prisma.ownerOtpChallenge.findUnique.mockResolvedValue({
      id: "onboarding-otp-1",
      userId: null,
      phone: "+2348012345678",
      providerReference: "sandbox:salt:hashed-code",
      attempts: 0,
      verifiedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    otpProvider.verify.mockResolvedValue(true);

    const result = await service.verifyOnboardingWhatsapp(
      "onboarding-otp-1",
      "123456",
    );

    expect(result.challengeId).toBe("onboarding-otp-1");
    expect(prisma.ownerOtpChallenge.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "onboarding-otp-1",
        userId: null,
        verifiedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      data: {
        verifiedAt: expect.any(Date),
        expiresAt: expect.any(Date),
      },
    });
    expect(prisma.ownerSession.create).not.toHaveBeenCalled();
  });

  it("starts verification only for an eligible owner phone", async () => {
    const { otpProvider, prisma, service } = createService();
    prisma.user.findUnique.mockResolvedValue({ id: "user-1" });
    otpProvider.start.mockResolvedValue({
      provider: "internal-sandbox",
      reference: "sandbox:salt:hashed-code",
      expiresAt: new Date("2026-07-02T12:30:00.000Z"),
    });
    prisma.ownerOtpChallenge.create.mockResolvedValue({
      id: "otp-1",
      expiresAt: new Date("2026-07-02T12:30:00.000Z"),
    });

    const result = await service.startWhatsapp("+2348012345678");

    expect(otpProvider.start).toHaveBeenCalledWith("+2348012345678");
    expect(result).toMatchObject({
      challengeId: "otp-1",
    });
    expect(result).not.toHaveProperty("developmentCode");
    expect(prisma.ownerOtpChallenge.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ purpose: "LOGIN", userId: "user-1" }),
    }));
  });

  it("creates an owner session after a valid WhatsApp code", async () => {
    const { otpProvider, prisma, service } = createService();
    prisma.ownerOtpChallenge.findUnique.mockResolvedValue({
      id: "otp-1",
      userId: "user-1",
      phone: "+2348012345678",
      providerReference: "sandbox:salt:hashed-code",
      attempts: 0,
      verifiedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    otpProvider.verify.mockResolvedValue(true);
    prisma.user.findUnique.mockResolvedValue({
      id: "user-1",
      name: "Francis King",
      email: "demo@useloyalloop.com",
      phone: "+2348012345678",
      memberships: [{
        business: { id: "business-1", name: "King's Store Demo" },
      }],
    });
    prisma.ownerSession.create.mockResolvedValue({ id: "session-1" });

    const result = await service.verifyWhatsapp(
      "otp-1",
      "123456",
      { userAgent: "test" },
    );

    expect(otpProvider.verify).toHaveBeenCalledWith(
      "sandbox:salt:hashed-code",
      "+2348012345678",
      "123456",
    );
    expect(result.user.name).toBe("Francis King");
    expect(result.business).toMatchObject({ id: "business-1" });
    expect(result.session.id).toBe("session-1");
  });

  it("rejects registration when the verified phone proof cannot be claimed", async () => {
    const { prisma, service } = createService();
    const businessCreate = vi.fn();
    const verifiedAt = new Date();
    const userCreate = vi.fn().mockResolvedValue({ id: "user-1" });
    prisma.$transaction = vi.fn(async (work) => work({
      business: { create: businessCreate },
      onboardingEmailChallenge: {
        findUnique: vi.fn().mockResolvedValue({
          id: "email-proof",
          email: "owner@example.test",
          consumedAt: null,
          verifiedAt,
          expiresAt: new Date(Date.now() + 60_000),
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      ownerOtpChallenge: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      user: { create: userCreate },
    }));

    await expect(service.register({
      businessName: "Fixture Shop",
      category: "Retail",
      contacts: [{ platform: "WHATSAPP", value: "+2348012345678", isPrimary: true }],
      email: "owner@example.test",
      emailVerificationChallengeId: "email-proof",
      location: "Lagos",
      ownerName: "Fixture Owner",
      password: "secure-password",
      phoneVerificationChallengeId: "unclaimed-proof",
      slug: "fixture-shop",
    }, {})).rejects.toThrow("Verify this WhatsApp number again");

    expect(businessCreate).not.toHaveBeenCalled();
    expect(userCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: "owner@example.test",
        emailVerifiedAt: verifiedAt,
      }),
    });
  });

  it("rejects registration before creating a user when email proof is missing", async () => {
    const { prisma, service } = createService();
    const userCreate = vi.fn();
    prisma.$transaction = vi.fn(async (work) => work({
      onboardingEmailChallenge: {
        findUnique: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn(),
      },
      user: { create: userCreate },
    }));

    await expect(service.register({
      businessName: "Fixture Shop",
      category: "Retail",
      contacts: [{ platform: "WHATSAPP", value: "+2348012345678", isPrimary: true }],
      email: "owner@example.test",
      emailVerificationChallengeId: "missing-email-proof",
      location: "Lagos",
      ownerName: "Fixture Owner",
      password: "secure-password",
      phoneVerificationChallengeId: "phone-proof",
      slug: "fixture-shop",
    }, {})).rejects.toThrow("Verify this email address again");

    expect(userCreate).not.toHaveBeenCalled();
  });
});
