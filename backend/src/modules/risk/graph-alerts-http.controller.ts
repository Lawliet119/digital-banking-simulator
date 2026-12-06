import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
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
} from '@nestjs/swagger';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import {
  GraphAlertDetailDto,
  GraphAlertLockPreviewDto,
  GraphAlertListDto,
  ReviewGraphAlertDto,
  ReopenGraphAlertResultDto,
  ReviewGraphAlertResultDto,
} from './graph-alerts-http.dto';
import {
  GraphAlertsHttpService,
  parseGraphAlertId,
  parseGraphAlertsQuery,
} from './graph-alerts-http.service';

@ApiTags('operator graph alerts')
@ApiBearerAuth('access-token')
@ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED or TOKEN_EXPIRED' })
@ApiForbiddenResponse({ description: 'FORBIDDEN' })
@ApiBadRequestResponse({ description: 'Malformed query, alert id or body' })
@ApiInternalServerErrorResponse({
  description: 'Internal server error; audit failure returns no data and rolls back review',
})
@ApiServiceUnavailableResponse({ description: 'SERVICE_TEMPORARILY_UNAVAILABLE' })
@Roles('operator')
@Controller('operator/graph-alerts')
export class GraphAlertsHttpController {
  constructor(private readonly alerts: GraphAlertsHttpService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List graph alerts with effective review status and counts' })
  @ApiQuery({ name: 'status', required: false, enum: ['OPEN', 'REVIEWED', 'DISMISSED'] })
  @ApiQuery({
    name: 'pattern',
    required: false,
    enum: ['LAYERING_CYCLE', 'SMURF_GATHER', 'PASS_THROUGH'],
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiOkResponse({ type: GraphAlertListDto })
  list(
    @Query() rawQuery: Record<string, unknown>,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<GraphAlertListDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.alerts.list(parseGraphAlertsQuery(rawQuery), user.userId, request.correlationId);
  }

  @Get(':alertId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Read visualizable graph subgraph (nodes + chronological directed edges) and unified risk dossier for one alert',
  })
  @ApiOkResponse({ type: GraphAlertDetailDto })
  @ApiNotFoundResponse({ description: 'Graph alert not found' })
  detail(
    @Param('alertId') alertId: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<GraphAlertDetailDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.alerts.detail(parseGraphAlertId(alertId), user.userId, request.correlationId);
  }

  @Get(':alertId/lock-preview')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Preview a ring lock: each customer account of the alert with its status, donation-fund flag and the OPEN flags a CONFIRMED_FRAUD lock would close (BL-469)',
  })
  @ApiOkResponse({ type: GraphAlertLockPreviewDto })
  @ApiNotFoundResponse({ description: 'Graph alert not found' })
  lockPreview(
    @Param('alertId') alertId: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<GraphAlertLockPreviewDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.alerts.lockPreview(parseGraphAlertId(alertId), user.userId, request.correlationId);
  }

  @Post(':alertId/review')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Record an append-only operator conclusion (REVIEWED or DISMISSED) once per graph alert',
  })
  @ApiOkResponse({ type: ReviewGraphAlertResultDto })
  @ApiNotFoundResponse({ description: 'Graph alert not found' })
  @ApiConflictResponse({ description: 'Graph alert already reviewed' })
  review(
    @Param('alertId') alertId: string,
    @Body() body: ReviewGraphAlertDto,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<ReviewGraphAlertResultDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.alerts.review(parseGraphAlertId(alertId), body, user.userId, request.correlationId);
  }

  @Post(':alertId/reopen')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Reopen a REVIEWED graph alert after its ring was unlocked, and reopen the flags its fraud locks closed (BL-474)',
  })
  @ApiOkResponse({ type: ReopenGraphAlertResultDto })
  @ApiNotFoundResponse({ description: 'Graph alert not found' })
  @ApiConflictResponse({ description: 'Graph alert is not REVIEWED' })
  reopen(
    @Param('alertId') alertId: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<ReopenGraphAlertResultDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.alerts.reopen(parseGraphAlertId(alertId), user.userId, request.correlationId);
  }
}
