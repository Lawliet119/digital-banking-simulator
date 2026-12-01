import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiInternalServerErrorResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiConflictResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import { ErrorCode } from '@common/errors/error-code.enum';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { CreateCustomerProfileDto, CustomerProfileDto } from './customer-profile.dto';
import { CustomerProfileService } from './customer-profile.service';

@ApiTags('customers')
@ApiBearerAuth('access-token')
@ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED or TOKEN_EXPIRED' })
@ApiForbiddenResponse({ description: 'FORBIDDEN: customer role required' })
@ApiInternalServerErrorResponse({
  description: 'Internal server error; audit failure returns no profile',
})
@Roles('customer')
@Controller('customers')
export class CustomersController {
  constructor(private readonly profiles: CustomerProfileService) {}

  @Post('me')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Sign-up: create own profile from the ID card QR and the phone number, or return the existing profile unchanged',
  })
  @ApiOkResponse({ type: CustomerProfileDto })
  @ApiBadRequestResponse({ description: 'Missing or malformed body fields, or additional fields' })
  @ApiUnprocessableEntityResponse({
    description:
      'ID_CARD_UNREADABLE, ID_CARD_INVALID (with field), ID_CARD_UNDERAGE, PHONE_NUMBER_INVALID or TRANSACTION_PIN_WEAK',
  })
  @ApiConflictResponse({ description: 'ID_CARD_ALREADY_USED' })
  @ApiErrorCodes({
    409: [ErrorCode.ID_CARD_ALREADY_USED],
    422: [
      ErrorCode.ID_CARD_UNREADABLE,
      ErrorCode.ID_CARD_INVALID,
      ErrorCode.ID_CARD_UNDERAGE,
      ErrorCode.PHONE_NUMBER_INVALID,
      ErrorCode.TRANSACTION_PIN_WEAK,
    ],
  })
  create(
    @CurrentUser() user: CurrentUserInfo,
    @Body() body: CreateCustomerProfileDto,
    @Req() request: RequestWithCorrelationId,
  ): Promise<CustomerProfileDto> {
    return this.profiles.createOrGet(user.userId, body, this.correlationId(request));
  }

  @Get('me')
  @ApiOperation({ summary: 'Read own customer profile' })
  @ApiOkResponse({ type: CustomerProfileDto })
  @ApiNotFoundResponse({ description: 'Customer profile not created yet' })
  get(
    @CurrentUser() user: CurrentUserInfo,
    @Req() request: RequestWithCorrelationId,
  ): Promise<CustomerProfileDto> {
    return this.profiles.get(user.userId, this.correlationId(request));
  }

  private correlationId(request: RequestWithCorrelationId): string {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return request.correlationId;
  }
}
