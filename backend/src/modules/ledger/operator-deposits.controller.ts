import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import { PendingApprovalDto } from '@modules/accounts';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import { ErrorCode } from '@common/errors/error-code.enum';
import { DepositDto, DepositResultDto } from './deposit.dto';
import { DepositService } from './deposit.service';

@ApiTags('operator deposits')
@ApiBearerAuth('access-token')
@Roles('operator')
@Controller('operator/deposits')
export class OperatorDepositsController {
  constructor(private readonly deposits: DepositService) {}
  @Post()
  @ApiErrorCodes({
    400: [ErrorCode.IDEMPOTENCY_KEY_REQUIRED],
    422: [
      ErrorCode.ACCOUNT_NOT_ACTIVE,
      ErrorCode.DEPOSIT_LIMIT_EXCEEDED,
      ErrorCode.IDEMPOTENCY_KEY_REUSED,
    ],
  })
  @ApiOperation({
    summary: 'Operator: deposit from SYSTEM funding with atomic double entry',
    description:
      'Idempotent: the same key with the same body returns the first answer without a second deposit; the same key with another body is 422 IDEMPOTENCY_KEY_REUSED. Above DEPOSIT_LIMIT_PER_TX the deposit is refused (422 DEPOSIT_LIMIT_EXCEEDED, nothing stored but the audit row). Above DEPOSIT_APPROVAL_THRESHOLD it waits for a second operator: 202 PENDING_APPROVAL with approvalId, no money moves until POST /v1/operator/approvals/{id}/approve.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  })
  @ApiCreatedResponse({ type: DepositResultDto })
  @ApiAcceptedResponse({
    type: PendingApprovalDto,
    description: 'Maker-checker: above DEPOSIT_APPROVAL_THRESHOLD, filed for a second operator',
  })
  @ApiBadRequestResponse({ description: 'IDEMPOTENCY_KEY_REQUIRED or invalid DTO/key length' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiUnprocessableEntityResponse({
    description:
      'ACCOUNT_NOT_ACTIVE with persisted transferId, DEPOSIT_LIMIT_EXCEEDED, or IDEMPOTENCY_KEY_REUSED',
  })
  @ApiInternalServerErrorResponse({
    description: 'Internal server error; entire transaction rolled back',
  })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; retry same key after Retry-After',
  })
  async deposit(
    @CurrentUser() user: CurrentUserInfo,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: DepositDto,
    @Req() request: RequestWithCorrelationId,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DepositResultDto | PendingApprovalDto> {
    if (typeof key !== 'string' || !key.trim())
      throw new BadRequestException({
        errorCode: ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
        message: 'Idempotency-Key is required',
      });
    if ([...key].length > 128)
      throw new BadRequestException('Idempotency-Key must contain at most 128 characters');
    if (!request.correlationId) throw new Error('Missing server correlation context');
    const result = await this.deposits.deposit(user.userId, key, body, request.correlationId);
    if ('approvalId' in result) response.status(HttpStatus.ACCEPTED);
    return result;
  }
}
