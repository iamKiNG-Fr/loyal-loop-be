import { BadRequestException } from "@nestjs/common";

type MessageDesign = {
  body: string;
  samples: string[];
  button?: { title: string; slot: number };
  media?: "receipt" | "product" | "guide";
};

const orderSamples = ["Ada", "Sade’s Studio", "REQ-2048", "Your bag is packed. You can collect it at the address on your order."];
export const designs = {
  receipt: {
    body: "Hi {{1}}, here’s your receipt from {{2}}. You’ll find the items and balance on receipt {{3}}.",
    samples: ["Ada", "Sade’s Studio", "RCP-2048", "receipt/sample", "og/receipt-message/sample.png"],
    button: { title: "View receipt", slot: 4 }, media: "receipt",
  },
  delivery: {
    body: "Hi {{1}} 👋 A quick update from {{2}} on order {{3}}. {{4}}",
    samples: [...orderSamples, "delivery/sample"], button: { title: "View order", slot: 5 },
  },
  order_request: {
    body: "Hi {{1}}, here's the latest from {{2}} about your request {{3}}. {{4}}",
    samples: ["Ada", "Sade’s Studio", "REQ-2048", "The shop has your request and will confirm your total and pickup or delivery details.", "request/sample"],
    button: { title: "View request", slot: 5 },
  },
  reminder: { body: "Hi {{1}}, a quick note from {{2}}. {{3}}", samples: ["Ada", "Sade’s Studio", "Your fitting is tomorrow at 10 am. See you then!"] },
  product_launch: {
    body: "Hi {{1}} 👋 Remember the item you saved from {{2}}? {{3}}",
    samples: ["Ada", "Sade’s Studio", "The woven tote is ready to shop. See colours and availability at myloop.fyi/sample", "https://example.com/tote.jpg"], media: "product",
  },
  founding_access: {
    body: "Hey {{1}}, King here 👋 I'd love to welcome {{2}} into the Founding Circle. Your setup link is yours until {{4}}.",
    samples: ["Sade", "Sade’s Studio", "founding-circle/sample", "Friday at 5 pm"], button: { title: "Set up my shop", slot: 3 },
  },
  owner_digest: {
    body: "Morning {{1}} 👋 Here’s what’s happening at {{2}}. {{3}}\n\nReply STOP to stop these updates.",
    samples: ["Sade", "Sade’s Studio", "Two orders are waiting for a reply and one transfer is ready to check.", "dashboard?view=today"], button: { title: "Open today’s tasks", slot: 4 },
  },
  customer_memory: {
    body: "Hey {{1}}, {{2}} has received their order. Anything you’d like to remember for next time? Reply to this message with a note, or reply SKIP.",
    samples: ["Sade", "Ada"], media: "guide",
  },
} satisfies Record<string, MessageDesign>;

export type TemplateEvent = keyof typeof designs;
export const templateEvents = Object.keys(designs) as TemplateEvent[];
export function eventKey(key: string): TemplateEvent {
  if (!Object.hasOwn(designs, key)) throw new BadRequestException("Unknown WhatsApp message type");
  return key as TemplateEvent;
}

export interface ContentLayout {
  body?: string;
  header_text?: string;
  footer?: string;
  subtitle?: string;
  title?: string;
  media?: string[];
  actions?: { type: string; title: string; url?: string }[];
}
export function previewLayout(event: TemplateEvent, layout: ContentLayout, origin: string) {
  const design: MessageDesign = designs[event];
  const fill = (s: string) => s.replace(/\{\{(\d+)\}\}/g, (token, n) => design.samples[Number(n) - 1] ?? token);
  const body = layout.body ?? "";
  const buttons = layout.actions ?? [];
  const media = layout.media ?? [];
  const errors: string[] = [];
  const expectedUrl = (n: number) => new Set([origin, "https://www.useloyalloop.com", "https://useloyalloop.com"].map(host => host + "/{{" + n + "}}"));
  const required = [...design.body.matchAll(/\{\{\d+\}\}/g)].map(m => m[0]);
  const fields = [body, layout.header_text, layout.title, layout.subtitle, layout.footer, ...media, ...buttons.flatMap(b => [b.title, b.url])].filter((s): s is string => !!s);
  const prose = [body, layout.header_text, layout.title, layout.subtitle, layout.footer, ...buttons.map(b => b.title)];
  if (prose.some(text => text && [...text.matchAll(/\{\{\d+\}\}/g)].some(m => !required.includes(m[0])))) {
    errors.push("Keep private link and image fields in their designated button or media header.");
  }
  if (event === "receipt" && /payment.{0,70}(is confirmed|has been confirmed|was received)/i.test(body)) errors.push("This wording confirms payment. Receipts can also have an outstanding balance. Choose neutral receipt wording.");
  if (!body || required.some(token => !body.includes(token))) errors.push("The message body needs the fields used by this event.");
  if (fields.some(s => /\{\{|\}\}/.test(fill(s)))) errors.push("This template uses a field the event cannot supply.");
  if (design.button) {
    if (buttons.length !== 1 || buttons[0]?.type.toUpperCase() !== "URL" || !expectedUrl(design.button.slot).has(buttons[0]?.url ?? "")) errors.push("Use the event’s private link in a single URL button.");
  } else if (buttons.length) errors.push("This event does not supply a button destination.");
  if (design.media === "receipt" && (media.length !== 1 || !expectedUrl(5).has(media[0]!))) errors.push("Use the signed receipt image in the media header.");
  if (design.media === "product" && (media.length !== 1 || media[0] !== "{{4}}")) errors.push("The product photo must use {{4}}.");
  if (design.media === "guide" && (media.length > 1 || media.some(url => !/^https:\/\/[^{}\s]+$/.test(url)))) errors.push("Use a fixed public guide image.");
  if (!design.media && media.length) errors.push("This event has no image.");
  if (event === "owner_digest" && !/\bSTOP\b/i.test(body)) errors.push("Keep the STOP instruction in the business digest.");
  return { body: fill(body), header: fill(layout.header_text ?? layout.title ?? ""), footer: fill(layout.footer ?? layout.subtitle ?? ""),
    buttons: buttons.map(b => ({ title: fill(b.title), url: fill(b.url ?? "") })), media: media.length ? design.media : null, errors };
}

export function suggestedLayout(event: TemplateEvent, origin: string): ContentLayout {
  const d: MessageDesign = designs[event];
  const url = (n: number) => origin + "/{{" + n + "}}";
  return { body: d.body, ...(d.button ? { actions: [{ type: "URL", title: d.button.title, url: url(d.button.slot) }] } : {}),
    ...(d.media ? { media: [d.media === "receipt" ? url(5) : d.media === "product" ? "{{4}}" : origin + "/generated/customer-memory-reply-guide-v1.png"] } : {}) };
}
