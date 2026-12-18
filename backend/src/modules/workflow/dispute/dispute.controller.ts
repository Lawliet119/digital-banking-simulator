import {
  type ArgumentsHost,
  BadRequestException,
  Body,
  Catch,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  PayloadTooLargeException,
  Post,
  Req,
  UploadedFile,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import { ProblemDetailsFilter } from '@common/filters/problem-details.filter';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import { ErrorCode } from '@common/errors/error-code.enum';
import { MAX_FILE_BYTES, WorkflowFiles } from '../files/workflow-files.service';
import { WorkflowFileDto } from '../workflow.dto';
import { DisputeDto, OpenDisputeDto } from './dispute.dto';
import { DisputeService } from './dispute.service';

/** multer refuses an oversized file before the handler runs; this gives that refusal its error code. */
@Catch(PayloadTooLargeException)
class FileTooLargeFilter extends ProblemDetailsFilter {
  override catch(_exception: unknown, host: ArgumentsHost): void {
    super.catch(
      new PayloadTooLargeException({
        errorCode: ErrorCode.WORKFLOW_FILE_TOO_LARGE,
        message: 'A file may be at most 5 MB',
      }),
      host,
    );
  }
}

/**
 * A customer asking to have a transfer looked into (ADR-28). Customers reach a workflow only through
 * these routes; `/v1/workflows/*` and `/v1/workflow-*` stay staff only.
 */
@ApiTags('disputes')
@ApiBearerAuth('access-token')
@Roles('customer')
@Controller()
export class DisputeController {
  constructor(
    private readonly disputes: DisputeService,
    private readonly files: WorkflowFiles,
  ) {}

  @Get('transfers/:id/dispute')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Customer: the request about a transfer the caller sent',
    description:
      'Only the sender. The recipient and anyone else get the same 404. Shows whether a request may be sent, whether one is being handled, and the reply once it is answered; never staff names or internal notes.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'The transfer' })
  @ApiOkResponse({ type: DisputeDto })
  @ApiNotFoundResponse({ description: 'Transfer not found, or the caller did not send it' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN; the caller is not a customer' })
  view(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id') transferId: string,
    @Req() request: RequestWithCorrelationId,
  ): Promise<DisputeDto> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.disputes.view(user.userId, transferId, request.correlationId);
  }

  @Post('transfers/:id/dispute')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiErrorCodes({
    400: [ErrorCode.IDEMPOTENCY_KEY_REQUIRED],
    409: [ErrorCode.DISPUTE_ALREADY_OPEN],
    422: [
      ErrorCode.DISPUTE_NOT_ELIGIBLE,
      ErrorCode.WORKFLOW_INPUT_INVALID,
      ErrorCode.WORKFLOW_NO_ASSIGNEE,
      ErrorCode.IDEMPOTENCY_KEY_REUSED,
    ],
  })
  @ApiOperation({
    summary: 'Customer: ask to have a transfer looked into',
    description:
      'Only the sender of a completed transfer, within the dispute window (60 days by default), and one request at a time per transfer. Starts the `dispute` workflow; no money moves.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'The transfer' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 128 },
  })
  @ApiAcceptedResponse({ type: DisputeDto })
  @ApiBadRequestResponse({ description: 'IDEMPOTENCY_KEY_REQUIRED or invalid body' })
  @ApiNotFoundResponse({ description: 'Transfer not found, or the caller did not send it' })
  @ApiConflictResponse({ description: 'DISPUTE_ALREADY_OPEN' })
  @ApiUnprocessableEntityResponse({
    description:
      'DISPUTE_NOT_ELIGIBLE / WORKFLOW_INPUT_INVALID / WORKFLOW_NO_ASSIGNEE / IDEMPOTENCY_KEY_REUSED',
  })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN or ACCOUNT_SUSPENDED' })
  open(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id') transferId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: OpenDisputeDto,
    @Req() request: RequestWithCorrelationId,
  ): Promise<DisputeDto> {
    if (typeof key !== 'string' || !key.trim())
      throw new BadRequestException({
        errorCode: ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
        message: 'Idempotency-Key is required',
      });
    if ([...key].length > 128)
      throw new BadRequestException('Idempotency-Key must contain at most 128 characters');
    if (!request.correlationId) throw new Error('Missing server correlation context');
    return this.disputes.open(user, transferId, key, body, request.correlationId);
  }

  @Post('dispute-files')
  @UseFilters(FileTooLargeFilter)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 0, parts: 2 },
    }),
  )
  @ApiErrorCodes({
    413: [ErrorCode.WORKFLOW_FILE_TOO_LARGE],
    415: [ErrorCode.WORKFLOW_FILE_TYPE_NOT_ALLOWED],
    503: [ErrorCode.WORKFLOW_FILE_STORAGE_UNAVAILABLE],
  })
  @ApiOperation({
    summary: 'Customer: upload a file to attach to a dispute',
    description:
      'PDF, PNG or JPEG, at most 5 MB; the type is read from the bytes. The returned id goes into `attachment`. At most 10 files a day may wait without being attached.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary', example: '(PDF, PNG or JPEG)' } },
      example: { file: '(PDF, PNG or JPEG)' },
    },
  })
  @ApiCreatedResponse({ type: WorkflowFileDto })
  @ApiBadRequestResponse({ description: 'No file in the request, or too many waiting files' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN or ACCOUNT_SUSPENDED' })
  async upload(
    @CurrentUser() user: CurrentUserInfo,
    @UploadedFile() file: { buffer: Buffer; originalname: string } | undefined,
  ): Promise<WorkflowFileDto> {
    if (!file) throw new BadRequestException('A file is required in the field "file"');
    if ((await this.files.waiting(user.userId)) >= 10)
      throw new BadRequestException('Too many files waiting to be attached; try again tomorrow');
    return this.files.upload(user.userId, file);
  }
}
