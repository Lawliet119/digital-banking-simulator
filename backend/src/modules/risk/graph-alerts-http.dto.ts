import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export type GraphAlertStatus = 'OPEN' | 'REVIEWED' | 'DISMISSED';
export type GraphAlertReviewDecision = 'REVIEWED' | 'DISMISSED';
export type GraphAlertPatternDto = 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';

export class GraphAlertItemDto {
  @ApiProperty({ type: String, example: '1' })
  id!: string;

  @ApiProperty({
    enum: ['LAYERING_CYCLE', 'SMURF_GATHER', 'PASS_THROUGH'],
    example: 'LAYERING_CYCLE',
  })
  pattern!: GraphAlertPatternDto;

  @ApiProperty({
    type: [String],
    example: [
      '10000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
      '10000000-0000-4000-8000-000000000003',
    ],
  })
  accounts!: string[];

  @ApiProperty({
    type: [String],
    example: [
      '20000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '20000000-0000-4000-8000-000000000003',
    ],
  })
  transferIds!: string[];

  @ApiProperty({ type: Number, example: 80 })
  score!: number;

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-03T07:00:00.000Z' })
  detectedAt!: string;

  @ApiProperty({ enum: ['OPEN', 'REVIEWED', 'DISMISSED'], example: 'OPEN' })
  status!: GraphAlertStatus;

  @ApiProperty({ type: String, format: 'uuid', nullable: true, example: null })
  reviewedBy!: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  reviewNote!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true, example: null })
  reviewedAt!: string | null;
}

export class GraphAlertCountsDto {
  @ApiProperty({ type: Number, example: 1 })
  open!: number;

  @ApiProperty({ type: Number, example: 0 })
  reviewed!: number;

  @ApiProperty({ type: Number, example: 0 })
  dismissed!: number;
}

export class GraphAlertListDto {
  @ApiProperty({ type: [GraphAlertItemDto] })
  items!: GraphAlertItemDto[];

  @ApiProperty({ type: GraphAlertCountsDto })
  counts!: GraphAlertCountsDto;
}

export class ReviewGraphAlertDto {
  @ApiProperty({ enum: ['REVIEWED', 'DISMISSED'], example: 'REVIEWED' })
  @IsIn(['REVIEWED', 'DISMISSED'])
  status!: GraphAlertReviewDecision;

  @ApiPropertyOptional({ type: String, maxLength: 500, example: 'Đã kiểm tra chuỗi giao dịch' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ReviewGraphAlertResultDto {
  @ApiProperty({ type: String, example: '1' })
  alertId!: string;

  @ApiProperty({ enum: ['REVIEWED', 'DISMISSED'], example: 'REVIEWED' })
  status!: GraphAlertReviewDecision;

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-03T07:05:00.000Z' })
  reviewedAt!: string;
}
