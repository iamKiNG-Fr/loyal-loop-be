import { MediaModule } from "../media/media.module";
import { Module } from "@nestjs/common";
import { SupportController } from "./support.controller";
import { SupportService } from "./support.service";

@Module({
  imports: [MediaModule],
  controllers: [SupportController],
  providers: [SupportService],
})
export class SupportModule {}
