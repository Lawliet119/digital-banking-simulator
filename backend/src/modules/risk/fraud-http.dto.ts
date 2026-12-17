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
  @ApiProperty({
    example: 78,
    description: 'Điểm rủi ro từ 0 đến 100 do model chấm; cờ mở từ 50, mức cao từ 80',
  })
  score!: number;
  @ApiProperty({ enum: ['MEDIUM', 'HIGH'], example: 'MEDIUM' }) riskLevel!: string;
  @ApiProperty({ enum: ['OPEN', 'CONFIRMED_FRAUD', 'FALSE_POSITIVE'], example: 'OPEN' })
  reviewStatus!: string;
  @ApiProperty({ example: 2 }) ruleSetVersion!: number;
  @ApiProperty({
    enum: ['MODEL', 'RULES', 'DELAYED_ML_V2', 'DELAYED_ML_V3'],
    example: 'MODEL',
    description:
      'MODEL: cờ của model một điểm (bộ luật 7), mở ở mốc 0, 24 hoặc 168 giờ. Các giá trị còn lại là cờ cũ giữ làm lịch sử.',
  })
  source!: 'MODEL' | 'RULES' | 'DELAYED_ML_V2' | 'DELAYED_ML_V3';
  @ApiProperty({ format: 'date-time', example: '2026-11-10T10:00:00.123456Z' }) createdAt!: string;
}
/** One of the (at most three) reasons that moved the score most, in the staff's words. */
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

export class RelatedGraphAlertDto {
  @ApiProperty({ type: String, example: '1' })
  id!: string;

  @ApiProperty({
    enum: ['LAYERING_CYCLE', 'SMURF_GATHER', 'PASS_THROUGH'],
    example: 'LAYERING_CYCLE',
  })
  pattern!: 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';

  @ApiProperty({ enum: ['OPEN', 'REVIEWED', 'DISMISSED'], example: 'OPEN' })
  status!: 'OPEN' | 'REVIEWED' | 'DISMISSED';

  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-03T07:00:00.000Z' })
  detectedAt!: string;

  @ApiProperty({ type: Number, example: 3 })
  accountCount!: number;

  @ApiProperty({ type: Number, example: 3 })
  transferCount!: number;
}

/** One mark of the one score: the score the model gave at that moment. */
export class FraudMarkDto {
  @ApiProperty({ enum: [0, 24, 168], example: 24, description: 'Giờ kể từ giao dịch' })
  hours!: 0 | 24 | 168;

  @ApiProperty({
    enum: ['DONE', 'PENDING', 'CLOSED', 'MISSING'],
    example: 'DONE',
    description:
      'DONE: đã chấm. PENDING: chưa đến mốc. CLOSED: hồ sơ đã đóng trước khi đến mốc (operator đã review). MISSING: mốc đáng lẽ có điểm nhưng không có.',
  })
  state!: 'DONE' | 'PENDING' | 'CLOSED' | 'MISSING';

  @ApiProperty({ type: Number, nullable: true, example: 78, description: 'Điểm 0-100 của mốc' })
  score!: number | null;

  @ApiProperty({ enum: ['LOW', 'MEDIUM', 'HIGH'], nullable: true, example: 'MEDIUM' })
  level!: 'LOW' | 'MEDIUM' | 'HIGH' | null;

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
      'When the t = 0 assessment was made. For a flag opened at 24 or 168 hours createdAt is later',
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
    type: String,
    nullable: true,
    example: '2345',
    description: 'Bốn số cuối CCCD của chủ tài khoản gửi; null khi không có',
  })
  fromIdNumberLast4!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    example: '6789',
    description: 'Bốn số cuối CCCD của chủ tài khoản nhận; null khi không có',
  })
  toIdNumberLast4!: string | null;
  @ApiProperty({
    example: false,
    description:
      'true khi tài khoản gửi và nhận cùng một khách (so khóa khách hàng, không so tên): chuyển nội bộ, nhận không phải nạn nhân nào khác.',
  })
  sameOwner!: boolean;
  @ApiProperty({
    enum: ['REVIEW', 'ACCOUNT_LOCK', 'RING_DISMISS'],
    nullable: true,
    example: null,
    description:
      'Cờ đã đóng bằng cách nào (BL-467): REVIEW (review từ trang cờ), ACCOUNT_LOCK (khóa tài khoản vì CONFIRMED_FRAUD), RING_DISMISS (bỏ qua đường dây). null khi cờ còn OPEN hoặc đóng trước khi có cột này.',
  })
  closedByAction!: 'REVIEW' | 'ACCOUNT_LOCK' | 'RING_DISMISS' | null;
  @ApiProperty({
    type: [FraudMlFeatureDto],
    description: 'Tối đa ba lý do làm điểm tăng nhiều nhất, của mốc đã mở cờ; lớn nhất trước',
  })
  topFeatures!: FraudMlFeatureDto[];
  @ApiProperty({
    type: [FraudMarkDto],
    description:
      'Điểm của cả ba mốc (0, 24, 168 giờ), theo thứ tự thời gian. Mốc chưa đến là PENDING, hồ sơ đã đóng là CLOSED.',
  })
  marks!: FraudMarkDto[];
  @ApiProperty({
    enum: ['OPEN', 'CLOSED_REVIEWED', 'CLOSED_AFTER_7_DAYS'],
    example: 'OPEN',
    description:
      'Trạng thái hồ sơ theo dõi, suy ra từ dữ liệu sẵn có: OPEN (còn mốc chưa chấm), CLOSED_REVIEWED (operator đã review cờ), CLOSED_AFTER_7_DAYS (đã chấm xong mốc 168 giờ). Điểm và cờ giữ nguyên sau khi đóng.',
  })
  caseState!: 'OPEN' | 'CLOSED_REVIEWED' | 'CLOSED_AFTER_7_DAYS';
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
