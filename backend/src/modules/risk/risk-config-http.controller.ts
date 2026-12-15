import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiAcceptedResponse,
  ApiUnprocessableEntityResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiInternalServerErrorResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { ErrorCode } from '@common/errors/error-code.enum';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import { parseApprovalId, PendingApprovalDto, RiskConfigApprovalListDto } from '@modules/accounts';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import {
  CreateRiskConfigDto,
  RiskConfigDecisionDto,
  MlModelsOverviewDto,
  RiskConfigListDto,
  RiskConfigVersionDto,
} from './risk-config-http.dto';
import {
  parseRiskConfigVersion,
  RiskConfigQueryPipe,
  type RiskConfigQuery,
} from './risk-config-http.query';
import { RiskConfigHttpService } from './risk-config-http.service';

@ApiTags('admin risk configuration')
@ApiBearerAuth('access-token')
@ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED or TOKEN_EXPIRED' })
@ApiForbiddenResponse({ description: 'FORBIDDEN' })
@ApiBadRequestResponse({ description: 'Invalid configuration, version or query' })
@ApiInternalServerErrorResponse({
  description: 'Unexpected failure; creation and audit are rolled back',
})
@ApiServiceUnavailableResponse({ description: 'SERVICE_TEMPORARILY_UNAVAILABLE' })
@Roles('admin')
@Controller('admin/risk-config')
export class RiskConfigHttpController {
  constructor(private readonly risk: RiskConfigHttpService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read the latest committed risk configuration' })
  @ApiOkResponse({ type: RiskConfigVersionDto })
  @ApiNotFoundResponse({ description: 'No risk configuration exists' })
  latest(): Promise<RiskConfigVersionDto> {
    return this.risk.latest();
  }

  @Get('ml-models')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'List bundled ML risk models, evaluation metrics, active shadow binding, and live counts',
  })
  @ApiOkResponse({ type: MlModelsOverviewDto })
  mlModels(): Promise<MlModelsOverviewDto> {
    return this.risk.mlModels();
  }

  @Get('versions')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List immutable risk configuration versions, newest first' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: '1–100; default 50' })
  @ApiQuery({
    name: 'before',
    required: false,
    type: Number,
    description: 'Exclusive version cursor',
  })
  @ApiOkResponse({ type: RiskConfigListDto })
  list(@Query(new RiskConfigQueryPipe()) query: RiskConfigQuery): Promise<RiskConfigListDto> {
    return this.risk.list(query);
  }

  @Get('versions/:version')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read one immutable risk configuration version' })
  @ApiOkResponse({ type: RiskConfigVersionDto })
  @ApiNotFoundResponse({ description: 'Risk configuration version not found' })
  get(@Param('version') version: string): Promise<RiskConfigVersionDto> {
    return this.risk.get(parseRiskConfigVersion(version));
  }

  @Post('versions')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'File a new version for a second admin to approve (four eyes)',
    description:
      'The configuration is validated and filed: 202 PENDING_APPROVAL with an approvalId, nothing in force changes. Another admin approves it at POST /v1/admin/risk-config/approvals/{id}/approve, which writes the version and audits it in one transaction. The same admin sending the same configuration again gets the same approvalId.',
  })
  @ApiAcceptedResponse({ type: PendingApprovalDto })
  @ApiCreatedResponse({
    type: RiskConfigVersionDto,
    description: 'Only where four eyes is switched off (test environment)',
  })
  @ApiConflictResponse({ description: 'No more PostgreSQL integer versions are available' })
  async create(
    @CurrentUser() user: CurrentUserInfo,
    @Body() body: CreateRiskConfigDto,
    @Req() request: RequestWithCorrelationId,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RiskConfigVersionDto | PendingApprovalDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    const result = await this.risk.create(body.config, user.userId, request.correlationId);
    if ('approvalId' in result) response.status(HttpStatus.ACCEPTED);
    return result;
  }

  @Get('approvals')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Configurations waiting for a second admin, then the latest decided ones',
    description: 'At most 50. `mine` marks what the caller filed and may not decide. Audited.',
  })
  @ApiOkResponse({ type: RiskConfigApprovalListDto })
  approvals(
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<RiskConfigApprovalListDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.risk.listApprovals(user.userId, request.correlationId);
  }

  @Post('approvals/:id/approve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiErrorCodes({
    409: [ErrorCode.APPROVAL_ALREADY_DECIDED],
    422: [ErrorCode.APPROVAL_SELF_DECISION],
  })
  @ApiOperation({
    summary: 'Approve a configuration filed by another admin; the version is written now',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: RiskConfigDecisionDto })
  @ApiNotFoundResponse({ description: 'No such request' })
  @ApiUnprocessableEntityResponse({ description: 'APPROVAL_SELF_DECISION' })
  approve(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<RiskConfigDecisionDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.risk.decide(user.userId, parseApprovalId(id), true, request.correlationId);
  }

  @Post('approvals/:id/reject')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiErrorCodes({
    409: [ErrorCode.APPROVAL_ALREADY_DECIDED],
    422: [ErrorCode.APPROVAL_SELF_DECISION],
  })
  @ApiOperation({ summary: 'Reject a configuration filed by another admin; nothing is written' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: RiskConfigDecisionDto })
  @ApiNotFoundResponse({ description: 'No such request' })
  @ApiUnprocessableEntityResponse({ description: 'APPROVAL_SELF_DECISION' })
  reject(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<RiskConfigDecisionDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.risk.decide(user.userId, parseApprovalId(id), false, request.correlationId);
  }
}
