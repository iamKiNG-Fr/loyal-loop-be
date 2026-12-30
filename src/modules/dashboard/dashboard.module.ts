import { WidgetController } from "./widget.controller";
import { Module } from "@nestjs/common";
import { DashboardController } from "./dashboard.controller";
import { DashboardService } from "./dashboard.service";

@Module({
  controllers: [DashboardController, WidgetController],
  providers: [DashboardService],
})
export class DashboardModule {}
