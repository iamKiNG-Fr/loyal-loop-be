import { OPTIONAL_RECIPIENT_PHONE_PATTERN, RECIPIENT_PHONE_MESSAGE } from "../../../common/gift-recipient";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ValidateNested,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsDateString,
  Matches,
  IsString,
  Length,
  Max,
  Min,
} from "class-validator";
import {
  FulfillmentJourneyMethod,
  FulfillmentType,
  PaymentMethod,
} from "../../../generated/prisma/client";

export class AddCartItemDto {
  @IsString()
  productId!: string;

  @IsOptional()
  @IsString()
  variantId?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  quantity = 1;
}

export class AddShowcaseBundleDto {
  @IsString()
  showcaseId!: string;
}

export class UpdateCartItemDto {
  @IsOptional()
  @IsDateString()
  rentalStartAt?: string;

  @IsOptional()
  @IsDateString()
  rentalEndAt?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  quantity!: number;
}

export class UpdateCartGroupDto {
  @IsOptional()
  @IsEnum(FulfillmentType)
  fulfillment?: FulfillmentType;

  @IsOptional()
  @IsEnum(FulfillmentJourneyMethod)
  pickupMethod?: FulfillmentJourneyMethod;

  @IsOptional()
  @IsString()
  customerAddressId?: string;

  @IsOptional()
  @IsString()
  @Length(0, 1000)
  note?: string;

  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentPreference?: PaymentMethod;

  @IsOptional()
  @IsBoolean()
  isGift?: boolean;

  @IsOptional()
  @IsString()
  @Length(0, 120)
  recipientName?: string;

  @IsOptional()
  @IsString()
  @Length(0, 30)
  @Matches(OPTIONAL_RECIPIENT_PHONE_PATTERN, { message: RECIPIENT_PHONE_MESSAGE })
  recipientPhone?: string;

  @IsOptional()
  @IsString()
  @Length(0, 120)
  giftOccasion?: string;

  @IsOptional()
  @IsBoolean()
  whatsappUpdatesConsent?: boolean;
}

export class MergeDeviceCartDto {
  @IsString()
  @Length(16, 120)
  deviceKey!: string;
}

class ReviewedDeliveryFeeDto {
  @IsString()
  @Length(1, 120)
  businessId!: string;

  @IsString()
  @Matches(/^\d{1,10}(?:\.\d{1,2})?$/)
  fee!: string;
}

class ReviewedItemPriceDto {
  @IsString()
  @Length(1, 120)
  itemId!: string;

  @IsString()
  @Matches(/^\d+(?:\.\d{1,2})?$/)
  price!: string;
}

export class SubmitCartDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReviewedItemPriceDto)
  reviewedItemPrices?: ReviewedItemPriceDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReviewedDeliveryFeeDto)
  reviewedDeliveryFees?: ReviewedDeliveryFeeDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @Matches(/^[a-f0-9]{64}$/, { each: true })
  acceptedRentalTerms?: string[];

  @IsString()
  @Length(12, 120)
  idempotencyKey!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  businessIds?: string[];

  @IsOptional()
  @IsBoolean()
  confirmedChanges?: boolean;
}
