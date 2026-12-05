import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { TransactionItemDto } from '@modules/ledger';

export class ReviewFraudDto {
  @ApiProperty({ enum: ['CONFIRMED_FRAUD', 'FALSE_POSITIVE'], example: 'FALSE_POSITIVE' })
  @IsIn(['CONFIRMED_FRAUD', 'FALSE_POSITIVE'])
  decision!: 'CONFIRMED_FRAUD' | 'FALSE_POSITIVE';

  @ApiPropertyOptional({ maxLength: 1000, example: 'Đã xác minh với khách hàng' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class FraudFlagDto {
  @ApiProperty({ format: 'uuid', example: '11111111-1111-4111-8111-111111111111' })
  transferId!: string;
  @ApiProperty({ format: 'uuid', example: '22222222-2222-4222-8222-222222222222' })
  fromAccountId!: string;
  @ApiProperty({ format: 'uuid', example: '33333333-3333-4333-8333-333333333333' })
  toAccountId!: string;
  @ApiProperty({ type: String, example: '20000000', description: 'Positive whole VND string' })
  amount!: string;
  @ApiProperty({ type: String, nullable: true, example: '100000000006' })
  fromAccountNumber!: string | null;
  @ApiProperty({ type: String, nullable: true, example: 'Lê Hoàng An' })
  fromOwnerName!: string | null;
  @ApiProperty({ type: String, nullable: true, example: '100000000007' })
  toAccountNumber!: string | null;
  @ApiProperty({ type: String, nullable: true, example: 'Phạm Thanh Bình' })
  toOwnerName!: string | null;
  @ApiProperty({ example: 45, description: 'Tổng trọng số các luật trúng (R1-R6)' })
  score!: number;
  @ApiProperty({ enum: ['MEDIUM', 'HIGH'], example: 'MEDIUM' }) riskLevel!: string;
  @ApiProperty({ enum: ['OPEN', 'CONFIRMED_FRAUD', 'FALSE_POSITIVE'], example: 'OPEN' })
  reviewStatus!: string;
  @ApiProperty({ example: 2 }) ruleSetVersion!: number;
  @ApiProperty({
    enum: ['RULES', 'DELAYED_ML_V2', 'DELAYED_ML_V3'],
    example: 'RULES',
    description:
      'RULES: cờ tức thì của sáu luật (t=0). DELAYED_ML_V2: cờ sau giao dịch của model mốc 24 giờ (bộ luật 4 và 5). DELAYED_ML_V3: cờ của model ba mốc, mở ở mốc 24 giờ hoặc 168 giờ (bộ luật 6).',
  })
  source!: 'RULES' | 'DELAYED_ML_V2' | 'DELAYED_ML_V3';
  @ApiProperty({ format: 'date-time', example: '2026-11-10T10:00:00.123456Z' }) createdAt!: string;
}
export class FraudHitDto {
  @ApiProperty({ enum: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'], example: 'R1' }) ruleId!: string;
  @ApiProperty({ example: 30 }) weight!: number;
  @ApiProperty({ example: '6 giao dịch trong 10 phút' }) explanation!: string;
}
/** One of the (at most three) features that moved the model's score most, in the staff's words. */
export class FraudMlFeatureDto {
  @ApiProperty({
    type: String,
    example: 'Tỉ lệ tiền vào so với tiền ra của người gửi trong 24 giờ',
    description: 'Vietnamese label of the feature',
  })
  label!: string;
  @ApiProperty({
    type: Number,
    example: 1.8,
    description: 'Change of the log-odds it caused; positive pushes toward a flag',
  })
  contribution!: number;
}

/** What the shadow model said about the transfer (ML M4). It never changes the score, level or flag. */
export class FraudMlDto {
  @ApiProperty({ type: String, example: 'lgbm-v1-20261202' }) modelId!: string;
  @ApiProperty({
    type: Number,
    example: 0.0213,
    description:
      'Model output in [0, 1]. Not a calibrated probability of fraud: only compare it with threshold',
  })
  probability!: number;
  @ApiProperty({
    type: Number,
    example: 0.0054,
    description: 'The value at or above which the model would have flagged (from the rule set)',
  })
  threshold!: number;
  @ApiProperty({ type: [FraudMlFeatureDto], description: 'Up to three, largest effect first' })
  topFeatures!: FraudMlFeatureDto[];
}

export class RelatedGraphAlertDto {
  @ApiProperty({ type: String, example: '1' })
  id!: string;

  @ApiProperty({
    enum: ['LAYERING_CYCLE', 'SMURF_GATHER', 'PASS_THROUGH'],
    example: 'LAYERING_CYCLE',
  })
  pattern!: 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';

  @ApiProperty({ type: Number, example: 80 })
  score!: number;

  @ApiProperty({ enum: ['OPEN', 'REVIEWED', 'DISMISSED'], example: 'OPEN' })
  status!: 'OPEN' | 'REVIEWED' | 'DISMISSED';

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-03T07:00:00.000Z' })
  detectedAt!: string;

  @ApiProperty({ type: Number, example: 3 })
  accountCount!: number;

  @ApiProperty({ type: Number, example: 3 })
  transferCount!: number;
}

export class FraudDelayedMlDto {
  @ApiProperty({ type: String, example: 'lgbm-v2-20261203' })
  modelId!: string;

  @ApiProperty({ type: Number, example: 0.87 })
  probability!: number;

  @ApiProperty({ type: Number, example: 0.4 })
  threshold!: number;

  @ApiProperty({ type: Boolean, example: true })
  wouldFlag!: boolean;

  @ApiProperty({
    enum: ['SHADOW', 'NONE', 'OPENED', 'CONFIRMED'],
    example: 'OPENED',
    description:
      'SHADOW: chỉ ghi nhận. NONE: dưới ngưỡng. OPENED: model mở cờ mới. CONFIRMED: cờ của luật đã có, model xác nhận thêm.',
  })
  flagOutcome!: 'SHADOW' | 'NONE' | 'OPENED' | 'CONFIRMED';

  @ApiProperty({ type: [FraudMlFeatureDto] })
  topFeatures!: FraudMlFeatureDto[];

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-04T07:00:00.000Z' })
  scoredAt!: string;
}

/** One mark of the three-mark model (ML M9): what it scored, against which threshold, and what that led to. */
export class FraudMarkDto {
  @ApiProperty({ enum: [0, 24, 168], example: 24, description: 'Giờ kể từ giao dịch' })
  hours!: 0 | 24 | 168;

  @ApiProperty({
    enum: ['ADVISORY', 'FLAG'],
    example: 'FLAG',
    description: 'ADVISORY: chỉ tham khảo, luật quyết định (t=0). FLAG: được mở cờ.',
  })
  role!: 'ADVISORY' | 'FLAG';

  @ApiProperty({
    enum: ['DONE', 'PENDING', 'CLOSED', 'MISSING'],
    example: 'DONE',
    description:
      'DONE: đã chấm. PENDING: chưa đến mốc. CLOSED: hồ sơ đã đóng trước khi đến mốc (operator đã review). MISSING: mốc đáng lẽ có điểm nhưng không có (ví dụ model t=0 lỗi lúc đó).',
  })
  state!: 'DONE' | 'PENDING' | 'CLOSED' | 'MISSING';

  @ApiProperty({ type: String, example: 'lgbm-v3-20261204', nullable: true })
  modelId!: string | null;

  @ApiProperty({ type: Number, example: 0.2057, nullable: true })
  probability!: number | null;

  @ApiProperty({
    type: Number,
    example: 0.0146,
    nullable: true,
    description: 'Ngưỡng của chính mốc này, đúng như lúc chấm',
  })
  threshold!: number | null;

  @ApiProperty({ type: Boolean, example: true, nullable: true })
  wouldFlag!: boolean | null;

  @ApiProperty({
    enum: ['SHADOW', 'NONE', 'OPENED', 'CONFIRMED'],
    nullable: true,
    example: 'OPENED',
    description:
      'SHADOW: chỉ ghi nhận (mốc tham khảo). NONE: dưới ngưỡng. OPENED: model mở cờ mới. CONFIRMED: cờ đã có, model xác nhận thêm.',
  })
  flagOutcome!: 'SHADOW' | 'NONE' | 'OPENED' | 'CONFIRMED' | null;

  @ApiProperty({ type: [FraudMlFeatureDto] })
  topFeatures!: FraudMlFeatureDto[];

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    example: '2026-12-05T07:00:00.000Z',
  })
  scoredAt!: string | null;
}

export class FraudDetailDto extends FraudFlagDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    example: '2026-12-03T07:00:00.000000Z',
    description:
      'When the t = 0 assessment (rules, and the t = 0 model if any) was made. For a DELAYED_ML_V2 flag createdAt is later: the 24-hour assessment',
  })
  decidedAt!: string;
  @ApiProperty({
    enum: ['ACTIVE', 'LOCKED'],
    nullable: true,
    example: 'ACTIVE',
    description:
      'Trạng thái hiện tại của tài khoản gửi, để màn chi tiết cờ biết có đưa nút khóa hay không. null khi tài khoản không có chủ (tài khoản hệ thống, không khóa được).',
  })
  fromAccountStatus!: 'ACTIVE' | 'LOCKED' | null;
  @ApiProperty({
    enum: ['ACTIVE', 'LOCKED'],
    nullable: true,
    example: 'ACTIVE',
    description: 'Trạng thái hiện tại của tài khoản nhận; null như fromAccountStatus.',
  })
  toAccountStatus!: 'ACTIVE' | 'LOCKED' | null;
  @ApiProperty({
    example: false,
    description:
      'true khi tài khoản gửi và nhận cùng một khách (so khóa khách hàng, không so tên): chuyển nội bộ, nhận không phải nạn nhân nào khác.',
  })
  sameOwner!: boolean;
  @ApiProperty({ type: [FraudHitDto] }) hits!: FraudHitDto[];
  @ApiProperty({
    type: () => FraudMlDto,
    nullable: true,
    description:
      'Shadow model result (ML M4); null when no model ran for this transfer. It is not part of score',
  })
  ml!: FraudMlDto | null;
  @ApiProperty({
    type: () => FraudDelayedMlDto,
    nullable: true,
    description: '24-hour delayed shadow ML result with graph features (M7), or null if not scored',
  })
  delayedMl!: FraudDelayedMlDto | null;
  @ApiProperty({
    type: [FraudMarkDto],
    description:
      'Mọi mốc của model ba mốc (0, 24, 168 giờ), theo thứ tự thời gian; rỗng với cờ chấm bằng bộ luật cũ hơn 6. Mốc chưa đến là PENDING, hồ sơ đã đóng là CLOSED.',
  })
  marks!: FraudMarkDto[];
  @ApiProperty({
    enum: ['OPEN', 'CLOSED_REVIEWED', 'CLOSED_AFTER_7_DAYS'],
    nullable: true,
    example: 'OPEN',
    description:
      'Trạng thái hồ sơ theo dõi của model ba mốc, suy ra từ dữ liệu sẵn có: OPEN (còn mốc chưa chấm), CLOSED_REVIEWED (operator đã review cờ), CLOSED_AFTER_7_DAYS (đã chấm xong mốc 168 giờ). Điểm và cờ giữ nguyên sau khi đóng. null với cờ chấm bằng bộ luật cũ hơn 6.',
  })
  caseState!: 'OPEN' | 'CLOSED_REVIEWED' | 'CLOSED_AFTER_7_DAYS' | null;
  @ApiProperty({
    type: [RelatedGraphAlertDto],
    description:
      'Neo4j graph alerts involving this transfer or either participating account (unified dossier)',
  })
  relatedGraphAlerts!: RelatedGraphAlertDto[];
  @ApiProperty({
    type: [TransactionItemDto],
    description: 'Latest 10 movements of the sender account',
  })
  recentTransactions!: TransactionItemDto[];
}
export class FraudListDto {
  @ApiProperty({ type: [FraudFlagDto] }) items!: FraudFlagDto[];
  @ApiProperty({ type: String, nullable: true, example: 'bmV4dC1wYWdlLWN1cnNvcg' })
  nextCursor!: string | null;
}

export class FraudSummaryDto {
  @ApiProperty({ type: 'integer', example: 3, description: 'Not reviewed yet' }) open!: number;
  @ApiProperty({ type: 'integer', example: 1 }) confirmedFraud!: number;
  @ApiProperty({ type: 'integer', example: 2 }) falsePositive!: number;
}

export class FraudProblemDto {
  @ApiProperty({ example: 'about:blank' }) type!: string;
  @ApiProperty() title!: string;
  @ApiProperty() status!: number;
  @ApiProperty() detail!: string;
  @ApiProperty({ format: 'uuid' }) correlationId!: string;
  @ApiPropertyOptional({
    type: String,
    description: 'Mã lỗi khi có; lỗi validation và not found không có errorCode',
  })
  errorCode?: string;
  @ApiPropertyOptional({ type: [String] }) errors?: string[];
}
