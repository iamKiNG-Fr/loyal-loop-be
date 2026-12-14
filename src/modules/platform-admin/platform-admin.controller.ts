import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ok } from "../../common/api-response";
import { AdminOriginGuard } from "../../common/auth/admin-origin.guard";
import { PlatformAdminGuard } from "../../common/auth/platform-admin.guard";
import { PlatformRoles } from "../../common/auth/platform-roles.decorator";
import { PlatformRolesGuard } from "../../common/auth/platform-roles.guard";
import { CurrentPlatformAdmin } from "../../common/auth/current-auth.decorator";
import type { PlatformAuthContext } from "../../common/request-context";
import {
  CreateFoundingCohortDto,
  CreateFoundingInvitationDto,
  CreateResearchInterviewDto,
  CompleteLegacyFoundingApplicationDto,
  ReviewFoundingApplicationDto,
  RevokeInvitationDto,
} from "../founding-circle/dto/founding-circle.dto";
import {
  ApproveFoundingApplicationDto,
  AdminListQueryDto,
  GrantPlatformAdminDto,
  OverrideShopLinkDto,
  ReactivateBusinessDto,
  ReplaceInvitationDto,
  ReviewPlatformAdminDto,
  ReviewCustomerReportDto,
  ReviewSupportRequestDto,
  RevokePlatformSessionDto,
  SuspendBusinessDto,
  UpdatePlatformAdminDto,
} from "./dto/platform-admin.dto";
import { TemplateRegistry } from "../messaging/template-registry.service";
import { SwitchTemplateDto } from "./dto/switch-template.dto";
import { PlatformAdminService } from "./platform-admin.service";

@Controller("admin")
@UseGuards(AdminOriginGuard, PlatformAdminGuard, PlatformRolesGuard)
export class PlatformAdminController {
  constructor(private readonly admin: PlatformAdminService, private readonly templates: TemplateRegistry) {}

  @Get("overview")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async overview(@Query("includeDemo") includeDemo?: string) {
    return ok(await this.admin.overview(includeDemo === "true"));
  }

  @Get("whatsapp/templates")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async templateSettings() { return ok(await this.templates.settings()); }

  @Get("whatsapp/templates/choices")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async templateChoices(@Query("cursor") cursor?: string) { return ok(await this.templates.choices(cursor)); }

  @Get("whatsapp/templates/:event/preview/:sid")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async previewTemplate(@Param("event") event: string, @Param("sid") sid: string) {
    return ok(await this.templates.preview(event, sid));
  }

  @Patch("whatsapp/templates/:event")
  @PlatformRoles("SUPERADMIN")
  async switchTemplate(@CurrentPlatformAdmin() auth: PlatformAuthContext, @Param("event") event: string, @Body() dto: SwitchTemplateDto) {
    return ok(await this.templates.activate(event, dto.sid, dto.expectedSid, auth.platformAdminId));
  }

  @Get("whatsapp/activity")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async whatsappActivity() {
    return ok(await this.admin.whatsappActivity());
  }

  @Get("businesses")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async businesses(@Query() query: AdminListQueryDto) {
    return ok(await this.admin.businesses(query));
  }

  @Get("customer-reports")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async customerReports(@Query() query: AdminListQueryDto) {
    return ok(await this.admin.customerReports(query));
  }

  @Patch("customer-reports/:id")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async reviewCustomerReport(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: ReviewCustomerReportDto,
  ) {
    return ok(
      await this.admin.reviewCustomerReport(auth, id, dto),
      "Report review updated",
    );
  }

  @Get("businesses/:id")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async business(@Param("id") id: string) {
    return ok(await this.admin.business(id));
  }

  @Post("businesses/:id/suspend")
  @PlatformRoles("SUPERADMIN")
  async suspend(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: SuspendBusinessDto,
  ) {
    return ok(await this.admin.suspendBusiness(auth, id, dto), "Business suspended");
  }

  @Post("businesses/:id/reactivate")
  @PlatformRoles("SUPERADMIN")
  async reactivate(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: ReactivateBusinessDto,
  ) {
    return ok(await this.admin.reactivateBusiness(auth, id, dto), "Business reactivated");
  }

  @Get("support-requests")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async supportRequests(@Query() query: AdminListQueryDto) {
    return ok(await this.admin.supportRequests(query));
  }

  @Patch("support-requests/:id")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async reviewSupportRequest(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: ReviewSupportRequestDto,
  ) {
    return ok(
      await this.admin.reviewSupportRequest(auth, id, dto),
      "Support request updated",
    );
  }

  @Post("businesses/:id/shop-link")
  @PlatformRoles("SUPERADMIN")
  async overrideShopLink(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: OverrideShopLinkDto,
  ) {
    return ok(await this.admin.overrideShopLink(auth, id, dto), "Shop link changed by support");
  }

  @Get("founding-circle/applications")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async applications(@Query() query: AdminListQueryDto) {
    return ok(await this.admin.applications(query));
  }

  @Post("founding-circle/applications/:id/approve")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async approve(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() body: ApproveFoundingApplicationDto,
  ) {
    return ok(await this.admin.approveApplication(auth, id, body), "Application approved and invitation created");
  }

  @Post("founding-circle/applications/:id/decline")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async decline(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: ReviewFoundingApplicationDto,
  ) {
    return ok(await this.admin.declineApplication(auth, id, dto.notes), "Application declined");
  }

  @Patch("founding-circle/applications/:id")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async completeLegacyApplication(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: CompleteLegacyFoundingApplicationDto,
  ) {
    return ok(
      await this.admin.completeLegacyApplication(auth, id, dto),
      "Application contact completed",
    );
  }

  @Get("founding-circle/invitations")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async invitations(@Query() query: AdminListQueryDto) {
    return ok(await this.admin.invitations(query));
  }

  @Post("founding-circle/invitations")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async createInvitation(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Body() dto: CreateFoundingInvitationDto,
  ) {
    return ok(await this.admin.createInvitation(auth, dto), "Invitation created");
  }

  @Post("founding-circle/invitations/:id/revoke")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async revoke(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: RevokeInvitationDto,
  ) {
    return ok(await this.admin.revokeInvitation(auth, id, dto.reason), "Invitation revoked");
  }

  @Post("founding-circle/invitations/:id/replace")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async replace(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() body: ReplaceInvitationDto,
  ) {
    return ok(await this.admin.replaceInvitation(auth, id, body.sendWhatsapp ?? true), "Replacement invitation created");
  }

  @Get("founding-circle/cohorts")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async cohorts() {
    return ok(await this.admin.cohorts());
  }

  @Post("founding-circle/cohorts")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async createCohort(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Body() dto: CreateFoundingCohortDto,
  ) {
    return ok(await this.admin.createCohort(auth, dto), "Cohort created");
  }

  @Post("founding-circle/cohorts/:id/archive")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async archiveCohort(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
  ) {
    return ok(await this.admin.archiveCohort(auth, id), "Cohort archived");
  }

  @Get("founding-circle/members")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async members(@Query("includeDemo") includeDemo?: string) {
    return ok(await this.admin.members(includeDemo === "true"));
  }

  @Get("founding-circle/value-feedback")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async foundingValueFeedback(@Query() query: AdminListQueryDto) {
    return ok(await this.admin.foundingValueFeedback(query));
  }

  @Post("founding-circle/members/:enrollmentId/interviews")
  @PlatformRoles("SUPERADMIN", "ADMIN")
  async interview(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("enrollmentId") enrollmentId: string,
    @Body() dto: CreateResearchInterviewDto,
  ) {
    return ok(await this.admin.createInterview(auth, enrollmentId, dto), "Interview recorded");
  }

  @Get("audit-logs")
  @PlatformRoles("SUPERADMIN")
  async audit(@Query() query: AdminListQueryDto) {
    return ok(await this.admin.auditLogs(query));
  }

  @Get("access/admins")
  @PlatformRoles("SUPERADMIN")
  async platformAdmins(@Query() query: AdminListQueryDto) {
    return ok(await this.admin.platformAdmins(query));
  }

  @Post("access/admins")
  @PlatformRoles("SUPERADMIN")
  async grantPlatformAdmin(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Body() dto: GrantPlatformAdminDto,
  ) {
    return ok(await this.admin.grantPlatformAdmin(auth, dto), "Platform access granted");
  }

  @Patch("access/admins/:id")
  @PlatformRoles("SUPERADMIN")
  async updatePlatformAdmin(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: UpdatePlatformAdminDto,
  ) {
    return ok(await this.admin.updatePlatformAdmin(auth, id, dto), "Platform access updated");
  }

  @Post("access/admins/:id/review")
  @PlatformRoles("SUPERADMIN")
  async reviewPlatformAdmin(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Body() dto: ReviewPlatformAdminDto,
  ) {
    return ok(await this.admin.reviewPlatformAdmin(auth, id, dto), "Access review recorded");
  }

  @Get("access/admins/:id/sessions")
  @PlatformRoles("SUPERADMIN")
  async platformAdminSessions(@Param("id") id: string) {
    return ok(await this.admin.platformAdminSessions(id));
  }

  @Post("access/admins/:id/sessions/:sessionId/revoke")
  @PlatformRoles("SUPERADMIN")
  async revokePlatformAdminSession(
    @CurrentPlatformAdmin() auth: PlatformAuthContext,
    @Param("id") id: string,
    @Param("sessionId") sessionId: string,
    @Body() dto: RevokePlatformSessionDto,
  ) {
    return ok(
      await this.admin.revokePlatformAdminSession(auth, id, sessionId, dto),
      "Platform session revoked",
    );
  }
}
