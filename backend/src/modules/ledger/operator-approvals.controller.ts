import { Controller, Get, Header, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { ErrorCode } from '@common/errors/error-code.enum';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import { ApprovalListDto, parseApprovalId } from '@modules/accounts';
import { ApprovalsService } from './approvals.service';
import { ApprovalDecisionDto } from './approval-decision.dto';

/**
 * Maker-checker queue (four eyes): deposits above DEPOSIT_APPROVAL_THRESHOLD and unlocks of an
 * investigation lock wait here until a second operator approves or rejects them.
 */
@ApiTags('operator approvals')
@ApiBearerAuth('access-token')
@Roles('operator')
@Controller('operator/approvals')
export class OperatorApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Operator: requests waiting for a second operator, then the latest decided ones',
    description:
      'At most 50 rows: PENDING first (oldest first), then decided (newest first). `mine` marks the requests the caller filed, which the caller may not decide. Audited (approval.list).',
  })
  @ApiOkResponse({ type: ApprovalListDto })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  list(
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<ApprovalListDto> {
    return this.approvals.list(user.userId, correlationOf(request));
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiErrorCodes({
    409: [ErrorCode.APPROVAL_ALREADY_DECIDED],
    422: [ErrorCode.APPROVAL_SELF_DECISION],
  })
  @ApiOperation({
    summary: 'Operator: approve a request filed by another operator; the action runs now',
    description:
      'In one transaction with the decision, the UNLOCK sets the account ACTIVE. Only UNLOCK requests are decided here (any other kind is 404); a counter deposit is approved as a workflow task. The maker may not approve (422 APPROVAL_SELF_DECISION, also refused by the database). A decided request answers 409 APPROVAL_ALREADY_DECIDED.',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: ApprovalDecisionDto })
  @ApiNotFoundResponse({ description: 'No such request' })
  @ApiConflictResponse({ description: 'APPROVAL_ALREADY_DECIDED' })
  @ApiUnprocessableEntityResponse({ description: 'APPROVAL_SELF_DECISION' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  approve(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<ApprovalDecisionDto> {
    return this.approvals.decide(user.userId, parseApprovalId(id), true, correlationOf(request));
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiErrorCodes({
    409: [ErrorCode.APPROVAL_ALREADY_DECIDED],
    422: [ErrorCode.APPROVAL_SELF_DECISION],
  })
  @ApiOperation({
    summary: 'Operator: reject a request filed by another operator; nothing else changes',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: ApprovalDecisionDto })
  @ApiNotFoundResponse({ description: 'No such request' })
  @ApiConflictResponse({ description: 'APPROVAL_ALREADY_DECIDED' })
  @ApiUnprocessableEntityResponse({ description: 'APPROVAL_SELF_DECISION' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  reject(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<ApprovalDecisionDto> {
    return this.approvals.decide(user.userId, parseApprovalId(id), false, correlationOf(request));
  }
}

function correlationOf(request: RequestWithCorrelationId): string {
  if (!request.correlationId) throw new Error('Missing server correlation context');
  return request.correlationId;
}
