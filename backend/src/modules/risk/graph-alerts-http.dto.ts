import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { FraudMlFeatureDto } from './fraud-http.dto';

export type GraphAlertStatus = 'OPEN' | 'REVIEWED' | 'DISMISSED';
export type GraphAlertReviewDecision = 'REVIEWED' | 'DISMISSED';
export type GraphAlertPatternDto = 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';
export type GraphNodeRoleDto = 'SOURCE' | 'INTERMEDIARY' | 'DESTINATION' | 'CYCLE_MEMBER';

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

/** Result of `POST /v1/operator/graph-alerts/{alertId}/reopen` (BL-474). */
export class ReopenGraphAlertResultDto {
  @ApiProperty({ type: String, example: '1' })
  alertId!: string;

  @ApiProperty({ enum: ['OPEN'], example: 'OPEN' })
  status!: 'OPEN';

  @ApiProperty({
    type: [String],
    format: 'uuid',
    example: ['11111111-1111-4111-8111-111111111111'],
    description:
      'Transfer ids of the flags reopened: closed by an account lock (ACCOUNT_LOCK), touching an account of the alert, with no account of the transfer still locked for fraud.',
  })
  reopenedFlagTransferIds!: string[];

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-06T07:05:00.000Z' })
  reopenedAt!: string;
}

/** One customer account of a ring, as a lock would treat it (BL-469). */
export class LockPreviewAccountDto {
  @ApiProperty({ format: 'uuid', example: '10000000-0000-4000-8000-000000000001' })
  accountId!: string;

  @ApiProperty({ type: String, nullable: true, example: '100000000002' })
  accountNumber!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Nguyễn Văn An' })
  ownerName!: string | null;

  @ApiProperty({ enum: ['ACTIVE', 'LOCKED'], example: 'ACTIVE' })
  status!: 'ACTIVE' | 'LOCKED';

  @ApiProperty({
    example: false,
    description:
      'Tài khoản nhận ủng hộ (deferred_credit, ADR-17). Form khóa bỏ chọn sẵn tài khoản này.',
  })
  fund!: boolean;

  @ApiProperty({
    type: 'integer',
    example: 2,
    description: 'Cờ OPEN trên giao dịch tài khoản này gửi',
  })
  sentOpenFlags!: number;

  @ApiProperty({
    type: 'integer',
    example: 1,
    description: 'Cờ OPEN trên giao dịch tài khoản này nhận',
  })
  receivedOpenFlags!: number;

  @ApiProperty({
    type: [String],
    format: 'uuid',
    example: ['11111111-1111-4111-8111-111111111111'],
    description:
      'Mã giao dịch của mọi cờ OPEN mà khóa CONFIRMED_FRAUD tài khoản này sẽ đóng (gửi hoặc nhận, mọi thời điểm). Tổng cờ của nhiều tài khoản là hợp các tập này: một cờ giữa hai tài khoản đã chọn chỉ đếm một lần.',
  })
  openFlagTransferIds!: string[];
}

export class GraphAlertLockPreviewDto {
  @ApiProperty({ type: String, example: '1' })
  alertId!: string;

  @ApiProperty({
    type: [LockPreviewAccountDto],
    description: 'Các tài khoản có chủ của alert (tài khoản hệ thống không khóa được nên không có)',
  })
  accounts!: LockPreviewAccountDto[];
}

export class GraphNodeDto {
  @ApiProperty({ format: 'uuid', example: '10000000-0000-4000-8000-000000000001' })
  accountId!: string;

  @ApiProperty({ type: String, nullable: true, example: '100000000002' })
  accountNumber!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Nguyễn Văn An' })
  ownerName!: string | null;

  @ApiProperty({
    enum: ['SOURCE', 'INTERMEDIARY', 'DESTINATION', 'CYCLE_MEMBER'],
    example: 'CYCLE_MEMBER',
  })
  role!: GraphNodeRoleDto;

  @ApiProperty({ type: Number, example: 1 })
  inDegree!: number;

  @ApiProperty({ type: Number, example: 1 })
  outDegree!: number;

  @ApiProperty({ type: Boolean, example: true })
  hasOpenFlag!: boolean;

  @ApiProperty({
    enum: ['ACTIVE', 'LOCKED'],
    nullable: true,
    example: 'ACTIVE',
    description:
      'Trạng thái hiện tại của tài khoản, để màn đồ thị biết khóa được tài khoản nào. null khi tài khoản không có chủ (tài khoản hệ thống, không khóa được).',
  })
  status!: 'ACTIVE' | 'LOCKED' | null;
}

export class GraphEdgeDto {
  @ApiProperty({ format: 'uuid', example: '20000000-0000-4000-8000-000000000001' })
  transferId!: string;

  @ApiProperty({ format: 'uuid', example: '10000000-0000-4000-8000-000000000001' })
  fromAccountId!: string;

  @ApiProperty({ format: 'uuid', example: '10000000-0000-4000-8000-000000000002' })
  toAccountId!: string;

  @ApiProperty({ type: String, example: '16000000' })
  amount!: string;

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-03T07:00:00.000Z' })
  occurredAt!: string;

  @ApiProperty({
    type: Number,
    example: 1,
    description: '1-based chronological order in the pattern',
  })
  stepIndex!: number;

  @ApiProperty({ type: Boolean, example: false })
  hasFraudFlag!: boolean;

  @ApiProperty({ type: Number, nullable: true, example: 70 })
  fraudScore!: number | null;

  @ApiProperty({ enum: ['MEDIUM', 'HIGH'], nullable: true, example: 'HIGH' })
  riskLevel!: 'MEDIUM' | 'HIGH' | null;
}

export class LinkedFraudFlagDto {
  @ApiProperty({ format: 'uuid', example: '20000000-0000-4000-8000-000000000001' })
  transferId!: string;

  @ApiProperty({ type: String, nullable: true, example: '100000000002' })
  fromAccountNumber!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Nguyễn Văn An' })
  fromOwnerName!: string | null;

  @ApiProperty({ type: String, nullable: true, example: '100000000003' })
  toAccountNumber!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Trần Thị Bình' })
  toOwnerName!: string | null;

  @ApiProperty({ type: String, example: '16000000' })
  amount!: string;

  @ApiProperty({ type: Number, example: 75 })
  score!: number;

  @ApiProperty({ enum: ['MEDIUM', 'HIGH'], example: 'HIGH' })
  riskLevel!: 'MEDIUM' | 'HIGH';

  @ApiProperty({ enum: ['OPEN', 'CONFIRMED_FRAUD', 'FALSE_POSITIVE'], example: 'OPEN' })
  reviewStatus!: 'OPEN' | 'CONFIRMED_FRAUD' | 'FALSE_POSITIVE';

  @ApiProperty({
    enum: ['MODEL', 'RULES', 'DELAYED_ML_V2', 'DELAYED_ML_V3'],
    example: 'MODEL',
    description:
      'MODEL: cờ của model một điểm (bộ luật 7). Các giá trị còn lại là cờ cũ giữ làm lịch sử.',
  })
  source!: 'MODEL' | 'RULES' | 'DELAYED_ML_V2' | 'DELAYED_ML_V3';

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-03T07:00:00.000Z' })
  createdAt!: string;
}

export class DelayedMlScoreDto {
  @ApiProperty({ format: 'uuid', example: '20000000-0000-4000-8000-000000000001' })
  transferId!: string;

  @ApiProperty({
    enum: [24, 168],
    example: 24,
    description: 'Mốc của lần chấm: 24 giờ (1 ngày) hoặc 168 giờ (7 ngày)',
  })
  markHours!: 24 | 168;

  @ApiProperty({ type: String, example: 'lgbm-v2-20261203' })
  modelId!: string;

  @ApiProperty({ type: Number, example: 0.87 })
  probability!: number;

  @ApiProperty({ type: Number, example: 0.4 })
  threshold!: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 83,
    description: 'Điểm 0-100 của mốc (một điểm, ADR-21); null với lần chấm trước bộ luật 7',
  })
  score!: number | null;

  @ApiProperty({ type: Boolean, example: true })
  wouldFlag!: boolean;

  @ApiProperty({ enum: ['SHADOW', 'NONE', 'OPENED', 'CONFIRMED'], example: 'OPENED' })
  flagOutcome!: 'SHADOW' | 'NONE' | 'OPENED' | 'CONFIRMED';

  @ApiProperty({ type: [FraudMlFeatureDto] })
  topFeatures!: FraudMlFeatureDto[];

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-04T07:00:00.000Z' })
  scoredAt!: string;
}

export class GraphAlertDetailDto {
  @ApiProperty({ type: GraphAlertItemDto })
  alert!: GraphAlertItemDto;

  @ApiProperty({ type: [GraphNodeDto] })
  nodes!: GraphNodeDto[];

  @ApiProperty({ type: [GraphEdgeDto] })
  edges!: GraphEdgeDto[];

  @ApiProperty({ type: [LinkedFraudFlagDto] })
  linkedFlags!: LinkedFraudFlagDto[];

  @ApiProperty({ type: [DelayedMlScoreDto] })
  delayedScores!: DelayedMlScoreDto[];
}
