import { ApiProperty } from '@nestjs/swagger';

/** The answer of an approve or reject (maker-checker). */
export class ApprovalDecisionDto {
  @ApiProperty({ format: 'uuid', example: '5b1f6c2e-8a3d-4e7f-9c21-0d4b6a8e1f37' })
  approvalId!: string;
  @ApiProperty({ enum: ['APPROVED', 'REJECTED'], example: 'APPROVED' })
  status!: 'APPROVED' | 'REJECTED';
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    example: '3c1f3a9e-2d4b-4a57-8e0f-6b7d9c1a2e44',
    description: 'Approved deposit: the transfer that posted it',
  })
  transferId!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    enum: ['ACCOUNT_NOT_ACTIVE'],
    example: null,
    description:
      'Approved deposit whose account is no longer ACTIVE: stored as a REJECTED transfer',
  })
  rejectReason!: 'ACCOUNT_NOT_ACTIVE' | null;
}
