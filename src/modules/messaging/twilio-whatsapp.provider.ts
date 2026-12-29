import {
  BadRequestException,
  HttpException,
  Injectable,
  type OnModuleInit,
  ServiceUnavailableException,
} from "@nestjs/common";
import { TemplateRegistry } from "./template-registry.service";
import type { TemplateEvent } from "./template-catalog";
import { ConfigService } from "@nestjs/config";
import {
  createHmac,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type {
  RecipientEligibility,
  WhatsAppMode,
  WhatsAppOtpStartResult,
  WhatsAppProvider,
  WhatsAppProviderStatus,
  WhatsAppSendResult,
} from "./whatsapp-provider";

const DEFAULT_SANDBOX_FROM = "whatsapp:+14155238886";
const DEFAULT_WEBHOOK_URL =
  "https://api.useloyalloop.com/api/v1/messaging/webhooks/twilio";
const DEFAULT_CUSTOMER_MEMORY_GUIDE_URL =
  "https://www.useloyalloop.com/generated/customer-memory-reply-guide-v1.png";
const E164 = /^\+[1-9]\d{7,14}$/;

type TwilioResponse = {
  code?: number;
  message?: string;
  sid?: string;
  status?: string;
};

@Injectable()
export class TwilioWhatsAppProvider
  implements WhatsAppProvider, OnModuleInit
{
  constructor(private readonly config: ConfigService, private readonly registry?: TemplateRegistry) {}

  onModuleInit() {
    this.validateRuntimeConfiguration();
  }

  status(): WhatsAppProviderStatus {
    const whatsappMode = this.mode();
    return {
      whatsappMode,
      messagingConfigured:
        whatsappMode === "sandbox"
          ? this.sandboxConfigurationComplete()
          : this.productionConfigurationProblems().length === 0,
      otpProvider:
        whatsappMode === "sandbox" ? "internal-sandbox" : "twilio-verify",
    };
  }

  recipientEligibility(phone: string): RecipientEligibility {
    const normalized = normalizeE164(phone);
    if (this.mode() === "sandbox") {
      const joined = this.phoneList("TWILIO_WHATSAPP_SANDBOX_JOINED_NUMBERS");
      if (joined.includes(normalized)) return { allowed: true };
      return {
        allowed: false,
        reason:
          "Development WhatsApp Sandbox recipient has not joined this Sandbox. Send the Twilio Sandbox join code from that phone, then add its E.164 number to TWILIO_WHATSAPP_SANDBOX_JOINED_NUMBERS.",
      };
    }

    return { allowed: true };
  }

  sendReceipt(phone: string, variables: Record<string, string>) {
    if (this.mode() === "sandbox") {
      return this.sendSandboxMessage(
        phone,
        [
          "[LOYAL LOOP DEVELOPMENT SANDBOX]",
          `Hi ${variables["1"] || "there"} 👋`,
          `Your receipt from ${variables["2"] || "the shop"} is ready.\nReceipt ${variables["3"] || ""}`,
          `View your receipt:\n${variables["4"] || ""}`,
        ].join("\n\n"),
        variables["5"],
      );
    }
    return this.sendProductionReceiptTemplate(phone, variables);
  }

  async supportsReceiptRequest() {
    return this.mode() === "production" && Boolean(await this.registry?.receiptConfirmationSid());
  }

  private pilotRecipient(phone: string) {
    const pilot = this.config.get<string>("TWILIO_ORDER_V2_TEST_PHONE");
    const token = this.config.get<string>("TWILIO_AUTH_TOKEN");
    // Restrict the first rollout to the nominated test recipient without storing their phone in source.
    return pilot !== undefined ? normalizeE164(phone) === pilot : token &&
      createHmac("sha256", token).update("order-v2:" + normalizeE164(phone)).digest("hex") === "7cdbda623f048548c8ea4c08dc82f0a7e7703c8dcf5c432ccd94941b2d983918";
  }

  private async orderFields(phone: string, variables: Record<string, string>, receipt = false) {
    const { "6": summary, "7": headline, "8": detail, "9": items, ...fields } = variables;
    const eligible = this.pilotRecipient(phone);
    const layout = receipt ? "HX226369eb07c49cf46617619c3f7dc47f" : "HX610cfd8b6931692dad1ff71e817c9a25";
    if (eligible && headline && items && await this.registry?.approvedOrderLayout(layout)) {
      fields["1"] = headline;
      fields["2"] = shortField(variables["2"], 36) + " · " + items;
      fields["3"] = shortField(detail || variables["4"], 150);
      fields["4"] = variables["3"];
      return { fields, sid: layout };
    }
    const sid = receipt
      ? this.config.get<string>("TWILIO_RECEIPT_CONFIRMATION_V2_SID", "HX1f4043c02d413226d5c349f2c12007c9")
      : this.config.get<string>("TWILIO_ORDER_UPDATE_V2_SID", "HX3e2403ce024d34f56b39d343a312702b");
    if (summary && eligible && sid && await this.registry?.approvedOrderLayout(sid)) {
      fields["1"] = variables["2"];
      fields["2"] = summary;
      fields["3"] = variables["4"];
      fields["4"] = variables["3"];
      return { fields, sid };
    }
    if (summary) fields["4"] = summary + " — " + fields["4"];
    return { fields, sid: undefined };
  }

  async sendReceiptRequest(phone: string, variables: Record<string, string>) {
    const route = await this.orderFields(phone, variables, true);
    const sid = route.sid || await this.registry?.receiptConfirmationSid();
    if (!sid) return this.sendDeliveryUpdate(phone, variables);
    const { "5": link, ...fields } = route.fields;
    // This dedicated template uses quick replies and has no URL variable.
    return this.sendProductionTemplate(phone, "delivery", fields, sid);
  }

  async sendDeliveryUpdate(phone: string, variables: Record<string, string>) {
    if (this.mode() === "sandbox") {
      return this.sendSandboxMessage(
        phone,
        [
          "[LOYAL LOOP DEVELOPMENT SANDBOX]",
          `Hi ${variables["1"] || "there"} 👋`,
          ...(variables["6"] ? [`*${variables["6"]}*`] : []),
          `${variables["2"] || "Your shop"} has an update.\nOrder ${variables["3"] || "update"}: ${variables["4"] || "Check the latest status below."}`,
          `Track your order:\n${variables["5"] || ""}`,
        ].join("\n\n"),
      );
    }
    const route = await this.orderFields(phone, variables);
    return this.sendProductionTemplate(phone, "delivery", route.fields, route.sid);
  }

  async sendOrderUpdate(phone: string, variables: Record<string, string>) {
    if (this.mode() === "sandbox") {
      return this.sendSandboxMessage(phone, [
        "[LOYAL LOOP DEVELOPMENT SANDBOX]",
        `Hi ${variables["1"] || "there"} 👋`,
        ...(variables["6"] ? [`*${variables["6"]}*`] : []),
        `${variables["2"] || "Your shop"} · Order ${variables["3"] || "update"}`,
        variables["4"] || "The shop is reviewing your request.",
        `View your order:\n${variables["5"] || ""}`,
      ].join("\n\n"));
    }
    const route = await this.orderFields(phone, variables);
    return this.sendProductionTemplate(phone, "delivery", route.fields, route.sid, "order_request");
  }

  async sendReminder(phone: string, variables: Record<string, string>) {
    if (this.mode() === "sandbox") {
      return this.sendSandboxMessage(
        phone,
        [
          "[LOYAL LOOP DEVELOPMENT SANDBOX]",
          `Hi ${variables["1"] || "there"} 👋`,
          `A quick reminder from ${variables["2"] || "your shop"}:`,
          variables["3"] || "You have a reminder from Loyal Loop.",
        ].join("\n\n"),
        variables["4"],
      );
    }
    const mediaSid = variables["4"] && (this.registry ? await this.registry.active("product_launch") : this.config.get<string>("TWILIO_PRODUCT_LAUNCH_MEDIA_CONTENT_SID"));
    if (mediaSid) return this.sendProductionTemplate(phone, "reminder", variables, mediaSid);
    return this.sendProductionTemplate(phone, "reminder", { "1": variables["1"], "2": variables["2"], "3": variables["3"] });
  }

  sendFoundingAccess(phone: string, variables: Record<string, string>) {
    if (this.mode() === "sandbox") {
      return this.sendSandboxMessage(
        phone,
        [
          "[LOYAL LOOP DEVELOPMENT SANDBOX]",
          `Hi ${variables["1"] || "there"} 👋`,
          `You're invited! Bring ${variables["2"] || "your business"} into the Loyal Loop Founding Circle.`,
          `Set up your shop before ${variables["4"] || "the invitation expires"}:\n${variables["3"] || ""}`,
          "If now isn’t the right time, no action is needed.",
        ].join("\n\n"),
      );
    }
    return this.sendProductionTemplate(phone, "founding_access", variables);
  }

  sendOwnerDigest(phone: string, variables: Record<string, string>) {
    if (this.mode() === "sandbox") {
      return this.sendSandboxMessage(
        phone,
        [
          "[LOYAL LOOP DEVELOPMENT SANDBOX]",
          `Morning ${variables["1"] || "there"} 👋`,
          `Here's today at ${variables["2"] || "your business"}:\n${variables["3"] || "Your business checklist is ready."}`,
          variables["4"] || "Open Loyal Loop to review today's work.",
          "Reply STOP to stop these updates.",
        ].join("\n\n"),
      );
    }
    return this.sendProductionTemplate(phone, "owner_digest", variables);
  }

  async sendCustomerMemoryPrompt(phone: string, variables: Record<string, string>) {
    if (this.mode() === "sandbox") {
      return this.sendSandboxMessage(
        phone,
        [
          "[LOYAL LOOP DEVELOPMENT SANDBOX]",
          `Hi ${variables["1"] || "there"} 👋\n${variables["2"] || "Your customer"}'s delivery is confirmed ✅`,
          "Anything to remember for next time?",
          "Press and hold this message, tap Reply, then add a quick customer note.\nReply SKIP if there is nothing to save.",
        ].join("\n\n"),
        this.customerMemoryGuideUrl(),
      );
    }
    const buttons = "HX5a6a30ebf2c8b540cc5d176ba4cb6cc2";
    if (variables["3"] && this.pilotRecipient(phone) && await this.registry?.approvedOrderLayout(buttons)) {
      return this.sendProductionTemplate(phone, "customer_memory", {
        "1": shortField(variables["2"], 36), "2": variables["3"],
      }, buttons);
    }
    const sid = "HX12f17512508ef74a1667de5e25ca7cb2";
    if (variables["3"] && this.pilotRecipient(phone) && await this.registry?.approvedOrderLayout(sid)) {
      return this.sendProductionTemplate(phone, "customer_memory", {
        "1": shortField(variables["2"], 36), "2": variables["3"],
      }, sid);
    }
    return this.sendProductionTemplate(phone, "customer_memory", { "1": variables["1"], "2": variables["2"] });
  }

  async sendOtp(phone: string): Promise<WhatsAppOtpStartResult> {
    const normalized = normalizeE164(phone);
    this.assertOtpEnabled();
    this.assertRecipientEligible(normalized);

    if (this.mode() === "production") {
      const result = await this.verifyRequest("Verifications", {
        To: normalized,
        Channel: "whatsapp",
      });
      return {
        provider: "twilio-verify",
        reference: this.requiredResponseSid(result),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      };
    }

    this.assertSandboxOtpIsSafe();
    const secret = this.config.get<string>("SESSION_HASH_SECRET");
    if (!secret) {
      throw new ServiceUnavailableException(
        "Sandbox OTP requires SESSION_HASH_SECRET",
      );
    }
    const code = String(randomInt(100000, 1000000));
    const salt = randomUUID();
    const digest = otpDigest(secret, salt, normalized, code);
    await this.sendSandboxTransport(
      normalized,
      [
        "[LOYAL LOOP DEVELOPMENT SANDBOX]",
        `🔐 Your Loyal Loop security code is ${code}.`,
        "It expires in 10 minutes. Never share this code—not even with someone claiming to be Loyal Loop. We will never ask you for it.",
      ].join("\n"),
    );
    return {
      provider: "internal-sandbox",
      reference: `sandbox:${salt}:${digest}`,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    };
  }

  async verifyOtp(reference: string, phone: string, code: string) {
    const normalized = normalizeE164(phone);
    if (this.mode() === "production") {
      if (!reference || reference.startsWith("sandbox:")) return false;
      const result = await this.verifyRequest("VerificationCheck", {
        To: normalized,
        Code: code,
      });
      return result.status === "approved";
    }

    this.assertSandboxOtpIsSafe();
    const [prefix, salt, storedDigest, ...extra] = reference.split(":");
    const secret = this.config.get<string>("SESSION_HASH_SECRET");
    if (
      prefix !== "sandbox" ||
      !salt ||
      !storedDigest ||
      extra.length ||
      !secret
    ) {
      return false;
    }
    const candidate = otpDigest(secret, salt, normalized, code);
    return safeEqual(candidate, storedDigest);
  }

  sendMessage(phone: string, body: string) {
    if (this.mode() === "sandbox") {
      return this.sendSandboxMessage(phone, body);
    }
    this.assertMessagingEnabled();
    this.assertRecipientEligible(phone);
    return this.sendTwilioMessage({
      From: channelAddress(
        this.config.getOrThrow<string>("TWILIO_WHATSAPP_SENDER"),
      ),
      MessagingServiceSid: this.config.getOrThrow<string>(
        "TWILIO_MESSAGING_SERVICE_SID",
      ),
      To: channelAddress(phone),
      Body: body,
      StatusCallback: this.webhookUrl(),
    });
  }

  private async sendSandboxMessage(phone: string, body: string, mediaUrl?: string) {
    this.assertMessagingEnabled();
    this.assertRecipientEligible(phone);
    return this.sendSandboxTransport(phone, body, mediaUrl);
  }

  private async sendSandboxTransport(phone: string, body: string, mediaUrl?: string) {
    return this.sendTwilioMessage({
      From: channelAddress(
        this.config.get<string>(
          "TWILIO_WHATSAPP_SANDBOX_FROM",
          DEFAULT_SANDBOX_FROM,
        ),
      ),
      To: channelAddress(phone),
      Body: body,
      ...(mediaUrl ? { MediaUrl: mediaUrl } : {}),
      StatusCallback: this.webhookUrl(),
    });
  }

  private async sendProductionTemplate(
    phone: string,
    template: "receipt" | "delivery" | "reminder" | "founding_access" | "owner_digest" | "customer_memory",
    variables: Record<string, string>,
    contentSid?: string,
    event: TemplateEvent = template,
  ) {
    this.assertMessagingEnabled();
    this.assertRecipientEligible(phone);
    const contentVariables = template === "delivery" && variables["5"]
      ? { ...variables, "5": this.templateUrlSuffix(variables["5"]) }
      : template === "founding_access"
        ? { ...variables, "3": this.templateUrlSuffix(variables["3"]) }
        : template === "owner_digest"
          ? { ...variables, "4": this.templateUrlSuffix(variables["4"]) }
          : variables;
    const selected = contentSid || (this.registry && await this.registry.active(event)) || this.contentSid(template);
    if (!/^HX[0-9a-f]{32}$/i.test(selected)) throw new ServiceUnavailableException("Invalid WhatsApp template for this event");
    return this.sendTwilioMessage({
      From: channelAddress(
        this.config.getOrThrow<string>("TWILIO_WHATSAPP_SENDER"),
      ),
      MessagingServiceSid: this.config.getOrThrow<string>(
        "TWILIO_MESSAGING_SERVICE_SID",
      ),
      To: channelAddress(phone),
      ContentSid: selected,
      ContentVariables: JSON.stringify(contentVariables),
      StatusCallback: this.webhookUrl(),
    });
  }

  private async sendProductionReceiptTemplate(phone: string, variables: Record<string, string>) {
    this.assertMessagingEnabled();
    this.assertRecipientEligible(phone);
    const contentSid = (this.registry && await this.registry.active("receipt")) || this.config.get<string>("TWILIO_RECEIPT_MEDIA_CONTENT_SID") || this.config.get<string>("TWILIO_WHATSAPP_RECEIPT_MEDIA_CONTENT_SID");
    if (!contentSid || !/^HX[0-9a-f]{32}$/i.test(contentSid)) throw new ServiceUnavailableException("Approved receipt media WhatsApp Content Template is not configured");
    const contentVariables = {
      ...variables,
      // The approved WhatsApp card keeps the public Loyal Loop origin fixed in
      // its media and CTA fields. Twilio therefore expects only URL suffixes
      // for these two variables, while Sandbox copy still uses full URLs.
      "4": this.templateUrlSuffix(variables["4"]),
      "5": this.templateUrlSuffix(variables["5"]),
    };
    return this.sendTwilioMessage({
      From: channelAddress(this.config.getOrThrow<string>("TWILIO_WHATSAPP_SENDER")),
      MessagingServiceSid: this.config.getOrThrow<string>("TWILIO_MESSAGING_SERVICE_SID"),
      To: channelAddress(phone),
      ContentSid: contentSid,
      ContentVariables: JSON.stringify(contentVariables),
      StatusCallback: this.webhookUrl(),
    });
  }

  private templateUrlSuffix(value = "") {
    try {
      const parsed = new URL(value);
      return `${parsed.pathname.replace(/^\/+/, "")}${parsed.search}${parsed.hash}`;
    } catch {
      return value.replace(/^\/+/, "");
    }
  }

  private async sendTwilioMessage(values: Record<string, string>) {
    const accountSid = this.config.get<string>("TWILIO_ACCOUNT_SID");
    const authToken = this.config.get<string>("TWILIO_AUTH_TOKEN");
    if (!accountSid || !authToken) {
      throw new ServiceUnavailableException(
        "Twilio WhatsApp credentials are not configured",
      );
    }
    let response: Response;
    try {
      response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
        {
          method: "POST",
          headers: {
            authorization: basicAuth(accountSid, authToken),
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(values),
        },
      );
    } catch {
      throw new ServiceUnavailableException(
        `${this.mode() === "sandbox" ? "Development WhatsApp Sandbox" : "Twilio WhatsApp"} is temporarily unreachable`,
      );
    }
    const result = (await response.json().catch(() => ({}))) as TwilioResponse;
    if (!response.ok || !result.sid) {
      throw new ServiceUnavailableException(twilioFailureMessage(result, response.status));
    }
    return {
      sid: result.sid,
      status: result.status || "queued",
      provider:
        this.mode() === "sandbox"
          ? "twilio-whatsapp-sandbox"
          : "twilio-whatsapp-production",
    } satisfies WhatsAppSendResult;
  }

  private async verifyRequest(
    resource: "Verifications" | "VerificationCheck",
    values: Record<string, string>,
  ) {
    const accountSid = this.config.getOrThrow<string>("TWILIO_ACCOUNT_SID");
    const authToken = this.config.getOrThrow<string>("TWILIO_AUTH_TOKEN");
    const serviceSid = this.config.getOrThrow<string>(
      "TWILIO_VERIFY_SERVICE_SID",
    );
    const response = await fetch(
      `https://verify.twilio.com/v2/Services/${serviceSid}/${resource}`,
      {
        method: "POST",
        headers: {
          authorization: basicAuth(accountSid, authToken),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(values),
      },
    );
    const result = (await response.json().catch(() => ({}))) as TwilioResponse;
    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      throw new HttpException({
        message: "WhatsApp needs a little time before you try again.",
        retryAfterSeconds: Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60,
      }, 429);
    }
    if (!response.ok) {
      throw new ServiceUnavailableException(
        result.message || "Twilio Verify WhatsApp request failed",
      );
    }
    return result;
  }

  private assertOtpEnabled() {
    if (this.config.get("TWILIO_WHATSAPP_VERIFY_ENABLED") !== "true") {
      throw new ServiceUnavailableException("WhatsApp verification is disabled");
    }
    this.assertKillSwitchAndProductionReadiness();
    if (!this.status().messagingConfigured) {
      throw new ServiceUnavailableException(
        `${this.mode() === "sandbox" ? "Sandbox" : "Production"} WhatsApp is not fully configured`,
      );
    }
  }

  private assertMessagingEnabled() {
    if (this.config.get("TWILIO_WHATSAPP_ENABLED") !== "true") {
      throw new ServiceUnavailableException("WhatsApp messaging is disabled");
    }
    this.assertKillSwitchAndProductionReadiness();
    if (!this.status().messagingConfigured) {
      throw new ServiceUnavailableException(
        `${this.mode() === "sandbox" ? "Sandbox" : "Production"} WhatsApp is not fully configured`,
      );
    }
  }

  private assertKillSwitchAndProductionReadiness() {
    if (this.config.get("TWILIO_WHATSAPP_KILL_SWITCH") !== "false") {
      throw new ServiceUnavailableException("WhatsApp kill switch is active");
    }
    if (
      this.mode() === "production" &&
      this.config.get("NODE_ENV") === "production" &&
      this.config.get("TWILIO_WHATSAPP_PRODUCTION_READY") !== "true"
    ) {
      throw new ServiceUnavailableException(
        "WhatsApp production readiness has not been approved",
      );
    }
  }

  private assertRecipientEligible(phone: string) {
    const eligibility = this.recipientEligibility(phone);
    if (!eligibility.allowed) {
      throw new ServiceUnavailableException(eligibility.reason);
    }
  }

  private assertSandboxOtpIsSafe() {
    if (this.mode() !== "sandbox" || !this.sandboxRuntimeIsAllowed()) {
      throw new ServiceUnavailableException(
        "Internal Sandbox OTP is development-only",
      );
    }
    const databaseUrl = this.config.get<string>("DATABASE_URL", "");
    const explicitlyIsolated =
      this.config.get<string>("DATABASE_SAFETY_MODE") === "isolated";
    const explicitlyDeployed =
      this.config.get("NODE_ENV") === "production" &&
      this.deployedSandboxOverrideEnabled();
    if (
      !isLocalDatabaseUrl(databaseUrl) &&
      !explicitlyIsolated &&
      !explicitlyDeployed
    ) {
      throw new ServiceUnavailableException(
        "Internal Sandbox OTP requires a local/isolated database or the explicit deployed-Sandbox override",
      );
    }
  }

  private validateRuntimeConfiguration() {
    const mode = this.mode();
    if (mode === "sandbox") {
      if (
        this.config.get("NODE_ENV") === "production" &&
        this.config.get("TWILIO_WHATSAPP_ALLOW_DEPLOYED_SANDBOX") !== "true"
      ) {
        throw new Error(
          "TWILIO_WHATSAPP_MODE=sandbox is development-only; a production-built staging runtime must explicitly set TWILIO_WHATSAPP_ALLOW_DEPLOYED_SANDBOX=true",
        );
      }
      this.validateConfiguredPhone(
        "TWILIO_WHATSAPP_SANDBOX_FROM",
        this.config.get<string>(
          "TWILIO_WHATSAPP_SANDBOX_FROM",
          DEFAULT_SANDBOX_FROM,
        ),
      );
      this.validatePhoneList("TWILIO_WHATSAPP_SANDBOX_JOINED_NUMBERS");
      return;
    }

    const problems = this.productionConfigurationProblems();
    if (problems.length) {
      throw new Error(
        `Twilio WhatsApp production mode configuration error: ${problems.join(", ")}`,
      );
    }
    this.validateConfiguredPhone(
      "TWILIO_WHATSAPP_SENDER",
      this.config.get<string>("TWILIO_WHATSAPP_SENDER", ""),
    );
  }

  private sandboxRuntimeIsAllowed() {
    return (
      this.config.get("NODE_ENV") !== "production" ||
      this.deployedSandboxOverrideEnabled()
    );
  }

  private deployedSandboxOverrideEnabled() {
    return (
      this.config.get("TWILIO_WHATSAPP_ALLOW_DEPLOYED_SANDBOX") === "true"
    );
  }

  private mode(): WhatsAppMode {
    const value = this.config.get<string>("TWILIO_WHATSAPP_MODE")?.trim();
    if (!value) {
      if (this.config.get("NODE_ENV") === "production") {
        throw new Error(
          "TWILIO_WHATSAPP_MODE must be explicitly set to production in a production runtime",
        );
      }
      return "sandbox";
    }
    if (value !== "sandbox" && value !== "production") {
      throw new Error(
        "TWILIO_WHATSAPP_MODE must be either sandbox or production",
      );
    }
    return value;
  }

  private sandboxConfigurationComplete() {
    return Boolean(
      this.config.get("TWILIO_ACCOUNT_SID") &&
        this.config.get("TWILIO_AUTH_TOKEN") &&
        this.config.get(
          "TWILIO_WHATSAPP_SANDBOX_FROM",
          DEFAULT_SANDBOX_FROM,
        ) &&
        this.webhookUrl() &&
        this.phoneList("TWILIO_WHATSAPP_SANDBOX_JOINED_NUMBERS").length,
    );
  }

  private productionConfigurationProblems() {
    const required = [
      "TWILIO_ACCOUNT_SID",
      "TWILIO_AUTH_TOKEN",
      "TWILIO_WHATSAPP_SENDER",
      "TWILIO_MESSAGING_SERVICE_SID",
      "TWILIO_VERIFY_SERVICE_SID",
      "TWILIO_WHATSAPP_WEBHOOK_URL",
    ];
    const problems = required
      .filter((key) => !this.config.get<string>(key))
      .map((key) => `missing ${key}`);
    const prefixChecks: Array<[string, string | undefined, RegExp]> = [
      ["TWILIO_ACCOUNT_SID", this.config.get("TWILIO_ACCOUNT_SID"), /^AC[0-9a-fA-F]{32}$/],
      ["TWILIO_MESSAGING_SERVICE_SID", this.config.get("TWILIO_MESSAGING_SERVICE_SID"), /^MG[0-9a-fA-F]{32}$/],
      ["TWILIO_VERIFY_SERVICE_SID", this.config.get("TWILIO_VERIFY_SERVICE_SID"), /^VA[0-9a-fA-F]{32}$/],
    ];
    for (const [key, value, pattern] of prefixChecks) {
      if (value && !pattern.test(value)) problems.push(`invalid ${key}`);
    }
    const webhook = this.config.get<string>("TWILIO_WHATSAPP_WEBHOOK_URL");
    if (webhook && !webhook.startsWith("https://")) {
      problems.push("TWILIO_WHATSAPP_WEBHOOK_URL must use HTTPS");
    }
    return problems;
  }

  private contentSid(template: "receipt" | "delivery" | "reminder" | "founding_access" | "owner_digest" | "customer_memory") {
    const value = this.optionalContentSid(template);
    if (!value) {
      throw new ServiceUnavailableException(
        `Approved ${template} WhatsApp Content Template is not configured`,
      );
    }
    return value;
  }

  private optionalContentSid(
    template: "receipt" | "delivery" | "reminder" | "founding_access" | "owner_digest" | "customer_memory",
  ) {
    return (
      this.config.get<string>(contentSidEnvironmentName(template)) ||
      this.config.get<string>(
        `TWILIO_WHATSAPP_${template.toUpperCase()}_CONTENT_SID`,
      )
    );
  }

  private webhookUrl() {
    return this.config.get<string>(
      "TWILIO_WHATSAPP_WEBHOOK_URL",
      DEFAULT_WEBHOOK_URL,
    );
  }

  private customerMemoryGuideUrl() {
    return this.config.get<string>(
      "TWILIO_CUSTOMER_MEMORY_GUIDE_URL",
      DEFAULT_CUSTOMER_MEMORY_GUIDE_URL,
    );
  }

  private phoneList(key: string) {
    return this.config
      .get<string>(key, "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map(normalizeE164);
  }

  private validatePhoneList(key: string) {
    try {
      this.phoneList(key);
    } catch {
      throw new Error(`${key} contains a phone number that is not E.164`);
    }
  }

  private validateConfiguredPhone(key: string, value: string) {
    try {
      normalizeE164(value);
    } catch {
      throw new Error(`${key} must contain an E.164 WhatsApp phone number`);
    }
  }

  private requiredResponseSid(response: TwilioResponse) {
    if (!response.sid) {
      throw new ServiceUnavailableException(
        "Twilio Verify did not return a verification reference",
      );
    }
    return response.sid;
  }
}

function shortField(value: string, limit: number) {
  const text = Array.from(value.replace(/[\x00-\x1f\x7f*_~\x60{}]+/g, " ").replace(/\s+/g, " ").trim());
  return text.length > limit ? text.slice(0, limit - 1).join("").trimEnd() + "…" : text.join("");
}

export function normalizeE164(value: string) {
  const withoutChannel = value.trim().replace(/^whatsapp:/i, "").trim();
  const digits = withoutChannel.replace(/\D/g, "");
  const normalized = digits ? `+${digits}` : "";
  if (!E164.test(normalized)) {
    throw new BadRequestException("Phone number must use E.164 format");
  }
  return normalized;
}

function channelAddress(value: string) {
  return `whatsapp:${normalizeE164(value)}`;
}

function contentSidEnvironmentName(
  template: "receipt" | "delivery" | "reminder" | "founding_access" | "owner_digest" | "customer_memory",
) {
  return `TWILIO_${template.toUpperCase()}_CONTENT_SID`;
}

function otpDigest(
  secret: string,
  salt: string,
  phone: string,
  code: string,
) {
  return createHmac("sha256", secret)
    .update(`${salt}:${phone}:${code}`)
    .digest("hex");
}

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function basicAuth(accountSid: string, authToken: string) {
  return `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
}

function twilioFailureMessage(result: TwilioResponse, status: number) {
  if (result.code === 63015) {
    return "Development WhatsApp Sandbox recipient has not joined this Sandbox. Send the Sandbox join code from the recipient phone and try again.";
  }
  if (result.code === 63016) {
    return "The WhatsApp Sandbox conversation window is closed. Rejoin or message the Sandbox from the recipient phone, then try again.";
  }
  if (result.code === 63007) {
    return "The Twilio WhatsApp Sandbox is not activated for this account.";
  }
  return result.message || `Twilio WhatsApp returned ${status}`;
}

function isLocalDatabaseUrl(value: string) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return ["localhost", "127.0.0.1", "::1"].includes(hostname);
  } catch {
    return false;
  }
}
