import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiExtraModels,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiInternalServerErrorResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import { ErrorCode } from '@common/errors/error-code.enum';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import {
  FraudDetailDto,
  FraudListDto,
  FraudProblemDto,
  FraudSummaryDto,
  ReviewFraudDto,
} from './fraud-http.dto';
import { FRAUD_SOURCES, FraudQueryPipe, type FraudQuery } from './fraud-http.query';
import { FraudHttpService } from './fraud-http.service';

const problemContent = {
  'application/problem+json': { schema: { $ref: getSchemaPath(FraudProblemDto) } },
};

@ApiTags('operator fraud')
@ApiBearerAuth('access-token')
@ApiExtraModels(FraudProblemDto)
@ApiUnauthorizedResponse({
  content: problemContent,
  description: 'UNAUTHENTICATED or TOKEN_EXPIRED',
})
@ApiForbiddenResponse({ content: problemContent, description: 'FORBIDDEN; operator role required' })
@ApiBadRequestResponse({
  content: problemContent,
  description: 'Malformed query, UUID or body; no errorCode',
})
@ApiInternalServerErrorResponse({
  content: problemContent,
  description: 'Internal server error; audit failure returns no data and rolls back review',
})
@ApiServiceUnavailableResponse({
  content: problemContent,
  description: 'SERVICE_TEMPORARILY_UNAVAILABLE',
})
@Roles('operator')
@Controller('operator/fraud-flags')
export class FraudHttpController {
  constructor(private readonly fraud: FraudHttpService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'List flags, HIGH first then creation time and transfer UUID descending',
  })
  @ApiQuery({
    name: 'review_status',
    required: false,
    enum: ['OPEN', 'CONFIRMED_FRAUD', 'FALSE_POSITIVE'],
  })
  @ApiQuery({ name: 'level', required: false, enum: ['MEDIUM', 'HIGH'] })
  @ApiQuery({
    name: 'from',
    required: false,
    schema: { type: 'string', format: 'date', example: '2026-12-01' },
    description: 'First day (YYYY-MM-DD, Vietnam time UTC+7), the whole day included',
  })
  @ApiQuery({
    name: 'to',
    required: false,
    schema: { type: 'string', format: 'date', example: '2026-12-05' },
    description:
      'Last day (YYYY-MM-DD, Vietnam time UTC+7), the whole day included; not before from',
  })
  @ApiQuery({ name: 'source', required: false, enum: FRAUD_SOURCES })
  @ApiQuery({
    name: 'min_amount',
    required: false,
    schema: { type: 'string', pattern: '^(0|[1-9][0-9]{0,18})$', example: '1000000' },
    description: 'Smallest amount of the flagged transfer, whole VND',
  })
  @ApiQuery({
    name: 'max_amount',
    required: false,
    schema: { type: 'string', pattern: '^(0|[1-9][0-9]{0,18})$', example: '50000000' },
    description: 'Largest amount of the flagged transfer, whole VND; not below min_amount',
  })
  @ApiQuery({
    name: 'q',
    required: false,
    schema: { type: 'string', minLength: 1, maxLength: 100 },
    description:
      'Digits: part of (or the whole 12-digit) account number; otherwise part of the owner name, ' +
      'accent and case insensitive. Matches the sender or the recipient of the flagged transfer.',
  })
  @ApiQuery({
    name: 'graph_alert',
    required: false,
    schema: { type: 'string', pattern: '^[1-9][0-9]{0,17}$', example: '2' },
    description: 'Id of a graph alert: only flags on one of the transfers of that alert',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiOkResponse({ type: FraudListDto })
  list(
    @Query(new FraudQueryPipe()) query: FraudQuery,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<FraudListDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.fraud.list(query, user.userId, request.correlationId);
  }

  // Declared before `:transferId`, or `summary` would be refused as a malformed UUID.
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Number of flags in each review state' })
  @ApiOkResponse({ type: FraudSummaryDto })
  summary(
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<FraudSummaryDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.fraud.summary(user.userId, request.correlationId);
  }

  @Get(':transferId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read canonical flag detail and record mandatory access audit' })
  @ApiOkResponse({ type: FraudDetailDto })
  @ApiNotFoundResponse({ content: problemContent, description: 'No flag exists; no errorCode' })
  detail(
    @Param('transferId', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<FraudDetailDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.fraud.detail(id, user.userId, request.correlationId);
  }

  @Post(':transferId/review')
  @ApiErrorCodes({ 409: [ErrorCode.FLAG_ALREADY_REVIEWED] })
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Review an OPEN flag exactly once; no account lock or outbox event' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: ['transferId', 'reviewStatus'],
      properties: {
        transferId: { type: 'string', format: 'uuid' },
        reviewStatus: { type: 'string', enum: ['CONFIRMED_FRAUD', 'FALSE_POSITIVE'] },
      },
      example: {
        transferId: '3c1f3a9e-2d4b-4a57-8e0f-6b7d9c1a2e44',
        reviewStatus: 'CONFIRMED_FRAUD',
      },
    },
  })
  @ApiNotFoundResponse({ content: problemContent, description: 'No flag exists; no errorCode' })
  @ApiConflictResponse({
    description: 'FLAG_ALREADY_REVIEWED',
    content: {
      'application/problem+json': {
        schema: { $ref: getSchemaPath(FraudProblemDto) },
        examples: {
          alreadyReviewed: {
            value: {
              type: 'about:blank',
              title: 'Conflict',
              status: 409,
              detail: 'Fraud flag already reviewed',
              errorCode: 'FLAG_ALREADY_REVIEWED',
              correlationId: '44444444-4444-4444-8444-444444444444',
            },
          },
        },
      },
    },
  })
  review(
    @Param('transferId', new ParseUUIDPipe()) id: string,
    @Body() body: ReviewFraudDto,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<{ transferId: string; reviewStatus: string }> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.fraud.review(id, body, user.userId, request.correlationId);
  }
}
