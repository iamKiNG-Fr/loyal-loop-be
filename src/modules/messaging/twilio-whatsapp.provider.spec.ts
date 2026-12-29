import { ServiceUnavailableException } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TemplateRegistry } from "./template-registry.service";
import { TwilioWhatsAppProvider } from "./twilio-whatsapp.provider";

describe("TwilioWhatsAppProvider modes", () => {
  it("keeps the new layouts on the test phone and private links out of quick replies", async () => {
    const values = { ...productionValues(), TWILIO_ORDER_V2_TEST_PHONE: "+2348012345678",
      TWILIO_ORDER_UPDATE_V2_SID: "HX" + "7".repeat(32), TWILIO_RECEIPT_CONFIRMATION_V2_SID: "HX" + "8".repeat(32) };
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const p = new TwilioWhatsAppProvider(config(values), { approvedOrderLayout: async () => true, active: async () => null } as unknown as TemplateRegistry);
    const fields = {"1":"Ada","2":"Shop","3":"REQ-123","4":"Packed.","5":"https://www.useloyalloop.com/delivery/private","6":"2 × Tee"};
    await p.sendDeliveryUpdate(values.TWILIO_ORDER_V2_TEST_PHONE, fields);
    await p.sendReceiptRequest(values.TWILIO_ORDER_V2_TEST_PHONE, fields);
    await p.sendDeliveryUpdate("+2348012345679", fields);
    const body = (i:number) => requestBody(fetchMock,i);
    const vars = (i:number) => JSON.parse(body(i).get("ContentVariables")!);
    expect(body(0).get("ContentSid")).toBe(values.TWILIO_ORDER_UPDATE_V2_SID);
    expect(vars(0)).toEqual({"1":"Shop","2":"2 × Tee","3":"Packed.","4":"REQ-123","5":"delivery/private"});
    expect(body(1).get("ContentSid")).toBe(values.TWILIO_RECEIPT_CONFIRMATION_V2_SID);
    expect(vars(1)).toEqual({"1":"Shop","2":"2 × Tee","3":"Packed.","4":"REQ-123"});
    expect(body(2).get("ContentSid")).toBe(values.TWILIO_DELIVERY_CONTENT_SID);
    expect(vars(2)["1"]).toBe("Ada");
    expect(vars(2)["4"]).toContain("2 × Tee");
    expect(vars(2)["6"]).toBeUndefined();
  });

  it("routes concise updates and note prompts only to the approved pilot", async () => {
    const pilot = "+2348012345678";
    const other = "+2348012345679";
    const values = { ...productionValues(), TWILIO_ORDER_V2_TEST_PHONE: pilot };
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch",fetchMock);
    let approved = true;
    const registry = { approvedOrderLayout: async () => approved, active: async () => null };
    const p = new TwilioWhatsAppProvider(config(values), registry as unknown as TemplateRegistry);
    const fields = {"1":"Ada","2":"Shop","3":"REQ-123","4":"In transit.","5":"https://www.useloyalloop.com/delivery/private","6":"Tee, Cap","7":"In transit","8":"Rider: Tobi","9":"Tee + 1 more"};
    const note = {"1":"Owner","2":"Ada","3":"Tee + 1 more"};
    await p.sendDeliveryUpdate(pilot,fields);
    await p.sendReceiptRequest(pilot,fields);
    await p.sendCustomerMemoryPrompt(pilot,note);
    await p.sendCustomerMemoryPrompt(other,note);
    await p.sendOrderUpdate(other,fields);
    approved = false;
    await p.sendCustomerMemoryPrompt(pilot,note);
    await p.sendDeliveryUpdate(pilot,fields);
    const vars = (i:number) => JSON.parse(requestBody(fetchMock,i).get("ContentVariables")!);
    const compact = {"1":"In transit","2":"Shop · Tee + 1 more","3":"Rider: Tobi","4":"REQ-123"};
    expect(vars(0)).toEqual({...compact,"5":"delivery/private"});
    expect(vars(1)).toEqual(compact);
    expect(vars(2)).toEqual({"1":"Ada","2":"Tee + 1 more"});
    expect(requestBody(fetchMock,2).get("ContentSid")).toBe("HX5a6a30ebf2c8b540cc5d176ba4cb6cc2");
    expect(vars(3)).toEqual({"1":"Owner","2":"Ada"});
    expect(vars(5)).toEqual(vars(3));
    expect(vars(4)["1"]).toBe("Ada");
    expect(Object.keys(vars(4))).toHaveLength(5);
    expect(vars(6)).toEqual(vars(4));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads approved dashboard routes on each send without template environment variables", async () => {
    const values = Object.fromEntries(Object.entries(productionValues()).filter(([key]) => !key.endsWith("_CONTENT_SID")));
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = "HX" + "5".repeat(32);
    const second = "HX" + "6".repeat(32);
    const active = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(first);
    const provider = new TwilioWhatsAppProvider(config(values), { active } as unknown as TemplateRegistry);
    provider.onModuleInit();
    const fields = { "1": "Ada", "2": "Shop", "3": "REQ-1", "4": "Ready for pickup.", "5": "https://www.useloyalloop.com/delivery/sample" };
    await provider.sendDeliveryUpdate("+2348012345678", fields);
    await provider.sendDeliveryUpdate("+2348012345678", fields);
    await provider.sendOrderUpdate("+2348012345678", fields);
    expect(active.mock.calls).toEqual([["delivery"], ["delivery"], ["order_request"]]);
    expect(requestBody(fetchMock, 0).get("ContentSid")).toBe(first);
    expect(requestBody(fetchMock, 1).get("ContentSid")).toBe(second);
    expect(JSON.parse(requestBody(fetchMock, 1).get("ContentVariables")!)["5"]).toBe("delivery/sample");
  });

  it.each([false, true])("selects the launch photo template when configured (%s)", async enabled => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const values = productionValues();
    const mediaSid = "HX" + "4".repeat(32);
    const provider = new TwilioWhatsAppProvider(config({ ...values, TWILIO_PRODUCT_LAUNCH_MEDIA_CONTENT_SID: enabled ? mediaSid : "" }));
    const text = { "1": "Ada", "2": "Example shop", "3": "The item you saved is available." };
    const message = { ...text, "4": "https://example.com/product.jpg" };
    await provider.sendReminder("+2348012345678", message);
    const body = requestBody(fetchMock);
    expect(body.get("ContentSid")).toBe(enabled ? mediaSid : values.TWILIO_REMINDER_CONTENT_SID);
    expect(JSON.parse(body.get("ContentVariables")!)).toEqual(enabled ? message : text);
  });

  it("starts in Sandbox mode without production MG, VA, or HX SIDs", () => {
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    expect(() => provider.onModuleInit()).not.toThrow();
    expect(provider.status()).toEqual({
      whatsappMode: "sandbox",
      messagingConfigured: true,
      otpProvider: "internal-sandbox",
    });
  });

  it("sends Sandbox receipts as development-labelled text with the secure link", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    await provider.sendReceipt("+2348012345678", {
      "1": "Ada",
      "2": "King's Store",
      "3": "RCPT-123",
      "4": "https://www.useloyalloop.com/receipt/opaque-token",
    });

    const body = requestBody(fetchMock);
    expect(body.get("From")).toBe("whatsapp:+14155238886");
    expect(body.get("To")).toBe("whatsapp:+2348012345678");
    expect(body.get("Body")).toContain("DEVELOPMENT SANDBOX");
    expect(body.get("Body")).toContain(
      "https://www.useloyalloop.com/receipt/opaque-token",
    );
    expect(body.has("ContentSid")).toBe(false);
    expect(body.get("Body")).toContain("King's Store");
    expect(body.get("Body")).toContain("RCPT-123");
    expect(body.get("Body")).not.toMatch(/payment.*confirmed/i);
  });

  it("does not call Twilio for a Sandbox recipient not recorded as joined", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    await expect(
      provider.sendDeliveryUpdate("+2348099999999", {}),
    ).rejects.toThrow("has not joined this Sandbox");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps Sandbox tracking links and reminder content in test messages", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    await provider.sendDeliveryUpdate("+2348012345678", {
      "1": "Ada",
      "2": "King's Store",
      "3": "ORDER-123",
      "4": "out for delivery",
      "5": "https://www.useloyalloop.com/delivery/opaque-token",
    });
    await provider.sendReminder("+2348012345678", {
      "1": "Ada",
      "2": "King's Store",
      "3": "Your order is waiting for collection.",
    });

    expect(requestBody(fetchMock, 0).get("Body")).toContain(
      "https://www.useloyalloop.com/delivery/opaque-token",
    );
    expect(requestBody(fetchMock, 1).get("Body")).toContain(
      "Your order is waiting for collection.",
    );
  });

  it("attaches the quote-reply guide to Sandbox customer-memory prompts", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    await provider.sendCustomerMemoryPrompt("+2348012345678", {
      "1": "Ada",
      "2": "Amaka",
    });

    const body = requestBody(fetchMock);
    expect(body.get("Body")).toContain("Press and hold this message, tap Reply");
    expect(body.get("MediaUrl")).toBe(
      "https://www.useloyalloop.com/generated/customer-memory-reply-guide-v1.png",
    );
  });

  it("keeps the one-off Sandbox Founding Circle invitation free of recurring-update copy", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    await provider.sendFoundingAccess("+2348012345678", {
      "1": "Ada",
      "2": "Ada's Store",
      "3": "https://www.useloyalloop.com/join#invite=opaque-token",
      "4": "27 August 2026",
    });

    const body = requestBody(fetchMock).get("Body") || "";
    expect(body).toContain("If now isn’t the right time, no action is needed.");
    expect(body).not.toContain("Reply STOP");
  });

  it("stores only a salted Sandbox OTP digest and validates the delivered code", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    const started = await provider.sendOtp("+2348012345678");
    const deliveredBody = requestBody(fetchMock).get("Body") || "";
    const code = deliveredBody.match(/\b(\d{6})\b/)?.[1];

    expect(started.provider).toBe("internal-sandbox");
    expect(code).toMatch(/^\d{6}$/);
    expect(deliveredBody).toContain(
      `Your Loyal Loop security code is ${code}.`,
    );
    expect(deliveredBody).toContain(
      "It expires in 10 minutes. Never share this code",
    );
    expect(deliveredBody).toContain("We will never ask you for it.");
    expect(deliveredBody).not.toMatch(/â|ðŸ/);
    expect(started.reference).toMatch(/^sandbox:[^:]+:[0-9a-f]{64}$/);
    expect(started.reference).not.toContain(code);
    await expect(
      provider.verifyOtp(
        started.reference,
        "+2348012345678",
        code as string,
      ),
    ).resolves.toBe(true);
    await expect(
      provider.verifyOtp(started.reference, "+2348012345678", "000000"),
    ).resolves.toBe(false);
  });

  it("returns a clear Sandbox enrollment error for Twilio error 63015", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          { code: 63015, message: "Channel Sandbox recipient error" },
          400,
        ),
      ),
    );
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    await expect(
      provider.sendMessage("+2348012345678", "test"),
    ).rejects.toThrow("has not joined this Sandbox");
  });

  it("returns a clear development error when the Sandbox transport is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    const provider = new TwilioWhatsAppProvider(config(sandboxValues()));

    await expect(
      provider.sendOtp("+2348012345678"),
    ).rejects.toThrow("Development WhatsApp Sandbox is temporarily unreachable");
  });

  it("requires every registered-sender production dependency at startup", () => {
    const provider = new TwilioWhatsAppProvider(
      config({ TWILIO_WHATSAPP_MODE: "production", NODE_ENV: "development" }),
    );

    expect(() => provider.onModuleInit()).toThrow(
      /missing TWILIO_MESSAGING_SERVICE_SID/,
    );
    expect(() => provider.onModuleInit()).toThrow(
      /missing TWILIO_VERIFY_SERVICE_SID/,
    );

  });

  it("allows any valid E.164 production recipient during the soft launch", () => {
    const provider = new TwilioWhatsAppProvider(config(productionValues()));

    expect(provider.recipientEligibility("+447700900123")).toEqual({
      allowed: true,
    });
  });

  it("rejects Sandbox mode in a production runtime without an explicit staging override", () => {
    const provider = new TwilioWhatsAppProvider(
      config({ ...sandboxValues(), NODE_ENV: "production" }),
    );

    expect(() => provider.onModuleInit()).toThrow("development-only");
  });

  it("does not treat an isolated database label as deployed Sandbox authorization", () => {
    const provider = new TwilioWhatsAppProvider(
      config({
        ...sandboxValues(),
        NODE_ENV: "production",
        DATABASE_SAFETY_MODE: "isolated",
      }),
    );

    expect(() => provider.onModuleInit()).toThrow(
      "TWILIO_WHATSAPP_ALLOW_DEPLOYED_SANDBOX=true",
    );
  });

  it("allows Sandbox OTP against a live database after the explicit deployed override", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(
      config({
        ...sandboxValues(),
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://remote-placeholder/production",
        DATABASE_SAFETY_MODE: "production",
        TWILIO_WHATSAPP_ALLOW_DEPLOYED_SANDBOX: "true",
      }),
    );

    expect(() => provider.onModuleInit()).not.toThrow();
    await expect(provider.sendOtp("+2348012345678")).resolves.toMatchObject({
      provider: "internal-sandbox",
    });
    expect(requestBody(fetchMock).get("Body")).toContain(
      "LOYAL LOOP DEVELOPMENT SANDBOX",
    );
  });

  it("uses the production sender, Messaging Service, and approved receipt Content SID", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(productionValues()));
    provider.onModuleInit();

    await provider.sendReceipt("+2348012345678", {
      "1": "Ada",
      "2": "King's Store",
      "3": "LL-R-1001",
      "4": "https://www.useloyalloop.com/receipt/opaque-token",
      "5": "https://www.useloyalloop.com/og/receipt-message/receipt-id.png?expires=1&signature=signed",
    });

    const body = requestBody(fetchMock);
    expect(body.get("From")).toBe("whatsapp:+2349012345678");
    expect(body.get("MessagingServiceSid")).toBe(`MG${"b".repeat(32)}`);
    expect(body.get("ContentSid")).toBe(`HX${"d".repeat(32)}`);
    expect(JSON.parse(body.get("ContentVariables") || "{}")).toMatchObject({
      "3": "LL-R-1001",
      "4": "receipt/opaque-token",
      "5": "og/receipt-message/receipt-id.png?expires=1&signature=signed",
    });
    expect(body.has("Body")).toBe(false);
  });

  it("uses an approved order-journey CTA with a URL suffix", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(productionValues()));
    provider.onModuleInit();

    await provider.sendDeliveryUpdate("+2348012345678", {
      "1": "Ada",
      "2": "King's Store",
      "3": "REQ-1001",
      "4": "The shop accepted your request and is checking the final details.",
      "5": "https://www.useloyalloop.com/delivery/opaque-token",
    });

    const body = requestBody(fetchMock);
    expect(body.get("ContentSid")).toBe(`HX${"e".repeat(32)}`);
    expect(JSON.parse(body.get("ContentVariables") || "{}")).toMatchObject({
      "4": "The shop accepted your request and is checking the final details.",
      "5": "delivery/opaque-token",
    });
    expect(body.has("Body")).toBe(false);
  });

  it("retains the approved production reminder Content Template path", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(productionValues()));
    provider.onModuleInit();

    await provider.sendReminder("+2348012345678", {
      "1": "Ada",
      "2": "King's Store",
      "3": "Your order is waiting for collection.",
    });

    const body = requestBody(fetchMock);
    expect(body.get("MessagingServiceSid")).toBe(`MG${"b".repeat(32)}`);
    expect(body.get("ContentSid")).toBe(`HX${"f".repeat(32)}`);
    expect(body.has("Body")).toBe(false);
  });

  it("uses an approved Founding Circle CTA with a one-time URL suffix", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(productionValues()));
    provider.onModuleInit();

    await provider.sendFoundingAccess("+2348012345678", {
      "1": "Ada",
      "2": "Ada's Store",
      "3": "https://www.useloyalloop.com/join#invite=opaque-token",
      "4": "27/08/2026",
    });

    const body = requestBody(fetchMock);
    expect(body.get("ContentSid")).toBe(`HX${"1".repeat(32)}`);
    expect(JSON.parse(body.get("ContentVariables") || "{}")).toMatchObject({
      "2": "Ada's Store",
      "3": "join#invite=opaque-token",
      "4": "27/08/2026",
    });
    expect(body.has("Body")).toBe(false);
  });

  it("uses an approved owner digest CTA with a Today URL suffix", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(productionValues()));
    provider.onModuleInit();

    await provider.sendOwnerDigest("+2348012345678", {
      "1": "Ada",
      "2": "Ada's Store",
      "3": "2 orders need a reply and 1 payment needs review.",
      "4": "https://www.useloyalloop.com/dashboard?today=1",
    });

    const body = requestBody(fetchMock);
    expect(body.get("ContentSid")).toBe(`HX${"2".repeat(32)}`);
    expect(JSON.parse(body.get("ContentVariables") || "{}")).toMatchObject({
      "3": "2 orders need a reply and 1 payment needs review.",
      "4": "dashboard?today=1",
    });
    expect(body.has("Body")).toBe(false);
  });

  it("uses an approved customer-memory media template without an app URL", async () => {
    const fetchMock = successfulMessageFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(productionValues()));
    provider.onModuleInit();

    await provider.sendCustomerMemoryPrompt("+2348012345678", {
      "1": "Ada",
      "2": "Amaka",
    });

    const body = requestBody(fetchMock);
    expect(body.get("ContentSid")).toBe(`HX${"3".repeat(32)}`);
    expect(JSON.parse(body.get("ContentVariables") || "{}")).toMatchObject({
      "1": "Ada",
      "2": "Amaka",
    });
    expect(JSON.parse(body.get("ContentVariables") || "{}")).not.toHaveProperty("3");
    expect(body.has("Body")).toBe(false);
  });

  it("keeps production OTP delivery and validation on Twilio Verify WhatsApp", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ sid: "VEverification", status: "pending" }, 201))
      .mockResolvedValueOnce(jsonResponse({ sid: "VEverification", status: "approved" }, 200));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new TwilioWhatsAppProvider(config(productionValues()));
    provider.onModuleInit();

    const started = await provider.sendOtp("+2348012345678");
    const approved = await provider.verifyOtp(
      started.reference,
      "+2348012345678",
      "123456",
    );

    expect(started.provider).toBe("twilio-verify");
    expect(approved).toBe(true);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      `/Services/VA${"c".repeat(32)}/Verifications`,
    );
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain(
      `/Services/VA${"c".repeat(32)}/VerificationCheck`,
    );
  });
});

function sandboxValues() {
  return {
    TWILIO_WHATSAPP_MODE: "sandbox",
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://local-placeholder@localhost:5432/loyalloop",
    SESSION_HASH_SECRET: "test-session-hash-secret",
    TWILIO_ACCOUNT_SID: "ACsandbox",
    TWILIO_AUTH_TOKEN: "sandbox-auth-token",
    TWILIO_WHATSAPP_SANDBOX_FROM: "whatsapp:+14155238886",
    TWILIO_WHATSAPP_SANDBOX_JOINED_NUMBERS: "+2348012345678",
    TWILIO_WHATSAPP_WEBHOOK_URL:
      "https://api.useloyalloop.com/api/v1/messaging/webhooks/twilio",
    TWILIO_WHATSAPP_ENABLED: "true",
    TWILIO_WHATSAPP_VERIFY_ENABLED: "true",
    TWILIO_WHATSAPP_KILL_SWITCH: "false",
  };
}

function productionValues() {
  return {
    TWILIO_WHATSAPP_MODE: "production",
    NODE_ENV: "production",
    TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
    TWILIO_AUTH_TOKEN: "production-auth-token",
    TWILIO_WHATSAPP_SENDER: "+2349012345678",
    TWILIO_MESSAGING_SERVICE_SID: `MG${"b".repeat(32)}`,
    TWILIO_VERIFY_SERVICE_SID: `VA${"c".repeat(32)}`,
    TWILIO_RECEIPT_MEDIA_CONTENT_SID: `HX${"d".repeat(32)}`,
    TWILIO_DELIVERY_CONTENT_SID: `HX${"e".repeat(32)}`,
    TWILIO_REMINDER_CONTENT_SID: `HX${"f".repeat(32)}`,
    TWILIO_FOUNDING_ACCESS_CONTENT_SID: `HX${"1".repeat(32)}`,
    TWILIO_OWNER_DIGEST_CONTENT_SID: `HX${"2".repeat(32)}`,
    TWILIO_CUSTOMER_MEMORY_CONTENT_SID: `HX${"3".repeat(32)}`,
    TWILIO_WHATSAPP_WEBHOOK_URL:
      "https://api.useloyalloop.com/api/v1/messaging/webhooks/twilio",
    TWILIO_WHATSAPP_ENABLED: "true",
    TWILIO_WHATSAPP_VERIFY_ENABLED: "true",
    TWILIO_WHATSAPP_KILL_SWITCH: "false",
    TWILIO_WHATSAPP_PRODUCTION_READY: "true",
  };
}

function config(values: Record<string, string>) {
  return {
    get(key: string, fallback?: string) {
      return values[key] ?? fallback;
    },
    getOrThrow(key: string) {
      const value = values[key];
      if (!value) throw new Error(`Missing ${key}`);
      return value;
    },
  } as ConfigService;
}

function successfulMessageFetch() {
  return vi
    .fn()
    .mockImplementation(() =>
      Promise.resolve(
        jsonResponse({ sid: "SMmessage", status: "queued" }, 201),
      ),
    );
}

function jsonResponse(value: unknown, status: number) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>, call = 0) {
  const init = fetchMock.mock.calls[call]?.[1] as RequestInit;
  return new URLSearchParams(String(init.body));
}
