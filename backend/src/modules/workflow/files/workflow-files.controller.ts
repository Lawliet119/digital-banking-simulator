import {
  type ArgumentsHost,
  BadRequestException,
  Catch,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  PayloadTooLargeException,
  Post,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import { ProblemDetailsFilter } from '@common/filters/problem-details.filter';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import { ErrorCode } from '@common/errors/error-code.enum';
import { WorkflowFileDto } from '../workflow.dto';
import { MAX_FILE_BYTES, WorkflowFiles } from './workflow-files.service';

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

/** Attachments of workflow runs (ADR-25). */
@ApiTags('workflows')
@ApiBearerAuth('access-token')
@Roles('operator', 'admin')
@Controller('workflow-files')
export class WorkflowFilesController {
  constructor(private readonly files: WorkflowFiles) {}

  @Post()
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
    summary: 'Upload a file to attach to a workflow run',
    description:
      'PDF, PNG or JPEG, at most 5 MB; the type is read from the bytes. The returned id goes into a `file` field of the start form. A file belongs to its uploader and binds to one run.',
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
  @ApiBadRequestResponse({ description: 'No file in the request' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  upload(
    @CurrentUser() user: CurrentUserInfo,
    @UploadedFile() file: { buffer: Buffer; originalname: string } | undefined,
  ): Promise<WorkflowFileDto> {
    if (!file) throw new BadRequestException('A file is required in the field "file"');
    return this.files.upload(user.userId, file);
  }

  @Get(':id')
  @ApiErrorCodes({ 404: [ErrorCode.WORKFLOW_NOT_FOUND] })
  @ApiOperation({
    summary: 'Download a file of a workflow run',
    description:
      'Only the person who started the run and the people it was assigned to; anyone else gets 404. Every download is audited.',
  })
  @ApiProduces('application/pdf', 'image/png', 'image/jpeg')
  @ApiOkResponse({
    content: {
      'application/pdf': {
        schema: { type: 'string', format: 'binary' },
        example: '(the bytes of the file)',
      },
    },
  })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  async download(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: RequestWithCorrelationId,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    if (!request.correlationId) throw new Error('Missing server correlation context');
    const file = await this.files.download(user, id, request.correlationId);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    const name = encodeURIComponent(file.name).replace(
      /['()*]/g,
      char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return new StreamableFile(file.bytes, {
      type: file.contentType,
      disposition: `attachment; filename*=UTF-8''${name}`,
    });
  }
}
