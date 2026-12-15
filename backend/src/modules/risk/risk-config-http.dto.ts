import { ApiProperty } from '@nestjs/swagger';
import { IsObject } from 'class-validator';

export class CreateRiskConfigDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'Complete versioned R1–R6 configuration and optional AI block',
    example: {
      mode: 'rule_only',
      thresholds: { medium: 40, high: 70 },
      rules: { R1: { enabled: true, weight: 30 } },
    },
  })
  @IsObject()
  config!: Record<string, unknown>;
}

export class RiskConfigVersionDto {
  @ApiProperty({ type: Number, example: 1 }) version!: number;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: { mode: 'rule_only', thresholds: { medium: 40, high: 70 } },
  })
  config!: Record<string, unknown>;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    example: '3c1f3a9e-2d4b-4a57-8e0f-6b7d9c1a2e44',
  })
  createdBy!: string | null;
  @ApiProperty({ type: String, format: 'date-time', example: '2026-11-10T09:15:00.123Z' })
  createdAt!: Date;
}

export class RiskConfigDecisionDto {
  @ApiProperty({ format: 'uuid', example: '5b1f6c2e-8a3d-4e7f-9c21-0d4b6a8e1f37' })
  approvalId!: string;
  @ApiProperty({ enum: ['APPROVED', 'REJECTED'], example: 'APPROVED' })
  status!: 'APPROVED' | 'REJECTED';
  @ApiProperty({
    type: Number,
    nullable: true,
    example: 8,
    description: 'APPROVED: the version now in force',
  })
  version!: number | null;
}

export class RiskConfigListDto {
  @ApiProperty({ type: [RiskConfigVersionDto] }) items!: RiskConfigVersionDto[];
  @ApiProperty({ type: Number, nullable: true, example: 1 }) nextBefore!: number | null;
}

export class MlModelMetricsSummaryDto {
  @ApiProperty({ type: Number, example: 0.993979 }) prAuc!: number;
  @ApiProperty({ type: Number, example: 0.999806 }) recallCombined!: number;
  @ApiProperty({ type: Number, example: 0.444919 }) recallRules!: number;
  @ApiProperty({ type: Number, example: 0.999609 }) recallInScope!: number;
  @ApiProperty({ type: Number, example: 0.507782 }) precision!: number;
  @ApiProperty({ type: Number, example: 20.566 }) flagsPer1000!: number;
}

export class MlModelHoldoutDto extends MlModelMetricsSummaryDto {
  @ApiProperty({ enum: ['ACCEPTED', 'NO_GO', 'PENDING'], example: 'NO_GO' })
  decision!: 'ACCEPTED' | 'NO_GO' | 'PENDING';
  @ApiProperty({ type: String, example: 'Giữ chế độ chạy bóng theo ADR-19.' })
  note!: string;
}

/** The model the latest rule set scores with (ML M10: one model, one open threshold for the three marks). */
export class MlActiveConfigDto {
  @ApiProperty({ type: Number, example: 7 }) ruleSetVersion!: number;
  @ApiProperty({ type: String, example: 'lgbm-v5-20261205-s20261206' }) modelId!: string;
  @ApiProperty({
    type: Number,
    example: 0.0031,
    description: 'Xác suất ứng với điểm 50: từ đó mở cờ',
  })
  threshold!: number;
  @ApiProperty({
    type: Number,
    example: 0.99998,
    description: 'Xác suất ứng với điểm 80: từ đó là mức cao',
  })
  highThreshold!: number;
}

/** What the one score has done so far. */
export class MlScoreStatsDto {
  @ApiProperty({ type: Number, example: 1200, description: 'Giao dịch đã chấm tại mốc 0' })
  scoredDecisions!: number;
  @ApiProperty({ type: Number, example: 18, description: 'Cờ do model mở, ở mọi mốc' })
  modelFlagCount!: number;
  @ApiProperty({ type: Number, example: 40, description: 'Lần chấm ở mốc 24 và 168 giờ' })
  markScoreCount!: number;
}

export class MlModelCatalogItemDto {
  @ApiProperty({ type: String, example: 'lgbm-v1-20261202' }) modelId!: string;
  @ApiProperty({ type: Number, example: 1 }) featureVersion!: number;
  @ApiProperty({ type: Number, example: 15 }) featureCount!: number;
  @ApiProperty({ type: Number, example: 178 }) treeCount!: number;
  @ApiProperty({ type: Number, example: 0.005395 }) defaultThreshold!: number;
  @ApiProperty({ type: Number, example: 1995141 }) sizeBytes!: number;
  @ApiProperty({ type: String, nullable: true, example: '2026-12-02' }) createdOn!: string | null;
  @ApiProperty({ type: Boolean, example: true }) active!: boolean;
  @ApiProperty({ type: MlModelMetricsSummaryDto, nullable: true })
  validation!: MlModelMetricsSummaryDto | null;
  @ApiProperty({ type: MlModelHoldoutDto, nullable: true })
  holdout!: MlModelHoldoutDto | null;
}

export class MlModelsOverviewDto {
  @ApiProperty({ type: Number, nullable: true, example: 3 }) ruleSetVersion!: number | null;
  @ApiProperty({ type: MlActiveConfigDto, nullable: true })
  active!: MlActiveConfigDto | null;
  @ApiProperty({ type: MlScoreStatsDto }) stats!: MlScoreStatsDto;
  @ApiProperty({ type: [MlModelCatalogItemDto] }) models!: MlModelCatalogItemDto[];
}
