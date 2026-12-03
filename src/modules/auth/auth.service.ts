import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { businessRegions } from "../../common/business-currency";
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  createOpaqueToken,
  createPublicCardId,
  hashToken,
  hmacPrivateValue,
} from "../../common/crypto.util";
import {
  hashPassword,
  needsPasswordRehash,
  verifyPassword,
  verifyPasswordOrDummy,
} from "../../common/password.util";
import type { OwnerAuthContext } from "../../common/request-context";
import { Prisma } from "../../generated/prisma/client";
import type {
  BusinessCapability,
  BusinessRole,
} from "../../generated/prisma/client";
import { resolveCapabilities } from "../../common/auth/capabilities";
import { MailService } from "../mail/mail.service";
import { OTP_PROVIDER, type OtpProvider } from "../customer-auth/otp-provider";
import { normalizeE164 } from "../messaging/twilio-whatsapp.provider";
import { PrismaService } from "../prisma/prisma.service";
import { FoundingCircleService } from "../founding-circle/founding-circle.service";
import { ChangePasswordDto, ResetPasswordDto } from "./dto/password.dto";
import { RegisterOwnerDto } from "./dto/register-owner.dto";

type SessionMeta = {
  userAgent?: string;
  ipHash?: string;
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
    private readonly founding: FoundingCircleService,
    @Inject(OTP_PROVIDER) private readonly otpProvider: OtpProvider,
  ) {}

  async inspectTeamInvitation(token: string) {
    const invitation = await this.prisma.businessInvitation.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { business: { select: { name: true, slug: true } } },
    });
    if (
      !invitation ||
      invitation.acceptedAt ||
      invitation.revokedAt ||
      invitation.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException("Invitation is invalid or expired");
    }
    const existingAccount = Boolean(await this.prisma.user.findUnique({
      where: { email: invitation.email },
      select: { id: true },
    }));
    return {
      business: invitation.business,
      email: invitation.email,
      existingAccount,
      expiresAt: invitation.expiresAt,
      name: invitation.name,
      role: invitation.role,
    };
  }

  async registerTeamInvitation(token: string, password: string, meta: SessionMeta) {
    const invitation = await this.prisma.businessInvitation.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { business: true },
    });
    if (
      !invitation ||
      invitation.acceptedAt ||
      invitation.revokedAt ||
      invitation.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException("Invitation is invalid or expired");
    }
    const existing = await this.prisma.user.findUnique({ where: { email: invitation.email } });
    if (existing) {
      throw new ConflictException("An account already uses this email. Sign in to accept the invitation.");
    }
    const passwordHash = await hashPassword(password);
    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: invitation.name.trim(),
          email: invitation.email,
          emailVerifiedAt: new Date(),
          passwordHash,
        },
      });
      const membership = await tx.businessMember.create({
        data: {
          businessId: invitation.businessId,
          userId: user.id,
          role: invitation.role,
          status: "ACTIVE",
          invitedAt: invitation.createdAt,
          joinedAt: new Date(),
        },
      });
      const claimed = await tx.businessInvitation.updateMany({
        where: {
          id: invitation.id,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { acceptedAt: new Date() },
      });
      if (claimed.count !== 1) throw new UnauthorizedException("Invitation was already used");
      return { user, membership };
    });
    const business = await this.prisma.business.findUniqueOrThrow({
      where: { id: invitation.businessId },
      include: { preferences: true, contacts: true, logoAsset: true, coverAsset: true },
    });
    const session = await this.createSession(result.user.id, meta);
    return {
      ...this.safeIdentity(result.user, business, result.membership),
      session,
    };
  }

  async register(dto: RegisterOwnerDto, meta: SessionMeta, rawGrant?: string) {
    if (dto.allowedPaymentMethods?.length === 0) {
      throw new BadRequestException("Choose at least one accepted payment method");
    }
    if (dto.defaultPaymentMethod && dto.allowedPaymentMethods && !dto.allowedPaymentMethods.includes(dto.defaultPaymentMethod)) {
      throw new BadRequestException("Default payment method must be accepted by the business");
    }
    const passwordHash = await hashPassword(dto.password);
    const ownerPhone = primaryWhatsappPhone(dto.contacts);
    if (!ownerPhone) {
      throw new BadRequestException(
        "Add and verify a WhatsApp number before creating the business",
      );
    }
    const normalizedEmail = dto.email.trim().toLowerCase();
    const [emailOwner, phoneOwner, slugOwner, historicalSlug] = await Promise.all([
      this.prisma.user.findUnique({ where: { email: normalizedEmail }, select: { id: true } }),
      this.prisma.user.findUnique({ where: { phone: ownerPhone }, select: { id: true } }),
      this.prisma.business.findFirst({ where: { slug: dto.slug }, select: { id: true } }),
      this.prisma.businessSlugHistory.findUnique({ where: { slug: dto.slug }, select: { id: true } }),
    ]);
    if (emailOwner) {
      throw new ConflictException("This email already has a Loyal Loop account. Sign in instead.");
    }
    if (phoneOwner) {
      throw new ConflictException("This WhatsApp number already belongs to a Loyal Loop business. Sign in instead.");
    }
    if (slugOwner || historicalSlug) {
      throw new ConflictException("That shop link is already taken. Choose another one.");
    }
    const foundingGrant = this.founding.resolveRegistrationGrant(rawGrant);
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const emailVerification = await tx.onboardingEmailChallenge.findUnique({
          where: { id: dto.emailVerificationChallengeId },
        });
        if (
          !emailVerification ||
          emailVerification.email !== normalizedEmail ||
          !emailVerification.verifiedAt ||
          emailVerification.consumedAt ||
          emailVerification.expiresAt.getTime() <= Date.now()
        ) {
          throw new BadRequestException(
            "Verify this email address again before creating the business",
          );
        }
        const claimedEmailVerification =
          await tx.onboardingEmailChallenge.updateMany({
            where: {
              id: emailVerification.id,
              email: normalizedEmail,
              verifiedAt: { not: null },
              consumedAt: null,
              expiresAt: { gt: new Date() },
            },
            data: { consumedAt: new Date() },
          });
        if (claimedEmailVerification.count !== 1) {
          throw new BadRequestException(
            "Verify this email address again before creating the business",
          );
        }
        const user = await tx.user.create({
          data: {
            name: dto.ownerName.trim(),
            email: normalizedEmail,
            emailVerifiedAt: emailVerification.verifiedAt,
            passwordHash,
            phone: ownerPhone,
          },
        });
        const claimedVerification = await tx.ownerOtpChallenge.updateMany({
          where: {
            id: dto.phoneVerificationChallengeId,
            phone: ownerPhone,
            userId: null,
            verifiedAt: { not: null },
            expiresAt: { gt: new Date() },
          },
          data: { userId: user.id },
        });
        if (claimedVerification.count !== 1) {
          throw new BadRequestException(
            "Verify this WhatsApp number again before creating the business",
          );
        }
        const business = await tx.business.create({
          data: {
            ownerId: user.id,
            name: dto.businessName.trim(),
            slug: dto.slug,
            publicCardId: createPublicCardId(),
            category: dto.category,
            categoryDetail: dto.categoryDetail,
            location: dto.location,
            storeStatus: "SETTING_UP",
            pledgeSignature: dto.pledgeSignature,
            pledgedAt: dto.pledgeSignature ? new Date() : undefined,
            preferences: {
              create: {
                theme: dto.theme ?? "LOYAL_PURPLE",
                ...businessRegions[dto.countryCode ?? "NG"],
                deliveryCountries: [dto.countryCode ?? "NG"],
                allowedPaymentMethods: dto.allowedPaymentMethods,
                defaultPaymentMethod: dto.defaultPaymentMethod,
              },
            },
            contacts: dto.contacts?.length
              ? {
                  create: dto.contacts.map((contact, index) => ({
                    platform: contact.platform,
                    value: contact.value.trim(),
                    isPrimary: contact.isPrimary ?? index === 0,
                    sortOrder: index,
                  })),
                }
              : undefined,
            members: {
              create: {
                userId: user.id,
                role: "OWNER",
                status: "ACTIVE",
                joinedAt: new Date(),
              },
            },
            activityEvents: {
              create: [
                {
                  actorId: user.id,
                  type: "BUSINESS_CREATED",
                  title: "Business created",
                },
                ...(dto.pledgeSignature
                  ? [
                      {
                        actorId: user.id,
                        type: "OWNER_PLEDGED" as const,
                        title: "Owner pledge completed",
                      },
                    ]
                  : []),
              ],
            },
          },
          include: { preferences: true, contacts: true },
        });
        await this.founding.redeemInTransaction(tx, foundingGrant, {
          businessId: business.id,
          email: user.email,
          phone: ownerPhone,
          userId: user.id,
        });
        return { user, business };
      });
      const session = await this.createSession(result.user.id, meta);
      return {
        ...this.safeIdentity(result.user, result.business, { role: "OWNER" }),
        session,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const target = Array.isArray(error.meta?.target)
          ? error.meta.target.join(" ")
          : String(error.meta?.target ?? "");
        if (target.includes("phone")) {
          throw new ConflictException("This WhatsApp number already belongs to a Loyal Loop business. Sign in instead.");
        }
        if (target.includes("slug")) {
          throw new ConflictException("That shop link is already taken. Choose another one.");
        }
        throw new ConflictException("This email already has a Loyal Loop account. Sign in instead.");
      }
      throw error;
    }
  }

  async login(email: string, password: string, meta: SessionMeta) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      include: {
        avatarAsset: true,
        memberships: {
          where: { status: "ACTIVE" },
          include: {
            permissionOverrides: true,
            business: {
              include: {
                preferences: true,
                contacts: true,
                logoAsset: true,
                coverAsset: true,
              },
            },
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    const passwordValid = await verifyPasswordOrDummy(
      password,
      user?.passwordHash,
    );
    if (!user || !passwordValid) {
      throw new UnauthorizedException("Invalid email or password");
    }
    if (needsPasswordRehash(user.passwordHash)) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(password) },
      });
    }
    const membership = user.memberships[0];
    if (!membership) throw new UnauthorizedException("No active business");
    const session = await this.createSession(user.id, meta);
    return {
      ...this.safeIdentity(user, membership.business, membership),
      session,
    };
  }

  async startWhatsapp(phone: string) {
    const normalizedPhone = normalizeE164(phone);
    const user = await this.prisma.user.findUnique({
      where: { phone: normalizedPhone },
      select: { id: true },
    });
    if (!user) {
      throw new UnauthorizedException(
        "No business workspace uses this as its primary WhatsApp number",
      );
    }

    const started = await this.otpProvider.start(normalizedPhone);
    const challenge = await this.prisma.$transaction(async (tx) => {
      await tx.ownerOtpChallenge.updateMany({
        where: {
          userId: user.id,
          purpose: "LOGIN",
          verifiedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { expiresAt: new Date() },
      });
      return tx.ownerOtpChallenge.create({
        data: {
          userId: user.id,
          phone: normalizedPhone,
          provider: started.provider,
          providerReference: started.reference,
          expiresAt: started.expiresAt,
          purpose: "LOGIN",
        },
      });
    });
    return {
      challengeId: challenge.id,
      expiresAt: challenge.expiresAt,
    };
  }

  async startOnboardingWhatsapp(phone: string) {
    const normalizedPhone = normalizeE164(phone);
    const existing = await this.prisma.user.findUnique({
      where: { phone: normalizedPhone },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        "This WhatsApp number already belongs to a Loyal Loop business. Sign in instead.",
      );
    }
    // Reserve before contacting the provider. A pending reservation cannot be verified.
    const { reservation, resendAt } = await this.prisma.$transaction(async (tx) => {
      const resendAt = await this.checkOnboardingSendWindow(tx, "phone", normalizedPhone);
      const reservation = await tx.ownerOtpChallenge.create({
        data: {
          phone: normalizedPhone,
          purpose: "ONBOARDING",
          provider: "pending",
          providerReference: `pending:${randomUUID()}`,
          expiresAt: new Date(0),
        },
      });
      return { reservation, resendAt };
    });
    const started = await this.otpProvider.start(normalizedPhone);
    const challenge = await this.prisma.$transaction(async (tx) => {
      await this.lockOnboardingDestination(tx, "phone", normalizedPhone);
      const newer = await tx.ownerOtpChallenge.findFirst({
        where: { phone: normalizedPhone, purpose: "ONBOARDING", createdAt: { gt: reservation.createdAt }, provider: { not: "pending" } },
        select: { id: true },
      });
      if (newer) throw new ConflictException("A more recent WhatsApp code was sent. Use the latest one.");
      // Verify may reuse its reference for a resend within the same code lifetime.
      await tx.ownerOtpChallenge.updateMany({
        where: { phone: normalizedPhone, purpose: "ONBOARDING", providerReference: started.reference },
        data: { providerReference: `retired:${reservation.id}` },
      });
      await tx.ownerOtpChallenge.updateMany({
        where: {
          phone: normalizedPhone, purpose: "ONBOARDING", verifiedAt: null,
          createdAt: { lt: reservation.createdAt }, expiresAt: { gt: new Date() },
        },
        data: { expiresAt: new Date() },
      });
      return tx.ownerOtpChallenge.update({
        where: { id: reservation.id },
        data: { provider: started.provider, providerReference: started.reference, expiresAt: started.expiresAt },
      });
    });
    return { challengeId: challenge.id, expiresAt: challenge.expiresAt, resendAt };
  }

  async checkOnboardingAvailability(email?: string) {
    const normalizedEmail = email?.trim().toLowerCase();
    const existing = normalizedEmail
      ? await this.prisma.user.findUnique({
          where: { email: normalizedEmail },
          select: { id: true },
        })
      : null;
    return { emailAvailable: !existing };
  }

  async startOnboardingEmail(email: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        "This email already has a Loyal Loop account. Sign in instead.",
      );
    }

    const challengeId = randomUUID();
    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    const expiresInMinutes = this.onboardingEmailCodeMinutes();
    const expiresAt = new Date(Date.now() + expiresInMinutes * 60_000);
    const codeHash = this.hashOnboardingEmailCode(challengeId, code);
    const { challenge, resendAt } = await this.prisma.$transaction(async (tx) => {
      const resendAt = await this.checkOnboardingSendWindow(tx, "email", normalizedEmail);
      const challenge = await tx.onboardingEmailChallenge.create({
        data: {
          id: challengeId,
          email: normalizedEmail,
          codeHash,
          expiresAt,
        },
      });
      return { challenge, resendAt };
    });

    try {
      await this.mail.sendOnboardingEmailVerification({
        code,
        expiresInMinutes,
        to: normalizedEmail,
      });
    } catch (error) {
      await this.prisma.onboardingEmailChallenge.updateMany({
        where: { id: challenge.id, verifiedAt: null, consumedAt: null },
        data: { expiresAt: new Date() },
      });
      this.logger.error(
        "Onboarding email verification delivery failed",
        error instanceof Error ? error.stack : undefined,
      );
      throw new ServiceUnavailableException(
        "We could not send the verification email. Check the address and try again.",
      );
    }

    // Keep the previous code usable if delivery fails, and preserve verified proofs.
    await this.prisma.onboardingEmailChallenge.updateMany({
      where: {
        email: normalizedEmail, verifiedAt: null, consumedAt: null,
        createdAt: { lt: challenge.createdAt }, expiresAt: { gt: new Date() },
      },
      data: { expiresAt: new Date() },
    });
    return { challengeId: challenge.id, expiresAt: challenge.expiresAt, resendAt };
  }

  private async lockOnboardingDestination(tx: Prisma.TransactionClient, channel: "email" | "phone", destination: string) {
    // Serialize database changes across API replicas without holding a lock during delivery.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`onboarding:${channel}:${destination}`}, 0))`;
  }

  private async checkOnboardingSendWindow(tx: Prisma.TransactionClient, channel: "email" | "phone", destination: string) {
    await this.lockOnboardingDestination(tx, channel, destination);
    const now = Date.now();
    const windowMs = 10 * 60_000;
    const createdAt = { gt: new Date(now - windowMs) };
    const query = { select: { createdAt: true }, orderBy: { createdAt: "desc" as const }, take: 4 };
    const recent = channel === "email"
      ? await tx.onboardingEmailChallenge.findMany({ ...query, where: { email: destination, createdAt } })
      : await tx.ownerOtpChallenge.findMany({ ...query, where: { phone: destination, purpose: "ONBOARDING", createdAt } });
    const cooldownMs = 60_000;
    const retryAt = Math.max(
      recent[0] ? recent[0].createdAt.getTime() + cooldownMs : 0,
      recent[3] ? recent[3].createdAt.getTime() + windowMs : 0,
    );
    if (retryAt > now) {
      throw new HttpException({
        message: "A code was requested recently. Check your messages before requesting another.",
        retryAfterSeconds: Math.ceil((retryAt - now) / 1000),
      }, 429);
    }
    // Include this reservation in the time displayed after a successful fourth send.
    return new Date(Math.max(now + cooldownMs, recent[2] ? recent[2].createdAt.getTime() + windowMs : 0));
  }

  async verifyOnboardingEmail(challengeId: string, code: string) {
    const challenge = await this.prisma.onboardingEmailChallenge.findUnique({
      where: { id: challengeId },
    });
    if (
      !challenge ||
      challenge.verifiedAt ||
      challenge.consumedAt ||
      challenge.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException("Verification challenge expired");
    }
    if (challenge.attempts >= 5) {
      throw new UnauthorizedException("Too many verification attempts");
    }

    const attempt = await this.prisma.onboardingEmailChallenge.updateMany({
      where: {
        id: challenge.id,
        verifiedAt: null,
        consumedAt: null,
        expiresAt: { gt: new Date() },
        attempts: { lt: 5 },
      },
      data: { attempts: { increment: 1 } },
    });
    if (attempt.count !== 1) {
      throw new UnauthorizedException("Verification challenge expired");
    }

    const submittedHash = this.hashOnboardingEmailCode(challenge.id, code);
    if (!equalHexHashes(challenge.codeHash, submittedHash)) {
      throw new UnauthorizedException("Invalid verification code");
    }

    const verifiedAt = new Date();
    const expiresAt = new Date(
      verifiedAt.getTime() + this.onboardingEmailProofMinutes() * 60_000,
    );
    const verified = await this.prisma.onboardingEmailChallenge.updateMany({
      where: {
        id: challenge.id,
        verifiedAt: null,
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { verifiedAt, expiresAt },
    });
    if (verified.count !== 1) {
      throw new UnauthorizedException("Verification challenge already used");
    }
    return { challengeId: challenge.id, expiresAt, verifiedAt };
  }

  async verifyOnboardingWhatsapp(challengeId: string, code: string) {
    const challenge = await this.prisma.ownerOtpChallenge.findUnique({
      where: { id: challengeId, purpose: "ONBOARDING" },
    });
    if (
      !challenge ||
      challenge.userId ||
      challenge.verifiedAt ||
      challenge.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException("Verification challenge expired");
    }
    if (challenge.attempts >= 5) {
      throw new UnauthorizedException("Too many verification attempts");
    }
    const attempt = await this.prisma.ownerOtpChallenge.updateMany({
      where: {
        id: challenge.id,
        userId: null,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
        attempts: { lt: 5 },
      },
      data: { attempts: { increment: 1 } },
    });
    if (attempt.count !== 1) {
      throw new UnauthorizedException("Verification challenge expired");
    }
    let approved: boolean;
    try {
      approved = await this.otpProvider.verify(challenge.providerReference, challenge.phone, code);
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429) {
        // The provider did not evaluate this PIN.
        await this.prisma.ownerOtpChallenge.updateMany({
          where: { id: challenge.id, attempts: { gt: 0 }, verifiedAt: null },
          data: { attempts: { decrement: 1 } },
        });
      }
      throw error;
    }
    if (!approved) throw new UnauthorizedException("Invalid verification code");

    const verifiedAt = new Date();
    const expiresAt = new Date(
      verifiedAt.getTime() + this.onboardingProofMinutes() * 60_000,
    );
    const claimed = await this.prisma.ownerOtpChallenge.updateMany({
      where: {
        id: challenge.id,
        userId: null,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { verifiedAt, expiresAt },
    });
    if (claimed.count !== 1) {
      throw new UnauthorizedException("Verification challenge already used");
    }
    return { challengeId: challenge.id, expiresAt, verifiedAt };
  }

  async verifyWhatsapp(
    challengeId: string,
    code: string,
    meta: SessionMeta,
  ) {
    const challenge = await this.prisma.ownerOtpChallenge.findUnique({
      where: { id: challengeId, purpose: "LOGIN" },
    });
    if (
      !challenge ||
      !challenge.userId ||
      challenge.verifiedAt ||
      challenge.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException("Verification challenge expired");
    }
    if (challenge.attempts >= 5) {
      throw new UnauthorizedException("Too many verification attempts");
    }

    const attempt = await this.prisma.ownerOtpChallenge.updateMany({
      where: {
        id: challenge.id,
        userId: challenge.userId,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
        attempts: { lt: 5 },
      },
      data: { attempts: { increment: 1 } },
    });
    if (attempt.count !== 1) {
      throw new UnauthorizedException("Verification challenge expired");
    }
    const approved = await this.otpProvider.verify(
      challenge.providerReference,
      challenge.phone,
      code,
    );
    if (!approved) throw new UnauthorizedException("Invalid verification code");

    const claimed = await this.prisma.ownerOtpChallenge.updateMany({
      where: {
        id: challenge.id,
        userId: challenge.userId,
        verifiedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { verifiedAt: new Date() },
    });
    if (claimed.count !== 1) {
      throw new UnauthorizedException("Verification challenge already used");
    }

    const user = await this.prisma.user.findUnique({
      where: { id: challenge.userId },
      include: {
        avatarAsset: true,
        memberships: {
          where: { status: "ACTIVE" },
          include: {
            permissionOverrides: true,
            business: {
              include: {
                preferences: true,
                contacts: true,
                logoAsset: true,
                coverAsset: true,
              },
            },
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    const membership = user?.memberships[0];
    if (!user || !membership) {
      throw new UnauthorizedException("No active business");
    }

    const session = await this.createSession(user.id, meta);
    return {
      ...this.safeIdentity(user, membership.business, membership),
      session,
    };
  }

  async rotate(rawToken: string, meta: SessionMeta) {
    const existing = await this.prisma.ownerSession.findUnique({
      where: { tokenHash: hashToken(rawToken) },
    });
    if (
      !existing ||
      existing.revokedAt ||
      existing.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException("Session expired");
    }
    const replacement = createOpaqueToken();
    const expiresAt = this.sessionExpiry();
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.ownerSession.updateMany({
        where: { id: existing.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new UnauthorizedException("Session was already refreshed");
      }
      await tx.ownerSession.create({
        data: {
          userId: existing.userId,
          tokenHash: replacement.tokenHash,
          expiresAt,
          userAgent: meta.userAgent,
          ipHash: meta.ipHash,
        },
      });
    });
    return { token: replacement.token, expiresAt };
  }

  async logout(sessionId: string) {
    await this.prisma.ownerSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async me(auth: OwnerAuthContext) {
    const membership = await this.prisma.businessMember.findFirstOrThrow({
      where: {
        businessId: auth.businessId,
        userId: auth.userId,
        status: "ACTIVE",
      },
      include: {
        permissionOverrides: true,
        user: { include: { avatarAsset: true } },
        business: {
          include: {
            preferences: true,
            contacts: true,
            logoAsset: true,
            coverAsset: true,
            pickupLocations: { where: { isActive: true }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] },
          },
        },
      },
    });
    return this.safeIdentity(membership.user, membership.business, membership);
  }

  async workspaces(auth: OwnerAuthContext) {
    const memberships = await this.prisma.businessMember.findMany({
      where: {
        userId: auth.userId,
        status: "ACTIVE",
      },
      orderBy: { createdAt: "asc" },
      include: {
        permissionOverrides: true,
        business: {
          select: {
            id: true,
            name: true,
            slug: true,
            category: true,
            platformStatus: true,
            logoAsset: {
              select: { id: true, secureUrl: true },
            },
          },
        },
      },
    });

    return memberships.map((membership) => ({
      memberId: membership.id,
      role: membership.role,
      capabilities: resolveCapabilities(
        membership.role,
        membership.permissionOverrides,
      ),
      business: membership.business,
    }));
  }

  async changePassword(auth: OwnerAuthContext, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: auth.userId },
    });
    if (!(await verifyPassword(dto.currentPassword, user.passwordHash))) {
      throw new UnauthorizedException("Current password is incorrect");
    }
    const passwordHash = await hashPassword(dto.newPassword);
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: user.id },
        data: { passwordHash },
      }),
      this.prisma.ownerSession.updateMany({
        where: { userId: user.id, id: { not: auth.sessionId }, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
  }

  async requestPasswordReset(email: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
    });
    if (!user) return;

    const generated = createOpaqueToken();
    const now = new Date();
    const [, recovery] = await this.prisma.$transaction([
      this.prisma.passwordRecoveryToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      }),
      this.prisma.passwordRecoveryToken.create({
        data: {
          userId: user.id,
          tokenHash: generated.tokenHash,
          expiresAt: new Date(now.getTime() + 30 * 60 * 1000),
        },
      }),
    ]);
    try {
      await this.mail.sendPasswordResetEmail({
        to: user.email,
        name: user.name,
        token: generated.token,
      });
    } catch (error) {
      await this.prisma.passwordRecoveryToken.update({
        where: { id: recovery.id },
        data: { usedAt: new Date() },
      });
      this.logger.error(
        `Password reset email failed for user ${user.id}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  async resetPassword(dto: ResetPasswordDto) {
    const recovery = await this.prisma.passwordRecoveryToken.findUnique({
      where: { tokenHash: hashToken(dto.token) },
    });
    if (
      !recovery ||
      recovery.usedAt ||
      recovery.expiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException("Reset link is invalid or expired");
    }
    const passwordHash = await hashPassword(dto.newPassword);
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: recovery.userId },
        data: { passwordHash },
      }),
      this.prisma.passwordRecoveryToken.updateMany({
        where: { userId: recovery.userId, usedAt: null },
        data: { usedAt: new Date() },
      }),
      this.prisma.ownerSession.updateMany({
        where: { userId: recovery.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
  }

  private async createSession(userId: string, meta: SessionMeta) {
    const generated = createOpaqueToken();
    const expiresAt = this.sessionExpiry();
    const session = await this.prisma.ownerSession.create({
      data: {
        userId,
        tokenHash: generated.tokenHash,
        expiresAt,
        userAgent: meta.userAgent,
        ipHash: meta.ipHash,
      },
    });
    return { id: session.id, token: generated.token, expiresAt };
  }

  private sessionExpiry() {
    const days = this.config.get<number>("OWNER_SESSION_DAYS", 30);
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  }

  private onboardingProofMinutes() {
    return Math.min(
      Math.max(
        Number(this.config.get("OWNER_ONBOARDING_PHONE_PROOF_MINUTES") || 30),
        5,
      ),
      60,
    );
  }

  private onboardingEmailCodeMinutes() {
    return Math.min(
      Math.max(
        Number(this.config.get("OWNER_ONBOARDING_EMAIL_CODE_MINUTES") || 10),
        5,
      ),
      20,
    );
  }

  private onboardingEmailProofMinutes() {
    return Math.min(
      Math.max(
        Number(this.config.get("OWNER_ONBOARDING_EMAIL_PROOF_MINUTES") || 30),
        10,
      ),
      60,
    );
  }

  private hashOnboardingEmailCode(challengeId: string, code: string) {
    const secret = this.config.get<string>("SESSION_HASH_SECRET", "");
    if (!secret) {
      throw new ServiceUnavailableException(
        "Email verification is not configured",
      );
    }
    return hmacPrivateValue(
      `onboarding-email:${challengeId}:${code}`,
      secret,
    );
  }

  private safeIdentity(
    user: {
      id: string;
      name: string;
      email: string;
      emailVerifiedAt?: Date | null;
      phone: string | null;
      avatarAsset?: { id: string; secureUrl: string } | null;
    },
    business: unknown,
    membership: {
      id?: string;
      role: BusinessRole;
      permissionOverrides?: Array<{
        capability: BusinessCapability;
        allowed: boolean;
      }>;
    },
  ) {
    const capabilities = resolveCapabilities(
      membership.role,
      membership.permissionOverrides,
    );
    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        emailVerifiedAt: user.emailVerifiedAt ?? null,
        phone: user.phone,
        avatarAsset: user.avatarAsset ?? null,
      },
      business,
      workspace: {
        memberId: membership.id ?? null,
        role: membership.role,
        capabilities,
      },
    };
  }
}

function equalHexHashes(left: string, right: string) {
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return (
    leftBuffer.length === rightBuffer.length &&
    leftBuffer.length > 0 &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function primaryWhatsappPhone(
  contacts: RegisterOwnerDto["contacts"] | undefined,
) {
  const whatsapp = contacts
    ?.filter((contact) => contact.platform === "WHATSAPP")
    .sort((left, right) => Number(Boolean(right.isPrimary)) - Number(Boolean(left.isPrimary)))[0];
  return whatsapp ? normalizeE164(whatsapp.value) : undefined;
}
