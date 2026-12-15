import { ApiProperty } from '@nestjs/swagger';

/** One donation account (ADR-17) as every customer may see it: public figures only. */
export class FundSummaryDto {
  @ApiProperty({ format: 'uuid', example: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' })
  id!: string;

  @ApiProperty({ type: String, pattern: '^[0-9]{12}$', example: '100000000999' })
  accountNumber!: string;

  @ApiProperty({ type: String, example: 'Quỹ Từ thiện Mẫu', description: 'The account owner name' })
  name!: string;

  @ApiProperty({
    type: String,
    example: '40834176142',
    description: 'Sum of the completed transfers received, in dong (decimal string)',
  })
  totalReceived!: string;

  @ApiProperty({ example: 309357, description: 'Completed transfers received' })
  donations!: number;

  @ApiProperty({ example: 15105, description: 'Completed transfers received in the last minute' })
  lastMinute!: number;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    example: '2026-12-01T00:00:00.000Z',
    description:
      'Start of the donation drive: earlier transfers are not counted; null when not set',
  })
  opensAt!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    example: '2026-12-31T17:00:00.000Z',
    description:
      'End of the donation drive: later transfers still arrive but are not counted; null when not set',
  })
  availableAt!: string | null;
}

export class FundListDto {
  @ApiProperty({ type: [FundSummaryDto], description: 'At most 50, ordered by name' })
  items!: FundSummaryDto[];
}

export class FundDonationDto {
  @ApiProperty({
    type: String,
    example: 'Nguyễn ••• Anh',
    description:
      'The sender name with every word but the first and the last hidden, or ' +
      '"Người ủng hộ ẩn danh" when the donor chose not to show it',
  })
  donor!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'Ủng hộ đồng bào vùng lũ',
    description: 'What the donor wrote, or null',
  })
  message!: string | null;

  @ApiProperty({ type: String, example: '200000' })
  amount!: string;

  @ApiProperty({ type: String, format: 'date-time', example: '2026-11-29T10:15:03.481Z' })
  at!: string;
}

export class FundPaymentDto {
  @ApiProperty({ type: String, example: 'Điểm Cứu Trợ Mẫu', description: 'The recipient name' })
  recipient!: string;

  @ApiProperty({ type: String, example: '5000000000' })
  amount!: string;

  @ApiProperty({ type: String, format: 'date-time', example: '2026-11-29T09:00:00.000Z' })
  at!: string;
}

export class FundMinuteDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    example: '2026-11-29T10:15:00.000Z',
    description: 'Start of the minute',
  })
  minute!: string;

  @ApiProperty({ example: 18120 })
  donations!: number;
}

export class FundDetailDto extends FundSummaryDto {
  @ApiProperty({
    type: String,
    example: '30724324602',
    description:
      'What the fund holds now (its balance); credits arrive about a second after the donor is debited',
  })
  balance!: string;

  @ApiProperty({
    type: [FundMinuteDto],
    description: 'Donations per minute, last 30 minutes, oldest first',
  })
  perMinute!: FundMinuteDto[];

  @ApiProperty({ type: [FundDonationDto], description: 'The 20 latest donations, newest first' })
  recent!: FundDonationDto[];

  @ApiProperty({
    type: [FundPaymentDto],
    description: 'The 10 latest payments of the fund, newest first',
  })
  payments!: FundPaymentDto[];
}
