import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";
import type { PrismaService } from "../prisma/prisma.service";
import { previewLayout, suggestedLayout, templateEvents } from "./template-catalog";
import { TemplateRegistry } from "./template-registry.service";

const origin = "https://www.useloyalloop.com";
const sid = "HX" + "a".repeat(32);
function fixture(status: string, layout = suggestedLayout("receipt", origin)) {
  const route = { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn() };
  const tx = { whatsAppTemplateRoute: route, platformAdminAuditLog: { create: vi.fn() } };
  const db = { ...tx, $transaction: (fn: (db: typeof tx) => unknown) => fn(tx) };
  const config = { get: (key: string) => key === "TWILIO_ACCOUNT_SID" || key === "TWILIO_AUTH_TOKEN" ? "test" : undefined };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.endsWith("/ApprovalRequests")
    ? { whatsapp: { status, content_type: "whatsapp/card" } }
    : { friendly_name: "receipt_v2", types: { "whatsapp/card": layout }, language: "en" })));
  return { registry: new TemplateRegistry(db as unknown as PrismaService, config as ConfigService), tx };
}
afterEach(() => vi.unstubAllGlobals());

describe("WhatsApp template routing", () => {
  it.each(templateEvents)("builds a compatible preview for the suggested %s design", event => {
    const layout = previewLayout(event, suggestedLayout(event, origin), origin);
    expect(layout.errors).toEqual([]);
    expect(layout.body).not.toMatch(/\{\{/);
  });
  it("uses the same samples for a Twilio preview and saves an approved switch with its audit record", async () => {
    const { registry, tx } = fixture("approved");
    expect(await registry.preview("receipt", sid)).toMatchObject({ canActivate: true, media: "receipt", body: expect.stringContaining("Sade’s Studio"), buttons: [{ title: "View receipt", url: origin + "/receipt/sample" }] });
    await registry.activate("receipt", sid, null, "admin");
    expect(tx.whatsAppTemplateRoute.upsert).toHaveBeenCalledWith({ where: { event: "receipt" }, create: { event: "receipt", sid }, update: { sid } });
    expect(tx.platformAdminAuditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ actorAdminId: "admin", before: { sid: null }, after: expect.objectContaining({sid}) }) });
    tx.whatsAppTemplateRoute.findUnique.mockResolvedValue({ sid });
    expect(await registry.active("receipt")).toBe(sid);
    await expect(registry.activate("receipt", sid, null, "admin")).rejects.toThrow(/Another admin/);
  });
  it.each(["pending", "rejected", "paused", "disabled", "unsubmitted"])("blocks a %s version at activation", async status => {
    const { registry, tx } = fixture(status);
    await expect(registry.activate("receipt", sid, null, "admin")).rejects.toThrow(/approved/);
    expect(tx.whatsAppTemplateRoute.upsert).not.toHaveBeenCalled();
  });
  it("blocks approved templates with a mismatched private link or missing media", async () => {
    const { registry } = fixture("approved", { body: "Hi {{1}}, {{2}} receipt {{3}}", actions: [{ title: "View receipt", type: "URL", url: "https://other.example/{{4}}" }] });
    expect(await registry.preview("receipt", sid)).toMatchObject({ canActivate: false, errors: expect.arrayContaining([expect.stringContaining("private link"), expect.stringContaining("signed receipt")]) });
  });
});

it.each([["approved","UTILITY",true],["approved","MARKETING",false],["pending","UTILITY",false]] as const)("gates pilot messages on %s %s", async (status,category,expected) => {
  const { registry } = fixture(status);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({whatsapp:{status,category}})));
  expect(await registry.approvedOrderLayout(sid)).toBe(expected);
  expect(await registry.approvedOrderLayout(sid)).toBe(expected);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["approved", "pending", "rejected"])("routes receipt buttons only for an approved utility template (%s)", async status => {
  const { registry } = fixture(status);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ whatsapp: { status, category: "UTILITY" } })));
  const result = await registry.receiptConfirmationSid();
  expect(Boolean(result)).toBe(status === "approved");
  expect(await registry.receiptConfirmationSid()).toBe(result);
  expect(fetch).toHaveBeenCalledTimes(1);
});
