import { Matches, ValidateIf } from "class-validator";
export class SwitchTemplateDto {
  @Matches(/^HX[0-9a-fA-F]{32}$/)
  sid!: string;

  @ValidateIf((_object, value) => value !== null)
  @Matches(/^HX[0-9a-fA-F]{32}$/)
  expectedSid!: string | null;
}
