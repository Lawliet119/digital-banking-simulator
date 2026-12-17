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
} from '@nestjs/common';
import {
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
import {
  IdNumberRevealDto,
  OperatorAccountSearchDto,
  OwnerNameRevealDto,
} from './operator-account-search.dto';
import { CustomerProfileService } from './customer-profile.service';
import { SearchQueryPipe, type ParsedSearch } from './operator-account-search.query';
import { OperatorAccountSearchService } from './operator-account-search.service';
import { OperatorAccountStatusBodyDto } from './operator-account-status.dto';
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
    private readonly deferredCredit: OperatorDeferredCreditService,
    private readonly profiles: CustomerProfileService,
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

  @Get(':id/id-number')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Operator: show the whole ID number of an account owner (audited)',
    description:
      'Staff screens show the last four digits. This returns the whole number of one account owner and writes a fail-closed audit row (pii.id_number.reveal, the operator and the account, never the number) first: no audit, no number. null when the customer signed up before the whole number was kept.',
  })
  @ApiParam({ name: 'id', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: IdNumberRevealDto })
  @ApiBadRequestResponse({ description: 'Invalid account UUID' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED or TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not an operator' })
  @ApiNotFoundResponse({ description: 'Account does not exist or is a SYSTEM account' })
  @ApiInternalServerErrorResponse({ description: 'Internal server error; no data if audit fails' })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  revealIdNumber(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<IdNumberRevealDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.profiles.revealIdNumber(user.userId, id, request.correlationId);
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
