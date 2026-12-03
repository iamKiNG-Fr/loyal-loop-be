import { BadRequestException, Body, Controller, Get, Post, UseGuards } from "@nestjs/common";
import { CurrentAuth } from "../../common/auth/current-auth.decorator";
import { OwnerAuthGuard } from "../../common/auth/owner-auth.guard";
import { ok } from "../../common/api-response";
import type { OwnerAuthContext } from "../../common/request-context";
import { CreateSupportRequestDto } from "./dto/support.dto";
import { MediaService } from "../media/media.service";
import { RegisterMediaAssetDto } from "../media/dto/media.dto";
import { SupportService } from "./support.service";

@Controller("support")
@UseGuards(OwnerAuthGuard)
export class SupportController {
  constructor(private readonly support: SupportService, private readonly media: MediaService) {}

  @Post("images/signature")
  imageSignature(@CurrentAuth() auth: OwnerAuthContext) {
    return ok(this.media.createUploadSignature(auth, { purpose: "FEEDBACK_IMAGE" }));
  }

  @Post("images/assets")
  async registerImage(@CurrentAuth() auth: OwnerAuthContext, @Body() dto: RegisterMediaAssetDto) {
    if (dto.purpose !== "FEEDBACK_IMAGE") throw new BadRequestException("Choose a feedback image.");
    const asset = await this.media.register(auth, dto);
    return ok({ id: asset.id, secureUrl: asset.secureUrl }, "Feedback image ready");
  }

  @Post()
  create(
    @CurrentAuth() auth: OwnerAuthContext,
    @Body() dto: CreateSupportRequestDto,
  ) {
    return this.support
      .create(auth, dto)
      .then((data) => ok(data, "Support request received"));
  }

  @Get()
  list(@CurrentAuth() auth: OwnerAuthContext) {
    return this.support.list(auth).then((data) => ok(data));
  }
}
