import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

// PostgreSQL `text` refuses a NUL: caught here it is a 400 instead of a 500.
// eslint-disable-next-line no-control-regex
const NO_NUL = /^[^\u0000]*$/;

export class CreateWorkflowDto {
  @ApiProperty({ example: 'card-reissue', pattern: '^[a-z0-9][a-z0-9-]{0,62}$' })
  @Matches(/^[a-z0-9][a-z0-9-]{0,62}$/)
  key!: string;

  @ApiProperty({ example: 'Cấp lại thẻ', maxLength: 120 })
  @IsString()
  @MaxLength(120)
  @Matches(/\S/, { message: 'name must not be blank' })
  @Matches(NO_NUL, { message: 'name must not contain a NUL' })
  name!: string;

  @ApiPropertyOptional({ example: 'Cấp lại thẻ cho khách', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(NO_NUL, { message: 'description must not contain a NUL' })
  description?: string;

  @ApiProperty({
    type: [String],
    enum: ['operator', 'auditor', 'admin'],
    example: ['operator'],
    description: 'The roles that may start the workflow. Not editable afterwards.',
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsIn(['operator', 'auditor', 'admin'], { each: true })
  startRoles!: ('operator' | 'auditor' | 'admin')[];

  @ApiPropertyOptional({
    enum: ['maker', 'checker'],
    example: 'maker',
    description: 'Only with `startRoles` = `["operator"]`. Not editable afterwards.',
  })
  @IsOptional()
  @IsIn(['maker', 'checker'])
  startKind?: 'maker' | 'checker';
}

export class CreateVersionDto {
  @ApiPropertyOptional({
    format: 'uuid',
    example: '7a0b2f7e-6a43-4a55-9a5e-2f4f1b9d8c21',
    description:
      'The version of this workflow to copy. Left out: the published version, or an empty graph when there is none.',
  })
  @IsOptional()
  @IsUUID()
  fromVersionId?: string;
}

export class SaveVersionDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: '`{ nodes, edges }`, at most 50 nodes and 200 edges. A draft may be unfinished.',
    example: {
      nodes: [
        {
          id: 'start',
          type: 'start',
          label: 'Bắt đầu',
          position: { x: 40, y: 200 },
          config: { fields: [] },
        },
      ],
      edges: [],
    },
  })
  @IsObject()
  graph!: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'The `revision` this edit is based on; another one is 409.',
    example: '9e107d9d372bb6826bd81d3542a419d6',
  })
  @IsOptional()
  @Matches(/^[0-9a-f]{32}$/)
  revision?: string;
}

export class AdminWorkflowDto {
  @ApiProperty({ format: 'uuid', example: '1f6d0a53-2a1e-4b0a-8a6e-3b9d2c4e5f60' }) id!: string;
  @ApiProperty({ example: 'counter-deposit' }) key!: string;
  @ApiProperty({ example: 'Nạp tiền tại quầy' }) name!: string;
  @ApiProperty({ example: 'Nạp tiền vào tài khoản khách' }) description!: string;
  @ApiProperty({ type: [String], example: ['operator'] }) startRoles!: string[];
  @ApiProperty({ enum: ['maker', 'checker'], nullable: true, type: String, example: 'maker' })
  startKind!: 'maker' | 'checker' | null;
  @ApiProperty({ nullable: true, type: Number, example: 1 }) publishedVersion!: number | null;
  @ApiProperty({ format: 'date-time', example: '2026-12-15T08:30:00.000Z' }) createdAt!: string;
}

export class CreatedWorkflowDto {
  @ApiProperty({ format: 'uuid', example: '1f6d0a53-2a1e-4b0a-8a6e-3b9d2c4e5f60' }) id!: string;
  @ApiProperty({ format: 'uuid', example: '7a0b2f7e-6a43-4a55-9a5e-2f4f1b9d8c21' })
  versionId!: string;
}

export class VersionSummaryDto {
  @ApiProperty({ format: 'uuid', example: '7a0b2f7e-6a43-4a55-9a5e-2f4f1b9d8c21' }) id!: string;
  @ApiProperty({ example: 2 }) version!: number;
  @ApiProperty({ enum: ['draft', 'published', 'inactive'], example: 'draft' }) status!: string;
  @ApiProperty({ format: 'date-time', example: '2026-12-16T08:30:00.000Z' }) createdAt!: string;
  @ApiProperty({ nullable: true, type: String, format: 'date-time', example: null })
  publishedAt!: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    description: 'Email in the staff directory; `null` for the versions the system planted.',
    example: 'admin@dbs.local',
  })
  createdBy!: string | null;
}

export class CreatedVersionDto {
  @ApiProperty({ format: 'uuid', example: '7a0b2f7e-6a43-4a55-9a5e-2f4f1b9d8c21' }) id!: string;
  @ApiProperty({ example: 2 }) version!: number;
}

export class VersionDetailDto {
  @ApiProperty({ format: 'uuid', example: '7a0b2f7e-6a43-4a55-9a5e-2f4f1b9d8c21' }) id!: string;
  @ApiProperty({ format: 'uuid', example: '1f6d0a53-2a1e-4b0a-8a6e-3b9d2c4e5f60' })
  definitionId!: string;
  @ApiProperty({ example: 'counter-deposit' }) workflowKey!: string;
  @ApiProperty({ example: 'Nạp tiền tại quầy' }) workflowName!: string;
  @ApiProperty({ example: 2 }) version!: number;
  @ApiProperty({ enum: ['draft', 'published', 'inactive'], example: 'draft' }) status!: string;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: { nodes: [], edges: [] },
  })
  graph!: Record<string, unknown>;
  @ApiProperty({
    description: 'Changes whenever the graph does. Send it back when saving or publishing.',
    example: '9e107d9d372bb6826bd81d3542a419d6',
  })
  revision!: string;
}

export class SavedVersionDto {
  @ApiProperty({ format: 'uuid', example: '7a0b2f7e-6a43-4a55-9a5e-2f4f1b9d8c21' }) id!: string;
  @ApiProperty({ example: '9e107d9d372bb6826bd81d3542a419d6' }) revision!: string;
}

const REVISION = /^[0-9a-f]{32}$/;

export class PublishVersionDto {
  @ApiPropertyOptional({
    description: 'The `revision` the caller has seen; another one is 409.',
    example: '9e107d9d372bb6826bd81d3542a419d6',
  })
  @IsOptional()
  @Matches(REVISION)
  revision?: string;
}

export class VersionRefDto {
  @ApiProperty({ format: 'uuid', example: '7a0b2f7e-6a43-4a55-9a5e-2f4f1b9d8c21' }) id!: string;
}

export class GraphIssueDto {
  @ApiProperty({ example: 'MISSING_EDGE' }) code!: string;
  @ApiPropertyOptional({ example: 'big' }) nodeId?: string;
  @ApiProperty({ example: 'big needs an edge labelled false' }) message!: string;
}

export class ValidationResultDto {
  @ApiProperty({ type: [GraphIssueDto], description: 'Empty when the graph can be published.' })
  issues!: GraphIssueDto[];
}

export class ActionInfoDto {
  @ApiProperty({ example: 'deposit' }) name!: string;
  @ApiProperty({ type: [String], example: ['accountNumber', 'amount'] }) requiredParams!: string[];
}
