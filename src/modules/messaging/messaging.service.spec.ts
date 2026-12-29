import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MessagingService, compactItems, orderSummary, normalizePhone, verifyTwilioSignature } from "./messaging.service";

describe("Twilio webhook security", () => {
  it("validates the exact callback URL plus sorted form values", () => {
    const token = "private-test-token";
    const url = "https://api.useloyalloop.com/api/v1/messaging/webhooks/twilio";
    const values = { MessageSid: "SM123", MessageStatus: "delivered" };
    const signed = `${url}MessageSidSM123MessageStatusdelivered`;
    const signature = createHmac("sha1", token).update(signed).digest("base64");
    expect(verifyTwilioSignature(token, url, values, signature)).toBe(true);
    expect(verifyTwilioSignature(token, url, { ...values, MessageStatus: "failed" }, signature)).toBe(false);
  });

  it("normalizes Twilio and human-formatted phone addresses consistently", () => {
    expect(normalizePhone("whatsapp:+234 (801) 234-5678")).toBe("+2348012345678");
  });
});

describe("WhatsApp consent", () => {
  it("records explicit order-journey consent against the normalized phone", async () => {
    const upsert = vi.fn().mockResolvedValue({});
    const service = new MessagingService(
      { messagingConsent: { upsert } } as never,
      { get: vi.fn(() => "test-session-secret") } as never,
      {} as never,
      {} as never,
    );

    await service.grantPhoneConsent(
      "whatsapp:+234 (801) 234-5678",
      "DELIVERY",
      "order-request",
      "customer-account-1",
    );

    expect(upsert).toHaveBeenCalledWith({
      where: {
        phoneHash_purpose: {
          phoneHash: expect.any(String),
          purpose: "DELIVERY",
        },
      },
      create: expect.objectContaining({
        customerAccountId: "customer-account-1",
        purpose: "DELIVERY",
        source: "order-request",
      }),
      update: expect.objectContaining({
        customerAccountId: "customer-account-1",
        revokedAt: null,
        source: "order-request",
      }),
    });
  });

  it("queues one consented social launch message per customer and launch moment", async () => {
    const upsert = vi.fn().mockResolvedValue({ id: "outbox-1", status: "PENDING" });
    const service = new MessagingService(
      {
        messageOutbox: { upsert },
        messagingConsent: { findUnique: vi.fn().mockResolvedValue({ revokedAt: null }) },
        messagingSuppression: { findUnique: vi.fn().mockResolvedValue(null) },
      } as never,
      { get: vi.fn((key: string) => key === "SESSION_HASH_SECRET" ? "test-session-secret" : undefined) } as never,
      {} as never,
      {} as never,
    );
    const launchAt = new Date("2026-08-15T12:00:00.000Z");

    await service.enqueueProductLaunch({
      businessId: "business-1",
      businessName: "King's Store",
      customerAccountId: "customer-1",
      customerName: "Ada",
      launchAt,
      phone: "+2348012345678",
      productId: "product-1",
      productName: "Ankara Haven",
      url: "https://www.useloyalloop.com/shop/kings-store?product=product-1",
    });

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        idempotencyKey: `product-launch:product-1:${launchAt.getTime()}:customer-1`,
        payload: expect.objectContaining({ "3": expect.stringContaining("just dropped 🎉") }),
        purpose: "REMINDER",
        status: "PENDING",
      }),
    }));
  });
});

describe("Commerce journey WhatsApp payloads", () => {
  it("keeps large orders to one product and the remaining unit count", () => {
    expect(compactItems([{name:"Tee",quantity:2,variantName:"Blue"}, {name:"Hat",quantity:3}, {name:"Bag",quantity:1}])).toBe("2 × Tee + 4 more");
    expect(compactItems([{name:"Tee",quantity:1,variantName:"Blue"}])).toBe("Tee · Blue");
    expect(compactItems([{name:"A".repeat(80),quantity:1}])).toHaveLength(28);
    expect(compactItems([])).toBe("");
  });

  it("identifies a mixed order without leaking formatting or unbounded names", () => {
    expect(orderSummary([{name:"*Tee*\n",variantName:"Black",quantity:2},{name:"Cap",quantity:1},{name:"Bag",quantity:3}])).toBe("2 × Tee · Black, Cap + 3 more");
    expect(orderSummary([{name:"X".repeat(120),quantity:1}])).toHaveLength(43);
    expect(orderSummary([])).toBe("");
  });
  it("uses an opaque request journey link and the customer-facing rejection reason", async () => {
    const outboxUpsert = vi.fn().mockResolvedValue({ id: "outbox-1", status: "SUPPRESSED" });
    const shareTokenCreate = vi.fn().mockResolvedValue({ id: "token-1" });
    const service = new MessagingService(
      {
        messageOutbox: { upsert: outboxUpsert },
        messagingConsent: { findUnique: vi.fn().mockResolvedValue(null) },
        messagingSuppression: { findUnique: vi.fn().mockResolvedValue(null) },
        orderRequest: {
          findUnique: vi.fn().mockResolvedValue({
            business: { name: "King's Store" },
            businessId: "business-1",
            customerAccountId: "account-1",
            customerName: "Ada",
            customerPhone: "+2348012345678",
            id: "request-1",
            referenceCode: "REQ-PUBLIC-CODE",
          }),
        },
        orderRequestShareToken: { create: shareTokenCreate },
      } as never,
      utilityConfig() as never,
      {} as never,
      {} as never,
    );

    await service.enqueuePaymentProofRejected(
      "request-1",
      "proof-1",
      "The amount does not match the receipt",
    );

    expect(shareTokenCreate).toHaveBeenCalledWith({
      data: { orderRequestId: "request-1", tokenHash: expect.any(String) },
    });
    const create = outboxUpsert.mock.calls[0]?.[0]?.create;
    expect(create.payload["4"]).toContain("The amount does not match the receipt");
    expect(create.payload["5"]).toMatch(/^https:\/\/www\.useloyalloop\.com\/request\/[A-Za-z0-9_-]+$/);
    expect(create.payload["5"]).not.toContain("REQ-PUBLIC-CODE");
    expect(create.idempotencyKey).toBe("payment-proof-rejected:proof-1");
  });

  it("includes the delivery service and rider details in an in-transit update", async () => {
    const outboxUpsert = vi.fn().mockResolvedValue({ id: "outbox-2", status: "SUPPRESSED" });
    const service = new MessagingService(
      {
        delivery: {
          findFirst: vi.fn().mockResolvedValue({
            business: { name: "King's Store" },
            businessId: "business-1",
            courierName: "Tobi",
            courierPhone: "+2348012345678",
            courierService: "Shop delivery",
            customer: { accountId: "account-1", name: "Ada", phone: "+2348099999999" },
            id: "delivery-1",
            sale: { items: [{name:"Tee",quantity:2}], referenceCode: "LL-ORDER-1", sourceRequest: { referenceCode: "REQ-ORIGINAL" } },
            status: "IN_TRANSIT",
            updatedAt: new Date("2026-08-24T08:00:00.000Z"),
          }),
        },
        deliveryShareToken: { create: vi.fn().mockResolvedValue({ id: "token-2" }) },
        messageOutbox: { upsert: outboxUpsert },
        messagingConsent: { findUnique: vi.fn().mockResolvedValue(null) },
        messagingSuppression: { findUnique: vi.fn().mockResolvedValue(null) },
      } as never,
      utilityConfig() as never,
      {} as never,
      {} as never,
    );

    await service.enqueueDelivery(
      { businessId: "business-1", userId: "owner-1" },
      "delivery-1",
    );

    const create = outboxUpsert.mock.calls[0]?.[0]?.create;
    expect(create.payload["3"]).toBe("REQ-ORIGINAL");
    expect(create.payload["6"]).toBe("2 × Tee");
    expect(create.payload["7"]).toBe("In transit");
    expect(create.payload["9"]).toBe("2 × Tee");
    expect(create.payload["4"]).toBe(
      "In transit with Shop delivery. Rider: Tobi, +2348012345678. Confirm receipt only after your parcel reaches you.",
    );
    expect(create.payload["5"]).toMatch(/^https:\/\/www\.useloyalloop\.com\/delivery\/[A-Za-z0-9_-]+$/);
  });
  it.each(["CUSTOMER_PICKUP", "CUSTOMER_RIDER"])("queues pickup-ready context for %s", async (journeyMethod) => {
    const outboxUpsert = vi.fn().mockResolvedValue({ id: "outbox-2", status: "SUPPRESSED" });
    const service = new MessagingService(
      {
        delivery: {
          findFirst: vi.fn().mockResolvedValue({
            business: { name: "King's Store" },
            businessId: "business-1",
            courierName: "Tobi",
            courierPhone: "+2348012345678",
            courierService: "Shop delivery",
            customer: { accountId: "account-1", name: "Ada", phone: "+2348099999999" },
            id: "delivery-1",
            sale: { referenceCode: "LL-ORDER-1" },
            status: "READY_FOR_PICKUP",
            journeyMethod,
            updatedAt: new Date("2026-08-24T08:00:00.000Z"),
          }),
        },
        deliveryShareToken: { create: vi.fn().mockResolvedValue({ id: "token-2" }) },
        messageOutbox: { upsert: outboxUpsert },
        messagingConsent: { findUnique: vi.fn().mockResolvedValue(null) },
        messagingSuppression: { findUnique: vi.fn().mockResolvedValue(null) },
      } as never,
      utilityConfig() as never,
      {} as never,
      {} as never,
    );

    await service.enqueueDelivery(
      { businessId: "business-1", userId: "owner-1" },
      "delivery-1",
    );

    const create = outboxUpsert.mock.calls[0]?.[0]?.create;
    expect(create.payload["4"]).toContain(journeyMethod === "CUSTOMER_PICKUP" ? "Ready for pickup" : "Ready for your rider");
    expect(create.payload["4"]).not.toContain("In transit");
    expect(create.templateKey).toBe("delivery");
    expect(create.payload["5"]).toMatch(/^https:\/\/www\.useloyalloop\.com\/delivery\/[A-Za-z0-9_-]+$/);
  });
});

describe("WhatsApp inbound replies", () => {
  it("binds one plain note to the tapped seller prompt and lets Skip cancel it", async () => {
    let session: any = null;
    const phone = "+2348012345678";
    const store = {
      upsert: vi.fn(async ({create}) => {
        if (create.eventType === "pending_customer_note") session = {id:"session",...create};
        return {id:"event", processedAt:null};
      }),
      findUnique: vi.fn(async ()=>session),
      deleteMany: vi.fn(async ()=>{const count=session?1:0;session=null;return {count}}),
      updateMany: vi.fn().mockResolvedValue({count:1}),
    };
    const create = vi.fn();
    const prisma: any = {messagingWebhookEvent:store,messagingSuppression:{findUnique:async()=>null},
      business:{findFirst:async()=>({preferences:{customerMemoryPhone:phone,customerMemoryWhatsapp:true}})},
      messageOutbox:{findFirst:async()=>({businessId:"shop",recipientUserId:"owner",toAddress:phone,payload:{_context:{customerId:"buyer"}}})},
      customer:{findFirst:async()=>({id:"buyer",name:"Ada"})},customerNote:{create}};
    prisma.$transaction = async (fn: any)=>fn(prisma);
    const sendMessage = vi.fn();
    const svc = new MessagingService(prisma,webhookConfig() as never,{sendMessage} as never,{record:vi.fn()} as never);
    let index=0;
    const send = (text:string,button?:string,from=phone)=>{
      const v={MessageSid:"SM"+index++, From:"whatsapp:"+from,Body:text,...(button?{OriginalRepliedMessageSid:"SMparent",ButtonPayload:button}:{})};
      return svc.handleTwilioWebhook(webhookSignature(v),v);
    };
    await send("Add note","ll_note_add","+2348012349999");
    expect(session).toBeNull();
    await send("Add note","ll_note_add");
    expect(session).toBeTruthy();
    await send("Skip","ll_note_skip");
    await send("not a note");
    expect(create).not.toHaveBeenCalled();
    await send("Add note","ll_note_add");
    session.payload.expires="1";
    await send("too late");
    expect(create).not.toHaveBeenCalled();
    await send("Add note","ll_note_add");
    await send("Blue, size L");
    await send("unrelated");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({data:{customerId:"buyer",authorId:"owner",content:"Blue, size L"}});
  });
  it("saves a quoted customer-memory reply against the matching customer", async () => {
    const customerNoteCreate = vi.fn().mockResolvedValue({ id: "note-1" });
    const activityRecord = vi.fn().mockResolvedValue({ id: "activity-1" });
    const sendMessage = vi.fn().mockResolvedValue({
      sid: "SMack",
      status: "queued",
      provider: "twilio-whatsapp-production",
    });
    const prisma = {
      messagingWebhookEvent: {
        upsert: vi.fn().mockResolvedValue({ id: "event-1", processedAt: null }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      messageOutbox: {
        findFirst: vi.fn().mockResolvedValue({
          businessId: "business-1",
          recipientUserId: "owner-1",
          toAddress: "+2348012345678",
          payload: {
            "1": "Ada",
            "2": "Amaka",
            _context: {
              customerId: "customer-1",
              deliveryId: "delivery-1",
            },
          },
        }),
      },
      customer: {
        findFirst: vi.fn().mockResolvedValue({ id: "customer-1", name: "Amaka" }),
      },
      customerNote: { create: customerNoteCreate },
      $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback(prisma)),
    };
    const service = new MessagingService(
      prisma as never,
      webhookConfig() as never,
      { sendMessage } as never,
      { record: activityRecord } as never,
    );
    const values = {
      MessageSid: "SMreply",
      From: "whatsapp:+2348012345678",
      Body: "Prefers size 42 and evening delivery.",
      OriginalRepliedMessageSid: "SMprompt",
    };

    await service.handleTwilioWebhook(webhookSignature(values), values);

    expect(prisma.messageOutbox.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          providerReference: "SMprompt",
          templateKey: "customer_memory",
        },
      }),
    );
    expect(customerNoteCreate).toHaveBeenCalledWith({
      data: {
        customerId: "customer-1",
        authorId: "owner-1",
        content: "Prefers size 42 and evening delivery.",
      },
    });
    expect(activityRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: "business-1",
        customerId: "customer-1",
        deliveryId: "delivery-1",
        type: "CUSTOMER_NOTE_ADDED",
      }),
      prisma,
    );
    expect(sendMessage).toHaveBeenCalledWith(
      "whatsapp:+2348012345678",
      "Saved to Amaka's customer memory.",
    );
  });

  it("does not treat an ordinary unquoted WhatsApp message as a customer note", async () => {
    const findFirst = vi.fn();
    const values = {
      MessageSid: "SMordinary",
      From: "whatsapp:+2348012345678",
      Body: "Prefers size 42.",
    };
    const service = new MessagingService(
      {
        messagingWebhookEvent: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockResolvedValue({ id: "event-2", processedAt: null }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        messageOutbox: { findFirst },
      } as never,
      webhookConfig() as never,
      { sendMessage: vi.fn() } as never,
      { record: vi.fn() } as never,
    );

    await service.handleTwilioWebhook(webhookSignature(values), values);

    expect(findFirst).not.toHaveBeenCalled();
  });

  it("enforces Twilio STOP events even when the message body is not the keyword", async () => {
    const suppressionUpsert = vi.fn().mockResolvedValue({});
    const values = {
      MessageSid: "SMstop",
      From: "whatsapp:+2348012345678",
      Body: "Please stop these updates",
      OptOutType: "STOP",
    };
    const service = new MessagingService(
      {
        messagingWebhookEvent: {
          deleteMany: vi.fn().mockResolvedValue({count:0}),
          upsert: vi.fn().mockResolvedValue({ id: "event-3", processedAt: null }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        messagingSuppression: { upsert: suppressionUpsert },
      } as never,
      webhookConfig() as never,
      { sendMessage: vi.fn() } as never,
      { record: vi.fn() } as never,
    );

    await service.handleTwilioWebhook(webhookSignature(values), values);

    expect(suppressionUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ source: "twilio-inbound" }),
      }),
    );
  });
});

function webhookConfig() {
  return {
    get(key: string, fallback?: string) {
      if (key === "TWILIO_WHATSAPP_WEBHOOK_URL") {
        return "https://api.useloyalloop.com/api/v1/messaging/webhooks/twilio";
      }
      if (key === "TWILIO_AUTH_TOKEN") return "private-test-token";
      if (key === "SESSION_HASH_SECRET") return "test-session-secret";
      return fallback;
    },
  };
}

function utilityConfig() {
  return {
    get(key: string, fallback?: string) {
      if (key === "APP_URL") return "https://www.useloyalloop.com";
      if (key === "SESSION_HASH_SECRET") return "test-session-secret";
      return fallback;
    },
  };
}

function webhookSignature(values: Record<string, string | undefined>) {
  const url = "https://api.useloyalloop.com/api/v1/messaging/webhooks/twilio";
  const signed = Object.keys(values)
    .sort()
    .reduce((result, key) => `${result}${key}${values[key] ?? ""}`, url);
  return createHmac("sha1", "private-test-token")
    .update(signed)
    .digest("base64");
}

describe("WhatsApp delivery receipts", () => {
  const phone = "+2348012345678";
  it.each(["ll_received", "ll_view_order", "other-sender", "no-parent"])("binds %s to the original delivery and sender", async variant => {
    const confirm = vi.fn();
    const sendMessage = vi.fn();
    const db = {
      messagingWebhookEvent: {
        upsert: vi.fn().mockResolvedValue({ id: "event" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      messageOutbox: { findFirst: vi.fn().mockResolvedValue({
        toAddress: phone, customerAccountId: "buyer", customerAccount: { phone },
        payload: { "5": "https://www.useloyalloop.com/delivery/order-token" },
      }) },
    };
    const service = new MessagingService(db as never, webhookConfig() as never, { sendMessage } as never, {} as never);
    service.registerReceiptHandler(confirm);
    const values = {
      From: "whatsapp:" + (variant === "other-sender" ? "+2348099999999" : phone),
      MessageSid: "SMin", ButtonPayload: variant === "ll_view_order" ? variant : "ll_received",
      OriginalRepliedMessageSid: variant === "no-parent" ? "" : "SMout",
    };
    await service.handleTwilioWebhook(webhookSignature(values), values);
    if (variant === "ll_received") expect(confirm).toHaveBeenCalledWith("buyer", "order-token");
    else expect(confirm).not.toHaveBeenCalled();
    if (variant === "other-sender") expect(sendMessage).not.toHaveBeenCalled();
    if (variant === "ll_view_order") expect(sendMessage).toHaveBeenCalledWith(values.From, expect.stringContaining("/delivery/order-token"));
  });

  it.each(["IN_TRANSIT", "DELIVERED"])("schedules a deferred, stage-specific reminder for %s", async status => {
    const upsert = vi.fn().mockResolvedValue({ id: "out", status: "PENDING" });
    const db = {
      delivery: { findFirst: vi.fn().mockResolvedValue({
        id: "parcel", status, updatedAt: new Date(), customer: { accountId: "buyer", phone, name: "Ada" },
        business: { name: "Shop" }, sale: { paymentStatus: "PAID", referenceCode: "ref" },
      }) },
      deliveryShareToken: { create: vi.fn() }, messageOutbox: { upsert },
      messagingConsent: { findUnique: vi.fn().mockResolvedValue({}) }, messagingSuppression: { findUnique: vi.fn() },
    };
    const config = { get: (key: string) => key === "TWILIO_RECEIPT_CONFIRMATION_CONTENT_SID" ? "HX" + "1".repeat(32) : utilityConfig().get(key) };
    const service = new MessagingService(db as never, config as never, { status: () => ({whatsappMode:"production"}), supportsReceiptRequest: async () => true } as never, {} as never);
    const now = Date.now();
    await service.enqueueDelivery({businessId:"shop", userId:"owner"}, "parcel");
    const reminder = upsert.mock.calls[1][0].create;
    expect(reminder.templateKey).toBe("receipt_confirmation");
    expect(reminder.idempotencyKey).toBe("receipt-reminder:parcel:" + status);
    expect(reminder.nextAttemptAt.getTime() - now).toBeGreaterThanOrEqual((status === "DELIVERED" ? 2 : 24) * 3600000);
    expect(reminder.nextAttemptAt.getTime() - now).toBeLessThan((status === "DELIVERED" ? 2 : 24) * 3600000 + 5000);
  });

  it("separates unpaid dispatch from settlement and deduplicates concurrent paid updates", async () => {
    const parcel = { id:"parcel", status:"IN_TRANSIT", updatedAt:new Date(1000), business:{name:"Shop"},
      customer:{phone,accountId:"buyer",name:"Ada"}, sale:{referenceCode:"test",paymentStatus:"PARTIAL"} };
    const findFirst = vi.fn().mockResolvedValue(parcel);
    const upsert = vi.fn().mockResolvedValue({id:"msg",status:"PENDING"});
    const db = {delivery:{findFirst}, deliveryShareToken:{create:vi.fn()},messageOutbox:{upsert},
      messagingConsent:{findUnique:vi.fn().mockResolvedValue({})},messagingSuppression:{findUnique:vi.fn()}};
    const service = new MessagingService(db as never, utilityConfig() as never,
      {status:()=>({whatsappMode:"production"}),supportsReceiptRequest:async()=>true} as never,{} as never);
    const auth = {businessId:"shop",userId:"owner"};
    await service.enqueueDelivery(auth,"parcel");
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0][0].create.payload["4"]).toContain("once payment is recorded");
    parcel.sale.paymentStatus="PAID";
    await service.requestReceiptAfterPayment(auth,"sale");
    expect(findFirst.mock.calls[1][0].where).toMatchObject({businessId:"shop",saleId:"sale",sale:{paymentStatus:"PAID"},
      OR:[{status:"IN_TRANSIT"},{status:"DELIVERED"}],issues:{none:{status:"OPEN"}}});
    const sent = upsert.mock.calls.map(([input])=>input.create);
    expect(sent[1].templateKey).toBe("receipt_confirmation");
    expect(sent[1].idempotencyKey).not.toBe(sent[0].idempotencyKey);
    expect(sent[1].payload["4"]).toContain("Payment received");
    expect(sent[1].payload["7"]).toBe("Payment received");
    await service.enqueueDelivery(auth,"parcel");
    expect(upsert.mock.calls[3][0].create.idempotencyKey).toBe(sent[1].idempotencyKey);
    findFirst.mockResolvedValueOnce(null);
    await service.requestReceiptAfterPayment(auth,"closed");
    expect(upsert).toHaveBeenCalledTimes(5);
  });

  it("drops a reminder once the delivery leaves its original stage", async () => {
    const db = {
      messageOutbox: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({ status: "PENDING", customerAccountId: "buyer", toAddress: phone,
          payload: { _context: { reminder: "yes", stage: "IN_TRANSIT", deliveryId: "parcel" } } }),
        update: vi.fn(),
      },
      delivery: { findFirst: vi.fn().mockResolvedValue({status:"DELIVERED",customer:{phone}}) },
      customerAccount: {findUnique: vi.fn().mockResolvedValue({phone})},
    };
    const config = { get: (key: string) => key === "TWILIO_WHATSAPP_ENABLED" ? "true" : key === "TWILIO_WHATSAPP_KILL_SWITCH" ? "false" : utilityConfig().get(key) };
    const service = new MessagingService(db as never, config as never, { status: () => ({whatsappMode:"sandbox"}) } as never, {} as never);
    await expect(service.processOne("reminder")).resolves.toBe("SUPPRESSED");
  });
});
