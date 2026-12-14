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
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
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
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { OperatorAccountSearchDto, OwnerNameRevealDto } from './operator-account-search.dto';
import { SearchQueryPipe, type ParsedSearch } from './operator-account-search.query';
import { OperatorAccountSearchService } from './operator-account-search.service';
import {
  OperatorAccountLockBodyDto,
  OperatorAccountStatusBodyDto,
  OperatorAccountStatusResponseDto,
} from './operator-account-status.dto';
import { OperatorAccountStatusService } from './operator-account-status.service';
import { PendingApprovalDto } from './approval-requests';
import {
  OperatorDeferredCreditBodyDto,
  OperatorDeferredCreditResponseDto,
  OperatorDeferredCreditService,
} from './operator-deferred-credit.service';

@ApiTags('operator')
@ApiBearerAuth('access-token')
@Roles('operator')
@Controller('operator/accounts')
export class OperatorAccountsController {
  constructor(
    private readonly search: OperatorAccountSearchService,
    private readonly status: OperatorAccountStatusService,
    private readonly deferredCredit: OperatorDeferredCreditService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Operator: find a customer account by account id or part of the owner name',
    description:
      'Returns at most 20 accounts (id, type, status, owner name) and never a balance. A whole UUID finds that account; anything else is a case-insensitive partial match on the owner name (% and _ are plain characters). Every valid lookup, even an empty one, is audited before the answer is returned; the audit row keeps the operator, the number of results and an account id or a SHA-256 fingerprint of the name, never the name.',
  })
  @ApiQuery({
    name: 'q',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 100 },
    description: 'Account UUID, or part of the owner name; trimmed, NFC, no control characters',
  })
  @ApiOkResponse({ type: OperatorAccountSearchDto })
  @ApiBadRequestResponse({ description: 'q missing, blank, too long, with control characters' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED or TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not an operator' })
  @ApiInternalServerErrorResponse({ description: 'Internal server error; no data if audit fails' })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  find(
    // An interface emits Object metadata: the global DTO pipe must leave raw query shapes intact.
    @Query(new SearchQueryPipe()) search: ParsedSearch,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<OperatorAccountSearchDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.search.search(user.userId, search, request.correlationId);
  }

  @Get(':id/owner-name')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Operator: show the full name of an account owner (audited as pii.reveal)',
    description:
      'Every staff screen shows the name masked ("Nguyễn ••• Anh"). This returns the full name of one account and writes a fail-closed audit row (pii.reveal, the operator and the account, never the name) in the same transaction: no audit, no name.',
  })
  @ApiParam({ name: 'id', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: OwnerNameRevealDto })
  @ApiBadRequestResponse({ description: 'Invalid account UUID' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED or TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not an operator' })
  @ApiNotFoundResponse({ description: 'Account does not exist or is a SYSTEM account' })
  @ApiInternalServerErrorResponse({ description: 'Internal server error; no data if audit fails' })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  revealOwnerName(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<OwnerNameRevealDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.search.reveal(user.userId, id, request.correlationId);
  }

  @Post(':id/lock')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Operator: lock a customer account with a mandatory reason (UC-11)',
    description:
      'Atomically locks a customer account (status = LOCKED), revokes the owner active sessions (users.sessions_revoked_at = clock_timestamp()), writes a fail-closed audit row, and emits AccountStatusChanged in one transaction. Never returns a balance and never exposes the lock reason in events or customer responses (BR-13).',
  })
  @ApiParam({ name: 'id', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ type: OperatorAccountLockBodyDto })
  @ApiOkResponse({ type: OperatorAccountStatusResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid account UUID or invalid/missing reason' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED, TOKEN_EXPIRED, or SESSION_REVOKED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not an operator' })
  @ApiNotFoundResponse({ description: 'Account does not exist or is a SYSTEM account' })
  @ApiInternalServerErrorResponse({
    description: 'Internal server error; rolls back if audit or outbox fails',
  })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  lock(
    @Param('id') id: string,
    @Body() body: OperatorAccountLockBodyDto,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<OperatorAccountStatusResponseDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.status.lock(user.userId, id, body, request.correlationId);
  }

  @Post(':id/unlock')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Operator: unlock a customer account with a mandatory reason (UC-11)',
    description:
      'Atomically unlocks a customer account (status = ACTIVE), writes a fail-closed audit row, and emits AccountStatusChanged in one transaction without clearing prior session revocation timestamps.',
  })
  @ApiParam({ name: 'id', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ type: OperatorAccountStatusBodyDto })
  @ApiOkResponse({ type: OperatorAccountStatusResponseDto })
  @ApiAcceptedResponse({
    type: PendingApprovalDto,
    description:
      'Maker-checker: the account is locked for CONFIRMED_FRAUD, SUSPICIOUS_ACTIVITY or COMPLIANCE_HOLD, so the unlock waits for a second operator (POST /v1/operator/approvals/{id}/approve). The account is unchanged.',
  })
  @ApiBadRequestResponse({ description: 'Invalid account UUID or invalid/missing reason' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED, TOKEN_EXPIRED, or SESSION_REVOKED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not an operator' })
  @ApiNotFoundResponse({ description: 'Account does not exist or is a SYSTEM account' })
  @ApiInternalServerErrorResponse({
    description: 'Internal server error; rolls back if audit or outbox fails',
  })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  async unlock(
    @Param('id') id: string,
    @Body() body: OperatorAccountStatusBodyDto,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OperatorAccountStatusResponseDto | PendingApprovalDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    const result = await this.status.unlock(user.userId, id, body, request.correlationId);
    if ('approvalId' in result) response.status(HttpStatus.ACCEPTED);
    return result;
  }

  @Post(':id/deferred-credit/enable')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Operator: make a CHECKING account a donation account (deferred credit, ADR-17)',
    description:
      'Transfers into the account then lock only their source; the worker credits the account in batches about a second later, so thousands of people can pay into it at once. The account still shows one balance. Optional availableAt ends the donation drive: before it the account only receives, from it on only pays out; calling again with another availableAt moves it. Mandatory reason, fingerprinted in a fail-closed audit row; idempotent.',
  })
  @ApiParam({ name: 'id', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ type: OperatorDeferredCreditBodyDto })
  @ApiOkResponse({ type: OperatorDeferredCreditResponseDto })
  @ApiBadRequestResponse({
    description:
      'Invalid account UUID, invalid/missing reason, invalid availableAt, or not a CHECKING account',
  })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED, TOKEN_EXPIRED, or SESSION_REVOKED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not an operator' })
  @ApiNotFoundResponse({ description: 'Account does not exist or is a SYSTEM account' })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  enableDeferredCredit(
    @Param('id') id: string,
    @Body() body: OperatorDeferredCreditBodyDto,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<OperatorDeferredCreditResponseDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.deferredCredit.set(user.userId, id, body, request.correlationId, true);
  }

  @Post(':id/deferred-credit/disable')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Operator: make a donation account an ordinary account again (ADR-17)',
    description:
      'New transfers lock the account again as usual. Credits already pending are still settled by the worker. Mandatory reason, fingerprinted in a fail-closed audit row; idempotent.',
  })
  @ApiParam({ name: 'id', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiBody({ type: OperatorAccountStatusBodyDto })
  @ApiOkResponse({ type: OperatorDeferredCreditResponseDto })
  @ApiBadRequestResponse({
    description: 'Invalid account UUID, invalid/missing reason, or not a CHECKING account',
  })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED, TOKEN_EXPIRED, or SESSION_REVOKED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not an operator' })
  @ApiNotFoundResponse({ description: 'Account does not exist or is a SYSTEM account' })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  disableDeferredCredit(
    @Param('id') id: string,
    @Body() body: OperatorAccountStatusBodyDto,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<OperatorDeferredCreditResponseDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.deferredCredit.set(user.userId, id, body, request.correlationId, false);
  }
}
