import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { DISPUTE_REASONS } from '../graph/dispute-reasons';

export class OpenDisputeDto {
  @ApiProperty({ enum: DISPUTE_REASONS, example: 'WRONG_RECIPIENT' })
  @IsIn(DISPUTE_REASONS)
  reason!: string;

  @ApiProperty({ maxLength: 200, example: 'Tôi chuyển nhầm sang số tài khoản khác' })
  @IsString()
  @MaxLength(200)
  description!: string;

  @ApiPropertyOptional({
    format: 'uuid',
    example: '5b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8',
    description: 'A file uploaded with POST /v1/dispute-files',
  })
  @IsOptional()
  @IsUUID()
  attachment?: string;
}

/** What the sender of a transfer is told about disputing it: never a staff name or an internal note. */
export class DisputeDto {
  @ApiProperty({ example: true, description: 'A new request may be sent for this transfer' })
  canOpen!: boolean;
  @ApiProperty({ enum: ['NONE', 'OPEN', 'ANSWERED'], example: 'ANSWERED' })
  status!: 'NONE' | 'OPEN' | 'ANSWERED';
  @ApiProperty({ nullable: true, type: String, enum: DISPUTE_REASONS, example: 'WRONG_RECIPIENT' })
  reason!: string | null;
  @ApiProperty({ nullable: true, type: String, example: 'Tôi chuyển nhầm' })
  description!: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    format: 'date-time',
    example: '2026-12-18T08:30:00.000Z',
  })
  openedAt!: string | null;
  @ApiProperty({ nullable: true, type: String, example: 'Người nhận đã đồng ý hoàn trả' })
  reply!: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    format: 'date-time',
    example: '2026-12-19T09:00:00.000Z',
  })
  answeredAt!: string | null;
}
