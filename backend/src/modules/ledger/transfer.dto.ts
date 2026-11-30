import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, IsUUID, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsMoneyAmount } from '@common/money';

/** 1..140 code points (the `u` flag counts code points, like `char_length`), no control character. */
export const DONATION_MESSAGE = /^[^\p{Cc}]{1,140}$/u;

export class TransferDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Source account owned by the authenticated customer',
    example: '8b3609fb-96a7-434b-a7ba-2ba171955e6d',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  @IsUUID()
  fromAccountId!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'Distinct destination customer account',
    example: 'bf9c3419-51ff-4e55-b03c-3296f0419c03',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  @IsUUID()
  toAccountId!: string;

  @ApiProperty({
    type: String,
    example: '300000',
    description: 'Positive canonical whole VND string, at most 9223372036854775807',
  })
  @IsMoneyAmount()
  amount!: string;

  @ApiPropertyOptional({
    type: String,
    maxLength: 140,
    example: 'Ủng hộ đồng bào vùng lũ',
    description:
      'Donation accounts only (ADR-17): shown on the fund page. Trimmed and NFC-normalized; ' +
      '1..140 characters, no control characters (no line breaks). Ignored for other destinations.',
  })
  @Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    const text = value.normalize('NFC').trim();
    return text === '' ? undefined : text;
  })
  @IsOptional()
  @IsString()
  @Matches(DONATION_MESSAGE, { message: 'message must be 1..140 characters without line breaks' })
  message?: string;

  @ApiPropertyOptional({
    type: Boolean,
    default: true,
    example: true,
    description:
      'Donation accounts only (ADR-17): false shows "Người ủng hộ ẩn danh" instead of the masked ' +
      'name on the fund page. Ignored for other destinations.',
  })
  @IsOptional()
  @IsBoolean()
  showName?: boolean;
}

export class TransferResultDto {
  @ApiProperty({ format: 'uuid', example: '3c1f3a9e-2d4b-4a57-8e0f-6b7d9c1a2e44' })
  transferId!: string;
  @ApiProperty({ enum: ['COMPLETED'], example: 'COMPLETED' })
  status!: 'COMPLETED';
}
