import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "../../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { type ContentLayout, eventKey, previewLayout, suggestedLayout, templateEvents, type TemplateEvent } from "./template-catalog";

const sidPattern = /^HX[0-9a-f]{32}$/i;
type Content = { sid: string; friendly_name: string; language: string; types: Record<string, ContentLayout> };
type Approval = { whatsapp?: { status?: string; category?: string; content_type?: string } };
type Page = { contents: Content[]; meta: { next_page_url?: string | null } };

@Injectable()
export class TemplateRegistry {
  constructor(private readonly db: PrismaService, private readonly config: ConfigService) {}

  private get origin() {
    return new URL(this.config.get<string>("APP_URL") || "https://www.useloyalloop.com").origin;
  }

  private fallback(event: TemplateEvent) {
    const aliases: Partial<Record<TemplateEvent, string>> = { receipt: "RECEIPT_MEDIA", order_request: "DELIVERY", product_launch: "PRODUCT_LAUNCH_MEDIA" };
    const key = aliases[event] ?? event.toUpperCase();
    return this.config.get<string>(`TWILIO_${key}_CONTENT_SID`) || this.config.get<string>(`TWILIO_WHATSAPP_${key}_CONTENT_SID`) || null;
  }

  async active(event: TemplateEvent) {
    const route = await this.db.whatsAppTemplateRoute.findUnique({ where: { event } });
    return route?.sid ?? this.fallback(event);
  }

  async settings() {
    const routes = await this.db.whatsAppTemplateRoute.findMany();
    return templateEvents.map(event => {
      const route = routes.find(row => row.event === event);
      const draft = suggestedLayout(event, this.origin);
      return { event, sid: route?.sid ?? this.fallback(event), source: route ? "dashboard" : "default",
        draft, example: previewLayout(event, draft, this.origin) };
    });
  }

  private async get<T>(path: string): Promise<T> {
    const account = this.config.get<string>("TWILIO_ACCOUNT_SID");
    const token = this.config.get<string>("TWILIO_AUTH_TOKEN");
    if (!account || !token) throw new ServiceUnavailableException("Connect the existing Twilio account to load templates.");
    let response: Response;
    try {
      response = await fetch("https://content.twilio.com/v1/" + path, {
        headers: { Authorization: "Basic " + Buffer.from(account + ":" + token).toString("base64") },
        redirect: "error", signal: AbortSignal.timeout(8000),
      });
    } catch { throw new ServiceUnavailableException("Twilio could not be reached. Try again."); }
    if (response.status === 404) throw new BadRequestException("Twilio could not find that template in this account.");
    if (!response.ok) throw new ServiceUnavailableException("Twilio could not load templates. Check Content API access or try again.");
    return response.json() as Promise<T>;
  }

  async choices(cursor = "") {
    if (typeof cursor !== "string" || cursor.length > 2000) throw new BadRequestException("Invalid page token");
    const params = new URLSearchParams({ PageSize: "50" });
    if (cursor) params.set("PageToken", cursor);
    const page = await this.get<Page>("Content?" + params);
    return { items: page.contents.map(c => ({ sid: c.sid, name: c.friendly_name, language: c.language })),
      next: page.meta.next_page_url ? new URL(page.meta.next_page_url).searchParams.get("PageToken") : null };
  }

  private readonly orderApprovals = new Map<string, { expires: number; active: boolean }>();

  async approvedOrderLayout(sid: string) {
    if (!sidPattern.test(sid)) return false;
    const cached = this.orderApprovals.get(sid);
    if (cached && cached.expires > Date.now()) return cached.active;
    try {
      const { whatsapp } = await this.get<Approval>("Content/" + sid + "/ApprovalRequests");
      const active = whatsapp?.status === "approved" && whatsapp.category === "UTILITY";
      this.orderApprovals.set(sid, { expires: Date.now() + (active ? 900000 : 60000), active });
      return active;
    } catch { return false; }
  }

  private receiptApproval?: { expires: number, sid: string | null };

  async receiptConfirmationSid(): Promise<string | null> {
    const configured = this.config.get<string>("TWILIO_RECEIPT_CONFIRMATION_CONTENT_SID");
    if (configured !== undefined) return sidPattern.test(configured) ? configured : null;
    if (this.receiptApproval && this.receiptApproval.expires > Date.now()) return this.receiptApproval.sid;
    const sid = "HX7f3a24d50f42ac49145244fbff5aa7b1";
    try {
      // Check the account actually owns this approved utility template before using it.
      const approval = await this.get<Approval>("Content/" + sid + "/ApprovalRequests");
      const active = approval.whatsapp?.status === "approved" && approval.whatsapp.category === "UTILITY";
      this.receiptApproval = { expires: Date.now() + 15 * 60000, sid: active ? sid : null };
    } catch {
      this.receiptApproval = { expires: Date.now() + 60000, sid: null };
    }
    return this.receiptApproval.sid;
  }

  async preview(key: string, sid: string) {
    const event = eventKey(key);
    if (!sidPattern.test(sid)) throw new BadRequestException("Enter a valid Twilio Content SID starting with HX.");
    const [content, approval] = await Promise.all([this.get<Content>("Content/" + sid), this.get<Approval>("Content/" + sid + "/ApprovalRequests")]);
    const status = approval.whatsapp?.status?.toLowerCase() || "unsubmitted";
    const formats = Object.keys(content.types);
    const format = approval.whatsapp?.content_type || (formats.length === 1 ? formats[0] : undefined);
    const layout = previewLayout(event, content.types[format ?? ""] ?? {}, this.origin);
    if (!["twilio/text", "twilio/media", "twilio/card", "whatsapp/card", "twilio/call-to-action"].includes(format ?? "")) layout.errors.push("The approved WhatsApp layout is unsupported for this event.");
    if (approval.whatsapp?.category?.toUpperCase() === "AUTHENTICATION") layout.errors.push("Verification codes are managed by Twilio Verify.");
    return { sid, name: content.friendly_name, language: content.language, status, ...layout, canActivate: status === "approved" && !layout.errors.length };
  }

  async activate(key: string, sid: string, expectedSid: string | null, actorAdminId: string) {
    const event = eventKey(key);
    const preview = await this.preview(event, sid);
    if (!preview.canActivate) throw new BadRequestException("Choose an approved template compatible with this event.");
    try {
      await this.db.$transaction(async tx => {
        const old = await tx.whatsAppTemplateRoute.findUnique({ where: { event } });
        const current = old?.sid ?? this.fallback(event);
        if (current !== expectedSid) throw new ConflictException("Another admin changed this message. Refresh and preview again.");
        if (old?.sid === sid) return;
        await tx.whatsAppTemplateRoute.upsert({ where: { event }, create: { event, sid }, update: { sid } });
        await tx.platformAdminAuditLog.create({ data: { actorAdminId, action: "WHATSAPP_TEMPLATE_SWITCH", targetType: "WhatsAppTemplate", targetId: event,
          before: { sid: current }, after: { sid, name: preview.name, language: preview.language } } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2034", "P2002"].includes(error.code)) throw new ConflictException("Another admin changed this message. Refresh and try again.");
      throw error;
    }
    return { event, sid };
  }
}
