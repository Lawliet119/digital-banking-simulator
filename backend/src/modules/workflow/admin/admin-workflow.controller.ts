import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { CurrentUser, type CurrentUserInfo, Roles } from '@modules/identity';
import type { RequestWithCorrelationId } from '@common/middleware/correlation-id.middleware';
import { ApiErrorCodes } from '@common/openapi/api-error-codes.decorator';
import { ErrorCode } from '@common/errors/error-code.enum';
import {
  ActionInfoDto,
  AdminWorkflowDto,
  CreatedVersionDto,
  CreatedWorkflowDto,
  CreateVersionDto,
  CreateWorkflowDto,
  PublishVersionDto,
  SavedVersionDto,
  SaveVersionDto,
  ValidationResultDto,
  VersionDetailDto,
  VersionRefDto,
  VersionSummaryDto,
} from './admin-workflow.dto';
import { AdminWorkflowService } from './admin-workflow.service';

const correlationOf = (request: RequestWithCorrelationId): string => {
  if (!request.correlationId) throw new Error('Missing server correlation context');
  return request.correlationId;
};

/** The routes of the Workflow Builder (ADR-25, W2). */
@ApiTags('workflow-admin')
@ApiBearerAuth('access-token')
@Roles('admin')
@Controller('admin')
export class AdminWorkflowController {
  constructor(private readonly workflows: AdminWorkflowService) {}

  @Get('workflows')
  @ApiOperation({ summary: 'Every workflow, with the number of its published version' })
  @ApiOkResponse({ type: [AdminWorkflowDto] })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  list(): Promise<AdminWorkflowDto[]> {
    return this.workflows.list();
  }

  @Post('workflows')
  @ApiErrorCodes({ 409: [ErrorCode.WORKFLOW_KEY_TAKEN] })
  @ApiOperation({ summary: 'Create a workflow with an empty draft as its version 1' })
  @ApiCreatedResponse({ type: CreatedWorkflowDto })
  @ApiBadRequestResponse({ description: 'Invalid body' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiConflictResponse({ description: 'WORKFLOW_KEY_TAKEN' })
  create(
    @CurrentUser() user: CurrentUserInfo,
    @Body() body: CreateWorkflowDto,
    @Req() request: RequestWithCorrelationId,
  ): Promise<CreatedWorkflowDto> {
    if (body.startKind && !(body.startRoles.length === 1 && body.startRoles[0] === 'operator')) {
      throw new BadRequestException('startKind goes with startRoles ["operator"] only');
    }
    if (body.startKind === 'checker') {
      throw new BadRequestException('Start Flow is open to admins and makers, not to checkers');
    }
    return this.workflows.create(user, body, correlationOf(request));
  }

  @Get('workflows/:id/versions')
  @ApiErrorCodes({ 404: [ErrorCode.WORKFLOW_NOT_FOUND] })
  @ApiOperation({ summary: 'The versions of a workflow, newest first' })
  @ApiOkResponse({ type: [VersionSummaryDto] })
  @ApiBadRequestResponse({ description: 'id is not a UUID' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  versions(@Param('id', ParseUUIDPipe) id: string): Promise<VersionSummaryDto[]> {
    return this.workflows.versions(id);
  }

  @Post('workflows/:id/versions')
  @ApiErrorCodes({ 404: [ErrorCode.WORKFLOW_NOT_FOUND] })
  @ApiOperation({
    summary: 'A new draft of a workflow',
    description:
      'Takes the next version number. The graph is copied from `fromVersionId`, else from the published version, else it is a Start and an End.',
  })
  @ApiCreatedResponse({ type: CreatedVersionDto })
  @ApiBadRequestResponse({ description: 'Invalid id or body' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  newDraft(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CreateVersionDto,
    @Req() request: RequestWithCorrelationId,
  ): Promise<CreatedVersionDto> {
    return this.workflows.newDraft(user, id, body.fromVersionId, correlationOf(request));
  }

  @Get('workflow-versions/:id')
  @ApiErrorCodes({ 404: [ErrorCode.WORKFLOW_NOT_FOUND] })
  @ApiOperation({ summary: 'One version with its graph' })
  @ApiOkResponse({ type: VersionDetailDto })
  @ApiBadRequestResponse({ description: 'id is not a UUID' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  version(@Param('id', ParseUUIDPipe) id: string): Promise<VersionDetailDto> {
    return this.workflows.version(id);
  }

  @Put('workflow-versions/:id')
  @ApiErrorCodes({
    404: [ErrorCode.WORKFLOW_NOT_FOUND],
    409: [ErrorCode.WORKFLOW_VERSION_LOCKED],
    422: [ErrorCode.WORKFLOW_VALIDATION_FAILED],
  })
  @ApiOperation({
    summary: 'Replace the graph of a draft',
    description:
      'The shape and the size are checked, not whether the workflow is finished. A published or retired version never changes. With `revision`, a draft that was saved by someone else since is 409.',
  })
  @ApiOkResponse({ type: SavedVersionDto })
  @ApiBadRequestResponse({ description: 'Invalid id or body' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  @ApiConflictResponse({ description: 'WORKFLOW_VERSION_LOCKED' })
  @ApiUnprocessableEntityResponse({
    description: 'WORKFLOW_VALIDATION_FAILED, with `issues` of code MALFORMED or TOO_LARGE',
  })
  save(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SaveVersionDto,
  ): Promise<SavedVersionDto> {
    return this.workflows.save(id, body.graph, body.revision);
  }

  @Post('workflow-versions/:id/validate')
  @HttpCode(HttpStatus.OK)
  @ApiErrorCodes({ 404: [ErrorCode.WORKFLOW_NOT_FOUND] })
  @ApiOperation({ summary: 'What would stop this version from being published; writes nothing' })
  @ApiOkResponse({ type: ValidationResultDto })
  @ApiBadRequestResponse({ description: 'id is not a UUID' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  validate(@Param('id', ParseUUIDPipe) id: string): Promise<ValidationResultDto> {
    return this.workflows.validate(id);
  }

  @Post('workflow-versions/:id/publish')
  @HttpCode(HttpStatus.OK)
  @ApiErrorCodes({
    404: [ErrorCode.WORKFLOW_NOT_FOUND],
    409: [ErrorCode.WORKFLOW_VERSION_LOCKED],
    422: [ErrorCode.WORKFLOW_VALIDATION_FAILED],
  })
  @ApiOperation({
    summary: 'Publish a draft',
    description:
      'In one transaction the published version of the workflow (if any) becomes inactive and this one becomes published. Runs already started stay on their version. With `revision`, a draft that was saved by someone else since is 409.',
  })
  @ApiOkResponse({ type: CreatedVersionDto })
  @ApiBadRequestResponse({ description: 'id is not a UUID' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  @ApiConflictResponse({ description: 'WORKFLOW_VERSION_LOCKED' })
  @ApiUnprocessableEntityResponse({
    description: 'WORKFLOW_VALIDATION_FAILED, with `issues` naming the nodes',
  })
  publish(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: PublishVersionDto,
    @Req() request: RequestWithCorrelationId,
  ): Promise<CreatedVersionDto> {
    return this.workflows.publish(user, id, body.revision, correlationOf(request));
  }

  @Post('workflow-versions/:id/deactivate')
  @HttpCode(HttpStatus.OK)
  @ApiErrorCodes({
    404: [ErrorCode.WORKFLOW_NOT_FOUND],
    409: [ErrorCode.WORKFLOW_VERSION_LOCKED],
  })
  @ApiOperation({
    summary: 'Retire the published version',
    description: 'The workflow can no longer be started. Runs already waiting still finish.',
  })
  @ApiOkResponse({ type: VersionRefDto })
  @ApiBadRequestResponse({ description: 'id is not a UUID' })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  @ApiNotFoundResponse({ description: 'WORKFLOW_NOT_FOUND' })
  @ApiConflictResponse({ description: 'WORKFLOW_VERSION_LOCKED' })
  deactivate(
    @CurrentUser() user: CurrentUserInfo,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: RequestWithCorrelationId,
  ): Promise<VersionRefDto> {
    return this.workflows.deactivate(user, id, correlationOf(request));
  }

  @Get('workflow-actions')
  @ApiOperation({ summary: 'The actions an API node may call, with their required parameters' })
  @ApiOkResponse({ type: [ActionInfoDto] })
  @ApiUnauthorizedResponse({ description: 'UNAUTHENTICATED / TOKEN_EXPIRED' })
  @ApiForbiddenResponse({ description: 'FORBIDDEN' })
  actions(): ActionInfoDto[] {
    return this.workflows.actions();
  }
}
