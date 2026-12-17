import { ApiProperty } from '@nestjs/swagger';

/** Five fields and no balance (FR-ACC-04): the operator finds the account, not what is in it. */
export class OperatorAccountDto {
  @ApiProperty({ format: 'uuid', example: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' })
  id!: string;

  @ApiProperty({
    type: String,
    pattern: '^[0-9]{12}$',
    example: '100000000001',
    description: 'Customer-facing account number: 12 digits, unique',
  })
  accountNumber!: string;

  @ApiProperty({ enum: ['CHECKING', 'SAVINGS'], example: 'CHECKING' })
  type!: 'CHECKING' | 'SAVINGS';

  @ApiProperty({ enum: ['ACTIVE', 'LOCKED'], example: 'ACTIVE' })
  status!: 'ACTIVE' | 'LOCKED';

  @ApiProperty({ type: String, example: 'Nguyễn ••• Anh' })
  ownerName!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '2345',
    description: 'Last four digits of the owner ID number; null when the customer has none',
  })
  idNumberLast4!: string | null;

  @ApiProperty({ example: false, description: 'Donation account (deferred credit, ADR-17)' })
  donationAccount!: boolean;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    example: null,
    description: 'Donation account only: start of the drive; null when not set',
  })
  fundsOpenAt!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    example: null,
    description:
      'Donation account only: end of the drive. The account may pay out only from then on; null when not set',
  })
  fundsAvailableAt!: string | null;
}

/** The full name of one account's owner, shown on request only (P3): the lookup is audited as `pii.reveal`. */
export class OwnerNameRevealDto {
  @ApiProperty({ format: 'uuid', example: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' })
  accountId!: string;

  @ApiProperty({ type: String, example: 'Nguyễn Minh Anh' })
  ownerName!: string;
}

/** The whole ID number of one account's owner, shown on request only: audited as `pii.id_number.reveal`. */
export class IdNumberRevealDto {
  @ApiProperty({ format: 'uuid', example: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' })
  accountId!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '079203001234',
    description: 'null when the customer signed up before the whole number was kept',
  })
  idNumber!: string | null;
}

export class OperatorAccountSearchDto {
  @ApiProperty({ type: [OperatorAccountDto], description: 'At most 20, ordered by owner name' })
  items!: OperatorAccountDto[];
}
