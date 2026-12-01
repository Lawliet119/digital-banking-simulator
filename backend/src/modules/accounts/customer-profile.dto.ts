import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length, Matches } from 'class-validator';

/**
 * Sign-up: the raw text of the QR on the front of the ID card (CCCD) and the phone number typed at
 * sign-up. The api parses the QR itself (`id-card/id-card.ts`); nothing the browser read is trusted.
 */
export class CreateCustomerProfileDto {
  @ApiProperty({
    example: '001090012345||Nguyễn Văn Mẫu|15031990|Nam|Số 1 Đường Mẫu, Hà Nội|01072021',
    description:
      'Raw QR text: number|old number|full name|ddmmyyyy birth|Nam or Nữ|permanent address|ddmmyyyy issue',
    maxLength: 1000,
  })
  @IsString()
  @Length(1, 1000)
  idCardQr!: string;

  @ApiProperty({
    example: '0912345678',
    description: 'Vietnamese mobile number, any usual spelling',
  })
  @IsString()
  @Length(9, 20)
  phoneNumber!: string;

  @ApiProperty({
    example: '482915',
    description:
      'ADR-18: the six-digit transaction PIN the customer picks; typed again to confirm every ' +
      'transfer. Not stored: only a keyed hash is. Refused (422 TRANSACTION_PIN_WEAK) when all ' +
      'digits are equal, a run of consecutive digits, or the holder birth date.',
    minLength: 6,
    maxLength: 6,
    pattern: '^[0-9]{6}$',
  })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'transactionPin must be exactly six digits' })
  transactionPin!: string;
}

export class CustomerProfileDto {
  @ApiProperty({ format: 'uuid', example: 'c747b4f1-7a29-45e3-8538-b7639ce6cd23' })
  id!: string;

  @ApiProperty({ example: 'Nguyễn Minh Anh' })
  fullName!: string;

  @ApiProperty({ format: 'date', nullable: true, type: String, example: '1990-03-15' })
  dateOfBirth!: string | null;

  @ApiProperty({ enum: ['MALE', 'FEMALE'], nullable: true, type: String, example: 'FEMALE' })
  gender!: 'MALE' | 'FEMALE' | null;

  @ApiProperty({ nullable: true, type: String, example: 'Số 1 Đường Mẫu, Hà Nội' })
  permanentAddress!: string | null;

  @ApiProperty({ format: 'date', nullable: true, type: String, example: '2021-07-01' })
  idIssuedOn!: string | null;

  @ApiProperty({
    nullable: true,
    type: String,
    example: '2345',
    description: 'Last four digits of the ID number',
  })
  idNumberLast4!: string | null;

  @ApiProperty({
    nullable: true,
    type: String,
    example: '+84912345678',
    description: 'E.164, not verified',
  })
  phoneNumber!: string | null;

  @ApiProperty({
    format: 'date-time',
    nullable: true,
    type: String,
    example: '2026-11-28T08:30:00.000Z',
    description: 'When the ID card was read; null for profiles made before sign-up read cards',
  })
  verifiedAt!: string | null;

  @ApiProperty({
    example: true,
    description: 'ADR-18: whether a transaction PIN is set. The PIN itself is never returned.',
  })
  hasTransactionPin!: boolean;

  @ApiProperty({ format: 'date-time', example: '2026-11-02T00:00:00.000Z' })
  createdAt!: string;
}
