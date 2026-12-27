import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateNested,
} from "class-validator";
import {
  BusinessTheme,
  ContactPlatform,
  ExportAccess,
  FulfillmentType,
  NumberFormat,
  PaymentMethod,
  PaymentStatus,
  ReceiptDeliveryLine,
  RetentionPolicy,
} from "../../../generated/prisma/client";

export class UpdateBusinessDto {
  @IsOptional()
  @IsString()
  @Length(2, 120)
  name?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  @Length(2, 80)
  slug?: string;

  @IsOptional()
  @IsString()
  @Length(1, 100)
  category?: string;

  @IsOptional()
  @IsString()
  @Length(1, 160)
  categoryDetail?: string;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  description?: string;

  @IsOptional()
  @IsString()
  @Length(0, 160)
  location?: string;

  @IsOptional()
  @IsString()
  logoAssetId?: string;

  @IsOptional()
  @IsString()
  coverAssetId?: string;
}

export class BusinessContactDto {
  @IsEnum(ContactPlatform)
  platform!: ContactPlatform;

  @IsString()
  @Length(1, 240)
  value!: string;

  @IsOptional()
  @IsString()
  @Length(0, 80)
  label?: string;

  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;
}

export class ReplaceBusinessContactsDto {
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => BusinessContactDto)
  contacts!: BusinessContactDto[];

  @IsOptional()
  @IsString()
  @Length(1, 120)
  phoneVerificationChallengeId?: string;
}

export class StartBusinessWhatsappVerificationDto {
  @IsString()
  @Matches(/^\+[1-9]\d{7,14}$/)
  phone!: string;
}

export class VerifyBusinessWhatsappVerificationDto {
  @IsString()
  @Length(1, 120)
  challengeId!: string;

  @IsString()
  @Matches(/^\d{6}$/)
  code!: string;
}

export class OwnerPledgeDto {
  @IsString()
  @Length(2, 100)
  signature!: string;
}

class DeliveryRateDto {
  @IsIn(["area", "state", "country"])
  kind!: "area" | "state" | "country";

  @IsString()
  @Length(1, 120)
  location!: string;

  @IsString()
  @Matches(/^\d{1,10}(?:\.\d{1,2})?$/)
  fee!: string;
}

export class UpdateBusinessPreferencesDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(310)
  @ValidateNested({ each: true })
  @Type(() => DeliveryRateDto)
  deliveryRates?: DeliveryRateDto[];

  @IsOptional()
  @IsString()
  @Length(0, 2000)
  rentalPolicy?: string;

  @IsOptional()
  @IsIn(["HOUR", "DAY"])
  rentalLateUnit?: "HOUR" | "DAY";

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,8}(?:\.\d{1,2})?$/)
  rentalLateRate?: string;

  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency?: string;

  @IsOptional()
  @IsEnum(NumberFormat)
  numberFormat?: NumberFormat;

  @IsOptional()
  @IsString()
  @Length(1, 80)
  timezone?: string;

  @IsOptional()
  @IsEnum(BusinessTheme)
  theme?: BusinessTheme;

  @IsOptional()
  @IsEnum(PaymentStatus)
  defaultPaymentStatus?: PaymentStatus;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(4)
  @IsEnum(PaymentMethod, { each: true })
  allowedPaymentMethods?: PaymentMethod[];

  @IsOptional()
  @IsEnum(PaymentMethod)
  defaultPaymentMethod?: PaymentMethod;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @IsEnum(FulfillmentType, { each: true })
  allowedFulfillmentMethods?: FulfillmentType[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  deliveryAreas?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(37)
  @IsString({ each: true })
  deliveryStates?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(250)
  @IsString({ each: true })
  @Matches(/^(?:[A-Za-z]{2}|WORLDWIDE)$/, { each: true })
  deliveryCountries?: string[];

  @IsOptional()
  @IsBoolean()
  protectedPaymentEnabled?: boolean;

  @IsOptional()
  @IsEnum(ReceiptDeliveryLine)
  receiptDeliveryLine?: ReceiptDeliveryLine;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  receiptFooter?: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  feedbackResponseTime?: string;

  @IsOptional()
  @IsString()
  @Matches(/^(carousel|grid)$/)
  shelfMode?: string;

  @IsOptional()
  @IsBoolean()
  showRecommended?: boolean;

  @IsOptional()
  @IsBoolean()
  showLatest?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @Length(1, 80, { each: true })
  featuredCollectionIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Length(1, 80, { each: true })
  collectionOrder?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @Length(1, 50, { each: true })
  tickerItems?: string[];

  // Link-in-bio page (myloop.fyi/<shop>). An empty announcement clears it.
  @IsOptional()
  @IsString()
  @Length(0, 140)
  bioAnnouncement?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @IsString({ each: true })
  @Length(1, 80, { each: true })
  bioFeaturedProductIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsIn(["ANNOUNCEMENT", "INFO", "PICKS", "TICKER"], { each: true })
  bioHiddenSections?: string[];

  @IsOptional()
  @IsIn(["COVER", "PRODUCT"])
  bioPreviewImage?: string;

  @IsOptional()
  @IsBoolean()
  notifyFollowUps?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyReceiptViews?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyDeliveryUpdates?: boolean;

  @IsOptional()
  @IsEnum(ExportAccess)
  exportAccess?: ExportAccess;

  @IsOptional()
  @IsEnum(RetentionPolicy)
  retentionPolicy?: RetentionPolicy;
}
