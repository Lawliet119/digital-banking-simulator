import { BadRequestException, Controller, Get, Header, Param } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Roles } from '@modules/identity';
import { FundDetailDto, FundListDto } from './funds.dto';
import { FundsService } from './funds.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ADR-17 UI: the "Quỹ" menu. Any customer may read it; nothing here moves money. */
@ApiTags('funds')
@ApiBearerAuth('access-token')
@Roles('customer')
@Controller('funds')
export class FundsController {
  constructor(private readonly funds: FundsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Customer: the donation accounts (funds) and what they received',
    description:
      'The ACTIVE accounts an operator made donation accounts (ADR-17), at most 50, ordered by name: number, owner name, total and count of completed transfers received, and how many in the last minute. Served from a 5-second cache per task. Not audited: public figures only.',
  })
  @ApiOkResponse({ type: FundListDto })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED, TOKEN_EXPIRED, or SESSION_REVOKED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not a customer' })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  list(): Promise<FundListDto> {
    return this.funds.list();
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Customer: one fund, with its recent donations and payments',
    description:
      'The figures of the list plus the balance, donations per minute for 30 minutes, the 20 latest donations (donor name masked as "First ••• Last", amount, time) and the 10 latest payments of the fund. 404 for an account that is not an ACTIVE donation account. Served from a 5-second cache per task.',
  })
  @ApiParam({ name: 'id', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: FundDetailDto })
  @ApiBadRequestResponse({ description: 'id is not a UUID' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED, TOKEN_EXPIRED, or SESSION_REVOKED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not a customer' })
  @ApiNotFoundResponse({ description: 'Not an ACTIVE donation account' })
  @ApiServiceUnavailableResponse({
    description: 'SERVICE_TEMPORARILY_UNAVAILABLE; Retry-After seconds',
  })
  detail(@Param('id') id: string): Promise<FundDetailDto> {
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new BadRequestException({ errors: ['id must be a valid UUID'] });
    }
    return this.funds.detail(id.toLowerCase());
  }
}
